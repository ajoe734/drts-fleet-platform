# DRTS 全專案進度複核與修正建議 — 2026-12-13

**審查者：ChatGPT。** 主審與平台、語音、交付三路獨立複核共同完成；本文件是程式／證據審查，不是開發團隊的驗收簽署。日期採 Asia/Taipei。

- 固定程式基線：[`a9fe501a14bc84e17fd06f0c7728892095e9c16d`](https://github.com/ajoe734/drts-fleet-platform/commit/a9fe501a14bc84e17fd06f0c7728892095e9c16d)（`dev`）。2026-12-13 18:42 台北時間再次讀回仍為此 SHA。
- [後續執行與平行分工計畫](../03-runbooks/project-convergence-plan-20261213.md)、[可機讀證據快照](evidence/project-progress-review-20261213.json)。快照保留讀取時間，不能當作即時任務看板。
- 本次更新一併校正原 [#3847](https://github.com/ajoe734/drts-fleet-platform/pull/3847) 的三份音訊模擬文件，沿用同一路徑與 15 個原任務 ID；不建立第二套驗收標準。

## 1. 結論與決策

**方向大致正確，核心實作已有相當進展；目前還不能判定「全專案都開發完成」。下一階段應以正式流程修正、同版整合、完整業務驗證為主，保留已工作的底座。**

這不是只有頁面的專案。自營訂單、預約、派單、司機履約、取消、案件、租戶收據、銀行對帳以及語音的 PostgreSQL 交易都有正式模組；也已有 hosted UI＋API＋PostgreSQL 的同訂單跨角色測試。另一方面，企業 S2／合作方案部分入口在基線仍是樣板成功流程；語音正式流程還有歷史單授權、回撥聯絡人及確認／資格問題；最新程式、正式驗收候選與部署版本尚未一致。證據見第 3–6 節。

應立即採取四個決策：

1. **保留 native LLM 持續對話、選擇工具的設計。** 不回到數字選單或傳統意圖分類器。一般預約、改單、取消、查詢、案件、退款、回撥由相同工具系統處理；`request_handoff` 可由客戶要求或 LLM 判斷選用。
2. **優先修正式 caller，再擴測試數。** 已經有綠燈測試的 helper，未必就是 controller 真正使用的實作。新來電查歷史單與回撥 B 聯絡人是本輪找到的具體例子。
3. **先產出一條真實 SIP/WAV 完整叫車證據。** 既有 Asterisk 套件、API/DB、case-map、corpus、evidence 元件應接起來。無需等待 PSTN；合成媒體診斷、真人語言品質、電信商專屬測試各保留其證據層級。
4. **只選一個正式整合候選。** 每個能力分別記錄已實作、已合併、CI 已驗、已部署、指定業務情境已驗。不要用 PR 數、單元測試數或過期初始表推算專案完成百分比。

## 2. 本次怎麼查，哪些邊界沒有越過

重新盤點 19 個 workspace app，讀取 Phase 1 PRD／SA／service contracts／migration、API 模組組裝、各主要角色入口與近期修正，追蹤原生語音從 `server.main()`、provider、tool gateway 到 domain services 的實際呼叫。對關鍵 PR 查 metadata、改檔及候選差異；對 CI 查原始 job log 與實際 checkout，沒有只依 PR 描述推論完成。[S01], [S02], [S03]

同時核對專案提供的四份租戶、平台管理、Driver／安全員、Host／OpCo／ROC 角色設計，作為需求脈絡；具體完成與階段界線以已版控的藍圖、接受決策及程式為準。這是全平台架構／主路徑盤點，**不是逐頁、逐欄位、逐行程式全部驗收**。

本輪實跑 178 項有時限的離線元件檢查；另讀回已存在的 hosted PostgreSQL／UI／部署證據。遵守 repo `AGENTS.md`，沒有在這個 VM 啟動產品、資料庫、Asterisk、Docker、browser/E2E server，也沒有執行真 provider 通話。完整 SIP 音訊測試應在既有允許的 hosted／隔離測試環境執行；此限制不構成等待 PSTN 的理由。[S04]

本 checkout 沒有 runtime `ai-status.json`／`current-work.md` 的有效快照，因此不聲稱知道當下正式任務板的總數、owner 占用或派工結果。下列建議交由原 Supervisor 對回既有 task，不另造看板。[S05]

## 3. 全平台目前到哪裡

| 領域 | 已有且應重用的能力 | 目前仍要完成／核對的項目 | 本輪判斷 |
| --- | --- | --- | --- |
| 自營訂單／預約／派單底座 | create、cancel、reassign、queue、reservation、accept、arrived、start、complete，durable repository、交易／outbox | 各入口共用相同資格、命令與回執；司機偏好修正候選待合併 | 有正式底座與 hosted 同單證據，不需重建 [S06], [E04] |
| 乘客 Web／原生 App | session、booking、payment、ride stream、receipt、push 的 runtime 組裝 | 同一 APK／IPA 與 API 候選的真機登入、通知、前後景、預約與收據驗收 | 原生程式存在；建置成功不能替代裝置驗收 [S07] |
| Driver App | 登入、GPS 打卡、心跳、地圖／導航、接單履約；#3825 GPS 已合併 | #3875 平台綁定／解綁狀態；#3882 半徑與逐平台自動接單尚為候選 | 沿原 PR 收斂，不另做第二個 Driver 流程 [P3875], [P3882] |
| Ops Console | 派單、重派、拒接處理、取消、例外與案件 | 在新整合版本重跑同一訂單跨角色驗證 | 已有 5 個主旅程＋1 個分支 suite 通過 [E04] |
| 企業 S1／租戶預約 | tenant booking、政策／額度預覽、正式 receipt PDF 與歷程；#3865 已合併 | 對新候選核對政策、派單與財務結果一致 | 已有功能與 CI credit [P3865] |
| 企業 S2 embed | 頁面與入口已存在 | 基線直接 `handoff-ok`、fixture、導頁式送出、固定單號；#3881 為正式 API 修正候選 | **尚不能將基線入口算作正式預約完成** [S08], [P3881] |
| Partner／方案官網 | authenticated booking／receipt／取消，#3784 已合併 | program/site 仍有按路由即顯示成功；#3873 正式建單／issuer／資格候選待完成 | 不同入口成熟度不同，不能一概報完成或全未做 [S09], [P3873], [P3784] |
| Fleet／Host Portal | scoped drivers、vehicles、trips、quality、statements、cases、documents；#3747 已移除失敗時 fixture fallback | 培訓與部分欄位仍需整合；空資料／錯誤應維持誠實狀態 | 主讀取路徑改善，剩餘欄位逐項驗收 [S10], [P3747] |
| Bank／Billing／支付 | scoped dispute API、PDF／digest 驗證、ECPay adapter、durable charge／refund；#3874 已合併 | 真 PSP sandbox 回執與帳務對照；backoffice `retry_capture` recovery port 仍 unavailable | 財務不是全 stub；外部支付結果另行取證 [S11], [S12], [P3874] |
| Tenant／Channel／Platform Admin | tenant/partner 規則、quota、approval、audit、財務及供給治理 | 各角色能力要連到同版入口／API／證據；本輪未逐頁驗完 | 有廣泛模組，不能從模組數推算驗收率 [S02] |
| Agency／監理 | realm/scope、trip records、export jobs、audit | 對實際部署候選驗角色及匯出；#3487 診斷／規劃文件不等於 operator acceptance | 有實作，交付證據要分辨文件與執行 [S13] |
| 外部 Forwarder | owned／forwarded 分域、Sandbox 與 GrabTaiwan adapter | Grab 仍 `configuration_required`／`MISSING_PROVIDER_CONTRACT` | 外部供應商線未閉合，不阻擋自營閉環 [S14] |
| AV／Tesla／ROC 車端 | Phase 2 sandbox 與 ports | Tesla command 回 mock providerRef；vehicle evidence 為 Map／mock，實車 adapter 與運行證據未成立 | **不能稱已完成自駕道路營運**，維持獨立 Phase 2 里程碑 [S15], [S16] |
| AI 語音客服 | native LLM、19 tools、確認、地點澄清、handoff、交易／回執 | 第 5 節的正式 caller 缺口與完整 SIP 音訊驗證 | 設計方向正確，工程仍需收斂 [S03], [S17], [S18] |

## 4. 已經有的驗證，不能抹掉，也不能放大

| 證據 | 實際測試版本／結果 | 能支持什麼；不能支持什麼 |
| --- | --- | --- |
| 基線 R03 真 PostgreSQL 回歸 | `a9fe501a…`；[job 151025749956][E01]：6 files、**65 passed、0 skipped** | 支持確認交易、回執、SMS、pending handoff、handoff recovery、journey/geo 的指定 DB 斷言；不是 65 個完整語音情境 |
| #3804 資格修正候選回歸 | PR head `4465d49a…`；實際 checkout **`2d18911756def783aad91c8c1f84f6acacc82576`**；[job 151022429180][E02]：7 files、**81 passed、0 skipped** | 新增資格 16 項已在該 PR merge tree 實跑；不能寫成 dev 已有 81 項，也不能替尚未加入的 #3818 組合背書 |
| Audio API／DB fixture | checkout `8013d7ae1cbaeb4d9a7ce03e758b56d6305fcdb7`；[job 150908674689][E03]：**1 個 composite test passed，receipt verified**；artifact `16653333721` | 正式 migrations、isolated PG/PostGIS、order／dispatch／driver task／handoff／ACK／close／replay 證據；沒有 SIP 或真人聲音 credit |
| Hosted 同單跨角色 | checkout **`1bd112676303365476aa05c887e4e7f1801a0fd4`**；[job 151008654616][E04]：**5 主旅程＋1 額外分支 suite** | 一般／輪椅／旅遊／保險／旅行團，Passenger／Ops／Driver 同單，取消、重派、低評建案；供給、地圖等為受控 synthetic fixture，並非道路／真付款驗證 |
| 本次離線檢查 | 固定基線；`node --test` case-map、evidence、corpus；**178 passed、0 failed、0 skipped** | 元件規則與負向檢查；測試名稱有 live booking 也不等於真 live call |
| Corpus validator | **3 個有效 assets：2 段合成國語＋1 段 noise；真人 holdout 0/130** | `--require-human-holdout` 正確拒絕，`human_holdout_minima_unmet`；目前素材不能覆蓋完整十項 smoke，更不能證明國台語品質 |
| Orchestrator 回歸 | [job 151025750000][E05]：**1,616 tests，job success** | 工具程式回歸；不能推定 active tooling release、heartbeat 或實際派工吞吐已更新 |

65 的組成是 TX 6、reland 2、SMS 3、pending handoff 16、handoff recovery 13、journey/geo 25。最後一組 25 probes 對應 37 個 VA 案的部分義務；不是 37 個完整 VA 案通過。上述分母不同、也可能重疊，不相加成全案完成率。[E01], [S19]

截至 18:42 的 workflow metadata，基線整個 integration workflow 尚未結束（回傳 `queued`），#3804 workflow 為 `in_progress`；已成功的 integration **job** 與仍未完成的整個 **workflow** 分開記錄。後續狀態以新的明確時間戳更新，不覆寫本次觀察。

另外，#3873／#3882 的 integration failure 是 R03 65 個 assertions 通過後仍有未處理的 PostgreSQL `57P01` teardown 錯誤，後續一般 integration 被跳過。這是需修復的測試生命週期問題；不能說 65 個業務 assertions 全失敗，也不能忽略錯誤宣告整套綠燈。[E06], [E07]

## 5. 本輪要開發團隊處理的具體發現

嚴重度是本輪建議優先序。`source-confirmed` 表示正式程式路徑足以確認該條件下的缺口；不冒稱本輪已動態重現。修復完成須提供正、負向正式組裝測試。歷史 F04／F08 的修復 credit 保留；下面是重新沿現行 caller 查到的剩餘缺口。

### PRG-01｜P0：確認來源與當次 readback 的關聯尚待候選合併

基線 native route 保留最近 8 個 utterance refs，readback 分支沒有完整刷新／綁定當次確認需要的新 caller evidence。#3818 正在補 call、confirmation、playback sequence、generation、provider decision 的關聯；目前仍 open。**已接上的 confirmation player 不再列為缺陷。**[S17], [P3818]

完成條件：在 #3818 與資格修正同一整合 SHA，拒絕先前回覆、錯 call／generation、過期 proposal 的確認；允許當次 readback 完成後真正的新回覆。最後以錄下的輸入／輸出音訊與 receipt 核對，不能只靠模型自行宣稱「客戶說了好」。

### PRG-02｜P0：建單／改單資格應使用正式規則，不能寫死成功參數

基線 `handlePrepareBooking` 對 locations 的檢查不足以保證已澄清、可服務且有已確認 pickup；confirmed effect 仍見固定 `scopeVersion: 1`、`runtimeProfileCode: "ordinary_taxi"` 等組裝。#3804 候選改由 `VoiceBookingDraftService.qualifyResolved` 重用正式資格，並在寫入前拒絕 stale scope、未確認上車點與缺失 dispatch commands。候選已有 16 項額外 PG 證據，但尚未合併。[S18], [P3804], [E02]

完成條件：預約、即時單及改單使用同一 qualification；服務區、車型／無障礙、時間、scope 與地點 revision 都以正式決策為準；不合格時不得留半張訂單或「成功但未派單」回執。

### PRG-03｜P0：新來電驗證成功，仍無法自然取得自己的歷史訂單

**`source-confirmed`；成立條件是新 session 原本沒有 authorized order refs／receipts／links。**

`handleBeginIdentityVerification` 把當前 `authorizedOrderIds` 放入 challenge；complete 呼叫 `PassengerOtpService.verify` 後沒有承接驗證所對應的正式帳戶身分／已認證 session 結果，而是由電話 hash 組 `subjectRef`，再把 challenge 原有的 refs 回填 grant。`listAuthorizedOrderIds` 只從本 session receipts／links 與既有 grant refs 取單，沒有「已驗證帳戶 → 可存取歷史訂單」解析。因此上述初始空集合驗證後仍是空集合。已預先取得權限的 session 不在這個失敗條件內。[S18], [S20]

另外，`args.method` 雖可記錄多種方法，正式 begin/complete 實際均走 phone/login OTP，底層為 SMS；不能把 `voice_otp`／`callback_otp`／`agent_assisted` 的 schema 值當作那些驗證通道已完成。[S18], [S21]

修復：重用 OTP/account 與 grant repository，用成功驗證的權威 principal 解析當前 scope 下可讀／可變更的歷史資源，再產生 purpose-limited grant。callback-only contact grant 不得因此獲得訂單存取權；不以 ANI 自動推定所有權。

驗收：在另一個 call 以外先建立歷史單，新 session 起始無 links，經正式 gateway＋real PG 驗證後能查、改、取消自己的單；另一帳戶／scope 拒絕。各驗證方法必須是真實能力或明確 unavailable。現有 F04 測試的 challenge 加密、持久化、消耗／重播拒絕仍有價值，但它驗的是 stub OTP 與 callback_contact，沒有覆蓋上述歷史單解析。

### PRG-04｜P0：回撥 proposal 選 B，durable task 仍可能綁既有 A

**`source-confirmed`；不是舊版「ANI 優先於 B」的問題，該優先順序已修好。**

正式 `prepare_callback` 能凍結所選 B contact 與 masked destination，但沒有建立 callback recipient role／consent revision。confirmed effect 雖先解析 B，之後卻取現有 effective contacts 的 revision／consent；`VoiceCallbackService.persistCallback` 驗證該組資料後，加密的是 `effective.callbackRecipient.phone`。若目前 effective recipient 為 A，就可能讀回 B、封存 A；若沒有 effective consent，第一次 callback 會以 `CALLBACK_CONTACT_CONSENT_REQUIRED` 拒絕。[S18], [S22], [S23]

現有 VA-H10 PG 測試在呼叫 `prepare_callback` **之前**直接 `h.contactService.updateContactRole({ role: "callbackRecipient", phone: alternatePhone, consentRef: ... })`；原 ANI 子案和 H11 也預置 consent。測試證明預先綁好後的交易／隔離／競態，但 fixture 恰好補掉正式對話工具缺少的動作。部分 F08 單元測試則省略 contactService 或 mock callback service，無法反駁此缺口。[S24], [S31]

修復與驗收：確認後，在同一交易綁定所選 verified contact、用途與對應 consent revision，再建立 callback／替換 handoff；snapshot 漂移要拒絕，不默默改用另一人。測試首次回撥、A 改 B、過期／拒絕確認、並行 contact 修改、真人 takeover。測試不能在中途由 fixture 預先替產品建立那個 binding。#3804／#3818 都沒有涵蓋此修復。

### PRG-05｜P0：企業／合作方案正式入口仍有樣板成功

企業 `/embed` 基線直接回 `handoff-ok`，`EmbedReview` 用連結前往 submitted，結果含固定 `EB-7K2E1D`；Partner program/site 依 screen 選頁，確認連到 success route 後聲稱成立／派車。#3881／#3873 已有沿原產品面接正式 API 的候選，應修 review、整合並合併，不另開 v2 入口。[S08], [S09], [P3881], [P3873]

完成條件：沒有正式 API receipt 不得顯示已成立；品牌、issuer／企業交接、資格、過期與重播拒絕均走正式服務。真 App handoff 尚無證據的環境應誠實關閉該能力。#3784 已合併的 authenticated cancellation 仍算已交付，不因這個入口缺口被抹掉。

### PRG-06｜P1：provider reconnect 只存在 adapter／評比 caller，正式路徑未接

native route 的 `case "ended"` 清除 output／pending input，程式明示不 reconnect；搜尋正式 worker 的 `.reconnect(` 呼叫只在 comparison collector。adapter 有方法不代表正式 call 能恢復。VA-R06 需要產品補完整 session snapshot、task/action／generation 恢復與既有 receipt 保護；恢復不成才進同一正式 handoff 流程，不能讓測試 harness 替產品重建狀態。[S17]

### PRG-07｜P1：有 Asterisk 套件和元件，但缺可核對的完整音訊叫車鏈

已看到 #3851 case-map、#3853 API/DB、#3854 evidence、#3855 corpus 合併；#3863 補離線／PG CI，#3866 補 timing module 的可重現 PBX 套件。#3850 SIP-UA spike 仍 draft；其 tone peer 用於媒體診斷，不是正式 worker＋LLM＋業務驗證。[P3850], [P3851], [P3853], [P3854], [P3855], [P3863], [P3866]

本輪查到的 repo、PR、Actions 證據中，**尚未取得同一通 call 的 WAV→SIP/RTP→Asterisk→正式 worker→真 provider→API/PG／dispatch→返回 RTP/WAV 完整證據**。這不宣稱所有外部環境從未測過；若團隊已跑，請提供 exact-SHA run、call ID、音訊與 receipt artifact 補證。

下一步不是再增加一套 validator：先完成實際雙向媒體，以及停用返回音訊時必須失敗的負向對照（no-return control），再完成一個真正叫車對話，接著十項 smoke 與完整案例矩陣。caller 必須依實際 LLM 問句／readback／狀態選擇對應 WAV、有限等待與分支；不能用固定 sleep 或注入預期 tool call 取代 LLM 決策。PSTN 只對電信商特有義務獨立驗證。[音訊架構](../02-architecture/voice-e2e-audio-simulation-harness-20261212.md)

### PRG-08｜P1：國台語與模糊地址是資料／對話品質驗證，不是加分類器

`voice-agent-tools` 的 system instructions 與 native speech session 已承接混合語言；正式 native 流程以自然對話處理語言與工具選擇，不要求數字選單。`VoiceLocationService` 已有路口、地標、相對位置、入口、候選、澄清與 revision 的結構，應重用。尚未取得真人 holdout 或現場上車點品質通過的證據。[S03], [S25]

對「XX 與 YY 路口的便當店旁邊」，驗收應觀察：是否先確定城市／行政區、路口與店名／方位；可否跨輪修正；是否詢問道路哪一側／哪個出口；是否把候選地點與可停靠 pickup 分開；讀回與確認後的 location revision 是否就是最後建單使用的版本。禁止以單一 POI 座標直接代表已核實可上車位置。

真人資料應含國語、台語、句內／跨句混用、口音、背景噪音、老年語速與中途修正，獨立於開發素材。記錄理解／工具／地點三層錯誤與任務成功率，不只看逐字稿；分 provider／模型／版本報結果。130 是既定 holdout 規格分母，0/130 是本次 repo corpus 現況，不是聲稱團隊外部完全沒有錄音。

### PRG-09｜P1：司機偏好、綁定與各入口的履約一致性仍待收斂

#3875／#3882 仍 open。基線 driver settings 雖儲存 `maxAcceptRadius`／`autoAcceptEnabled`，owned dispatch 尚未消費這些偏好；候選才接入。驗收需涵蓋平台綁定狀態、逐平台 auto-accept、距離邊界、無供給與重派；人工／預約指派不應誤套自動媒合半徑規則。最後以同一訂單串到乘客通知、Driver 任務、Ops 與費用結果。[P3875], [P3882], [S06]

### PRG-10｜P1：部署、候選與可執行工作流落後最新碼

語音 release manifest 仍宣告 F3 `0fe49a47744d726aae819ca0aeff1a2d9c17ef8d`。最近查得成功 shared-dev 部署為 `publish/v2026.12.10.0`、SHA `2e8270f6c3fa172da437af0827acb09e0dfa05d9`；當次 API revision `drts-dev-api-00363-qbb`、voice `drts-dev-voice-media-worker-00011-crx`，log 記 100% traffic。這是當次部署輸出，**不是本輪直接讀 Cloud Run 現時狀態**。[S26], [E08]

後續 `publish/v2026.12.11.0`／`.1` 的 admin image 因 `ui-module-loader` TS2307 失敗，migration／deploy skipped。#3801／#3864 已修 source，仍要用新候選真正 build／publish／deploy／讀回，才能證明環境更新。nightly／hourly 的 workflow success 曾只表示正確跳過發布，不表示有新版本上線。[E09], [E10], [E11], [E12]

`voice-d2-live-provider-probe.yml` 存在 dev，但本輪查 default main 沒有該檔、workflow endpoint 404、註冊清單沒有它。因此還不能宣稱可立即手動 dispatch；由原 release owner 透過正常 publish/promote 或受審工作流接線，使既有入口登錄，再取 workflow ID 與第一筆預檢／實跑回執。無需新造第二套 runner。[S27]

### PRG-11｜P2：單一 HTTP 入口已達成，內部重複實作與測試目標仍需整理

正式 controller 組裝 `VoiceDomainToolPorts`。下列六個 factories 在 apps／packages／tests 搜尋只找到定義與各自單元測試 caller，沒有正式 consumer：create、change、query、refund、callback、identity 的獨立 tool ports。這是 **內部競爭實作尚未收斂**，不是兩個 production HTTP 入口。`VoiceHandoffToolPorts` 有真實 caller，不在刪除清單。[S18], [S28]

具體盤點如下；檔案均位於 `apps/api/src/modules/voice-booking/`，移除前先決定哪些行為值得移植進正式 composition：

| 檔案 | factory | 本次找到的 caller |
| --- | --- | --- |
| `voice-booking-create-tools.ts` | `createVoiceBookingCreateToolPort` | `tests/unit/voice-customer-service/book.test.ts` |
| `voice-booking-change-tools.ts` | `createVoiceBookingChangeToolPort` | `tests/unit/voice-customer-service/change.test.ts` |
| `voice-booking-query-tools.ts` | `createVoiceBookingQueryToolPort` | `tests/unit/voice-customer-service/query.test.ts` |
| `voice-refund-tools.ts` | `createVoiceRefundToolPort` | `tests/unit/voice-customer-service/refund.test.ts` |
| `voice-callback-tools.ts` | `createVoiceCallbackToolPort` | `tests/unit/voice-customer-service/callback.test.ts` |
| `voice-identity-tool-ports.ts` | `createVoiceIdentityToolPort` | `tests/unit/voice-customer-service/auth.test.ts` |

| 應保留／重用 | 應整理／移除 |
| --- | --- |
| native provider adapters、single tool gateway、canonical registry、PBX/media；booking／OTP／contact／confirmation／receipt／transaction／dispatch services | 六組重複 factories 中被正式 composition 取代的部分；先移植有價值邏輯與正負測試，再刪除孤立版本 |
| 已成功的 PG fixture、case-map、evidence、corpus validator、hosted UI／provider runners | 樣板成功的正式產品 caller、誤導性舊註解、與現況矛盾的當前狀態描述；歷史驗證記錄保留 |

優先在既有 service 內抽離 qualification、command transaction、read-model、provider 邊界。`owned-mobility.service.ts` 約 20,902 行、`tenant-partner.service.ts` 18,150 行、`billing-settlement.service.ts` 6,796 行，增加共享檔多人衝突風險，但不是要求改成新微服務或 v2 API。[S06], [S11]

### PRG-12｜P1/P2：原生裝置、財務、外部介接與 Phase 2 分別驗收

Web hosted evidence 不替 APK／IPA 的權限、背景 GPS／push、網路切換與回前景背書；PSP adapter 不替第三方付款／退款回執背書。安排獨立測試線，用相同產品候選及同一業務 ID 串證。外部 Forwarder 的 provider contract、AV 實車／ROC／evidence 仍依各自範圍管理；不要拿外部等待阻擋已可做的自營語音／Web 閉環。[S07], [S12], [S14], [S15], [S16]

### PRG-13｜P2：當前文件與實際進度不一致

README 仍有 Passenger App/Web/Concierge deferred；service contracts 仍寫 Phase 1 沒有 outbox，程式卻已持久化 consumer notification／driver completion outbox。handoff README 仍寫 13 案 pending，但本次基線 log 已 13/13。舊 readiness、F3、初始 86 案 not_run 都不能當即時狀態。[S01], [S06], [S26], [S30], [E01]

保留歷史日期與失敗，補上新的 current pointer、固定候選與每案證據。初始表不是結果表，artifact validator 的通過也不是完整產品驗收。

## 6. 下一階段完成定義

完整分工見[執行計畫](../03-runbooks/project-convergence-plan-20261213.md)。以下沿用同一組 M0–M5 里程碑；編號不是所有工作必須串行的順序，不先承諾缺少團隊 capacity 基準的日期：

1. **M0：版本、介面與既有任務對齊。** 固定產品／工具／資料版本，原 owner、共用檔及資源責任明確。
2. **M1：關鍵工具正式流程正確。** 同 SHA 的 PG、確認、資格、歷史單與 callback 正反向回歸通過；#3881／#3873 等候選的整合另同步追蹤。
3. **M2：第一通完整 SIP 音訊叫車。** 同一 call 的輸入 WAV、返回 WAV、模型／工具事件、唯一訂單／dispatch／driver task、語音通知可以互相對上；失敗要指出第一個斷點。
4. **M3：十項 smoke 可重跑。** booking／修改／取消／澄清／handoff／故障等沿既有 case-map；涉及尚未修妥能力保留實際失敗，不以 bypass 換通過。
5. **M4：逐義務完成原 86 案矩陣。** 77 案具有 D2 義務；其餘 6 D1-only、M05 的 D3、A07/A08 的 D4 保留原層級。130 人聲與真人席位補足相應 D3；真 Geo 依各案 D2／D3 要求驗證，例如 G08 的真 Geo provider 是 D2 義務，不能一概延後到 D3。載具／電信商特定義務獨立；有限案例不代表所有可能情況。[S29]
6. **M5：同版部署與跨角色交付。** 正常 release、服務 SHA 讀回、企業／Partner／Driver 與同單履約證據。M0 後即可準備，必要修復整合後與 M2–M4 並行；不等 77 案全跑完才部署或登錄 D2 workflow。原生裝置、PSP 與人聲準備亦獨立進行。

驗收至少記錄錯誤變更、重複訂單／dispatch、錯回撥收件人、未確認上車點、假稱人工已接通等事件；指定樣本中這些關鍵錯誤須為零，並列實際樣本分母。延遲報 p50/p95/p99、首音訊、打斷停止、工具完成與端到端時間；SLA 由實測與業務目標確認，不在未測時填好看的數字。

## 7. 開發團隊書面回覆格式

請在本文件同目錄新增 `project-progress-feedback-20261213.md`，每個 PRG 項目一節；或在原驗證回覆文件新增明確交叉連結。**不同意可以直接寫，附可重查證據。** 本輪沒有代替原 Supervisor 派工，也沒有替團隊結案。

| 欄位 | 必填內容 |
| --- | --- |
| Finding | PRG-01…PRG-13；接受／部分接受／不同意 |
| 原任務與 owner | 使用現有 task ID／PR；新缺口需要新任務時由原 Supervisor 登錄 |
| 技術回覆 | 哪個成立條件不成立、哪個正式 caller 已處理；完整 immutable SHA、path、symbol |
| 修復／反證 | 正式 composition 的正向、負向、競態案例；不能只提供另一個未被使用的 helper 測試 |
| 機器證據 | 實際 checkout SHA、run/job/artifact、測試數與 skipped、DB／API receipt；音訊案另附同 call 音訊及 trace |
| 交付狀態 | implemented／merged／CI／deployed／D1／D2／D3 分列，不以 done 一詞代替 |
| 殘餘限制 | 未驗邊界、外部相依、下一個 exit criterion；原 reviewer 決議 |

ChatGPT 後續複核將以新候選與證據修正結論；不把本文件當成永久正確或已通過的營運證明。

## 8. 主要來源

以下程式連結固定在本次基線；PR 與 Actions 是帶時間的交付觀察。完整 SHA 與狀態另存[快照](evidence/project-progress-review-20261213.json)。

[S01]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/phase1_service_contracts_v1.md
[S02]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/app.module.ts
[S03]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/packages/contracts/src/voice-agent-tools.ts
[S04]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/AGENTS.md
[S05]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/AI_COLLABORATION_GUIDE.md
[S06]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/owned-mobility/owned-mobility.service.ts
[S07]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/passenger-app/lib/native-passenger-runtime.ts
[S08]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/enterprise-dispatch-web/components/ent-embed-screens.tsx
[S09]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/partner-booking-web/lib/program-screens.tsx
[S10]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/fleet-partner-portal-web/lib/fleet-portal-data.server.ts
[S11]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/billing-settlement/billing-settlement.service.ts
[S12]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/passenger-app/payment/ecpay-payment-provider.ts
[S13]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/agency-access/agency-portal.controller.ts
[S14]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/forwarder/grab-taiwan.adapter.ts
[S15]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/tesla-integration/tesla-integration.service.ts
[S16]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/vehicle-evidence/vehicle-evidence.service.ts
[S17]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/voice-media-worker/src/server/native-voice-route.ts
[S18]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts
[S19]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/integration/voice-customer-service/w7-journey-geo/README.md
[S20]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-booking-authorization.service.ts
[S21]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts
[S22]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-callback.service.ts
[S23]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-contact.service.ts
[S24]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts
[S25]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/geo/voice-location.service.ts
[S26]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/docs/04-uat/voice-customer-service-release-candidate.md
[S27]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/.github/workflows/voice-d2-live-provider-probe.yml
[S28]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-booking.controller.ts
[S29]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/e2e/voice-audio/case-map/README.md
[S30]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/integration/voice-customer-service/w7-handoff-recovery/README.md
[S31]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/unit/voice-llm-redesign-20261207/r02-domain-ports-fixes.test.ts
[E01]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49095540973/job/151025749956
[E02]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49095140701/job/151022429180
[E03]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49057382836/job/150908674689
[E04]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49090498795/job/151008654616
[E05]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49095540973/job/151025750000
[E06]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49086195953/job/150997280190
[E07]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49093461882/job/151018125940
[E08]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48611000413/job/149870070371
[E09]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48758386248
[E10]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48855357451/job/150231607197
[E11]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49006406566/job/150734923148
[E12]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49043195094/job/150854263723
[P3747]: https://github.com/ajoe734/drts-fleet-platform/pull/3747
[P3784]: https://github.com/ajoe734/drts-fleet-platform/pull/3784
[P3804]: https://github.com/ajoe734/drts-fleet-platform/pull/3804
[P3818]: https://github.com/ajoe734/drts-fleet-platform/pull/3818
[P3850]: https://github.com/ajoe734/drts-fleet-platform/pull/3850
[P3851]: https://github.com/ajoe734/drts-fleet-platform/pull/3851
[P3853]: https://github.com/ajoe734/drts-fleet-platform/pull/3853
[P3854]: https://github.com/ajoe734/drts-fleet-platform/pull/3854
[P3855]: https://github.com/ajoe734/drts-fleet-platform/pull/3855
[P3863]: https://github.com/ajoe734/drts-fleet-platform/pull/3863
[P3865]: https://github.com/ajoe734/drts-fleet-platform/pull/3865
[P3866]: https://github.com/ajoe734/drts-fleet-platform/pull/3866
[P3873]: https://github.com/ajoe734/drts-fleet-platform/pull/3873
[P3874]: https://github.com/ajoe734/drts-fleet-platform/pull/3874
[P3875]: https://github.com/ajoe734/drts-fleet-platform/pull/3875
[P3881]: https://github.com/ajoe734/drts-fleet-platform/pull/3881
[P3882]: https://github.com/ajoe734/drts-fleet-platform/pull/3882
