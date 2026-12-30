# 持續對話式 LLM 語音客服：目前開發進度與第三輪複驗 R03

- 驗證編號：**VOICE-LLM-VERIFY-20261209-R03**。這是查核文件編號，沿用原 VOICE-LLM-REDESIGN-20261207 與 VCS 任務，不新增任務生命週期。
- 驗證者：**ChatGPT（OpenAI，本次對話主審）**。native／domain／delivery 三線平行讀取，主審複讀關鍵 caller、CI／部署原始 log，並重跑本輪有限診斷。
- 查核日期：2026-12-09（Asia/Taipei）；遠端狀態最後覆核：**2026-12-09 21:10:58**。
- 深入查核固定來源：**f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5**（19:41:51）；發布前最新 dev 已推進至 **4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5**（#3692，21:03:16 合併）。本輪另逐檔核對這8檔增量；下文source links固定f0，增量另固定4f2，不把f0的probe冒稱4f2完整驗收。
- 前輪：[R02 完整報告](voice-llm-redesign-progress-reverification-20261208-r02.md)；前輪最新 dev 為 fd1c40e9c56d534b9ba2c860fcae99f939cc51b3。
- 使用者交辦：查清目前是否依規劃開發、還缺什麼；將 ChatGPT 驗證放回 GitHub，讓團隊沿原任務修正，有異議則提交版本化文件與反證。

## 1. 判定：方向仍符合規劃，修復進展明確，正式服務還不能判為完成

本輪看到的是**多個元件及先前缺陷已交付、真 PostgreSQL 驗證已執行，但正式來電的關鍵整合仍有缺口，真語音／電話／真人混語驗收尚未完成**。不能再把 R02 四個已消除的 domain 診斷、F07 舊 lease 問題或「沒有 F2／DBQA 沒實跑」當成目前狀況；也不能因 PR 合併、模組測試或 task done 就宣稱整通電話已可用。

原要求的持續對話 LLM、工具自主選擇、明確 request_handoff、同通多工作、保留可用領域服務並清理舊分類器方向都有保留。**沒有證據顯示正式主架構又改回數字選單或傳統意圖分類器。**目前真正阻礙是：主啟動未組出確認播放能力、確認輸入證據未完整接合、歷史資源授權、建單派車、跨層交易、回撥對象、變更／取消的提交條件，以及真電話與混語／位置的實證。

本次判斷針對先前規劃的 AI 語音派車／客服範圍。最新 dev 的 driver 國英語 UI 與 passenger rehearsal 改動是專案其他進展，不能換算成國台語電話客服驗收完成。

## 2. 版本、部署與候選必須分開

