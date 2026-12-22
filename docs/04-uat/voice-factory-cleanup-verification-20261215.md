# Voice factory 清理驗證與未完成工作（2026-12-15）

- 驗證與實作：ChatGPT；另以獨立代理唯讀交叉審查 production callers、測試承接與刪除界線。
- 檢視基準：`1a245e19e00bc62a1c4f4794f7da03d6568e0baa`（dev）。本文行號若未另註皆對應此 SHA；新測試行號可能在格式化後移動，以 test title 定位。
- 沿用原任務：`VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211`，PRG-11；歷史團隊回覆的 owner/reviewer 為 Claude2/Claude。此文不偽造最新 ai-status.json 的 assignment/status，不另開第二任務板。
- 依據：使用者要求將未完工作任務化、檢查重複入口並刪除無用程式。本候選沿用原 cleanup task，沒有建立新的 runtime 看板。
- 範圍：只清掉無正式 caller 的重複實作與孤立測試；不重寫正式 domain/controller/service，不保留 compatibility shim、不新增第二入口。

> **2026-12-15 後續提交（Claude 複核）：** 本文的測試數字與「三個 `it.todo`」均為原提交 `1680265c014b5651bd35f0ac5b3adbb13415457f` 的實跑結果，保留不改。後續提交把其中可寫出不預設修法之斷言的兩項改為 `it.fails`：工作 A 的 from 時間窗與由新到舊排序各一案，工作 C 的兩個未知時間案例；工作 A 的 status/hint 語意與工作 B 仍為 `it.todo`。`it.fails` 會實際執行斷言，缺口存在時 Vitest 另列為 expected fail，**不計入 passed，也不代表功能通過**；修好後該案例會轉為失敗，須在同一修復中移除 `.fails`。修改後同一命令的結果為 3 files / 55 passed / 4 expected fail / 2 todo。已刪檔案在下表改以檔名表示，以通過 Canonical consistency 的路徑引用檢查。

