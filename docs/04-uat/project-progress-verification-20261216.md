# DRTS 進度複核與 Supervisor 接續結論 — 2026-12-16

> **2026-12-20 後續複核：** 本頁是12/16歷史快照；目前進度與執行規格改讀[12/20最新版](project-progress-verification-20261220.md)。#4070/#4074/#4075/#4080/#4086已有後續合併，以下舊候選失敗不可當成目前未修狀態。

**核對與撰寫：ChatGPT。** 本報告將本次對話結論更新到已實讀的程式、GitHub PR、CI logs 與完整叫車 artifact，再交現有 Supervisor 執行。日期：2026-12-16（Asia/Taipei）；遠端證據觀察時間：2026-12-16 12:33:27 UTC（20:33:27 台北）。

## 1. 結論與使用方式

**方向維持正確：LLM在持續對話中理解需求並選工具，包含自主或客戶要求的request_handoff；仍有已定位的正式接線缺口與整通驗收失敗，尚不能宣告完整語音派車客服完成。** 現階段應修正現有正式路徑、接合已有元件與完成同版驗收，不重寫另一套系統。

最新完整叫車已串到真provider、正式API與隔離PG，確實執行兩通但業務未成功。它的媒體端仍是ARI loopback。真Asterisk程序控制已合併，所以剩餘工作是接入既有composition並取得實際閉環證據，不能再說缺PSTN所以無法驗證。

- 開發與Supervisor直接使用：[16項接續指令與43項承接索引](../03-runbooks/project-supervisor-continuation-20261216.md)。
- 結構化規格：[任務映射JSON](../03-runbooks/project-supervisor-continuation-20261216.json)。這是原任務的補充，不是新看板/自動匯入payload。
- 可追溯來源：[完整PR/head/CI/job/artifact及原碼hash](evidence/project-progress-verification-20261216.json)。

本輪實讀固定程式基線為 **`59c65d7c50be389d734a69ec584f69de7c1b943b`**（#4071 merge）；commit時間為2026-12-16T12:23:48Z，即台北20:23:48。前次基線`b1722d447e0b1c0f1ab79807790b2eb20c075d12`的06:49:53Z應換算台北14:49:53，歷史文字若寫18:49須以此更正。[基線commit](https://github.com/ajoe734/drts-fleet-platform/commit/59c65d7c50be389d734a69ec584f69de7c1b943b)

## 2. 這次更新了哪些進度判斷

| 項目 | 已核對狀態 | 接下來應做 |
| --- | --- | --- |
| #4071自然錄音同意Worker | 已merge到本輪dev；c68e0b4…候選CI/integration成功 | C03補API真正發權與PBX錄音ack；不要重做已合併speech捕捉 |
| #4070 task_ref綁定 | e94b849…仍open；新PG7案過，完整R03 244過/1失敗 | C02定位資格prepare失敗並補recovery projection，不能寫成PG尚未跑 |
| #4054完整叫車 | 39f44bd…兩通實跑failed；已接正式API/PG | C04修建單與no_branch；正向/真正拒絕各自通過 |
| #3887跨產品重訂 | 7b239b8…open；最新CI/integration與所列journey workflows成功 | 原reviewer收斂同候選，保留B11實際旅程驗收 |
| #4034轉人工原子性 | 3f25a06… PG16/16、unit16/16；CI兩個migration allocation測試失敗 | 正常分配migration、保留rollback與實際接手義務 |
| #3984選擇性刪碼 | afd2d18…open、最新CI綠；仍未進本輪dev | 收斂原PR，保留後續開發者修改；再做embedded/退休入口清理 |
| #4047 Driver營運指示 | a353bb0…open；CI/integration及所列journey workflows成功 | 原review/merge及同版真機證據，不能重報成未開發 |
| #4065 D2觀測 | 本輪讀到9f8a77b…open後續候選 | 驗實際provider connection與原D2義務；不支援/未跑分列 |

PR與workflow精確完整SHA/URL/範圍見[evidence](evidence/project-progress-verification-20261216.json)。CI成功只支持該workflow的實際檢查，不代表所有真機、語意、整通及部署驗收成功。GitHub mergeable是暫態欄位，本報告不把早期暫態false定義為已證明有程式衝突；Supervisor合併前再刷新。

### 已有替代成果，避免追錯舊PR

