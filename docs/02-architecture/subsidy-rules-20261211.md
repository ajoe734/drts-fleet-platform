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

## 4. 管理介面與發佈交易

原規格核對於 `47ec132e0` 完成，24 個連結、Prettier 與空白檢查通過。2026-12-15 以 `610d5af78d638c78b8a8c5f5c56624a199d32911` 為實作基線，核對 migrations、分配表與 GitHub 開放中 PR 的變更檔案，最高為 V0148。先在 `f58b218d2` 記錄決議與初始分配，再新增補貼規則表。

交審前複查時，[PR #4034](https://github.com/ajoe734/drts-fleet-platform/pull/4034) 已使用 V0149 並送審。第一次核對 241 個開放 PR 時發現 #3758 與該 PR 重號。先在 `1dca13a05` 將本任務的[分配](../04-uat/system-remediation-20260906/schema-allocation.json)改為 V0150，再將尚未合併的[補貼規則 migration](../../infra/migrations/V0150__subsidy_rules.sql) 改名，SQL 內容不變。

[SubsidyRuleController](../../apps/api/src/modules/subsidy-rule/subsidy-rule.controller.ts) 使用既有 [platform-admin 路由政策](../../apps/api/src/common/auth/auth.policy.ts)。查詢需 `foundation:read`，操作需 `foundation:write`。唯一政策種類為 `platform_discount_reimbursement`。管理者只輸入生效區間與發佈理由，[契約](../../packages/contracts/src/subsidy-rule.ts) 拒絕額外政策參數或自填身分。

| /api/platform-admin/subsidy-rules | 行為                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------- |
| GET                               | 全部草稿與已發佈版本                                                         |
| GET /versions                     | 依發佈時間倒序列出已發佈版本，含操作者、理由、稽核 ID 及期間                 |
| POST                              | 以 effectiveFrom 與選填 effectiveTo 建草稿，伺服器分配 version，刪除後不重用 |
| PATCH /:version                   | 以 revision 核對草稿，更新區間並遞增 revision                                |
| DELETE /:version?revision=…       | 只刪除對應修訂的草稿                                                         |
| POST /:version/publish            | 核對 revision，去除 reason 前後空白，從 CurrentIdentity 取得平台管理員並發佈 |

[SubsidyRuleRepository](../../apps/api/src/modules/subsidy-rule/subsidy-rule.repository.ts) 直接讀寫 `billing.subsidy_rules`。草稿遭其他人修改、刪除或已發佈時回傳 409 `SUBSIDY_DRAFT_CHANGED`。PG 以 GiST 排除約束處理並行發佈，重疊回傳 409 `SUBSIDY_PERIOD_OVERLAP`，保留草稿。例如台北時間 1 月 1 日零時到 2 月 1 日零時的版本可銜接 2 月 1 日零時起的版本，提早一秒即衝突。

發佈與 [AuditLogRepository.append](../../apps/api/src/modules/audit-notification/audit-log.repository.ts) 在同一個 DatabaseService 交易中提交或回滾。保留 audit_id 和完整發佈快照，依 [V0080](../../infra/migrations/V0080__audit_log_immutability.sql) 維持既有稽核封存邊界，不加阻擋封存的跨表外鍵。無持久化儲存時回傳 503，畫面停用操作且不代入示範列。

依[正式 API 範例 §3.2.6](../../phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/03_api_examples_and_error_contracts.md)與[共用冪等規範 §2](phase1-idempotency-foundation.md)，建立、修改及發佈都支援重送。本版採用 [IdempotencyService](../../apps/api/src/common/idempotency/idempotency.service.ts) 的預設必填模式。管理後台為每次操作產生 `Idempotency-Key`，同一表單重試相同內容時沿用。改變送出的內容或重新開啟表單會產生新 key。

- `SubsidyRuleRepository.executeCommand` 依平台管理員、HTTP 方法和含版本的實際路徑隔離 key。相同 key 和相同指令會取回原始資料與狀態碼（POST 201、PATCH 200），並帶 `X-Idempotent-Replay: true`。同一範圍改用不同內容會得到 409 `IDEMPOTENCY_KEY_REUSED`。缺少 key 或留白會得到 400 `IDEMPOTENCY_KEY_REQUIRED`。
- [V0079](../../infra/migrations/V0079__shared_idempotency_records.sql) 的重送紀錄與規則、發佈稽核共用資料庫交易，任一寫入失敗時一起回滾。刪除仍由版本和修訂號保護。

## 5. 逐項驗證

最新檢查和重送修正見 §5.3。下表及 §5.1–5.2 保留初版與改號時的驗證結果。

前次為規格阻礙，無退修候選。產品碼為 `2ec4bacbfa226e2c195eacdd35ea3a0dcc304981`，`4be676f9d24e91af717e1e68992ce3e4597861d8` 只將介面測試改成等待 React 完成初始載入。初版 `95bcdce1183652a8cf32772625a57dcb30d7ae1f` 在交審前發現跨 PR 的 migration 版號衝突。改號後的完整候選 SHA 以 PR #3758 及任務狀態為準。

| 驗收項                                                   | 依據與舊版行為                                                                                                                                        | 修正與結果                                                                                                                                                                                                                       | 待驗項                                                                              |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 第一版只管理平台優惠補差                                 | §1–3 與 `47ec132e0` 的八項問題。舊補貼及歷史分頁產生兩筆示範                                                                                          | 已刪除示範列、金額文案和虛構發佈者。訂單、合作方權益、對帳、結算均未改。UI 測試核對空表與發布紀錄                                                                                                                                | 不包含實際入帳                                                                      |
| API、操作身分與輸入                                      | 基線無此 API。[測試](../../apps/api/tests/unit/subsidy-rule.test.ts) 呼叫 BootstrapAuthGuard 及正式 controller                                        | 六條路由的管理員與跨租戶案例、唯讀寫入拒絕、無效期間、額外政策欄位、身分覆寫、缺理由、等值時區與儲存失效等 16 項通過                                                                                                             | 本機無 DATABASE_URL，PG 1 項跳過                                                    |
| 草稿競爭、發佈、稽核與版本                               | [V0150](../../infra/migrations/V0150__subsidy_rules.sql) 無初始列，沿用 V0009、V0139 稽核欄位                                                         | 同一測試檔的 PG 案例使用正式 repository，含過期修訂、稽核寫入失敗回滾、首尾相接、重疊、無迄日、歷史與變更拒絕。以外層交易回滾測試資料                                                                                            | 須讀取 hosted CI 在正式 migrations 後的 Product API unit tests 結果，未宣稱本機通過 |
| 後台操作與歷史                                           | `dba5fe695` 以 [UI 案例](../../apps/platform-admin-web/tests/unit/admin-subsidy-rule.test.ts) 的 `-t 'creates, edits'` 重現有寫入權仍停用建立，exit 1 | [SubsidyPanel](../../apps/platform-admin-web/app/pricing/subsidy-panel.tsx)、PricingPage 與 ApiClient 實際運作，僅替換 Next 外殼、身分及 HTTP 邊界。驗證台北時間、增修刪、理由、衝突、歷史讀取與唯讀，連同舊司機費率共 11 項通過 | jsdom 元件測試，未跑瀏覽器或 E2E                                                    |
| `admin_subsidy_rules_20261211_merged_with_ci_and_review` | 原草稿 PR #3758 的文件檢查不涵蓋產品                                                                                                                  | 已完成下列本機檢查                                                                                                                                                                                                               | 等候同 SHA CI、Claude2 獨立審查、合併及驗收紀錄                                     |

### 5.1 改號後驗證（2026-12-15）

- 以 `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open&per_page=100'` 取得 243 個開放 PR 的 head。逐一以 `git ls-tree` 及 `git show` 核對各自的 `infra/migrations` 和分配表。基線 `421322ca8` 最高為 V0148。除 #3758 舊版和 #4034 外，沒有其他 SQL 或分配占用更高版號。#4034 的 `14fe4a8fb6b0239989b732d8e13d686251084e45` 新增語音 SQL，未修改配號表。該檔仍由原任務負責。
- `git diff 95bcdce11..c689e090f` 涵蓋配號、SQL 改名、repository 和測試註解及本文，共五檔。未提交修改為零。`2e3ec8b7a` 合併 `origin/dev`，未改寫舊提交。`public_fare_management_allocations` 的本任務只有一筆，版號及檔名與磁碟上的 `V0150__subsidy_rules.sql` 相符。全庫搜尋舊 SQL 檔名無命中。
- 將 #4034 的 `V0149__voice_handoff_reason_capacity.sql` 與各版的補貼 SQL 分別置於同一空目錄。用下列 Bash 指令只讀取 [db-apply.sh](../../operations/database/db-apply.sh) 中的正式函式。舊版 `95bcdce11` 讀出兩筆同號，唯一性檢查 exit 1。改號後 `2e3ec8b7a` 讀出 V0149 與 V0150 各一筆，exit 0。`cmp` 比對新舊補貼 SQL，exit 0，SHA-256 均為 `2e224b72b38dce7e714791eead29fe5e2a5ae7cecf001d82f411bc8383ffb380`。這項檢查不執行 SQL。

```bash
# MIGRATIONS_DIR 指向該組兩份 SQL 的目錄
source <(sed -n '/^load_migration_metadata() {$/,/^}$/p' operations/database/db-apply.sh)
load_migration_metadata
trap 'rm -f "$MIGRATION_METADATA_FILE"' EXIT
cat "$MIGRATION_METADATA_FILE"
awk -F '\t' 'seen[$1]++ {exit 1}' "$MIGRATION_METADATA_FILE"
```

- `2e3ec8b7a` 依 §5.2 重跑後台兩檔，11 項通過。根目錄五檔另加 `tests/unit/system-remediation/sr-qa-finance-001/c076-fee-plan-pricing.test.ts`，統一用 `timeout 300s`、`--no-file-parallelism --testTimeout=30000`，六檔共 93 項通過。合約與授權套件建置、API、client 及後台型別檢查均 exit 0。
- `7ade84f9e` 增補兩項 API 測試。兩個不同時區的端點代表同一瞬間時，新增及修改均遭拒。使用未連接儲存的正式 AuditLogRepository 呼叫六個 API，包含有效的發布命令，均由正式 SubsidyRuleRepository 回傳 503。以 §5.2 API 指令加 `--reporter=verbose` 重跑，16 項通過、1 項 PG 跳過。ESLint 與 i18n 均 exit 0。本機去重共 **120 通過、1 跳過**。交付提交只更新本文。
- 舊版 `95bcdce11` 的 Ops runs `49535901175`、`49535901212` 已通過，CI `49535901242` 與 integration trunk `49535901228` 在本輪查詢時仍排隊。這些 run 均不作為新版證據。新版需在 [CI](../../.github/workflows/ci.yml) 核對兩個 Product API unit tests shard 的 Apply migrations、測試結果及 JSON 報告，確認 `publishes disjoint immutable versions and the matching audit atomically` 實際通過。完整 `ci-integ` 由交接後的 GitHub bus 觸發，另需同 SHA 綠燈、Claude2 核准及合併證據。

### 5.2 初版重跑方式與結果

使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4。從工作樹根目錄執行。開發 VM 未啟動服務、PG、Docker 或瀏覽器，未安裝依賴或部署。

- `timeout 150s node_modules/.bin/vitest run --root apps/api --config ../../vitest.config.ts tests/unit/subsidy-rule.test.ts`，exit 0，14 通過、1 跳過。載入根設定以解析本工作樹的共用套件。
- `timeout 360s pnpm --filter @drts/platform-admin-web exec vitest run tests/unit/admin-subsidy-rule.test.ts tests/unit/admin-pricing-driver-fee-publish.test.ts --no-file-parallelism --testTimeout=30000`，exit 0，11 通過。初次串接時，錯誤 fixture 缺 retryable 與 trace_id，且工作區載入提示過早消失。已依正式錯誤格式修正 fixture，並等候清單回傳。合併回歸時曾在初次載入與預設 5 秒上限逾時（exit 1），改用 React act 等候初始讀取及 30 秒單例上限重跑。
- `timeout 210s node_modules/.bin/vitest run --no-file-parallelism tests/unit/pricing-draft-and-publish-reason-20261015 tests/unit/system-remediation/sr-qa-governance-001/c103-partner-schemes-pricing.test.ts tests/unit/system-remediation/sr-recovery-contracts-20260911 tests/unit/system-remediation/sr-partner-notify-con-20260917 tests/unit/push-channel-sd-20261006`，86 通過，既有乘客定價 3 項超過 5 秒，exit 1。以 `timeout 300s node_modules/.bin/vitest run tests/unit/pricing-draft-and-publish-reason-20261015 --testTimeout=30000 --no-file-parallelism` 重跑完整失敗檔，4 項全通過，exit 0。五檔去重共 89 項通過。
- `timeout 200s pnpm --filter @drts/contracts build`、`timeout 100s pnpm --filter @drts/control-plane-auth build` 及 `timeout 300s node_modules/.bin/tsc -p <config> --noEmit --incremental false`（apps/api/tsconfig.json、packages/api-client/tsconfig.typecheck.json、apps/platform-admin-web/tsconfig.json）均 exit 0。
- 變更的 TS／TSX 以 `timeout 180s node_modules/.bin/eslint <files> --max-warnings=0` 檢查，`timeout 180s node tools/ci/i18n-guard.mjs` 掃描 809 個檔案，均 exit 0。格式、文件連結、提交 trailer 與差異檢查另於交付時核對。

### 5.3 建立、修改與發佈重送（2026-12-15）

`a5023acfe86a2dbd4e7c5e1a69fadef835bfbfd7` 在交審前的 [CI 49544783256](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49544783256) 出現建立草稿未防重複的問題。兩個 API shard 的 migration 與測試均通過，報告 16895868679 的補貼 17 項含 PG 發佈案例（44 ms）全部通過。後台報告 16897500144 的補貼 4 項通過。這些結果只適用於修正前的版本。

| 觸發情境                               | 舊版重現                                                                                                                                                                                                                                                                                                                                                                                                                        | 修正位置與結果                                                                                                                                                                                            | 待驗項                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 重送建立指令可能新增第二份草稿         | [root shard 1/4](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49544783256/job/152599847503) 報告 16898804417 只有 [guard L497](../../tests/security/idempotency-regression-guard.test.ts#L497) 失敗。對 `a5023acfe` 跑 `timeout 120s node_modules/.bin/vitest run tests/security/idempotency-regression-guard.test.ts --no-file-parallelism --reporter=verbose`，exit 1，唯一命中 `SubsidyRuleController#create` | `030d1469f` 接上正式 IdempotencyModule、管理員驗證與交易，原 guard 5 項通過，exit 0。未調整測試清單                                                                                                       | 新 SHA 的 root shard 和 API PG 測試   |
| 管理端收不到回應後重試                 | 依 §5.2 的後台指令只跑補貼檔。`ef9793678` 加 `-t 'reuses a lost\|preserves the draft'`，兩個 POST 沒帶 key。`2d3d054d4` 加 `-t 'creates, edits'`，PATCH 沒帶 key。兩次均 exit 1                                                                                                                                                                                                                                                 | `431c4a304` 及 `1b38cd8d8` 在 SubsidyPanel 和 ApiClient 傳遞 key。jsdom 透過實際表單及 HTTP 請求驗證重試、變更內容及重開表單，補貼 5 項通過                                                               | 未執行瀏覽器測試                      |
| 操作者、路徑或內容不同，或發佈稽核失敗 | 舊版沒有重送紀錄，無法重播原始結果                                                                                                                                                                                                                                                                                                                                                                                              | `855fd7b72` 及 `1b38cd8d8` 使用正式 controller、repository 與 V0079/V0150，僅以 spy 接收 HTTP 狀態和標頭。新增跨實例草稿重送、管理員隔離與衝突測試，擴充發佈案例檢查同 key 重試、修改後修訂號、稽核及版本 | 本機缺少 DATABASE_URL，兩項 PG 均跳過 |

`1b38cd8d82a5e97bbb33b558b5daef82d0727bfd` 是本輪程式與測試的最終版本。沿用 §5.2 的工具版本與指令，以下各組均 exit 0，共 **175 通過、2 跳過**。

- API 指令加 `--reporter=verbose`，17 通過、2 跳過。後台兩檔加 `--reporter=verbose`，timeout 300s，12 通過。
- 根目錄使用 `timeout 360s node_modules/.bin/vitest run --no-file-parallelism --testTimeout=30000`，在 §5.1 六檔上加入 `tests/security/idempotency-regression-guard.test.ts`、`tests/unit/idempotency-foundation.test.ts`、`tests/unit/client-idempotency.test.ts`、`tests/unit/system-remediation/sr-qa-ux-001/c117-idempotency-deduplication.test.ts`，共 146 通過。
- 本輪首次 API 型別檢查時工作樹缺少兩個共用套件的 dist 宣告檔，exit 2。建置 contracts 和 control-plane-auth 後，三套型別檢查、ESLint、i18n 及 Prettier 均通過。重查 dev `e2dd20654` 與 248 個開放 PR，只有 #3758 使用 V0150。
- `admin_subsidy_rules_20261211_merged_with_ci_and_review` 仍待修正後的候選 CI、Claude2 核准、合併及驗收。須從同 SHA 的 API shard JSON 確認 `deduplicates draft creation by administrator, path and key across repository instances` 和 `publishes disjoint immutable versions and the matching audit atomically` 都實跑通過。
