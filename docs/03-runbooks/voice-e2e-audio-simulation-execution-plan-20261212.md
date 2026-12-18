# Voice E2E Audio Simulation：實作任務拆解與平行執行計畫

> **2026-12-16 接續更新：** 本文件保留原基線與歷史證據；目前進度及已合併替代關係以[最新複核](../04-uat/project-progress-verification-20261216.md)為準。Supervisor沿原任務採納[接續指令與讀回要求](project-supervisor-continuation-20261216.md)，不要將以下歷史open/缺件重報為現況，也不要重建原任務。

- 初稿：2026-12-12；**2026-12-13（Asia/Taipei）校正**，保留原 15 個任務 ID。
- 校正者：ChatGPT；以 dev **`a9fe501a14bc84e17fd06f0c7728892095e9c16d`**、canonical manifest、程式與 PR 讀回，區分「已見交付」與「剩餘驗收」。本次沒有執行 runtime。
- 狀態：**部分 leaf 已合併，SIP spike 尚 open，CI 部分交付；下一個里程碑是一條正式語音叫車閉環**。
- 架構：[D2-Audio-SIP harness](../02-architecture/voice-e2e-audio-simulation-harness-20261212.md)；驗收：[本 profile 矩陣](../04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)、[canonical D0–D4／86 案](../04-uat/target-voice-customer-service-acceptance.md)。
- 原規劃 PR：[#3847](https://github.com/ajoe734/drts-fleet-platform/pull/3847)。本校正沿用已有工作及歷史，不將已合併模組退回「尚待開發」。

## 1. 目標與執行順序

先完成 **1 條實際叫車閉環 → 10 個 smoke → 77 個具 D2 義務的案例及完整 86 案分層矩陣**。SIP basic 和 deterministic media spike 是前置診斷，第一個產品里程碑必須包含 LLM 自主工具選擇、真確認音訊、真建單收據、正式派遣讀回及回程音訊。

D0 是設計審查；D1 包含 unit/contracts 與 real DB；D2 是正式 composition 加真 provider；D2-Audio-SIP 是 D2 的具名音訊 profile；D3 包含真人語言、實際席位及適用真實線路；D4 是受限試點與切換。既有非 SIP D2 證據不重設。`media_only_deterministic` 的 D2 真 provider 通過數永遠為 0。

- 保留唯一 `cases-86.json`、原 full-acceptance owner、工具 registry、正式產品入口及業務實作；重用已合併模組。
- runner 依真回覆／事件選 caller WAV 分支；`expected_tools` 只能事後比對，不能呼叫工具或替 LLM 決定下一步。
- D2-Audio-SIP 不等 carrier PSTN。工作 VM 的 server/DB/PBX/Docker 禁令仍適用；runtime 使用授權 hosted 隔離環境。
- 不把 synthetic 音訊／模擬 agent 當真人證據，不把既有 D1 真 DB 或綠 CI 擴大解讀成完整語音通話。
- 共用入口與工作流程保持單一 writer；正式產品缺陷回到原 VCS owner 修正，不由 harness 偷補第二條產品路徑。

## 2. 原 15 個任務：已見交付與剩餘工作

下列狀態為程式／PR 快照，不冒充 live task board 狀態。本次未讀取 active board，不能據此宣稱任務未登錄、已派工或全部 done。Supervisor 先對回原 task、owner、reviewer、candidate 與 write scopes，沿用已有 ID。

| 任務 ID | 2026-12-13 已見交付 | 下一個具體交付 | 依賴與可平行界線 |
|---|---|---|---|
| `VOICE-E2E-REGISTER-001` | 已有本任務群及多個 PR；active board 狀態本次未核實 | 對回原 task/owner/reviewer、可重用模組、隔離環境、額度與寫入範圍；不重複註冊 | Bootstrap；核實既有授權，不重問已授權文件工作 |
| `VOICE-E2E-SIP-UA-SPIKE-001` | [#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850) open，PJSUA2 caller 與 synthetic ARI/media peer；離線 CI 不能代表 hosted SIP 通過 | 在最小 Asterisk runtime 做雙向 baseline／停用返回音訊的負向對照，提交 trace/WAV/hash 並凍結 UA driver contract | 先消費 ASTERISK 的最小 runtime；不等待正式 Worker/LLM 完整整合 |
| `VOICE-E2E-CORPUS-001` | [#3855](https://github.com/ajoe734/drts-fleet-platform/pull/3855) merged；schema/來源/轉碼及 3 素材，真人 0／130 | 補第一條閉環與 10 smoke 的追問／確認／更正 WAV 分支；並行採集原分層真人 holdout | 既有 `validateCorpus()`／`playbackAssets`；不重做 schema，不等 SIP 才收語料 |
| `VOICE-E2E-ASTERISK-001` | 固定 package、上游與模組證據可重用（#3813/#3821）；不能當 runtime pass | **階段一**提供最小 PJSIP/ARI runtime 給 SPIKE；**階段二**接正式 Stasis/Bridge/ExternalMedia/Worker，完成 health 與 cleanup | 階段一只依 REGISTER／package；階段二消費 SPIKE 選型，解除循環依賴 |
| `VOICE-E2E-RTP-001` | 可重用 corpus PCMU 及 spike 的媒體能力，尚無本次可核實的完整產品往返證據 | caller 注入、assistant capture、來源核對、WAV reconstruction、barge-in／loss／jitter 驅動與指標 | 依 UA driver contract／CORPUS；與 SCENARIO 並行，不新造 UA |
| `VOICE-E2E-SCENARIO-001` | CASE-MAP／CORPUS 的介面已可用 | 實際回覆驅動的多輪 WAV 分支、bounded wait、確認時序、hangup；先支援 1 條閉環 | 先對接既有 manifest；UA 介面凍結後接 RTP；不等待 86 案素材全部齊 |
| `VOICE-E2E-EVIDENCE-001` | [#3854](https://github.com/ajoe734/drts-fleet-platform/pull/3854) merged；bundle/validator/artifact verifier | 接真 RTP／provider／API／DB artifacts；統一 `media_only_deterministic` 的 schema/validator/report/tests | 可立即做介面及命名收斂；保留歷史 bundle hash，不保留新舊並行輸出 |
| `VOICE-E2E-API-DB-001` | [#3853](https://github.com/ajoe734/drts-fleet-platform/pull/3853) merged；真 DB fixture/seed/readback/dispatch/cleanup | 沿用已取得的 D1 證據，把實際音訊 run 的 receipt、scope、dispatch、掛斷資料接入 readback | 既有 `withVoiceAudioDatabase`／seed/readback；不重寫業務服務，不自行補假訂單 |
| `VOICE-E2E-LIVE-PROVIDER-001` | #3752 真 provider harness 與正式 adapter 可重用 | 將 UA/Asterisk 音訊接到正式 Worker composition；保存真 input delivery／audio／tool／usage | 消費 ASTERISK 第二階段及 RTP／SCENARIO 介面；不另造 provider adapter |
| `VOICE-E2E-FAULT-001` | 原 D1／provider／PBX fault probes 可重用；正式 route 自動 reconnect 尚有產品缺口 | 音訊插話、掛斷、RTP loss、API timeout、真 provider 斷線與恢復的逐案證據 | 和產品重連修正並行準備；VA-R06 必須等待正式產品恢復行為完成後驗證 |
| `VOICE-E2E-CASE-MAP-001` | [#3851](https://github.com/ajoe734/drts-fleet-platform/pull/3851) merged；86 案、77 D2、owner／交疊義務／smoke 映射 | 將已核實的資源、素材及 run 證據補入對照，保留原案例層級及原有非 SIP D2 | 直接重用 `loadCaseMap()`；不複製案例，不把 9 個非 D2 案硬塞 D2 |
| `VOICE-E2E-CI-001` | [#3863](https://github.com/ajoe734/drts-fleet-platform/pull/3863) merged；spike discovery 及 isolated PostGIS D1，屬部分交付 | 接入唯一 hosted D2 啟動介面、cost guard、no-skip、artifact 收集與失敗保留 | D1／offline CI 不依賴 COMPOSE 完成；最終 D2 workflow 才依其入口，不能彼此等待 |
| `VOICE-E2E-COMPOSE-001` | 已有四個合併 leaf；完整音訊整合本次未見合格 run | 凍結介面與 profile，串唯一測試入口、readiness、資源隔離、teardown；交付第一條閉環 | 先凍結介面即可並行；正式執行依必要 leaf，不以「所有 86 案都齊」作前置 |
| `VOICE-E2E-86-RUN-001` | CASE-MAP 已定義分層與 smoke；不能由映射存在推算已執行 | 同一候選先 1 條閉環、10 smoke，再對 77 D2 義務及其餘原層級逐案報告 | COMPOSE＋必要 CI＋CASE-MAP＋各案已核實資源；D3/D4 各按原 owner 排程 |
| `VOICE-E2E-REPORT-001` | evidence 結構可重用；本次未核實完整 D2-Audio-SIP 通過報告 | 每個里程碑即獨立審查：已跑／未跑／阻礙／失敗／原層級、音訊與 DB 證據、修復 owner | 不等 86 案全完成才發首報；不改被驗候選、不跨 SHA 拼接總 pass |

## 3. 平行作業與檔案所有權

### 3.1 先完成可以立即並行的缺口

1. **ASTERISK 最小 runtime 與 SPIKE**：ASTERISK 先交可用 endpoint；SPIKE 消費它產生實際雙向媒體證據。兩者不互相等待整項 done。既有 timing／CI 修正已進入基準，不能沿用舊 blocker 說仍缺件。
2. **CORPUS 與 SCENARIO**：補一條閉環的不同追問順序、地點澄清、讀回確認／拒絕及更正 WAV；同步做 branch contract。真人採集可平行，不作第一條 synthetic D2 的前置。
3. **EVIDENCE 與 API-DB**：固定 actual input delivery、audio capture、proposal、receipt、dispatch 的關聯欄位；重用既有驗證器及真 DB fixture。
4. **COMPOSE 與 CI**：先凍結唯一啟動介面、profile、result bundle 及清理契約。CI 可先驗證 discovery 和現有 D1，不等最後 runtime。
5. **原 VCS 產品 owner**：修正式 caller 的 provider reconnect／snapshot／generation；FAULT owner 同步準備真斷線及重送 probe，不能用比較測試的 reconnect 代替。

這是可平行的責任邊界，不表示本文件已建立任務、分配人員或新增 agent。

### 3.2 寫入範圍

| 責任 | 主要範圍／重用入口 | 共用變更處理 |
|---|---|---|
| SIP UA spike／RTP | `tests/e2e/voice-audio/sip-ua-spike/`；後續 RTP driver 由選型介面收斂 | 不各自引入第二套 UA／capture 程式 |
| CORPUS | `tests/fixtures/voice-audio-e2e/` | 原 owner 補素材／來源及 D1 說明，真人原檔留受控 storage |
| EVIDENCE／API-DB／CASE-MAP | 各既有 `tests/e2e/voice-audio/` 子目錄 | 原 owner 接續維護，不另造相同模組 |
| ASTERISK／SCENARIO／PROVIDER／FAULT | 原任務核實後的隔離 harness 範圍 | 新增前先查 #3752 及現有模組，能重用就不新建 |
| COMPOSE | 唯一測試啟動、profile、跨模組接線 | 共用 harness 入口單一 writer |
| CI | 現有 workflow 與 scope discovery | 由 CI owner 按 COMPOSE 介面修改；共用檔同一時間單一 writer |
| 正式產品修正 | 原 VCS owner 的正式 Worker/API/provider 產品範圍 | 獨立於 harness 工作；修正式唯一入口，不做 test-only 行為 |

Supervisor 以 active board 核對並凍結 scopes；發現重疊時先重排責任，不以 alias、兼容分支或第二入口消化衝突。

## 4. 具體里程碑與退出條件

本節 A0–A4 是音訊工作的局部步驟，不是另一套全專案 M0–M5 狀態。A0 可與全專案 M0（版本）／M1（工具修復）並行；A1 對應全專案 M2（首通閉環）；A2 對應 M3（10 smoke）；A3、A4 對應 M4（分層矩陣）的各項義務。全專案 M5 的部署與跨角色流程另由整體計畫統籌。原 15 個任務 ID 保持不變。

### A0：既有成果核實與最小媒體診斷

重用四個 merged leaf 與固定 PBX package；讀取已有 hosted D1 receipt 並核對 SHA，不要求已過的部分從零重做。先在 hosted 最小 Asterisk runtime 執行 SPIKE：真 INVITE、caller RTP、return capture、停用返回音訊的負向對照、teardown。此負向對照不是聲學 echo cancellation 測試。

SPIKE 的 synthetic peer／tone 只標 `media_only_deterministic`。它不能宣稱正式 Worker、模型理解、工具選擇或建單完成；即使離線及 integration CI 綠燈，也必須另外提供實際 hosted SIP run。

### A1：第一條實際業務閉環

SIP basic 可作短暫預檢；正式 A1 交付 **一個 VA-B01 即時叫車 run**。caller WAV 與模型實際追問形成閉環；LLM 自主使用正式 Geo／booking 工具，完成真回讀與 caller 音訊確認；真 DB 出現一張權威訂單，正式 dispatch runner 產生相符 job/task/offer，UA 收到與 receipt 一致的語音，最後清理資源。

同一 Call-ID／session 關聯 caller/assistant WAV、PBX、Worker、provider input delivery、工具、proposal、receipt、dispatch 及 bundle。任一段被 synthetic peer、直接 API 注入或預先建好的結果替代，都不能算此里程碑通過。

### A2：10 個 smoke 情境

沿用 CASE-MAP 的 10 項順序及原 ID：SIP basic、建單、沿用同張收據的派遣讀回、插話、模糊位置、合成混語技術路徑、轉接、掛斷恢復、provider/API fault、預約／改單／取消。逐項條件見[驗收矩陣 §4](../04-uat/voice-e2e-audio-simulation-acceptance-20261212.md#4-第一條閉環與-10-個-smoke)。

確認及交易結果看實際效應；不要求 LLM 逐字照稿或固定工具順序。沒有對應追問素材時記錄缺口，不能自動注入「確認」或預期工具。A2 的 VA-R06 真恢復依賴正式產品修正；不能用 fail-closed 或 simulator recovery 代替。

### A3：77 個 D2 義務與完整 86 案矩陣

77 案有 `D2_formal_composition_live_provider` 義務；其中選用 D2-Audio-SIP 的 run 按本 profile 收集完整音訊鏈，原非 SIP D2 probes 仍保留各自的有效範圍。所有案例按原 manifest 層級建立逐項結果，不能把「增加新 profile」改成全面重定義 D2。

6 案只需 D1（R02/R04/R07/R08/A03/A06）；M05 要 D3 真人分層與電話；A07/A08 要 D4 pilot/cutover。這 9 案不能為湊 86/86 音訊數字硬塞 D2。77 案中的 D1、D3 交疊義務仍須各自完成。

API timeout 的 D2 smoke 變體可參照 R04 的對帳條件，但 R04 原案保持 D1。R01 需要真 arguments delta/done 事件，不能把網路封包切割當 provider 協定事件。Geo 依原案例層級驗證，不能一律延到 D3。

### A4：D3 真人與實際席位，再到 D4 試點

並行補原 130 個分層 holdout（目前 0／130）、真國台語／混語與地址音訊、獨立母語評分、實際席位與雙向通話、適用線路及回撥。D3 不只 PSTN；synthetic 混語通過也不能代替人聲結論。D4 延用原受控 cohort、切換／回復及營運驗收。

每個里程碑提供獨立 reviewer 結論及缺口 owner；沒有證據就保留 `not_run`／`blocked`，實際不符則 `failed`。任何產品修正後固定新 candidate 並重跑受影響範圍。

## 5. 尚需收斂的程式與文件

1. **證據 profile 命名**：原 EVIDENCE／COMPOSE 任務把帶 D2 前綴的 deterministic 舊標記統一為 `media_only_deterministic`；同步改 schema、validator、report、測試及說明，移除新產出的兼容別名。歷史 bundle 不重寫，不補算 live pass。
2. **D0／D1 用語**：原 CORPUS 及相關 owner 修正仍把 unit/contracts 寫成 D0 的說明。本次文件修正不是宣稱那些程式與 README 已同步。
3. **真正的多輪排程**：把既有 manifest／素材／觀測器接成回覆驅動的 WAV 分支；不得只做 fixed sleep 加線性播放。
4. **正式 provider 恢復**：`NativeVoiceCallRoute.handleDuplexEvent()` 的 `ended` 路徑仍不發起 reconnect；原產品任務修復後才跑 VA-R06。測試不能注入恢復 snapshot 或改走 comparison collector。
5. **CI 最後一段**：#3863 是 spike discovery／真 DB gate 的部分交付。加入 hosted D2 的執行、cost guard、artifact 與獨立審查，才完成本任務群的 CI 責任。

以上都掛回原任務，不新增平行版本，不重做已合併的 CASE-MAP、EVIDENCE、API-DB、CORPUS。

## 6. 報告與交付格式

每份里程碑報告必須列出 candidate SHA、已跑 case/profile/attempt、原 required evidence levels、執行及未執行分母、失敗分類、音訊／收據／清理證據、成本、reviewer 和後續 owner。只產生 schema 正確的 JSON 不能算真執行，CI job skip 不能算通過。

沿用 canonical `not_run`、`blocked`、`failed`、`passed`、`not_applicable`。底層 bundle 的狀態轉換集中在單一報告介面，禁止另建案例 ledger。不同 SHA、provider/model、codec、資料集或配置的結果各自保留；不能拼成一個宣稱完整的總 pass。

若開發團隊對本校正有不同判斷，請在同一 GitHub 工作鏈提供固定 SHA／symbol、實際 hosted run、artifact 與原驗收條文的書面回覆，明列「接受修正／附證據反駁／仍待驗證」。PR 合併、測試數量或口頭說已做，不能替代指定 scope 的證據。
