# 連續 LLM 語音客服：開發修正、異議回覆與 ChatGPT 複驗

- 初版日期：2026-12-08；最新複驗更新：2026-12-09（Asia/Taipei）。
- 原驗證者與本輪複驗者：**ChatGPT（OpenAI，本次對話主審）**。
- 最新複驗：[VOICE-LLM-VERIFY-20261209-R03 第三輪報告](voice-llm-redesign-progress-reverification-20261209-r03.md)；固定深入查核SHA為f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5，另核對最新4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5的#3692增量，沿 [PR #3675](https://github.com/ajoe734/drts-fleet-platform/pull/3675) 更新。
- 前輪複驗：[`VOICE-LLM-VERIFY-20261208-R02` 第二輪完整報告](voice-llm-redesign-progress-reverification-20261208-r02.md)；產品查核固定 `56aa5fa16f571559016e13d3b6448fb303658cfc`，另核對 `fd1c40e9c56d534b9ba2c860fcae99f939cc51b3` 的 QUERY 增量；PR／run 快照 2026-12-08 21:38:13。
- 原驗證文件：[`VOICE-LLM-VERIFY-20261208` 完整報告](voice-llm-redesign-completion-audit-20261208.md)，[交付 PR #3631](https://github.com/ajoe734/drts-fleet-platform/pull/3631)。
- 原始已發布紀錄：[報告首次交付版本 `6d5e1828088cc198b4944ecc297f441dd145e0da`](https://github.com/ajoe734/drts-fleet-platform/blob/6d5e1828088cc198b4944ecc297f441dd145e0da/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md)。F01–F14 的產品依據固定於 `f9ce8667831d729ad844510eee87c0a773b56713`，發布前覆核 `cadf21166810ca7fd0fcf067faeecbb0344bd28d`。
- 使用者交辦：明確記錄由 ChatGPT 驗證，讓開發團隊據以繼續修正；若有不同意見，請寫成文件回饋給 ChatGPT。

## 1. 用途與責任

本文件是原查核報告的**回覆與複驗證據索引**。它不另建任務生命週期，不替代 `ai-status.json`、既有 task brief 或 required_acceptance。實際 owner、reviewer、write scopes、candidate 與排程以既有 Supervisor 的正式任務紀錄為準；本次沒有讀到 live board，也沒有聲稱已派工。

開發團隊可以接受、部分同意或反對 ChatGPT 的判斷。每種回覆都必須指向實際版本與可查驗證據；有效反證應促成修訂原判讀，不能要求團隊為了符合報告而改壞正確行為。對有共識且 scope 明確的項目，請沿原授權持續修正；單一 finding 的討論不凍結其他無依賴工作。

請依 [AI_COLLABORATION_GUIDE.md §0.7](../../AI_COLLABORATION_GUIDE.md#07-交付品質與退修規範) 執行正式行為驗證與候選交接。Supervisor 應把本報告對應到原 VCS 任務的 review artifact／驗收紀錄，依既有生命周期記錄進度；不要把本表當成已更新正式任務板，也不要因某張 PR 已合併而直接推定缺口已消除。

## 2. 團隊請如何提交回覆

1. **逐項認領原 finding 的回覆責任。**在原 VCS 任務中確認 owner 與 reviewer，保留原 F 編號。F06、F09 等含多個問題的 finding 可分子項，但不能因其中一項修正就蓋掉其他未解項。
2. **選擇回覆類型。**「接受並修正／部分同意／有異議／補驗收證據」只是書面立場，不是新任務狀態。初始空白不代表團隊已同意或正在修復。
3. **提交版本化文件。**可直接使用原 task review artifact，或在 `docs/04-uat/` 新增 `voice-llm-verification-response-<finding-or-group>-<date>-rNN.md`。相關 findings 可在同一份文件回覆，不要求一項一個 PR。依第 5 節模板填寫，PR 說明附文件連結及完整候選 SHA。
4. **由單一整合者更新第 3 節索引。**各 owner 可平行撰寫各自回覆／測試資料，避免多人同時改共用索引與 `voice-domain-tool-ports.ts`、`server.ts`、contracts、migrations。沿原 write scopes 與 COMPOSE 協調整合，保留每輪候選。
5. **提交給 ChatGPT 複驗。**在 [PR #3675](https://github.com/ajoe734/drts-fleet-platform/pull/3675) 的討論中附回覆文件連結、候選完整 SHA、相關 PR 及希望重查的 F 編號；由專案負責人或既有協作流程把這些連結帶入下一次 ChatGPT 查核。文件提交本身不建立自動監看或即時通知機制。

本次所說的「繼續修正」沿用已授權的原開發流程，不要求每項先取得 ChatGPT 同意才開始。複驗記錄也不能冒充原正式 reviewer 的 approve 或 Supervisor 的完成判定。

## 3. F01–F14 回覆與複驗索引

### 3.1 最新 R03（2026-12-09）

以下是ChatGPT對固定f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5的實際複驗，並已核對發布前4f2bae的#3692增量；新provider交付已merge，原F02核心缺口未改。第3.2節保留R02歷史，**不得再以R02未修項或當時open PR描述現在**。完整caller、修復信用、剩餘觸發條件、診斷與CI/deployment證據見 [R03](voice-llm-redesign-progress-reverification-20261209-r03.md)。本表是review證據索引，不是live task board。

| Finding | 原任務／本輪交付與回覆依據 | ChatGPT R03 結果與必要後續 |
| --- | --- | --- |
| F01 正式 native 入口 | TRANSPORT／COMPOSE／OPENAI／GEMINI；#3644、#3684；已合併[#3692](https://github.com/ajoe734/drts-fleet-platform/pull/3692) | main hosted access已接；新readiness仍漏confirmation player；真provider/native部署驗收待證。 |
| F02 自然確認 | CONFIRM／AUDIO／COMPOSE；[#3669](https://github.com/ajoe734/drts-fleet-platform/pull/3669)已merge；[F02回覆](voice-llm-verification-response-f02-20261208-r01.md) | PBX boundary、source refs、endpoint已修；標準main renderer仍undefined，bounded probe重現；可信utterance gate未接正式caller。 |
| F03 排程 | AUDIO／COMPOSE；#3656；[F03回覆](voice-llm-verification-response-f03-20261208-r01.md) | 原priorReads／prevTail修復保留；R02七情境為歷史結果，真provider取消／重連旅程仍待驗。 |
| F04 身分／歷史訂單 | AUTH／QUERY／CALLBACK；[#3678](https://github.com/ajoe734/drts-fleet-platform/pull/3678) | 真OTP與durable challenge/contact已修；新來電OTP後仍未依權威身分解析歷史資源。 |
| F05 建單／預約 | ORDERCORE／BOOK／COMPOSE；#3674/#3678/#3680 | canonical預約時間與區域拒絕已修；正式qualification仍硬組，create effect未入dispatch/notify/audit outbox。 |
| F06 確認／effect／receipt | CONFIRM／STATE／ORDERCORE／DBQA；#3678/#3688；[DBQA](voice-customer-service-dbqa-evidence-f2-20261209.md) | recovered replay與拒絕rollback已修；正式effect仍有獨立tx／intent-link未傳executor。真PG5案通過，但未覆蓋這條consumer的跨層故障。 |
| F07 人工接手 | HANDOFF／PBX／COMPOSE；[#3668](https://github.com/ajoe734/drts-fleet-platform/pull/3668)已merge；[F07回覆](voice-llm-verification-response-f07-20261208-r01.md) | takeover新lease/version/attempt、gateway rebind、token/recovery已修；真席位雙向音訊及恢復待驗。 |
| F08 回撥 | CALLBACK／AUTH／HANDOFF；#3673/#3678 | 正式executor/SAVEPOINT已修；首次recipient consent未綁，已有A改B存在讀回B、實際用A的靜態路徑。 |
| F09 修改／取消 | CHANGE／ORDERCORE；#3678/#3681 | change CAS/預約欄位與cancel讀失敗拒絕已修；修改再資格、取消confirmed version/fee鎖內比較未閉合。 |
| F10 客服案件 | CASE／AUTH；#3671/#3678；[domain回覆](voice-llm-verification-response-f05-f06-f08-f11-20261208-r01.md) | ownership、await、audit及stable commandIdentity有正式caller；保留原修復，受共通F06與完整案件旅程待驗限制。 |
| F11 退款 | REFUND／AUTH／CASE；#3682/#3685；[F11回覆](voice-llm-verification-response-f11-refund-20261208-r02.md) | grant-before-disclosure與當下policy缺失拒絕已修，PSP journal/readback保留；真語音至PSP/receipt及partial送審範圍需分開驗。 |
| F12 多資源工作台 | UI／STATE／COMPOSE；#3660；[F12回覆](voice-llm-verification-response-f12-20261208-r01.md) | 原API reader/writer/UI已修；同通多單＋案件＋人工接手及上游收據待完整驗收。 |
| F13 模糊位置 | GEO／LANGGEOQA；#3649；Google live smoke已有 | 無證據會needs_input正確；Google producer缺正式關係／入口／停靠等metadata，真地點待驗。 |
| F14 國台語混語 | LANGUAGE／EVAL／LANGGEOQA；#3653/#3662；[corpus](../../tests/fixtures/voice-customer-service/stratified-corpus-plan.json) | 分層規格存在，真人音檔仍0；130是最低holdout規劃，不是已驗數量。 |

團隊正式回覆及後續進展：[12/09 08:12 的27/33快照](https://github.com/ajoe734/drts-fleet-platform/pull/3675#issuecomment-7535529692)、[#3688真PG5/5與待獨立簽核](https://github.com/ajoe734/drts-fleet-platform/pull/3688#issuecomment-7541272619)。本輪不代替獨立reviewer核准，亦未更改任何原回覆者的立場。第9節的修正分工回到原VCS任務；若有反證請按第5節模板回覆R03具體段落。

### 3.2 R02 歷史複驗（2026-12-08）

**2026-12-08 R02 更新：**團隊已提交書面回覆並合併多項修正；初版索引的「尚未提交」只代表當時未收錄，不能再用來描述目前開發進度。以下由 **ChatGPT 實際複驗**後更新，詳細方法、固定 source links、可重現附件與未驗範圍都在 [R02](voice-llm-redesign-progress-reverification-20261208-r02.md)。表內「已修」限定所列程式缺口，不是原任務 done 或 86 案驗收完成。

共同受審版本 **R02-base = `56aa5fa16f571559016e13d3b6448fb303658cfc`**；新增 QUERY 版本為 **`fd1c40e9c56d534b9ba2c860fcae99f939cc51b3`**。open PR 各自列出完整 head，不冒充已合併；下列文件只索引實際開發回覆，不替作者預填同意範圍。

| Finding 與原判讀 | 對應原 VCS 任務 | 團隊回覆／證據文件 | 修正或反證版本／PR | ChatGPT R02 複驗紀錄 |
| --- | --- | --- | --- | --- |
| F01：main 缺 native transport 組合；靜態核對 | VCS-TRANSPORT-001、VCS-COMPOSE-001、VCS-OPENAI-001、VCS-GEMINI-001 | main／transport [#3644](https://github.com/ajoe734/drts-fleet-platform/pull/3644) 程式交付；未見獨立 F01 回覆文件 | R02-base；[#3644](https://github.com/ajoe734/drts-fleet-platform/pull/3644) | 原 main hosted-access 缺口已修；真啟用及 strict readiness 仍待收斂。 |
| F02：自然確認回讀與來源未接；靜態核對 | VCS-CONFIRM-001、VCS-AUDIO-001、VCS-COMPOSE-001 | [F02 R01 候選](https://github.com/ajoe734/drts-fleet-platform/blob/d69bea76085d3f05404a0be146ac3ca50e8cc110/docs/04-uat/voice-llm-verification-response-f02-20261208-r01.md) | [#3669](https://github.com/ajoe734/drts-fleet-platform/pull/3669) open；`d69bea76085d3f05404a0be146ac3ca50e8cc110` | 正式 dev 回讀／來源仍未接；候選有 main player／播放邊界及 CI 缺口，未通過。 |
| F03：MR／RMR 工具排程卡住；已有限動態重現 | VCS-AUDIO-001、VCS-COMPOSE-001 | [F03 R01](voice-llm-verification-response-f03-20261208-r01.md) | [#3656](https://github.com/ajoe734/drts-fleet-platform/pull/3656) merged；final head `d99c53146eef2624a2656296abc223f6a448f645`；R02-base | 原排程死結已消除，production class 7 個有限情境通過；不等於真電話／完整取消驗收。 |
| F04：OTP 跨 request 與聯絡資料／資源解析；靜態核對 | VCS-AUTH-001、VCS-QUERY-001、VCS-CALLBACK-001 | AUTH [#3648](https://github.com/ajoe734/drts-fleet-platform/pull/3648) 程式交付；正式 caller 另由 ChatGPT 複驗 | R02-base；[#3648](https://github.com/ajoe734/drts-fleet-platform/pull/3648) | 舊 handler 未呼叫 OTP，Map 跨 request 遺失；新 AUTH 仍需正式綁定及持久 challenge。 |
| F05：建單／預約與正式 qualification 不符；靜態核對 | VCS-ORDERCORE-001、VCS-BOOK-001 | [Domain R01](voice-llm-verification-response-f05-f06-f08-f11-20261208-r01.md) | [#3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) merged；final head `56178b324e3582fea3cb8e265843a093faada82f`；R02-base | 假電話、必填欄位與 scheduled validator 已修；qualification／canonical 預約時間未完成。 |
| F06：確認／effect／receipt、DB 狀態與去重；靜態核對 | VCS-CONFIRM-001、VCS-STATE-001、VCS-ORDERCORE-001、VCS-DBQA-001 | [Domain R01](voice-llm-verification-response-f05-f06-f08-f11-20261208-r01.md) | R02-base；[#3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657)／[#3640](https://github.com/ajoe734/drts-fleet-platform/pull/3640)／[#3651](https://github.com/ajoe734/drts-fleet-platform/pull/3651) | 合法 proposal 狀態等已修；新發現 recovered receipt 再 effect（有限重現），交易與 receipt 未收斂。 |
| F07：handoff_wait、reservation 與 lease 不一致；靜態核對 | VCS-HANDOFF-001、VCS-PBX-001、VCS-COMPOSE-001 | [F07 R01 候選](https://github.com/ajoe734/drts-fleet-platform/blob/9dea646ba4a6f6d3589369bd067843cc90d157e5/docs/04-uat/voice-llm-verification-response-f07-20261208-r01.md) | [#3668](https://github.com/ajoe734/drts-fleet-platform/pull/3668) open；`9dea646ba4a6f6d3589369bd067843cc90d157e5` | reserve 接受 handoff_wait 已修；worker 未綁新 lease／attempt；候選 CI 未通過。 |
| F08：回撥持久化、時段與排隊取代；靜態核對 | VCS-CALLBACK-001、VCS-AUTH-001、VCS-HANDOFF-001 | [Domain R01](voice-llm-verification-response-f05-f06-f08-f11-20261208-r01.md) | R02-base；[#3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) | 前置條件、時間窗與 durable 方法改善；巢狀 session 鎖及 contact revision／consent 未收斂。 |
| F09：改單漏欄位、取消費用／版本未重驗；靜態核對 | VCS-CHANGE-001、VCS-ORDERCORE-001 | [Domain R01](voice-llm-verification-response-f05-f06-f08-f11-20261208-r01.md) | R02-base；[#3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) | 行李／capabilities、未知費用已修；取消 read 失敗仍 effect（有限重現），版本／費用／改期資格未完整。 |
| F10：案件補件 ownership 與持久完成時點；靜態核對 | VCS-CASE-001、VCS-AUTH-001 | [Domain R01](voice-llm-verification-response-f05-f06-f08-f11-20261208-r01.md)；VCS-CASE-001 範圍複核：`isCaseAuthorizedForSession`／`captureAudit` 持久時點改用真實 `ComplaintService`+`ComplaintRepository`（僅 DB client/pool 為替身）動態驗證於 `tests/unit/voice-customer-service/case.test.ts`，5/5 通過 | R02-base；[#3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657)（`e61dbb35eaf18c95a00401f3f2a40e7f0712b996`）／`VCS-CASE-001`（[#3671](https://github.com/ajoe734/drts-fleet-platform/pull/3671)） | 原 ownership／等待持久提交缺陷已修；共用 F06 replay／receipt 及完整旅程仍待驗。 |
| F11：退款 grant／policy 提交時未重驗；靜態核對 | VCS-REFUND-001、VCS-AUTH-001、VCS-CASE-001 | [Domain R01](voice-llm-verification-response-f05-f06-f08-f11-20261208-r01.md)；[F11 R02（Claude，`VCS-REFUND-001` owner 專屬子項）](voice-llm-verification-response-f11-refund-20261208-r02.md)：在 R01 已修的 `voice-domain-tool-ports.ts`/`payment-refund.service.ts` 基礎上，於本任務 write_scopes 新增獨立可測 `voice-refund-tools.ts`（`VoiceRefundToolPort`/effect handler，供 `VCS-COMPOSE-001` 整併）與 `tests/unit/voice-customer-service/refund.test.ts`（36 tests，VA-B09/B10/B12、VA-C09、VA-R04、VA-S01、VA-S03）；另指出現行上線路徑在查 `refund_access` 之前先揭露 eligibility/付款狀態的殘留揭露面，待 COMPOSE 採用本輪順序 | R02-base；[#3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657)（`e61dbb35eaf18c95a00401f3f2a40e7f0712b996`）／`VCS-REFUND-001`（[#3682](https://github.com/ajoe734/drts-fleet-platform/pull/3682)） | 真 scoped grant 重驗已修；政策撤除仍 fallback 舊上限（有限重現），提交邊界未收斂。 |
| F12：多單 UI 的 API reader／writer 未收斂；靜態核對 | VCS-UI-001、VCS-STATE-001、VCS-COMPOSE-001 | [F12 R01](voice-llm-verification-response-f12-20261208-r01.md) | [#3660](https://github.com/ajoe734/drts-fleet-platform/pull/3660) merged；merge `2bb72f360e9c698e13e9a373c2c5e01aa7d6dd28`；R02-base | 正式 API reader／writer 多資源投影已修；多單＋案件＋人工交接及權威 receipt 完整旅程待驗。 |
| F13：相對位置與可上車條件未閉合；靜態核對 | VCS-GEO-001、VCS-LANGGEOQA-001 | GEO [#3649](https://github.com/ajoe734/drts-fleet-platform/pull/3649) 程式與測試交付；未見獨立 F13 回覆文件 | R02-base；[#3649](https://github.com/ajoe734/drts-fleet-platform/pull/3649) | 描述與條件檢查改善；真 Geo producer 未提供正向 fixture 的 verified metadata，真場域待驗。 |
| F14：國台語理解／輸出缺分層實測證據；尚未證實 | VCS-LANGUAGE-001、VCS-EVAL-001、VCS-LANGGEOQA-001 | LANGUAGE [#3662](https://github.com/ajoe734/drts-fleet-platform/pull/3662)、EVAL [#3653](https://github.com/ajoe734/drts-fleet-platform/pull/3653) 程式／評估規格交付 | R02-base；[#3662](https://github.com/ajoe734/drts-fleet-platform/pull/3662)／[#3653](https://github.com/ajoe734/drts-fleet-platform/pull/3653) | 理解／輸出分開記錄正確；尚無可取得的真人混語與獨立輸出品質驗收，corpus 快照仍 0。 |

團隊提交與合併紀錄：[PR #3631 回覆](https://github.com/ajoe734/drts-fleet-platform/pull/3631#issuecomment-7516657694)。本輪沒有改寫開發者的 R01 歷史文件；原文件「待 ChatGPT 複驗」欄位的最新結果以此索引及 R02 為準。原 F01/F03/F10/F12 不應再被描述為完全未處理，剩餘子項與新整合回歸亦不能被修復摘要蓋掉。

精確原始碼、修復信用、影響與重驗條件見 [R02 第 3 節](voice-llm-redesign-progress-reverification-20261208-r02.md#3-f01f14-第二輪逐項判定)；完整 33 任務及 86 案責任也在 R02。原始報告與 probe 保留供版本比較，不代表最新現況。

## 4. 什麼樣的回覆足以複驗

### 4.1 接受或部分接受後修正

- 具體指出改了哪個正式入口、caller/callee、資料表約束或授權來源；說明重用哪些現有能力及移除哪些失效路徑。
- 列出原查核 SHA、修正候選完整 SHA、PR，以及同一觸發情境在修前／修後的結果。未能動態重現時提供精確靜態證據與具體缺少條件，不能把依賴安裝失敗當成缺陷重現。
- 執行正式程式路徑，只替換真外部邊界；confirmation、qualification、repository、ownership 等受測邏輯不能被成功 mock 取代。
- DB 類項目用正式 migration 與 repository；UI 類項目核對正式 API 與真元件；真 provider、PSTN、混語、相對位置各交出其要求的證據層級。
- 同時驗合法成功、必要拒絕、競態／重送／重啟及原有已修項回歸。每項結果用原 [驗收狀態](target-voice-customer-service-acceptance.md#42-結果狀態) 記錄 `passed/failed/blocked/not_run/not_applicable`；`skip` 另列執行原因，不能計為 passed。

F03 原 [probe](evidence/voice-llm-redesign-20261208-scheduler-probe.mjs) 與 [JSON](evidence/voice-llm-redesign-20261208-scheduler-probe.json) 是原始診斷紀錄，須保留。修正版因 source hash 變化而拒跑舊 probe 是版本保護，不是修正通過證據。請另存修後候選、必要的 probe 變更與結果；至少驗 MR、RMR、RRM、重複 call_id、取消和斷線，避免只更新 hash 就宣告通過。

### 4.2 對 ChatGPT 的查核有不同意見

請精確引用原 finding 的哪一句有問題，並區分以下情況：

| 異議情況 | 所需回覆 |
| --- | --- |
| 原查核版本判讀錯誤 | 提供同一原 SHA 的檔案、symbol、完整正式呼叫鏈與反證；若有條件成立，指出配置及適用範圍 |
| 後來版本已修正 | 提供新候選、修正 diff 與回歸；這是版本進展，不足以單獨證明原報告錯誤 |
| 報告漏讀既有驗收證據 | 提供不可變 run/job/artifact、受測 SHA、環境與覆蓋情境，讓 ChatGPT 確認它是否正好驗到該項 |
| 產品語意有不同解讀 | 引用適用的使用者決議與正式規格，說明衝突；依既有協作規則處理，不自行退回數字分類器或永久雙入口 |
| 原判斷只對部分範圍成立 | 明列成立／不成立的 provider、產品、狀態或執行路徑，保留仍未解的部分 |

不能只以「CI 全綠」「這是預期行為」「本機正常」或 PR 標題作為反證；請附與該 finding 因果關係一致的證據。ChatGPT 應以證據重新判讀，接受成立的異議並修訂報告，不要求團隊一律照單接受。

## 5. 可複製的開發回覆模板

複製以下段落到原 task artifact 或新的回覆文件。每個相關 finding 都要有明確對應；不能以一段「全部修完」取代逐項結果。

```markdown
## Fxx — 回覆輪次 R01

- 回覆者／原任務 owner：
- 回覆日期與時間（Asia/Taipei）：
- 原 VCS 任務及 reviewer：
- 回覆類型：接受並修正／部分同意／有異議／補驗收證據
- 原報告固定連結與具體主張：
- 原查核產品完整 SHA：
- 本次修正或反證候選完整 SHA／分支／PR：
- 必要時的部署來源 SHA／revision／provider profile／資料版本：
- 同意與不同意的範圍：

### 正式呼叫鏈與修正／反證

- 入口 → caller → callee → repository／外部邊界：
- 固定 SHA 的檔案、symbol、契約或 migration：
- 根因與修正，或原判讀不成立的證據：
- 沿用能力、移除路徑與受影響 consumers：

### 修前／修後或反證結果

| Finding 子項／VA 案例 | 原版本結果 | 新版本／反證結果 | 命令、環境、退出碼、run/job/artifact | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 填實際子項 | passed/failed/blocked/not_run/not_applicable | 同左 | 完整版本與證據位置 | 不留假 passed |

- 使用替身的邊界與未替換的受測邏輯：
- 重放、競態、拒絕情境及原有已修項回歸：
- 證據內容 hash／受控存取位置（如適用）：
- 尚未完成項、原因與下一個可驗證動作：
- 請 ChatGPT 重查的具體問題：

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：
- 判讀：維持原 finding／部分消除／已消除／原判斷需修訂／仍待證據
- 理由、支持證據與仍未覆蓋項：
- 如須更正原報告：原句、更正內容及證據：
- 原 VCS 任務 required_acceptance 的影響：
```

錄音、電話號碼、OTP、完整地址及內部案件內容依 [既有證據規範](target-voice-customer-service-acceptance.md#41-一個案例的必要證據) 保存在受控位置；repo 僅放可公開的去識別化摘要、引用與 hash。缺少有權限可讀的證據時，記錄具體限制，不填虛構通過。

## 6. ChatGPT 複驗與判讀修訂規則

1. **每輪固定候選。**複驗讀取團隊提交的完整 SHA，記錄 reviewer 實際閱讀或重跑的範圍。候選改動後，依受影響範圍重驗，不把舊候選的通過結果移植到新候選。
2. **保留原事實與回覆歷史。**原報告、原 probe／結果、開發者不同意見及每輪複驗都保留版本。若原判斷有誤，明示更正原句、依據與版本；不悄悄刪除異議或重編 F 編號。
3. **部分修復仍列剩餘項。**例如 F06 的自然確認受理、合法 proposal 狀態、持久 receipt 及跨 request 去重，各自提供證據；不能以其中一項通過關閉整組。
4. **「已消除」有範圍。**只有該 finding 的觸發行為及必要回歸在指定候選得到充分證據，才記為已消除。純靜態複驗只支持讀碼結論，仍缺的動態驗收照列；F14 等證據缺口須補到對應驗收層級。
5. **不混用完成層級。**ChatGPT 複驗、正式 reviewer approve、CI、merge、部署與 D2–D4 實測分列。單一 finding 結案不等於原任務 done，更不等於 86 個 VA 案例或整套客服已完成。
6. **必要時修訂主報告。**在主報告加入日期、複驗文件與候選連結，明示哪些判讀已被新證據更新；保留初次查核的版本邊界。若仍有產品語意衝突，沿原協作規則處理，其他無依賴修正繼續。

初版未替團隊預填承諾；ChatGPT依實際回覆、程式與診斷更新第3節，最新為R03，R02保留歷史。後續修正或異議請引用R03具體子項與完整候選SHA，保留已修信用，不以新摘要抹去未解項。