| 舊PR | 應採用成果 | 仍保留的工作 |
| --- | --- | --- |
| #4032 | [#4057](https://github.com/ajoe734/drts-fleet-platform/pull/4057)已merge，`ee03a469bf72ed9e990df1fffa808e237f274a11` | 真Asterisk/COMPOSE hosted整通驗收 |
| #4051 | [#4062](https://github.com/ajoe734/drts-fleet-platform/pull/4062)已merge，`40363312fc5182219dd0f9587f8ef85056750f8b` | 接既有CI逐案結果與正式矩陣 |
| #4041/#4033 | [#4055](https://github.com/ajoe734/drts-fleet-platform/pull/4055)已merge，`43adef5e94592c4dd4df46eb739e2afa501640d0` | 真provider觀測、#4065與原D2義務 |
| #4069 | [#4071](https://github.com/ajoe734/drts-fleet-platform/pull/4071)已merge至本輪基線 | API speech授權及真正音訊驗收 |
| #3991 | [#4054](https://github.com/ajoe734/drts-fleet-platform/pull/4054)最新完整叫車候選 | 最新receipt仍failed，繼續修復 |

#3968 provider recovery、#4059 location search→select指引與#4063未知/錯誤工具回覆亦已進入本次dev祖先鏈。沿用它們，進一步驗實際整合行為；工具指引已merge不代表每通模型都能完成叫車。

## 3. 最新完整叫車：實際發生什麼

直接讀回的是 **#4054 head `39f44bd0d9db2c0c88beed81f99dee2e31ae2d54`** 的[run 49765085017](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49765085017)、[job 153309378079](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49765085017/job/153309378079)和[artifact 16983926814](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49765085017/artifacts/16983926814)。receipt SHA-256：

```text
a540062a5d2f01abbde621470614a333f5e76278f145441217aa3cb14a8d7340
```

| 案例 | receipt中的實際進度 | 判定 |
| --- | --- | --- |
| B01 | 21,558ms；pickup search回needs_input後no_branch；尚無提案/確認/receipt | failed |
| B01-reject | 95,416ms；pickup/dropoff search+select完成；3次prepare_booking均帶已選地點，但都RESOURCE_NOT_ACCESSIBLE；未到覆誦/拒絕 | failed，不能給拒絕案例pass |

兩通orders/dispatch/tasks/assignments/jobs/receipts/consumed均為0。**在覆誦與拒絕之前就停住，不構成「拒絕所以沒有訂單」的合格負向。** C04規定正向需唯一建單/派單/司機任務，拒絕案則必須先到有效提案與可聽覆誦，再由真正caller拒絕。

這筆receipt確認：Gemini Live雙向RTP、`api_sha_match=true`、PostgreSQL16.16/PostGIS3.7、147 migrations、正式API與業務services、隔離Geo HTTP fixture。`media_path=ari_loopback`，尚不能當真Asterisk。它也不代表國台語真人品質已驗證。不能回退到舊c634…的數字描述最新39f…這輪。

receipt歷史用量為當輪138108 micros（US$0.138108）、當時累計809217 micros（US$0.809217），只是此artifact的量測，不是即時帳單或本回合新授權額度。本回合只讀artifact，未啟動付費通話。

## 4. 三個需要直接修正式程式的重點

### 4.1 task_ref綁定與qualification還未一起通過

[run 49787037130/job 153385876445](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49787037130/job/153385876445)實際checkout是PR測試組合 `6010836cc2b794e065f30a41468e3c49d72b0e07`，不是實際merge，也不是直接等於head。新增task-binding PG 7/7過，完整R03 16檔中15過1失敗，245案例中244過1失敗。失敗是`r03-qualification.integration.test.ts`的on_demand→scheduled/out-of-area案例在prepare時預期ok卻rejected；本次未把錯誤根因過度推論。

同時，基線[recordLocation](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/apps/voice-media-worker/src/server/native-provider-recovery.ts)對省略task_ref的search仍以prior/issued拒絕。#4070新的旅程推導與這個Worker恢復投影要一起對齊，保留兩筆旅程、跨session、版本與已綁定訂單的保護。具體工作C02，與C07共用domain檔案協調。

### 4.2 speech consent保存成功不等於錄音授權成功

基線[Worker](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/apps/voice-media-worker/src/server/pbx-recording-consent.ts)產生`speech-consent:`證據；[API readScopedRecordingConsent](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/apps/api/src/modules/voice-booking/voice-pbx-admission.service.ts)仍要求`asterisk-dtmf:`，並在後段檢查digit與provider timing。這是正式接線缺口，不只是「尚未拿到營運證據」。

現有[affirmative PG案例](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/tests/integration/voice-customer-service/r03-natural-recording-consent.integration.test.ts)只比returned與issued是否存在一致，兩者皆undefined也通過。C03要求真正有效authority正向，再到PBX實際啟停receipt；保留拒絕、回音、過期和跨leg等負向。不新增第二套speech issuer。

