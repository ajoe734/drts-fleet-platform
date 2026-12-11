# 平台後台補貼規則：規格核對與待決問題

- Task：`ADMIN-SUBSIDY-RULES-20261211`
- 日期：2026-12-11
- Owner：Codex；Reviewer：Claude2
- 狀態：**規格不足，停止產品實作，交 Supervisor 協調產品決策**。
- 核對版本：`c50b7b211b4e60c0802cc550e4ce3e6726587b85`（本輪起始 HEAD，fetch 後亦為 `origin/dev`）。
- 前置任務：`ADMIN-PRICING-DRIVER-FEE-SUBSIDY-PUBLISH-20261209` 已完成，PR #3744 已合併於上述版本。本文件是本任務首次規格核對，尚無退修候選。

## 1. 結論與邊界

正式規格已有「司機優惠補差」及「合作方案權益補貼」的部分定義，不能說補貼完全沒有規格；但尚不足以定義本任務所需的通用補貼規則契約、資料表及可操作的後台草稿。尤其不能把前端輪椅、機場夜間的示範列當作產品決策。

依 task brief 的停止條件，本輪僅記錄依據與問題，不新增 API、契約、migration 或後台操作；不把現有計價規則、司機費率或報銷批次當作補貼規則 API。實際套用至司機對帳／結算仍不在本任務範圍，即使只做管理介面，也必須先決定所管理的規則具有何種業務語意。

文件優先序依 [AI_COLLABORATION_GUIDE.md §2](../../AI_COLLABORATION_GUIDE.md)：PRD 高於架構提案、既有程式與頁面示範。本文件不新增業務決策。待決問題先依本次授權保存在此，由 Supervisor 路由至既有產品決策流程；未越界修改 `PHASE1_OPEN_QUESTIONS.md`。

## 2. 正式依據：已知事項與不能推導的事項

