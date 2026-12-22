# DRTS 專案進度、未完工作與程式收斂驗證 — 2026-12-15

- **驗證者：ChatGPT。** 本次執行程式／呼叫關係盤點、GitHub PR 與既有 Actions 證據複核、實際無用程式刪除、限定單元測試與型別檢查，並由獨立代理交叉檢查清理範圍。
- 日期：2026-12-15，Asia/Taipei。固定程式基線：`1a245e19e00bc62a1c4f4794f7da03d6568e0baa`（dev，#3976 merge）。提交前再讀 dev 已前進至 `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`（#3980）；與基線相比僅修改四個 development-orchestrator 檔案，未碰本次產品／測試清理範圍。本報告的程式基線與測試來源仍固定為前述 SHA 加本候選。
- 驗證範圍：正式語音入口與 domain、確認／身份／回撥、Geo/provider、音訊 harness、企業／Partner／Driver／Fleet／Channel 的入口與殘留、退休 apps、跨平台交付證據。這不是每一行程式都已動態驗證的宣稱。
- 本次未啟動 API、資料庫、Asterisk、Docker 或瀏覽器服務，未重新呼叫付費模型，未部署，未修改 active task board；依 repo AGENTS.md，這些 runtime 工作使用既有授權 hosted 環境。既有 hosted run 的結果會明列其候選及範圍。
- 本文件隨程式與任務補充一起交付 review；**不表示 PR 已合併、已上線、全系統已驗收，亦不表示所有殘留程式已清完。**

