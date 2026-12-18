# DRTS 全專案整合與驗收執行計畫

> **2026-12-16 接續更新：** 本文件保留原基線與歷史證據；目前進度及已合併替代關係以[最新複核](../04-uat/project-progress-verification-20261216.md)為準。Supervisor沿原任務採納[接續指令與讀回要求](project-supervisor-continuation-20261216.md)，不要將以下歷史open/缺件重報為現況，也不要重建原任務。

- 日期：2026-12-13，Asia/Taipei。
- 撰寫與證據複核：ChatGPT。固定程式基線為 `a9fe501a14bc84e17fd06f0c7728892095e9c16d`；PR 候選與實際測試 checkout 另列。
- 性質：依本次完整專案審查提出的執行規劃，不是已派工、已部署或完整驗收通過聲明。現行任務、owner、reviewer、write scopes 與 required acceptance 仍由原 Supervisor 看板管理。
- 原則：保留可用的交易、派單、身份、媒體與證據能力；修正正式呼叫路徑，移除確實被取代的實作。持續對話式 LLM、單一正式工具入口、語意轉人工與國台語混用的產品方向不變。
- 對應驗證：[全專案進度複核、PRG-01–13 與團隊回覆格式](../04-uat/project-progress-review-20261213.md)。本計畫與該報告共用 M0–M5，沒有另一份任務看板。

## 1. 現在要交付的結果

下一階段要讓團隊可以指出：**哪個固定版本，經由哪個正式入口，完成哪段使用者旅程，留下哪些可重查的業務與音訊證據。** 不再以 PR 數、程式檔數、單元測試數或看板 done 數代替完整產品進度。

最優先的兩條線應並行：一條修好正式語音工具中的確認、資格、身份與回撥結合；另一條把現有音訊測試元件組起來，取得第一通真正經過 SIP／Asterisk／原生語音 LLM 的叫車證據。企業、合作預約與司機端已有候選，沿原任務完成，避免再做一套入口。

**PSTN 不構成受控 SIP/WAV 測試的前置條件。** caller WAV 經 SIP/RTP 進入實際 Asterisk，再經正式 Worker、真 provider、API、資料庫及派單，並由 caller 端收回 RTP 音訊，已能發現大量接線、對話、確認、交易與恢復錯誤。真實電信線路、實體裝置、真人語意與實際停靠點則各有獨立的驗收義務，應平行準備。

## 2. 已有成果與必須補上的交付證據

| 項目 | 已核對的進展 | 接下來的工作 |
| --- | --- | --- |
| 正式語音架構 | 19 個 canonical tools、native session、同 session 工具結果、`request_handoff` 及確認播放器已存在 | 驗證正式 caller 與各 domain 的結合，不重寫另一個對話引擎 |
| R03 真資料庫回歸 | 基線 integration job 實跑六檔、65 項 passed、零跳過 | 新修復合併後，在新候選重跑受影響 suite；65 個測試不是 65 個完整 VA 案 |
| 語音資格候選 #3804 | 七檔 PG 回歸 81 項 passed；實際 checkout 是 PR merge ref `2d18911756def783aad91c8c1f84f6acacc82576` | 不將這筆結果記到基線 dev 或 PR head；完成原 review、merge 與新整合版本回歸 |
| 音訊 harness 四個元件 | #3851 case map、#3853 API/DB、#3854 evidence、#3855 corpus 已合併；#3853 有實際 hosted PG fixture 證據 | 重用其介面，補實際 SIP／RTP／scenario／provider collectors 與單一 composition |
| SIP UA spike #3850 | 已有 PJSUA2／Asterisk candidate 與離線 CI | 執行 hosted 媒體正向與無返回音訊負向；不可把離線 CI 當已通話 |
| 語音素材 | corpus 有兩段合成國語 speech 與一段噪音 overlay | 補完整多輪 smoke；真人 holdout 另行蒐集，不能把合成素材列為真人 |
| 全平台主旅程 | 已有正式 UI／API／PG 的 Passenger、Ops、Driver 同單旅程 | 加上這次待合併入口與司機設定，驗同一個新部署版本 |
| 發布鏈 | 最後核到的成功 shared-dev 為 `2e8270f6c3fa172da437af0827acb09e0dfa05d9`，run 48611000413 | 新 dev 的修復尚不能自動取得部署 credit；須新 publish／image／migration／服務 SHA 讀回 |
| D2 工作流 | dev 已有 `voice-d2-live-provider-probe.yml`；本次 GitHub workflow 查詢 404，main 也無該檔 | 經既有發布流程完成註冊，先取得 workflow ID 與預檢 run，再跑真 provider |