| 來源與位置                                                                                                                                                                                                                                                             | 已明確的要求                                                                                                                                                                                  | 尚不能推導為通用補貼規則的部分                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [PRD](../../phase1_prd_detailed_v1.md) §9.4.8（L980–995）、§9.8.4（L1352–1363）                                                                                                                                                                                        | 司機可查 subsidy reimbursement；收益／扣補差須回查訂單與計費版本；平台優惠不得轉嫁司機；補差須回查補貼政策版本。                                                                              | 未定義政策建立欄位、通用付款方／受益方、輪椅或夜間獎勵的觸發及計算。                                                           |
| [PRD](../../phase1_prd_detailed_v1.md) §17.1（L1877–1882）                                                                                                                                                                                                             | 明列 driver fee plan 與 subsidy policy 未先定義會造成對帳爭議。                                                                                                                               | 不是可直接實作的政策內容或預設值。                                                                                             |
| [SA](../../phase1_system_analysis_v1.md) §7.6、§10.7；[Service Contracts](../../phase1_service_contracts_v1.md) §3.11（L686–741）；[Migration Plan](../../phase1_migration_plan_v1.md) 財務導入內容（L211–232）                                                        | 財務負責 statement、fee plan、reimbursement 與 snapshot；已發佈 fee plan／pricing 不得原地改寫；補差帶版本快照；補差可追溯訂單與批次。                                                        | 未定義補貼規則獨立生命週期或與計價／費率版本的綁定方式。                                                                       |
| [正式決策表](../../phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/01_decision_tables.md) §1.16.1–1.16.2（L246–265）                                                                                                                                                 | 平台承擔且不得轉嫁司機的乘客優惠、企業合約指定平台補貼需補差；外部平台已吸收的折扣預設不補差；fixed fare 依補貼政策；無明確政策需人工核准。Forwarded 收入預設僅鏡像，不能自行計算本地服務費。 | 未定義適用條件欄位、金額／比例算法及上限、人工核准的政策登錄形式。不能從「是／否」推導每趟補多少。                             |
| [正式驗收場景](../../phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/02_acceptance_scenarios_gherkin.md) SC-031、SC-032（L473–495）；[API Example](../../phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/03_api_examples_and_error_contracts.md) §3.12（L589–605） | 對帳顯示 gross、fee、subsidy、net；平台負擔折扣不得從司機 net 扣除，依 plan 必要時建立補差。                                                                                                  | `subsidy_minor: 25000` 是收益回應範例，非補貼規則預設金額或規則 API。                                                          |
| [司機多平台產品規格](../01-product/driver-app-multi-platform-product-spec-20260507.md) §5.7（L465–500）                                                                                                                                                                | 依平台顯示 gross／service fee／subsidy／net；owned 與 forwarded shadow 不得混為同一帳務權威。                                                                                                 | 顯示需求沒有定義 subsidy 如何由管理規則產生。                                                                                  |
| [車行與分潤設計](fleet-agency-intermediary-and-revenue-share-design-20260606.md) §2、§5                                                                                                                                                                                | §2 描述當時 platform ↔ driver 的基線；§5 提議 agency share 由平台 service fee 切出，不從 driver net 切出。                                                                                    | 此文是含待決項的車行設計，§2 不是今日實作現況證明；agency share 不能直接改稱 subsidy，也不能據此推定車行是本任務的補貼收款人。 |
| [System Design Decision Packet](phase1_system_design_decision_packet_for_dev_team_20260422.md) §3.5、§3.6（L181–238）                                                                                                                                                  | canonical finance record 保存 payer、partner／tenant、driver、subsidy／adjustment、settlement 與 audit；司機顯示 gross／fee／subsidy／net。                                                   | 未給通用 subsidy policy 的欄位、算法或規則管理流程。                                                                           |
| [合作方資格與機場接送規格](partner-eligibility-airport-transfer-spec-20260519.md) §5、§6（L111–147）、§8（L193–198）                                                                                                                                                   | 權益資格與 booking 綁定；補貼於 billing 套用至 booking total，金額取 partner program 的已發佈費率，版本由平台後台 pricing module 管理；補貼對帳另有範圍。                                     | 不能把權益減價直接等同司機額外收入；未定義本任務獨立補貼規則如何引用／取代 program rate。                                      |
| [信用卡機場接送需求](../01-product/credit-card-airport-transfer-requirements-20260610.md) §3.5 FR-STL-1–4、§3.6 FR-PRG-1（L81–90）                                                                                                                                     | sponsor／issuer 支付權益補貼，方向為 issuer-pays-DRTS；保留 benefit-reference；司機 payout 保持完整；program 有 issuer、coverage、benefit、quota。                                            | 已知合作方案的出資與金流，不代表輪椅／夜間規則也由 issuer 支付；未決定是否共用同一政策模型。                                   |

## 3. 現有程式核對（輔助證據，不替代產品規格）

核對以下實際 symbol／呼叫端，避免沿用舊摘要：

