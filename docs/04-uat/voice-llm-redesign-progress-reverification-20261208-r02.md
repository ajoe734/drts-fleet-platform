# 持續對話式 LLM 語音客服：進度、完整性與第二輪複驗 R02

> **後續複驗（ChatGPT，2026-12-09 R03）：**[第三輪完整報告](voice-llm-redesign-progress-reverification-20261209-r03.md)已按f0cc6fb重新判讀；R02四個domain診斷與F07舊lease問題已修，F02/#3669已合併但標準main仍有新確認接線缺口。本文與原probe保留當時版本事實，請勿沿用為目前缺陷清單。

- 驗證編號：`VOICE-LLM-VERIFY-20261208-R02`；這是驗證文件編號，不是新增開發任務或任務狀態。
- **驗證者：ChatGPT（OpenAI，本次對話主審；分工交叉核對後由主審整合）。**
- 日期：2026-12-08，全文時間採 **Asia/Taipei**。
- Repository：[`ajoe734/drts-fleet-platform`](https://github.com/ajoe734/drts-fleet-platform)。
- 主要受審產品版本：[`56aa5fa16f571559016e13d3b6448fb303658cfc`][source-base]（20:52:49，#3651 合併）。
- 查核期間新增版本：[`fd1c40e9c56d534b9ba2c860fcae99f939cc51b3`][source-latest]（21:23:56，#3670 QUERY）。逐檔比較只新增 query port 與其測試，未變更本次兩個 probe 的受測檔案及下述既有正式 caller；本報告另納入該交付，**不把有限 probe 擴稱為整個最新版本的驗收**。
- 原報告：[第一輪 F01–F14](voice-llm-redesign-completion-audit-20261208.md)；[已合併 PR #3631](https://github.com/ajoe734/drts-fleet-platform/pull/3631)；[開發回覆與複驗索引](voice-llm-redesign-verification-feedback-20261208.md)。
- 本次工作：唯讀產品審查、有限診斷與文件更新；沒有修改產品實作、部署、開啟 provider、寄發 OTP、呼叫 PSP 或撥打電話，也沒有更動正式任務板。

## 1. 結論：方向符合規劃，已有實質交付，完整服務尚未驗收

**目前不能判定「都已開發完成」。較準確的進度是：主要元件大量落碼、若干正式路徑缺陷已修復，正在收斂正式組裝與業務交易；原生語音啟用、完整電話旅程及國台語／地點實測仍未完成證據閉合。**

這一輪不沿用早上的缺陷清單當成現況。main 建立 hosted native access 的缺口、工具排程的循環等待、案件的 ownership／等待持久化、多資源 API 投影，都有可核對的修復。建單、回撥、退款、地理解析也有局部修復；詳見第 3 節。團隊已收到原報告、提交書面回覆並合併修正，不能再以舊索引的「尚未提交」判斷團隊沒有處理。[團隊交付回覆][team-merged]

同時，這輪在正式 domain caller 找到四個可有限重現的問題：**已完成操作的 recovered receipt 仍會再呼叫 effect、OTP 未由正式 handler 送出且跨請求遺失、取消前讀取失敗仍呼叫取消、現行退款政策額度移除仍沿用舊 proposal 額度。**另有確認回讀、交易鎖、正式 port 接線、PBX lease 與地點證據來源等靜態缺口。這些不能靠「PR 已合併」或單一 port 單測通過消除。[本輪 domain 結果](evidence/voice-llm-redesign-20261208-r02-domain-probe.json)

部署也要精確區分：**voice-media-worker 已部署至 shared dev，部署紀錄卻明確把 native route 停用。**這不是「完全沒部署」，也不是「語音客服已可服務」。部署來源還落後本次最新 dev；第 4 節記錄實際 revision、設定與 CI。[部署 job][deploy-job]

### 1.1 依原規劃看，哪些方向有保持

| 原使用者要求 | 本次判讀 | 完成前還需要什麼 |
| --- | --- | --- |
| LLM 在持續對話中理解需求並選工具，不要求客戶選數字類別 | 19-tool registry、native session／tool result 設計符合；未見新方案改回數字菜單作正式業務路由 | 將各 leaf port 接入同一正式 caller，證明多意圖與更正可在同一 session 完成 |
| 預約、查詢、修改、取消、案件等由 AI 完成 | 已有工具及業務實作；不能因功能名稱存在就認定完整 | 修正 F04–F06、F08–F11，驗真正資料、派車與 receipt |
| 明確提供轉人工工具，乘客要求或 LLM 自主選擇 | registry 明寫 `request_handoff` 的兩種使用情境 | 完成真 PBX 雙向媒體與新 lease 的接續，不能把排隊／接通中說成已接通 |
| 國台語混雜、不中斷對話 | native provider、語言證據欄位與分層評估已做 | 真人混語輸入、否定／更正／數字／噪音、獨立輸出品質驗收 |
| 地標、交叉口、便當店旁等模糊位置 | 已保留描述及關係，也會拒絕缺少證明的條件 | 把真實 provider／場域資料接到相對位置、入口、無障礙與可停靠的驗證欄位 |
| 盤點可重用功能，淘汰錯誤舊路徑，不永久雙入口 | 有 53 項處置規劃，原分類器已有移除工作；底層訂單、案件、PSP 等有沿用 | COMPOSE 完成後執行 CLEANUP，交出每項去留、正式 caller 與 frozen F |
| 最大化 agent 平行工作 | 33 項任務、scope 與依賴已定義；大量 leaf PR 交付符合安排 | 共用檔交單一整合者，後段同一 F 的驗收不可用不同版本綠燈拼接 |

來源：[工具契約／handoff 規則][tool-contract]、[目標架構](../02-architecture/target-voice-customer-service-architecture.md)、[原盤點](../03-runbooks/voice-architecture-inventory-and-selective-refactoring.md)、[33 任務規劃](../03-runbooks/target-voice-customer-service-execution-tasks.md)。授權、版本、費用、確認的確定性檢查是工具執行邊界，不等同讓乘客使用傳統意圖分類器。

## 2. 版本與證據不能混用

| 層級 | 本次已確認 | 不可據此推定 |
| --- | --- | --- |
| 原始碼 | 沿正式 server／controller → port → service → repository 查核；對照 merged 與 open candidate | 看見 port 或 fixture 不等於正式 caller 已使用 |
| 有限診斷 | 實際載入兩個 production 類別，控制 upstream／I/O；7 個 scheduler 情境及 4 個 domain 診斷 | 不是真 OTP、DB transaction、PSP、PSTN 或完整 native provider 驗收 |
| Hosted CI | 實際讀取 PostgreSQL job 與候選 typecheck／guard 失敗 log | 整個 run 取消不抹去已成功 job；單個成功 job也不等於完整 release |
| 部署 | worker revision 切流量成功；native flags 為 false | 不代表目前最新 dev 已部署，也不代表 native 端到端可用 |
| 實測驗收 | 已有規格、合成 fixture、分層及證據流程 | 尚未找到完整同一 frozen F 的 86 案驗收包；這不等同宣稱團隊從未執行測試 |

所有下方 source links 固定到受審 SHA；PR、CI 與部署狀態是讀取當下快照。新版本若修復，應附新 SHA／呼叫鏈／重驗資料，再由 ChatGPT 修訂對應結論。

## 3. F01–F14 第二輪逐項判定

| Finding | 已修復／可保留的成果 | 本輪尚缺或新發現 | R02 判定 |
| --- | --- | --- | --- |
| F01 啟動／transport | main 已建立 hosted native access／factory | 真啟用尚缺設定；strict readiness 仍引用舊 ASR capability | 原 main 缺口已修；整體 readiness 未完成 |
| F02 自然語音確認 | 新 confirmation／utterance guard 元件已合併 | 正式 readback、source refs 未接；#3669 還有 main player、播放邊界及 CI 問題 | 未完成 |
| F03 工具排程 | 正式 scheduler 修正 prior-read snapshot | 真 provider 跨 response、timeout、完整取消／重連仍屬後段驗收 | 原有限重現缺陷已消除；7 案通過 |
| F04 身分／OTP | AUTH leaf 有 challenge driver 與資源授權檢查 | 正式 caller 仍用每 request Map；未送 OTP；新 port 也需持久 challenge | 未完成，有限診斷重現 |
| F05 建單／預約 | 假電話移除；必填欄位、scheduled validator 已修 | 繞過完整 qualification；canonical reservation 時間仍 null | 部分修復 |
| F06 確認／effect／receipt | proposal status 約束、部分 dedup 已修 | recovered replay 再呼 effect；transaction／receipt 邊界未收斂 | 未完成，發現新整合回歸 |
| F07 轉人工 | reserve 已接受 handoff_wait | worker 未採用 takeover 回傳的新 lease／attempt；#3668 未合併 | 部分修復 |
| F08 回撥 | 前置拒絕、時間窗、durable 方法有改善 | 巢狀 session 鎖、contact revision／consent binding 不完整 | 部分修復 |
| F09 改單／取消 | luggage／capabilities 已保存；未知費用不再當零 | 改期／位置未沿完整資格；取消讀失敗仍執行；版本費用非原子檢查 | 部分修復，有限診斷重現 |
| F10 客服案件 | prepare／commit ownership 與 await persistence 已修 | 共用 F06 重播／receipt 及完整案件旅程仍需驗收 | 原兩項程式缺陷已修 |
| F11 退款 | 真 scoped grant 與提交時重驗已補 | 當前退款額度撤除仍 fallback 舊值；政策與金流鎖邊界未完整 | 部分修復，有限診斷重現 |
| F12 多資源工作台 | 真 API reader／writer 及 UI 投影已接入 | 同通兩單＋一案＋交接，以及上游權威 receipt 尚待整合驗收 | 原 API 缺口實質修復 |
| F13 模糊位置 | raw 描述、相對位置、入口等條件保留並 fail closed | 真 Geo producer 沒提供測試中的 verified metadata；場域驗收缺少 | 部分修復 |
| F14 國台語 | 理解／輸出能力分開記錄、評估規格與 cohort 改善 | corpus 的真人音訊仍記 0；不能用文字／宣告值代替音訊證據 | 能力未證實 |

### 3.1 F01–F03：正式原生語音入口與自然確認

**F01 原始 main 缺口已修。**`server.ts` 的 `createRuntimeHostedNativeVoiceAccess` 及 main composition 已把 hosted access 接上；不能再宣稱「標準 main 永遠沒有 factory」。但這不驗證帳號可用或真電話成功。[runtime access][native-main]、[main 實際使用][native-main-consumer]

另外發現 readiness 的來源仍未一致：main 把 `composeVoiceMediaProviders` 的 `productionCapable` 傳給 server；該舊 ASR／TTS composition 回 `false`，strict `/ready` 便會回 503。這是 **strict 環境的靜態整合缺口**。目前部署 `DRTS_ENV=development` 優先於 `NODE_ENV`，不能因此宣稱 shared dev 現在必定 503。[舊 capability][old-capability]、[readiness 判定][strict-ready]、[環境優先序][env-priority]

**F02 正式 source refs／回讀仍未完整。**受審 dev 的 native executor 沒傳 `sourceUtteranceRefs`，也沒提供 `playConfirmationReadback`；全 `apps/` 查找 `markProposalReadbackCompleted` 只有定義。AUTH、CONFIRM 及後續 QUERY 的新 factory 也只有元件／測試 caller，正式 `POST sessions/:sessionId/tool-executions` 仍建立既有 `VoiceDomainToolPorts`。[正式 worker caller][native-executor]、[正式 API caller][api-caller]。這符合 leaf 先交付、COMPOSE 後接線的工作分界，卻不能據此宣告正式旅程完成。

已另讀 open **#3669 head `d69bea76085d3f05404a0be146ac3ca50e8cc110`**。它補了 wiring，但還有兩個具體缺口：

1. `renderBookingWav` 只從 `options.nativeBookingWavRenderer` 取得，player 需直接注入，或由 PBX gateway 加上注入的 renderer 建立；標準 CLI `main()` 不提供這些，實際啟動仍缺播放實作。[候選 main][f02-main]
2. player 等到 WAV frame 的 `sendAudio` 完成就標 readback complete／armed；這只證明送到 wire，未證明 PBX 播放完最後一句。既有 `capturePlaybackFence`／`awaitPlaybackBoundary` 可以重用，不能用送出 callback 代替播放完成。[候選 player][f02-player]、[既有播放邊界][playback-fence]

OpenAI 新 utterance getters 尚缺正式 caller 注入的 caller leg／playback sequence／echo evidence，Gemini 也要依最終共用契約接齊。修法可以沿 native readback 或既有受控 player，但必須交出 **正式啟動 → 回讀 → 實際播放邊界 → 乘客回答來源 → 單一確認 effect** 的完整鏈；不預設必須另造 TTS 引擎。[native composition][native-composition]、[OpenAI source evidence][openai-refs]

**F03 原排程缺陷已有限複驗通過。**#3656 修正正式 scheduler 只等待當下已知的 prior reads／mutation tail，不再互等後來的 read。RRM、MR、RMR、RMRM、重複 call ID、mutation error 後 read、close-in-flight 共 7 案符合本 probe 的檢查。[正式修正][scheduler-source]、[完整結果](evidence/voice-llm-redesign-20261208-r02-scheduler-probe.json)。close 個案只證明關閉後不送 tool result、不發新 response、pending 歸零；它沒有證明取消已開始或排隊的 domain effect。這個修正應保留，不要求重寫 scheduler。

### 3.2 F04–F06：身分、建單與一次執行語意

**F04 正式 OTP 仍無法構成跨請求流程。**controller 每次請求建立 ports；舊 handler 把 challenge／verified destination 放在 instance Map，begin 生成碼卻沒呼叫已注入的 OTP service；下一請求的 instance 找不到 challenge。受控 production-class 診斷得到 begin `ok`、OTP boundary 呼叫 **0** 次、新 instance complete `IDENTITY_REQUIRED`。第二步用合成測試碼，沒有聲稱取得真簡訊。[API caller][api-caller]、[舊 identity handler][identity-old]

新 AUTH port 有實質改善，不應棄用：真正呼叫 challenge driver，也不對沒有匹配訂單資源的電話發訂單存取 grant（callback_contact 另有合理的目的別規則）；但其 `pendingChallenges` Map 仍是 complete 的前置條件，需要持久 descriptor／driver readback，才能涵蓋跨 worker、重啟。`contact_ref` 不可從 masked destination 推導真號碼。[新 AUTH][identity-new]

**F05 假電話問題已修，但建立資料不等於預約派車完成。**缺 asserted phone 現在拒絕，owned／phone／standard_taxi 及 scheduled qualification validator 有改善。正式 effect 卻沒有使用既有 `drafts.qualify()` 的產品啟用、scope、預約時間窗、位置新鮮度等完整檢查，而是自己組 qualification；service-area evaluator 缺失時還有只看座標便給 serviceable／預設 scope 的 fallback。正常 drafts 確實有 areas instance，不能說 production 每次都走假 serviceable。[建單 effect][booking-effect]、[既有完整 qualification][draft-qualification]

另一個可直接核對的資料錯位是：scheduled 建單仍寫 `reservationWindowStart/End = null`；目前預約查詢及排序實際依 `reservationWindowStart`，而此欄位為 null。時間只存在 qualification 不足以讓預約列表、排程與司機任務使用它。應重用 canonical booking／qualification／dispatch workflow，驗到真預約列表與派車，不只是 insert 成功。[建單欄位][booking-effect]、[預約查詢][reservation-reader]

**F06 是這輪最優先的共用缺陷。**confirmation service 遇到 consumed proposal 且有 receipt，會回 `{ idempotentReplay: true, recoveredReceipt }`，不執行 callback；ports 卻在 callback 未被呼叫時 fallback 執行 effect。因此「已完成，請讀取原收據」被 caller 變成「再做一次」。[service replay 分支][confirmation-replay]、[ports fallback][confirmation-consumer]

本輪直接呼叫 production ports，用符合真 service 分支的 upstream 回傳，連續兩次觀察到 **2 次新 createCase effect**，正確應是 **0 次新 effect**。這是 caller 的有限重現，沒有連真 DB 製造重複案件。真 ComplaintService 的新增與 command identity 去重路徑支持其後果風險；正式 caller 只給 `captureAudit`，沒有傳 operation command identity。[案件實作][complaint-create]、[案件 command identity][complaint-dedup]

另有交易邊界問題：ports 的 `onConfirmed: async (_tx, ...)` 忽略 transaction handle；confirmation 先鎖 session、消耗 proposal，再 await effect；業務 service 各自開 transaction，effect 的 `{ ok:false }` 普通回傳不會自行 rollback 前面的 consumption。change/cancel 成功也未完整建立 authoritative command receipt／intent 狀態，查詢或 UI 不能憑投影補成成功。[確認交易][confirmation-transaction]、[ports effect/receipt][confirmation-consumer]、[order transaction][order-transactions]、[change/cancel effect][change-cancel-effects]、[operation 查詢][operation-reader]

**要求：**replay 直接回原 receipt；正式路徑移除「callback 沒跑就再執行」的相容 fallback；以同一 operation identity 和明確 transaction／outbox 串確認、command、effect、receipt。真 DB 要驗重送、並行確認、effect 拒絕、commit 後 response 遺失、worker crash 與 pending 外部效果，不能只測新 port。

### 3.3 F07–F09：轉人工、回撥、改單與取消

**F07 reserve 的 handoff_wait 問題已修。**剩下 worker 在 `beginMediaTakeover`／API takeover 回新 lease、attempt、binding 後，沒有採用回傳值重新綁定 token／reservation，後續 bridge 與 failure closure 仍用舊上下文。#3668 有修正候選，但受審時仍 open 且 typecheck 失敗。不能沿用「reserve 固定 409」的舊結論。[reserve 修正][handoff-reserve]、[API takeover][handoff-api]、[worker bridge caller][handoff-worker]

**F08 回撥已有 durable 方法與時間窗，但正式 transaction 路徑仍不匹配。**缺服務／電話時現在會先拒絕，避免立即取消人工轉接，這部分已改善。可是 confirmation 外層已鎖 session，replace handoff 另開 transaction 又鎖同一 session；queue 設 `lock_timeout='3s'`，這個靜態呼叫鏈會等自己的外層鎖至 timeout，不是無限 hang。一般 durable callback 也另開 transaction 並鎖 session。[callback caller][callback-caller]、[handoff queue transaction][handoff-queue-lock]、[cancelHandoff 鎖鏈][handoff-cancel]、[durable callback][callback-durable]

此外，正常 contact service 要求 callback recipient revision 與 consent，caller 沒傳 `contactRevisionNumber`，也沒有完成相應 durable binding，只用新的 confirmationId 當 consentRef；替代號碼還依賴 request-local Map。這要與 F04/F06 一起修，驗原號／另一已驗證號碼、同意撤回、替代轉接成功／失敗及補償。**上述鎖與 contact 結論是完整靜態鏈核對，本次沒有開 PostgreSQL 重現 timeout。**

**F09 原漏欄位與零費用誤報有修復。**luggage／capabilities 已保存，未知取消費用現在保留 unknown。但 `pickup_point_ref` 分支只把參照寫入 addressId，其他位置分支雖會取候選，仍未完整資格驗證；改期寫非 canonical requestedAt，未完整重驗地點、scope、預約與已派車需求。[改單 effect][amend-effect]

取消還有可重現的 fail-open：讀當前訂單錯誤被 catch 成 null，所有 version／fee recheck 都放在 `if(currentOrder)` 裡，之後仍呼叫 `cancelOwnedOrder`。本輪控制該 read throw，正式 ports 仍呼叫取消 **1** 次且回 ok。即使 read 成功，expected version／fee snapshot 也未傳進同一取消 transaction，仍有檢查後狀態改變的窗口。[取消 effect][cancel-effect]。應由 canonical service 在提交邊界驗目前狀態、費用與版本；讀不到時拒絕。這不是實際取消了一張乘客訂單。

### 3.4 F10–F12：案件、退款與工作台

**F10 原 ownership／等待持久化兩項缺陷已修。**append prepare 與 commit 都查 case 授權；create／append／review case 使用 `captureAudit:true` 並等待 service 持久提交。應保留這些修改，不再用第一輪結論說「未驗權、fire-and-forget」。剩下共用 F06 的 command identity／receipt／replay 及完整 create→query→append 旅程驗收。[案件 prepare][case-prepare]、[案件 commit][case-commit]、[service 等待持久化][complaint-await]

**F11 真 grant 重驗已補，但當前政策撤除仍可能沿用舊上限。**commit 重新讀 active grant、驗撤銷／到期／resource，PaymentRefundService 也拒絕 call-bound 假 grant；這些是修復。可是目前 `runtimeMapping.voiceAutoRefundMaxMinor` 缺值時，ports fallback 回 proposal 的舊 `policyAutoMaxMinor`。probe 在 current mapping `{}`、舊上限 500、申請 100、有效 grant 下，觀察 refund effect **1** 次、回 ok；正確應拒絕自動退款或轉 review。[退款提交][refund-effect]

目前政策缺值／停用不能被解釋成沿用歷史授權；金流提交鎖內也要保證政策、grant、amount 的版本關係。保留原 PSP／journal／readback，補撤權、限額調降、並行、PSP pending、重啟恢復與 review case 金額資訊。**本輪沒有呼叫真 PSP，也沒有證明實際金錢損失。**[既有 refund service][refund-service]

**F12 後端多資源投影已實質修復。**正式 callcenter assist reader 使用 `loadVoiceCallResources`，投影多個 order／case、operation receipt、mode 與媒體 ACK；link writer 也有多資源、pending、fence 檢查。不能再說「只有 UI 改了、第二單一律失敗」。保留第一筆 singular reference 作欄位投影，不等同建立第二套業務引擎。[assist reader][assist-reader]、[callcenter writer][callcenter-writer]

剩餘驗收是同通「兩筆訂單＋一個案件＋轉人工」真 API/UI 一致性、pending 不誤報成功、資源授權隔離及交接 context；它仍依賴 F06 的真 receipt，不能只用 fixture 畫面代替。

### 3.5 F13–F14：混語與不精確地址的實際能力

**F13 原本丟失相對位置線索、缺乏條件仍放行的問題有修復。**現在 raw description、relation、mobility 會保留，補上相對位置、入口、無障礙及裸 POI 的條件檢查；未能解決的條件會要求補充，明確禁停會拒絕。一般 street_address 與 POI 的 curbside 正向證據門檻不同。[保留線索][geo-query]、[條件檢查][geo-constraints]

但通過條件讀取 `verifiedRelations`、`verifiedFeatures`、`accessiblePickup`、`curbsideStopAllowed`、`pickupPointOptions`；正常 Google provider 目前只產 `types`、`partialMatch` 等 metadata。正向單測自己填入上述 verified 欄位，不能證明真場域有這些資料。[Geo producer][geo-provider]、[正向測試 fixture][geo-tests]

因此乘客說「XX 跟 YY 路交叉口、便當店旁邊上車」，系統已有保存及追問框架，還要接上**真候選、相對關係、道路側／入口與允許停靠點**的資料及澄清過程。一般計程車和自駕核准上車點可用不同規則，但不能把附近 POI 中心點直接當已確認可上車點；也不能把「不是門口、在對面公車站後面」只驗到 opposite 就當所有關係已成立。所需的是資料接入與正式旅程，不是再加一批 fixture 欄位。

**F14 語言能力記錄改善不等於國台語驗收。**新 helper 把 understanding 和 output 分開，comparison collector 對缺資料保留未驗證；這是正確方向。`output_evidenced` 仍依呼叫者宣告的 verified language set，不能單憑該值推導真人聽得懂或聲音自然；regex helper 也不是目前 native 業務意圖分類器，不能拿它的存在推論整個方案又回到傳統分類。[語言證據 helper][language-evidence]

目前 evaluation protocol／corpus 記五個 strata 的真人音訊取得數都為 **0**，最低 holdout 合計 **130 段**（30+30+30+20+20）；理解測試與台語輸出的可懂度／自然度／語意忠實必須分開。需真人國語、台語、國台混雜、電話／噪音、否定及更正、路名與數字，配獨立標註及同一 F 的 tool／實際結果。RAG 中英混合文字測試不能當台語聲學能力證明。[語料與評估規格][eval-corpus]

## 4. 實際部署、CI 與未合併候選

### 4.1 已有 worker 部署，native 功能仍停用

本輪讀到 [Deploy — Dev run `48058889048`][deploy-run] 的 source 是 **`3c6f678e6d1f64d899ac8200c87b7f3cced134e2`**（20:21:59 觸發）。voice worker build、DB migration、Deploy services、Dev health check 各 job 成功；21:20:27 日誌顯示 **`drts-dev-voice-media-worker-00002-wrv` 已切 100% 流量**，API revision 為 `drts-dev-api-00336-ffn`。這個來源早於 RAG／OpenAI／LANGUAGE／CONFIRM／QUERY 後續合併，不能當最新候選已部署。[部署細節][deploy-job]

同一 job 明確記錄 internal key、OpenAI key、Gemini key 對應 secret metadata 未找到，internal endpoints 保持 locked，`native_route_enabled="false"`；兩個 native enable flags 由此設定。**只核對名稱存在狀態與旗標，沒有讀取 secret 值。**現有 resolver 以 OpenAI secret 決定 enable；若最後選 Gemini profile，也要完成一致的啟用及驗收。[resolver][secret-resolver]

沒有從這些紀錄推定 SIP trunk、真人座席或營運資料一定不存在；它們的可用配置、實際進線及接通證據仍須 READINESS／TELEPHONY 提供。此前的 readiness 文件是 13:07–13:46 歷史快照，應保留時間並引用本輪更新，不能繼續當晚間現況。

### 4.2 已有真 PostgreSQL CI，也有需要處理的候選失敗

| 版本／PR | 已查驗證據 | 判讀 |
| --- | --- | --- |
| #3657 final head `56178b324e3582fea3cb8e265843a093faada82f` | [PG job `147302010075`][pg-fix]：PostGIS 16、V0147、command/crash 15/15、race/fault 32/32、API integration 53 files／372 tests、PG UAT 2 files／5 tests | 具體 DB 回歸信用，不等於已驗所有本輪 caller 缺口 |
| 受審 `56aa5fa…` | [PG job `147473922301`][pg-base] 成功，含同類實際 DB 證據；build/typecheck/lint 成功；整個 [run `48064192927`][ci-base] 後被更新取消 | 不能說沒有真 DB 測試，也不能說整套同 SHA 全綠完成 |
| #3669 F02，head `d69bea76085d3f05404a0be146ac3ca50e8cc110` | [typecheck `147399951636`][ci-f02]：測試使用不存在的 `respond_confirmation`，實際工具為 `respond_to_confirmation`，另有 event／capability／truncation 型別錯誤 | 有真契約錯誤，非單純等待 CI；還需處理第 3.1 節正式 player 問題 |
| #3668 F07，head `9dea646ba4a6f6d3589369bd067843cc90d157e5` | [typecheck `147383100710`][ci-f07]：`PbxAnsweredAgentLeg` 的不存在欄位、capability／admission mocks 與契約不符 | 候選未完成，需依真契約收斂 |
| #3667，head `c752a1ae9efa860a7e8fcc12cfd09ad9c7093904` | [guard `147465995501`][ci-governance] 指出 retention sweep、knowledge submit、suggestAliases 三個 POST 未被既有 idempotency 分類保護；另有 UI catalogue／Agency 測試失敗 | 逐一查真 mutation 語意或修正合理分類；不能把所有失敗統稱 voice runtime bug，也不能說可直接合併 |

團隊較早留言曾說候選只是等 CI；本表依實際後續 log 更新。#3667–#3669 的狀態與後續 run 刷新紀錄列於下方補充；不以舊結果預先判定新候選。

以下刷新時間為 **2026-12-08 21:38:13（Asia/Taipei）**；時間與 head 只描述本次觀察。

| 來源 | 觀察到的 head／候選 | 狀態與限制 |
| --- | --- | --- |
| [PR #3667](https://github.com/ajoe734/drts-fleet-platform/pull/3667) | `c752a1ae9efa860a7e8fcc12cfd09ad9c7093904` | 仍 open、未合併；[整合 CI](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48051926349) 已 failure。需處理新增治理 POST 的冪等 guard 分類、UX case count 與 UI 失敗；不能描述成只是等 CI。 |
| [PR #3668](https://github.com/ajoe734/drts-fleet-platform/pull/3668) | `9dea646ba4a6f6d3589369bd067843cc90d157e5` | 仍 open、未合併；[typecheck job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48031873437/job/147383100710) 有 `bridgeId`／PBX admission／capability mock 型別不符。 |
| [PR #3669](https://github.com/ajoe734/drts-fleet-platform/pull/3669) | `d69bea76085d3f05404a0be146ac3ca50e8cc110` | 仍 open、未合併；[typecheck job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48033027331/job/147399951636) 有 `respond_confirmation` 與正式 `respond_to_confirmation` 名稱不符，以及 native event／capability／truncation 型別錯誤。 |
| [最新 dev CI 48069717591](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48069717591) | `fd1c40e9c56d534b9ba2c860fcae99f939cc51b3` | queued，conclusion 為 null；GitHub 最後更新 21:26:16。本次尚未取得此最新 dev 的完整綠燈。 |
| [Deploy — Dev 48058889048](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48058889048) | `3c6f678e6d1f64d899ac8200c87b7f3cced134e2` | 21:33:11 已 completed／failure；worker build、DB migration、Deploy services 與 health 均 success，失敗發生在其後的 quote-expiry 與 operational acceptance。 |

部署整體紅燈的直接證據為 [quote-expiry job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48058889048/job/147488500426) 與 [operational acceptance job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48058889048/job/147488500467)：Passenger UI 等待「我已閱讀並同意」或「示範上車地點」的 locator，30 秒仍未出現。前者 1 個案例失敗、後者 2 個案例失敗。這能證明 shared-dev 後續驗收未通過；尚不能僅由該 log 判定是 UI、資料、導頁或測試選擇器哪一項根因，也不能將其改寫成 voice worker 部署失敗。

## 5. 原 33 項任務的完整交付映射

本表由 ChatGPT 依原始 [33 項 task manifest](https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/docs/03-runbooks/target-voice-customer-service-task-manifest.json)、[工作包規格](https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/docs/03-runbooks/target-voice-customer-service-execution-tasks.md)、程式、PR 與實際 CI job log 重新核對。主要程式檢查固定於 `56aa5fa16f571559016e13d3b6448fb303658cfc`；另列檢查期間已合併的 QUERY 增量 `fd1c40e9c56d534b9ba2c860fcae99f939cc51b3`。PR／run 狀態刷新至 **2026-12-08 21:38:13（Asia/Taipei）**。

這是「可核對的交付及尚缺驗收」對照，**不是正式任務板狀態，也不是完成率**。專屬 PR 數量不能換算成任務完成百分比；同一 PR 可以承載多項責任，一項任務也可能跨多個 PR。[PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625)、[PR #3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) 已包含可重用的領域實作，後續工作應沿用原任務 ID 補齊缺口；不能因某個原先規劃的檔名不存在，就判定功能完全未做或要求重寫。

| 原任務 ID | 原責任 | 已觀察到的交付 | 仍需補齊或核對的完成條件 |
| --- | --- | --- | --- |
| VCS-REGISTER-001 | 沿既有任務板登錄 | [PR #3627](https://github.com/ajoe734/drts-fleet-platform/pull/3627)、[PR #3630](https://github.com/ajoe734/drts-fleet-platform/pull/3630) 已合併；團隊在 [PR #3631](https://github.com/ajoe734/drts-fleet-platform/pull/3631) 回報已把驗證註記同步至既有任務。 | 仍需有權 operator 的 apply／verify 與當前 live board 證據；本次無法直接讀取正式任務板，不代填或推定其狀態。 |
| VCS-CONTRACT-001 | 唯一工具與模組契約 | [PR #3638](https://github.com/ajoe734/drts-fleet-platform/pull/3638) 已合併，已有 19 個工具的 registry 與 typed ports。 | 逐一確認正式 caller 使用同一工具名稱與型別；F02 候選的工具名稱／測試型別目前尚未通過 CI。 |
| VCS-READINESS-001 | 環境與外部資源盤點 | [PR #3650](https://github.com/ajoe734/drts-fleet-platform/pull/3650) 已合併，已有 readiness 文件。 | 更新部署、EVAL、後續修正的時間切片；把已知、已部署、已啟用、未取得存取證據分開。 |
| VCS-EVAL-001 | 86 案例與評測資料 | [PR #3653](https://github.com/ajoe734/drts-fleet-platform/pull/3653) 已合併，已有 protocol、fixtures 與初始證據格式。 | 繼續備妥真人音檔、分層抽樣、雙評分與證據產出方式；規格與合成素材不等於正式驗收完成。 |
| VCS-STATE-001 | 多工作狀態與持久化 | [PR #3640](https://github.com/ajoe734/drts-fleet-platform/pull/3640) 的 state port／測試及 [PR #3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) 的 repository 修正已合併。 | 核對正式會話路徑的交易、CAS、重送去重、schema 與 hosted persistence；不能以 port 存在代替接線與持久化驗收。 |
| VCS-AUTH-001 | 身分、代理授權與聯絡方式 | [PR #3648](https://github.com/ajoe734/drts-fleet-platform/pull/3648) 的 identity port／測試已合併。 | 由 COMPOSE 接上實際 controller／provider 路徑；補齊持久化 OTP、聯絡方式、代理授權及歷史存取範圍的證據。 |
| VCS-CONFIRM-001 | 自然語音確認與命令受理 | [PR #3651](https://github.com/ajoe734/drts-fleet-platform/pull/3651) 的確認 port／測試已合併；[PR #3669](https://github.com/ajoe734/drts-fleet-platform/pull/3669) 是仍開啟的 F02 正式回讀接線候選。 | 修復 F02 CI，確認實際播放完成、使用者確認、action command 與領域執行均綁定同一內容與版本。 |
| VCS-ORDERCORE-001 | 共用正式交易接縫 | [PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625)、[PR #3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) 已提供訂單準備、資格與領域交易的可重用成果。 | 沿用既有成果，核對各產品共用交易、授權、容量／資格與收據的一致性；不可把尚缺整體驗收寫成全部未做。 |
| VCS-BOOK-001 | 即時／預約建單 | [PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625)、[PR #3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) 已有 booking 與資格相關實作及修正。 | 驗證產品規則、實際受理、容量／預約、派車及正式收據的完整路徑；補足領域盤點指出的實質缺口。 |
| VCS-QUERY-001 | 查單、車況、費用與收據 | [PR #3670](https://github.com/ajoe734/drts-fleet-platform/pull/3670) 在固定來源 56aa 時尚未合併；複查期間已合併為 fd1c40e，新增 query port 與測試。 | 此 PR 未更動 controller 接線，仍需由正式對話工具路徑消費，並核對乘客公開投影與權限；其最新 dev CI 尚在排隊。 |
| VCS-CHANGE-001 | 修改與取消 | [PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625)、[PR #3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) 已有 amend／cancel 與政策相關修正。 | 逐項核對可修改欄位、政策、訂單／報價版本、真正交易與回覆收據；保留有效既有程式。 |
| VCS-CASE-001 | 客訴與遺失物 | [PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625)、[PR #3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) 已有建案及客訴修正。 | 驗證持久化、所有權、重送冪等、補件與乘客可見進度的完整責任。 |
| VCS-REFUND-001 | 退款與送審 | [PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625)、[PR #3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) 已修正 policy／grant，並可重用原有 PSP journal。 | 補齊實際政策權限、退款送審、PSP 執行、unknown 結果查回及恢復證據。 |
| VCS-HANDOFF-001 | 人工排隊與承接協調 | [PR #3652](https://github.com/ajoe734/drts-fleet-platform/pull/3652) 的協調 port／media ACK 測試已合併；F07 [PR #3668](https://github.com/ajoe734/drts-fleet-platform/pull/3668) 尚未合併。 | 驗證同一 handoff attempt 的排隊、承接、租約重綁、撤回／回撥替代及恢復；完成 F07 正式接線。 |
| VCS-CALLBACK-001 | 回撥與取代排隊 | [PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625)、[PR #3657](https://github.com/ajoe734/drts-fleet-platform/pull/3657) 已有 callback 修正。 | 核對自然確認、已驗證聯絡方式、持久化與同一交易內取代原排隊的行為。 |
| VCS-OPENAI-001 | OpenAI 原生會話 | [PR #3664](https://github.com/ajoe734/drts-fleet-platform/pull/3664) 的原生事件／工具會話實作與測試已合併。 | 在所選正式 profile 上完成真 provider 的持續對話、工具結果、音訊與中斷旅程；單元測試不代表已啟用。 |
| VCS-GEMINI-001 | Gemini 原生會話 | [PR #3646](https://github.com/ajoe734/drts-fleet-platform/pull/3646) 的共同契約與測試已合併。 | 若列入本次上線範圍，須提供已配置 Gemini 的正式驗收；若未列入，明確記錄 scope，不宣稱已驗證。 |
| VCS-TRANSPORT-001 | 正式網路 transport | [PR #3643](https://github.com/ajoe734/drts-fleet-platform/pull/3643) 已抽取網路 transport；[PR #3644](https://github.com/ajoe734/drts-fleet-platform/pull/3644) 已合併 worker main／部署；[PR #3667](https://github.com/ajoe734/drts-fleet-platform/pull/3667) 的整合候選仍開啟。 | 收斂為單一正式 profile／連線配置與 composition；解決 #3667 的 CI 與接縫差異，避免永久雙入口。 |
| VCS-AUDIO-001 | 播放、插話與關鍵回讀 | [PR #3654](https://github.com/ajoe734/drts-fleet-platform/pull/3654) 與 F03 [PR #3656](https://github.com/ajoe734/drts-fleet-platform/pull/3656) 已合併；F02 [PR #3669](https://github.com/ajoe734/drts-fleet-platform/pull/3669) 尚未合併。 | 驗證真實 playback／stop ACK、回讀來源及插話後的確認失效；不能以排程器測試代替完整媒體證據。 |
| VCS-GEO-001 | 模糊位置與上車資格 | [PR #3649](https://github.com/ajoe734/drts-fleet-platform/pull/3649) 已合併。 | 依程式複核結論修正相對位置／路口／地標與產品上車資格，再以實際位置候選與現地可上車性收證。 |
| VCS-LANGUAGE-001 | 國台語／混語能力 | [PR #3662](https://github.com/ajoe734/drts-fleet-platform/pull/3662) 的 capability／collector 修正已合併。 | 以真人分層語料驗證理解與輸出；能力宣告、指標收集或誠實標示 unknown，均不能單獨證明混語能力已達標。 |
| VCS-RAG-001 | 乘客知識查詢 | [PR #3661](https://github.com/ajoe734/drts-fleet-platform/pull/3661) 的混語／範圍測試已合併；[PR #3667](https://github.com/ajoe734/drts-fleet-platform/pull/3667) 的治理擴充仍開啟。 | 核對正式同一會話中的知識引用、乘客範圍與版本；治理新增 POST 的冪等 guard 分類須修正或提供有證據的例外。 |
| VCS-PBX-001 | 人工媒體接手 | [PR #3658](https://github.com/ajoe734/drts-fleet-platform/pull/3658) 的 PBX 測試已合併；[PR #3668](https://github.com/ajoe734/drts-fleet-platform/pull/3668) 是未合併的 worker／API lease 接線候選。 | 完成實際 carrier／SIP／客服席位的雙向音訊、proof／activation、租約接手與恢復驗收。 |
| VCS-RECORDING-001 | 錄音與目的別同意 | [PR #3642](https://github.com/ajoe734/drts-fleet-platform/pull/3642) 的 consent／context 已合併。 | 自然語意同意 recorder 尚無正式 caller，需 COMPOSE 接入；保留已接的 PBX recording source／continuation，再驗同通回讀、交接與同意證據。 |
| VCS-UI-001 | 客服多工作畫面 | [PR #3645](https://github.com/ajoe734/drts-fleet-platform/pull/3645) 已合併 UI；F12 [PR #3660](https://github.com/ajoe734/drts-fleet-platform/pull/3660) 已合併多資源 API 投影。 | 核對實際多工作生命週期、後端資料語意、收據、排隊／回撥與人工續接；不是只驗欄位存在。 |
| VCS-COMPOSE-001 | 單一正式接線 | [PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625)、[PR #3644](https://github.com/ajoe734/drts-fleet-platform/pull/3644) 及後續修正已提供多個正式路徑元件。 | 此任務負責把 ports、API、worker、工具與 UI 接成唯一產品路徑；本次未找到可核對的完整 COMPOSE 驗收包。 |
| VCS-CLEANUP-001 | 清理與凍結候選 | [PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625) 已移除舊分類器的一部分既有路徑，不能忽略這項完成工作。 | 提交逐項移除／保留證據、正式 runtime manifest 與凍結 F；本次未找到可核對的完整清理與 release-candidate 證據。 |
| VCS-DBQA-001 | 真 DB 與競態驗收 | 已有實際 PostgreSQL／PostGIS CI 記錄，可重用既有 migration、crash、race 與 UAT 測試。 | 在同一凍結 F 上完成所屬 5 個 VA 案例的正式證據包；既有不同 SHA 的 CI 不直接等於此任務完成。 |
| VCS-INTEGRATION-001 | 真 provider 與正式入口 | 已有多項 contract／integration 測試，worker 也確實部署過。 | 在同一 F、已啟用的正式 provider／native 入口上完成 8 案例；目前所查部署的 native flags 為 false。 |
| VCS-JOURNEYQA-001 | 語音業務旅程 | 已有工具、領域及確認等元件成果與案例規格。 | 完成同一 F 的 38 個 L／B／C／S 案例，提供真實會話、領域副作用、版本與收據關聯證據。 |
| VCS-TELEPHONY-001 | 真電話與人工承接 | 已有 PBX 程式、測試與已部署 worker。 | 完成同一 F 的 13 個 H／R09 案例；須有真 carrier／SIP／客服席位／雙向媒體證據。 |
| VCS-LANGGEOQA-001 | 真人混語與模糊地點 | 19 個 M／G 案例與分層規格已定義。 | 補齊真人語料、獨立評分／仲裁，以及國台語、混語、路口／地標／更正／可上車位置的實測證據。 |
| VCS-RELEASE-001 | 切換、恢復與完整服務收證 | 上線條件與責任已有原始規劃。 | 完成 A07／A08、86 案例完整對照、範圍／配置、切換與恢復演練、限定範圍試營運證據後再作 release 判定。 |

## 6. 還缺的驗收包與清理證據

原計畫的 86 個 VA 案例仍是完成邊界。`initial-evidence-ledger.json` 有 86 筆 `not_run`、frozen F 為 null，但 protocol 明定它是**初始 fixture**，真正 W7 結果另存受控 artifact，不能覆寫模板。因此本輪結論是：**在已讀 repo、PR、CI、回覆中，尚未找到可取得且完整的同一 frozen F 驗收包**，不是「完全沒有測過」。[驗收 evidence 流程][eval-freeze]

依 [驗收規格](https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/docs/04-uat/target-voice-customer-service-acceptance.md)與 [initial evidence ledger](https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/tests/fixtures/voice-customer-service/initial-evidence-ledger.json)，86 個 case ID 的完整驗收 owner 已經拆好，應沿用既有任務，不另建一份平行任務板。

| 完整驗收 owner | 案例 | 數量 | 應提交的核心成果 |
| --- | --- | ---: | --- |
| VCS-JOURNEYQA-001 | VA-L01–L09、VA-B01–B12、VA-C01–C12、VA-S01–S05 | 38 | 持續對話、多工作、自然確認、建單／預約、修改／取消、案件等完整旅程與正式收據。 |
| VCS-TELEPHONY-001 | VA-H01–H12、VA-R09 | 13 | 真 SIP／PSTN、客服席位、轉人工／回撥、雙向媒體、掛斷與異常恢復。 |
| VCS-LANGGEOQA-001 | VA-M01–M08、VA-G01–G11 | 19 | 真人國台語與混語、位置歧義／更正、實際可上車性及獨立評分。 |
| VCS-INTEGRATION-001 | VA-R01、R03、R05、R06；VA-A01、A02、A04、A05 | 8 | 已啟用的真 provider、正式入口、工具／事件、配置與證據鏈。 |
| VCS-DBQA-001 | VA-R02、R04、R07、R08；VA-A06 | 5 | 同一候選的真 DB migration、競態／故障恢復、命令與收據一致性。 |
| VCS-CLEANUP-001 | VA-A03 | 1 | 舊路徑清理、單一正式 runtime 與凍結候選。 |
| VCS-RELEASE-001 | VA-A07、VA-A08 | 2 | 切換／恢復、範圍與放行依據、完整證據索引。 |
| **合計** | **86 個不重複 case ID** | **86** | **各 owner 依各案例的 required_evidence_levels 收證。** |

正式 W7 要綁定 CLEANUP 合併後的凍結候選 **F**、provider profile、prompt／tool schema 版本及明確產品／線路範圍；產品碼在驗收中若再變動，應依 protocol 重新凍結為 F2，不能把不同 SHA、不同配置的綠燈拼成同一候選通過。

CLEANUP 還需把原 53 項 inventory 各自的 caller／保留理由／移除結果交清楚，包含舊 route、alias、flag、env、export 及相反期待的測試；再記錄 frozen F 與 runtime manifest。**不是要求把正常訂單、PSP、Geo、權限整片重寫，也不是要求每一項有一張新 PR。**新 port 在 leaf 階段暫未接入是依賴安排；若整體宣告完成時仍兩種正式組裝並存，才違反單一入口的收斂目標。[CLEANUP 要求][task-manifest]

本輪也定位到仍待收斂的具體 caller：main 仍建立舊 ASR → `VoiceCallTurnCoordinator` → `VoiceSessionComposer`，MediaWorkerServer 的既有入口仍會 attach；它在非 strict fixture 配置可用，在 strict 配置會拒絕，需 CLEANUP 交出移除／隔離結果。[舊組裝][legacy-composition]、[attach caller][legacy-attach]。這項殘留不構成「新方案恢復傳統分類器」的證據。

錄音方面，`createNaturalRecordingConsentRecorder` 目前只有 unit caller；main 仍使用 `attachPbxRecordingConsent`，所以自然語意同意元件還要接入。既有 PBX recording source／continuation 已有正式接線，應沿用並在同通旅程驗證。[自然同意元件][natural-recording]、[main 錄音接線][recording-main]

RAG／錄音／營運可用性也不能漏掉：同通插問後回原任務、更新知識後 scope 與來源版本、錄音告知／同意／交接的連續性、客服開放時間與無人接聽策略、可服務產品與地區，都要在正式 profile 的資料與旅程裡驗。它們有既有任務及服務可重用；readiness 的 unknown 要補具體可用證據，不寫成假阻塞或假通過。

## 7. 讓原任務平行完成的下一步

下表是對既有任務的建議收斂順序，**不變更 live task 狀態、owner 或 write scopes**。實際指派仍由既有 Supervisor／任務 brief 決定。

| 平行工作線 | 沿用原任務 | 本輪要交的具體結果 | 依賴與共用檔邊界 |
| --- | --- | --- | --- |
| 確認、交易與 receipt | CONFIRM、STATE、ORDERCORE、COMPOSE、DBQA | recovered replay 不再 effect；transaction／outbox／operation identity 一致；正式 caller crash/retry 證據 | 優先定共用契約；`voice-domain-tool-ports.ts`／controller 由整合者協調，不能各自加 fallback |
| 身分及業務功能 | AUTH、BOOK、QUERY、CHANGE、CASE、REFUND、CALLBACK | 真 OTP／durable contact；canonical 預約與改單；取消失敗拒絕；退款政策撤回；案件與 callback 單次提交 | 可各自修 adapter／service／測試；接到共同 command/receipt 邊界後再真 DB 聯驗 |
| 原生音訊與人工交接 | TRANSPORT、OPENAI、GEMINI、AUDIO、HANDOFF、PBX、RECORDING、COMPOSE | 標準 main 真 player／native readback；播放 ACK 與來源證據；新 lease 綁定；strict readiness；修好候選 CI | 同一 `server.ts`／provider contract 由單一整合者收斂；TELEPHONY 可同步準備真線路與座席 |
| 語言與地理 | LANGUAGE、GEO、RAG、EVAL、LANGGEOQA、READINESS | 真人 corpus／標註；真位置 metadata／場域點；同通混語、否定、更正與追問結果 | 可以立即收資料與建標註，不必等全部功能完成；正式得分仍綁同一 F |
| 組裝、清理與驗收 | COMPOSE、UI、CLEANUP、DBQA、INTEGRATION、JOURNEYQA、TELEPHONY、LANGGEOQA、RELEASE | 正式唯一入口、多單＋案件工作台、53 項處置、frozen F、完整 86 案與切換／恢復演練 | leaf 成果先合成可審候選，再清理並 freeze；產品碼再變更就依原規則重新凍結及重驗受影響案例 |

最短收斂路徑是 **先確定正式 composition 與共用交易／receipt 契約，平行修各業務及音訊邊界，同時備妥真語料／場域／電話資源，最後在同一候選驗完整旅程。**不要只逐一把舊 F 編號打勾；本輪已看到局部修好後在 caller/callee 接縫產生的新問題。

## 8. 本輪可重現證據與限制

### 8.1 已提交的診斷附件

| 附件 | 用途 | 本次結果 |
| --- | --- | --- |
| [R02 scheduler probe](evidence/voice-llm-redesign-20261208-r02-scheduler-probe.mjs)／[JSON](evidence/voice-llm-redesign-20261208-r02-scheduler-probe.json) | 直接載入 production `NativeVoiceCallRoute`；外部 registry／PBX／provider／API 為替身 | 7 個有限情境通過；原 F03 缺陷未再重現 |
| [R02 domain probe](evidence/voice-llm-redesign-20261208-r02-domain-probe.mjs)／[JSON](evidence/voice-llm-redesign-20261208-r02-domain-probe.json) | 直接載入 production `VoiceDomainToolPorts`；控制 upstream confirmation 回傳及 I/O | 觀察 replay 新 case 2 次、OTP 0 次、政策撤回仍 refund 1 次、取消 read 失敗仍 cancel 1 次 |

在受審 checkout、Node **v24.22.3** 執行，本輪亦在 `fd1c40e…` checkout 核對相同受測檔 hash 後執行；每個腳本外層限時 20 秒：

```bash
timeout 20s node docs/04-uat/evidence/voice-llm-redesign-20261208-r02-scheduler-probe.mjs "$PWD"
timeout 20s node docs/04-uat/evidence/voice-llm-redesign-20261208-r02-domain-probe.mjs "$PWD"
```

腳本用 `registerHooks`／`stripTypeScriptTypes` 載入實際受測 class，未複製該 class 的 scheduler／handler／effect 邏輯，不需啟動服務或安裝 npm 依賴。domain 腳本只將 scratch 專用預設路徑改為必填 repo root，行為與原診斷一致。搬入 evidence 後再次有限執行，觀察結果一致。受測檔 hash 在 `56aa5fa…` 與 `fd1c40e…` 相同；腳本檢查的是該檔 hash，不是全部 Git tree。

| 項目 | SHA-256 |
| --- | --- |
| 受測 `native-voice-route.ts` | `e91d5c008884b6a3fd4bc4ab18c5f33689f5793ccc7c1ddbeacae63a5e0338e5` |
| 受測 `voice-domain-tool-ports.ts` | `ceb3618059035380f889cd577557cfac535f739c20a38add4166fbcab302138d` |
| scheduler 腳本 | `a093ee0bbdc478f2b3bb2c3898bb8afa900673f01beb9412a7de2d8f4a571112` |
| scheduler JSON | `35f6a549165f7b40578dc63d4dde8f11312639bcbfed5048e0b187ec0040a2f8` |
| domain 腳本 | `62a19e030599c086f53f9c8621cf11b0eec64b476082cef9017db9801fdcf82c` |
| domain JSON | `342f3a304c11d639e9b988293a66bef78e8468d2e0c1fb6bc6105db4189bf20d` |

保留第一輪 [原 scheduler 腳本](evidence/voice-llm-redesign-20261208-scheduler-probe.mjs)／[原結果](evidence/voice-llm-redesign-20261208-scheduler-probe.json) 不覆寫。新 source hash 不符時拒跑是版本保護，不是測試通過或失敗。

本輪文件交付檢查：33/33 原 task ID 無缺漏或重複、F01–F14 與回覆索引各 14 項、86 案 owner 對照、固定 source 引用與行號、本機相對連結、JSON 格式、原 R01 probe 完整保留均已核對；`git diff --cached --check` 通過，`node tools/ci/check-repo-classification.mjs` 通過（8,172 個 tracked repository files）。三個平行複核方向分別查 native／domain／交付證據，已修正用語與來源範圍後交付；這些文件檢查不等於產品 acceptance。

### 8.2 明確限制

- 專案正式工具鏈是 Node 22；本輪 Node 24 診斷不能取代專案 typecheck、CI 或 release acceptance。
- scheduler registry 只模擬 read／mutation 兩種分類，事件為短 batch；未覆蓋全工具分類、真 provider 跨 response 時序、10 秒 timeout／重連。close 案只有外送抑制與 pending 檢查，`mutation_barriers` 的預設 true 不代表取消操作屏障已驗過。
- domain probe 的 upstream confirmation 回傳、dependency helper/class 及 domain／repository I/O 是受控替身；只有真正 ports consumer 被執行。它證明 caller 呼叫錯誤，不把預期 DB／PSP 後果冒稱已發生事故。
- 回撥巢狀鎖與 confirmation transaction 問題是 source call-chain 查核；沒有本機 PostgreSQL 實測。真 DB CI 的成功案例另在第 4 節列出，不冒充已涵蓋這些觸發條件。
- probe exit code 0 表示診斷腳本完成；domain JSON 中的缺陷觀察不是四項 acceptance passed。
- 未啟動產品、PG、PBX、Docker 或瀏覽器測試伺服器，遵守 repository 的 VM 限制。文件變更只做內容、引用、受控 probe、diff／分類檢查，不啟動全 monorepo 測試。

## 9. 開發團隊回覆與下一次複驗

沿 [既有回覆規範](voice-llm-redesign-verification-feedback-20261208.md) 與原 VCS 任務回覆，不建立平行任務板。本輪 ChatGPT 已把已修項與剩餘問題分開；團隊可以接受、部分同意或提出異議，請引用 R02 的具體句子與固定版本。

回覆至少提供：**完整候選 SHA／PR、正式 caller→callee→repository 呼叫鏈、修正前後相同觸發條件、可取得的 run/job/artifact、仍缺的外部條件，以及原 required_acceptance 的剩餘項目。**反駁「正式 main 沒有 player」應指向真啟動路徑，不只注入測試；反駁 replay 應展示同 operation receipt 恢復不再觸發 effect；補音訊／位置能力應提交真人／真場域證據，而非合成成功值。

若證據成立，ChatGPT 應修正本輪結論；既有 F01／F03／F10／F12 的修復信用應保留，不能再用舊報告要求重做。單項異議不阻擋其他無依賴任務繼續修正。**本報告是 ChatGPT 的驗證結果及修正依據，不是代替開發團隊宣告上線完成。**

[source-base]: https://github.com/ajoe734/drts-fleet-platform/commit/56aa5fa16f571559016e13d3b6448fb303658cfc
[source-latest]: https://github.com/ajoe734/drts-fleet-platform/commit/fd1c40e9c56d534b9ba2c860fcae99f939cc51b3
[team-merged]: https://github.com/ajoe734/drts-fleet-platform/pull/3631#issuecomment-7516657694
[tool-contract]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/packages/contracts/src/voice-agent-tools.ts#L8-L29
[native-main]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server.ts#L70-L123
[old-capability]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server/provider-composition.ts#L208-L223
[strict-ready]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server/media-worker-server.ts#L689-L710
[env-priority]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server/environment.ts#L1-L21
[native-executor]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server.ts#L482-L542
[api-caller]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-booking.controller.ts#L2674-L2778
[f02-main]: https://github.com/ajoe734/drts-fleet-platform/blob/d69bea76085d3f05404a0be146ac3ca50e8cc110/apps/voice-media-worker/src/server.ts#L330-L433
[f02-player]: https://github.com/ajoe734/drts-fleet-platform/blob/d69bea76085d3f05404a0be146ac3ca50e8cc110/apps/voice-media-worker/src/server/native-confirmation-wiring.ts#L117-L203
[playback-fence]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/pbx/pbx-gateway.ts#L348-L458
[native-composition]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts#L176-L234
[openai-refs]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts#L727-L859
[scheduler-source]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server/native-voice-route.ts#L912-L931
[identity-old]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L489-L587
[identity-new]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-identity-tool-ports.ts#L148-L465
[booking-effect]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1780-L1955
[draft-qualification]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-booking-draft.service.ts#L46-L155
[reservation-reader]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/owned-mobility/owned-mobility.service.ts#L4007-L4041
[confirmation-replay]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1083-L1112
[confirmation-consumer]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1641-L1753
[confirmation-transaction]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1040-L1256
[order-transactions]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/owned-mobility/owned-mobility.service.ts#L4330-L4398
[complaint-create]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/complaint/complaint.service.ts#L737-L848
[complaint-dedup]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/complaint/complaint.service.ts#L2780-L2806
[handoff-api]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-handoff.service.ts#L1190-L1244
[handoff-worker]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts#L124-L215
[callback-caller]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2455-L2539
[handoff-queue-lock]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/callcenter/voice-handoff-queue.repository.ts#L370-L402
[handoff-cancel]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-handoff.service.ts#L1011-L1031
[callback-durable]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-callback.service.ts#L1715-L1767
[amend-effect]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2018-L2103
[cancel-effect]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2126-L2200
[case-prepare]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1173-L1189
[case-commit]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2229-L2306
[refund-effect]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2326-L2383
[refund-service]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/passenger-app/payment/payment-refund.service.ts#L258-L325
[assist-reader]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/callcenter-assist/callcenter-assist.service.ts#L225-L290
[callcenter-writer]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/callcenter/callcenter.service.ts#L830-L967
[geo-query]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/geo/voice-location.service.ts#L176-L213
[geo-constraints]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/geo/voice-location.service.ts#L831-L1064
[geo-provider]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/geo/google-geo.provider.ts#L311-L345
[geo-tests]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/tests/unit/voice-customer-service/geo.test.ts#L346-L467
[language-evidence]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/language/language-router.ts
[eval-corpus]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/docs/04-uat/voice-customer-service-evaluation-protocol.md#L93-L137
[eval-freeze]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/docs/04-uat/voice-customer-service-evaluation-protocol.md#L209-L229
[deploy-run]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48058889048
[deploy-job]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48058889048/job/147482673629
[secret-resolver]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/operations/deployment/resolve-voice-media-worker-secret-mounts.sh#L37-L66
[pg-fix]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48012018183/job/147302010075
[pg-base]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48064192927/job/147473922301
[ci-base]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48064192927
[ci-f02]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48033027331/job/147399951636
[ci-f07]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48031873437/job/147383100710
[ci-governance]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48051926349/job/147465995501
[task-manifest]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/docs/03-runbooks/target-voice-customer-service-task-manifest.json#L2110-L2160

[native-main-consumer]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server.ts#L366-L380
[handoff-reserve]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-handoff.service.ts#L260-L269

[change-cancel-effects]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1977-L2215
[operation-reader]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2593-L2609
[complaint-await]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/api/src/modules/complaint/complaint.service.ts#L3076-L3099
[legacy-composition]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server.ts#L199-L364
[legacy-attach]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server/media-worker-server.ts#L1639-L1658
[natural-recording]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server/pbx-recording-consent.ts#L550-L608
[recording-main]: https://github.com/ajoe734/drts-fleet-platform/blob/56aa5fa16f571559016e13d3b6448fb303658cfc/apps/voice-media-worker/src/server.ts#L308-L333