證據：基線 [PG job][pg-baseline]、#3804 [PR 組合 PG job][pg-qualification]、#3853 [hosted D1 job][audio-db-job]、[case-map 原碼與界線][case-map]、[corpus manifest][corpus]、[shared-dev 部署][deploy-good]、[跨角色旅程][shared-order-job]。本次只給已核對的 job 成績；沒有宣稱基線整個 CI workflow 已完成成功。

## 3. 優先處理的正式產品缺口

以下是工作責任與完成判準。Supervisor 應先對回原 task／finding／repair 候選；已有任務就補 scope、相依與驗收。若新 finding 確實沒有現行修復任務，再依原流程登錄有來源的修復項目，不建立第二個任務系統，也不直接將已合併 task 的歷史 done 改成失敗。

### 3.1 語音 P0：確認與建單資格

| 原責任／候選 | 修復範圍 | 完成判準 |
| --- | --- | --- |
| `VCS-CONFIRM-001`／`VCS-AUDIO-001`；R03 utterance 修復 #3818 | 每個 proposal 只採信該輪覆誦完成後、當前 caller leg 的新發話；更新或重播時清掉過期 refs，區分本地真插話與回音 | 覆誦前「好」、背景或 AI 回音、過期 generation 不會提交；覆誦後真正新回答仍可提交；barge-in 更正不會沿用舊同意。由正式 `main()`／gateway／confirmation service 加真 PG 驗證 |
| `VCS-BOOK-001`／`VCS-CHANGE-001`；qualification 修復 #3804 | 建單和改單共用正式資格、服務範圍／版本、產品、時間、人數與設備條件；未解決 location 不可受理 | 合法即時／預約正向可形成正式 receipt、dispatch 和 driver task；地點未確認、資格變更、容量不足等依正式規則拒絕，不能寫死一般計程車或版本 |

這兩項保留原 owner 與候選審查。#3818 的問題是發話來源與時序，不能再描述成已修好的「沒有回讀播放器」。#3804 的 81 項 PG 結果對應 PR 組合 checkout，也不能直接寫成最新 dev 已驗過。參見[正式 native route][native-route]、[domain ports][domain-ports]及[原 task manifest][task-manifest]。

### 3.2 語音 P0：新來電的歷史訂單授權

沿 `VCS-AUTH-001` 與對應 R03 finding 修復正式 `VoiceDomainToolPorts`、帳戶與 grant 的結合。現有 durable OTP challenge／重放防護保留；這次要補的是成功驗證後的權威 principal 與可存取訂單解析。

驗收必須由**沒有任何既有 `authorizedOrderIds`、call resource links 或成功建單收據的新 voice session**開始。使用正式支持的驗證方法確認身份後，解析該 principal 在當前 tenant／brand／產品範圍可存取的既有訂單，寫入有期限、有用途的 `booking_access` grant，接續完成查詢、改單或取消。另一帳戶、另一 scope 與過期／撤銷授權應被拒絕；`callback_contact` grant 仍不得升級為訂單權限。

測試不可先塞 allowed refs，再以查單成功當成身份整合完成。也不可只依 ANI 推定訂單歸屬。四種方法若只有部分已接通，工具須反映真實可用性；不能將 voice／callback／agent-assisted 方法都送進 SMS driver 卻聲稱各方法完成。[身份與查單實作][domain-ports]、[授權解析][booking-auth]、[OTP service][otp-service]是重用與修復依據。

