# DRTS Supervisor 接續執行規格 — 2026-12-20

**本版是目前工作規格入口，沿同一 PR #4072 更新；12/16 版保留為歷史快照。** 本版保留原 C01–C16 與 43 項 V/A/P 索引，沒有新增一套任務板、產品入口或里程碑。

- 撰寫與核對：**ChatGPT**。固定程式基準：`f12a8eeb5145f63aaeb405e3b38edc14b44957c8`；日期依 Asia/Taipei。
- 使用者要求把要修正的項目與報告放上 GitHub，讓原 Supervisor 繼續執行。
- 本輪讀到 GitHub、源碼及既有執行證據，沒有 active runtime board 存取；文件索引不是即時 task status。
- [本輪進度與證據報告](../04-uat/project-progress-verification-20261220.md)、[機器可讀規格補充](project-supervisor-continuation-20261220.json)、[書面回饋入口](../04-uat/project-progress-feedback-20261220.md)。
- 沿用[全專案 M0–M5](project-convergence-plan-20261213.md)及[原 15 張音訊卡](voice-e2e-audio-simulation-execution-plan-20261212.md)。

## 1. Supervisor 接手與採納

1. 使用現場 active release 提供的 STATUS_CLI，先讀當前及歸檔原卡；對照本版原索引與既有後續候選。保留 owner/reviewer、candidate generation、歷史 review/CI/merge/acceptance。
2. 將經核實的 task_spec_ref、write_scopes、required_acceptance 併入原卡；不得刪原 gate 或用本文件直接覆寫 lifecycle。沿用既有 assign metadata transaction，再 show 讀回；note 只是進度記錄。
3. 登錄實際文件 commit、active-release SHA、原卡/後續卡映射、scope/acceptance 前後值、讀回 hash；實際派出才另外填 dispatch/run ID。沒有收據的值保持 null/false。
4. 已合併項先重用；未合併候選由原 owner/reviewer 接續。已接受卡若有新實證，走原 acceptance-review/reopen。不要關掉舊 PR、另造任務或重新分配 owner 來取代這一步核對。
5. 本 PR 保持 draft checkpoint；真正 handoff 鎖定新候選後，由既有 GitHub bus 轉 ready，沿同 SHA review/CI/merge。一般 PR 留言不是自動匯入命令。本次沒有自行啟動第二個 Supervisor。