| 層級 | 本輪核對的版本／證據 | 可支持的結論 |
| --- | --- | --- |
| 深入查核基準 | f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5；[#3691](https://github.com/ajoe734/drts-fleet-platform/pull/3691) | 完整caller審查與有限probe的固定來源 |
| 發布前最新 dev | 4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5；[#3692](https://github.com/ajoe734/drts-fleet-platform/pull/3692) 於21:03:16合併 | 已另核對8檔增量，與先前審過的73a34候選相同；核心剩餘缺口未因此消失 |
| 文件指定 F2 | 7d9ce081a90d29c5b3683b668270a64cee49ed98；[候選 manifest](voice-customer-service-release-candidate.md) | 已有實值，不再是未選 F；不等於每個後續部署都是同版 |
| F2 的 DBQA 測試／文件增量 | #3688 head 0831d52db54b3509f71f9bd084944bf42933e2d2；CI checkout b7c4698fa877facc6e85df415d5e8ed342e71a72；merge 5056634db60ea6c0bb3e7d5a14dcf9ad19aac359 | F2 至 merge 的 apps/packages/infra 差異為 0；可保留 F2 產品基線的 DBQA 信用，不混稱 checkout SHA |
| 最近可見部署來源 | 1d5d388ed7948cd9e50d0e9e3d63af2310b9d160；[run 48286809903](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48286809903) | 部署 log 顯示 API 00354-6rs、worker 00008-dfq 成功服務；此處不是另查 Cloud Run 即時狀態 |
| 新 provider 交付 | [#3692](https://github.com/ajoe734/drts-fleet-platform/pull/3692)，受測head 73a34adee9bab087fc5d2dcb931a6ddf21ab7aa8，merge4f2bae | CI48300574689與integration48300574931均success；新部署[48308100487](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48308100487)最後查核queued，尚無完成或native啟用結果 |
| 治理／RAG／SMS 整合候選 | [#3667](https://github.com/ajoe734/drts-fleet-platform/pull/3667)，head c752a1ae9efa860a7e8fcc12cfd09ad9c7093904 | 仍 open，舊 integration failure 未取得新通過；部分 transport 範圍與後續交付重疊 |
| ChatGPT 驗證交付 | 沿用 [PR #3675](https://github.com/ajoe734/drts-fleet-platform/pull/3675) | 保留 R01/R02 與開發者合併的更新，再加入 R03；PR 存在不等於已進 dev |

F2 至目前部署已有 2 個 apps 檔案差異，至f0查核基準有60個apps檔案差異（主要包括driver UI）；最新4f2又合入#3692的8檔增量，直接修改語音組裝與部署旗標。Supervisor 應更新候選／配置／部署 manifest，或依既有規則明確記錄範圍同一性與需重驗項目；不能將所有 SHA 統稱 F2，也不應抹去已有效實跑的 DBQA。

## 3. 本輪確實完成的進展

### 3.1 新交付已合併

[#3673 CALLBACK](https://github.com/ajoe734/drts-fleet-platform/pull/3673)、[#3674 ORDERCORE](https://github.com/ajoe734/drts-fleet-platform/pull/3674)、[#3671 CASE](https://github.com/ajoe734/drts-fleet-platform/pull/3671)、[#3678 R02 domain fixes](https://github.com/ajoe734/drts-fleet-platform/pull/3678)、[#3682 REFUND](https://github.com/ajoe734/drts-fleet-platform/pull/3682)、[#3681 CHANGE](https://github.com/ajoe734/drts-fleet-platform/pull/3681)、[#3680 BOOK](https://github.com/ajoe734/drts-fleet-platform/pull/3680)、[#3684 COMPOSE](https://github.com/ajoe734/drts-fleet-platform/pull/3684)、[#3686](https://github.com/ajoe734/drts-fleet-platform/pull/3686)／[#3687 CLEANUP](https://github.com/ajoe734/drts-fleet-platform/pull/3687)、[#3668 F07](https://github.com/ajoe734/drts-fleet-platform/pull/3668)、[#3669 F02](https://github.com/ajoe734/drts-fleet-platform/pull/3669)、[#3685 F11](https://github.com/ajoe734/drts-fleet-platform/pull/3685) 與 [#3688 F2／DBQA](https://github.com/ajoe734/drts-fleet-platform/pull/3688) 均已進 dev。這些是實際交付，以下另外檢查它們是否足以關閉正式行為缺口。

發布前新增：**#3692已於21:03:16合併**，merge4f2bae的8個changed-file blob與受審head73a34逐一相同。新main的[renderer/player](https://github.com/ajoe734/drts-fleet-platform/blob/4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5/apps/voice-media-worker/src/server.ts#L425-L469)仍依賴舊false capability，[readiness](https://github.com/ajoe734/drts-fleet-platform/blob/4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5/apps/voice-media-worker/src/server.ts#L623-L647)仍未驗player；API domain/confirmation、自然錄音同意及Geo/language未在這8檔內改動。故保留本報告剩餘finding，但給予已merge的進展信用。

#3679 是團隊說明已被上述分項 PR 覆蓋後關閉，不能當成修復被放棄。#3668、#3669 最後 head 的 CI 已通過，R02 當時候選的型別錯誤不再適用。

### 3.2 已消除的精確缺陷

| 項目 | 本輪 source 證據與修復範圍 |
| --- | --- |
| OTP 寄送／跨 request | 正式 ports 已呼叫 OTP request/verify；challenge 與可回復聯絡電話走加密持久事件，不再只有每 request 的 Map。[source][otp] |
| recovered receipt 再次 effect | 回復到 receipt 直接回原結果；effect 拒絕會 throw 使外層 confirmation rollback，移除事後再執行 fallback。[source][confirm-effect] |
| 取消讀取失敗仍繼續 | reader 缺失、查單拋錯與找不到單都先拒絕；不能再用 R02 的 fail-open 結果描述現在。[source][cancel] |
| 退款政策撤除仍用舊額度 | 現行 policy 缺失／非有限數改為 0；prepare 已先驗 refund_access 再查 eligibility；commit 重新驗 grant／額度。[prepare][refund-prepare]、[commit][refund] |
| 預約時間／基本區域 | canonical reservationWindowStart/End 已寫入；service-area evaluator 缺失會拒絕。這不等於全部產品資格已驗。[source][booking] |
| 回撥巢狀 transaction | 正式 caller 傳外層 executor，callback service 以 SAVEPOINT 重用。此精確修復成立；聯絡對象綁定另見 F08。[source][callback-savepoint] |
| 人工接手 lease | worker 使用 takeover 的新 epoch/version/attempt，重綁 gateway reservation、刷新 token/recovery，後續 completion/activation 使用更新值。[source][handoff] |
| 確認回讀部分接線 | 新 readback-completed endpoint、source refs、PBX playback fence／awaitPlaybackBoundary、插話取消已落碼；舊「完全無 caller／只送到 wire」說法過時。[source][readback] |
| CASE／UI | CASE ownership、await、稽核與穩定 commandIdentity 均有正式 caller；F12 多資源 API reader/writer/UI 修復保留。[CASE][case]、[UI][ui] |

## 4. F01–F14 最新判讀

表中「已修」限定列出的缺陷，並非代替原 task done、reviewer approve 或完整服務驗收。

| Finding | R03 已確認進展 | 仍須完成／本輪判定 |
| --- | --- | --- |
| F01 正式 native 入口 | runtime hosted access／factory 已進 main；native readiness 不再單純取舊 ASR 值 | 真 provider 啟用與完整能力 readiness 尚待證；F02 顯示 readiness 仍可漏掉 player |
| F02 自然確認 | 回讀 endpoint、PBX boundary、來源 refs 與取消保護已接 | 標準 main 仍無可用 renderer/player；乘客 utterance evidence 未與正式確認 caller 接合 |
| F03 工具排程 | priorReads／prevTail 修正保留，沒有回復舊相互等待 | R02 七情境只作歷史證據；真 provider 跨 response／timeout／重連旅程待驗 |
| F04 身分／歷史訂單 | OTP 真 request/verify、durable challenge／contact 已修 | 新來電 OTP 成功仍無歷史資源 refs，list_bookings 可能再要求驗證 |
| F05 建單／預約 | canonical 預約欄位、區域 fail-closed 已修 | 硬組 qualification、沒有完整產品資格；正式 tool 建單未接派車／通知／稽核 outbox |
| F06 確認／副作用／收據 | replay 不再 effect、拒絕使確認回滾 | create/change/cancel 及 intent/link 尚未共用確認 transaction；不能宣稱完整 exactly-once 已證明 |
| F07 人工接手 | 新 lease／capability／attempt／gateway reservation 正式重綁已修 | 真線路、真人席位雙向音訊與恢復仍待驗；不重開已修 code finding |
| F08 回撥 | durable savepoint／外層 tx 已修 | 首次 contact consent 未綁定；既有 A 改 B 可能讀回 B、實際回 A |
| F09 修改／取消 | change 有 locked CAS；預約欄位已落；cancel read failure 拒絕 | 修改未重新做完整資格；取消確認版本／費用未帶入 locked commit |
| F10 客服案件 | ownership／等待持久化／stable commandIdentity 已接 | 原具體問題已修；共通 F06 與完整案件旅程待驗，沒有據此新增獨立 CASE 漏洞 |
| F11 退款 | grant-before-disclosure、policy fail-closed、既有 PSP journal/readback 保留 | 全額受政策退款與部分退款送審分開；正式語音至 PSP/receipt 旅程待證。[PSP][psp-refund] |
| F12 多工作工作台 | 多訂單／案件的 API 與 UI 仍有正式接線 | 同通多單＋案件＋人工接手的整段驗收與上游權威 receipt 待證 |
| F13 模糊地點 | 描述／關係條件保留，無證據會 needs_input；Google 基本 smoke 通過 | 真 Google producer 未提供 consumer 所需關係／入口／可停靠／無障礙 metadata |
| F14 國台語混語 | 分層語料、holdout、理解與輸出分評規格存在 | repo 仍記 0 份真人音訊；最低 130 是規劃樣本數，尚不能宣稱混語能力通過 |

## 5. 優先修正的正式流程與最低回歸

### 5.1 F02：標準啟動仍無 confirmation player

正式 main 的 nativeBookingWavRenderer 來自 options；CLI 無注入。fallback 呼叫 createRuntimeConfirmationWavRenderer，但傳入的是 composeVoiceMediaProviders 永遠回傳 false 的 productionCapable；helper 收到 false 就回 undefined，native bridge 因而沒有 playConfirmationReadback。新的 computeVoiceRuntimeReadiness 只看 native route/factory/PBX/API，沒有把確認 player 納入。[main][main]、[provider return][legacy-cap]、[renderer helper][readback]

本輪直接 import 三個 production helpers 的有限診斷，在 production/dev、production/prod 與 sandbox 三組均觀察到 **rendererPresent=false；readinessProductionCapable=true**。後者的 native factory/PBX/API 是明確假設 true 的輸入，不是線上健康宣告。主審獨立重跑結果完全一致；腳本與 JSON 見第 10 節。

最低修正是讓正式 CLI 能組出受控的權威回讀 player，並讓 readiness 真正要求這個能力；不應假造舊 provider 的 productionCapable，也不需要把主架構改回 ASR→LLM→TTS。

此外，回讀完成只證明輸出播放完成。正式 VoiceConfirmationService 現有 owner/lease/purpose、awaiting_answer、非空 source refs、input epoch 防護；但沒有把 refs 解成可信 utterance record 去比「讀回之後才說話」、echo 與 caller leg。新 CONFIRM port 有較完整 gate，但正式 domain caller 仍走舊 service。最近八筆 refs 沒有在回讀後重設，不能由「非空」推定本次同意有效。[正式 guard][confirm-guard]、[新 evidence gate][new-evidence]、[worker refs][worker-refs]

必要回歸：標準 CLI 組裝；真播放完成；讀回前的舊「好」／echo 不得同意新 proposal；讀回後有效同意可執行；插話改址使舊確認失效。這些都須走正式 caller，不能只注入現成 player 或成功 evidence fixture。

### 5.2 F04：OTP 成功後，歷史訂單仍未由權威身分解析

begin 將 challenge.resourceRefs 設為當下 context.authorizedOrderIds，complete 複製到 grant.allowedResourceRefs。authorization 合併本通 receipts/links 與 grant 已列資源，沒有依剛驗證的乘客／代理身分找出歷史訂單。因此「新來電、已有歷史單、本通沒有單」會得到空 refs；list_bookings 仍回 needs_identity。這是資源解析缺口，並非 OTP 再次失效。[OTP/resource refs][otp]、[authorization][auth-resources]、[list_bookings][list-bookings]

最低回歸：建立實際歷史單→全新 voice session→OTP→查單→合法改／取消；另驗代訂者與乘客、跨租戶與 callback-only grant 不能跨用。應重用現有 identity/ownership resolver，不能僅把 accountVerified=true 當歷史資源授權。

### 5.3 F05／F09：完整資格與派車尚未連到正式工具效果

正式建單在 ports 跑 area evaluator 後，自行組 scopeVersion=1、ordinary_taxi 的 qualification；準備階段未走 drafts.qualify 的現行 active scope、runtime mapping、active product/profile 與 scope/session freshness。createVoiceOrder 仍會驗既有 snapshot 有效期、產品／模式形狀、service area 與 requirements，這些防護應保留，但不能替代現行資格解析。它另開 transaction 插入訂單、回寫 cache，caller 綁 intent/link 後即回 succeeded；這條路徑沒有既有 command runner 的 request_dispatch、notify_booking_result、publish_booking_audit outbox。[建單][booking]、[完整資格][qualification]、[既有snapshot防護][qualification-snapshot]、[createVoiceOrder][owned-create]、[runner/outbox][outbox]

因此目前可支持的是「有建單邏輯」，還不能當成「客人講完就完成派車閉環」。新 BOOK leaf 也直接呼叫 createVoiceOrder，單換 factory 名稱不能解決。應在多 action 規格下重用現有交易／派車能力，驗同通第二單，不照搬舊單通單單限制。

修改亦有 CAS 進展，但改點、人數／能力、即時↔預約後仍留舊 bookingQualification；pickup_point_ref 只在有限座標檢查後改 addressId，缺 server candidate 與資格重驗。[修改正式 effect][change]

最低回歸：同通兩筆建單各有派車 work item／收據；inactive product、範圍版本變更、位置過期或跨服務區要拒絕／重確認；改地址／人數／輪椅／時程後重新資格與派車。受控 PG／dispatch port 可先驗，不必把等真電話當成不修程式的理由。

### 5.4 F06：確認交易與領域 effect 尚未共用提交邊界

正式 confirmation.withTransaction 先鎖 session、消耗確認，再呼 onConfirmed(tx)。ports 雖接到 tx，createVoiceOrder、commitVoiceOrderMutation、cancelOwnedOrder 仍各開自己的 transaction；多處 bindIntentResource/upsertCallResourceLink 也沒傳 executor。因此可能領域操作已提交、外層確認後失敗，不能只以單獨 runner 的 crash matrix 宣稱正式 conversational tool 原子性成立。[confirmation/effect][confirm-effect]、[確認 transaction][confirm-tx]、[owned create][owned-create]、[owned change][owned-change]

operation reader 在無 command receipt 時可把 committed intent 投影為 succeeded，有助讀取但不等於 durable command receipt／一次執行證據。另 call_resource_link 外鍵指向 voice.session，外層 FOR UPDATE 與內層另一 connection 寫 link 有鎖等待風險；本輪未啟 PG，**只記靜態風險，沒有宣稱已重現 deadlock**。[operation projection][operation-projection]、[V0147 FK][fk]

最低回歸：真 respond_to_confirmation→真 domain effect，在 effect 提交後／link或receipt前／外層commit前後注入故障，檢查同 operation 不多做、不永久卡住、權威收據可回復。補到原 DBQA／ORDERCORE／CONFIRM 任務，不新增平行交易入口。

### 5.5 F08：回撥電話可能與客人確認的對象不同

prepare_callback 念 contact_ref B 的 maskedDestination；effect 也解出 B，卻沿用 session 現有 callbackRecipient revision/consent。service 最後會用 effective.callbackRecipient.phone 重新加密，覆蓋傳入電話。[prepare][callback-ports]、[effect對象綁定][callback-effect]、[service durable gate][callback-service]

兩個必驗情境：**首次回電**若沒既有 durable recipient consent，會被拒絕並映射成 IDENTITY_REQUIRED；**已有 A、改回 B**時可能讀回 B、卻以 A 的舊 revision/consent 寫入 A。這是依正式鏈判斷的可達靜態路徑，尚未做真人回撥重現。

最低修正：把本次 proposal 的 verified contact、角色／目的、revision 與這次 confirmation 的 consent 綁定並重驗，再建 callback；A→B 必須重新確認，不能沿用舊 A 的 consent。保留已修 SAVEPOINT 與 handoff replacement 交易工作。

### 5.6 F09：取消的確認版本／費用必須在 locked commit 再比對

ports 現在先讀單並比 expectedAggregateVersion／fee；但隨後只傳 orderId 和 reason 給 cancelOwnedOrder。後者另開 transaction 鎖最新訂單，會檢查一般取消狀態，卻未收到客人確認的版本／費用。兩次讀取之間若條件改變，缺少同一鎖內的確認值比對。[ports cancel][cancel]、[domain cancel][owned-cancel]

這不表示系統可取消任何不可取消狀態；一般 domain 防護仍在。缺的是「使用者確認的條件」與實際提交一致。最低回歸需在 preview→lock 之間插入訂單版本／費用變更，要求拒絕並重新確認。

### 5.7 自然錄音同意、國台語與模糊上車點

既有 PBX consent attachment、recording source/continuation 已接 main；但 createNaturalRecordingConsentRecorder 在 apps 只有定義、沒有 production caller。需將 speech_llm 自然語意同意接到可信輸入證據，不能以錄音儲存已有功能就結案。[自然錄音同意][recording]

Geo 現在會保留相對位置等條件，缺證據就 needs_input，這是正確進展。然而 Google candidate producer 的 metadata 仍只有 types/partialMatch，consumer 卻需要 verifiedRelations、verifiedFeatures、pickupPointOptions、curbsideStopAllowed、accessiblePickup 等。必須指定正式地圖／營運上車點資料來源，才可能完成「XX 與 YY 路交叉口便當店旁邊、不要過馬路」的閉環。基本 geocoding 成功不能替代這些條件。[Google producer][google-meta]、[consumer][geo-consumer]

真人語料仍為 0；最低 holdout 規劃為國語30、台語30、同句混語30、跨輪切語20、含英語店名20，合計130，並要求獨立說話者／腳本／錄音 session 隔離與至少兩名評分者。這是驗收要求，不是已測130段。[分層 corpus][corpus]

## 6. CI、真 DB、部署：已經驗到什麼

### 6.1 最近完整通過的 dev CI（f0查核基準）與 DBQA

[run 48294017370](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48294017370) 在 f0cc6fb 完成，overall success；完整 jobs 為 **24 success＋10 條件性 skipped**，不能說34項全部實跑。主審讀取 [integration job 148271484274](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48294017370/job/148271484274) 原始 log，確認：

| 實跑 suite | 結果 |
| --- | --- |
| PostgreSQL command/crash matrix | 15 passed，none skipped |
| unattended-voice PG race/fault | 32 passed，無 skip |
| VCS-COMPOSE hosted cutover | 3 passed，none skipped |
| 新 VCS-DBQA V0147 | **5 passed，none skipped** |
| API integration | 53 files／372 passed |
| PostgreSQL gates | 2 files／5 passed |
| V0147 migration | apply／ok |

最新 DBQA [artifact 16280795849](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48294017370/artifacts/16280795849) 已上傳；#3688 的 [job 148053860424](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48230547413/job/148053860424) 也實際5 passed／0 skipped，對應 [artifact 16248673968](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48230547413/artifacts/16248673968)。本次實讀 log 與上傳 metadata，沒有下載 zip 逐列重審，不冒充獨立 DB reviewer 簽核。[團隊回覆](https://github.com/ajoe734/drts-fleet-platform/pull/3688#issuecomment-7541272619) 明寫 ready for independent reviewer；已讀 PR reviews 為空，若另有簽核請提供連結。

### 6.2 五案是真 PG，但覆蓋範圍仍須精確

| VA | 實際能證明 | 不能據此延伸宣稱 |
| --- | --- | --- |
| A06 | 正式 migration／backfill／index cutover、多資源與 action unique | 第二單用 SQL 結構複製插入，未證正式 LLM 連續建兩單並派車 |
| R02 | 真 booking runner replay 去重；五類 effect 的 task/proposal persistence | 後者沒有各自執行五種 domain effect，非五種完整 exactly-once |
| R04 | runner COMMIT 後失回應，正式 get_operation_status 可查回 | 未證本輪 conversational effect 的獨立 transaction 崩潰回復 |
| R07 | confirmation callback 直接 throw 的回滾；runner insert前／commit後故障恢復 | callback 沒有真正執行 ports domain effects，未覆蓋 F06 跨層提交 |
| R08 | repository order/session CAS 擋舊版本、保留 receipt | 沒走正式 cancel expectedVersion／fee commit gate |

依據：[DBQA 原始測試][dbqa-tests]。COMPOSE 的3案同樣有真 PG 價值，但第二張同通訂單含結構化 SQL 建置，不能當成兩段真 LLM 預約旅程。這些限制要求補最少正式 consumer 覆蓋，並非否定測試已通過。[compose tests][compose-tests]

### 6.3 最近完成的部署：worker成功，當次native未啟用

新4f2部署[run48308100487](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48308100487)在本輪截點仍queued，不能提前判新旗標已啟用或provider已連線。以下是最近完成、已讀到配置結果的1d5d388部署。

[Deploy services job 148246476836](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48286809903/job/148246476836) 成功，12/09 19:08–19:09 Taiwan 顯示 API 00354-6rs、worker 00008-dfq 各服務100%流量。log 已有 VOICE_MEDIA_INTERNAL_KEY secret mount；不能再照舊盤點說 internal key absent。當次 VOICE_NATIVE_ROUTE_ENABLED 與 VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED 仍均 false。

當次 API 的 SMS verification 已 true，passenger genuine OTP 登入與 wheelchair consent OTP 步驟成功；這是 passenger app 證據，不是 voice OTP 完整旅程。Google Geocoding／Routes／Browser live smoke 通過。PSP_PROVIDER=fake、VOICE_BOOKING_RESULT_DELIVERY=simulation，故該次部署驗收不能當真 PSP 退款與正式通知證據。

整個部署 run 為 failure 的位置在 [operational acceptance job 148251475780](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48286809903/job/148251475780)：audit table 找不到 export_complaint_case_view，toBeVisible 等待逾時。這不是 worker build/deploy 失敗，也不是 R02 舊 consent 起始畫面問題。同 source 的 [前次 run 48240419791](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48240419791) 曾整體成功，仍應處理最新出現的不穩定／環境或產品原因。

未取得真 carrier/SIP、客服席位雙向音訊、同候選完整電話驗收包；不能由 repo 沒設定推論外部 PBX 絕不存在。本次未直接查 Cloud Run 即時環境，也未啟用任何旗標或部署。

## 7. 原33項工作與86案的目前證據映射

團隊在 [12/09 08:12 的回覆](https://github.com/ajoe734/drts-fleet-platform/pull/3675#issuecomment-7535529692) 報27/33 done、6項 W7 blocked。這是當時的團隊快照；此後已有#3688 DBQA，#3692也在本輪期間通過CI並合併。本次未讀到 live machine board，不代填最新 done 數，尤其不把27/33換算成上線完成率。

| 原 Task ID | 本輪交付／保留成果 | 還須閉合的證據或行為 |
| --- | --- | --- |
| VCS-REGISTER-001 | 登錄工作與團隊回覆存在 | live board 狀態由原 Supervisor 提供；本文件非另設任務板 |
| VCS-CONTRACT-001 | 19工具 registry／typed ports 已有 | 同一正式 caller 消費完整契約，尤其確認證據／effect |
| VCS-READINESS-001 | 舊盤點＋12/09 replay/readiness 有更新 | 同步最新 internal key、SMS、native flags、部署與候選時間片 |
| VCS-EVAL-001 | 86案規格、分層／holdout 與證據格式 | 真人音檔、獨立評分、正式執行 ledger |
| VCS-STATE-001 | durable state/CAS；真 PG5案有進展 | 正式 effect／receipt 與會話狀態共用邊界，F06 |
| VCS-AUTH-001 | 真 OTP／durable challenge 已修 | 歷史資源與代理授權解析、callback目的綁定；F04/F08 |
| VCS-CONFIRM-001 | #3669、readback endpoint、部分 guard 已合併 | 標準 player、可信 utterance、同 transaction effect；F02/F06 |
| VCS-ORDERCORE-001 | #3674準備／duplicate映射；既有runner/outbox可重用 | 正式多action資格／派車／receipt UoW；F05/F06/F09 |
| VCS-BOOK-001 | #3680、預約欄位與區域拒絕已修 | 完整scope/product資格、正式dispatch outbox及第二單 |
| VCS-QUERY-001 | #3670與既有dispatch／operation reader | 新來電歷史訂單、權威receipt投影；F04/F06 |
| VCS-CHANGE-001 | #3681、change CAS、cancel fail-closed | 修改再資格、取消版本／費用鎖內比較；F09 |
| VCS-CASE-001 | #3671、ownership／await／stable commandIdentity | 保留修復；共通receipt/crash與完整案件旅程 |
| VCS-REFUND-001 | #3682/#3685、grant/policy/journal修復 | 全額自動與部分送審分開收證；真PSP及共通receipt |
| VCS-HANDOFF-001 | #3668新lease／capability接手修復 | 真雙向接通、media ACK、busy/no-answer／恢復 |
| VCS-CALLBACK-001 | #3673、正式tx/SAVEPOINT修復 | 首次回電及A改B綁定一致、排隊取代；F08 |
| VCS-OPENAI-001 | 原生audio/tool session、transport已有 | 可信utterance接線與正式帳號真旅程；#3692已merge，真啟用待新部署證據 |
| VCS-GEMINI-001 | 原生session已存在；#3692新增Vertex token路徑 | #3692已merge；實際IAM/model/region及音訊工具往返待驗 |
| VCS-TRANSPORT-001 | 已有正式hosted runtime組裝 | #3667/#3692重疊責任收斂，單一配置；不可只加永久fallback |
| VCS-AUDIO-001 | scheduler、PBX fence/playback boundary已修 | 正式main確認播放器、插話／來源與真音訊 |
| VCS-GEO-001 | 條件保留且不足會needs_input，Google smoke成功 | 正式關係／入口／可停靠metadata與現地上車資格 |
| VCS-LANGUAGE-001 | 理解／輸出分離、語料規格 | 真人國語／台語／混語原音訊與各層結果 |
| VCS-RAG-001 | 乘客scope測試已有，#3667治理仍候選 | 正式同session引用／版本／權限；治理新增功能不可先算完成 |
| VCS-PBX-001 | #3668 lease及gateway rebind已接 | carrier/SIP/席位雙向音訊、activation與故障恢復 |
| VCS-RECORDING-001 | PBX consent/source/continuation保留 | speech_llm自然同意helper的正式caller與目的別證據 |
| VCS-UI-001 | F12真多資源API/UI已修 | 同通多單＋案件＋人工承接完整旅程 |
| VCS-COMPOSE-001 | #3684；PG3案通過，main/access有進展 | 第5節實際caller缺口，逐個功能契約對齊 |
| VCS-CLEANUP-001 | #3686/#3687、53項清單與F2 manifest存在 | cleanup語意宣告須對真caller，並更新凍結與舊狀態敘述 |
| VCS-DBQA-001 | 新5案真PG通過兩個已讀job | 獨立簽核、artifact／版本映射及正式effect缺口覆蓋 |
| VCS-INTEGRATION-001 | #3692新provider交付已merge、既有transport保留 | 同候選真provider／正式main的8案，不能以旗標可開替代 |
| VCS-JOURNEYQA-001 | 業務模組合併與D1 replay進展 | 38個L/B/C/S真語音旅程與領域副作用／收據 |
| VCS-TELEPHONY-001 | handoff/callback元件及D1 replay | 13個H/R09真電話／真人席位／媒體與恢復 |
| VCS-LANGGEOQA-001 | 五層130最低樣本規劃、Google smoke | 19個M/G案例、真人混語與模糊上車點證據 |
| VCS-RELEASE-001 | F/F2、已有API/worker部署 | A07/A08、完整86案映射、同候選/config/data、切換／恢復與限定試營運 |

六個 W7 直接分配85案：DBQA5＋INTEGRATION8＋JOURNEY38＋TELEPHONY13＋LANGGEO19＋RELEASE2；另 CLEANUP 的 VA-A03 一案，合計86。最新[五條 replay](voice-customer-service-dryrun-replay-and-readiness-20261209.md) 明確標 D1_replay_non_gating，應給預檢信用，但不解除真provider／真電話／真人語料等驗收。

## 8. 清理與候選整併是否符合「重用可用功能、維持單一入口」

[53項 cleanup evidence](../03-runbooks/voice-customer-service-cleanup-evidence.md) 已交付，具名 classifier／舊 policy/router symbols 的清除成立，不能再說完全沒盤點。但部分欄位依 owning task done／review結案，具名regex掃描也不能證明每個新 port 已被正式入口使用。正式 controller 仍 new VoiceDomainToolPorts；BOOK/CHANGE/REFUND/CALLBACK/AUTH/CONFIRM 新 factories 在 apps 只有定義，沒有正式caller。本報告不要求強制改類別名稱，而以第5節的具體語意差距退修。[正式 controller][controller]

舊 sessionComposer/coordinator 仍有保留路徑，strict posture 會拒絕不合條件的 legacy path；不能據此直接指控兩套引擎同時接客。應明訂 retained primitive／fixture 邊界，消除 F02 對舊 capability 的依賴，而非把能用的 PBX、授權、交易／outbox 全部重寫。

#3692 提供 Vertex metadata token 更新、Gemini connect/reconnect 取token、auto/both與分別的provider factory，屬有效進展；目前 auto/both 主路徑仍選 OpenAI factory 或 Gemini factory，不代表同通雙provider並跑或連線失敗自動failover。它沒有改 F02 renderer/player 與 utterance evidence。Gemini 若使用該 workload identity 路徑，不應繼續概括成一定要另補 Gemini API key。[已合併composition](https://github.com/ajoe734/drts-fleet-platform/blob/4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5/apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts#L270-L385)

#3667 另加一組 hosted-access fallback／flags，與已合併及 #3692 有重疊，需原 owner 收斂；但治理後台／RAG admin／SMS result delivery 等其餘範圍仍未全部進 dev，不能整包宣稱已被取代。保留已修服務，刪去無正式責任的重複入口，符合原使用者要求。

## 9. 讓原任務最大化平行修正

| 可並行責任群（沿原Task ID） | 下一個具體交付／驗收 | 共用檔案與依賴 |
| --- | --- | --- |
| AUTH＋QUERY | 新進線驗證後的歷史資源解析，合法與跨scope拒絕回歸 | 資源resolver可獨立；ports由COMPOSE統一整併 |
| ORDERCORE＋BOOK＋CHANGE | 多action UoW、qualification、dispatch/notify/audit、取消鎖內條件 | 先定共用交易executor／command契約，再整併effect |
| CONFIRM＋AUDIO＋COMPOSE | 標準main真player、可信utterance、自然同意與readiness | server.ts／confirmation/ports指定單一整合owner，避免互相覆蓋 |
| CALLBACK＋AUTH＋HANDOFF | 本次contact/purpose/consent同tx綁定，首次與A→B | 沿既有SAVEPOINT與handoff replacement，不開新旁路 |
| GEO＋LANGUAGE＋EVAL | metadata producer、真人130最低holdout收集／標註／評分 | 可先與產品修復平行；採不同語料／地點資源分工 |
| DBQA＋其原獨立reviewer | 承認已有5真PG，補正式consumer故障案例並完成簽核 | 使用現有hosted PG harness；不需重造schema或重跑無關全量 |
| INTEGRATION＋TELEPHONY＋JOURNEYQA | provider、真線路／席位、38旅程／13電話案 | 同線路/席位/資料namespace會互撞；資源隔離後再並行 |
| CLEANUP＋READINESS＋RELEASE | 更新F/config/deploy/data與86案索引，關閉舊宣告 | 等受影響產品候選固定後收整合證據，其他盤點可先做 |

以上是回到原task的驗證要求，不是本輪自行派工或新任務狀態。相同缺陷連續兩輪未消除的 F02/F05/F06/F08/F09 子項，請依 AI_COLLABORATION_GUIDE §0.7 在原 review artifact 記固定版本／觸發條件／caller／必要回歸，再由原 Supervisor 走 reopen；不要只重新命名 finding 或原封不動重送。F04 OTP、F06 exact replay、F07 lease 等已修子項必須保留信用，不一起退回。

## 10. 本輪驗證方法、附件與團隊書面回覆

### 10.1 可重現診斷

- [R03 native readiness probe](evidence/voice-llm-redesign-20261209-r03-native-readiness-probe.mjs)
- [R03 實際結果 JSON](evidence/voice-llm-redesign-20261209-r03-native-readiness-probe.json)
- [R03 版本／CI／部署與驗證範圍快照](evidence/voice-llm-redesign-20261209-r03-delivery-snapshot.json)
- 執行版本：Node v24.22.3；由固定 f0cc6fb checkout 根目錄，以 timeout 20s 執行該 probe 的絕對路徑，exit 0；主審再執行一次，JSON逐byte一致。
- 實際 import composeVoiceMediaProviders、createRuntimeConfirmationWavRenderer、computeVoiceRuntimeReadiness；僅 stub 未使用的模組載入依賴，任何被呼叫的stub會throw。未複製被測函式，未啟 server／socket／provider／PBX／API／DB。
- 原始碼 SHA-256、三組輸入與假設範圍寫入JSON。HEAD不是固定版本會拒跑；修正版需另記新候選與結果，不修改舊hash冒充已驗收。

### 10.2 證據限制

本輪讀正式 caller/callee、GitHub PR／commit／reviews、實際CI與部署log，並做上述有限診斷。domain交易／callback／geo結論為固定source靜態證據，沒有宣稱已跑本機PG、真電話、真PSP或真人混語；全量CI結果是讀hosted作業，不是本機重新執行。也沒有讀到live task board、未代替原reviewer簽核、未部署或啟用provider。

本PR只增加／更新驗證文件與診斷附件，保留R01/R02原報告與原probe；與當前dev的產品diff應為0。文件檢查已核對14finding／33task／86案、42個固定source連結的路徑／行號、97個既有相對連結、JSON與原probe未變；diff check及repository classification（8,211檔）通過，commit message使用既有trailers規則。新增本快照連結另經檔案存在核對，不因文件變更新增無關產品測試。

### 10.3 請開發團隊依證據回覆

沿用[開發回覆／ChatGPT複驗索引](voice-llm-redesign-verification-feedback-20261208.md)與既有回覆模板，在 [PR #3675](https://github.com/ajoe734/drts-fleet-platform/pull/3675) 附版本化回覆連結。每項請列：同意／部分同意／異議、固定候選SHA、正式caller/callee、修前後同一觸發案例、run/job/artifact、已驗與未驗範圍。

若認為本報告漏讀一條真正的歷史資源resolver、正式dispatch outbox、contact binding、同tx receipt或可信utterance接線，請提供完整呼叫鏈與可重跑證據；ChatGPT會依成立的反證修訂。不要為符合報告而廢棄正確既有實作。文件回覆可平行進行，單項異議不凍結其他已授權、無依賴的修正。

[main]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/voice-media-worker/src/server.ts#L492-L554
[legacy-cap]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/voice-media-worker/src/server/provider-composition.ts#L218-L221
[readback]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/voice-media-worker/src/server/native-confirmation-wiring.ts#L189-L275
[worker-refs]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/voice-media-worker/src/server/native-voice-route.ts#L842-L940
[confirm-guard]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1192-L1225
[new-evidence]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1298-L1317
[otp]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L650-L888
[auth-resources]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-booking-authorization.service.ts#L134-L175
[list-bookings]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1076-L1116
[booking]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2290-L2442
[qualification]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-booking-draft.service.ts#L46-L180
[owned-create]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/owned-mobility/owned-mobility.service.ts#L4330-L4380
[owned-change]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/owned-mobility/owned-mobility.service.ts#L4402-L4432
[outbox]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-command-runner.service.ts#L268-L354
[confirm-effect]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2113-L2213
[confirm-tx]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1040-L1256
[operation-projection]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-booking.repository.ts#L3156-L3179
[fk]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/infra/migrations/V0147__voice_continuous_llm_multi_task.sql#L150-L160
[handoff]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts#L187-L274
[callback-savepoint]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-callback.service.ts#L1788-L1804
[callback-ports]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1954-L1995
[callback-service]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-callback.service.ts#L1830-L1884
[change]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2502-L2652
[cancel]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2687-L2775
[owned-cancel]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/owned-mobility/owned-mobility.service.ts#L7574-L7731
[case]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2800-L2907
[refund]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2927-L2975
[ui]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/ops-console-web/app/callcenter/page.tsx#L911-L950
[recording]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/voice-media-worker/src/server/pbx-recording-consent.ts#L555-L607
[google-meta]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/geo/google-geo.provider.ts#L311-L345
[geo-consumer]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/geo/voice-location.service.ts#L1100-L1157
[corpus]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/tests/fixtures/voice-customer-service/stratified-corpus-plan.json#L30-L87
[dbqa-tests]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts#L380-L1140
[compose-tests]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/tests/integration/voice-customer-service/compose.integration.test.ts
[controller]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-booking.controller.ts#L2674-L2775

[qualification-snapshot]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/owned-mobility/voice-booking-qualification.ts#L18-L66
[refund-prepare]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1798-L1835
[psp-refund]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/passenger-app/payment/payment-refund.service.ts#L250-L335
[callback-effect]: https://github.com/ajoe734/drts-fleet-platform/blob/f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L3062-L3185
