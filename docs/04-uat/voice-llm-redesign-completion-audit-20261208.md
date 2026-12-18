# 連續 LLM 語音客服：ChatGPT 驗證報告暨開發完整性稽核（2026-12-08）

> **最新現況（ChatGPT，2026-12-09 R03）：**請先讀 [第三輪複驗](voice-llm-redesign-progress-reverification-20261209-r03.md)。OTP、replay、取消讀取失敗、退款政策、F07租約等已有實質修復；真PG新增5案通過，F2與cleanup已交付。正式player／業務交易／回撥與真電話、混語仍有待完成項。以下R01及後續R02導覽保留歷史，不作最新狀態。

> **後續現況更新（2026-12-08 R02）：**ChatGPT 已重新檢查修正後的 `56aa5fa16f571559016e13d3b6448fb303658cfc`，另核對最新 `fd1c40e9c56d534b9ba2c860fcae99f939cc51b3` QUERY 增量。請先讀 [第二輪進度與完整性複驗](voice-llm-redesign-progress-reverification-20261208-r02.md) 及 [更新後回覆索引](voice-llm-redesign-verification-feedback-20261208.md)。main 啟動、排程、案件權限／持久化與多資源 API 已有修復；worker 也已部署但 native 停用。**以下保留第一輪固定版本的歷史判讀，不應直接當成晚間最新狀態。**

> **驗證者與報告撰寫者：ChatGPT（OpenAI，本次對話主審）。** 本報告由我依專案負責人的要求執行程式與交付證據查核，彙整三個平行稽核方向，並交叉核對關鍵呼叫鏈、正式 schema、GitHub CI job logs 與正式 scheduler 類別的有限重現。下列判讀由 ChatGPT 提出；不預設開發團隊已同意，也不把尚未實測的能力標為測試失敗。
>
> **開發團隊請逐項修正或提出書面異議：**使用 [F01–F14 修正／異議回覆索引](voice-llm-redesign-verification-feedback-20261208.md) 與其中的回覆模板，提供固定候選版本、證據與待複驗事項。若證據推翻本報告的判斷，我會在後續複驗文件中明確更正並保留原因與歷史版本。

## 1. 結論與查核範圍

**開發方向已實質改正，大批產品程式已合併；目前仍不能宣告完整開發完成，也不能宣告可直接營運。** 新版本確實讓 LLM 選工具、擴充到預約／改取消／案件／退款／回撥，並移除舊分類器模組；但正式啟動、確認、身分驗證、交易、人工轉接與多單 UI 仍有可定位的缺口。

本報告依使用者要求檢查「目前開發進度、方向與內容是否完整」，沿既有 33 項任務和 86 個 VA 案例評估。這是程式與交付證據稽核，不是新的產品設計、任務板匯出或另一套開發計畫。