### 3.3 語音 P0：回撥對象、版本與同意綁在同一筆交易

沿 `VCS-CALLBACK-001`，與 `VCS-AUTH-001` 的 contact ownership 協調。先保留目前已修好的「選定 verified contact 優先於 ANI」行為，再處理下游 effective callback recipient 的 revision／consent 結合。

proposal 必須凍結乘客實際選定且驗證的對象、contact revision 與同意內容；確認後，將匹配的 callback-recipient revision／consent、回撥 task、適用的 handoff replacement 放進同一交易邊界。對象被更換或版本過期就要求重新確認，不可使用既有其他收件人。

必測：全新 session 第一次回撥；既有 A→驗證 B→覆誦 B→確認後落盤仍為 B；拒絕或過期確認沒有 task；contact 併發修改；callback 與客服 takeover 互斥。測試須經正式 gateway、真 `VoiceContactService` 與 PG；**不能在驗證與 prepare_callback 之間，由測試自行呼叫 updateContactRole 補好待測行為**。現有 H10 等測試證明預先綁定後的交易與競態，不能代替這個完整對話路徑。[callback service][callback-service]、[contact service][contact-service]與[H10 PG 測試][handoff-pg]為實作及補測依據。

### 3.4 語音可靠性與選擇性清理

- **R06 斷線恢復：**原 provider／session／integration 任務處理正式 route 的斷線、snapshot 還原、generation 更新、舊輸出 fence、pending receipt 對帳。adapter 有 reconnect 方法，不等於正式 caller 已使用。使用真 provider 斷線注入，驗同 session 的兩筆 task，不重做已成功命令。[native route][native-route]
- **取消後重訂：**沿已存在的 `VOICE-W7-REBOOK-PREFLIGHT-20261212`、`VOICE-W7-REBOOK-FOLLOWUP-20261212`、`VOICE-W7-REBOOK-PG-20261212`，補跨產品可售性、部分成功追蹤與必要補償；不要把已修的 cancel version／空 receipt projection 當全部 B11 完成。[W7 PG 義務][journey-pg]
- **六個未被正式 caller 使用的 domain factory：**先盤點 create、change、query、refund、callback、identity 工廠的有效行為及測試，再把需要的行為接到正式 composition。正式 caller 回歸通過後，移除被取代工廠與只測孤立工廠的重複測試。保留真正被使用的 handoff port、底層 repositories、交易、confirmation 與 dispatch；不加新 URL、v2 或永久相容層。[正式 controller][voice-controller]

### 3.5 非語音產品：完成現有候選，補跨入口驗收

| 原 task／PR | 優先工作 | 完成判準 |
| --- | --- | --- |
| `ENTERPRISE-EMBED-S2-FLOW-20261209`／#3881 | 移除 route 即 handoff-ok／樣板訂單成功，接共用 tenant preview／booking／receipt | 正式已驗 App 交接可走真 API；未驗交接環境正確停用；過期、重放、撤回同意有拒絕證據 |
| `PARTNER-BOOKING-PUBLIC-AND-PROGRAM-REAL-FLOWS-20261209`／#3873 | 官網／方案／白標入口使用正式 issuer session、資格、建單與讀回 | 使用者不能只跳到 success 路徑便得到成功聲明；登入、資格、提交、receipt、取消由同一訂單串證據 |
| `DRIVER-PLATFORM-BINDING-STATES-20261209`／#3875 | 七種綁定狀態、綁定／解綁與後端資格一致 | 畫面、API、接單資格一致；跨帳戶、失效 session、重送操作與解除綁定後行為可驗 |
| `DRIVER-AUTO-ACCEPT-RADIUS-IN-DISPATCH-20261209`／#3882 | 接單半徑與逐平台 auto-accept 偏好接入 owned dispatch | 真正候選選擇與派單結果符合設定；不將自動媒合半徑錯套到人工指派／預約的不同規則 |