控制面依據為 [AI 協作規則](../../AI_COLLABORATION_GUIDE.md)、[Supervisor operating model](../../SUPERVISOR_OPERATING_MODEL.md)及[candidate lifecycle](../../tools/development-orchestrator/skills/candidate-lifecycle.md)。原 metadata 命令形狀保留於[12/16 規格第 1 節](project-supervisor-continuation-20261216.md#1-supervisor-第一個動作採納並讀回)，使用前按 active release 核對。

## 2. 優先順序與平行邊界

| 工作線 | 立即工作 | 最後驗收依賴與共用 writer |
| --- | --- | --- |
| C02/C03/C08 | 重用已合併修正，補對應真旅程 | 正式 recovery/admission/handoff 各原 owner；不重寫已修部分 |
| C04 | #4054 吸收 #4080，預檢、B01 正負重跑 | 原 LIVE-PROVIDER 統整；產品修復仍歸產品 owner |
| C05/C06 | 真 PBX 最小媒體診斷、D2 預檢、fault | UA/RTP/ASTERISK/fault 可分葉；COMPOSE/workflow 各一個 writer |
| C07/C09/C10/C11/C12 | 候選審查、契約/案例/PG準備及功能修正 | voice-domain-tool-ports.ts、共用契約與migration單一writer；測試資料可平行 |
| C13 | callers盤點、測試遷移、退休殼清理 | worker啟動組合與workspace/lockfile/CI各由單一owner整合 |
| C14/C15 | 混語/Geo語料、真人/裝置/外部provider證據 | 不等86案或首通完成才準備；各自維持原驗收責任 |
| C01/C16 | 原卡採納、文件gate、單一報表與版本核對 | 本文件不是runtime state；只記真收據 |

**依賴只限制所指的最後整合驗收。** 素材準備、獨立review、既有PG/離線回歸及最小PBX診斷不設全波等待。PSTN不是隔離Asterisk/SIP/WAV前置。產品服務、PG、PBX、browser/E2E server與Docker仍使用既有授權hosted環境，不在此工作VM啟動。

## 3. 逐項工作規格

## C01

**採納最新證據、消除舊候選誤報並讀回原任務**

- 優先度：P0。
- 原任務／已存在後續卡：`VOICE-E2E-REGISTER-001`、`VOICE-E2E-REPORT-001`、`SR-ACCEPT-001`。
- 原規格索引：A01、V04、V06、V10、V13。
- 本輪觀測：本輪讀到GitHub和固定源碼，未讀取現場ai-status或派工狀態。#4072仍是本文件的同一交付入口。
- 相關 PR：[#4072](https://github.com/ajoe734/drts-fleet-platform/pull/4072)、[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)、[#4070](https://github.com/ajoe734/drts-fleet-platform/pull/4070)、[#4074](https://github.com/ajoe734/drts-fleet-platform/pull/4074)、[#4075](https://github.com/ajoe734/drts-fleet-platform/pull/4075)、[#4080](https://github.com/ajoe734/drts-fleet-platform/pull/4080)、[#4086](https://github.com/ajoe734/drts-fleet-platform/pull/4086)。

**修改或唯讀核對範圍**

- `tools/development-orchestrator/bin/ai_status.py`
- `tools/development-orchestrator/control_plane/usecases/task_board_commands.py`

C01 的來源路徑僅供唯讀；其他範圍先與原卡 write_scopes 對帳，不能藉此擴張角色或覆寫共用檔。

**工作步驟**

1. 現場Supervisor先讀active-release提供的STATUS_CLI、原卡和archive，將43項與既有後續卡逐一對回；Cxx/Vxx/Axx/Pxx均不當成新task ID。
2. 把#4070、#4074、#4075、#4080、#4086及本報告已合併表納入重用；#4032→#4057、#4051→#4062、#4034→#4086依已核實替代關係處理。#3984只有重疊部分被#4075涵蓋，須逐檔對帳。
3. 保留原owner/reviewer、scope、required_acceptance、candidate generation與歷史；以既有metadata交易補本規格引用，再show讀回。只寫note或PR留言不算完成採納。
4. 對已接受卡保留舊證據，依原acceptance-review/reopen流程接續；若確實沒有對應原卡，再由現場Supervisor按既有規則登錄有來源的修復項。記錄採納與實際dispatch的不同收據。

**正向完成條件**

- 43 個既有文件索引均有 resolved canonical task 或明確未解 mapping；owner/reviewer/候選與原 gates 可讀回。
- 採納收據記錄實際文件 commit、active release、單卡讀回 hash；真正派出 worker 後另記 dispatch/run ID。

**拒絕／失敗條件**

- 沒有收據時不能寫「已派工／已執行」；不能建立第二份 ai-status、第二個 dispatcher 或依 prose 自動覆寫任務。

**交付證據**

- adoption receipt、單卡 metadata before/after 摘要與 hash、原卡/歸檔映射、未解項清單

**並行界線：** 由現場真正 Supervisor 操作現有交易。這裡的程式路徑僅供核對，不授權修改控制平面程式。

## C02

**重用已合併旅程綁定，驗第二地點與恢復投影**

- 優先度：P0。
- 原任務／已存在後續卡：`VOICE-PREPARE-BOOKING-TASK-BINDING-20261216`、`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`、`VOICE-R03-QUALIFICATION-REQUALIFY-20261210`。
- 原規格索引：V06、V07、V10。
- 本輪觀測：#4070已合併，實讀同候選PG為16檔269通過、task-binding14通過、零skip。worker recordLocation省略task_ref的prior/issued條件仍需專項驗證，尚未證明是最新整通失敗根因。
- 相關 PR：[#4070](https://github.com/ajoe734/drts-fleet-platform/pull/4070)、[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)、[#3968](https://github.com/ajoe734/drts-fleet-platform/pull/3968)。

**修改或唯讀核對範圍**

- `apps/api/src/modules/geo/voice-location.service.ts`
- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `apps/voice-media-worker/src/server/native-provider-recovery.ts`
- `tests/integration/voice-customer-service/r03-qualification.integration.test.ts`
- `tests/unit/voice-w7-provider-recovery-20261212`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 沿#4070正式Geo/booking實作驗合法省略task_ref的單趟與多趟；停止沿用12/16舊244/1作目前阻礙。
2. 在正式native recovery投影與gateway重現：同一旅程先pickup再dropoff均省略task_ref、同欄位重搜、選點後更正及provider斷線恢復。比對API已發location_task_ref、worker snapshot與後續prepare。
3. 若證明recordLocation拒絕合法新結果，沿原recovery卡最小修正；保留跨旅程、版本、expiry及已綁定訂單的限制。若未重現，提交正式caller與結果反證，不因靜態疑點重寫模組。
4. 新整合候選跑適用PG及恢復回歸，再將同候選接入C04真provider叫車。

**正向完成條件**

- 合法省略task_ref能保留兩個已選地點並建立正確提案；兩趟不串資料，重搜及恢復後讀回一致。
- 原#4070 PG證據保留其candidate與test-merge checkout；新候選另有自身適用回歸，不挪用舊綠燈。

**拒絕／失敗條件**

- 跨session/旅程、過期location、舊resolution_version與終態訂單引用不得產生業務副作用。

**交付證據**

- 正式API輸入輸出、snapshot前後、完整candidate/checkout、PG與provider恢復trace；明列已修與待重驗範圍。

**並行界線：** Geo/domain/recovery 與 C07、C09、C10、C12 共用檔案需單一 writer；測試與錯誤分析可平行。

## C03

**重用已修口頭錄音同意，完成通話與PBX授權驗收**

- 優先度：P0。
- 原任務／已存在後續卡：`VOICE-R03-NATURAL-RECORDING-CONSENT-20261210`、`VCS-RECORDING-001`。
- 原規格索引：V05。
- 本輪觀測：#4071 Worker與#4074 API已合併；API支援speech_llm，33個錄音PG及同批255案通過。不能再列DTMF-only或雙undefined斷言為現行缺陷。
- 相關 PR：[#4071](https://github.com/ajoe734/drts-fleet-platform/pull/4071)、[#4074](https://github.com/ajoe734/drts-fleet-platform/pull/4074)。

**修改或唯讀核對範圍**

- `apps/api/src/modules/voice-booking/voice-pbx-admission.service.ts`
- `apps/voice-media-worker/src/server/pbx-recording-consent.ts`
- `tests/integration/voice-customer-service/r03-natural-recording-consent.integration.test.ts`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 保留readScopedRecordingConsent已完成的speech/DTMF分流、用途、utterance、caller leg、notice序號與echo檢查；不另寫issuer。
2. 以同一通真音訊做開場告知→自然答應→API issuance→PBX start ACK→finalize；對拒絕錄音與未答應路徑按原設計處理。
3. 重送、過期、跨leg、背景/助理回音、掛斷及provider failure都須留下正式狀態；只能在新實測顯示具體缺陷時回原owner修。

**正向完成條件**

- 合法口頭同意取得同scope正式授權，PBX實際開始錄音並有相符ACK及finalize；同候選正向測試不以兩個空值判成功。

**拒絕／失敗條件**

- 拒絕、沉默、錯誤notice/leg、回音與重放不能開始錄音或發出有效授權。

**交付證據**

- 同通caller/assistant音訊、notice/utterance、API authority、PBX ACK及finalize；保存既有PG33/255的版本邊界。

**並行界線：** API scope 由 Supervisor 加回原卡或既有後續卡；與 C13 admission 清理協調，不能新增 speech 專屬第二 issuer。

## C04

**吸收確認競態修正後，完成真provider建單與拒絕兩通重驗**

- 優先度：P0。
- 原任務／已存在後續卡：`VOICE-E2E-LIVE-PROVIDER-001-DEV-4`、`VOICE-E2E-LIVE-PROVIDER-001`、`VOICE-E2E-SCENARIO-001`、`VOICE-E2E-API-DB-001`、`VOICE-E2E-EVIDENCE-001`、`VOICE-E2E-CORPUS-001`、`VOICE-GEMINI-CONFIRMATION-PREEMPT-20261217`。
- 原規格索引：A03、A06、A07、A08、A09。
- 本輪觀測：#4054 head4fc871a1的run49964927767兩通皆prepare成功及播放摘要，之後SOURCE_AMBIGUOUS且decision=null；#4080修正已進dev，尚缺吸收修正後的同版實測。
- 相關 PR：[#4054](https://github.com/ajoe734/drts-fleet-platform/pull/4054)、[#4070](https://github.com/ajoe734/drts-fleet-platform/pull/4070)、[#4080](https://github.com/ajoe734/drts-fleet-platform/pull/4080)。

**修改或唯讀核對範圍**

- [tests/e2e/voice-audio/provider/full-booking](https://github.com/ajoe734/drts-fleet-platform/tree/4fc871a1e3c40bbefd21b188d0788f83d5dda277/tests/e2e/voice-audio/provider/full-booking)（候選才有；固定來源，不宣稱已在 dev）。
- `tests/e2e/voice-audio/scenario`
- `tests/e2e/voice-audio/api-db`
- `tests/e2e/voice-audio/evidence`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 原DEV-4候選吸收目前dev，至少包含#4070與#4080，沿原full-booking harness與workflow固定candidate/worker/API/schema；不重開已修確認競態的重複實作。
2. 先完成既有離線預檢；在既有授權hosted環境和累計費用限制內重跑B01與B01-reject。保留主連線、隔離確認連線、readback generation/sequence與播完後呼叫者發話的關聯。
3. B01必須從LLM選工具到確認、正式建單、dispatch、driver task及durable receipt全部相符；拒絕案必須真正完成reject決策並零提交效果。
4. 新失敗按真trace區分產品、caller素材、測試工具或環境；回原修復卡。等待逾時、HTTP201、failures空陣列或零訂單均不可當通過。ARI loopback結果保持原標籤，真Asterisk證據由C05補。

**正向完成條件**

- 同一候選B01實際成功建單/派遣/司機任務/收據；B01-reject有已完成拒絕決策且全部提交效果為零。
- readback後真人或合成caller音檔來源、主/隔離連線及API/PG同通一致；真LLM自行決定工具。

**拒絕／失敗條件**

- 提前確認、回音、過期proposal、錯誤來源、重送、取消/掛斷均不誤提交；不得為過測而繞過正式確認或直接注入訂單。

**交付證據**

- candidate/worker/API/schema版本、run/job、原始receipt與hash、音訊及tool trace、正負兩通正式DB readback、cleanup與成本。

**並行界線：** 原LIVE-PROVIDER-DEV-4 owner整合；正式Worker/API修復仍回原產品owner。CORPUS/scenario分析與C05最小媒體診斷可平行。

**最後整合驗收依賴：** C02；不阻擋前置獨立工作。

## C05

**完成真Asterisk SIP/WAV媒體與業務閉環**

- 優先度：P0。
- 原任務／已存在後續卡：`VOICE-E2E-ASTERISK-001`、`VOICE-E2E-SIP-UA-SPIKE-001`、`VOICE-E2E-RTP-001`、`VOICE-E2E-COMPOSE-001`。
- 原規格索引：A02、A04、A05、A13。
- 本輪觀測：#4057、#4143 Asterisk及#4149 dispatch receipt接線已合併。#4146/#4152/#4120等後續候選沿原任務收斂，不能把離線collector通過當作實際Asterisk通話。
- 相關 PR：[#4057](https://github.com/ajoe734/drts-fleet-platform/pull/4057)、[#4143](https://github.com/ajoe734/drts-fleet-platform/pull/4143)、[#4149](https://github.com/ajoe734/drts-fleet-platform/pull/4149)、[#4146](https://github.com/ajoe734/drts-fleet-platform/pull/4146)、[#4152](https://github.com/ajoe734/drts-fleet-platform/pull/4152)、[#4120](https://github.com/ajoe734/drts-fleet-platform/pull/4120)。

**修改或唯讀核對範圍**

- `tests/e2e/voice-audio/asterisk`
- `tests/e2e/voice-audio/rtp`
- `tests/e2e/voice-audio/compose`
- `tests/e2e/voice-audio/sip-ua-spike`
- `tests/e2e/voice-audio/sip-ua-preflight`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 重用既有ASTERISK/UA/RTP/COMPOSE；最小診斷先提供真PJSIP INVITE、ARI channel/bridge/ExternalMedia、caller RTP與assistant return capture，含停用回程音訊負向和零孤兒清理。PSTN不是前置。
2. 核對#4146長時間RTP序號回繞、#4152晚到hangup、#4120資源驗證/釋放候選的最新review及CI，避免第二套UA/collector。失敗依實際job定位，非一律判Asterisk故障。
3. 最終在同次Asterisk通話串正式Worker、真provider、API/PG及dispatch，沿#4149核對同張業務收據。ARI loopback、分開兩通或舊版本素材不能拼成真PBX成功。

**正向完成條件**

- 真PBX雙向媒體、業務提交與同通證據一致；channel/bridge/process/network在結束後可讀回已清理。

**拒絕／失敗條件**

- 無回程、晚到/重播事件、序號回繞、來源錯置、資源初始化失敗均被辨別且有界清理；不以synthetic peer冒充PBX。

**交付證據**

- SIP/ARI生命週期、兩向RTP/WAV與來源、business receipt、teardown、固定版本及profile。

**並行界線：** COMPOSE/啟動契約一位 writer；ASTERISK、UA、RTP 可以獨立平行。最小媒體驗證不依賴 C04；最終業務閉環消費 C04 結果。PSTN 不是前置條件。

**最後整合驗收依賴：** C04；不阻擋前置獨立工作。

## C06

**修D2預檢交付並取得真provider觀測與故障恢復**

- 優先度：P0。
- 原任務／已存在後續卡：`VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212`、`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`、`VOICE-E2E-FAULT-001`、`VOICE-E2E-EVIDENCE-001`。
- 原規格索引：V04、V07、A07、A10。
- 本輪觀測：#4065觀測修正已合併。dry-run50642240561雖綠燈，deploy參數解析失敗、execution空、provider sessions=0；#4166為修復候選。#4165是現有fault候選。
- 相關 PR：[#4065](https://github.com/ajoe734/drts-fleet-platform/pull/4065)、[#4166](https://github.com/ajoe734/drts-fleet-platform/pull/4166)、[#4165](https://github.com/ajoe734/drts-fleet-platform/pull/4165)、[#4133](https://github.com/ajoe734/drts-fleet-platform/pull/4133)。

**修改或唯讀核對範圍**

- `tests/d2/voice-customer-service`
- `tests/e2e/voice-audio/provider`
- `tests/e2e/voice-audio/faults`
- `tools/voice-d2-live-provider`
- `apps/voice-media-worker/src/server/native-provider-recovery.ts`
- `.github/workflows/voice-d2-live-provider-probe.yml`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 原D2 harness owner收斂#4166 secret_mounts解析修正；核對包含第二個等號的完整設定仍按原CLI規格傳遞，deploy失敗/空execution不得產生成功預檢結論。
2. 先取得同版真正Job deploy/execute/readback/cleanup的dry-run收據，明列0 provider sessions；之後依原授權取得真正live觀測，不把兩者credit混合。
3. 沿已合併#4065及現有#4165收集原連線工具事件、輸入送達、實測RTP損傷、故障觸發及恢復；對斷線後pending命令查權威收據，避免重複交易。
4. R01所需provider arguments delta/done不支援或未觀測就保留缺證；不以網路分包/合成事件/不同連線資料拼成通過。

**正向完成條件**

- dry-run有真正有效execution/readback且零provider；live另有真session及逐案觀測。
- 同通loss/jitter/barge-in/斷線/API failure後，正式恢復與DB效果符合原case，實測損傷來源一致。

**拒絕／失敗條件**

- CLI錯誤、空execution、跨連線或跨tool證據、缺provider event、計畫損傷與實測不符，不可判live pass；重送不重複提交。

**交付證據**

- #4166同候選CI、dry-run實際Job收據、後續live run、R01觀測及fault/recovery/DB trace；不保留secret值。

**並行界線：** D2 workflow/tooling一位writer；fault collector與產品recovery owner分離，scope交疊由原Supervisor協調。

**最後整合驗收依賴：** C02；不阻擋前置獨立工作。

## C07

**收斂既有重訂三條工作及同版取消後部分成功驗收**

- 優先度：P1。
- 原任務／已存在後續卡：`VOICE-W7-REBOOK-PREFLIGHT-20261212`、`VOICE-W7-REBOOK-FOLLOWUP-20261212`、`VOICE-W7-REBOOK-PG-20261212`。
- 原規格索引：V08。
- 本輪觀測：#3887最新8667e573 CI成功但未合併；#4118/#4104已有候選且各有CI失敗，失敗分別在UI JSON解析及Driver/Forwarder測試，不能直接歸因rebook。
- 相關 PR：[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)、[#4118](https://github.com/ajoe734/drts-fleet-platform/pull/4118)、[#4104](https://github.com/ajoe734/drts-fleet-platform/pull/4104)。

**修改或唯讀核對範圍**

- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `apps/api/src/modules/voice-booking/voice-booking-draft.service.ts`
- `tests/integration/voice-customer-service/w7-r03-journey-geo.integration.test.ts`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 沿#3887 preflight、#4118 followup、#4104 PG各原卡核對依賴與同版candidate；已有實作先review/integrate，不開第四條rebook入口。
2. 先定位並處理最新CI的具體失敗，若為上游已追蹤缺陷沿原candidate-blocker流程；不skip或引用另一SHA綠燈。
3. 驗新方案可用後才確認取消；取消與重訂的確認/收據分開，舊單取消成功但新單失敗時明確說明部分成功並建立可重查後續，不能回滾假裝舊單仍在。
4. 用正式公開收據及獨立PG快照逐筆比對，重連只讀既有結果，避免重複取消、扣款、建單。

**正向完成條件**

- 跨產品合法重訂有兩階段確認及可追溯操作receipt；部分成功、重送、重連後讀回一致。

**拒絕／失敗條件**

- 不可售新方案不得先取消；不把一個同意跨用在兩個不同承諾；失敗不得謊稱整組成功或再次取消。

**交付證據**

- 三個原候選完整SHA及各自CI/review、正式cancel/rebook收據、同版PG與音訊部分成功案例、重連查證。

**並行界線：** domain/proposal writer 與 C02 共用，其他agent可平行檢查PG及準備B11素材。

## C08

**重用已合併轉人工原子性，完成真席位接手與回撥替代**

- 優先度：P1。
- 原任務／已存在後續卡：`VOICE-HANDOFF-ENQUEUE-ATOMICITY-20261215`、`VCS-HANDOFF-001`、`VCS-PBX-001`、`VCS-TELEPHONY-001`、`VCS-CALLBACK-001`、`VOICE-HANDOFF-ENQUEUE-ATOMICITY-REDO-20261217`。
- 原規格索引：V12。
- 本輪觀測：#4086重做#4034且已合併；handoff12案及同批R03 281案通過、零skip。舊#4034 migration allocation失敗屬被替代候選，不再當目前產品阻礙。
- 相關 PR：[#4086](https://github.com/ajoe734/drts-fleet-platform/pull/4086)、[#4034](https://github.com/ajoe734/drts-fleet-platform/pull/4034)、[#4164](https://github.com/ajoe734/drts-fleet-platform/pull/4164)。

**修改或唯讀核對範圍**

- `apps/api/src/modules/voice-booking/voice-handoff.service.ts`
- `apps/api/src/modules/voice-booking/voice-handoff-tool-ports.ts`
- `apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts`
- `tests/integration/voice-customer-service/r03-handoff-enqueue-atomicity-20261217.integration.test.ts`
- `tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 保留#4086原因欄位與入列失敗回滾，將舊#4034按原卡記為已被替代；不重開同一migration修復。
2. 以LLM明確可選request_handoff驗兩種入口：客戶直接要求，以及模型在持續對話中決定需要協助。普通預約/取消/混語/模糊位置仍先用正式自助工具與澄清。
3. 在實際PBX/席位驗排隊、接聽、AI釋放所有權、雙向音訊、掛斷/撤回、無席位轉callback；回撥勝方與人工接通競態只保留一個有效結果。

**正向完成條件**

- request_handoff取得真queue/seat/readback且所有權正確；可用回撥與context交接完整；同候選正式PG及真席位音訊證據。

**拒絕／失敗條件**

- 入列失敗不把session留在假handoff狀態；重送不雙入列，AI與真人不雙主控，callback與已接手人工不雙贏。

**交付證據**

- #4086原PG版本、同通request_handoff/queue/seat/ownership/PBX雙向媒體/回撥交易結果。

**並行界線：** 沿原HANDOFF/PBX/TELEPHONY/CALLBACK owner分工；不以舊allocation問題再佔用migration writer。

## C09

**補正式查單篩選、指代與穩定排序**

- 優先度：P1。
- 原任務／已存在後續卡：`VCS-QUERY-001`、`VCS-COMPOSE-001`。
- 原規格索引：V02。
- 本輪觀測：f12a formal handleListBookings仍忽略_args；contract仍宣告from/to/status/hint。#4075刪除舊factory過濾測試不代表正式功能完成。
- 相關 PR：[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)。

**修改或唯讀核對範圍**

- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `packages/contracts/src/voice-agent-tools.ts`
- `tests/unit/voice-customer-service`
- `tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 從正式tool contract定義日期區間、狀態、hint/指代、多筆消歧及穩定排序語意；搜尋所有正式caller與API回讀，不再新增查單factory。
2. 在已授權訂單集合內實作篩選，使用Asia/Taipei日期邊界和固定排序/tie-breaker。不能用hint擴張可存取範圍，未知或多解需澄清。
3. 補正式gateway→domain→repository/PG回歸：跨日、時區、相同時間、已取消/完成、不同訂單、空結果及對話中的「明天那一趟」。

**正向完成條件**

- from/to/status/hint會改變正確結果集合；同樣輸入順序穩定，未過濾的合法查單仍正常。

**拒絕／失敗條件**

- 越界訂單不洩漏，無效日期或模糊指代不任選；不能靠測試自行過濾fixture後宣稱正式handler完成。

**交付證據**

- 正式handler舊失敗/新通過、輸入參數與PG期望集合、consumer回歸、全SHA及同版run。

**並行界線：** domain/contracts與C02/C10/C12單一writer；測試檔承接先與#3984owner對齊。

## C10

**讓驗證方法公開、實際交付與授權收據一致**

- 優先度：P1。
- 原任務／已存在後續卡：`VCS-AUTH-001`、`VOICE-R03-HISTORY-ORDER-AUTH-20261210`。
- 原規格索引：V03。
- 本輪觀測：四種method仍共用phone OTP，實際sms.sendOtp，challenge卻保留args.method；語音/callback/agent-assisted標籤不等於各通道已實作。

**修改或唯讀核對範圍**

- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts`
- `packages/contracts/src/voice-agent-tools.ts`
- `tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 建立正式可用method與delivery capability對照，LLM只能取得已接通且當前可用的方法；無法交付的方法回可理解限制，不默默改送SMS仍記voice。
2. 沿用durable OTP、principal解析與grant機制，按實際provider回執記錄method/target/result。實作既有規劃中需要的語音/回撥/人工流程或明確收斂可用方法，不加第二identity engine。
3. 以市話、無法收簡訊、換回覆號碼與新session查歷史訂單驗自然澄清及LLM自選人工；callback_contact不能直接變booking_access。

**正向完成條件**

- 實際送達通道、客戶對話、challenge與grant紀錄一致；合法身份可從沒有預塞訂單權限的新session查到自身訂單。

**拒絕／失敗條件**

- 不支援方法不能假成功；過期/錯碼/重放/另一帳戶或scope拒絕；市話不被迫收SMS或使用數字IVR。

**交付證據**

- 可用方法投影、真delivery adapter受控收據、正式principal/grant/PG正負案例及市話可用流程。

**並行界線：** auth/domain/contracts同writer；method能力不能用新的意圖分類器或強制人工替代整體自助範圍。

## C11

**修callback可空期限及跨API、兩頁與SLA的一致性**

- 優先度：P1。
- 原任務／已存在後續卡：`VCS-CALLBACK-001`、`VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210`、`VCS-TELEPHONY-001-DEV-2`。
- 原規格索引：V14。
- 本輪觀測：f12a mapper仍把null due_at轉1970。#4164最新611aeecf只改兩個證據核對器檔，不修產品，不可用其離線通過結案。
- 相關 PR：[#4164](https://github.com/ajoe734/drts-fleet-platform/pull/4164)。

**修改或唯讀核對範圍**

- `apps/api/src/modules/voice-booking/voice-callback.service.ts`
- `packages/contracts/src/voice-callback-operations.ts`
- `apps/ops-console-web/app/callcenter/voice-callbacks/page.tsx`
- `apps/ops-console-web/app/callcenter/page.tsx`
- `tests/unit/voice-customer-service`

- `tests/integration/voice-customer-service`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 原CALLBACK產品owner將未指定期限在正式DB/API/contract保留null，核對create/read/list/reconnect所有投影；不靠UI遮1970掩蓋底層值。
2. 兩頁依正式來源顯示「未指定」並依原優先級、null-last、建立時間/task排序；SLA排除未到期、已完成或取消及未設期限的假逾期。指定時間保留同一瞬間的時區等值。
3. 沿#4164證據owner收斂核對器，消費同一真callback的原確認、公開收據、PG、兩頁與SLA觀測；驗證器的合成正例與產品修正/實際PG/真機分開報。
4. 保留收件人、同意revision與handoff/callback競態的既有回歸。

**正向完成條件**

- 未指定dueAt經PG/API/兩頁全程null語意一致，指定期限不變；排序及SLA有同一callback的實際讀回。

**拒絕／失敗條件**

- epoch假值、偽逾期、跨candidate/他案/不同callback收據或接手後再回撥均不可判成功。

**交付證據**

- 正式mapper舊失敗/新通過、PG正負、兩頁讀回/排序/SLA、#4164核對器同SHA結果與真實artifact。

**並行界線：** callback與handoff取代交易交集由C08共同writer；Ops兩頁與contracts一併收斂。

## C12

**逐項承接後續審查的V15–V18，不以摘要覆蓋finding**

- 優先度：P1/P2。
- 原任務／已存在後續卡：`VCS-BOOK-001`、`VCS-CHANGE-001`、`VCS-HANDOFF-001`、`VCS-CONFIRM-001`、`VCS-REFUND-001`、`VCS-ORDERCORE-001`、`VOICE-R03-QUALIFICATION-REQUALIFY-20261210`、`VOICE-R03-CONFIRM-TX-DISPATCH-20261210`。
- 原規格索引：V15、V16、V17、V18。
- 本輪觀測：V15–V18沿用原開發者補充；本輪沒有逐一在f12a重跑。先核最新candidate是否已修，再保留未解項，不把歷史finding全部宣布仍存在。
- 相關 PR：[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)、[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)。

**修改或唯讀核對範圍**

- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `apps/api/src/modules/voice-booking/voice-booking-draft.service.ts`
- `apps/api/src/modules/voice-booking/voice-booking.repository.ts`
- `apps/api/src/modules/owned-mobility/owned-mobility.service.ts`
- `apps/api/src/modules/owned-mobility/owned-mobility.repository.ts`
- `tests/integration/voice-customer-service`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 先用原43規格、正式caller及當前candidate逐項核V15–V18；每項寫接受/已修反證/仍待驗，不能只靠舊expected-fail總數。
2. V15：需專人產品的正式工具結果應給LLM可使用的handoff建議與原因，讓模型依語意選request_handoff；不自動把所有預約取消轉人工。
3. V16：確認後執行前重驗提案內容hash，逐一核對booking/change/refund等已列動作，重用canonical-json與正式proposal。
4. V17：正式資格guard已有者只補缺的正負回歸；缺資格或需求資料的改單不得繼續，不重寫已存在guard。
5. V18：confirm時重新確認最新order狀態與revision，改單不得修改已完成訂單；取消也補同樣競態與負向，沿正式交易保持原子性。

**正向完成條件**

- 四finding各有最新SHA、正式caller與舊/新結果；已修項給反證，未修項提供實作與範圍。

**拒絕／失敗條件**

- payload確認後變更、終態競態、缺資格不得產生副作用；不把handoff建議改為傳統意圖路由。

**交付證據**

- V15–V18逐項現況、完整SHA、正式caller、可重跑case、實際PG/transaction結果及原owner回饋；不得把靜態摘要當動態重現。

**並行界線：** 按原43項中V15–V18詳細規格承接，不另建四張重複卡；domain共享writer與C02/C07/C09/C10協調。

## C13

**對帳已刪工廠，清剩餘legacy組裝及退休殼**

- 優先度：P1/P2。
- 原任務／已存在後續卡：`VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211`、`VCS-CLEANUP-001`、`VCS-COMPOSE-001`、`SR-FLEET-DATA-001`、`REFERRAL-EMBED-MIGRATE-20260616`、`SYS-UI-005`。
- 原規格索引：V01、V09、P03、P04。
- 本輪觀測：#4075已刪13個test-only factory並遷移測試；createVoiceStatePersistencePort仍有state/DBQA caller。legacy fixture-only組裝及三個退休app殼仍在，未證明有第二個live產品引擎。
- 相關 PR：[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)、[#4075](https://github.com/ajoe734/drts-fleet-platform/pull/4075)。

**修改或唯讀核對範圍**

- `apps/api/src/modules/voice-booking/voice-confirmation.service.ts`
- `apps/api/src/modules/voice-booking/voice-booking.repository.ts`
- `apps/voice-media-worker/src/server.ts`
- `apps/voice-media-worker/src/server/media-worker-server.ts`
- `apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts`
- `apps/passenger-web`
- `apps/concierge-portal-web`
- `apps/tenant-portal-web`
- `pnpm-workspace.yaml`
- `pnpm-lock.yaml`
- `playwright.config.ts`
- `.github/workflows/ci.yml`
- `.github/workflows/ci-integ.yml`

- `playwright.concierge-map-booking.config.ts`
- `playwright.tenant-map-booking.config.ts`
- `tests/e2e/concierge-map-booking-ui.spec.ts`
- `tests/e2e/tenant-map-booking-ui.spec.ts`
- `tests/unit/voice-customer-service/state.test.ts`
- `tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts`
- `tests/unit/cleanup-retired-dev-service.test.ts`

- `tests/integ/oidc-pkce-bff-route.test.ts`
- `tests/unit/ui17-map-20260924/canvas-regression.test.ts`
- `tests/unit/tenant-booking-lifecycle-canonical-flow-20261015/address-handoff.test.tsx`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 逐檔對帳#3984與#4075：已刪六檔與confirmation/handoff factory不再重做；#3984語言heuristic、重複fixture、介面、Fleet空殼等未重疊差異，查當前caller/測試後只承接仍需要部分。禁止盲合併舊整包或復活已刪實作。
2. 從正式main/server/composition畫實際caller圖，保留native duplex factory與正式receipt mapper；將legacy fixture-only coordinator、啟動選項及相關測試改接正式入口後，刪無caller的舊組裝。strict拒絕本身不代表所有測試已可移除。
3. createVoiceStatePersistencePort仍供DBQA/state合法測試；先確定正式repository承接等值斷言再評估刪除，沒有替代前保留並註明用途。
4. 退休passenger-web/concierge/tenant-portal先遷移地圖、OIDC、lifecycle、idempotency的有效測試到現役surface，再清scripts/workspace/lockfile/Playwright/CI引用。保留退休host404及活躍passenger-app-web。
5. 交付逐項reuse/migrate/delete證據與刪後caller掃描，限定任務scope；不要整檔刪掉同檔native factory，也不要為通過測試保留永久雙入口。

**正向完成條件**

- 正式native/工具/receipt路徑唯一；被遷移的有效行為有正式caller回歸；刪除檔沒有runtime/build/test引用。

**拒絕／失敗條件**

- 退休host仍404；舊env無法重新啟用錯誤流程，現役入口與DBQA必要斷言不被誤刪。

**交付證據**

- 原#3984/#4075逐檔交集/餘項、caller圖、可重用清單、測試遷移對照、刪除清單、正式路徑回歸。

**並行界線：** C13按API/Worker/退休UI切片給不同writer；共用server、contracts、lockfile與CI各一位writer。P04 canonical歸檔映射先由Supervisor解析。

## C14

**驗國台語混說、路口地標澄清與原86案分層**

- 優先度：P1。
- 原任務／已存在後續卡：`VCS-LANGGEOQA-001`、`VCS-LANGUAGE-001`、`VCS-GEO-001`、`VCS-EVAL-001`、`VOICE-E2E-CORPUS-001`、`VOICE-E2E-CASE-MAP-001`、`VOICE-E2E-86-RUN-001`。
- 原規格索引：V11、A03、A11、A14。
- 本輪觀測：原manifest仍為86案，其中77案有D2義務；這是定義分母，不是已執行成績。本輪沒有新增真人混語/地點語料或整體實測。

**修改或唯讀核對範圍**

- `tests/fixtures/voice-customer-service/cases-86.json`
- `tests/fixtures/voice-customer-service/stratified-corpus-plan.json`
- `tests/fixtures/voice-audio-e2e`
- `tests/e2e/voice-audio/case-map`
- `apps/voice-media-worker/src/language/language-router.ts`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 重用cases-86與case-map，不改成另一案例清單；先1條閉環、10smoke，再補77個D2及9個非D2原層級義務。每案同時保留其他D1/D3/D4責任。
2. 語料涵蓋同句/跨句國台語切換、口音、長者、噪音、插話與自行更正。模型在持續對話中理解，不要求用戶選語言/意圖數字；provider不支援或低信心時自然澄清及可選人工。
3. 用「路口便當店旁」等不精確描述測城市/路口/地標候選、多店/道路同名、哪一側/入口及可停靠位置；經正式Geo與營運資格驗證後才產生可用location_ref，不猜門牌或直接提交猜測座標。
4. 合成音訊驗工程路徑；真人holdout與獨立母語評分驗語意及可用性。記錄授權/去識別/分層，不以合成混語冒充真人成績。

**正向完成條件**

- 中途改時間/地點/需求能在同旅程更新；混語與模糊位置經必要澄清完成正確提案及讀回。
- 86案分母及原full_acceptance_owner不變，每案按實際profile/層級列passed/failed/blocked/not_run/not_applicable。

**拒絕／失敗條件**

- 不得用expected_tools驅動產品、硬編語句規則代模型、猜地址、不必要轉人工，或把synthetic/ARI loopback標成真人/PBX。

**交付證據**

- 音訊/逐字稿/語料來源與strata、Geo候選及停靠檢查、工具/DB效果、獨立語意評分與逐案結果。

**並行界線：** 語料、案例、地圖驗證可立即並行；最終Audio-SIP列只有C05真鏈證據才給credit，D3真人與席位義務保留原owner。

**最後整合驗收依賴：** C05；不阻擋前置獨立工作。

## C15

**接續全平台原P01–P10，不以語音或核對器綠燈取代實測**

- 優先度：P1/P2。
- 原任務／已存在後續卡：`ENTERPRISE-EMBED-S2-FLOW-20261209`、`PARTNER-BOOKING-PUBLIC-AND-PROGRAM-REAL-FLOWS-20261209`、`PARTNER-BOOKING-CANCEL-20261209`、`DRIVER-AUTO-ACCEPT-RADIUS-IN-DISPATCH-20261209`、`DRIVER-PLATFORM-BINDING-STATES-20261209`、`DRIVER-OPS-INSTRUCTION-AND-ACTION-RECEIPTS-20261209`、`SR-LIVE-DRIVER-001`、`NATIVE-SIGNED-BUILD-READBACK-20261123`、`SR-LIVE-FINANCE-001`、`SR-LIVE-FORWARD-001`、`BUREAU-R11-EXISTING-TRIP-RECORD-SOURCE-FOLLOWTHROUGH-20261025`、`BUREAU-R13-AGENCY-PORTAL-DEPLOY-WIRING-20261025`、`SR-LIVE-DOC-001`、`SR-LIVE-PUSH-001`、`SR-LIVE-MAIL-001`、`SR-ACCEPT-001`。
- 原規格索引：P01、P02、P05、P06、P07、P08、P09、P10。
- 本輪觀測：#4047 Driver Ops已合併；#4136/4167等仍有候選。#4157為測試時序修正，#4159為live-ops證據核對修正，均不自動等於真機或營運驗收完成。
- 相關 PR：[#4047](https://github.com/ajoe734/drts-fleet-platform/pull/4047)、[#4136](https://github.com/ajoe734/drts-fleet-platform/pull/4136)、[#4167](https://github.com/ajoe734/drts-fleet-platform/pull/4167)、[#4157](https://github.com/ajoe734/drts-fleet-platform/pull/4157)、[#4159](https://github.com/ajoe734/drts-fleet-platform/pull/4159)。

**修改或唯讀核對範圍**

- `apps/enterprise-dispatch-web`
- `apps/partner-booking-web`
- `apps/driver-app`
- `apps/passenger-app`
- `apps/api/src/modules/billing-settlement`
- `apps/api/src/modules/forwarder`
- `apps/api/src/modules/agency-access`
- `docs/03-runbooks/system-remediation-20260906`
- `docs/04-uat/system-remediation-20260906`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. P01/P02接企業、Partner及Driver偏好的既有正式UI/API/派遣；同一新候選驗訂單/司機任務/取消與回收，不能只看空殼或舊版本green。
2. P05沿#4047重用Driver Ops，收斂#4136真機證據與現有推播候選；真Android/iOS簽署build、登入/切帳號/背景/重連/動作回執與公開API環境各有實測。
3. P06–P09沿原PSP、Forwarder、Agency、文件/PDF/推播/郵件任務，提交實際provider/部署後資料與可取回輸出，不以離線verifier或schema代表已外送。
4. P03/P04由C13清理；P10保留AV/ROC/Recorder既有介面與責任邊界，以模擬/實車證據分列。P10舊索引沒有canonical task ID，現場Supervisor先核現行/歸檔映射，禁止猜派owner。
5. live-ops沿#4159核同base restore/sweep等證據，另讀實際capacity/restart結果；可先做不依賴語音的工作，不為了等待86案凍結全平台。

**正向完成條件**

- 每個P項有原task與正式入口、同版實際輸出/裝置/provider/部署讀回；未解映射及未驗範圍明列。

**拒絕／失敗條件**

- 只合併核對器、離線合成資料、跨base/候選/裝置拼接或舊部署不能抵用實際驗收。

**交付證據**

- P01–P10逐項原任務/候選/實際結果映射，Driver/native build與裝置收據、外部provider/部署讀回、AV模擬與實車邊界。

**並行界線：** 依原43項按獨立app/adapter平行；C13只處理P03/P04。#4047綠CI不自動等於真機完整驗收。

## C16

**修文件gate、沿唯一報表核同版CI及發布證據**

- 優先度：P0。
- 原任務／已存在後續卡：`VOICE-E2E-CI-001`、`VOICE-E2E-REPORT-001`、`VOICE-R03-F4-CANDIDATE-REFREEZE-20261211`、`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`、`VCS-RELEASE-001`、`SR-ACCEPT-001`。
- 原規格索引：V10、V13、A07、A12、A15。
- 本輪觀測：#4072舊文件CI有4處missing cited paths，本次修連結並建立真實空白回饋模板。#4150/#4155已合併；#4163/#4162為現有報表/離線runner候選。main已進5dc60fef，但不是最新dev實際部署證據。
- 相關 PR：[#4072](https://github.com/ajoe734/drts-fleet-platform/pull/4072)、[#4150](https://github.com/ajoe734/drts-fleet-platform/pull/4150)、[#4155](https://github.com/ajoe734/drts-fleet-platform/pull/4155)、[#4163](https://github.com/ajoe734/drts-fleet-platform/pull/4163)、[#4162](https://github.com/ajoe734/drts-fleet-platform/pull/4162)、[#4161](https://github.com/ajoe734/drts-fleet-platform/pull/4161)。

**修改或唯讀核對範圍**

- `tests/e2e/voice-audio/ci`
- `tests/e2e/voice-audio/evidence`
- `docs/04-uat/voice-customer-service-release-candidate.md`
- `.github/workflows/ci.yml`
- `.github/workflows/ci-integ.yml`
- `.github/workflows/deploy-dev.yml`
- `tests/unit/voice-audio-report/reconcile.mjs`
- `tools/ci/git/check_canonical_consistency.py`

只在原任務核准範圍內續作；同檔的其他有效功能與測試先追 callers。

**工作步驟**

1. 沿本PR修候選來源引用與回饋文件，跑canonical consistency、文件連結/43映射、分類及commit gate；不跳過或更改檢查器。
2. 沿#4150/#4163現有reconcileMilestoneEvidence入口分清case驗收責任與實際修復owner。產品/測試工具/語料/環境依證據指派，不按首敗stage猜根因，不另建case ledger。
3. 收斂#4162及既有CI收據，以candidate、checkout/test-merge、worker/API/schema、artifact固定範圍核對。跨版本結果不能拼成總pass，skip/缺件/失敗與成功分列。
4. 第一通、10smoke與分層矩陣各有獨立報告；已觀測full-booking artifact於2026-12-24到期前按原受控證據流程留存必要原件及hash，不只保存即將失效的網址。
5. 沿原M0–M5及candidate lifecycle收斂，真正active-board handoff後才由GitHub bus轉ready；部署另核publish/image/migrations/服務SHA與回滾。回饋用本次模板，缺證不填done。

**正向完成條件**

- 文件引用gate通過；43原索引與16接續指令雙向一致；報表由唯一原case-map/validator產生並保留未決finding。
- CI/review/merge/acceptance各對應同候選，部署/實測另有真正收據，開發者反證可追溯。

**拒絕／失敗條件**

- 空execution/0 sessions的dry-run、單純PR合併、case定義、舊SHA綠燈或schema有效不得替代完成；不手寫假採納或真機結果。

**交付證據**

- 本文件diff/links/canonical/classification檢查、實際PR新head/CI讀回、Supervisor採納收據、逐案報表、artifact retention與release/deploy讀回。

**並行界線：** CI和release指標一位writer；各owner平行交原artifact，report owner只讀核對不代改產品。

## 4. 原 43 項完整對照

原始詳細工作內容保留於 [#3984 固定版本](https://github.com/ajoe734/drts-fleet-platform/blob/afd2d1879fbc5d1f44a6ff419ca62d198026dab6/docs/03-runbooks/project-remediation-work-items-20261215.md)。下表是索引映射，不是新看板或完成數。原 39 份之後新增 V15–V18，現為 18 語音 + 15 音訊 + 10 平台 = 43。

| 原索引 | 原工作內容（歷史標題） | 本版接續 |
| --- | --- | --- |
| V01 | 本輪已做：移除無 caller 的工具工廠、語言 heuristic 與複製資料，保留正式回歸 | [C13](#c13) |
| V02 | 正式查單支援日期、狀態、指代與穩定排序 | [C09](#c09) |
| V03 | 身份驗證方法與實際通道一致，補可用市話流程 | [C10](#c10) |
| V04 | 統一 provider 工具 schema 與正式 validator，定位無效 Geo 提案 | [C01](#c01)、[C06](#c06) |
| V05 | 把自然錄音同意接到正式開場語音輪 | [C03](#c03) |
| V06 | 把 Geo 額度、真地圖與普通計程車上車資格接進正式工具 | [C01](#c01)、[C02](#c02) |
| V07 | 完成正式 native provider 斷線與 pending 命令恢復 | [C02](#c02)、[C06](#c06) |
| V08 | 取消後重訂先驗新方案，補部分成功與補償 | [C07](#c07) |
| V09 | 移除仍掛在正式啟動組合的舊語音路徑與嵌入式影子工廠 | [C13](#c13) |
| V10 | 已合併R03修復只做同版正式旅程回歸，不重複開發 | [C01](#c01)、[C02](#c02)、[C16](#c16) |
| V11 | 國台語混用與模糊上車點的能力分層驗收 | [C14](#c14) |
| V12 | LLM主動轉人工、排隊撤回、實際接手與回撥收據閉環 | [C08](#c08) |
| V13 | 凍結新整合候選、修正current指標並取得同版發布證據 | [C01](#c01)、[C16](#c16) |
| V14 | 回撥未指定時間不能投影成1970，統一dueAt與逾時語意 | [C11](#c11) |
| V15 | 產品需專人處理時，把轉人工建議交給模型 | [C12](#c12) |
| V16 | 確認後執行前，所有動作統一重驗提案內容雜湊 | [C12](#c12) |
| V17 | 補測試：訂單缺少資格或需求資料時不得改單 | [C12](#c12) |
| V18 | 確認時重驗訂單狀態：修正改單會改到已完成訂單，並補取消的測試 | [C12](#c12) |
| A01 | 對回原 15 張音訊卡、開發子卡與現行驗收規格 | [C01](#c01) |
| A02 | 完成真 Asterisk 雙向媒體診斷並固定唯一 UA driver contract | [C05](#c05) |
| A03 | 補齊一通閉環與十個 smoke 的多輪音訊分支及分層來源 | [C04](#c04)、[C14](#c14) |
| A04 | 將固定 PBX package 組成兩階段真 Asterisk hosted runtime | [C05](#c05) |
| A05 | 收斂唯一音訊注入擷取 driver 與故障量測 | [C05](#c05) |
| A06 | 建立事件驅動多輪 caller 及逐案業務成功判準 | [C04](#c04) |
| A07 | 把實際媒體與業務收據接入唯一 evidence bundle | [C04](#c04)、[C06](#c06)、[C16](#c16) |
| A08 | 以正式音訊產生的 API/PG 副作用驗證訂單與派遣 | [C04](#c04) |
| A09 | 串正式 Worker 真模型觀測、工具契約與 API 結果回送 | [C04](#c04) |
| A10 | 逐案驗證音訊、API、provider 故障與權威恢復 | [C06](#c06) |
| A11 | 補原86案各層級素材與執行證據對照 | [C14](#c14) |
| A12 | 接唯一 hosted D2 啟動契約與嚴格結果收集 | [C16](#c16) |
| A13 | 串唯一正式 D2-Audio-SIP 首通叫車閉環 | [C05](#c05) |
| A14 | 同版執行首通、十smoke及原分層86案矩陣 | [C14](#c14) |
| A15 | 持續獨立覆核每個里程碑並接回原總驗收 | [C16](#c16) |
| P01 | 把已合併的企業與 Partner 修復納入同版真實流程驗收 | [C15](#c15) |
| P02 | 司機偏好實際參與派單與 auto-accept | [C15](#c15) |
| P03 | Fleet 舊訓練空殼已移除；後續收斂訓練指標讀模 | [C13](#c13) |
| P04 | 完整退役 passenger-web / concierge / tenant-portal executable shells | [C13](#c13) |
| P05 | Native/Driver 裝置驗收，不重建 web/native 業務 engine | [C15](#c15) |
| P06 | PSP 回執與 retry_capture 的真實 provider 閉環 | [C15](#c15) |
| P07 | Forwarder 真平台 adapter 與權威回執 | [C15](#c15) |
| P08 | Agency 真資料來源與部署後讀取驗收 | [C15](#c15) |
| P09 | 文件/PDF/通知的可取回輸出，與程式修復分開結案 | [C15](#c15) |
| P10 | AV/ROC/Recorder 保留介面，先讓模擬與實車能力有清楚界線 | [C15](#c15) |

P10 的舊規格未列 canonical task ID。本版不猜測 owner 或建立重複卡；由 C01/C15 核現場原任務再讀回。其他項已有原 task 引用，但同樣不假定其即時 owner/status。

## 5. 回覆、驗收與結案

開發團隊以[同一書面回饋文件](../04-uat/project-progress-feedback-20261220.md)或原任務驗收 artifact 回鏈本版。每個finding填：接受/附證據不同意/已修待重驗、正式caller與完整SHA、舊失敗→修正版、實際命令及退出碼、run/job/artifact、剩餘範圍。沒有回覆時保留空白模板，不冒充團隊同意。

總報表沿用 `tests/unit/voice-audio-report/reconcile.mjs` 的正式入口。原 full_acceptance_owner 與產品/工具/語料/環境修復責任分開；#4163 的候選實作接回該入口。不能新增另一份案例 ledger，不能以分類器替代 LLM 在持續對話中選工具。

本次交付是經來源核對的文件候選；實際產品修正、真通話、真席位、真人與部署驗收由原卡接續。完成判斷以同候選正式證據及原review流程為準。