> **2026-12-22 更新（Claude 複核）：** 本文是 2026-12-15 的歷史稽核。文中「已刪除」的程式並未經本 PR 合併，而是由 [#4075](https://github.com/ajoe734/drts-fleet-platform/pull/4075)（2026-12-16）與 [#4229](https://github.com/ajoe734/drts-fleet-platform/pull/4229)（2026-12-21）合併進 `dev`；本 PR 現在只帶規格文件與 `formal-domain-regression.test.ts`。V02 的時間窗與排序、V14 的未知回撥期限已在 `dev` 修正，對應案例已改為正常斷言。最新進度以 [2026-12-20 驗證](project-progress-verification-20261220.md)為準。

## 1. 結論與本輪交付

方向仍是使用者要求的「LLM 在持續對話中理解需求並選擇工具」，包含預約、修改、取消、查詢、客訴、退款、回撥及語意／自主轉人工。正式工具呼叫走同一 gateway/domain，而非數字意圖選單。這次清理的六個 factory 與文字 cue 語言 profile 並沒有正式產品 caller，卻有自己的綠色測試；真正的問題是這些影子實作遮住正式能力缺口，而不是它們已經在 production 承接來電。[正式 controller][controller]、[domain][domain]、[native route][native]可追查該路徑。

本輪有三項實際成果：

1. **已刪可確定無用的程式**：六個孤立工具工廠及六個孤兒型別、未接正式通話的文字語言 heuristic、Channel 誤複製的 Fleet 資料及三個無用 UI exports、Fleet 已被 Academy 取代的 training stub。有效 service/repository 回歸保留或移到正式 caller。
2. **已把未完工作變成詳細規格**：[43 份工作說明](../03-runbooks/project-remediation-work-items-20261215.md)與[機器可讀補充](../03-runbooks/project-remediation-task-supplement-20261215.json)。18 份語音／整合（其中 V15–V18 為後續複核補入）、15 張原音訊卡、10 份平台切片，均有來源、symbol、步驟、保留／刪除、write scopes、相依、正負驗收及證據。
3. **已改正進度與驗收判讀**：不重報已合併修復為未開發；同時指出 #3910 的 hosted live-model 模擬有真執行，但「叫車和 Geo 零成功工具仍通過」的判準不足，不能認列正式 Asterisk／API／PG 叫車閉環。

V01 是本輪清理候選，P03 的 stub 也已清；其餘工作包括程式缺口、候選審查、整合與外部驗收。**43 是工作說明數，不是新增43張卡，也不是43個全未開發功能。** 原 task ID、owner/reviewer、歸檔與完成歷史應由現行 Supervisor 接回，本次沒有建立第二個看板。

## 2. 最新進度應如何更正

以下 PR 狀態在本次重新查詢；完整 head／actual merged SHA 在[證據 JSON](evidence/project-remediation-verification-20261215.json)。開放 PR 的 API merge-ref SHA 不是已合併證據，JSON 分欄保留。

| 能力／工作                    | 本輪確認狀態                                                                                                                                                          | 下一步                                                    |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 確認發話來源                  | [#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818) 已合併                                                                                              | 新候選的正式音訊／PG因果與拒絕回歸，V10                   |
| 建／改單資格重驗              | [#3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804) 已合併                                                                                              | 同一候選驗服務區、產品與已確認位置，V10                   |
| 新來電歷史單授權              | [#3886](https://github.com/ajoe734/drts-fleet-platform/pull/3886) 已合併                                                                                              | 正式查單／改取消驗收；OTP方法落差另由V03處理              |
| 回撥收件人／同意綁定          | [#3966](https://github.com/ajoe734/drts-fleet-platform/pull/3966) 已合併                                                                                              | 首次回撥與A→B同版驗收；未知dueAt投影為新V14 finding       |
| 企業 S2、Partner program/site | [#3881](https://github.com/ajoe734/drts-fleet-platform/pull/3881)、[#3873](https://github.com/ajoe734/drts-fleet-platform/pull/3873) 已合併                           | 同版真實建單、讀回、取消、權限與錯誤路徑，P01             |
| Driver platform binding       | [#3875](https://github.com/ajoe734/drts-fleet-platform/pull/3875) 已合併                                                                                              | 接派單與裝置驗收；不要重做binding                         |
| 半徑／auto-accept             | [#3882](https://github.com/ajoe734/drts-fleet-platform/pull/3882) 仍 open                                                                                             | 完成原候選與正式dispatch驗收，P02                         |
| Provider recovery             | [#3968](https://github.com/ajoe734/drts-fleet-platform/pull/3968) 仍 open                                                                                             | 正式route恢復及真provider故障驗證，V07                    |
| 跨產品重訂preflight           | [#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887) 仍 open                                                                                             | 原preflight/followup/PG鏈繼續，V08                        |
| 普通計程車pickup對齊          | [#3972](https://github.com/ajoe734/drts-fleet-platform/pull/3972) 仍 open                                                                                             | 原候選及Geo組合，V06                                      |
| Geo原子額度leaf               | [#3931](https://github.com/ajoe734/drts-fleet-platform/pull/3931) 已合併                                                                                              | 正式handleResolveLocation仍需call scope/budget接線，V06   |
| 自然錄音同意                  | [#3964](https://github.com/ajoe734/drts-fleet-platform/pull/3964) API/PG D1已合併；[#3973](https://github.com/ajoe734/drts-fleet-platform/pull/3973) first DTMF已合併 | native開場utterance→recorder的正式caller尚未接，V05       |
| 總能力證據對帳                | [#3976](https://github.com/ajoe734/drts-fleet-platform/pull/3976) 已合併                                                                                              | 是唯讀對帳工具完成，尚須真實各領域receipt；不等於全站驗收 |

企業 `app/embed/page.tsx` 現在先走 `getEmbedAccess()`；Partner site 使用正式 entry/session/read model。車行訓練頁已走 `academy-data.server.ts`／`academy-api.server.ts`，不能因另一個舊 `loadTraining` stub 而判斷整個訓練功能沒做。P01/P03將已做與未完清楚分開。[企業入口][enterprise]、[Partner入口][partner]、[Fleet正式訓練頁][training]

## 3. 已實際刪除什麼，哪些測試保留

### 3.1 六個無正式caller的工具工廠

六個檔案合計 **3,165行**；呼叫者只有各自的孤立 unit tests。正式業務使用 `VoiceBookingController.executeToolCall → VoiceToolGatewayService → VoiceDomainToolPorts`。沒有新增替代factory、v2 URL或相容alias。

| 刪除的檔案（apps/api/src/modules/voice-booking/） | 行數 | 正式保留                                                |
| ------------------------------------------------- | ---: | ------------------------------------------------------- |
| voice-booking-create-tools.ts                     |  511 | domain prepare／確認後建單、draft/command/OwnedMobility |
| voice-booking-change-tools.ts                     |  916 | domain change/cancel、資格重驗及原子交易                |
| voice-booking-query-tools.ts                      |  409 | 正式授權／查單／operation receipt；篩選缺口列V02        |
| voice-refund-tools.ts                             |  382 | PaymentRefundService/Repository及正式退款proposal       |
| voice-callback-tools.ts                           |  384 | 正式confirmation/contact/callback交易及recipient綁定    |
| voice-identity-tool-ports.ts                      |  563 | 正式OTP/authorization/grant；方法缺口列V03              |

同步刪 `voice-customer-service-ports.ts` 的六個孤兒interface。仍在使用的context、confirmation、handoff、geo契約保留。[逐組caller與測試承接表](voice-factory-cleanup-verification-20261215.md)

### 3.2 語言、平台及索引整理

| 範圍               | 本輪實際處理                                                                                                                      | 保留內容                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| language-router.ts | 刪createDefaultVoiceLanguageProfile、updateVoiceLanguageProfileFromUtterance、文字cue regex及孤兒types；刪四個只驗heuristic的case | replyLanguagesFromEnv、resolveReplyLanguage、evaluateLanguageCapabilityEvidence及其真正caller/回歸 |
| TWM README         | 刪過時DTMF語言菜單與「切換已驗證」描述                                                                                            | fixture協定、TTS語言／accent限制、取消與斷線測試的正確證據界線                                     |
| Channel portal     | 刪588行fleet-portal-fixtures.ts；刪SvcChip/SvcChips/BiLabel                                                                       | 6個正式caller使用的DataSourceNotice、formatFleetCodeLabel                                          |
| Fleet portal       | 刪loadTraining、TrainingView與該檔孤兒FleetTraining type，以及唯一鏡像測試                                                        | 真正Academy reader、訓練頁、其他Fleet資料測試；仍被使用的fixture型別不刪                           |
| 測試來源索引       | 更新component-fixture-slices.json的6個task之own_test_files                                                                        | 逐欄比對確認case IDs、預期、語料、owner與分母全部未變                                              |

**整體 apps/packages/tests 範圍（含其中的索引與說明）新增823行、刪7,992行，淨減7,169行。** 其中新增的正式domain回歸為30項通過、3項明示todo；不能把少了舊測試當品質提升，必須看正式行為的承接。

### 3.3 有用回歸沒有一起砍掉

- `book.test.ts` 保留真正的 PassengerBookingService ownership guard。
- `refund.test.ts` 保留24項真正的 PaymentRefundService／PaymentRefundRepository／FakePSP 邊界回歸，包括timeout、idempotency查回、scope、reason、政策上限及provider mismatch。
- 新 `formal-domain-regression.test.ts` 直接執行正式 VoiceDomainToolPorts。查單、準備建／改／取消、退款、回撥授權與schedule、payload tamper拒絕均按實際caller測試。
- callback重用#3966的正式repository/confirmation/contact/callback fixture；SQL/media/OTP輸送為synthetic邊界。這些unit成績不冒充真PG rollback、HTTP認證或整通語音。
- 舊測試中與現行產品已不同的假前提（例如回撥前就要預建consent、非原子create-before-replace）沒有搬回產品。

完整的「舊case → 新正式回歸／既有正式suite → 未完工作」映射和第一次紅測保留在[清理驗證附件](voice-factory-cleanup-verification-20261215.md)。

## 4. 這次新確認的正式功能缺口

| Finding           | 直接證據                                                                                             | 工作項目與完成標準                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NEW-QUERY         | handleListBookings接受參數但以`_args`未使用；from/to/status/hint沒有實際篩選，排序跟隨authorized IDs | [V02](../03-runbooks/project-remediation-work-items-20261215.md#v02)：同一正式入口依結構化條件篩選、穩定排序、多單消歧；不復活regex意圖分類器                         |
| NEW-OTP           | 四個method全部進PassengerOtpService phone，最終發SMS；method只記錄                                   | [V03](../03-runbooks/project-remediation-work-items-20261215.md#v03)：實際capability與delivery/proof一致，市話可行流程、未配置明確unavailable、人工method需真人工證據 |
| NEW-CALLBACK-TIME | 正式callback mapper把NULL due_at轉成1970；本輪兩個case實際失敗                                       | [V14](../03-runbooks/project-remediation-work-items-20261215.md#v14)：統一nullable/未知或有明文來源的SLA deadline，連service/contract/UI/排序與逾期一起修             |
| NEW-SCHEMA        | provider resolve_location宣告只必填mode/field，正式Zod的search/refine/select有更多條件必填           | [V04](../03-runbooks/project-remediation-work-items-20261215.md#v04)：唯一registry產生一致契約、保留嚴格validator、增加去識別issue觀測及有界修復                      |
| PRG-ADD-01接線    | createNaturalRecordingConsentRecorder只有unit/PG test caller；server.ts仍僅掛原PBX consent路徑       | [V05](../03-runbooks/project-remediation-work-items-20261215.md#v05)：把native開場語音decision與可信utterance接到既有speech_llm API/PG                                |
| PRG-08接線        | handleResolveLocation直接executeConversationalResolve，未帶已完成的GeoCallScope/budget組合           | [V06](../03-runbooks/project-remediation-work-items-20261215.md#v06)：正式call scope、原子quota、真provider、普通車/AV規則與位置revision一致                          |

以上程式證據分別在[domain][domain]、[OTP service][otp]、[callback mapper][callback]、[唯一工具registry][registry]與[worker main][worker]。除了callback投影已直接執行重現，其餘表內明列的是本輪來源核對；是否在部署版本觸發，仍須指定同版驗收。三個todo在本輪維持公開未完成，沒有計入通過。

### 回撥時間的實際紅測

正式流程將未知時間／反轉時窗寫成NULL，透過真正mapper讀回卻是：

```text
expected dueAt: null
actual dueAt: "1970-01-01T00:00:00.000Z"
Tests: 2 failed | 52 passed | 2 todo
```

本輪保留「實際儲存null」的有效斷言，把不正確的讀回投影列第三個todo和V14，沒有把1970改成正確答案。UI可能誤顯示逾期屬來源推論，沒有在本VM啟動UI。原紅測、位置與同步修復範圍見[附件工作C](voice-factory-cleanup-verification-20261215.md)。

## 5. #3910 hosted語音模擬：真做了什麼，為何還不能認列叫車成功

### 已讀到的實際證據

- [Actions run 49219405082](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49219405082)，[job 151417570769](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49219405082/job/151417570769)。
- 實際checkout與report candidate：`cae0cef10a3cbae0a5b7d8145c8df2e3f474e56b`。workflow本身SHA為`c92c9a6b80483d028423147a09935b9c3907bcf4`；不能用image tag前綴誤判測試SHA。
- Report時間`2026-12-14T05:32:57.279Z`（台北12/14 13:32）；Gemini Live model `gemini-live-2.5-flash-native-audio`。
- Artifact `voice-sip-llm-sim-49219405082`，ID16720546588，2,524 bytes；GitHub artifact digest `sha256:23fc855a14a42bf6d1e00e3afffca39e62efad485ae6691900f14651edf14f3f`。這是整個artifact digest，不是report.json單檔hash。
- Job的Collect步驟印出report JSON；本輪直接讀log與程式，不是重新執行該測試。完整座標與欄位節錄在[證據JSON](evidence/project-remediation-verification-20261215.json)。

它的真實路徑是 **UDP SIP/RTP → 自製ARI/PBX bridge → 正式編譯Worker → 真Gemini Live → 記憶體Voice API sim → 回程RTP**。`startAriLoopbackServer/triggerSyntheticInboundCall`不是Asterisk程序；`VoiceApiSimGateway`以Map產生`ord_sim_*`，不是正式API/PG。這個測試對真模型連線與媒體診斷有價值，但不具真Asterisk或正式業務交易證據。[bridge][sim-bridge]、[sim API][sim-api]、[runner][sim-runner]

| 實跑情境                 | 成功進sim工具的結果           | 現行report                                         | 可以認列什麼                                                 |
| ------------------------ | ----------------------------- | -------------------------------------------------- | ------------------------------------------------------------ |
| SIM-01-MANDARIN-KB       | search_service_knowledge一次  | passed=true，有聲回程                              | 模型曾選KB；知識結果仍為sim                                  |
| SIM-02-MANDARIN-BOOKING  | **autonomous_tools=[]**       | **passed=true**，有聲回程                          | 沒有成功建單工具、正式receipt/order/dispatch；不能算叫車成功 |
| SIM-03-MIXED-GEO         | **autonomous_tools=[]**       | **passed=true**，有聲回程                          | 沒有成功Geo工具；不能算位置理解已完成                        |
| SIM-04-EN-MIXED-HANDOFF  | request_handoff一次，accepted | passed=true                                        | 模型選過轉接；sim queued不等於席位接通                       |
| SIM-05-NO-RETURN-CONTROL | 空                            | passed=true，rx=0，**上游ari_outbound_frames也=0** | 證明這次沒收到音訊；不足以證明有聲路徑被有效截斷             |

130是`corpus_130_validation.total`，**實跑5個scenario，不是130通或130真人題目全部完成**。全run成功工具共2次，另觀察20次resolve_location wire call、20次duplex error與`voice_tool_proposal_invalid`。[同一hosted job][sim-job]

runner目前每案主要驗INVITE/BYE、admission、RTP與audible，overall再要求全場任一工具成功至少一次，沒有要求booking／Geo各自完成。sim API對未知tool已有unavailable，但未知`/callcenter/voice/*` route尾端仍通用200 `{ok:true}`。**這兩種驗收漏洞要優先修正；不能再讓KB成功替booking抵分。** A06/A07/A08/A12/A13已逐項寫出責任與正負驗收。

公開report沒有每筆原args或Zod issue，因此不能斷言20次invalid的全部根因。registry和正式validator的條件落差是可證明的候選原因；V04要求補最小去識別issue觀測並重跑，**不放寬正式validator換綠燈**。

正式首通閉環要求：真Asterisk、正式Worker/live provider、正式API/PG、caller音訊的新確認、唯一權威訂單、dispatch/offer/task讀回與返回caller音訊同屬一個call。資料seed可以提供租戶／服務／供給；不能預先幫模型建單。**不需要先有PSTN，合成WAV與隔離SIP即可開始。** D2-Audio-SIP是具名profile，不推翻原本合格的非SIP D2證據。[既有音訊驗收規格](voice-e2e-audio-simulation-acceptance-20261212.md)

## 6. 多入口與疊床架屋：保留、已刪、仍待收斂

### 合法角色入口保留

| 入口／角色              | 正式authority                                                 | 判斷                                                              |
| ----------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| 語音native LLM          | 單一tool-executions→Gateway→Domain→原業務service              | 保留並補接線/驗收                                                 |
| Passenger web/native    | PassengerBookingService→MultiTaxiService→OwnedMobilityService | web/native是通路責任，不能因兩個app就刪成一頁                     |
| 企業／Partner／referral | 既有session/entry/host綁定與canonical owned booking           | 保留不同客群權限/品牌，業務寫入共用                               |
| Ops／人工客服           | callcenter/owned dispatch/complaint等正式模組                 | 真人介面不是應刪的舊IVR                                           |
| Driver                  | 正式settings/presence/task accept                             | P02補偏好參與dispatch，不在client另造accept writer                |
| Fleet／Channel          | 各自scope的正式API/read model                                 | 本輪僅刪誤複製fixture與舊training空殼                             |
| Forwarder               | 外部平台權威及既有repository/reconciliation                   | 與owned order來源不同，不能強行刪為一套訂單                       |
| Bank／Finance／Agency   | ledger/artifact或read-only trip authority                     | 角色view不是另一帳本／trip writer                                 |
| AV／ROC／Recorder       | Phase 2專屬provider/telemetry/evidence                        | 有使用中的mock/待接介面，不能當零caller廢碼全刪，也不能當實車完成 |

相關source及每個入口的修復範圍均在[P01–P10](../03-runbooks/project-remediation-work-items-20261215.md#p01)。不以app數、檔案數或PR數判斷重複；檢查最後誰能寫入權威狀態。

### 確認仍有後續清理工作

1. **舊語音啟動組合**：`server.ts`仍建立VoiceSessionComposer／VoiceCallTurnCoordinator／fixture dialogue，經POST sessions/WS舊路；native PBX另有正式route。strict配置已拒絕舊fixture、legacy productionCapable=false，因此不能說兩套production都在跑。但可執行舊組合仍要按[V09](../03-runbooks/project-remediation-work-items-20261215.md#v09)移除。admission、auth、recording、drain及confirmation TTS等仍有用能力先分離保留。[worker main][worker]
2. **同檔embedded confirmation/state工廠**：createVoiceConfirmationPort／InMemoryVoiceConfirmationSlotStore位於正式confirmation.service尾部；createVoiceStatePersistencePort位於正式booking.repository。caller為tests/replay seams，但含有用的因果、CAS、重放、rollback測試，須先轉到正式class/repository再逐段刪。`confirm.test.ts`前7案是embedded factory，第8案使用真class；不能整份都稱正式，也不能整檔service刪除。完整caller、五類action與44-case replay分母在[附件工作D](voice-factory-cleanup-verification-20261215.md)。
3. **三個退休app殘留可執行殼**：passenger-web、concierge-portal-web、tenant-portal-web仍有package/build/dev/start或workspace/CI/Playwright入口。跨app map、OIDC、booking lifecycle及idempotency測試尚在引用，須先搬到正式caller再刪殼、runner、workspace/CI/lockfile importer；保留短退休README與舊host的404驗證。[P04](../03-runbooks/project-remediation-work-items-20261215.md#p04)
4. **平台功能尚待真實回執**：Native/Driver裝置、支付PSP、Forwarder、Agency、PDF/Push/Mail等原-DEV validator合併不等於母卡外部驗收。P05–P09列出具體input、receiver、receipt及readback。待授權provider的fail-closed adapter不是無用程式，不以刪除capability gate掩飾未完成。
5. **Phase2資料與mock界線**：Tesla mock command、Recorder Map/durable storage、ROC fallback依P10原Phase2範圍收斂；未取得current原卡時明示需原owner確認，沒有偽造已派工或將道路驗收混入語音完成度。

本輪選擇性清理已落實；上列有真實測試或產品依賴者都有具體搬遷順序，不保留永久前後版本相容，也不以「怕動到」結束盤點。

## 7. 本輪測試與證據邊界

| 實際執行                                            | 結果                       | 能證明的範圍                                                |
| --------------------------------------------------- | -------------------------- | ----------------------------------------------------------- |
| 新formal domain + 保留book/refund                   | 3 files，55 passed，3 todo | 正式domain/service，synthetic I/O邊界                       |
| language／TWM fixture／dialogue rules／既有redesign | 4 files，44 passed         | 正式reply fallback、collector與既有caller；不是台語聲學驗收 |
| Channel app既有unit suites                          | 4 files，14 passed         | 真實頁面/loader/identity/statement單元路徑                  |
| Fleet data既有unit suite                            | 1 file，33 passed          | 刪training stub後保留資料功能                               |
| contracts build                                     | exit0                      | TypeScript契約可建置                                        |
| voice-media-worker typecheck                        | exit0                      | 刪語言export後worker型別完整                                |

另通過 CI 測試來源對應檢查、repository classification、新增文件格式及 diff whitespace 檢查；這些是靜態品質檢查，不計入動態測試通過數。

合計 **12個測試檔、146項passed、3項todo**；不等於146個VA完整案例，也不等於整站CI。三個todo分別是V02查單篩選／排序、V03 OTP方法／市話能力、V14 callback未知時間投影。詳細命令、版本、程式blob/hash、PR metadata與既有hosted run在[證據JSON](evidence/project-remediation-verification-20261215.json)。

最初缺JWT/argon2/event-emitter/Next的collection失敗已補依賴後重跑；這些不是產品bug重現。真正的callback紅測另行保留，沒有被環境失敗掩蓋。使用Node24.24.0、Vitest4.1.4、Vite8.0.11、TypeScript5.9.3；測試套件依repo聲明版本補齊，未更改package/lock，未聲稱完整workspace installation或Node22部署環境已驗收。

沒有本輪真PG／PBX／browser／provider／真機／deploy結果。相關工作已指定既有hosted runner與必要證據；不是以沒有PSTN作為不做音訊測試的理由。限縮測試只證明本次刪碼與正式邊界，完整功能由工作包逐項完成。

> **2026-12-15 後續提交（Claude 複核）：** 上表及全文的「146 passed、3 todo」是原提交 `1680265c014b5651bd35f0ac5b3adbb13415457f` 的實跑結果，保留不改。後續提交將 V02 的 from 時間窗與排序、V14 的兩個未知時間案例改為 `it.fails`（共 4 案），V02 的 status/hint 語意與 V03 仍為 `it.todo`。`it.fails` 在缺口存在時由 Vitest 另列為 expected fail，**不計入 passed，也不是功能通過**；修好後會轉為失敗並要求移除 `.fails`。同一命令在後續提交的結果為 3 files / 55 passed / 4 expected fail / 2 todo。同一提交也修正了 Canonical consistency 檢出的 8 筆不存在路徑引用。

## 8. 下一步優先順序

1. A01/V13接回現行任務與版本；V04與A06/A07先堵住工具契約和假綠判準。
2. V05自然開場同意、V06真Geo scope/provider、V02/V03/V14明確產品缺口分域修；共用domain/registry由一位writer序列整合。V07/V08/P02沿已存在候選接續，不重做。
3. A04最小真Asterisk與A02/A05的雙向媒體驗證、A03多輪素材、A08 API/PG、A09 provider觀測並行。先取得一通B01完整閉環，再擴十smoke。
4. V10/V12補正式確認／歷史單／回撥／人工接手；A14維持全86案例矩陣和77個D2義務，其他D1/D3/D4不湊分母。
5. V11真人國台語與P01/P05–P09跨角色／外部證據同步推進；V09/P04則先搬遷有用測試，再刪舊執行入口。每次影響產品的修復固定新候選，重跑受影響範圍。

具體工作不是只有標題；[工作說明](../03-runbooks/project-remediation-work-items-20261215.md)每項均已列到source/symbol、修改步驟、共享檔案、正負驗收、必要資源和收據。

## 9. 開發團隊書面回覆與不同意見

請沿原PR／原task工作鏈回覆；可在 docs/04-uat/ 下新建 `project-remediation-feedback-20261215.md` 回饋文件，並回鏈此驗證。若不同意，提供可重查反證，不要只寫已完成或僅列unit測試數。

| 欄位              | 必填內容                                                   |
| ----------------- | ---------------------------------------------------------- |
| Finding／工作索引 | 例如NEW-QUERY/V02；附原task ID，不把V02當runtime卡         |
| 團隊判斷          | 接受修正／附證據不同意／仍待驗證                           |
| 來源與候選        | 完整base/candidate/reviewed/merge/deployed SHA，適用者分列 |
| 正式路徑          | 檔案、symbol、實際caller、權威資料來源                     |
| 修復或反證        | 觸發條件、原預期／實際、具體差異；不能用fixture旁路代替    |
| 驗證結果          | 命令、exit、正向/拒絕/故障、pass/fail/skip/todo            |
| 可重查證據        | run/job/artifact URL、資料／音訊hash、去識別收據與readback |
| 整理結果          | 刪除/保留/接線清單、舊測試承接、是否仍有第二入口           |
| 未完成與分工      | 缺哪個gate、真正依賴、現行owner/reviewer、下一個可驗步驟   |

ChatGPT後續會以同一finding和固定候選複核；有證據的不同結論會修正本報告，不把先前判斷當成不可更改的規格。

[controller]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/api/src/modules/voice-booking/voice-booking.controller.ts
[domain]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts
[native]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/voice-media-worker/src/server/native-voice-route.ts
[worker]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/voice-media-worker/src/server.ts
[registry]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/packages/contracts/src/voice-agent-tools.ts
[otp]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts
[callback]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/api/src/modules/voice-booking/voice-callback.service.ts
[enterprise]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/enterprise-dispatch-web/app/embed/page.tsx
[partner]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/partner-booking-web/app/%5BtenantSlug%5D/program/site/%5Bscreen%5D/page.tsx
[training]: https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/fleet-partner-portal-web/app/training/page.tsx
[sim-bridge]: https://github.com/ajoe734/drts-fleet-platform/blob/cae0cef10a3cbae0a5b7d8145c8df2e3f474e56b/tests/e2e/voice-audio/sip-to-llm-sim/pbx-sip-ari-bridge.mjs
[sim-api]: https://github.com/ajoe734/drts-fleet-platform/blob/cae0cef10a3cbae0a5b7d8145c8df2e3f474e56b/tests/e2e/voice-audio/sip-to-llm-sim/voice-api-sim-gateway.mjs
[sim-runner]: https://github.com/ajoe734/drts-fleet-platform/blob/cae0cef10a3cbae0a5b7d8145c8df2e3f474e56b/tests/e2e/voice-audio/sip-to-llm-sim/run-sip-to-llm-sim.mjs
[sim-job]: https://github.com/ajoe734/drts-fleet-platform/actions/runs/49219405082/job/151417570769