上述候選截至本輪仍 open，應沿原 review 完成；不因不同 PR 被同一 PG teardown 的 `57P01` 牽連，就另寫一套功能。測試清理錯誤需在原 harness 修好、保留原 assertion，再重跑受影響 job；65 assertions passed 加 unhandled error 仍不是 job 通過。已合併的企業 receipt #3865、銀行 statement #3874、合作預約取消 #3784 應保留既有成果 credit。

正式來源：[企業 embed][enterprise-embed]、[partner program][partner-program]、[driver settings][driver-settings]、[owned dispatch][owned-service]。跨入口驗收延用現有 [hosted 同單旅程][shared-order-job]，該證據實際 checkout 為 `1bd112676303365476aa05c887e4e7f1801a0fd4`，不冒充本輪基線。

## 4. 保留原 15 個音訊任務 ID，接續未完成工作

下表是「已有實作證據與下一交付」對照，不是假造看板狀態。REGISTER 先向 live board 核對每個 ID、owner、reviewer、相依與 scope；同 ID 已存在就接續。四個已合併元件不重新實作。

| 原 ID | 本輪接續責任 | 相依及分工邊界 |
| --- | --- | --- |
| `VOICE-E2E-REGISTER-001` | 對齊現行看板與既有 PR／元件；記錄資源 namespace、owner、reviewer | 只做既有 control plane 協調，不建立第二份任務板 |
| `VOICE-E2E-SIP-UA-SPIKE-001` | 完成 #3850 hosted PJSUA2、實際 Asterisk 的媒體正／負向證據 | 可先用現有固定 PBX package 的最小隔離測試設定；不必反向等待完整 ASTERISK runner，避免循環相依 |
| `VOICE-E2E-CORPUS-001` | 重用 #3855 manifest／validator，增加完整多輪 smoke WAV | 與 media、domain、evidence 並行；真人語料走獨立受控儲存 |
| `VOICE-E2E-ASTERISK-001` | 將已驗 package/module/timer 組成可重現 hosted runtime，驗 ARI/Stasis/Bridge/ExternalMedia、teardown | 沿 spike 確定的協定與設定，不重做 PBX module source |
| `VOICE-E2E-RTP-001` | 重用 spike injection/capture，接雙向音訊、frame/timestamp、loss/jitter、實際播放觀測 | 與 ASTERISK／SCENARIO 按已凍結介面並行；不能只產生 tone 自證 LLM |
| `VOICE-E2E-SCENARIO-001` | 讀 canonical cases，建立事件驅動的多輪 caller controller 與 answer variants | 不以固定 sleep 當對話狀態；expected tools 僅事後評分，不注入 provider |
| `VOICE-E2E-EVIDENCE-001` | 重用 #3854 validator/store，接實際 SIP、音訊、provider、工具與 receipt collectors | 不重造格式；不得用手填成功 manifest 代替實際 collector |
| `VOICE-E2E-API-DB-001` | 重用 #3853 正式 migrations、isolated PG、booking/dispatch/driver/handoff readback | 接真音訊產生的 call/order refs；不讓 fixture 直接執行場景期望副作用 |
| `VOICE-E2E-LIVE-PROVIDER-001` | 重用 #3752／#3831 runner 與 #3835 wire observer，接實際 PBX 與正式 Worker | 先按介面開發，再與 media 合流；原 no-PBX D2 probes 仍保留，不另建第二個 provider harness |
| `VOICE-E2E-FAULT-001` | 插話、掛斷、API 延遲、provider 斷線、重啟及晚到 receipt 劇本 | 使用 RTP／scenario／API-DB 邊界；修產品缺陷回原 owner，不在測試中補成成功 |
| `VOICE-E2E-CASE-MAP-001` | 重用 #3851 的 86 IDs／原 owner／交疊證據義務 | 只新增適用結果與 evidence refs；不改原案例以便綠燈 |
| `VOICE-E2E-CI-001` | 保留 #3863 離線與 PG checks；補 hosted live SIP job、發現規則、artifact／成本／cleanup | 隨各 leaf 接入適用 checks；無需等全部元件完工才寫 CI。共用 workflow 由 COMPOSE 協調單一 writer |
| `VOICE-E2E-COMPOSE-001` | 先定共用介面與唯一測試啟動入口，再漸進接入 ready 元件 | 合約工作可立即做；最終閉環才依賴全部必需 leaf。產品 main/controller 的修復仍屬原產品 task |
| `VOICE-E2E-86-RUN-001` | 先一條完整閉環、十個 smoke 階段，再執行 77 案適用 D2 義務並維護全 86 案矩陣 | 同候選／profile／資料版本；77 是適用義務的案例數，不是新的完整服務分母 |
| `VOICE-E2E-REPORT-001` | 逐案核對證據、定位第一失敗邊界、回原 task 修復、做獨立審查 | REPORT 不修改待審候選；不能用 D1 元件成績替代 D2／D3／D4 |

