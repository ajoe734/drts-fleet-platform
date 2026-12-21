# DRTS 開發進度與修正驗證報告 — 2026-12-20

**結論：已合併的修正明顯前進，但仍缺修正後完整叫車的同版成功證據，部分正式功能缺口也仍在。下一步應集中在既有候選整合、實際音訊重驗及已確認缺口，不能重做已合併修正，也不能以核對器或一般 CI 綠燈宣稱整個系統完成。**

- 驗證者：**ChatGPT**；由主代理整合、三個只讀子代理分查實測證據、合併/CI及源碼，主代理再交叉核對。
- 固定程式基準：[dev `f12a8eeb5145f63aaeb405e3b38edc14b44957c8`](https://github.com/ajoe734/drts-fleet-platform/commit/f12a8eeb5145f63aaeb405e3b38edc14b44957c8)，該commit時間為2026-12-20 23:15:05 Asia/Taipei。PR狀態與run是本輪各次讀回快照，非持續更新看板。
- 本版更新同一 [PR #4072](https://github.com/ajoe734/drts-fleet-platform/pull/4072)，取代12/16版作目前執行入口；歷史證據保留，不重寫成當前成績。
- [可任務化修正規格](../03-runbooks/project-supervisor-continuation-20261220.md)、[16項/43映射 JSON](../03-runbooks/project-supervisor-continuation-20261220.json)、[固定版本證據 JSON](evidence/project-progress-verification-20261220.json)、[團隊回饋模板](project-progress-feedback-20261220.md)。
- 本次是源碼、GitHub metadata、原始CI紀錄和既有artifact的覆核；沒有新執行產品/PG/PBX/付費provider、部署或runtime派工。

## 1. 必須更正的舊進度判斷

| 項目 | 本輪核實 | 現在怎麼接續 |
| --- | --- | --- |
| 旅程task_ref綁定 | [#4070](https://github.com/ajoe734/drts-fleet-platform/pull/4070)已合併；最新候選PG16檔269案、task-binding14案、零skip | 不再沿用舊244/1；C02驗恢復投影，C04吸收修正版整通重驗 |
| 自然語音錄音同意 | [#4071](https://github.com/ajoe734/drts-fleet-platform/pull/4071) Worker及[#4074](https://github.com/ajoe734/drts-fleet-platform/pull/4074) API都合併；後者錄音33案、同批R03 255案通過 | 不再稱API只收DTMF或雙undefined正向；C03補PBX實際ACK/音訊旅程 |
| Gemini確認競態 | [#4080](https://github.com/ajoe734/drts-fleet-platform/pull/4080)已合併，保護隔離確認不被主對話搶先confirm取消 | 舊full-booking失敗早於此修正；C04原候選吸收後重跑 |
| 轉人工入列原子性 | [#4086](https://github.com/ajoe734/drts-fleet-platform/pull/4086)重做[#4034](https://github.com/ajoe734/drts-fleet-platform/pull/4034)已合併；handoff12案、同批281案通過 | 舊migration allocation失敗是歷史候選；C08做實際席位接手 |
| 舊工具工廠 | [#4075](https://github.com/ajoe734/drts-fleet-platform/pull/4075)已刪13個test-only factories並遷移測試 | [#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)逐檔對帳餘項；C13保留有效DBQA primitive，再清legacy及退休殼 |
| Asterisk / dispatch / 報表 / offline | [#4057](https://github.com/ajoe734/drts-fleet-platform/pull/4057)、[#4143](https://github.com/ajoe734/drts-fleet-platform/pull/4143)、[#4149](https://github.com/ajoe734/drts-fleet-platform/pull/4149)、[#4150](https://github.com/ajoe734/drts-fleet-platform/pull/4150)、[#4155](https://github.com/ajoe734/drts-fleet-platform/pull/4155)已合併 | 重用模組，接實際媒體/業務證據；不將離線核對器當真通話 |
| Driver / live-ops | [#4047](https://github.com/ajoe734/drts-fleet-platform/pull/4047) Driver Ops、[#4157](https://github.com/ajoe734/drts-fleet-platform/pull/4157)測試時序與[#4159](https://github.com/ajoe734/drts-fleet-platform/pull/4159)同base證據檢查已合併 | 真裝置、實際營運及部署結果仍按母卡驗收 |

### 1.1 實際讀過的PG結果及版本邊界

| PR | 真正測試checkout（PR test-merge） | 已讀原始job結果 |
| --- | --- | --- |
| [#4070](https://github.com/ajoe734/drts-fleet-platform/pull/4070) | `937991f83fbee8c2f843891466693c9fb30c1346` | [153972340126](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49893832913/job/153972340126)：16檔／269通過，零skip；焦點14案 |
| [#4074](https://github.com/ajoe734/drts-fleet-platform/pull/4074) | `14416148418a3803fce6eb971b4f44a98a56bf28` | [153462567080](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49809153373/job/153462567080)：15檔／255通過，零skip；焦點33案 |
| [#4086](https://github.com/ajoe734/drts-fleet-platform/pull/4086) | `cf9002030a389d1c860855e6af70e93381cfc138` | [154142109424](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50005304272/job/154142109424)：17檔／281通過，零skip；焦點12案 |

這三筆是已讀既有紀錄，並非ChatGPT本輪重新跑測試；各自candidate、checkout及merge SHA在證據JSON分欄。不能將269/255/281加總成獨立使用者情境數，也不能移記到最新f12a整合候選。

## 2. 完整叫車：已到確認階段，修正後重驗尚缺

目前原[#4054](https://github.com/ajoe734/drts-fleet-platform/pull/4054)候選為`4fc871a1e3c40bbefd21b188d0788f83d5dda277`。同head一般CI [49964927732](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49964927732)與integration [49964927717](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49964927717)成功，但真正完整叫車[49964927767](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49964927767)失敗；本輪實際讀取job154008892142並下載[artifact17077595268](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49964927767/artifacts/17077595268)中的receipt。

| 實測項目 | B01建單 | B01-reject拒絕 |
| --- | --- | --- |
| 耗時 | 166,441 ms | 156,185 ms |
| 提案 | 最終prepare_booking=ok；首次錯誤後已恢復 | prepare_booking=ok |
| 摘要 | present_confirmation=ok，readback HTTP201，播放marker1 | 同左 |
| caller最後分支 | confirm | reject |
| 最後確認 | CONFIRMATION_SOURCE_AMBIGUOUS | CONFIRMATION_SOURCE_AMBIGUOUS |
| 結束狀態 | awaiting_answer、decision=null | awaiting_answer、decision=null |
| 業務效果 | orders/dispatch/tasks/assignments/jobs/receipts/consumed全0 | 全0 |
| 正式判定 | failed | failed；零寫入不等於完成拒絕 |

**這證明真provider已連到正式API及隔離PG，不能再說只是互不相連的元件。** 但media_path仍是ARI loopback、Geo是隔離fixture，不能冒充真Asterisk或真人混語驗收。兩通皆api_sha_match=true、connections=1、collector_errors=0；局部failures=[]不改變passed=false。

這次實測在12/17，早於12/20合併的[#4080](https://github.com/ajoe734/drts-fleet-platform/pull/4080)（merge `c8be4bc11200702c1977df69327b6cf7033238fd`）。[正式修正及驗證說明](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/tests/unit/voice-gemini-confirmation-preempt-20261217/README.md)已把主對話搶先確認與隔離判斷競態納入。正確工作是C04讓原候選吸收修正後重跑，不把舊失敗當成目前dev仍有同一未修問題。

receipt SHA256：`2b3e53468f283c10bda2d7f64560a1b0dd6dd1078a51e29bd1719a2b25ebf538`。摘要及ZIP hash存證據JSON；原artifact標示2026-12-24到期，需沿既有受控儲存保留原件。本輪歷史估計US$0.315609、累計US$1.124826，僅為既有receipt計量，並非新預算或本次支出。

## 3. 目前源碼仍確認的缺口與清理界線

| 工作 | 固定源碼證據 | 要交付的修正或驗證 |
| --- | --- | --- |
| C09 查單 | [handleListBookings](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1630)忽略_args，契約仍有from/to/status/hint | 在已授權集合內實作日期/狀態/指代與穩定排序；補正式gateway/PG，而非重建舊factory |
| C10 驗證通道 | [beginIdentityVerification](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1086)四method共用phone OTP；[OTP service](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts#L232)實際sms.sendOtp | 可用方法、真交付與challenge/grant一致；補市話可用程序，不默默把voice標籤當SMS成功 |
| C11 回撥期限 | [mapDbTaskRow](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/apps/api/src/modules/voice-booking/voice-callback.service.ts#L1481)把null due_at投影成1970 | 正式contract/API/PG/兩頁/SLA保留未指定；#4164只是證據核對器，產品修正另由原CALLBACK卡完成 |
| C02 恢復投影待驗 | [recordLocation](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/apps/voice-media-worker/src/server/native-provider-recovery.ts#L468)省略task_ref時仍有prior/issued限制 | 測第二地點、重搜與斷線恢復；目前是精確靜態疑點，不是已證明整通失敗根因 |
| C13 legacy與退休殼 | [server](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/apps/voice-media-worker/src/server.ts)及[composition](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts)仍有fixture-only組裝；三個retired app仍有scripts/CI | callers→移有效測試→刪無用入口。strict拒絕不代表有第二套live引擎，也不表示可整檔刪native factory |

[清理依據](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/docs/03-runbooks/voice-customer-service-cleanup-evidence.md)與22個原始源碼樣本及追加核對來源的blob/SHA256收於證據JSON。`createVoiceStatePersistencePort`仍有state及DBQA caller；正式receipt mapper、native duplex factory與退休host404保護要保留。#4075移除舊查單factory的過濾測試，不等於C09功能已完成。

V15–V18的產品轉人工建議、確認後payload一致性、缺資格改單、確認時訂單終態競態，沿C12逐項重驗。本輪不假稱已動態重現全部四項，也不因總測試通過就刪掉它們。

## 4. 候選與CI應如何接續

| 候選／工作 | 本輪讀到的狀態 | Supervisor動作 |
| --- | --- | --- |
| [#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)、[#4118](https://github.com/ajoe734/drts-fleet-platform/pull/4118)、[#4104](https://github.com/ajoe734/drts-fleet-platform/pull/4104) rebook | #3887 CI成功未合併；後兩項integration失敗 | 原三條卡收斂，先定位各job，不另造rebook流程 |
| [#4164](https://github.com/ajoe734/drts-fleet-platform/pull/4164) callback證據 | 最新`611aeecf1bd7d6f710417c2df0af7e0b53d36fa1`，只改兩個核對器檔；本輪新CI排隊 | 與C11產品修正分開交付，不能將合成360案作者結果當真callback已修 |
| [#4146](https://github.com/ajoe734/drts-fleet-platform/pull/4146)、[#4152](https://github.com/ajoe734/drts-fleet-platform/pull/4152)、[#4120](https://github.com/ajoe734/drts-fleet-platform/pull/4120)媒體/環境 | 既有後續候選，部分CI尚未成功 | 沿C05原卡處理，不把已合併#4057再列缺runtime |
| [#4165](https://github.com/ajoe734/drts-fleet-platform/pull/4165) fault、[#4162](https://github.com/ajoe734/drts-fleet-platform/pull/4162) offline、[#4163](https://github.com/ajoe734/drts-fleet-platform/pull/4163) report | 現有候選仍在review/CI鏈 | 接回唯一harness/report，不增加新case ledger |
| [#4136](https://github.com/ajoe734/drts-fleet-platform/pull/4136)、[#4167](https://github.com/ajoe734/drts-fleet-platform/pull/4167) Driver | 既有裝置證據/推播候選 | 沿C15核同候選及真機；本輪未讀到全部母卡驗收 |

### 4.1 已定位的CI失敗，不能錯誤歸因

- #4118：[50603587181](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50603587181) / job156148821635，Partner localization路由JSON解析失敗；不能直接說是rebook交易壞掉。
- #4104：[50593968085](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50593968085) / job156118691218，Driver/Forwarder monotonicity案例的relayDriverAccept收到非broadcasted狀態；需原owner定位實際原因。
- #4152：[50629971306](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50629971306) / job156229941376，歷史訂單授權歸屬assertion差異；不是已證明Asterisk掛斷檢查失敗。

### 4.2 D2綠燈但沒有實際provider的案例

[50642240561](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50642240561)顯示success，但本輪實讀job156264819500：dry_run=true、planned provider sessions=0、gcloud deploy的--set-secrets參數語法錯誤、execution空白。[#4166](https://github.com/ajoe734/drts-fleet-platform/pull/4166)正在修secret_mounts解析。這不應描述成已跑D2、缺IAM，或已通過Job往返；C06要先取得真正預檢收據，再按原授權取得live結果。

## 5. 語言、位置與全平台仍保留的驗收

源碼中的[canonical cases-86](https://github.com/ajoe734/drts-fleet-platform/blob/f12a8eeb5145f63aaeb405e3b38edc14b44957c8/tests/fixtures/voice-customer-service/cases-86.json)實際有86案，77案含D2義務；其餘9案維持原D1/D3/D4。這是範圍分母，不是通過率。維持「1條完整閉環→10 smoke→原分層矩陣」；不另改里程碑或把所有案硬塞成SIP。

- 國台語同句/跨句混說、口音、長者與噪音須有真實分層音訊和獨立語意評分；合成音檔可驗技術路徑，不能代替真人品質。
- 路口/便當店旁/對面等描述需自然澄清城市、路口、地標候選、哪一側及可停靠位置；LLM持續理解並選Geo/booking工具，不要求按數字選意圖，不憑模糊線索硬建單。
- 普通預約/改單/取消先走自助正式工具。request_handoff是LLM可明確選用的工具，客戶要求或模型判斷需協助時轉接；人工接手、排隊撤回及callback要有真PBX/席位證據。
- P01–P10維持企業、Partner、Driver、Native、PSP、Forwarder、Agency、輸出/通知及AV/ROC/Recorder責任。已合併核對器或模擬不能替代真裝置、外部回執及實車證據。P10舊規格未列task ID，必須現場核原卡，不猜派工。

另讀到main已為`5dc60feff7d3b0c087433b3a985906cf35c091de`，publish/v2026.12.20.0有自己的候選`06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`與[50640253375](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50640253375)。這些版本與本報告dev基準分開；本輪沒有GCP runtime服務/image/migration讀回，不能宣稱最新修正已部署或發布驗收完成。

## 6. 本次文件修正與驗證責任

上一份#4072的[49799509426](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49799509426)在Canonical consistency job153427685710失敗，原因是4處missing cited paths：候選專屬workflow/README被當成本地來源，以及尚未建立的feedback文件被引用。本次修正成固定SHA的候選來源連結，實際建立明確待填的回饋模板；不修改或跳過gate。

本次只更新文件。內容核對包括固定來源、PR替代關係、實際PG/叫車receipt、43原索引與16項雙向映射、文件引用及既有canonical/classification/generated-file/commit檢查；結果寫於證據JSON。沒有為文件變更新增模仿內容的產品測試。

## 7. 交還Supervisor的具體交付

1. C01先對回現行/歸檔原卡並讀回；本文件只提供可執行規格，沒有假稱已派出worker。
2. C04吸收已合併確認修正，完成B01正向與真正reject；C05/C06並行做真Asterisk及D2/fault，保留同通與同版本證據。
3. C09/C10/C11完成正式產品缺口；C07/C12收斂現有候選及逐項finding，避免讓證據核對器代替產品修正。
4. C13對帳清理，先保留/遷移有效caller和測試，再刪廢碼；C14/C15並行補語意與全平台驗收。
5. C16沿現有報表、candidate lifecycle及M0–M5交付。不同意本報告的項目填[書面反證](project-progress-feedback-20261220.md)，附完整SHA、正式caller、命令/退出碼與artifact，不能只回「已完成」。

**狀態界線：文件已可供review與採納，不等於修正已執行、Supervisor已採納、完整驗收通過或已部署。** 真正採納/派工收據由有權存取現場控制面的原Supervisor回填。