> **2026-12-22 更新（Claude 複核）：** 本文列的刪除與測試遷移是本 PR 原本的版本。實際合併進 `dev` 的是 [#4075](https://github.com/ajoe734/drts-fleet-platform/pull/4075) 與 [#4229](https://github.com/ajoe734/drts-fleet-platform/pull/4229)，兩者的遷移方式不完全相同，例如 `auth`、`callback`、`change`、`query` 四支舊測試在 `dev` 上是改寫而非刪除；以 `dev` 的實際檔案為準。`formal-domain-regression.test.ts` 的 V02、V14 預期失敗案例已改為正常斷言；原本驗加輪椅與行李的改單案例，在 #3887 之後拆成一般改單與「沒有車輛容量證據時不得當成一般改單」兩案。

## 一、呼叫關係及刪除判斷

正式 HTTP 入口仍為 `VoiceBookingController.executeToolCall`（2793），在同方法 2846 建立 `VoiceDomainToolPorts`，2907 執行 `gateway.executeToolCall(body)`。`VoiceDomainToolPorts.executeToolCall`（379）派送 canonical tools。六 factory 並非六個實際對外 HTTP 入口；問題是維護中存在六套未接線的工具實作與各自的「通過」測試，容易把孤立測試誤當正式能力完成。

已用 repo-wide `rg` 檔名/符號掃描及完整 tracked code/config export-symbol 搜尋核對 imports、barrels、dynamic 字串引用、TS/JS/JSON/YAML config；六檔每個 exported symbol 的引用均只在對應 unit 檔。`voice-booking` 與 app module 無動態目錄載入器把它們當產品入口。

| 已刪 source（原位於 apps/api/src/modules/voice-booking/） |  基準行數 | 唯一非定義 caller                                | 正式承接                                                                                    |
| --------------------------------------------------------- | --------: | ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `voice-booking-create-tools.ts`                           |       511 | `tests/unit/voice-customer-service/book.test.ts` | domain prepare 1397；confirmed effect 2600 起；draft/commands/OwnedMobility                 |
| `voice-booking-change-tools.ts`                           |       916 | `change.test.ts`                                 | domain change 1549、cancel 1742、confirmed mutation                                         |
| `voice-booking-query-tools.ts`                            |       409 | `query.test.ts`                                  | domain list 1288、get 1349、operation 3946；**filters/sorting 尚有功能缺口，見工作 A**      |
| `voice-refund-tools.ts`                                   |       382 | `refund.test.ts`                                 | domain prepare 2084 / confirmed effect；正式 PaymentRefundService                           |
| `voice-callback-tools.ts`                                 |       384 | `callback.test.ts`                               | domain 2240/2283/3800 起；確認時正式 bindConfirmedCallbackRecipient + createCallbackDurable |
| `voice-identity-tool-ports.ts`                            |       563 | `auth.test.ts`                                   | domain begin 653、complete 846；AuthorizationService；**OTP method 尚有缺口，見工作 B**     |
| 合計                                                      | **3,165** | 無正式 caller                                    | 不建 replacement factory                                                                    |

追加清理 `voice-customer-service-ports.ts`：移除六個已無 caller 的 `VoiceIdentityToolPort`、`VoiceBookingCreateToolPort`、`VoiceBookingQueryToolPort`、`VoiceBookingChangeToolPort`、`VoiceRefundToolPort`、`VoiceCallbackToolPort` 及其孤立的兩個 type imports。保留 `VoiceVerifiedExecutionContext`、`VoiceConfirmationEffectHandler` 等仍由 handoff/confirmation/geo 引用的共同型別。保留 `VoiceHandoffToolPorts`，它確實由正式 domain 使用。

## 二、測試承接方式

新增 `tests/unit/voice-customer-service/formal-domain-regression.test.ts`。它直接呼叫 controller 所使用的正式 `VoiceDomainToolPorts.executeToolCall`，沒有把舊 factory 搬成另一個測試替身。讀取／prepare 案例只替代 repository 或外部 domain service 的 I/O 邊界，不複製 authorization、proposal 或 tool dispatch 邏輯。callback 案例重用已合併 #3966 的 `voice-r03-callback-recipient-20261210/callback-fixture.ts`，使用正式 domain、repository、confirmation、contact、callback service；SQL/media/OTP transport 為 synthetic。新檔**不聲稱 PG transaction、HTTP gateway 認證或語音 provider 完整驗收**。

下表「既有正式測試」指已追讀原始碼確認覆蓋的位置；只有本輪實際跑過的命令才計入本輪 pass，不能把 PG 檔案存在當成已重新驗收。

> **2026-12-15 對照表更正（Claude 複核）：** 逐案核對 78 個舊案例後，更正 5 組、共 9 個案例的說法：book 533、843；change 279／309／484、407／564、689；refund 843（與 change 407／564 同組）。另補列漏掉的 refund 605。更正後仍待處理的有兩類：沒有承接的缺口（book 533 的轉人工建議；改單、取消、退款的 payload 雜湊重驗），以及正式程式有檢查但缺測試（缺少需求基線的改單；取消已完成的訂單）。這四項已列為[工作規格](../03-runbooks/project-remediation-work-items-20261215.md) V15–V18。撰寫規格時另外重現一個缺陷：改單在確認時不檢查訂單狀態，會改到已完成的訂單，一併列入 V18。其餘列內容未變更。
>
> **2026-12-16 合併 dev 後補充（Claude 複核）：** #4043 在 `tests/unit/voice-native-sip-gcp/uv-pbx-002.test.ts` 新增的來電號碼案例也使用已刪除的建單 factory，已改走正式 `VoiceDomainToolPorts` 的準備與確認。舊 factory 在準備時就拒絕沒有號碼的來電者，正式程式在確認時才回 `IDENTITY_REQUIRED`，與下表 565 的說明一致；真 PG 由 `r03-caller-number-admission.integration.test.ts` 驗證。

### A. 原 book.test.ts

| 舊案例／基準行                        | 承接位置與處置                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| prepare on-demand 不建單（443）       | 新正式測試 `prepares a scoped booking proposal without creating an order`，驗 scope version/location evidence/不呼叫 createVoiceOrder                                                                                                                                                                                                                                                                                                           |
| 未解決地址拒絕（509）                 | 新 `rejects unresolved locations before storing a proposal`；正式錯誤為 LOCATION_AMBIGUOUS，沿用正式語意而非舊 RESOURCE_NOT_ACCESSIBLE                                                                                                                                                                                                                                                                                                          |
| 產品需專人時建議轉人工（533）         | **缺口，尚無承接。** 確認時正式 `mapQualificationError`（4117）對 `VOICE_PRODUCT_HANDOFF_REQUIRED` 回 null，由呼叫端直接拋錯：不建單，也不寫 `create_booking_failed` 事件。依程式追讀（整段未實跑），worker 的 `native-voice-route.ts`（1349 起的 catch）會把它轉成 `CAPABILITY_UNAVAILABLE` 交給模型，但不帶舊案例要求的 `request_handoff` 建議。`r03-qualification.integration.test.ts`（480、530、542）只驗拋錯且零訂單、零收據。由 V15 處理 |
| 無可撥電話（565）                     | 現行 prepare 只建立提案，正式 qualify 在 confirmation 重讀；既有 `f05-f06-f08-f11-fixes.test.ts` F05 與 `r03-qualification.integration.test.ts` 480–773 承接 qualification/serviceability/caller 驗收。沒有將舊 factory 的提前拒絕流程複製回去                                                                                                                                                                                                  |
| 即時＋預約各一單（590）               | 既有 F05、`r03-qualification.integration.test.ts` normal scope / valid schedule、`r03-confirm-tx-dispatch.integration.test.ts` (a)/(c)                                                                                                                                                                                                                                                                                                          |
| 確認 timeout retry 不重建（678）      | 既有 `r03-confirm-tx-dispatch.integration.test.ts` 770/827 faults+retry；`r03-confirm-utterance-evidence.integration.test.ts` 1669 disconnect after commit/replay                                                                                                                                                                                                                                                                               |
| qualification stale（745）            | `r03-qualification.integration.test.ts` scope/policy/location expiry revalidation（496/556/572）                                                                                                                                                                                                                                                                                                                                                |
| recording 未 finalized（843）         | **舊前提已被取代，沒有覆蓋損失。** 正式設計相反：錄音未完成時允許先建單並標記 `recording_pending`，錄音完成後補綁為 `recording_bound`；由 `r03-confirm-tx-dispatch.integration.test.ts` (a) 案驗證。舊錯誤碼 `VOICE_RECORDING_NOT_BOUND` 已隨 factory 刪除而不存在。此案不代表完整 recording bridge 或 PBX 已驗收                                                                                                                               |
| passenger ride ownership guard（897） | **原實際 PassengerBookingService 測試完整保留於 book.test.ts**，不因 factory 移除而砍掉跨 order-id 空間拒絕案例                                                                                                                                                                                                                                                                                                                                 |

### B. 原 change.test.ts

| 舊案例／基準行                                                             | 承接位置與處置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| foreign change / cancel（212、328）                                        | 新 `rejects foreign prepare_booking_change/prepare_booking_cancellation before reading the order`；正式 mutation authorization 另由 history-order-auth PG 測試涵蓋                                                                                                                                                                                                                                                                                                                                                                |
| cancelled/completed 不可改（226）                                          | 新參數化 `rejects changes to a cancelled/completed order`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| typed diff 不直接改單（242）                                               | 新 `seals typed changes and the current order version without mutating the order`                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| requirements baseline 缺失時拒絕（279、484），luggage-only fallback（309） | **正式程式有檢查，但沒有測試。** 改單在確認時發現訂單缺少 `bookingQualification` 或 `bookingRequirements`，就回 `CAPABILITY_UNAVAILABLE`（3107），不會默默丟欄位。與舊行為有兩點不同：prepare 階段不擋，會先覆誦、確認時才拒絕；只改行李數（309）舊版可接受，現在同樣拒絕。既有 F09 與 `r03-qualification.integration.test.ts`（610、644、656）都使用有需求資料的訂單，未覆蓋此情境；由 V17 補測                                                                                                                                  |
| cancellation known/unknown fee（342、367）                                 | 新 `previews cancellation fee undefined/0/150 without cancelling`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 過了 reservation deadline（384）                                           | 新 `rejects cancellation after the reservation deadline without a proposal`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| change/cancel payload mismatch（407、564）                                 | **缺口，尚無承接。** 正式 domain 只有回撥 effect（3836）會重算並比對 payload 雜湊，由新 `rejects callback payload changes after readback without creating a task` 回歸；改單、取消的 effect 沒有這道檢查，也沒有測試。正式 tool 只收 proposal_ref，`voice.proposal` 建立後程式只更新 status，因此目前須由外部直接改資料庫才會發生。這項不在工作 D 的範圍內，由 V16 處理。正式 confirmation 交易 rollback/replay 仍由 `confirm.test.ts` **843起唯一真VoiceConfirmationService案例**與R03 PG承接，confirm前7個孤立cases不算正式覆蓋 |
| change typed fields actually written（427）                                | 既有 F09 寫 luggage/pickup point；qualification PG requalifies snapshots；確認交易 (d)/(e) 一併驗證持久化                                                                                                                                                                                                                                                                                                                                                                                                                         |
| change version drift（523）                                                | `r03-confirm-tx-dispatch.integration.test.ts` 981，正式 CAS/atomic mutation rejection                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| legal cancel release（591）                                                | 同上正式 mutation/cancel transaction suite，沒有偽造成功 receipt                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| cancel version / fee drift（627、656）                                     | 既有 F09 drift 與 `r03-confirm-tx-dispatch.integration.test.ts` (d)/(e)；hosted PG 才證明 row lock/rollback，不計入本輪 unit pass                                                                                                                                                                                                                                                                                                                                                                                                 |
| 確認取消時訂單已不可取消（689）                                            | **正式程式有檢查，但沒有測試。** 取消在取得訂單鎖前後各執行一次 `isOrderCancelableWindow`（292），訂單已完成或已取消時回 `ORDER_VERSION_CHANGED`。既有 F09 與 (d)/(e) 驗的是版本與費用漂移，沒有「版本相同但狀態已完成」的斷言；由 V18 補測。**改單在相同情況沒有這項檢查，是已重現的缺陷，同列 V18**                                                                                                                                                                                                                             |

### C. 原 query.test.ts

| 舊案例／基準行                                  | 承接位置與處置                                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| only authorized + recency + distinct get（218） | 新正式 authorization + projection/foreign refusal；**recency 排序未實作部分移為工作 A，不當成 pass**                                        |
| fresh call needs_identity（343）                | 新 `requires identity for a fresh session, while a verified empty history returns an empty list`，同時保留 #3886 已驗證但零筆歷史的合法正向 |
| read failure honest unknown（354）              | 新 list 保留 unknown 訂單；正式 get 於兩來源皆不可讀時拒絕 RESOURCE_NOT_ACCESSIBLE，不聲稱舊 data_state shape 還存在                        |
| from/to/status filter（384）                    | **工作 A + 新檔 test.todo**；不能因刪舊測試便宣稱功能完成                                                                                   |
| receipt pending→succeeded（444）                | 新 `reads a late operation receipt transition and rejects a foreign operation before receipt lookup`                                        |

### D. 原 refund.test.ts

| 舊案例／基準行                                                        | 承接位置與處置                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PaymentRefundService.evaluateVoiceRefundEligibility（223–367）        | **全部保留**；實際付款狀態、full vs partial、policy ceiling/provider availability                                                                                                                                                                              |
| PaymentRefundService.executeVoicePolicyRefund（369–521）              | **全部保留**；真實 PaymentRefundRepository/Session + fake PSP，grant/reason/政策拒絕、PSP前先commit claim、same-key timeout readback/retry、不可改 reason、provider mismatch、definitive fail                                                                  |
| 無 grant / different booking（575、591）、已撤銷／過期的 grant（605） | 新參數化 missing/foreign/revoked/expired 四拒絕，在付款服務呼叫前阻擋                                                                                                                                                                                          |
| ineligible 不建提案（624）                                            | 新 `creates no proposal when the payment service reports ineligible`                                                                                                                                                                                           |
| auto/review route（646、677）                                         | 新 `seals eligible_auto/review_required as execute_policy_refund/submit_refund_review without moving funds`，不把 review 宣告成退款成功                                                                                                                        |
| opaque reason（704）                                                  | 新 `keeps the caller reason opaque without replacing the trusted refund grant or policy`                                                                                                                                                                       |
| refund effect payload mismatch（843）                                 | **缺口，尚無承接。** 與改單、取消（407、564）相同：退款 effect 不重驗 payload 雜湊，也沒有測試，同由 V16 處理。refund正式grant/policy commit與confirmation rollback仍以F11/confirm.test.ts 843起真class案例承接，沒有把前7個embedded factory cases冒充正式驗收 |
| commit grant revoked（862）                                           | 既有 `f05-f06-f08-f11-fixes.test.ts` F11（1065）直接走正式 respond_to_confirmation                                                                                                                                                                             |
| fresh policy ceiling（882）                                           | 既有 `r02-domain-ports-fixes.test.ts` F05/F09/F11（682）及保留 PaymentRefundService live-charge recheck                                                                                                                                                        |
| voice-scoped grant、不接受platform_admin（919）                       | 保留 PaymentRefundService 正式 scope/command regression，F11 synthetic call-bound rejection                                                                                                                                                                    |

### E. 原 callback.test.ts

| 舊案例／基準行                                                                         | 承接位置與處置                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 明確 range/single/natural/inverted 時間（198/207/217/223）                             | 新四個 `persists the confirmed callback schedule ...` 透過正式 verify→prepare→present→readback evidence→confirm，驗正式SQL輸入的scheduled_at/due_at；自然語意未結構化就儲存null。明確時間同時驗task view；**null due_at的task view本輪實測發現轉1970缺口，見工作C，不算讀回通過** |
| no callback grant（282）                                                               | 新 `rejects an unverified callback contact without persisting a task`                                                                                                                                                                                                             |
| prior sealed consent required（301）                                                   | **不保留已被 #3966 修正的錯誤前提**。正式已允許首次回撥，在本次 confirmed slot 才綁定recipient/consent；既有 `verified-recipient.test.ts` first callback/prior consent/drift 三案                                                                                                 |
| seal contact revision（320）                                                           | 正式改為 verificationEventRef/contactVersion 掛鉤；既有 #3966 `verified-recipient.test.ts`，拒絕同mask換號/回讀後變更                                                                                                                                                             |
| payload hash conflict、missing consent（376/394）                                      | 新正式 `rejects callback payload changes after readback without creating a task` 直接驗hash drift拒絕/零callback；current recipient tests承接consent綁定，不保留舊factory的預建consent欄位契約                                                                                    |
| persist no replacement（418）                                                          | 新時間四案走正式落地與second-confirm idempotent replay；既有 #3966首次callback完整路徑                                                                                                                                                                                            |
| create BEFORE replace（452）                                                           | **正式 current design 為同一 outer tx：bind recipient→cancel handoff→create callback→commit**，不能沿用舊非原子 create-first 程序；既有 `r02-domain-ports-fixes` F08 executor 與 VA-H11 PG驗收                                                                                    |
| callback create fail（491）                                                            | `w7-r03-handoff-recovery.integration.test.ts` VA-H11 原子性/並行；只PG可證明rollback                                                                                                                                                                                              |
| replacement takeover race / no replacement capability / real queue race（512/541/589） | 同檔 VA-H11（1697–1887）：takeover先commit則callback零筆，callback先commit則handoff cancelled；**舊factory「兩者並存但標pendingReason」語意淘汰，不拿來覆蓋正式原子契約**                                                                                                         |

### F. 原 auth.test.ts

| 舊案例／基準行                                      | 承接位置與處置                                                                                                                                                   |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| scoped booking grant / cross-principal deny（99）   | `r03-history-order-auth.integration.test.ts` 新session OTP/historical access 727、role 836、cross-phone/brand/tenant 1016、revocation/expiry 1480/1735/2003      |
| callback contact / ANI 不可升權（204）              | 新 `does not let a callback-only contact reference authorize historical booking verification`；正式 callback-contact + historical access PG負向                  |
| 市話 SMS guard 及 advertised method（204）          | **工作 B + test.todo**；舊 factory 所謂支持 voice_otp/callback_otp/agent_assisted，無正式 provider dispatch 證據，不能算已完成                                   |
| unmatched claimed contact / empty bound refs（318） | #3886現設計以已OTP電話查權威歷史ownership，而非要求當通電話先綁單；由 history-order-auth PG的foreign/no-history/role/purpose cases承接，避免復活舊阻斷歷史單架構 |

## 三、必須任務化的剩餘功能（不在此次刪碼中假裝修復）

### 工作 A：正式歷史查單篩選及排序

- 歸屬：沿原 R03 cleanup finding/下游修復工作，不建立第二入口。Supervisor 依現有任務依賴派給 owner。
- 證據：`packages/contracts/src/voice-agent-tools.ts` 227–235 接受 `from`、`to`、`status`、`hint`；正式 `voice-domain-tool-ports.ts` 1288 的 `_args` 未使用，只按 authorizedOrderIds 的順序讀單。原 dead factory 285–326 有時間/status過濾及recency排序，但沒有正式caller。
- 修改範圍：單一正式 tool schema（若需澄清status值）/LLM工具說明、`handleListBookings`、相應正式caller/PG測試。保留現有 authorization service、order read、dispatch projection。
- 實作內容：LLM在對話內理解「昨天的、剛剛那筆、已取消的」並提交結構化條件；server只做資料篩選與權限檢查。勿搬回舊 regex classifyStatusHint 當對話意圖分類器。明定 from/to 邊界、時區、有效status/filter、未知hint處理；基於 requestedAt/createdAt 提供穩定降冪與 tie-break；分別保留多筆候選不混線。
- 驗收：三筆可訪單＋一筆他人單，from/to/status組合只回可訪且符合條件；相同時間順序穩定；from/to反轉與非法值有明確拒絕；未知語意交由LLM澄清，不能靜默亂過濾；查無結果≠需驗證；不可讀資料不得虛構已完成狀態；測試直接 formal domain/gateway，不import deleted query factory。
- 目前新檔有一個 `it.todo`；不是pass，不完成此項也不得宣稱查單功能全數完成。

### 工作 B：OTP 方法與市話能力一致

- 證據：contract `verificationMethodSchema` 171–177 宣告 sms_otp/voice_otp/callback_otp/agent_assisted；domain 742–755 對所有 method 都用 PassengerOtpService.request({provider:'phone',purpose:'login',target})，method只記錄；PassengerOtpService 161–235 的phone provider最終是 `sms.sendOtp`（232）。手機可SMS不能證明市話/語音驗證已可用。
- 修改範圍：同一正式 identity verification flow、既有OTP/voice delivery adaptor及capability inventory、LLM工具使用提示、單元與hosted Asterisk音檔測試。
- 實作內容：由供應器實際capability決定supported_methods；確實實作voice/callback delivery及challenge proof，或在未配置時由同一tool明確CAPABILITY_UNAVAILABLE並由LLM選可行工具；市話不可假送SMS成功；agent_assisted須由已認證人工權限建立proof，不能僅由LLM送method字串升權。SMS服務仍重用，不重建identity/授權邏輯。保留callback_contact不升權、historical role/scope isolation、challenge單次消耗/到期/重試及跨session拒絕。
- 驗收：mobile SMS正向；台灣本地與E.164市話不能走SMS假成功；voice_otp/callback_otp實際送到既有Asterisk模擬caller並返回受信任challenge evidence；method未配置返回明確錯誤，無challenge/grant side effect；人工method必須有真正人工操作證據；成功驗證只產生所請purpose/subject/resource grant，不因ANI匹配取得歷史單。
- 本輪新檔一個 `it.todo`；不以假OTP stub通過主張多種OTP transport驗收。

### 工作 C：callback 未知 due_at 被讀回成 1970（本輪實測新 finding）

- 原任務鏈：VCS-CALLBACK-001 / VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210 的後續 projection repair；不否定 #3966 已合併的 recipient/consent 修復。由現行 Supervisor 對回原卡接續處理；本 checkout 未讀取或修改 runtime board。
- 實際重現：新 formal test 使用同一 #3966 fixture，對 `今天下午三點後` 及反轉 `2030-01-01T03:00:00Z..2030-01-01T02:00:00Z` 執行 verify→prepare→present→trusted readback completion→confirm。SQL transport捕捉到正式 INSERT 將 `scheduled_at` / `due_at` 設 null，`callbacks.getTaskForRead` 卻回 `dueAt: 1970-01-01T00:00:00.000Z`。
- 原紅測斷言（第一次進入case執行的 run，原新檔line 712）：

```ts
const task = await h.callbacks.getTaskForRead(String(result.data.callback_ref));
expect(task).toMatchObject({ scheduledAt, dueAt });
// 自然語意及反轉window的預期：scheduledAt=null, dueAt=null。
```

- 實際錯誤輸出：

```text
AssertionError: expected { …(34) } to match object { scheduledAt: null, dueAt: null }
-   "dueAt": null,
+   "dueAt": "1970-01-01T00:00:00.000Z",
    "scheduledAt": null,
Test Files  1 failed | 2 passed (3)
Tests  2 failed | 52 passed | 2 todo (56)
```

- 定位：`VoiceCallbackService.mapDbTaskRow` 1460–1501，1481明寫 `dueAt: toIso(row.due_at) ?? new Date(0).toISOString()`；`loadDbTask` 1503起及 `getTaskForRead` 536使用該projection。正式 `V0086__voice_persistence_domain_schema.sql` 514–515允許scheduled_at/due_at為NULL。這不是缺套件、不是無法啟PBX、不是輸入fixture被當成SQL engine的推斷；production mapper在既有synthetic SQL boundary的錯誤已直接執行重現。
- 影響範圍：service `VoiceCallbackTaskRecord.dueAt`（55）、`packages/contracts/src/voice-callback-operations.ts` view `dueAt: string`（138），ops callback list/detail顯示（`apps/ops-console-web/app/callcenter/voice-callbacks/page.tsx` 422/485），callcenter sort（1387）/逾期計算（1468–1469）。UI對epoch值可能誤認歷史截止時間是本輪靜態推論；未啟動UI實測。
- 修改內容：由產品契約決定未知排程 vs SLA deadline的差別；未知due_at可維持nullable/unknown，或由已明文配置的SLA產生deadline並標來源，不能用1970偽裝真實時間。若改nullable，必須同一修復同步service/contract/API/view/排序/逾期計算及相應tests；不另增v2入口。
- 驗收：上述兩案 getTaskForRead不回1970；明確single/range仍保存正確時段；unknown UI顯示待確認/未定，不被當逾期；LLM有需要時自然追問具體回撥時間而非杜撰；DB NULL行與歷史資料相容讀取但不維持錯誤sentinel；unit正式mapper+hosted正式schema+ops UI整合測試均依變更範圍補齊。
- 本輪處理：根因涉及共用 service、契約與 UI 的時間語意，需按 V14 的同一修復範圍處理；本次清理候選沒有順帶改變該產品行為。已將「正確儲存null」和「錯誤讀回epoch」兩個判準拆清；新檔第3個 `it.todo` 明示projection待修，**未把1970改成expect正確，也未算成pass**。

## 四、本輪實際檢查

命令（每次均timeout 180秒，未啟動任何product API/DB/PBX/browser/server）：

```bash
timeout 180s node_modules/.bin/vitest run tests/unit/voice-customer-service/formal-domain-regression.test.ts tests/unit/voice-customer-service/book.test.ts tests/unit/voice-customer-service/refund.test.ts --maxWorkers=1 --no-file-parallelism
```

1. 第一次 exit 1，3 suites尚未collection，缺jsonwebtoken（無test執行）；本輪統一補齊測試依賴。
2. 第二次 exit 1，3 suites尚未collection，缺argon2/@nestjs/event-emitter（無test執行）；本輪統一補齊測試依賴。
3. 第三次 exit 1，真正執行後 **52 passed / 2 failed / 2 todo**。2 fail 均是工作C（null due_at讀回1970），保留上方原斷言與實際輸出。
4. 第四次 exit 0，**3 files / 54 passed / 3 todo（合計57）**，耗時5.54秒；formal-domain-regression 29 passed + 3 todo，保留refund 24 passed，保留book 1 passed。第三個todo是明示工作C，沒有把其未完成投影當成通過。其他本輪檢查見整體驗證報告；沒有重新執行的 PG suites 不計入通過。

5. 補上正式callback payload-tamper負向回歸後，第五次（最終候選）exit 0，**3 files / 55 passed / 3 todo（58 total）**，5.68秒。formal-domain-regression為30 passed + 3 todo；refund24、book1。此輪是為補足真實hash拒絕覆蓋，不是擴跑無關suite。

本輪最終成功輸出：

```text
Test Files  3 passed (3)
Tests  55 passed | 3 todo (58)
Start at  09:01:27
Duration  5.68s
```

`Start at` 為executor日誌原字串，不作對外Asia/Taipei時間敘述。執行版本Vitest4.1.4/Vite8.0.11/TypeScript5.9.3，使用本輪準備的最小版本對齊依賴，沒有修改repo package/lock。

```bash
timeout 60s node_modules/.bin/prettier --check tests/unit/voice-customer-service/formal-domain-regression.test.ts tests/unit/voice-customer-service/book.test.ts tests/unit/voice-customer-service/refund.test.ts apps/api/src/modules/voice-booking/voice-customer-service-ports.ts
```

exit 0：All matched files use Prettier code style!

`git diff --check` exit 0。刪除後 apps/packages/tests/tools/.github 對**六個source檔名及其factory/effect/export-helper symbols、六個已刪interface名稱**搜尋為零（rg exit 1 表示無命中）；這不代表舊測試檔路徑在全repo也沒有文字引用。後續整合已將 `tests/fixtures/voice-customer-service/component-fixture-slices.json` 的 own_test_files 更新為正式測試路徑；僅改六個 task 的測試來源索引，VA/corpus/owner/denominator 保持不變。歷史docs、原任務manifest引用保留並以本輪current supplement說明，不重寫既有驗收歷史。

本輪沒有執行全 repo suite、API/PG/PBX/browser server 或部署，沒有更改 package/lock。程式與此文件在同一 GitHub 候選提交正常 review；總驗證結果見 [本輪驗證報告](project-remediation-verification-20261215.md)。

## 五、精確差異統計（僅本子任務）

- 六個廢 factory：刪 3,165 行。
- 共同 ports 檔：新增4、刪除99，淨刪95行（六孤兒interface及兩個type import，修正誤導註解）。
- 舊六測試：auth刪564；book新增3/刪892；callback刪682；change刪719；query刪517；refund新增17/刪485（含Prettier整理，正式24 cases仍保留）。
- 新 formal-domain-regression.test.ts：764行，30 pass + 3明示todo。
- 合計14個task-owned paths，新增788/刪除7,123，淨刪6,335行。此數字不含同一候選的 language、platform、來源索引與 docs 變更。
- 本文件是同一清理候選的證據附件，不代表 runtime 任務已 done、PR 已 merge 或已部署。

## 六、工作 D：同檔 embedded confirmation/state factory 的剩餘盤點（本輪未刪）

此項補充是本輪沿測試呼叫再追讀所得，不能宣稱已清掉所有voice孤立實作。這些程式位於仍有正式caller的service/repository檔內，沿 [V09 工作規格](../03-runbooks/project-remediation-work-items-20261215.md#v09) 協調後逐段刪除，不能刪整檔，也不能只搬去tests繼續當產品驗收。

| 孤立symbol                                                          | source位置                                 | 全部非定義caller檔                                                                                                                                                                                                                      | 搬遷範圍                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createVoiceConfirmationPort`、`InMemoryVoiceConfirmationSlotStore` | `voice-confirmation.service.ts` 1580、1433 | `tests/unit/voice-customer-service/confirm.test.ts`；`tests/unit/voice-no-pbx-acceptance/scenarios.test.ts`；`tests/unit/voice-llm-redesign-20261207/w7-dryrun-replay-precheck.test.ts`；`tests/unit/voice-w7-sip-replay-prep/seams.ts` | confirm前7個case；no-PBX VA-C07單一case中的confirmation部份；TELEPHONY-PRECHECK-02中VA-R09一段；SIP replay共享confirmationSeam與其下游44-case runner/negative controls。44是原runner固定denominator，**不代表44案都由此factory執行或都要刪** |
| `assertValidConfirmationUtteranceEvidence`                          | 同檔1338                                   | 同檔createVoiceConfirmationPort（2035）                                                                                                                                                                                                 | 隨factory遷移；正式native confirmation evidence機制需保留，不能以這個memory echoFiltered boolean替代已合併#3818                                                                                                                              |
| `StoredConfirmationProposal`、`VoiceConfirmationSlotStore`          | 同檔1391、1403                             | 僅同檔上述store/factory                                                                                                                                                                                                                 | 確認清除所有consumer後可刪對應type與import，正式class215–1336保留                                                                                                                                                                            |
| `createVoiceStatePersistencePort`                                   | `voice-booking.repository.ts`3342          | `tests/unit/voice-customer-service/state.test.ts`；上述confirm.test.ts；`tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts`                                                                                       | state前2案（62、282）；confirm兩個durable recovery case（518、711）；DBQA multi-action persistence段（639起，五類action）                                                                                                                    |
| `PORT_TASK_KIND_MAP`、`toPreparedProposal`                          | 同repository3174、3294                     | 僅同檔state factory                                                                                                                                                                                                                     | 可在正式repository caller測試承接後刪；**3211起的mapOperationReceiptRow仍為正式repository所需，不可整段截掉**                                                                                                                                |

### 真正需要保留／遷移的語意

1. confirmation播放完成後才能消耗、proposal/lease/session/purpose隔離、echo及pre-readback input拒絕、單一slot、handoff_wait只允許callback，以及correct/reject/unclear不執行effect。正式承接必須走VoiceConfirmationService.presentProposalConfirmation / markProposalReadbackCompleted / respondToProposalConfirmation並使用#3818可信utterance evidence。
2. consume與receipt前後故障時rollback、未知結果可查回、已commit receipt replay不重做effect。**confirm.test.ts 843起的 `formal VoiceConfirmationService.respondToProposalConfirmation rolls back atomically ...` 是真實class案例，必須保留**；前7個case則是embedded factory，不得再稱整份confirm.test都正式。
3. state port三個caller仍有有用repository真實schema/multi-action/idempotency/sequence assertions，應換成正式VoiceBookingRepository方法與domain workflow，不能連同wrapper砍掉。state.test.ts的後5案CAS/continuous lifecycle/dialogue state/intent/V0147 migration亦非此factory，保留。
4. SIP/no-PBX runner保留原case_id、44-case denominator、音檔與negative controls；將confirmation seam改為正式產品組合。遷移後重新跑原fixed denominator，不以減少cases換綠燈。此處原本就是D1 synthetic contract證據，不能把它當正式PBX/API/PG整鏈完成。

### 驗收與平行化

- 單一writer修改 `voice-confirmation.service.ts` / `voice-booking.repository.ts`，其他agent平行準備confirm、state、replay測試遷移，但先凍結共享harness介面；各自不得新建另一個假產品confirmation factory。
- 承接上述正負與恢復案例後，確認所有source/export/dynamic/config callers為零，再刪embedded區塊及孤兒型別。保留正式class/repository方法與#3818/#3886/#3966回歸。
- 先unit邊界，再hosted正式schema rollback/commit/readback；六factory本輪清理不依賴刪embedded，不能因這個新finding倒退或重建相容層。

## 七、固定來源與交接

- [基準正式 domain](https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)。
- [基準 callback projection](https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/api/src/modules/voice-booking/voice-callback.service.ts)。
- [基準 confirmation class 與 embedded factory](https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/api/src/modules/voice-booking/voice-confirmation.service.ts)。
- [基準 repository 與 embedded state port](https://github.com/ajoe734/drts-fleet-platform/blob/1a245e19e00bc62a1c4f4794f7da03d6568e0baa/apps/api/src/modules/voice-booking/voice-booking.repository.ts)。
- [本輪正式 caller 測試](../../tests/unit/voice-customer-service/formal-domain-regression.test.ts)；[完整工作項目](../03-runbooks/project-remediation-work-items-20261215.md)。