介面細節沿用[音訊 harness 架構](../02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[原執行計畫](voice-e2e-audio-simulation-execution-plan-20261212.md)及[音訊驗收規格](../04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)。本文件新增的是全專案優先順序、組合與完成條件，不增加另一個產品入口。

## 5. 以可驗結果推進里程碑

里程碑沒有虛構日期。每一項達成退出條件才取得該範圍 credit；其他可獨立工作不因一個外部條件等待而停下。

### M0：版本、介面與既有任務對齊

退出條件：Supervisor 已核對原任務及 scope；整合者記下產品 SHA、harness SHA、provider/model、prompt/tool-schema、migrations、PBX package/image、corpus、case-map 與環境 profile；shared-file writer、資源 namespace、清理責任明確。仍未部署、未註冊或未驗的欄位保留具體狀態，不用空白當成功。

首次技術預檢可以針對現有固定 SHA 進行；正式產品修復進入後續候選時，記錄受影響測試並重跑。不要在驗收中追著 moving dev HEAD 改版本。

### M1：正式關鍵工具能完成正向與拒絕情境

退出條件：3.1–3.3 的修復已經由正式 caller、正式 services 和真 PG 證明；有合理身份的來電者能處理自己的歷史單、首次或替代聯絡人回撥；過期同意、不明上車點、未授權資源與錯收件人被拒絕。scope/receipt/dispatch 及確認 replay 不產生重複副作用。

媒體 spike、WAV 擴充與 scenario controller 可以在 M1 進行中平行完成；涉及尚未修妥能力的完整 scenario 則保留失敗或未執行，不能以 bypass 換取通過。

### M2：第一條正式 SIP/WAV 叫車閉環

先用最小正向，以及停用返回音訊時必須失敗的負向對照（no-return control）確認 SIP 媒體，再完成一段完整叫車對話。這個對照驗證返回媒體路徑，不代替聲學回音抑制量測。退出條件必須同時成立：

1. caller 端的已知 WAV 由 SIP UA 送成 RTP；實際 Asterisk 產生對應 call/channel/bridge/ExternalMedia 事件。
2. 正式 Worker `main()` 建立真 native provider session；模型依聽到的對話主動追問、選工具，沒有注入 expected tool calls 或成功收據。
3. 模型提出 booking proposal；正式播放器完成覆誦；caller 在該輪之後提供新的語音確認。
4. API／PG 只有一筆對應的正式 booking／command receipt；派單、offer、driver task 與隔離供給一致。建單成功不冒稱司機已接單。
5. caller 端收到可聽的返回 RTP，重建 assistant WAV；回覆內容與實際收據一致。掛斷後 channel/bridge、runner 與 run-scoped 資料均能對帳與清理。
6. input/output WAV、RTP metadata、provider/tool events、proposal/confirmation、receipt/dispatch 與版本清單同屬一通 call，有 immutable refs／hash 和獨立判讀。

這個里程碑使用合成語音即可取得技術閉環證據，不要求完整 130 真人 holdout 或 PSTN。也不把 tone round trip、dialplan Playback 或 runner 直接呼叫 API 算成 M2。

### M3：十個 smoke 階段可重跑

沿 [case-map 的既有順序][case-map]，不另定第二套 smoke catalog：

| 次序 | 情境 | 最少需要查核 |
| --- | --- | --- |
| 1 | SIP basic | caller WAV／雙向 RTP、唯讀 tool loop、teardown |
| 2 | Booking happy path（B01） | proposal、當前語音確認、唯一 booking／receipt |
| 3 | Dispatch readback（B01） | 沿第 2 項相同訂單讀派單與 driver task，不重建另一張測試單冒充 |
| 4 | Barge-in（C04） | 舊輸出停止、更正被保留、舊確認不再有效 |
| 5 | Ambiguous location（G01/G04/G05） | 市區、路口、地標、相對位置與入口消歧；最終 pickup 資格 |
| 6 | Mixed-language（M01/M02） | 同句與跨輪混語技術路徑；synthetic 成績不標成真人品質 |
| 7 | Handoff（H01/H04/H08） | customer request／LLM judgment、等待與接通區分、實際 SIP endpoint 雙向媒體及 ACK |
| 8 | Hangup recovery（R09） | 已受理命令收斂、未受理不新增交易、無 orphan media |
| 9 | Provider/API fault | R06 斷線、commit 後 API timeout 變體與 R04 D1 對帳；不重做既有收據 |
| 10 | Reservation/change/cancel（B02/B03/B04） | 時間、資格、差異／費用、版本與實際變更效果一致 |

退出條件：各階段有實際結果、必要證據及失敗歸因，P0／P1 失敗修復後在新候選重跑。自然對話有多種合法追問方式；scenario controller 須按實際問題／事件選預錄回答，設回合和時間上限。對未準備分支報出原因，不用長 sleep 或工具注入把劇情硬導向成功。

### M4：77 案 D2 義務與完整 86 案矩陣

目前 case-map 的 77 案有 D2 義務；另九案是 R02/R04/R07/R08/A03/A06 的 D1-only、M05 的 D3 真人／電話頻寬、A07/A08 的 D4。**證據義務會交疊，不可將各層數字相加，亦不可因先跑 77 案就把完整分母從 86 改成 77。**

退出條件：86 個 canonical case ID、原完整驗收 owner、所需層級與狀態全保留；77 案的適用 D2 義務逐一取得結果，原可免 PBX 的 provider 探測保留其證據價值。新增 `D2-Audio-SIP` profile 須明列真 Asterisk／音訊要求，不能重定義所有 D2 都必須 SIP。只有 deterministic media 或 synthetic PBX 的紀錄，不得取得完整 SIP 或 live-provider credit。

同一案例的正向、拒絕、恢復及未執行子項都要保存。live provider 的隨機性重跑依既有評測規範執行，不挑選最順利的一次；不能用模型自評取代工具／DB／音訊與獨立評審。[評測協定][eval-protocol]

### M5：新固定部署候選與跨角色交付

M5 的編號不是等待 M4 全部通過的相依：M0 後即可準備發布、工作流登錄及環境預檢；必要產品修復完成受保護整合後，即對該固定候選部署並進行跨角色驗收，與 M2–M4 並行。既有 D2 workflow 的註冊更是 live probe 的前置工作，不能等完整案例矩陣跑完才處理。

退出條件：新候選完成原受保護 review／CI／merge、正常 publish、image build、migration、部署及服務 SHA 讀回；企業、partner、driver 等此次納入能力使用同一 API 與各 app image manifest。跨角色同一 orderId 追到建單、派單、接受、行程、取消或完成、receipt、帳務及必要案件；每項外部 provider 邊界明列實際或替身。

發布整合者須先修復並重跑 admin image 路徑；舊 failed publish 的失敗碼已知是 loader 缺失，當前 [Dockerfile][admin-dockerfile] 有修正，仍需實際 image／deploy credit。nightly／hourly 的 success 若只代表「因門檻不符安全跳過」，應顯示 published/deployed/promoted 的實際結果，不能自動宣布新版本上線。[nightly no-op][nightly-noop]、[promote no-op][promote-noop]

## 6. 四個執行名額下的並行安排

建議四個 slots 先分為 **一位整合／版本負責者、兩位實作、一位獨立 reviewer**。下表是排程選擇與工作輪替，不代表同時啟動十條 lane，也不是本文件已指派特定 agent。

| 名額 | 主要責任 | 可以輪替的工作 |
| --- | --- | --- |
| 1：整合 | 固定候選、共用契約、domain port／workflow 的單一 writer 協調、hosted 執行與收證 | COMPOSE／CI／release／case 結果彙整；沒有共同變更時可做 readback 分析 |
| 2：實作 A | 關鍵交易與工具結合 | confirmation／qualification → 歷史單身份 → callback binding → rebook/reconnect；依原 owner 而不是搶寫別人候選 |
| 3：實作 B | 獨立可交付範圍 | SIP/RTP/scenario；與企業、partner、driver 原候選依依賴與優先級輪替 |
| 4：review | 核對固定候選、原 finding、真正 caller、正反測試與 evidence | 沒有待審候選時做唯讀案例／證據整理；不得一邊改候選一邊給自己 approval |

更多 provider lane 只是可選的派工資源，不自動增加四個同時執行名額。一次選兩個互不衝突的實作單元；讓下一個能解除關鍵相依的工作優先進 slot。CORPUS、device、真人評審等可由團隊外部人力並行安排，但不能在看板上虛構已有人接手。

共享的 `voice-domain-tool-ports.ts`、Worker main、controller、registry、CI workflow 與 manifest，必須事先協調 scope。身份與 callback 可以平行分析、撰寫不重疊的測試／adapter；共用檔的實際改動由一位 writer 依序整合。每個 task 交接固定 SHA，禁止 review 中任意改候選，也不因 dev 前進就反覆重寫歷史。

外部 CI 等待時，owner 完成可獨立工作後記錄候選、run、待查 job 與下一步，確認 progress 寫入就釋放名額。沿既有 GitHub bus 取回結果，不反覆 watch、重送同版工作或讓所有 agent 各跑一份全套測試。[現行 worker 指示][worker-instructions]

## 7. 獨立準備的外部與實機驗收線

| 工作線 | 現在即可做的事 | 取得完成 credit 的條件 |
| --- | --- | --- |
| Native 裝置 | 固定 APK/IPA、bundle/config、API候選；準備有授權的 iOS／Android 真機 | 裝置註冊、登入、權限、GPS、背景心跳、接單、導航、回前景、完成與 receipt；build／簽名／Web 通過不替代真機 |
| PSP | 延用正式 payment/refund service 與既有 sandbox workflow；補測資料及回執對照 | 真 sandbox capture／refund／replay／失敗對帳；B09 退款送審要求零退款呼叫，不能當 B10 已退款 |
| 真人語音 130 | 沿既有分層 plan 蒐集已同意原音，與 tuning 的 speaker／script family／recording session 分離 | 純國語30、純台語30、同句混語30、跨輪切語20、英語品牌／地名混合20；至少兩位獨立評審，分歧仲裁；理解與台語輸出分開評分 |
| Live Geo／上車點 | 選可追溯的道路交叉口、地標、旁邊／對面／入口及服務範圍資料；準備更正與否定案例 | 真 provider 候選與現場可上車位置有來源；POI 中心點不可直接等同可停靠 curb；座標、入口與 pickup revision 綁定 |
| Carrier/PSTN | 準備已授權測試號碼、ANI/DNIS、DTMF、斷線／轉接、費用與實際席位 | 真線路與真人接通的雙向媒體、回撥與電信特有故障證據；這一線不阻擋 M2/M3 |
| AV／車端／ROC | 將現有 sandbox 邊界、實車 adapter、ODD、遠端接管、錄影與 evidence 義務逐一對照 | 車端命令與 telemetry 來自真 adapter、實際接管與運行證據；人駕派遣通過不直接代表自駕運行完成 |

真人資料數量、分層、盲評與隔離要求來自[既有 stratified corpus plan][human-corpus]，不是本輪新加的全局前置門檻。合成 WAV 技術驗證先跑，真人品質結論待對應證據。外部 Forwarder 若仍 `configuration_required`，保留可用性回覆與供應商整合責任，不阻擋 owned fleet 的第一批閉環。

## 8. 證據、狀態與異議回覆格式

每項能力至少保存：需求／原 task、產品 SHA、測試工具 SHA、實際 checkout（特別是 PR merge ref）、image digest／service revision、schema/prompt/model/tool/corpus/profile、run/job/artifact、預期與實際效果、receipt/dispatch、結果及獨立 reviewer。音訊另加 caller/assistant WAV、RTP 與 call/session/proposal/confirmation 的關聯。敏感原音和聯絡資料存受控 evidence storage，公開 repo 放摘要、hash 與具權限的 reference。

報告使用「已實作、已合併、已部署、D1已驗、D2已驗、D3待驗」等具體狀態；保留 `passed/failed/blocked/not_run/not_applicable` 的原定義。初始 86 案 ledger 是起點，不覆蓋歷史實測；新報告也不把不同 SHA 的 scoped pass 拼成完整通過。

若開發團隊不同意本輪 finding，應在原驗收／回覆文件逐項提供：finding、精確 caller/symbol、候選 SHA、相同觸發情境、實際 run/job/receipt、對照結果與建議決議。沒有動態重現的 source finding 可用實際正式路徑反證，不能只用孤立 factory 單元測試或「先前已 done」否定。原結論若被新證據消除，更新當前狀態並保留歷史。

每輪完成報告應回答四件事：本輪哪個正式缺陷消除、哪個閉環已取得新證據、哪個具體條件仍未滿足、下一輪哪個原 task 能解除它。不要因等待 carrier、真人評審或單一 provider，就停止其餘可驗的產品工作。

## 9. 引用的固定原碼與執行證據

以下連結固定在本輪 baseline 或指定 run；PR 是否後續更新以新 metadata 另記，不能回改已引用證據。

[pg-baseline]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49095540973/job/151025749956
[pg-qualification]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49095140701/job/151022429180
[audio-db-job]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49057382836/job/150908674689
[deploy-good]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/48611000413/job/149870070371
[shared-order-job]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49090498795/job/151008654616
[nightly-noop]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49006406566/job/150734923148
[promote-noop]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49043195094/job/150854263723
[native-route]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/voice-media-worker/src/server/native-voice-route.ts
[domain-ports]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts
[booking-auth]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-booking-authorization.service.ts
[otp-service]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts
[callback-service]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-callback.service.ts
[contact-service]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-contact.service.ts
[handoff-pg]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts
[voice-controller]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/voice-booking/voice-booking.controller.ts
[task-manifest]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/docs/03-runbooks/target-voice-customer-service-task-manifest.json
[journey-pg]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/integration/voice-customer-service/w7-journey-geo/README.md
[case-map]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/e2e/voice-audio/case-map/README.md
[corpus]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/fixtures/voice-audio-e2e/manifest.json
[human-corpus]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tests/fixtures/voice-customer-service/stratified-corpus-plan.json
[eval-protocol]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/docs/04-uat/voice-customer-service-evaluation-protocol.md
[enterprise-embed]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/enterprise-dispatch-web/components/ent-embed-screens.tsx
[partner-program]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/partner-booking-web/lib/program-screens.tsx
[driver-settings]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/driver-settings/driver-settings.service.ts
[owned-service]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/api/src/modules/owned-mobility/owned-mobility.service.ts
[admin-dockerfile]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/platform-admin-web/Dockerfile
[worker-instructions]: https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/tools/development-orchestrator/templates/wakeup.txt