- [pricing/page.tsx](../../apps/platform-admin-web/app/pricing/page.tsx) 的 `FALLBACK_SUBSIDY_ROWS`（L342–364）、`buildSubsidyRows`、`buildHistoryRows`、`PricingPage`：仍在本輪版本產生輪椅 `sb_v04` 與機場夜間 `sb_v05`，並提供補貼表格與歷史示範資料。建立補貼草稿按鈕停用，`publishSupported` 僅允許 passenger／driver。上個任務完成的是司機費率發佈與補貼操作停用，**不能因此宣稱補貼列已來自正式 API**。
- [translations.ts](../../apps/platform-admin-web/lib/translations.ts) 的 `pricing.subsidy.amount.wheelchair`、`pricing.subsidy.amount.airportNight`：示範 NT$180／趟及票價加成 12%。`service=wheelchair`、`service=airport && hour∈[22,5]` 與示範日期沒有找到對應正式政策決議，不可當作預設值匯入。
- [contracts/index.ts](../../packages/contracts/src/index.ts) 的 `DriverFeePlanRecord`、`DriverStatementLineRecord`、`DriverStatementRecord`、`ReimbursementItemRecord`（L5867 起）：有 `reimbursementMode`、`subsidy: MoneyAmount` 與報銷資料，未定義通用補貼規則／版本的管理契約。
- [billing-settlement.controller.ts](../../apps/api/src/modules/billing-settlement/billing-settlement.controller.ts) 的 driver-fee-plans 與 reimbursements routes；[admin-client.ts](../../apps/platform-admin-web/lib/admin-client.ts)、[api-client/index.ts](../../packages/api-client/src/index.ts) 與 [app.module.ts](../../apps/api/src/app.module.ts)：既有計價、司機費率、報銷批次入口不能提供本任務所需的補貼規則列表／草稿／發佈／版本紀錄。搜尋 `apps/api/src/modules` 亦未找到補貼規則 controller。
- [billing-settlement.service.ts](../../apps/api/src/modules/billing-settlement/billing-settlement.service.ts) 的 `createStatementLine`（L4525 起）將 trip subsidy 加入 driver net；`createReimbursementItems` 依 `platformFundedDiscount` 建項，並非從 subsidy 欄位直接建項。`mapLiveTripToSettlementSnapshot`（L4859 起）對 card-benefit trip 建立 `platformFundedDiscount`，`subsidy` 為 0。這證明欄位不能直接互換，**不表示本任務要更改或已驗證這些結算行為**。
- [settlement-matrix.ts](../../apps/api/src/modules/billing-settlement/settlement-matrix.ts) 的 `partner_airport`、`forwarded_shadow`；[settlement-statement.types.ts](../../apps/api/src/modules/billing-settlement/settlement-statement.types.ts) 的 `SettlementStatementLine`：合作方補貼與司機收入各有帳務方向及權威，不能僅因同名而共用。

## 4. 必須先決定的問題

以下均為**未決問題**，列出的選項不是提案或預設。請 Supervisor 交產品／業務決策者逐項回答，並給正式決議來源；只重述「做 CRUD」不足以解除 blocker。

1. **規則涵蓋哪種補貼？** 這個分頁管理司機優惠補差、額外服務獎勵、乘客減價、合作方案權益，或明確列出的多種政策？合作方權益是否仍只由已發佈的 program pricing 管理？輪椅與機場夜間是否確為要上線的政策，還是僅需移除示範？
2. **誰出錢、補給誰？** 對每種政策明定出資者（平台、企業租戶、issuer／其他 sponsor）與直接收款／受益對象（司機、車行、乘客、DRTS）。哪些必須綁 tenant／partner program／contract？若有共同出資，責任分攤如何表達？已知 issuer-pays-DRTS 的權益金流不能自動延用至其他政策。
3. **適用條件與權威來源？** 支援哪些 service product、order domain／source、區域、對象或 partner program？輪椅依車輛能力、預約服務需求還是實際履約判定？機場使用哪個機場判定來源？夜間按哪個事件時間、時區及跨午夜邊界？取消、未履約及 forwarded 訂單可否適用，例外依哪份合約？本輪不把示範 trigger 字串當作可執行條件語法。
4. **金額或比例的定義？** 固定金額是否每趟、每人或其他單位，幣別與精度為何？比例的基底是原票價、折後票價、平台服務費還是其他金額？是否有上下限、四捨五入、quota／預算限制？輪椅 180 與機場夜間 12% 是否有正式核准來源？沒有就不能保存為正式預設政策。
5. **生效期間與版本選擇？** 生效／失效是日期還是時間戳、何時區、邊界是否含端點？以預約、接送、完成或結算時間選版本？是否允許預排、回溯及無限期？同一條件重疊政策是相加、擇一或拒絕發佈，與 partner rate／乘客折扣的優先序為何？這些會直接決定發佈驗證，不能留給未來結算端猜測。
6. **與既有財務欄位的關係？** 每種規則結果應對應 `DriverStatementLineRecord.subsidy`、`platformFundedDiscount`／reimbursement、合作方 `subsidisedAmount` 或獨立項目中的哪一個？同一優惠跨 booking、司機、issuer 帳務如何識別並避免重複補貼？是否須記錄 subsidy policy version 及與 pricing／fee plan version 的關聯？只要求關係契約，本任務不實作結算套用。
7. **草稿與發佈的產品生命週期？** 任務已指定 platform-admin 權限、發佈理由及稽核，這些不是待決；仍需確認一條規則的穩定識別、草稿是否可改／刪、發佈後只能新版本或可撤銷／停用、是否另需核准者。發佈與實際生效的關係、被取代版本如何在歷史顯示，也須確定。
8. **第一版範圍與驗收資料？** 請提供至少一個已核准的完整政策案例（出資方、受益方、適用／不適用條件、金額算法、生效期間、帳務關係），以及重疊／失效政策的預期處理。若只核准其中一類，明定其餘類型是否不開放。據此才能選定列表、草稿、發佈、版本 API 的最小有效契約與測試。

