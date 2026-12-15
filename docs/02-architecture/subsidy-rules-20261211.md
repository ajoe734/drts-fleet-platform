# 平台後台補貼規則與版本管理

`ADMIN-SUBSIDY-RULES-20261211` 由 Codex2 接續 Codex 的 PR #3758，交 Claude2 審查。
前置任務 #3744 已合併。2026-12-11 的規格核對與八項問題保存在 `47ec132e0121571d3c68ed84c1955d91451728a6`。2026-12-15 任務卡第 1、2 條解除原規格阻礙，以下區分決議與推定。

## 1. 第一版範圍

**使用者決議（2026-12-15）**　僅開放「平台優惠補差」。平台出錢，補給司機，金額等於平台負擔的乘客折扣。從補貼及歷史分頁移除未經核准的輪椅 NT$180／趟與夜間機場 12% 示範，不匯入任何預設資料。輪椅、夜間、車行、乘客及其他補貼類型皆不開放。

**Supervisor 依正式規格推定的預設（任務卡第 2 條，未經使用者逐題確認）**

1. 依決策表 §1.16 與 SC-032 限已完成的 owned 行程。取消未履約、forwarded、外部平台已吸收的折扣不適用。合作方權益仍由 program pricing 管理。§1.16.2 另列企業合約指定平台補貼，保留其合約義務，本版不管理該類規則。
2. 平台負擔的折扣全額（100%）按原幣別、[MoneyAmount](../../packages/contracts/src/index.ts) 的整數最小單位 amountMinor 補給司機。沒有可調比例、上限或預算。
3. 生效區間含起不含迄，迄可省略。畫面以 Asia/Taipei 輸入及顯示，API 使用帶時區的時間戳。已發佈的區間可首尾相接，發佈時拒絕任何重疊。無迄日的版本會占用其後所有時段，發佈前須確認。
4. 可增修、刪除草稿。發佈後保留每個版本，不得改寫或刪除，變更須另建草稿並發佈新版本。發佈紀錄與生效時間分開。
5. 平台管理員一人即可發佈，須提供非空白理由，記錄真實操作者、時間與版本的稽核軌跡，無第二核准者。

本任務只管理規則與版本。對帳、結算、選取行程事件時間與入帳去重均不在範圍內，不動司機收益、合作方帳務或報銷批次。將來套用時仍須遵守 PRD §9.8.4 的訂單與版本追溯要求。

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

## 3. 實作前基線（#3744 合併後，c50b7b211）

核對以下實際 symbol／呼叫端，避免沿用舊摘要：

- [pricing/page.tsx](../../apps/platform-admin-web/app/pricing/page.tsx) 的 `FALLBACK_SUBSIDY_ROWS`（L342–364）、`buildSubsidyRows`、`buildHistoryRows`、`PricingPage`：在基線版本產生輪椅 `sb_v04` 與機場夜間 `sb_v05`，並提供補貼表格與歷史示範資料。建立補貼草稿按鈕停用，`publishSupported` 僅允許 passenger／driver。上個任務完成的是司機費率發佈與補貼操作停用，**不能因此宣稱補貼列已來自正式 API**。
- [translations.ts](../../apps/platform-admin-web/lib/translations.ts) 的 `pricing.subsidy.amount.wheelchair`、`pricing.subsidy.amount.airportNight`：示範 NT$180／趟及票價加成 12%。`service=wheelchair`、`service=airport && hour∈[22,5]` 與示範日期沒有找到對應正式政策決議，不可當作預設值匯入。
- [contracts/index.ts](../../packages/contracts/src/index.ts) 的 `DriverFeePlanRecord`、`DriverStatementLineRecord`、`DriverStatementRecord`、`ReimbursementItemRecord`（L5867 起）：有 `reimbursementMode`、`subsidy: MoneyAmount` 與報銷資料，未定義通用補貼規則／版本的管理契約。
- [billing-settlement.controller.ts](../../apps/api/src/modules/billing-settlement/billing-settlement.controller.ts) 的 driver-fee-plans 與 reimbursements routes；[admin-client.ts](../../apps/platform-admin-web/lib/admin-client.ts)、[api-client/index.ts](../../packages/api-client/src/index.ts) 與 [app.module.ts](../../apps/api/src/app.module.ts)：既有計價、司機費率、報銷批次入口不能提供本任務所需的補貼規則列表／草稿／發佈／版本紀錄。搜尋 `apps/api/src/modules` 亦未找到補貼規則 controller。
- [billing-settlement.service.ts](../../apps/api/src/modules/billing-settlement/billing-settlement.service.ts) 的 `createStatementLine`（L4525 起）將 trip subsidy 加入 driver net；`createReimbursementItems` 依 `platformFundedDiscount` 建項，並非從 subsidy 欄位直接建項。`mapLiveTripToSettlementSnapshot`（L4859 起）對 card-benefit trip 建立 `platformFundedDiscount`，`subsidy` 為 0。這證明欄位不能直接互換，**不表示本任務要更改或已驗證這些結算行為**。
- [settlement-matrix.ts](../../apps/api/src/modules/billing-settlement/settlement-matrix.ts) 的 `partner_airport`、`forwarded_shadow`；[settlement-statement.types.ts](../../apps/api/src/modules/billing-settlement/settlement-statement.types.ts) 的 `SettlementStatementLine`：合作方補貼與司機收入各有帳務方向及權威，不能僅因同名而共用。

## 4. 實作與驗收紀錄

原規格核對於 `47ec132e0` 完成，24 個文件連結、Prettier 與空白檢查通過，當時未執行產品測試。2026-12-15 以 `610d5af78d638c78b8a8c5f5c56624a199d32911` 為實作基線，核對 migrations、分配表及 GitHub open PR 的變更檔案，最高為 V0148，預留 V0149。尚無實作候選或退修紀錄。

`admin_subsidy_rules_20261211_merged_with_ci_and_review` 尚待同一候選的 CI、獨立審查、合併與驗收紀錄。