| 範圍 | 固定依據 |
| --- | --- |
| 驗證文件識別 | `VOICE-LLM-VERIFY-20261208`；交付於 [PR #3631](https://github.com/ajoe734/drts-fleet-platform/pull/3631) |
| 驗證責任 | ChatGPT 主審；來源核對、有限動態重現與已存在 CI 結果覆核分開記錄 |
| 日期 | 2026-12-08，Asia/Taipei；GitHub 交付／Actions 清單初查截點 10:19 |
| 主要程式審查 | `f9ce8667831d729ad844510eee87c0a773b56713`；下列固定 source links 使用此版本 |
| 發布前 dev 覆核 | `cadf21166810ca7fd0fcf067faeecbb0344bd28d`（#3630，12/8 10:23:59 台北）；與上述版本只差 REGISTER adapter/tests 兩檔，產品程式未變 |
| 產品重構 | [PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625)，merge `d8a7397abd847642de48efaa8ceab0c605a0ae46`，12/8 09:43:50 台北 |
| 目標設計 | [PR #3623](https://github.com/ajoe734/drts-fleet-platform/pull/3623)，merge `4d9d98c68b2c35ae2487e30187b1e14ce87b4f30` |
| 平行任務定義 | [PR #3624](https://github.com/ajoe734/drts-fleet-platform/pull/3624)，merge `02c13494a938d56cdbbfb158cf0e89971766c6a0` |
| 比較內容 | contracts、API、worker、PBX、Geo、identity、orders、cases、refunds、callbacks、Ops Console、migration、CI、相關分支及部署紀錄 |
| 方法 | 3 個平行稽核方向，主審交叉讀取關鍵 caller/callee、GitHub job logs、正式類別的有限 scheduler probe |
| 邊界 | 沒有啟動產品／PG／PBX／瀏覽器伺服器，沒有執行付費 provider、真電話或部署；沒有更改產品碼或任務板 |

此 checkout 沒有 active `ai-status.json`，所以不推測 Supervisor 的 live task status，也不以 33 個任務必須各有一張 PR 計算完成率。後續修正應回到既有任務 owner、write scopes、review 與 acceptance，不重複開發已存在的能力。

### 1.1 我實際驗證了什麼

下表是**本報告的證據取得方式**，與第 7 節 D0–D4 的產品完成層級不同。

| 證據類型 | 本次實際工作 | 結論邊界 |
| --- | --- | --- |
| 原始碼與契約靜態核對 | F01、F02、F04–F13：我核對固定 SHA 的正式 caller/callee、資料約束、權限與讀寫路徑 | 能指出特定版本的具體矛盾；不是宣稱已在真電話或線上環境觸發每個問題 |
| 正式類別有限動態重現 | F03：我實際執行附錄 probe，直接載入正式 scheduler，觀察 MR/RMR 卡住、RRM 正常 | 有重現輸出與原始檔 hash；I/O 使用替身、執行於 Node 24，不能代替專案 Node 22 或完整電話驗收 |
| 既有 hosted 執行結果覆核 | 我讀取第 4 節指定的 GitHub run/job logs，確認真 PG migration、integration 與部分 UI 證據 | 這些既有工作流不是本輪由我重新啟動；通過結論只適用於記錄的候選及覆蓋範圍 |
| 驗收證據尚未取得 | F14、真 provider／PSTN／完整混語與地理旅程、同候選 release 證據 | 記為尚未證實，不記為全部實測失敗，也不據此推論所有相應程式不存在 |

**版本限制：**本報告保留上述固定查核版本，並非即時 dev 狀態。補上具名與回覆流程時，另核對 [dev `354260087ea7cffa7da3438ca20cc2b22c6ad462`](https://github.com/ajoe734/drts-fleet-platform/commit/354260087ea7cffa7da3438ca20cc2b22c6ad462)（#3626，12/8 10:53:54 台北），相對 cadf211 只改 fleet hosted 測試的 invoker header 及其 unit tests，未修改本報告引用的語音產品檔案。此文件增補沒有重跑全產品驗收；更晚提交是否已消除 finding，須以新的候選與複驗紀錄確認。

### 1.2 開發團隊如何接續修正與回覆

本報告的 F01–F14 是查核索引，沿用第 5、8 節的既有 VCS 任務與 write scopes。請在 [回覆文件](voice-llm-redesign-verification-feedback-20261208.md) 逐項登錄修正證據、部分同意或有據異議。已有原 task review artifact 可直接引用其固定版本與 hash，不必為每個 finding 另造任務或 PR。

「已修好」是交審主張，須由相同情境的舊／新版本證據和正式路徑複驗確認；有反證時同樣應重新判讀原 finding。尚無共識的單項不阻止其他無依賴項目繼續修正。文件交付、finding 複驗、原任務完成、合併、部署及真電話驗收各自記錄，不能互相替代。

## 2. 已實際交付、應保留的成果

[PR #3625](https://github.com/ajoe734/drts-fleet-platform/pull/3625) 改動 **94 檔、18,138 行新增、9,166 行刪除**，是產品實作。不能只搜尋 `VCS-` PR 標題就漏掉它。

| 已有成果 | 程式依據 | 完整性判讀 |
| --- | --- | --- |
| 持續對話與自主選工具 | [共用 instructions](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/packages/contracts/src/voice-agent-tools.ts#L18-L26) 明定多工作、否定、更正、插問，不用數字選類別，也不因預約／取消／客訴的類別直接轉人 | 架構方向符合使用者決定 |
| 19 項統一工具 | [19 工具 call schema](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/packages/contracts/src/voice-agent-tools.ts#L369-L489)、[生成器](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/packages/contracts/src/voice-agent-tools.ts#L972-L991)；API handler 覆蓋 [19 個分支](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L179-L250) | 契約及 handler 已有，不能把 handler 存在當作整條旅程完成 |
| 語意人工轉接 | [`request_handoff`](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/packages/contracts/src/voice-agent-tools.ts#L890-L909) 明列 `customer_request` / `assistant_judgment` | LLM 可依語意選轉接；真 PBX 接通仍受 F07 阻擋 |
| 單一 AI tool HTTP entry | [`POST .../tool-executions`](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-booking.controller.ts#L2670-L2775)，[gateway](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-tool-gateway.service.ts#L85-L160) 不再重寫業務 intent 為 handoff | 正式 API 存在；worker 啟動與副作用接線仍需完成 |
| 舊分類層清除 | #3625 刪 `dialogue/intent-routing/*`、`VoiceOperationPolicyService`、舊 `VoiceLanguageRouter` class；provider 改共用 catalog | 清理確實發生；仍須完成全部 53 項盤點處置與單一正式 runtime 切換 |
| 多工作持久模型 | [V0147](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/infra/migrations/V0147__voice_continuous_llm_multi_task.sql) 移除一通一單約束，加入 task/operation、proposal、grant、location task、resource links、application events | schema 與 repository primitive 已有，且 CI migration 成功；writer/reader/receipt 尚未全部對齊 |
| 真正取消與退款基礎 | [新取消 effect](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1736-L1760) 呼叫原 domain；[退款 service](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/passenger-app/payment/payment-refund.service.ts#L150-L350) 重用原 PSP/journal/readback | 不能再把取消說成舊 mock，也不能把所有退款說成 placeholder；新的確認／授權／版本邊界仍缺 |
| 原生雙向工具循環 | OpenAI/Gemini duplex 均有工具結果回送；[native scheduler](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/server/native-voice-route.ts#L814-L930) 已實作 | 可保留，F01/F03 是正式組合及排列缺陷 |
| PBX、錄音與 Geo | main 已組合 [PBX recording source](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/server.ts#L274-L287)；PBX proof/activation/recovery 存在；Geo search/refine/select、CAS、穩定候選重新解析已實作 | 優先修正新舊語意接縫，不重寫這些底層 |

上述成果支持「方向已修正、主要模組已大量落碼」。它們不支持「全功能、全語言、全電話旅程都已完成」。

## 3. 正式路徑缺口

下列 finding 都以審查 SHA 的實際程式為準。F03 已動態重現；其餘標示精確靜態呼叫鏈或尚缺驗收證據。這裡的「阻斷」指未修正前不能宣告相應目標旅程通過，不是宣稱線上已發生事故。

### F01 — 正式 main 沒有建立 native transport/session factory

**靜態確定；對應 VCS-TRANSPORT-001、VCS-COMPOSE-001、OPENAI/GEMINI。**

[`server.ts:309–315`](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/server.ts#L309-L315) 只把測試／嵌入呼叫提供的 transportFactory 傳給 composition，否則傳 `{}`。[composition:193–196、216–219](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts#L176-L234) 要求 transportFactory 或 hostedAccess，否則回 `undefined`。標準啟動 [`main()`](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/server.ts#L610-L616) 沒有兩者，因此即使設定 API key，也不會由這條正式入口建立 native session。

修正要完成正式環境的 transport/access/profile 組合；不能只在 unit test 注入 factory。最低驗收是 **VA-A04**：正式 entry → 真 provider → 工具 → 結果回同一 session → 語音輸出。

### F02 — 自然確認缺少回讀完成與音訊來源接線

**靜態確定；對應 VCS-CONFIRM-001、VCS-AUDIO-001、VCS-COMPOSE-001。**

[`presentProposalConfirmation`](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L903-L950) 將確認存為 `readback_playing`；[`markProposalReadbackCompleted`](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L966-L998) 才能改成 `awaiting_answer`。全 `apps/` 搜尋只有後者定義，沒有 caller。main 也沒有把新 `playConfirmationReadback` 提供給 [native bridge](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/server.ts#L460-L477)。

此外，正式 [native tool executor](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/server.ts#L439-L455) 沒有帶 `sourceUtteranceRefs`，[helper 預設為空陣列](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/server/voice-api-client.ts#L84-L112)，但後端 [確認 guard](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1140-L1173) 必須收到非空來源。

結果是乘客說「好，照這樣」仍被 `CONFIRMATION_NOT_ARMED` 阻擋；僅補播放後還要解決 `CONFIRMATION_SOURCE_AMBIGUOUS`。另一個文字 turn coordinator 有來源 refs，不能以它代替正式 native 路徑。最低驗收是 **VA-C02/C04/C05/C07/C11**，使用真回讀完成、generation/sequence 與 caller utterance 關聯，不手動把確認改成成功狀態。

### F03 — 工具排列可能讓整通對話卡住，已用正式類別重現

**動態重現；對應 VCS-AUDIO-001、VCS-COMPOSE-001。**

[`native-voice-route.ts:912–926`](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/server/native-voice-route.ts#L912-L926)：mutation 在執行時等待整個 `activeReadPromises`；後加入的 read 又等待該 mutationTail，形成循環等待。

| 同一批事件順序 | 已開始／完成工具 | 新回覆觸發 | 未完成數 |
| --- | --- | --- | --- |
| Read → Read → Mutation | 3 / 3 | 1 | 0 |
| Mutation → Read | 0 / 0 | 0 | 2 |
| Read → Mutation → Read | 1 / 1 | 0 | 2 |

[診斷腳本](evidence/voice-llm-redesign-20261208-scheduler-probe.mjs) 直接載入正式 `NativeVoiceCallRoute`，不複製 scheduler 算法；只替換契約 registry 與 PBX/provider/API I/O 邊界。使用 Node 24.22.3 的 TypeScript loader，與專案 Node 22 CI 是不同執行環境；這是 Promise 相依循環的有限重現，不能當作完整專案測試。

[觀察結果](evidence/voice-llm-redesign-20261208-scheduler-probe.json) 的程序 exit 0 表示成功完成診斷並觀察到故障，**不是產品驗收通過**。最低回歸須包含 MR、RMR、RRM、重複 call_id、取消及斷線，而非只測既有的 RRM。

### F04 — OTP 沒有送出，且跨工具 HTTP request 丟失 challenge

**靜態確定；對應 VCS-AUTH-001、VCS-QUERY-001、VCS-CALLBACK-001。**

[Ports:124–125](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L123-L158) 把 challenge 和可撥聯絡方式放在 instance Map；[controller:2716](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-booking.controller.ts#L2712-L2767) 每次請求建立新 ports。begin [只產生 code 並寫 Map](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L472-L499)，沒有呼叫已注入的 PassengerOtpService；complete [讀取當次 Map](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L502-L556) 時已找不到上一請求的 challenge。

改成 singleton 也不夠，仍要接真正的發送、持久 challenge、期限／次數，以及驗證後的 passenger/delegate 資源解析。現行 grant 只是複製原 `authorizedOrderIds`，不能靠驗證空清單找到歷史訂單。`contact_ref` 分支還使用 masked destination，不能當實際撥號資料。

最低驗收：兩個獨立 HTTP request／instance 完成驗證、可查本人歷史訂單；錯碼／過期／別人的訂單／callback-only grant 均正確拒絕（**VA-S01、VA-H10**）。保留原 OTP、contact sealing 和 grant 基礎，接回它們。

### F05 — 新建單資料不符合實際 domain validator，預約也仍被拒絕

**靜態確定；對應 VCS-ORDERCORE-001、VCS-BOOK-001。**

[新建單 effect](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1537-L1611) 以 `as unknown as OwnedOrderRecord` 傳入缺少 `orderDomain/orderSource/serviceBucket/dispatchSemantics` 的物件。[createVoiceOrder](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/owned-mobility/owned-mobility.service.ts#L4330-L4346) 必須呼叫 [applyVoiceBookingQualification](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/owned-mobility/voice-booking-qualification.ts#L18-L43)，後者要求 owned/phone/standard_taxi/realtime 及 taxi_realtime/on_demand。

所以即時建單也會因缺欄位遇到 `VOICE_PRODUCT_HANDOFF_REQUIRED`；scheduled/taxi_reservation 也仍被該 validator 拒絕。新增 `timing.mode=scheduled` schema 不等於正式預約可用。同一 effect 還使用假定的 serviceArea 與缺號碼時的固定 fallback；不能以移除產品驗證來補洞。

最低驗收：由新 tool entry 經真 create/qualification/repository 完成即時單與預約各一筆，核對產品資格、聯絡方式、運能、派遣/outbox/receipt，並完成同通第二個獨立 task（**VA-B01/B02、VA-L04**）。

### F06 — 確認先消耗、業務後執行，收據恢復與 DB 狀態不一致

**靜態確定；對應 VCS-CONFIRM-001、VCS-STATE-001、VCS-ORDERCORE-001、VCS-DBQA-001。**

[確認 service](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1175-L1212) 提供 `onConfirmed(tx)`，但 [ports:1452–1457](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1436-L1512) 沒有使用：先讓 confirmation/proposal `consumed` 的交易結束，再呼叫 effect。新 effects 沒有接回共同 voice command receipt 受理／恢復鏈。若中途崩潰或業務拒絕，確認已消耗，不能以同一原操作穩定查回結果。

另有直接可比對的 DB 矛盾：ports 成功後寫 `executed`，失敗寫 `failed`；[V0147 CHECK](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/infra/migrations/V0147__voice_continuous_llm_multi_task.sql#L244-L248) 只允許 prepared/presenting/awaiting_confirmation/confirmed/invalidated/expired/consumed。[repository](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-booking.repository.ts#L1624-L1633) 沒有轉換，直接更新 SQL，正式 PG 會拒絕這兩種值。

此外，[prepare_booking 每次產生新 operationRef](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L704-L706)，[repository 只依 operationRef 去重](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-booking.repository.ts#L1349-L1387)，executionRef 在此路徑僅作 correlation。跨 request 重送可能另建 action，不能只依賴 worker 記憶體的 callId 去重。

最低驗收：真 migration 與 repository、確認受理／業務／receipt 的 crash barriers、成功和失敗狀態、同 executionRef 跨 request／instance 重放仍回原 operation、重送同 operation 與晚到收據（**VA-R02/R04/R07/R08、VA-C09/C12**）。重用既有 UoW/receipt/journal；不要在每個工具各造一套交易協定。

### F07 — 新 handoff_wait 和舊 PBX reservation 條件互相衝突

**靜態確定；對應 VCS-HANDOFF-001、VCS-PBX-001、VCS-COMPOSE-001。**

[Worker](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts#L102-L203) 在 AI/handoff_wait 時先 reserve/dial，席位接聽後才 begin takeover；但 [API reserve](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-handoff.service.ts#L1887-L1913) 仍要求 owner=handoff/coordinator 且 dialogState=handoff_pending。新正常排隊狀態直接被 409 拒絕，無法走到接聽。

修正第一個 guard 後也必須完成 rebind：[begin takeover](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-handoff.service.ts#L1137-L1173) 會提高 lease/bridge attempt，worker 卻沒有採用回傳的 session/lease，仍使用舊 coordinator token 和原 reservation。應保留既有 PBX proof、commit、verify、activate、recover，對齊新排隊／接聽／接管的同一 attempt。

最低驗收：**VA-H04/H06/H07/H08/H09**，排隊時仍能回答、接聽後才接管、雙向 media ACK 後才宣布 connected；取消／claim 競態與舊 token 拒絕皆要成立。

### F08 — 回撥接到記憶體方法，時段和取代排隊未完成

**靜態確定；對應 VCS-CALLBACK-001、VCS-AUTH-001、VCS-HANDOFF-001。**

[新 effect](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1939-L2013) 呼叫 `createCallback`；[該方法](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-callback.service.ts#L407-L467) 只寫 tasks/receipts/attempts Map。正式 [`createCallbackDurable`](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-callback.service.ts#L1660-L1689) 已存在卻未被新工具使用。

工具收 `callback_window`，實際建立未傳 scheduledAt；另指定號碼依賴 F04 的短命 Map。取代排隊先 cancelHandoff，之後才檢查 callback service／電話／建立任務，失敗時可能已取消排隊又沒有持久回撥。

最低驗收：**VA-H10/H11、VA-C11**；重啟後任務、收據、核定聯絡方式及約定時段仍在；取消排隊與回撥的競態得到唯一可恢復結果。使用原 durable callback 能力，不另造 callback 系統。

### F09 — 改單有欄位未寫入；取消缺少已確認費用與版本的重驗

**靜態確定；對應 VCS-CHANGE-001、VCS-ORDERCORE-001。**

[改單 schema](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/packages/contracts/src/voice-agent-tools.ts#L260-L283) 接受 luggage、wheelchair/required capabilities、pickup point；[effect](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1669-L1732) 只修改乘客數、地址、requestedAt、notes。合約接受欄位不等於正式訂單與派遣條件真的改變，輪椅／行李可能被忽略。

取消已接真正的 `cancelOwnedOrder`，原來的交易與資源釋放值得保留。但 [preview](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L81-L116) 缺 fee 欄位就告知免費；[commit 呼叫](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1736-L1760) 沒帶 proposal 的 expected version／fee／policy 快照。現有 domain 檢查不能自行知道乘客剛確認的條件。

最低驗收：**VA-B03/B04/B05、VA-C09**；逐個改動輪椅、行李、時間和地址並讀回，核對派遣影響；preview 後修改訂單／費用／政策，需重新確認或一致拒絕。未知費用不能宣稱免費。

### F10 — 案件 append 缺少 case ownership，成功也可能早於持久提交

**靜態確定；對應 VCS-CASE-001、VCS-AUTH-001。**

查案件工具已用 session links/grants，且只返回乘客可見投影，這部分應保留。[prepare append](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1045-L1088) 卻只驗可選 booking_ref，沒驗 case_ref；[effect](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1774-L1796) 直接 add note 後把該 case link 到本通。

已追查 [底層 add note](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/complaint/complaint.service.ts#L1526-L1628) 與 [requireComplaintCase](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/complaint/complaint.service.ts#L2289-L2304)：只找 caseNo、檢查 note/open state，沒有 passenger/session/tenant ownership。另 [finishOrdinaryComplaintAction](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/complaint/complaint.service.ts#L3089-L3098) 在沒有 captureAudit 時直接回資料、非同步等待 persistence；新工具的 `await Promise.resolve(...)` 不能確保 DB 已提交。

這是修復 F02 後會暴露的缺口；本次沒有對線上案件執行請求或宣稱已發生越權。最低驗收 **VA-B07/B08、VA-S01**：合法補件成功，他人案件在 prepare/commit 均拒絕，失敗／未知 commit 不回 succeeded，重啟後 timeline 可讀。

### F11 — 退款重用了真 PSP，但 grant／policy 沒有在提交時重驗

**靜態確定；對應 VCS-REFUND-001、VCS-AUTH-001、VCS-CASE-001。**

[退款 eligibility](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/passenger-app/payment/payment-refund.service.ts#L150-L242) 已區分 full/partial、auto/review/ineligible，保留 journal 與 PSP readback，是有效成果。[prepare](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1246-L1258) 沒有 grant 時卻造 `call-bound:<session>`；[execute](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/passenger-app/payment/payment-refund.service.ts#L250-L323) 針對 voice grant 與政策授權，只檢查 grant 字串非空並使用傳入額度；原付款狀態、provider、refund journal 與 readback 檢查仍存在，但沒有查 grant 存在、到期、撤銷、order scope，也沒有重讀權威 policy max。

最低驗收 **VA-B09/B10、VA-C09、VA-S01**：正確身份和政策下全額退／部分送審；撤銷、過期、錯 order、政策變更拒絕；PSP unknown 以原 operation 追查，送審保留申請金額與條件。不能為了聲稱自動退款完成而繞過既有政策。

### F12 — 多單 UI 有元件，正式 API reader/writer 仍有單單假設

**靜態確定；對應 VCS-UI-001、VCS-STATE-001、VCS-COMPOSE-001。**

[前端](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/ops-console-web/app/callcenter/ai-assist-panel.tsx#L151-L230) 新增多工作／收據呈現，contract 加 optional linkedOrderIds/linkedCaseNos；但是 API 沒有相應複數投影。[callcenter writer](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/callcenter/callcenter.service.ts#L854-L896) 仍拒絕連結第二張不同訂單。

[Assist getDraft](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/callcenter-assist/callcenter-assist.service.ts#L218-L219) 仍直接讀 [單一 submittedOrderId row](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/callcenter-assist/callcenter-assist.repository.ts#L43-L57)，沒有把新 task/receipt/mode 送給元件。migration 放寬 DB 約束尚不足以完成多單客服。

最低驗收 **VA-L04/L05/L06、VA-H08/H09**：正式 API 回兩張訂單、一件案件、pending operation 與成功 receipt，真元件顯示且人工可續辦第二單，不覆蓋第一單。

### F13 — 模糊地點已有互動能力，相對位置仍未成為驗證過的上車點

**靜態確定；對應 VCS-GEO-001、VCS-LANGGEOQA-001。**

Geo search/refine/select、typed clue delta、candidate reference、CAS 及 fresh resolve 都已實作。然而 [buildSearchQueryFromClues](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/geo/voice-location.service.ts#L123-L143) 只取 locality/roads/landmark/entrance；有這些欄位時就不使用原 description，relation／mobility constraints 沒有進入位置運算。[select](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/geo/voice-location.service.ts#L608-L651) 對普通 taxi 的有效地圖座標預設 operationally_validated/eligible，最後 [unresolved_constraints 為空](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/api/src/modules/geo/voice-location.service.ts#L700-L715)。

因此「XX 與 YY 路口的便當店旁邊」不能只以找到店家座標判定需求完整；「不是門口，是對面公車站後面」還要保留並驗證相對關係、路側、入口與可停靠條件。最低驗收 **VA-G01/G03/G04/G05/G09/G11**，並保留一般計程車與自駕 approved point/ODD 的產品差別。

### F14 — 國台語方向正確，還沒有充分證據支持真混語能力

**部分接線與驗收未證實；對應 VCS-LANGUAGE-001、VCS-EVAL-001、VCS-LANGGEOQA-001。**

共用 prompt 已明定同句國台語理解，不要求選數字語言；舊 VoiceLanguageRouter class 已移除。但 [profile helper](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/apps/voice-media-worker/src/language/language-router.ts#L29-L68) 是文字線索 regex，正式 apps 沒有 caller。這不等於舊業務 intent classifier 還在運作，也不能由文字 helper 測試推導真台語聽說已驗證。

目前應分別報理解、輸出、關鍵數字／否定／更正、電話噪音、地名，以及原生 transcript 關閉時的行為。最低驗收是 **VA-M01–M08** 的原音訊、獨立語意標註、選定 provider/profile、分層結果。缺乏台語輸出能力時應提供可用語言選項，不能退回數字 IVR，也不能一律轉人。

## 4. CI 的有效證據與覆蓋限制

### 4.1 CI 確實執行了真資料庫

| 證據 | 已核對的結果 | 能支持的結論 |
| --- | --- | --- |
| [#3625 CI 47956284931](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47956284931) | success | API/workspace/repository checks；依 scope 有部分 steps skipped，不將綠燈視為每步皆執行 |
| [integration 47956284936](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47956284936) | success | build/lint/typecheck、unit/integration 等受控檢查 |
| [PG integration job 147110122857](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47956284936/job/147110122857) | PostGIS 16；V0147 migration 成功；command crash 15/15、UV race/fault 32/32；API integration 53 files / 372 tests；PG UAT 2 files / 5 tests | 有相當 D1 契約／業務／真 DB 證據，不能說 integration 完全未執行 |
| [Ops Shell 47956284983](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47956284983) | success，isolated DB + real API + Playwright | 有有限 UI 整合證據，不能替代新多工作投影或真電話旅程 |

PR body 的「13 個 integration 因本機 DATABASE_URL 未設定而沒跑」只是當時本機摘要；後續 GitHub CI 已執行真 DB，不應沿用舊說法。

CI 實際 checkout 的 synthetic merge 是 `8bf5a42b3de6cb04e2727241ec29fa2b25977283`，tree `7406108feb55605bcc5a003a7dc4dbcf3a41e656`，與 #3625 合併後 `d8a7397` 的 tree 完全相同。因此 CI 對得上合併產品內容。`f9ce866` 再增加兩個 REGISTER tooling 檔案，不能把兩個 commit 的 workflow 狀態混稱。

### 4.2 為什麼綠燈仍會漏掉本報告問題

新 [`voice-llm-redesign.test.ts`](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts) 的部分旅程將關鍵受測邏輯換成替身：

- [617–687](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts#L617-L687) mock 整個 present/respond confirmation，不要求正式回讀完成與來源。
- [751–759](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts#L751-L759) mock createVoiceOrder，直接產出有效訂單，沒跑真正 qualification。
- Map proposal 接受真正 PG CHECK 不允許的狀態。
- 排程測 RRM 能通過，未涵蓋本次重現的 MR/RMR。

這些測試仍可驗工具表面與邊界契約，但不能證明被替換掉的正式行為正確。既有真 PG crash/race tests 也不能自動替新 tool→confirmation→effect 呼叫鏈背書。必要回歸應以實際 controller/service/repository 與正式 migration 為主，只在真正的 provider/PBX/PSP/SMS 外部邊界使用替身。

## 5. 全部 33 任務的交付對照

F 沿原任務規畫指 CLEANUP 實際合併後凍結的驗收來源 SHA，與本報告的 F01–F14 finding 編號不同。修正產品內容後必須重新凍結及驗證。

下表是 source/證據判讀，**不是 live board status**。「已實作」也不等於 task 的全部 required_acceptance 已完成。

| 既有任務 ID | 現有交付 | 本次稽核結果／剩餘證據 |
| --- | --- | --- |
| VCS-REGISTER-001 | #3627 adapter/tests merged | #3630 ancestry 修正已 merged；operator apply/verify 與 live board 不可見 |
| VCS-CONTRACT-001 | 19 schema/registry/catalog/instructions | 主要契約已落碼；仍須驗欄位被真 handler 採用，見 F09 |
| VCS-READINESS-001 | readiness 任務定義 | 目標 current-readiness artifact 未見；provider/線路/席位/配置要對候選盤點 |
| VCS-EVAL-001 | 任務定義、既有 UV fixtures | 目標 evaluation protocol/corpus 未見；F14 與 86 案例證據不可用文字單測代替 |
| VCS-STATE-001 | V0147、task/operation/proposal/grant/events | F06 狀態／收據，F12 所有 reader/writer 尚未收斂 |
| VCS-AUTH-001 | gateway、identity grant schema、工具 | F04 正常驗證不通；F10/F11 授權提交邊界未完整 |
| VCS-CONFIRM-001 | natural decision、active slot service | F02 正式回讀／來源未接，F06 durable acceptance 未整合 |
| VCS-ORDERCORE-001 | 原 domain UoW/receipt/cancel 可重用 | F05/F06/F09 新工具接縫不完整 |
| VCS-BOOK-001 | immediate/scheduled proposal/effect | F05 真正建單與預約不通；須保留產品資格並接真派遣 |
| VCS-QUERY-001 | list/get/operation handlers | F04 歷史身分解析，F06 真收據；filters、費用／付款／可操作項投影仍要完成 |
| VCS-CHANGE-001 | change/cancel handler，取消接真 domain | F09 欄位、產品重驗、費用與版本；依 F02/F06 收斂完整旅程 |
| VCS-CASE-001 | intake/append/public query 工具 | F10 ownership、持久完成時點及原操作恢復 |
| VCS-REFUND-001 | eligibility/受限退款/PSP journal | F11 grant/policy 重驗，F06 unknown operation 恢復；真 PSP 驗收未見 |
| VCS-HANDOFF-001 | 語意工具、wait/cancel/takeover 狀態 | F07 reservation/lease，F08 callback replacement |
| VCS-CALLBACK-001 | proposal、UI與原 durable callback service | F08 新工具用了 memory writer，時段／聯絡方式／競態未完成 |
| VCS-OPENAI-001 | native duplex/catalog/tool-result | F01 main 不能建立 factory；真選定 profile 驗收未見 |
| VCS-GEMINI-001 | native duplex/catalog/tool-result | F01 同樣缺正式 composition；真 provider 驗收未見 |
| VCS-TRANSPORT-001 | hosted transport、factory seam | F01 正式 startup 未組合；另一分支有可重用實作 |
| VCS-AUDIO-001 | barge-in/fence/tool scheduler | F03 死鎖，F02 真回讀完成／來源，實際播放 ACK 驗收未見 |
| VCS-GEO-001 | search/refine/select/CAS/fresh resolve | F13 相對位置及實際上車條件未閉合 |
| VCS-LANGUAGE-001 | mixed-language prompt/profile helper | F14 production profile 更新與分層音訊／輸出證據不足 |
| VCS-RAG-001 | 既有受限 retrieval/evidence 與新工具 | 可重用；仍需同 session 插問／回讀／scope 場景驗收 |
| VCS-PBX-001 | 真 PBX proof/recovery，worker 新流程 | F07 新 ownership 語意接線阻斷；真席位與媒體驗收未見 |
| VCS-RECORDING-001 | main 已組合 recording source/checkpoint | 可重用；要在修後同一候選驗證轉接／回讀／錄音覆蓋 |
| VCS-UI-001 | 多資源 optional 欄位及元件、Ops Shell CI | F12 真 API 投影與多單 writer 尚未接完 |
| VCS-COMPOSE-001 | API/module/worker/server 修改 | F01/F02/F07/F12；正式入口及所有 consumers 同步切換未完成 |
| VCS-CLEANUP-001 | 舊 intent routing/policy/catalog 部分已刪 | 53 項處置、references、runtime manifest、frozen F 證據未見；F12 舊單單假設仍在 |
| VCS-DBQA-001 | 既有真 PG CI 可重用 | 5 assigned VA cases 在修後同一 F 的完整映射／結果未見，F06 必驗 |
| VCS-INTEGRATION-001 | 既有 integration CI 成功 | 8 assigned cases 的正式 native entry、真 provider/工具/事件證據未見 |
| VCS-JOURNEYQA-001 | 部分 tool contract/harness | 38 個 L/B/C/S cases 在同一 F 的真旅程／收據未完成可驗證交付 |
| VCS-TELEPHONY-001 | PBX程式與既有 tests | 13 個 H/R09 cases 的真線路、席位、雙向可聽證據未見 |
| VCS-LANGGEOQA-001 | language/Geo source與定義 | 19 個 M/G cases 的原音訊、地理及可上車驗證未見 |
| VCS-RELEASE-001 | release/切換規範 | A07/A08、86 cases、部署 SHA、試點／切換／回復證據尚未收齊 |

查核未找到計畫中的 `voice-customer-service-current-readiness.md`、`voice-customer-service-evaluation-protocol.md`、`tests/fixtures/voice-customer-service/`、`voice-customer-service-cleanup-evidence.md`、`voice-customer-service-release-candidate.md`。驗收任務允許 noncanonical artifacts，不要求每一項另外造 PR；這些檔案未見也不等於所有相應程式不存在。

[Acceptance 定義](target-voice-customer-service-acceptance.md) 有 **86 個唯一 VA cases**，manifest 有對應 owner。現有模板仍是 not_run；沒有找到同一 frozen F 的全數結果彙整。不得把它們全部說成實測失敗，也不得把已完成文件當成 86 個案例通過。

## 6. REGISTER 與未合併分支，避免重做已有工作

### 6.1 登錄工具

[#3627](https://github.com/ajoe734/drts-fleet-platform/pull/3627) 在 12/8 10:01:39 台北合併，只有 materializer/tests；它不是產品完成證據。本次在 f9ce866 執行 5 個 Python tests 通過；發布前同步 #3630 後重新執行 6 個 tests 也通過，dry-run 驗證 33 個 task definitions。dry-run 不存取正式 board，也不代表 apply/verify 完成。

[f9ce866 的 verify_source](https://github.com/ajoe734/drts-fleet-platform/blob/f9ce8667831d729ad844510eee87c0a773b56713/tools/task-dispatch/dispatch-voice-llm-redesign-20261207.py#L270-L289) 檢查 PR #3623 squash 前的 head 是否為 dev ancestor；[#3630](https://github.com/ajoe734/drts-fleet-platform/pull/3630) 已針對 squash merge SHA 修正，並在本報告發布前於 12/8 10:23:59 台北合併為 cadf211；本次 fetch/diff 確認只修改 adapter 與其 tests。登錄工具的這個已知問題已修復，不應再重複開相同 patch；它也沒有修改 F01–F14 的產品程式。

### 6.2 另一個 transport/部署分支

[`feat/voice-architecture-completion-20261207` @ `1a44fcb`](https://github.com/ajoe734/drts-fleet-platform/commit/1a44fcbfcf4c27ec604080dfb614a7aebb44d755) 初查時與 dev diverged，ahead 1 / behind 5，25 檔變更，未在本次 PR 搜尋找到對應交付；發布前 dev 另合併了僅影響登錄工具的 #3630。

其 [server main](https://github.com/ajoe734/drts-fleet-platform/blob/1a44fcbfcf4c27ec604080dfb614a7aebb44d755/apps/voice-media-worker/src/server.ts#L306-L326) 確實由 env resolver 建立 hosted transport；可作 F01 修正的重用材料。但該分支基於 #3625 前的 composition signature，不能直接視為目前 dev 已有，也不能直接覆蓋新工具循環。

其新增 [deploy-voice-media-worker workflow](https://github.com/ajoe734/drts-fleet-platform/blob/1a44fcbfcf4c27ec604080dfb614a7aebb44d755/.github/workflows/deploy-voice-media-worker.yml) 仍把 native route/live transport/account capability flags 設為 false。workflow 存在或執行完成都不能直接證明 native voice 已啟用。

## 7. 部署與完成層級

發布前重新讀取最近 100 個 Actions runs，未見 `d8a7397`、`f9ce866` 或 `cadf211` 的 Deploy — Dev。最新可見 [Deploy — Dev 47824659695](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47824659695) 是 12/7 20:53 台北、舊 source `05f0578`；overall failure，但 DB migration 和 Deploy services 兩個 job 成功，失敗在 referral handoff health check。

所以可以說 **新語音重構沒有已核實的部署證據**，不能說整個共享環境從未部署。本次沒有查 Cloud Run live revision 或測真號碼，不猜目前線上 revision。

| 層級 | 本次判讀 |
| --- | --- |
| D0 設計／契約 | 方向充分覆蓋既定需求，33 任務及86案例已有定義 |
| D1 契約／業務／受控DB | 大量實作與真 CI 證據；正式新呼叫鏈仍有 F02–F12 缺陷，不能宣告全部通過 |
| D2 正式 native entry | F01/F02/F03/F07 接線阻塞，尚無同候選真 provider 完整旅程證據 |
| D3 真電話／國台語／暖轉接 | 尚無同候選完整證據，F07/F13/F14 需先修正／評測 |
| D4 試點／一次切換／回復 | 尚無全86案例、frozen F、部署／drain／回復演練收斂證據 |

## 8. 修正收斂方式與平行工作邊界

後續應先將 #3625 已交付的程式對照既有任務，再補缺口；不從 33 項全部重做，也不新增永久 legacy/v2 入口。

| 可並行方向 | 沿用任務 | 首要驗收 |
| --- | --- | --- |
| native 啟動與工具排程 | TRANSPORT、OPENAI/GEMINI、AUDIO，COMPOSE 整合 | 正式 main 真連線、MR/RMR/RRM 都可回結果 |
| 確認／共同命令／資料狀態 | CONFIRM、STATE、ORDERCORE，BOOK 驗旅程 | 實際回讀＋來源、合法 proposal 狀態、同 operation 唯一 receipt、即時與預約 |
| 身分與聯絡方式 | AUTH、QUERY | 跨 request OTP、真資源歸屬、callback-only 權限 |
| PBX 與回撥 | HANDOFF、PBX、CALLBACK | wait→ring→takeover→media ACK；durable callback 與取代排隊競態 |
| 地理、語言與評測資料 | GEO、LANGUAGE、EVAL | 相對位置/路側/入口不丟失；分層原音訊標註 |
| 客服 UI 投影 | UI、STATE，COMPOSE 整合 | 同通兩單一案、pending與最終收據、人工續辦 |

這些方向仍須遵守原 write scopes：`voice-domain-tool-ports.ts`、`server.ts`、shared contracts/migrations 等共用檔不能由多個 owner 同時盲改。以既有 owner 單一寫入，其他 agents 並行準備模組內修正／診斷／測試資料，再由 COMPOSE 整合。修正後才凍結新的 F，讓 DBQA/INTEGRATION 及後續 JOURNEYQA/TELEPHONY/LANGGEOQA 按原 DAG 與資源隔離驗證。

**完成判準是正式入口能走完使用者的服務旅程，並在同一候選保有真實、可恢復的結果；不是有 19 個函式名稱、很多綠燈或大 PR 標題。** 本報告不修改正式 board 的狀態；由既有 Supervisor 將 findings 與原 task acceptance 對照，保留已驗證成果並處理不足的交付。

## 9. 本次可重跑檢查

在審查版本執行；REGISTER 在發布前更新至 cadf211 後覆核：

```bash
# 工具定義檢查：不登錄／不派工
python3 -m unittest discover -s tools/development-orchestrator -p test_voice_llm_redesign_materializer.py -v
python3 tools/task-dispatch/dispatch-voice-llm-redesign-20261207.py --dry-run

# Node 24 診斷：只載入類別與邊界替身，不啟動任何服務
node --disable-warning=ExperimentalWarning docs/04-uat/evidence/voice-llm-redesign-20261208-scheduler-probe.mjs
```

前兩項：f9ce866 的 5/5 tests、cadf211 的 6/6 tests 通過，33 task definitions 驗證通過。第三項：觀察到 F03 的 MR/RMR 死鎖，含 RRM 正常對照。診斷有 scheduler 原始檔 hash 檢查，避免以已變更的 scheduler 原始檔重用本次結果；它不自動宣告修後版本通過。其他 F01–F14 是呼叫鏈／資料契約矛盾或證據缺口，沒有偽裝成本機真 DB／真電話實測結果。