## 5. 驗證與未完成驗收

本輪只有文件變更，依協作規範 §0.7 做來源、內容與格式核對，不新增常數比較測試或鏡像測試。沒有執行產品 runtime、PG、browser／E2E、安裝或部署，也未啟動任何服務。

| Finding／驗收項                                          | 原始碼依據與修改位置                                               | 舊版重現 → 本輪結果                                      | 命令、版本與證據                                                                                                                                                                                                      | 未驗項與具體限制                                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---- | ---- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| 規格不足須先列問題並停止                                 | §2 正式來源；§4 問題 1–8；修改僅此文件                             | 不適用行為重現；靜態核對確認只有部分財務約束，缺規則語意 | 核對版本 `c50b7b211b4e60c0802cc550e4ce3e6726587b85`；來源及 symbol 見 §2–3                                                                                                                                            | 等產品決議，不能聲稱 API 或 UI 已完成                                                            |
| 輪椅／夜間示範不是正式政策                               | `FALLBACK_SUBSIDY_ROWS`、`buildSubsidyRows`、translations 金額 key | 靜態確認仍由前端產生；未改動產品碼                       | `rg -n -i 'subsid                                                                                                                                                                                                     | 補貼                                                                                             | 補助 | 輪椅 | 夜間'` 搜尋 §2–3 所列正式文件、contracts、API modules、client、pricing 與 migrations；再讀各命中章節／symbol | 沒有真實政策或資料，未做 runtime／端對端驗收 |
| 文件內容、來源與格式                                     | 此文件連結、章節、問題與任務 scope                                 | 來源／symbol 人工逐項核對；24 個本地 Markdown 引用均存在 | `timeout 30s python3` 解析本文件連結並以 `Path.is_file()` 核對：exit 0，24 references／0 missing；Prettier 3.8.2 格式化 exit 0。提交時另以 Prettier check 與 staged diff whitespace check 核對，結果隨 blocker 留存。 | 不把文件檢查視作產品功能驗收；未執行產品測試，因本輪無行為變更                                   |
| `admin_subsidy_rules_20261211_merged_with_ci_and_review` | 本任務 required acceptance                                         | **未滿足**                                               | 本輪只提交規格 blocker 證據；未送交實作 candidate                                                                                                                                                                     | 補貼規則尚未實作；同 SHA 獨立 review、CI、merge 及 acceptance 均未完成，文件 PR 不代表此驗收完成 |

## 6. 解除 blocker 後的接續點

Supervisor 收到本文件後，先取得 §4 決議並更新正式規格。Owner 從此 artifact 延續，核對與既有 pricing／fee plan／partner program 契約及 callers 的關係，再於授權 scope 內實作。需要新表時才依 `schema-allocation.json` 流程檢查 migrations 與 open PR 分配版號；本輪未占用版號。需要 scope 外檔案時先由 Supervisor 協調擴 scope。

完成後須呼叫正式函式／元件的回歸測試；PG 行為用正式 schema 與 repository，遵守 VM 限制與 timeout。產品 candidate 依全 SHA、普通 push、指定 reviewer、同 SHA CI 與 merge 證據走既有 lifecycle；目前保持 blocker，不能以文件提交呼叫 `done` 或發佈產品。