### 4.3 查單、驗證方法與callback時間仍需修正

| 來源核對 | 問題 | 指令 |
| --- | --- | --- |
| [VoiceDomainToolPorts](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts) handleListBookings | _args未使用，日期/狀態/hint與排序未照契約處理 | C09 |
| 同檔begin verification及[PassengerOtpService](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts) | 宣告四method，實際一律phone OTP→SMS；授權method記錄可能與delivery不一致 | C10 |
| [VoiceCallbackService](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/apps/api/src/modules/voice-booking/voice-callback.service.ts) mapDbTaskRow | null due_at仍投影1970，影響Ops顯示/SLA | C11 |

這三項是本輪固定dev的只讀源碼確認；沒有冒稱本回合重跑PG。#3984既有正式回歸與expected-fail可以重用，修復後要在正式caller取得正負結果。

## 5. 廢碼、重複流程與原43項的真實狀態

**#3984尚未合併。** 本輪dev仍有六個待刪factory和語言heuristic。原12/15的146 pass/3 todo及淨刪行數屬當時1680265…候選，不是最新afd2d187…的本回合測試證據；後續開發者已將文檔擴成43項並改為部分expected-fail與todo，必須保留。最新candidate CI綠代表可以沿原review處理，不代表刪除已在dev。

| 類型 | 已確認的界線 | 接續 |
| --- | --- | --- |
| 六個孤立factory、heuristic、Channel/Fleet複製內容 | 既有#3984已做選擇性刪除候選 | 收斂原PR，不另做相同刪碼 |
| embedded confirmation/state factories | 仍有confirm/state/replay/no-pbx/DBQA有價值測試caller | 先遷到正式service，再刪工廠；保留正式mapOperationReceiptRow |
| 舊worker composition/POST sessions/WS | fixture-only組合仍可執行；strict會拒絕，不是已證明兩套production同時運行 | 按symbol拆除舊組合；保留native factory、admission、recording、drain |
| passenger-web/concierge/tenant retired shells | workspace/CI/playwright仍有入口及有效map/auth/lifecycle/idempotency測試 | 先遷移，再取消可執行殼；保留退役404與README |
| 不同角色前端與Phase2介面 | 角色分工、權威provider邊界不等於廢碼 | 依正式caller與原規格判斷，不能一律刪掉 |

證據入口：[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)、[43份詳細規格](https://github.com/ajoe734/drts-fleet-platform/blob/afd2d1879fbc5d1f44a6ff419ca62d198026dab6/docs/03-runbooks/project-remediation-work-items-20261215.md)、本輪JSON的source hashes。C13清楚列重用/刪除界線；V15–V18是後續開發者finding，C12要求對新整合候選逐項核實與回覆，不冒稱本輪已動態複驗全部。

## 6. 非語音平台與全專案結案

本次最深的新增核對集中在上述語音、GitHub交付與Supervisor接續，不冒稱重新執行所有平台。原P01–P10全部保留於新映射：企業/Partner旅程、Driver設定與營運指示、Fleet指標、退休殼、Native真機、PSP、Forwarder、Agency、PDF/push/mail、AV/ROC/Recorder。C15沿原詳細規格繼續，C13接P03/P04。

#4047最新CI成功應由原reviewer審查，不需重寫同功能；真機/正式provider/實際部署仍按各原gate。不同P項可平行，語音缺口不是全部平台的共同阻塞。共用domain、contracts、worker入口、migration、CI各維持單一writer，葉節點可多agent工作。

## 7. 本次驗證的範圍與Supervisor交接

本報告由ChatGPT直接及委派只讀複核完成：固定dev原碼、11個PR快照、精確head的CI、指定失敗與PG raw logs、最新full-booking artifact及hash、Supervisor命令與candidate lifecycle。沒有啟動產品server/PG/PBX/Docker/browser、沒有重新執行付費provider、沒有聲稱部署完成。

**文件上GitHub不等於Supervisor已派工。** 本回合沒有現場active board或dispatch收據；[接續文件第1節](../03-runbooks/project-supervisor-continuation-20261216.md#1-supervisor-第一個動作採納並讀回)要求真正Supervisor讀原卡、用既有metadata transaction採納、show讀回並回填收據。現有GitHub bus沒有文件自動匯入/assign命令。這份補充不建立第二套入口。

開發單位如不同意，依[接續文件第5節](../03-runbooks/project-supervisor-continuation-20261216.md#5-回覆交審與結案)提交原finding、完整SHA、正式caller、重現與反證；可用[目前書面回饋模板](project-progress-feedback-20261220.md)。不需另開數字分類器、永久相容路徑或新任務看板。
