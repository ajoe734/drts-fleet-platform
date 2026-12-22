# DRTS 未完成工作項目與單一路徑收斂規劃 — 2026-12-15

驗證與規劃：ChatGPT。基線為 dev 的完整 SHA `1a245e19e00bc62a1c4f4794f7da03d6568e0baa`；日期採 Asia/Taipei。

本文件把已盤點缺口寫成可實作、可驗收、可接回原任務的工作內容。共有 **43 份工作說明：18 份語音／整合、15 份既有音訊卡、10 份平台切片**。V01 是本輪已實作的清理候選；P03 的舊 stub 也已清，剩讀模指標。其餘包括程式缺口、開放候選與同版驗收，不能混稱全都尚未開發。

**Vxx/Axx/Pxx 是本文索引，不是新的 runtime task ID。** 目前未讀到 active ai-status.json，不宣稱已派工、不重設原 owner/reviewer/status、不複製看板。原卡已歸檔時，透過既有後續卡機制保留歷史，不重新註冊舊 ID。

- [本輪驗證、刪碼、測試與書面回饋格式](../04-uat/project-remediation-verification-20261215.md)
- [同內容的機器可讀補充規格](project-remediation-task-supplement-20261215.json)
- [清理的逐組測試承接與未完邊界](../04-uat/voice-factory-cleanup-verification-20261215.md)

> **2026-12-15 後續補充（Claude 複核）：** V15–V18 是核對舊測試對照表時找到的缺口，原本共 39 份。各項第 1 步的「重現」使用正式 domain 與既有 unit harness 的臨時測試，測試未提交；真 PG、HTTP gateway 與 media worker 都沒有實跑。
>
> **2026-12-16 更新（Claude 複核）：** V18 的改單狀態檢查已由 [#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887) 實作，尚未合併，`dev` 仍有缺陷。V18 只剩補測試、真 PG 驗證與轉人工建議，不要另外重做同一個修正。產品已決定：司機出發後不能用語音改單，需要時轉專人處理。
>
> **2026-12-22 更新（Claude 複核）：** 本 PR 已縮為只含規格文件與 `formal-domain-regression.test.ts`。V01 描述的程式清理已由 [#4075](https://github.com/ajoe734/drts-fleet-platform/pull/4075)（2026-12-16）與 [#4229](https://github.com/ajoe734/drts-fleet-platform/pull/4229)（2026-12-21）合併進 `dev`，本 PR 不再刪除程式。V18 的改單狀態檢查已隨 #3887 於 2026-12-21 合併，三處呼叫都在；仍缺已完成／已取消訂單的回歸測試，以及司機出發後拒絕改單時的轉人工建議。V02 的時間窗與排序（`a1398458a`）及 V14 的未知回撥期限（#4171）已在 `dev` 修正，對應的預期失敗案例已改為正常斷言。V15–V17 由 #4316 實作中。後續派工以 [2026-12-20 接續文件](project-supervisor-continuation-20261220.md)為準。

## 1. 如何正式交給開發團隊

1. 原 Supervisor 讀現行及歸檔任務的最小投影，對照 canonical_task_ids；已存在就補規格/驗收，不另派一張相同責任的卡。每個新增 finding 保留原 task、來源 SHA、後續處理與候選歷史。
2. 以現行 assign + TASK_METADATA_JSON / TaskBoardCommandExecutor 等既有流程更新適用欄位並回讀 task_spec_ref、write_scopes、required_acceptance、owner/reviewer。command_note 只寫 next/last_update/log，不能冒充規格更新。
3. 此 JSON 是補充規格，不是可直接匯入舊 VCS wave 的 manifest。不要新增 dispatcher、task board、狀態欄位或另一份案例 ledger；不要用本文件覆寫 current/archived statuses。
4. 實作與審查分人；每項以正式 caller、正向/拒絕/故障、實際 readback 交付。候選完整 SHA、reviewed SHA、actual test checkout、merge、deploy 分開記，未執行/失敗/todo 不算通過。
5. 原有 33 卡/15 卡文件仍保留原快照，涉及本輪已刪檔案的舊 commands/scopes 應改用本文的正式入口。測試來源索引已同步；canonical cases/corpus/預期結果沒有修改。

## 2. 執行順序與並行安排

先完成能暴露真問題的驗收判準與正式關鍵接線，再收第一通完整叫車證據；不要用更多綠色模擬抵銷未完成的業務結果。

| 階段       | 可立即平行的工作                                                                                                                                         | 退出條件                                                              |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 版本與分工 | A01/V13 對回原卡；V04 schema；A06/A07 scenario/evidence；A04 最小真 PBX；P04 退休入口測試遷移                                                            | 原卡、source、write scopes、介面與資源 namespace 清楚；沒有偽造已派工 |
| 產品與元件 | V02/V03/V06/V08 分領域準備；V05 開場同意；V07 recovery候選；V14 callback時間；V18改單狀態檢查；V15轉人工建議；V16/V17防護與補測；P02 driver；A02/A03/A05 | 同一檔一位 writer；真實 schema/domain/媒體元件可接，不等整批才開始    |
| 首通整合   | A13 組真 Asterisk + Worker + live provider + 正式API/PG；A08/A09收據與觀測；V10/V12正負旅程                                                              | VA-B01 從 caller WAV 到唯一訂單/dispatch與返回音訊；no-return負向有效 |
| 展開驗收   | A14 先十smoke再適用77案D2；V11真人/混語並行；P01/P05–P09各交同版結果                                                                                     | 每案必要義務/證據對齊；86分母完整，未跑不隱藏                         |
| 收斂發布   | V09舊入口/embedded層、P04退休app、V13候選/發布/總對帳                                                                                                    | 新候選改動後重跑受影響結果；沒有第二入口，沒有把工具合併算外部驗收    |

階段是可檢查的交付順序，不是整波 barrier。V09/P04 的來源盤點及測試搬遷可以立即做，刪除/主線切換則等依賴已承接。PAX/裝置、企業/Partner、支付/通知與音訊工程沒有共同前置時直接平行。P10 為 Phase 2 獨立能力，不用它阻擋目前計程車語音閉環。

### 共用檔案的單一 writer

| 衝突範圍                                                                                                                                                                                                                                             | 涉及工作                          | 協作方式                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`                                                                                                                                                                                      | V02, V03, V06, V08, V15, V16, V18 | One domain writer serializes function-level changes; other owners prepare contracts/services/fixtures independently.                            |
| `packages/contracts/src/voice-agent-tools.ts`<br>`packages/contracts/src/voice-callback-operations.ts`                                                                                                                                               | V03, V04, V14                     | Contract owner freezes and sequences semantic changes; provider consumers follow the same version.                                              |
| `apps/voice-media-worker/src/server.ts`<br>`apps/voice-media-worker/src/server/native-voice-route.ts`                                                                                                                                                | V05, V07, V09                     | One runtime composition writer; tests/observations and provider leaf changes can proceed independently.                                         |
| `apps/api/src/modules/owned-mobility/owned-mobility.service.ts`                                                                                                                                                                                      | P02, V08                          | Keep dispatch/booking mutations in the canonical writer; no second accept/rebook implementation.                                                |
| `.github/workflows/ci.yml`<br>`.github/workflows/ci-integ.yml`<br>`pnpm-lock.yaml`                                                                                                                                                                   | A12, P04, V09, V13                | CI/integration owner stages agreed changes one at a time; no concurrent broad workflow rewrites.                                                |
| `tests/fixtures/voice-customer-service/`                                                                                                                                                                                                             | V11, A03, A11                     | Original EVAL owner owns shared cases/corpus. This cleanup changes test-source pointers only; no case expectations or denominators are altered. |
| `tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts`<br>`tests/integration/voice-customer-service/r03-qualification.integration.test.ts`<br>`tests/integration/voice-customer-service/r03-confirm-tx-dispatch.integration.test.ts` | V10, V15, V16, V17, V18           | One test writer adds cases in sequence to the shared confirmation harness and PG suites; do not fork another harness.                           |

現有四個名額可安排「整合/版本、領域實作、音訊或平台實作、獨立review」。同一大檔的修改由整合者依序接；其他 agent 可先完成不同檔的元件、測試資料和證據解析。不能為平行而各加一份工具表、API或service。

## 3. 工作總表

| 索引        | 優先度 | 工作                                                                        | 本輪觀察                                                                                                                                                  |
| ----------- | ------ | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [V01](#v01) | P1     | 本輪已做：移除無 caller 的工具工廠、語言 heuristic 與複製資料，保留正式回歸 | implemented_in_this_candidate_pending_review                                                                                                              |
| [V02](#v02) | P1     | 正式查單支援日期、狀態、指代與穩定排序                                      | source_confirmed_implementation_gap                                                                                                                       |
| [V03](#v03) | P1     | 身份驗證方法與實際通道一致，補可用市話流程                                  | source_confirmed_implementation_gap                                                                                                                       |
| [V04](#v04) | P0     | 統一 provider 工具 schema 與正式 validator，定位無效 Geo 提案               | source_contract_gap_and_hosted_invalid_proposals_observed                                                                                                 |
| [V05](#v05) | P0     | 把自然錄音同意接到正式開場語音輪                                            | d1_merged_runtime_caller_wiring_missing                                                                                                                   |
| [V06](#v06) | P0     | 把 Geo 額度、真地圖與普通計程車上車資格接進正式工具                         | atomic_budget_leaf_merged_composition_and_candidate_remaining                                                                                             |
| [V07](#v07) | P1     | 完成正式 native provider 斷線與 pending 命令恢復                            | open_candidate_not_merged                                                                                                                                 |
| [V08](#v08) | P1     | 取消後重訂先驗新方案，補部分成功與補償                                      | preflight_candidate_open_and_followthrough_required                                                                                                       |
| [V09](#v09) | P1     | 移除仍掛在正式啟動組合的舊語音路徑與嵌入式影子工廠                          | executable_legacy_composition_and_embedded_factory_inventory_remaining                                                                                    |
| [V10](#v10) | P0     | 已合併R03修復只做同版正式旅程回歸，不重複開發                               | merged_components_require_integrated_acceptance                                                                                                           |
| [V11](#v11) | P1     | 國台語混用與模糊上車點的能力分層驗收                                        | synthetic_diagnostics_exist_human_and_semantic_acceptance_not_established                                                                                 |
| [V12](#v12) | P1     | LLM主動轉人工、排隊撤回、實際接手與回撥收據閉環                             | formal_primitives_exist_end_to_end_seat_proof_required                                                                                                    |
| [V13](#v13) | P1     | 凍結新整合候選、修正current指標並取得同版發布證據                           | version_alignment_and_delivery_acceptance_remaining                                                                                                       |
| [V14](#v14) | P1     | 回撥未指定時間不能投影成1970，統一dueAt與逾時語意                           | reproduced_formal_projection_defect                                                                                                                       |
| [V15](#v15) | P1     | 產品需專人處理時，把轉人工建議交給模型                                      | domain_reproduced_missing_handoff_suggestion                                                                                                              |
| [V16](#v16) | P2     | 確認後執行前，所有動作統一重驗提案內容雜湊                                  | domain_reproduced_missing_payload_hash_check                                                                                                              |
| [V17](#v17) | P2     | 補測試：訂單缺少資格或需求資料時不得改單                                    | guard_verified_regression_test_missing                                                                                                                    |
| [V18](#v18) | P1     | 確認時重驗訂單狀態：修正改單會改到已完成訂單，並補取消的測試                | domain_reproduced_change_after_completion_defect                                                                                                          |
| [A01](#a01) | P0     | 對回原 15 張音訊卡、開發子卡與現行驗收規格                                  | 原任務群與多個交付 PR 已存在；本次未讀 active runtime board，不能宣稱已登錄本補充規格或已派工。                                                           |
| [A02](#a02) | P1     | 完成真 Asterisk 雙向媒體診斷並固定唯一 UA driver contract                   | PR #3850 仍 open（087da476a1594412a99c144c5063897f8ea428ee）；已有 PJSUA2 caller / synthetic ARI peer 與離線測試；#3910 的自製 bridge 不是實際 Asterisk。 |
| [A03](#a03) | P1     | 補齊一通閉環與十個 smoke 的多輪音訊分支及分層來源                           | #3855 的 schema/validator/素材已合併；#3910 新增 130 筆 synthetic corpus，但該實跑僅 5 scenarios，真人 holdout 不可因此補數。                             |
| [A04](#a04) | P1     | 將固定 PBX package 組成兩階段真 Asterisk hosted runtime                     | 已有固定 Asterisk package/module inputs；#3910 使用自製 ARI/SIP loopback，未提供真 Asterisk 正式叫車閉環。                                                |
| [A05](#a05) | P1     | 收斂唯一音訊注入擷取 driver 與故障量測                                      | UA spike 與 #3910 各有可重用 codec/packet/capture 能力；尚未核實正式 Asterisk/API/PG 全鏈 caller/assistant 音訊 bundle。                                  |
| [A06](#a06) | P0     | 建立事件驅動多輪 caller 及逐案業務成功判準                                  | #3910 hosted run 的 booking/Geo autonomous_tools 均為空仍 passed；現行 passed 只驗媒體，全場任意工具 >=1 可使 overall pass。                              |
| [A07](#a07) | P0     | 把實際媒體與業務收據接入唯一 evidence bundle                                | #3854 bundle/validator 已合併；#3910 artifact 只有 report JSON，130 corpus 定義數與 5 scenario 執行數需要分開。                                           |
| [A08](#a08) | P0     | 以正式音訊產生的 API/PG 副作用驗證訂單與派遣                                | #3853 正式 migration/PG fixture/readback/dispatch 模組已合併可重用；#3910 仍用 Map/ord_sim，未知 voice route 回通用 HTTP200。                             |
| [A09](#a09) | P1     | 串正式 Worker 真模型觀測、工具契約與 API 結果回送                           | #3893 離線 preflight、#3960 native tool observations 已合併；#3910 已真 hosted Gemini Live，但20次 resolve_location invalid，未證實正式業務完成。         |
| [A10](#a10) | P1     | 逐案驗證音訊、API、provider 故障與權威恢復                                  | 原 fault probes 可重用；正式 provider recovery #3968 仍 open，不可用 fail-closed 或 simulator recovery 當 VA-R06 通過。                                   |
| [A11](#a11) | P1     | 補原86案各層級素材與執行證據對照                                            | #3851 的86案與77個D2義務、原owner/交疊層級映射已合併；映射存在不等於案例已執行。                                                                          |
| [A12](#a12) | P1     | 接唯一 hosted D2 啟動契約與嚴格結果收集                                     | #3863已有offline/D1 gates；#3910有真hosted live模擬workflow，但業務判準不足且只上傳report JSON。                                                          |
| [A13](#a13) | P0     | 串唯一正式 D2-Audio-SIP 首通叫車閉環                                        | 已合併多個leaf；#3910是hosted真模型＋自製PBX/API模擬，未證實同版真Asterisk→正式API/PG→dispatch閉環。                                                      |
| [A14](#a14) | P1     | 同版執行首通、十smoke及原分層86案矩陣                                       | 已有case-map及部分元件/診斷run；尚未核實最新候選完整D2-Audio-SIP閉環與逐層級總驗收。                                                                      |
| [A15](#a15) | P1     | 持續獨立覆核每個里程碑並接回原總驗收                                        | 已有evidence結構與#3976唯讀對帳入口；不能用leaf merged、82個reconciler tests或#3910overall success當母卡完成。                                            |
| [P01](#p01) | P1     | 把已合併的企業與 Partner 修復納入同版真實流程驗收                           | 修復 PR 已合併；待統一候選端到端驗收                                                                                                                      |
| [P02](#p02) | P1     | 司機偏好實際參與派單與 auto-accept                                          | 半徑與 auto-accept 候選 #3882 open；binding #3875 merged                                                                                                  |
| [P03](#p03) | P2     | Fleet 舊訓練空殼已移除；後續收斂訓練指標讀模                                | 本輪已刪 loadTraining/TrainingView、本地 FleetTraining 型別及唯一鏡像測試；正式 Academy 完整保留，剩 dashboard/drivers 訓練指標的一致性工作               |
| [P04](#p04) | P2     | 完整退役 passenger-web / concierge / tenant-portal executable shells        | 退休 app 不在正式部署清單，但 workspace/CI/測試仍可執行；需先遷移 caller                                                                                  |
| [P05](#p05) | P1     | Native/Driver 裝置驗收，不重建 web/native 業務 engine                       | 已有 native runtime 與離線驗證工作；真機同版 evidence gate 須依原卡逐項讀回                                                                               |
| [P06](#p06) | P1     | PSP 回執與 retry_capture 的真實 provider 閉環                               | 既有 ECPay/Passenger charge core 可重用；backoffice retry_capture 仍不可用，真 PSP 閉環待驗                                                               |
| [P07](#p07) | P1     | Forwarder 真平台 adapter 與權威回執                                         | Forwarder core 與 binding 已有實作；正式 Grab adapter 仍 MISSING_PROVIDER_CONTRACT                                                                        |
| [P08](#p08) | P1     | Agency 真資料來源與部署後讀取驗收                                           | agency dev/prod rail wiring 已存在；來源欄位與部署後 read-only flow 需逐項證據                                                                            |
| [P09](#p09) | P1     | 文件/PDF/通知的可取回輸出，與程式修復分開結案                               | 已有離線 validators 與 receipt association；live 輸出/接收端 gate 不因 -DEV merged 而關閉                                                                 |
| [P10](#p10) | P2     | AV/ROC/Recorder 保留介面，先讓模擬與實車能力有清楚界線                      | Phase 2 source 中有 mock command/in-memory recorder/ROC fallback；現行 runtime 原卡 ID 未取得                                                             |

## 4. 語音產品與整合

### V01

**本輪已做：移除無 caller 的工具工廠、語言 heuristic 與複製資料，保留正式回歸**

- 優先度：P1；本輪觀察：implemented_in_this_candidate_pending_review。
- 原任務：`VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211`、`VCS-CLEANUP-001`
- 能力角色：本輪 ChatGPT 清理候選；原 cleanup task owner 接回；獨立審查：獨立 code/caller reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-customer-service-ports.ts](../../apps/api/src/modules/voice-booking/voice-customer-service-ports.ts)；[apps/voice-media-worker/src/language/language-router.ts](../../apps/voice-media-worker/src/language/language-router.ts)；[tests/unit/voice-customer-service/formal-domain-regression.test.ts](../../tests/unit/voice-customer-service/formal-domain-regression.test.ts)；[apps/channel-partner-portal-web/lib/fleet-portal-ui.tsx](../../apps/channel-partner-portal-web/lib/fleet-portal-ui.tsx)
- 正式符號／邊界：`VoiceDomainToolPorts.executeToolCall`、`replyLanguagesFromEnv`、`resolveReplyLanguage`、`evaluateLanguageCapabilityEvidence`
- 寫入範圍：`apps/api/src/modules/voice-booking/voice-customer-service-ports.ts`；`tests/unit/voice-customer-service/formal-domain-regression.test.ts`；`tests/unit/voice-customer-service/book.test.ts`；`tests/unit/voice-customer-service/refund.test.ts`；`apps/voice-media-worker/src/language/language-router.ts`；`apps/channel-partner-portal-web/lib/fleet-portal-ui.tsx`；`apps/fleet-partner-portal-web/lib/fleet-portal-data.server.ts`；`tests/fixtures/voice-customer-service/component-fixture-slices.json`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。

**實作與交付步驟**

1. 六個只有孤立 unit caller 的 create/change/query/refund/callback/identity factory 已刪；一併刪六個孤兒 port interface。
2. 將有價值的準備/授權/退款/回撥回歸移到正式 domain；保留 PassengerBookingService ownership 與 PaymentRefundService/Repository/PSP 邊界。
3. 移除沒有正式 caller 的文字 cue 語言 profile 及只測該 heuristic 的四個 cases；實際語言能力交 V11。
4. 刪 Channel 複製 Fleet fixture/三個無 caller UI exports；刪 Fleet 已被 Academy 取代的 loadTraining stub 及鏡像測試。
5. 維持 caller/測試映射與來源索引；V02/V03/V14 是公開未完能力，不得把 todo 算 pass；完成獨立 review、CI 與正常 merge。

**沿用能力**

- 正式 gateway/domain/authorization/confirmation/transaction/dispatch
- 使用中的 handoff ports
- 真實退款與乘客 ownership 測試
- Academy 正式 training reader

**應移除或不得新增的路徑**

- 六個已刪 factory 與孤兒 interface
- 四個已刪孤立 auth/query/change/callback test files
- 語言 regex profile / Channel Fleet 複製資料 / Fleet training stub

**正向驗收**

- 刪除前每個 export/caller 都有對照；刪除後正式入口、型別與受影響 bounded tests 正常
- 有用測試仍直接執行正式函式；唯一未承接能力逐項另列

**拒絕／故障驗收**

- 無 dangling runtime import、動態註冊、package export 或可執行測試索引
- 不新增 facade、v2、compat alias 或測試專用業務 engine；不刪真正 provider adapter/受控 fixture

**必交證據**

- 此候選 diff/完整 SHA
- 清理映射、實際命令與 exit、pass/todo 分開
- 獨立 review 與 merge 後 caller 核對

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-customer-service/formal-domain-regression.test.ts tests/unit/voice-customer-service/book.test.ts tests/unit/voice-customer-service/refund.test.ts --maxWorkers=1 --no-file-parallelism
- git diff --check

### V02

**正式查單支援日期、狀態、指代與穩定排序**

- 優先度：P1；本輪觀察：source_confirmed_implementation_gap。
- 原任務：`VCS-QUERY-001`、`VCS-COMPOSE-001`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[packages/contracts/src/voice-agent-tools.ts](../../packages/contracts/src/voice-agent-tools.ts)；[apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)；[tests/unit/voice-customer-service/formal-domain-regression.test.ts](../../tests/unit/voice-customer-service/formal-domain-regression.test.ts)
- 正式符號／邊界：`handleListBookings`、`list_bookings args.from/to/status/hint`
- 寫入範圍：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`；`packages/contracts/src/voice-agent-tools.ts`；`tests/unit/voice-customer-service/formal-domain-regression.test.ts`；`tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。

**實作與交付步驟**

1. 先明定 from/to 的時區與含端點規則、合法 status、hint 的消歧責任、穩定 recency tie-break。
2. 在同一 handleListBookings 讀取已接受但目前忽略的 \_args，先使用原授權可訪單集合再篩選，不掃出其他乘客單。
3. 由 LLM 在持續對話中理解昨天/剛剛那筆/已取消；hint 不明就讓 LLM 追問，不恢復舊 classifyStatusHint regex 意圖分類器。
4. 保留已驗證但零筆歷史時的 bookings:[]，多單候選保留各自 booking_ref；將此 todo 改成正式 domain + PG 實測。

**沿用能力**

- VoiceBookingAuthorizationService
- OwnedMobilityService.getOrderForRead
- VoiceDispatchProjectionService

**應移除或不得新增的路徑**

- 不再使用已刪 query factory、其 regex 分類與影子篩選測試

**正向驗收**

- 三筆可訪單和一筆他人單，日期/狀態組合只回符合且可訪者
- 相同時間穩定排序；空結果與尚未驗證分開；兩單指代不串單

**拒絕／故障驗收**

- from>to/非法日期/status 明確拒絕
- 跨 scope、撤銷/到期 grant 不可讀；資料讀取失敗不得虛構完成狀態

**必交證據**

- 同候選 formal caller unit/PG 結果
- 參數契約與 SQL/readback 對照、查詢不寫訂單證據

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-customer-service/formal-domain-regression.test.ts tests/unit/voice-r03-history-order-auth-20261210/history-order-auth.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG gate：r03-history-order-auth.integration.test.ts（不得在本 VM 啟 PG）

### V03

**身份驗證方法與實際通道一致，補可用市話流程**

- 優先度：P1；本輪觀察：source_confirmed_implementation_gap。
- 原任務：`VCS-AUTH-001`、`VOICE-R03-HISTORY-ORDER-AUTH-20261210`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[packages/contracts/src/voice-agent-tools.ts](../../packages/contracts/src/voice-agent-tools.ts)；[apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)；[apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts](../../apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts)；[tests/unit/voice-customer-service/formal-domain-regression.test.ts](../../tests/unit/voice-customer-service/formal-domain-regression.test.ts)
- 正式符號／邊界：`handleBeginIdentityVerification`、`verificationMethodSchema`、`PassengerOtpService.request`、`SmsPort.sendOtp`
- 寫入範圍：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`；`packages/contracts/src/voice-agent-tools.ts`；`apps/api/src/modules/passenger-app/otp/`；`tests/unit/voice-customer-service/formal-domain-regression.test.ts`；`tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。
- 相關 PR：[#3886](https://github.com/ajoe734/drts-fleet-platform/pull/3886)

**實作與交付步驟**

1. 列供應商實際支持的 sms_otp/voice_otp/callback_otp/agent_assisted 能力；目前所有 method 都走 phone→SMS，不能只記 method 就視為支持。
2. 重用既有 OTP challenge、加密事件、一次消耗及 purpose/grant；支持的方法接對應 delivery/proof。
3. 未配置的方法由唯一工具明確回 CAPABILITY_UNAVAILABLE 並給可行選項；市話不得假送 SMS；由 LLM 說明或選擇 request_handoff。
4. agent_assisted 只接受已認證人工操作證據，不能由模型 method 字串自證；把 todo 換成正式 caller/通道驗證。

**沿用能力**

- PassengerOtpService/Repository
- VoiceBookingAuthorizationService
- 既有 callback contact / historical order grant 與 capability service

**應移除或不得新增的路徑**

- 方法只標記卻全部發 SMS 的分支；不得加另一 identity endpoint

**正向驗收**

- 手機 SMS 真實正向
- 市話語音/回撥以既有 Asterisk 隔離 caller 接受 challenge，成功只給所請 purpose/resource grant

**拒絕／故障驗收**

- 台灣本地/E.164 市話不走 SMS 假成功
- 未配置方法無 challenge/grant 副作用；錯誤碼、到期、重放、跨 session/callback-only 升權拒絕
- 人工方法缺席位身份或 proof 拒絕

**必交證據**

- 每個 method 的 capability/delivery/verification 三段證據
- 去識別 challenge/grant scope 與同候選 readback

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-customer-service/formal-domain-regression.test.ts tests/unit/voice-r03-history-order-auth-20261210/history-order-auth.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted Asterisk + API/PG identity 音訊情境；記錄已接與 unavailable 方法

**具體外部條件**

- 實際選用 OTP transport 的授權環境；語音方法可用隔離 SIP，不以 PSTN 為全域前提

### V04

**統一 provider 工具 schema 與正式 validator，定位無效 Geo 提案**

- 優先度：P0；本輪觀察：source_contract_gap_and_hosted_invalid_proposals_observed。
- 原任務：`VCS-CONTRACT-001`、`VCS-GEMINI-001`、`VCS-OPENAI-001`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[packages/contracts/src/voice-agent-tools.ts](../../packages/contracts/src/voice-agent-tools.ts)；[apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts](../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts)；[apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts](../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts)；[tests/e2e/voice-audio/sip-to-llm-sim/provider-observer.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/provider-observer.mjs)
- 正式符號／邊界：`resolve_location.parametersJsonSchema`、`voiceAgentToolCallSchema`、`receiveTools`、`buildProviderToolCatalog`
- 寫入範圍：`packages/contracts/src/voice-agent-tools.ts`；`apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts`；`apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts`；`tests/unit/voice-customer-service/contract.test.ts`；`tests/e2e/voice-audio/sip-to-llm-sim/provider-observer.mjs`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。
- 相關 PR：[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 以唯一 registry 定義 search/refine/select 的欄位與模式必填；解決 provider 宣告僅 required mode/field、Zod 各模式另有必填的差異。
2. 由同一契約生成各 provider 可接受格式；必要的 provider schema 子集轉換須保留條件語意，不新增專屬工具清單。
3. 對已知工具記去識別 toolName/mode/schemaDigest/issue.path/issue.code 和有界修復次數；不把原始地址/電話 args 印入公開 log。
4. 用合法及不合法三模式案例證明 wire 宣告和正式 validator 一致；保持正式 validator 不放寬，重跑真模型 Geo/booking。
5. #3910 的20筆 invalid 未留原 args，不能宣稱已知道每筆根因；用新觀測驗證候選原因，錯誤耗盡必須讓該 scenario 失敗。

**沿用能力**

- 唯一 VOICE_AGENT_TOOL_REGISTRY / buildProviderToolCatalog
- 既有 INVALID_TOOL_ARGUMENTS 回送
- 同一 Gemini/OpenAI session

**應移除或不得新增的路徑**

- 重複工具 schema 或 provider 私有業務語意
- 以有聲或其他案例成功抵消該案 invalid 的報表判準

**正向驗收**

- search/refine/select 有效輸入可到同一 domain，tool result 回原 session
- 模型可依錯誤修正合法參數，候選/位置版本維持一致

**拒絕／故障驗收**

- 缺 description/task/version/candidate 或錯 mode、未知工具不執行
- 不輸出敏感 args；有界重試耗盡不得把 scenario 認列完成

**必交證據**

- 新舊 schema digest/最小契約反例
- 合法三模式與拒絕測試
- 新固定候選 live call 及去識別 invalid trace

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-customer-service/contract.test.ts tests/unit/voice-customer-service/gemini.test.ts tests/unit/voice-customer-service/openai.test.ts --maxWorkers=1 --no-file-parallelism

**具體外部條件**

- 正式 provider 僅在既有授權 hosted profile 跑

### V05

**把自然錄音同意接到正式開場語音輪**

- 優先度：P0；本輪觀察：d1_merged_runtime_caller_wiring_missing。
- 原任務：`VOICE-R03-NATURAL-RECORDING-CONSENT-20261210`、`VCS-RECORDING-001`、`VCS-COMPOSE-001`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/voice-media-worker/src/server.ts](../../apps/voice-media-worker/src/server.ts)；[apps/voice-media-worker/src/server/pbx-recording-consent.ts](../../apps/voice-media-worker/src/server/pbx-recording-consent.ts)；[apps/voice-media-worker/src/server/native-voice-route.ts](../../apps/voice-media-worker/src/server/native-voice-route.ts)；[tests/integration/voice-customer-service/r03-natural-recording-consent.integration.test.ts](../../tests/integration/voice-customer-service/r03-natural-recording-consent.integration.test.ts)
- 正式符號／邊界：`createNaturalRecordingConsentRecorder`、`attachPbxRecordingConsent`、`NaturalRecordingConsentInput`、`speech_llm`
- 寫入範圍：`apps/voice-media-worker/src/server.ts`；`apps/voice-media-worker/src/server/native-voice-route.ts`；`apps/voice-media-worker/src/server/pbx-recording-consent.ts`；`tests/unit/voice-customer-service/recording.test.ts`；`tests/integration/voice-customer-service/r03-natural-recording-consent.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。
- 相關 PR：[#3964](https://github.com/ajoe734/drts-fleet-platform/pull/3964)、[#3973](https://github.com/ajoe734/drts-fleet-platform/pull/3973)

**實作與交付步驟**

1. 重用已合併 speech_llm API/PG 接收及 carrier/utterance 驗證；目前 recorder 僅測試 caller，補正式 main/native 開場接線。
2. 由當輪 LLM 語意 decision + 受信任 caller utterance 綁定告知完成、purpose、notice、media epoch、input item/sequence；不同目的分別決定。
3. 拒絕、插話、回音、靜音和重播處理明確；保持首次有效 DTMF 修復，不把 DTMF 變成叫車/取消/轉人工選單。
4. 同意開錄及拒絕後可用服務依原政策執行；重試不可覆寫第一次受理決定；接完整音訊情境。

**沿用能力**

- #3964 speech_llm controller/PG 驗證
- #3973 first DTMF 答覆保留
- recording continuation/notice/confirmation evidence

**應移除或不得新增的路徑**

- 僅靠測試呼叫 recorder 當完成的驗收聲稱
- 不得刪尚待接線的 recorder 或另造語音 intent classifier

**正向驗收**

- 正式開場問答同意後有對應purpose的 durable evidence/錄音狀態
- 自然拒絕保留拒絕、不誤當未回答，依政策繼續可用服務

**拒絕／故障驗收**

- 其他 caller leg/回音/告知前的好/過期epoch/被中斷播放不能同意
- 重播改答案不能覆寫；錄音同意不能當建單確認

**必交證據**

- 正式 main→native utterance→recorder→API→PG trace
- 同意/拒絕/插話/重播的 caller/assistant WAV、purpose evidence

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-customer-service/recording.test.ts tests/unit/voice-r03-natural-recording-consent-20261210/dtmf-first-answer.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG gate：r03-natural-recording-consent.integration.test.ts；再執行正式 opening audio scenario

### V06

**把 Geo 額度、真地圖與普通計程車上車資格接進正式工具**

- 優先度：P0；本輪觀察：atomic_budget_leaf_merged_composition_and_candidate_remaining。
- 原任務：`VOICE-R03-GEO-PORTS-WIRING-20261211`、`VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211`、`VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)；[apps/api/src/modules/geo/geo.provider.ts](../../apps/api/src/modules/geo/geo.provider.ts)；[apps/api/src/modules/geo/geo.service.ts](../../apps/api/src/modules/geo/geo.service.ts)；[apps/api/src/modules/geo/voice-location.service.ts](../../apps/api/src/modules/geo/voice-location.service.ts)
- 正式符號／邊界：`handleResolveLocation`、`withGeoCallScope`、`VoiceGeoCallBudget`、`executeConversationalResolve`
- 寫入範圍：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`；`apps/api/src/modules/geo/`；`tests/unit/voice-r03-geo-ports-20261211/`；`tests/unit/voice-r03-geo-google-destinations-20261211/`；`tests/integration/voice-customer-service/r03-geo-call-budget.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：Geo scope/budget/上車點實作可與V04 schema平行，先交介面；完整模型Geo驗收需V04契約通過。domain與registry各由單一writer依序整合，不以整卡互等阻擋所有工作。
- 相關 PR：[#3931](https://github.com/ajoe734/drts-fleet-platform/pull/3931)、[#3972](https://github.com/ajoe734/drts-fleet-platform/pull/3972)

**實作與交付步驟**

1. 重用 #3931 原子 quota/budget leaf；在正式 domain composition 傳入可信的 tenant/call/scope/預算及 provider，不能只在 unit wrapper 使用。
2. 完成 #3972 審查/合併所屬上車點工作：一般計程車合理道路停靠與 AV 核准區依 productKind 分開；不讓 AV限制誤擋一般叫車。
3. LLM 持續理解城市/行政區/路口/店名旁/道路側向/入口，循 search→refine/select 保存 typed clues、candidate/version及最後確認。
4. 真 Google 地點/目的地查詢沿同一 GeoService；位置被更正即失效舊 proposal/confirmation；資料不足只追問關鍵差異。
5. 將quota/查詢來源/新舊revision及最終可上車判定接到正式情境證據。

**沿用能力**

- Geo provider/原子預算/typed location revision repository
- 既有 conversational store、frequent pickup hints
- 產品資格與正式 proposal invalidation

**應移除或不得新增的路徑**

- domain直接繞過已要求 call scope/budget 的路徑
- 測試專用替代Geo與普通車套AV禁止區規則

**正向驗收**

- 路口便當店旁多輪消歧後產生可確認上車點與版本
- 相同call多個Geo工具共享原子預算；合法普通計程車與AV各按正確規則處理

**拒絕／故障驗收**

- 同名店跨縣市、道路另一側、模糊入口不能直接選錯
- budget並行耗盡/真provider失敗不退回mock成功；改位置不沿用舊確認

**必交證據**

- 正式caller查詢scope與quota ledger
- 地圖資料版本/候選/typed clue/確認/上車資格同trace
- 新候選PR及hosted PG/audio結果

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-r03-geo-ports-20261211/provider-budget.test.ts tests/unit/voice-r03-geo-ports-20261211/voice-geo-call-budget.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG：r03-geo-call-budget.integration.test.ts；真地圖與正式 Geo 音訊情境

**具體外部條件**

- 授權地圖provider、費用額度、隔離服務範圍資料

### V07

**完成正式 native provider 斷線與 pending 命令恢復**

- 優先度：P1；本輪觀察：open_candidate_not_merged。
- 原任務：`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/voice-media-worker/src/server/native-voice-route.ts](../../apps/voice-media-worker/src/server/native-voice-route.ts)；[apps/voice-media-worker/src/providers/native-voice/duplex-transport.ts](../../apps/voice-media-worker/src/providers/native-voice/duplex-transport.ts)；[apps/voice-media-worker/src/providers/native-voice/comparison-collector.ts](../../apps/voice-media-worker/src/providers/native-voice/comparison-collector.ts)
- 正式符號／邊界：`NativeVoiceCallRoute.handleDuplexEvent`、`reconnect`、`providerConnectionGeneration`、`snapshot`
- 寫入範圍：`apps/voice-media-worker/src/server/native-voice-route.ts`；`apps/voice-media-worker/src/providers/native-voice/duplex-transport.ts`；`tests/unit/voice-w7-provider-turn-20261212/`；`tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。
- 相關 PR：[#3968](https://github.com/ajoe734/drts-fleet-platform/pull/3968)

**實作與交付步驟**

1. 沿 #3968 原候選審查，不從頭再建 recovery engine。
2. 正式 route 對 provider ended/disconnect 做有界重連、權威snapshot還原、generation提升、舊音訊/tool/confirmation fence。
3. 已受理命令以durable receipt對帳；未受理提案保留正確狀態或重確認，重連不重做成功操作。
4. 在正式組合注入provider斷線及API commit後timeout，保存恢復前後同session證據；fail-closed是保護行為，不等同成功恢復。

**沿用能力**

- 現有 durable task/snapshot/operation receipt
- 原duplex transport及generation/output fence

**應移除或不得新增的路徑**

- comparison collector專用恢復冒充正式route的驗收
- 無界重試與以新session重做已完成叫車的旁路

**正向驗收**

- 同session兩筆task中斷後正確恢復並對帳
- 已完成命令只有一筆receipt/副作用，待確認者仍需當輪同意

**拒絕／故障驗收**

- 晚到舊generation輸出/結果拒絕
- 恢復耗盡清楚交代未完成並可轉人工；不報成功、不產生第二張單

**必交證據**

- #3968實際head/review/merge與同版run
- disconnect時點、snapshot/generation/receipt前後、音訊與錯誤界線

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-w7-provider-turn-20261212/provider-turn.test.ts --maxWorkers=1 --no-file-parallelism
- 正式 hosted provider VA-R06 fault scenario

**具體外部條件**

- 授權live provider與fault控制

### V08

**取消後重訂先驗新方案，補部分成功與補償**

- 優先度：P1；本輪觀察：preflight_candidate_open_and_followthrough_required。
- 原任務：`VOICE-W7-REBOOK-PREFLIGHT-20261212`、`VOICE-W7-REBOOK-FOLLOWUP-20261212`、`VOICE-W7-REBOOK-PG-20261212`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)；[apps/api/src/modules/voice-booking/voice-booking-draft.service.ts](../../apps/api/src/modules/voice-booking/voice-booking-draft.service.ts)；[tests/unit/voice-w7-rebook-receipt-20261212/operation-receipt.test.ts](../../tests/unit/voice-w7-rebook-receipt-20261212/operation-receipt.test.ts)；[tests/integration/voice-customer-service/w7-r03-journey-geo.integration.test.ts](../../tests/integration/voice-customer-service/w7-r03-journey-geo.integration.test.ts)
- 正式符號／邊界：`prepare_booking_change`、`get_operation_status`、`bookingQualification`、`rebook preflight`
- 寫入範圍：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`；`apps/api/src/modules/voice-booking/voice-booking-draft.service.ts`；`tests/unit/voice-w7-rebook-receipt-20261212/`；`tests/integration/voice-customer-service/w7-r03-journey-geo.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。
- 相關 PR：[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)

**實作與交付步驟**

1. 接續 #3887，不以 cancel 修復等同整個 VA-B11完成。
2. 先驗新產品/時間/可售性/座位設備/上車點，讓LLM清楚說明舊單取消及新單各自的效果和必要確認。
3. 沿同一正式 transaction/receipt 鏈記兩段operation關聯；部分成功可追查，失敗依原可補償動作或人工跟進。
4. 再入/重播/timeout依原idempotency與receipt查詢收斂，不另設rebook API/訂單writer。

**沿用能力**

- OwnedMobility/qualification/confirmation/operation receipt
- 現有preflight/followup/PG三卡

**應移除或不得新增的路徑**

- 只取消就宣稱換車成功
- 直接把新單當已建立的fixture shortcut

**正向驗收**

- 新方案可行時兩段命令各有確認與收據，結果可區分
- 部分成功回覆與實際存量一致且有後續處理責任

**拒絕／故障驗收**

- 新方案不可行時不先取消可保留的舊單
- 取消成功新單失敗/timeout/replay不假成功、不重複建單或退款

**必交證據**

- 同call舊/新order與兩operation關係
- 正負PG交易、部分成功與補償/人工回執

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-w7-rebook-receipt-20261212/operation-receipt.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG：w7-r03-journey-geo.integration.test.ts

### V09

**移除仍掛在正式啟動組合的舊語音路徑與嵌入式影子工廠**

- 優先度：P1；本輪觀察：executable_legacy_composition_and_embedded_factory_inventory_remaining。
- 原任務：`VCS-COMPOSE-001`、`VCS-CLEANUP-001`、`VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/voice-media-worker/src/server.ts](../../apps/voice-media-worker/src/server.ts)；[apps/voice-media-worker/src/server/media-worker-server.ts](../../apps/voice-media-worker/src/server/media-worker-server.ts)；[apps/voice-media-worker/src/server/session-composer.ts](../../apps/voice-media-worker/src/server/session-composer.ts)；[apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts](../../apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts)；[apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts](../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts)；[apps/api/src/modules/voice-booking/voice-confirmation.service.ts](../../apps/api/src/modules/voice-booking/voice-confirmation.service.ts)；[apps/api/src/modules/voice-booking/voice-booking.repository.ts](../../apps/api/src/modules/voice-booking/voice-booking.repository.ts)
- 正式符號／邊界：`VoiceSessionComposer`、`VoiceCallTurnCoordinator`、`composeVoiceDialogueProvider`、`computeVoiceRuntimeReadiness`、`createVoiceConfirmationPort`、`InMemoryVoiceConfirmationSlotStore`、`createVoiceStatePersistencePort`
- 寫入範圍：`apps/voice-media-worker/src/server.ts`；`apps/voice-media-worker/src/server/media-worker-server.ts`；`apps/voice-media-worker/src/server/session-composer.ts`；`apps/voice-media-worker/src/dialogue/`；`apps/voice-media-worker/src/index.ts`；`apps/api/src/modules/voice-booking/voice-confirmation.service.ts`；`apps/api/src/modules/voice-booking/voice-booking.repository.ts`；`tests/unit/voice-customer-service/confirm.test.ts`；`tests/unit/voice-customer-service/state.test.ts`；`tests/unit/voice-customer-service/compose.test.ts`；`tests/unit/voice-no-pbx-acceptance/scenarios.test.ts`；`tests/unit/voice-llm-redesign-20261207/w7-dryrun-replay-precheck.test.ts`；`tests/unit/voice-w7-sip-replay-prep/seams.ts`；`tests/unit/voice-w7-sip-replay-prep/replay.test.ts`；`tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts`；`apps/api/src/modules/voice-booking/voice-customer-service-ports.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。

**實作與交付步驟**

1. 盤點 main 中舊 ASR/TTS composer + fixture dialogue、POST sessions/WS和 native PBX route 的實際call graph。strict mode舊路不可用不等於檔案已退役，亦不得宣稱兩套production已上線。
2. 先分離仍有用的 admission/auth/recording/drain/readiness/confirmation TTS/media primitives；正式對話唯一採 native LLM tool loop。
3. 把有價值的舊路測試移到正式 caller，移除僅供舊對話路徑的組合/設定/exports/啟動入口；若需要diagnostic fixture，限明示test profile且不在production main作fallback。
4. 對同檔 embedded confirmation/state factory 精準列caller及unique tests；先遷移唯一有效的因果、CAS、replay回歸，再刪沒有正式caller的factory與記憶體影子store，不能整檔刪正式service/repository。
5. 更新 readiness只反映唯一正式能力；保留真provider適配/確認TTS及合法control endpoints，拒絕新增legacy/v2相容開關。

**沿用能力**

- NativeVoiceCallRoute/唯一tool gateway
- 實際PBX admission/capability/auth、drain、recording、媒體primitives
- 正式confirmation/session repository/transactions

**應移除或不得新增的路徑**

- 舊啟動中的fixture dialogue fallback/僅舊路用exports與env
- 完成caller/coverage遷移後的embedded confirmation/state影子factory
- 不得整檔刪正式confirmation.service/session.repository

**正向驗收**

- 同一正式入電只建立一個LLM session、工具到同一gateway
- 刪除前後admission/recording/drain/确认/重放的有用coverage有逐案承接

**拒絕／故障驗收**

- strict/non-strict誤配置不能切回另一產品engine
- 沒有未授權socket/session、失效exports/配置、第二業務writer
- embedded測試不能繼續單獨自證正式能力

**必交證據**

- before/after entry/caller/export/config/deploy inventory
- 每個測試遷移映射與正式service回歸
- 正式main組合/hosted smoke讀回

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-customer-service/compose.test.ts tests/unit/voice-customer-service/confirm.test.ts tests/unit/voice-customer-service/state.test.ts --maxWorkers=1 --no-file-parallelism
- timeout 180s pnpm --filter @drts/voice-media-worker typecheck
- timeout 180s pnpm --filter @drts/api typecheck
- timeout 180s pnpm exec vitest run tests/unit/voice-no-pbx-acceptance/scenarios.test.ts tests/unit/voice-llm-redesign-20261207/w7-dryrun-replay-precheck.test.ts tests/unit/voice-w7-sip-replay-prep/replay.test.ts --maxWorkers=1 --no-file-parallelism；DBQA V0147另走既有hosted PG gate

### V10

**已合併R03修復只做同版正式旅程回歸，不重複開發**

- 優先度：P0；本輪觀察：merged_components_require_integrated_acceptance。
- 原任務：`VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210`、`VOICE-R03-QUALIFICATION-REQUALIFY-20261210`、`VOICE-R03-HISTORY-ORDER-AUTH-20261210`、`VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210`、`VCS-DBQA-001`、`VCS-JOURNEYQA-001`
- 能力角色：原R03驗收/整合owner；缺陷回原實作owner；獨立審查：獨立PG/旅程驗收reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)；[apps/voice-media-worker/src/server/native-voice-route.ts](../../apps/voice-media-worker/src/server/native-voice-route.ts)；[tests/integration/voice-customer-service/r03-confirm-utterance-evidence.integration.test.ts](../../tests/integration/voice-customer-service/r03-confirm-utterance-evidence.integration.test.ts)；[tests/integration/voice-customer-service/r03-qualification.integration.test.ts](../../tests/integration/voice-customer-service/r03-qualification.integration.test.ts)；[tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts](../../tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts)；[tests/integration/voice-customer-service/r03-callback-recipient.integration.test.ts](../../tests/integration/voice-customer-service/r03-callback-recipient.integration.test.ts)
- 正式符號／邊界：`respond_to_confirmation`、`caller leg / utterance evidence`、`requalify`、`booking_access`、`bindConfirmedCallbackRecipient`
- 寫入範圍：`tests/integration/voice-customer-service/r03-confirm-utterance-evidence.integration.test.ts`；`tests/integration/voice-customer-service/r03-qualification.integration.test.ts`；`tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts`；`tests/integration/voice-customer-service/r03-callback-recipient.integration.test.ts`；`docs/04-uat/`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。
- 相關 PR：[#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818)、[#3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804)、[#3886](https://github.com/ajoe734/drts-fleet-platform/pull/3886)、[#3966](https://github.com/ajoe734/drts-fleet-platform/pull/3966)

**實作與交付步驟**

1. 固定同時包含 #3818/#3804/#3886/#3966 的候選，讀最新測試實際checkout/merge SHA，舊65/81成績不可直接搬到新版本。
2. 在正式HTTP/domain/PG重跑受影響的確認因果、qualification、歷史單授權與回撥recipient綁定；不以孤立factory或預先塞grant代替。
3. 接到同版音訊：新session→自主驗證→查自己歷史單→改/取消；首次callback及A換B→覆誦B→確認B→durable task。
4. 依A系列scenario/evidence共享收據與資料，不另造總測試runner。發現產品缺陷退回原owner，不由驗收agent改候選。

**沿用能力**

- 已merged四項R03修復
- 原PG suite/正式controller/repository
- 同一audio harness

**應移除或不得新增的路徑**

- 前版尚未修的過時狀態文字
- 把已merged卡重開成相同實作；把預塞allowed refs當驗證成功

**正向驗收**

- 合法新確認/有效資格/自己的歷史訂單/首次及替代收件人回撥均有正式結果
- unit與真PG及音訊證據各按實際範圍認列

**拒絕／故障驗收**

- 回音/覆誦前好/過期generation、scope或資格變更拒絕
- 他人/過期grant、callback-only升權、contact revision drift拒絕，無重單或錯回撥

**必交證據**

- 精確candidate/review/merge/run/actual_checkout_SHA
- PG每案結果與音訊scenario receipt關聯
- 無跳過/無先替待測產品補資料的fixture審查

**限定驗證命令／執行環境**

- 既有 hosted R03 PG gate：四個指定 integration suite，實讀job結果/skip/actual SHA
- A13唯一正式音訊組合的相同case/profile run

### V11

**國台語混用與模糊上車點的能力分層驗收**

- 優先度：P1；本輪觀察：synthetic_diagnostics_exist_human_and_semantic_acceptance_not_established。
- 原任務：`VCS-LANGGEOQA-001`、`VCS-LANGUAGE-001`、`VCS-GEO-001`、`VCS-EVAL-001`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/voice-media-worker/src/language/language-router.ts](../../apps/voice-media-worker/src/language/language-router.ts)；[apps/voice-media-worker/src/providers/native-voice/comparison-collector.ts](../../apps/voice-media-worker/src/providers/native-voice/comparison-collector.ts)；[tests/fixtures/voice-customer-service/](../../tests/fixtures/voice-customer-service/)；[tests/e2e/voice-audio/sip-to-llm-sim/synthetic-corpus-130.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/synthetic-corpus-130.mjs)
- 正式符號／邊界：`evaluateLanguageCapabilityEvidence`、`collectNativeVoiceComparison`、`resolve_location`
- 寫入範圍：`tests/fixtures/voice-customer-service/（僅原EVAL owner可維護素材索引）`；`tests/e2e/voice-audio/`；`apps/voice-media-worker/src/providers/native-voice/comparison-collector.ts`；`docs/04-uat/`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。
- 相關 PR：[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 理解語音、回覆語言、地址關鍵欄位、最後覆誦、可上車資格分開評分；同句混語與跨輪切語都維持同一session。
2. 使用原分層holdout/86案例，不以合成speaker_id替代真人數；130 synthetic資料只作可重跑工程素材，記實際執行數。
3. 對路口便當店旁、同名地標、入口/道路側向/噪音/修正提供人工標註與可查地圖；LLM按語意追問與選工具，不用數字菜單或regex分類。
4. 技術閉環先可用synthetic完成；真人130與獨立母語評分平行收，不成為所有SIP測試前置。
5. 回覆語言未驗證時保留已可用語言和自然說明；不因含糊或混語強制轉人工，request_handoff仍可由要求或判斷選擇。

**沿用能力**

- 原corpus/holdout與case-map
- language capability collector
- 正式Geo/session/LLM tool loop

**應移除或不得新增的路徑**

- 未用regex heuristic已於V01移除
- 合成文字marker pass冒充國台語語音能力
- 語言切換重建session/選單

**正向驗收**

- 國語/台語/句內混語/跨輪切語逐層原分母與實際結果可重查
- 路口/地標/相對位置經追問得到正確且可上車候選，關鍵覆誦正確

**拒絕／故障驗收**

- 未知音色/空證據不自動passed
- 另一縣市同名地點、道路側向、噪音或聽不清不得猜成功
- 不得以模型自評替代獨立標註與工具/DB結果

**必交證據**

- 受控原音/合成provenance/版本/hash
- 原分層分母、已跑/未跑/失敗、獨立評分
- provider/model/codec/地圖版本/候選SHA

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-customer-service/language.test.ts --maxWorkers=1 --no-file-parallelism
- 沿原VCS-LANGGEOQA受控真人/語音/地理驗收，結果按原案例與層級保存

**具體外部條件**

- 經授權且有來源標記的真人素材與獨立母語評分
- 語料缺口只阻擋其驗收範圍，不阻擋synthetic技術測試

### V12

**LLM主動轉人工、排隊撤回、實際接手與回撥收據閉環**

- 優先度：P1；本輪觀察：formal_primitives_exist_end_to_end_seat_proof_required。
- 原任務：`VCS-HANDOFF-001`、`VCS-PBX-001`、`VCS-TELEPHONY-001`、`VCS-CALLBACK-001`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-handoff-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports.ts)；[apps/api/src/modules/voice-booking/voice-handoff.service.ts](../../apps/api/src/modules/voice-booking/voice-handoff.service.ts)；[apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts](../../apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts)；[apps/voice-media-worker/src/pbx/pbx-gateway.ts](../../apps/voice-media-worker/src/pbx/pbx-gateway.ts)；[tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts](../../tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts)
- 正式符號／邊界：`request_handoff`、`cancel_handoff`、`takeover`、`pbx media proof/activation`、`callback replacement`
- 寫入範圍：`tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts`；`tests/e2e/voice-audio/`；`docs/04-uat/`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。

**實作與交付步驟**

1. 保留LLM工具的 customer_request/assistant_judgment 兩種主動選擇，不建IVR/menu入口。
2. 在隔離SIP人工席位走排隊→ringing→通話接起→雙向媒體proof/activation→權威owner切換，accepted/queued與connected分別回報。
3. 驗排隊期間繼續協助、撤回、取消/接手race、真人接手後AI晚到輸出fence；回撥取代排隊仍沿同一transaction。
4. 同call回撥時間與recipient證據用現有V10/V14結果，避免另一組假transfer adapter。

**沿用能力**

- 現有handoff queue/PBX worker/proof/activation/owned control
- callback與handoff原子協調

**應移除或不得新增的路徑**

- sim queued被解讀為接通的結論
- 另造人工入口/雙owner/只傳transfer命令即成功的UI文案

**正向驗收**

- 使用者要求及LLM自主判斷都能呼叫同一工具
- 實際SIP席位可聽雙向聲音，DB owner/proof/ACK一致

**拒絕／故障驗收**

- 無席位/拒接/超時仍清楚等待或提供callback，不謊稱已接通
- cancel/takeover race只有一個結果，AI晚到結果不得再變更訂單
- 掛斷及callback取代後無orphan channels/task

**必交證據**

- 同call的queue/media proof/activation/owner/錄音連續性
- caller與席位音訊或受控媒體證據、PG競態結果

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-customer-service/handoff.test.ts tests/unit/voice-customer-service/handoff-pending-proof.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG H10/H11 與隔離 SIP agent endpoint 情境

**具體外部條件**

- 隔離SIP席位可先做技術驗證；真人交接品質另有D3義務

### V13

**凍結新整合候選、修正current指標並取得同版發布證據**

- 優先度：P1；本輪觀察：version_alignment_and_delivery_acceptance_remaining。
- 原任務：`VOICE-R03-F4-CANDIDATE-REFREEZE-20261211`、`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`、`VCS-RELEASE-001`、`SR-ACCEPT-001`
- 能力角色：原Supervisor/整合release owner；獨立審查：獨立版本與交付證據reviewer。實際人員取現行看板，不由本文指派。
- 來源：[docs/04-uat/voice-customer-service-release-candidate.md](../../docs/04-uat/voice-customer-service-release-candidate.md)；[docs/03-runbooks/voice-customer-service-cleanup-evidence.md](../../docs/03-runbooks/voice-customer-service-cleanup-evidence.md)；[.github/workflows/voice-d2-live-provider-probe.yml](../../.github/workflows/voice-d2-live-provider-probe.yml)；[.github/workflows/deploy-dev.yml](../../.github/workflows/deploy-dev.yml)
- 正式符號／邊界：`candidate manifest`、`actual checkout SHA`、`image digest`、`task_spec_ref`、`required_acceptance`、`system capability evidence reconciliation`
- 寫入範圍：`docs/README.md`；`docs/03-runbooks/`；`docs/04-uat/voice-customer-service-release-candidate.md`；`原release/CI owner已授權的workflow範圍`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。
- 相關 PR：[#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885)、[#3899](https://github.com/ajoe734/drts-fleet-platform/pull/3899)、[#3976](https://github.com/ajoe734/drts-fleet-platform/pull/3976)

**實作與交付步驟**

1. 由既有Supervisor讀current+archive對回本補充工作包；完成正式metadata更新後回讀，不把note當task_spec_ref更新。
2. F4使用完整product/harness/worker/API/schema/migration/PBX/config/corpus/provider/model/prompt版本，不能把各候選成功相加；原F3及歷史回執保留。
3. 沿既有publish/deploy/workflow註冊與image digest讀回；本清理PR不是自動宣告已上線或已凍結F4。
4. 將各領域receipt餵已merged #3976唯讀對帳入口，pending/blocked/no-op與真正published/deployed/accepted分開。
5. 更新current docs與測試來源指標；保留D0設計/D1unit-DB/D2真provider/D2-Audio-SIP/D3/D4原義務。

**沿用能力**

- 既有Supervisor/TaskBoardCommandExecutor/sync
- 現有release與SR-ACCEPT對帳
- 已mergedCI/receipt工具

**應移除或不得新增的路徑**

- current文件中的已過時入口/測試命令/狀態聲明
- 禁止建立另一task board/dispatcher/release engine或永久雙版本

**正向驗收**

- 可從一個候選manifest追到實際服務revision與每個驗收run
- 已merged修復、待merge候選、外部驗收工具與實際receipt分層列出

**拒絕／故障驗收**

- SHA混用、zero tests/all skipped、no-op publish或只有schema通過不得取得完成credit
- active/archived IDs不得重設；owner/reviewer/candidate/驗收歷史不可由此JSON覆寫

**必交證據**

- 現行task metadata回讀及本包source hash
- candidate/review/merge/deploy/run/artifact鏈
- 每項originalgate及未完成原因

**限定驗證命令／執行環境**

- 既有Supervisor metadata readback與正常sync；不使用舊VCS wave adapter匯入本包
- 既有發布/部署及SR-ACCEPT唯讀對帳命令，由原owner於授權環境執行

**具體外部條件**

- 現行active+archive task board、既有授權發布環境；本checkout不具runtime board

### V14

**回撥未指定時間不能投影成1970，統一dueAt與逾時語意**

- 優先度：P1；本輪觀察：reproduced_formal_projection_defect。
- 原任務：`VCS-CALLBACK-001`、`VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-callback.service.ts](../../apps/api/src/modules/voice-booking/voice-callback.service.ts)；[packages/contracts/src/voice-callback-operations.ts](../../packages/contracts/src/voice-callback-operations.ts)；[tests/unit/voice-customer-service/formal-domain-regression.test.ts](../../tests/unit/voice-customer-service/formal-domain-regression.test.ts)；[apps/ops-console-web/app/callcenter/voice-callbacks/page.tsx](../../apps/ops-console-web/app/callcenter/voice-callbacks/page.tsx)；[apps/ops-console-web/app/callcenter/page.tsx](../../apps/ops-console-web/app/callcenter/page.tsx)
- 正式符號／邊界：`VoiceCallbackService.mapDbTaskRow`、`isSlaBreached`、`callback scheduling/window readers`、`VoiceCallbackTaskRecord.dueAt`
- 寫入範圍：`apps/api/src/modules/voice-booking/voice-callback.service.ts`；`packages/contracts/src/voice-callback-operations.ts`；`apps/ops-console-web/app/callcenter/voice-callbacks/page.tsx`；`tests/unit/voice-customer-service/formal-domain-regression.test.ts`；`tests/integration/voice-customer-service/r03-callback-recipient.integration.test.ts`；`apps/ops-console-web/app/callcenter/page.tsx`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。
- 相關 PR：[#3966](https://github.com/ajoe734/drts-fleet-platform/pull/3966)

**實作與交付步驟**

1. 本輪正式callback回歸已重現：DB transport的due_at為null，mapDbTaskRow回讀卻用new Date(0)變1970；這是新finding，不否定#3966收件人綁定修復。
2. 釐清未指定時間的產品語意：保持unknown/null，或由明確policy產生實際deadline並落盤；禁止在read projection默補epoch。
3. 同步正式record/view/contract/API/ops顯示與isSlaBreached/window比較，未知時間不能立即顯示逾期或誤觸排程。
4. 正確range/single時間維持；模糊文字或反轉range應由LLM澄清/明確拒絕，不造假timestamp；把本輪todo換成正式caller/PG回歸。

**沿用能力**

- VoiceCallbackService/Repository
- 現有確認/recipient/consent交易
- #3966正式callback fixture

**應移除或不得新增的路徑**

- due_at null → 1970投影fallback
- 用讀回預設值偽造時間/逾期的分支；不新增callback-v2

**正向驗收**

- 未指定時間的durable row、API view、ops UI及排程一致
- 合法single/range持久化正確，confirm重送只有一筆task

**拒絕／故障驗收**

- null/invalid/inverted不變1970或立即逾期
- 顯示修正不得改動recipient/consent/version；既有資料未知值不得假造已約時間

**必交證據**

- 本輪紅測assertion與基線symbol
- 修前→修後同正式callback測試與真PG readback
- UI時間/逾期狀態與contract對照

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-customer-service/formal-domain-regression.test.ts tests/unit/voice-r03-callback-recipient-20261210/verified-recipient.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG：r03-callback-recipient.integration.test.ts

### V15

**產品需專人處理時，把轉人工建議交給模型**

- 優先度：P1；本輪觀察：domain_reproduced_missing_handoff_suggestion。
- 原任務：`VCS-BOOK-001`、`VCS-CHANGE-001`、`VCS-HANDOFF-001`、`VOICE-R03-QUALIFICATION-REQUALIFY-20261210`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)；[apps/api/src/modules/voice-booking/voice-booking-draft.service.ts](../../apps/api/src/modules/voice-booking/voice-booking-draft.service.ts)；[apps/voice-media-worker/src/server/native-voice-route.ts](../../apps/voice-media-worker/src/server/native-voice-route.ts)；[packages/contracts/src/voice-agent-tools.ts](../../packages/contracts/src/voice-agent-tools.ts)；[tests/integration/voice-customer-service/r03-qualification.integration.test.ts](../../tests/integration/voice-customer-service/r03-qualification.integration.test.ts)
- 正式符號／邊界：`mapQualificationError`、`ConfirmedEffectRejectedError`、`VoiceDomainToolPorts.rejected`、`VOICE_PRODUCT_HANDOFF_REQUIRED`、`suggested_next_actions`
- 寫入範圍：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`；`tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts`；`tests/integration/voice-customer-service/r03-qualification.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。voice-domain-tool-ports.ts 另有 #3887 修改中，須先排定順序；r03-qualification 與 V10 共用。轉接後的排隊與實際接通由 V12 驗收。
- 相關 PR：[#3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804)、[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)

**實作與交付步驟**

1. 現況（以正式 domain 加測試替身重現）：確認建單時若產品需專人處理，mapQualificationError 回 null，原錯誤直接拋出；沒有建單，但 intent 停在 open，也沒有 create_booking_failed 事件。依程式追讀，worker 會把它轉成 CAPABILITY_UNAVAILABLE 交給模型，不帶任何下一步建議；這一段未實跑。
2. mapQualificationError 只針對 VOICE_PRODUCT_HANDOFF_REQUIRED 改回 CAPABILITY_UNAVAILABLE，並讓 suggested_next_actions: ["request_handoff"] 經 ConfirmedEffectRejectedError 與 rejected() 帶進工具結果。建單與改單共用這一處，不各寫一份。
3. 契約已有這個錯誤碼與建議欄位，不新增錯誤碼。該函式的註解寫明不在契約內的錯誤一律重新拋出，須同步更新；VOICE_QUALIFICATION_STALE 等其他錯誤維持原行為。
4. 只提供建議。是否呼叫 request_handoff、如何向來電者說明由模型決定，伺服器不自動轉接。
5. 更新 r03-qualification 既有三處預期拋錯的斷言（多車隊授權、指定產品、確認時產品失效），改驗回傳結果；零訂單、零收據的斷言保留。若產品決定維持拋錯，須在原卡記錄該決定並關閉本項。

**沿用能力**

- native-confirmation-wiring.ts 已使用的同一種回傳形狀
- 既有 rejected／ConfirmedEffectRejectedError 失敗處理
- V12 的 request_handoff 正式流程

**應移除或不得新增的路徑**

- 產品需專人時直接拋錯的分支
- 不新增自動轉接、關鍵字判斷或第二個轉人工入口

**正向驗收**

- 確認時產品需專人：工具結果為 rejected／CAPABILITY_UNAVAILABLE，且建議包含 request_handoff
- intent 轉為 failed，並有對應的 create_booking_failed 或 change_booking_failed 事件
- 同一通電話可接著呼叫 request_handoff

**拒絕／故障驗收**

- 零訂單、零收據、零派遣
- 其他資格錯誤不會被標成需轉人工
- 沒有席位或轉人工能力時，不得向來電者說已接通

**必交證據**

- 同一測試修前與修後的結果
- hosted PG 的訂單、收據、intent 與事件 readback
- 模型實際收到的工具結果內容

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG gate：r03-qualification.integration.test.ts（不得在本 VM 啟 PG）

### V16

**確認後執行前，所有動作統一重驗提案內容雜湊**

- 優先度：P2；本輪觀察：domain_reproduced_missing_payload_hash_check。
- 原任務：`VCS-CONFIRM-001`、`VCS-BOOK-001`、`VCS-CHANGE-001`、`VCS-REFUND-001`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)；[apps/api/src/common/idempotency/canonical-json.ts](../../apps/api/src/common/idempotency/canonical-json.ts)；[apps/api/src/modules/voice-booking/voice-booking.repository.ts](../../apps/api/src/modules/voice-booking/voice-booking.repository.ts)；[infra/migrations/V0147\_\_voice_continuous_llm_multi_task.sql](../../infra/migrations/V0147__voice_continuous_llm_multi_task.sql)
- 正式符號／邊界：`executeConfirmedProposalEffect`、`hashPayload`、`computePayloadHash`、`voice.proposal.payload_hash`
- 寫入範圍：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`；`tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts`；`tests/unit/voice-customer-service/formal-domain-regression.test.ts`；`tests/integration/voice-customer-service/r03-confirm-tx-dispatch.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。#3887 的換車提案已使用 computePayloadHash，且修改同一檔案，須先排定順序。此項不屬於 V09 的嵌入式 factory 清理。
- 相關 PR：[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)

**實作與交付步驟**

1. 現況：只有回撥會重驗雜湊。改單、取消、退款的提案內容若在確認前被改動，仍會照改動後的內容執行（以正式 domain 加測試替身重現）；建單與客訴案件依程式追讀也沒有檢查。目前程式建立提案後只更新 status，須由外部直接改資料庫才會發生，屬防護不一致，優先度較低。
2. 先統一雜湊函式，不能直接加上比對。建單、改單、取消、客訴、退款五個 prepare 使用 hashPayload，結果受欄位順序影響；payload 存入 jsonb 再讀回後順序可能改變，直接比對會把正常的確認也擋掉。五處都先改用 computePayloadHash。hashPayload 另有一處用於產生乘客識別碼，不要更動。
3. 在 executeConfirmedProposalEffect 入口統一比對一次，不符就拒絕且不進入任何 effect；回撥原有的比對改用同一處。
4. 契約沒有專用錯誤碼。由 owner 從現有錯誤碼中選定一個能引導模型重新準備提案的，不為此新增。回撥目前回 IDENTITY_REQUIRED，若改變須同步更新既有回歸。
5. 明定部署交接：上線時尚未過期的舊提案（效期 180 秒）帶的是舊雜湊，須要求重新確認，不得為了相容而略過比對。

**沿用能力**

- common/idempotency/canonical-json.ts 的 computePayloadHash
- 回撥現有的重驗與 formal-domain-regression 的回撥竄改案例
- ConfirmedEffectRejectedError 的回滾與失敗事件

**應移除或不得新增的路徑**

- 五個 prepare 對 hashPayload 的使用
- 回撥 effect 內重複的比對；不在每個 effect 各寫一份

**正向驗收**

- 所有提案類型經真 PG 寫入並讀回後，未改動者都能正常確認
- 確認重送仍只產生一次結果

**拒絕／故障驗收**

- 內容被改動的提案一律拒絕，訂單、退款、案件與回撥都沒有副作用
- 只有欄位順序不同的提案不得被拒；須用真 PG 的 jsonb 讀回驗證，記憶體替身測不出來

**必交證據**

- 每種提案的竄改與未竄改結果對照
- 真 PG 讀回後的雜湊比對結果
- 部署交接時舊提案的處理結果

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG gate：r03-confirm-tx-dispatch 與 r03-callback-recipient integration suite（不得在本 VM 啟 PG）

### V17

**補測試：訂單缺少資格或需求資料時不得改單**

- 優先度：P2；本輪觀察：guard_verified_regression_test_missing。
- 原任務：`VCS-CHANGE-001`、`VOICE-R03-QUALIFICATION-REQUALIFY-20261210`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)；[tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts](../../tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts)；[tests/integration/voice-customer-service/r03-qualification.integration.test.ts](../../tests/integration/voice-customer-service/r03-qualification.integration.test.ts)
- 正式符號／邊界：`bookingQualification`、`bookingRequirements`、`prepare_booking_change`、`respond_to_confirmation`
- 寫入範圍：`tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts`；`tests/integration/voice-customer-service/r03-qualification.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。與 V15、V16、V18 共用同一個 unit harness，r03-qualification 與 V10 共用，依序加入案例。
- 相關 PR：[#3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804)

**實作與交付步驟**

1. 現況：訂單缺少 bookingQualification 或 bookingRequirements 時，確認改單會回 CAPABILITY_UNAVAILABLE，且不寫入任何變更。已用正式 domain 加測試替身實測三種情況，行為正確，但沒有測試守住。
2. 補參數化測試：缺任一資料，分別改人數、行李尺寸、特殊需求，以及只改行李數；都要驗錯誤碼與零寫入。
3. 由產品決定 prepare 是否提前拒絕。現在來電者會先聽完覆誦、回答確認，之後才被拒絕。若要提前拒絕，確認階段的檢查仍須保留，並先向 domain writer 協調寫入範圍。
4. 用 PG 盤點是否有來電者查得到、但缺少這些資料的訂單。目前程式只有語音建單會寫入這份資料，其他通路的訂單若被授權查詢就會落入此情況；是否實際存在尚未查證。若存在，拒絕時應提供可行的下一步，回傳形狀沿用 V15。

**沿用能力**

- f05-f06-f08-f11 既有的確認測試 harness
- r03-qualification 既有的 PG 建單與改單輔助函式

**應移除或不得新增的路徑**

- 不恢復舊 factory 只改行李數時略過需求資料的做法
- 不以預設值補出缺少的需求資料

**正向驗收**

- 資料完整的訂單改單行為不變

**拒絕／故障驗收**

- 缺任一資料時所有改單欄位都被拒絕，訂單內容與版本不變
- 不得默默丟掉輪椅、人數等需求後回報成功

**必交證據**

- 參數化測試結果
- 移除正式檢查後測試會失敗的證明
- 盤點查詢的範圍與筆數，不得包含個資

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG gate：r03-qualification.integration.test.ts（不得在本 VM 啟 PG）

### V18

**確認時重驗訂單狀態：修正改單會改到已完成訂單，並補取消的測試**

- 優先度：P1；本輪觀察：domain_reproduced_change_after_completion_defect。
- 原任務：`VCS-CHANGE-001`、`VCS-ORDERCORE-001`、`VOICE-R03-CONFIRM-TX-DISPATCH-20261210`
- 能力角色：原正式語音領域實作 owner；獨立審查：獨立正式 caller / 契約 reviewer。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)；[apps/api/src/modules/owned-mobility/owned-mobility.service.ts](../../apps/api/src/modules/owned-mobility/owned-mobility.service.ts)；[apps/api/src/modules/owned-mobility/owned-mobility.repository.ts](../../apps/api/src/modules/owned-mobility/owned-mobility.repository.ts)；[tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts](../../tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts)；[tests/integration/voice-customer-service/r03-confirm-tx-dispatch.integration.test.ts](../../tests/integration/voice-customer-service/r03-confirm-tx-dispatch.integration.test.ts)
- 正式符號／邊界：`executeConfirmedProposalEffect（change_booking、cancel_booking）`、`isOrderCancelableWindow`、`commitVoiceOrderMutation`、`finalizeDriverTaskCompletionInTransaction`
- 寫入範圍：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`；`tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts`；`tests/integration/voice-customer-service/r03-confirm-tx-dispatch.integration.test.ts`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：現行 Supervisor 核對原卡/歸檔與 writer；同一檔案同時只給一位 writer，其他 agent 可先交契約、測試資料或唯讀審查。改單的狀態檢查已由 #3887 實作，2026-12-21 合併進 dev（30eef26e3），2026-12-22 核對三處呼叫都在。本項不另派第二位 writer 重做，只負責補測試、真 PG 驗證，以及補上出發後拒絕改單的轉人工建議。若判定需要修改 owned-mobility.service.ts，先與 P02、V08 協調。
- 相關 PR：[#3761](https://github.com/ajoe734/drts-fleet-platform/pull/3761)、[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)

**實作與交付步驟**

1. 現況缺陷：改單提案建立後、來電者確認前，訂單若轉為已完成，確認仍回成功並改掉訂單內容。已用正式 domain 加測試替身重現：狀態維持 completed，行李數由 0 變 2。2026-12-16 以同一組測試重驗：dev（43adef5e94）仍有缺陷；#3887（ca20c37dd0）會拒絕且不改訂單，鎖定時才轉換狀態也一樣。真 PG 尚未重現。取消在相同情況會正確拒絕，但沒有測試。
2. 原因：改單在確認時只比對版本，不檢查狀態；依程式追讀，完成行程的寫入不會遞增 aggregateVersion，版本比對因此擋不住。
3. 修法：改單在前置讀取與 commitVoiceOrderMutation 已鎖定的資料列上各檢查一次狀態，與 prepare_booking_change 共用同一個判斷，不符就拒絕且不寫入。#3887 的 canPrepareVoiceChange 已照此實作，2026-12-21 合併後三處呼叫都在。前置讀取時它回 CAPABILITY_UNAVAILABLE，訊息是「原派車或資格已變更」，鎖定後才回 ORDER_VERSION_CHANGED；由 owner 確認模型能如實告知來電者訂單已完成或已取消，必要時統一為 ORDER_VERSION_CHANGED。
4. 不要只靠在完成行程時遞增版本來修。那會影響派遣等其他寫入者，也不能取代狀態檢查。
5. 產品決定（2026-12-16）：司機出發後（enroute_pickup、arrived_pickup、on_trip、proof_pending），來電者不能再用語音改單，需要時轉專人處理。#3887 合併後 dev 已依此拒絕；但拒絕時沒有附轉人工建議，須補上 suggested_next_actions: ["request_handoff"]，回傳形狀沿用 V15，伺服器不自動轉接。這個決定只涵蓋改單，取消仍依現行規則。
6. 補測試：改單與取消，分別在版本相同但狀態為已完成、已取消時確認；PG 測試另驗前置讀取之後、取得鎖之前訂單才完成的情況。#3887 已測司機出發後的改單，但還沒有已完成、已取消的案例。

**沿用能力**

- 取消流程在鎖定前後各檢查一次的既有做法
- prepare_booking_change 既有的狀態判斷
- r03-confirm-tx-dispatch (d)/(e) 的 PG fixture

**應移除或不得新增的路徑**

- 只以版本判斷訂單能否改單的假設
- 不新增第二套訂單狀態規則

**正向驗收**

- 未完成的訂單改單與取消行為不變
- 狀態改變時模型會收到訂單已變更的結果，可如實告知來電者

**拒絕／故障驗收**

- 已完成或已取消的訂單不得被改單或取消，訂單內容、版本、派遣與收據都不變
- 前置讀取後才完成的訂單，須在鎖定後被擋下
- 司機出發後的改單一律拒絕，訂單不變；工具結果須包含 request_handoff 建議

**必交證據**

- 改單案例修前失敗、修後通過的同一測試
- 真 PG 的並行順序與訂單 readback
- 司機出發後改單被拒絕的測試結果，以及模型實際收到的工具結果內容

**限定驗證命令／執行環境**

- timeout 180s pnpm exec vitest run tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts --maxWorkers=1 --no-file-parallelism
- 既有 hosted PG gate：r03-confirm-tx-dispatch.integration.test.ts（不得在本 VM 啟 PG）

## 5. 原15張音訊工作卡

### A01

**對回原 15 張音訊卡、開發子卡與現行驗收規格**

- 優先度：P0；本輪觀察：原任務群與多個交付 PR 已存在；本次未讀 active runtime board，不能宣稱已登錄本補充規格或已派工。。
- 原任務：`VOICE-E2E-REGISTER-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[AI_COLLABORATION_GUIDE.md](../../AI_COLLABORATION_GUIDE.md)；[docs/04-uat/project-progress-feedback-20261213.md](../../docs/04-uat/project-progress-feedback-20261213.md)；[docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md](../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)；[tools/development-orchestrator/bin/ai_status.py](../../tools/development-orchestrator/bin/ai_status.py)；[tools/development-orchestrator/control_plane/usecases/task_board_commands.py](../../tools/development-orchestrator/control_plane/usecases/task_board_commands.py)
- 正式符號／邊界：`command_assign`、`command_note`、`TaskBoardCommandExecutor`
- 寫入範圍：`docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：本卡只負責既有控制面對帳與規格接回；不要求其他 leaf 等全部 runtime 驗收完成才寫介面。舊 VCS wave adapter 僅接受原 VCS-\* manifest，不能拿本補充清單直接 apply。
- 相關 PR：[#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885)、[#3899](https://github.com/ajoe734/drts-fleet-platform/pull/3899)、[#3976](https://github.com/ajoe734/drts-fleet-platform/pull/3976)

**實作與交付步驟**

1. 由現行 Supervisor 讀 current 與 archive 最小投影，對回原 task ID、owner/reviewer、spec、候選、write scopes、required_acceptance。
2. 對照本次工作包逐項記錄原卡接續、既有開發子卡接回或已歸檔後續處置，不重複註冊。
3. 保留現行 acceptance gates、候選與 lifecycle；以既有 assign + TASK_METADATA_JSON / TaskBoardCommandExecutor 接回獲審規格，再讀回結果。
4. 記錄規格 commit/hash、原 finding、scope 重疊與處置；note 只能通知 next，不能冒稱已改 task_spec_ref。

**沿用能力**

- 原 15 張 VOICE-E2E-\* 任務及已存在開發子卡
- 現行 Supervisor 與 canonical ai-status.json / archive
- 既有 task metadata 與獨立審查流程

**應移除或不得新增的路徑**

- 任何新造的平行任務看板或把 planning JSON 當 runtime 狀態的宣稱

**正向驗收**

- 15 個原 ID 各有現行或歸檔對照與明確接回處置。
- owner/reviewer 與 required_acceptance 可由實際 board 讀回，無角色或完成狀態推測。
- 本次 spec metadata 寫回與讀回有 source commit/hash 及結果。

**拒絕／故障驗收**

- archive 已有 ID 不可重複註冊。
- note 不可被宣稱為 task_spec_ref 或 required_acceptance 更新。
- 沒有 active runtime context 時不可自建 board、清除 ORCH_DISPATCH 或冒充 Supervisor。

**必交證據**

- 原卡最小去識別對帳表
- 規格 source commit/hash
- 正式 mutation/readback receipt 或明確未接回狀態
- scope 衝突清單

**限定驗證命令／執行環境**

- git diff --check

**具體外部條件**

- 現行 Supervisor 的 canonical status root 與原卡最小讀回權限

### A02

**完成真 Asterisk 雙向媒體診斷並固定唯一 UA driver contract**

- 優先度：P1；本輪觀察：PR #3850 仍 open（087da476a1594412a99c144c5063897f8ea428ee）；已有 PJSUA2 caller / synthetic ARI peer 與離線測試；#3910 的自製 bridge 不是實際 Asterisk。。
- 原任務：`VOICE-E2E-SIP-UA-SPIKE-001`、`VOICE-E2E-SIP-UA-SPIKE-001-DEV`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/sip-ua-spike/](../../tests/e2e/voice-audio/sip-ua-spike/)；[tests/e2e/voice-audio/sip-ua-preflight/](../../tests/e2e/voice-audio/sip-ua-preflight/)；[tests/e2e/voice-audio/sip-to-llm-sim/pbx-sip-ari-bridge.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/pbx-sip-ari-bridge.mjs)
- 正式符號／邊界：`startAriLoopbackServer`、`triggerSyntheticInboundCall`、`startSipAriBridge`
- 寫入範圍：`tests/e2e/voice-audio/sip-ua-spike/`；`tests/e2e/voice-audio/sip-ua-preflight/`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：A04 先交最小 runtime milestone，A02 消費；不以 A04 整卡完成作硬相依，也不反向等待 RTP/SCENARIO/COMPOSE。A05/ A06 可先按草案介面準備，定案後整合。
- 相關 PR：[#3813](https://github.com/ajoe734/drts-fleet-platform/pull/3813)、[#3821](https://github.com/ajoe734/drts-fleet-platform/pull/3821)、[#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 消費 ASTERISK 第一階段最小 hosted endpoint，完成 SIP INVITE/BYE 及雙向 RTP baseline。
2. 在同配置確認上游已產生有聲回程後，啟用 no-return control 並證明 caller 零收到。
3. 保存受控 SIP/RTP trace、WAV/hash、runtime/config/module 版本與 teardown receipt。
4. 依實測定案唯一 UA driver contract，交 RTP/SCENARIO 接入；已做的離線選型比較保留診斷範圍。

**沿用能力**

- sip-ua-spike 的 caller/audio/capture verifier
- sip-ua-preflight 的 config 與 no-return 證據檢查
- 既有固定 Asterisk package/module inputs

**應移除或不得新增的路徑**

- 定案後同用途且無 caller 的重複 UA driver（須先盤點實際引用與 coverage）
- 把 synthetic ARI peer 成功標為真 Asterisk 成功的輸出

**正向驗收**

- 真 Asterisk 程序與 modules 可核實；SIP 與雙向音訊 trace 綁同 Call-ID。
- baseline 有聲，negative control 同時證明 upstream 有聲與 caller 零收到。
- UA driver contract 與資源清理可重查。

**拒絕／故障驗收**

- 上游沒有任何輸出不能當 no-return control 成功。
- 離線 unit 或 synthetic ARI peer 不可認列 hosted 真 Asterisk。
- UA 未定案時不可宣稱 driver contract 已凍結。

**必交證據**

- 實際 PBX version/module/config hash
- SIP trace 與 caller/return WAV controlled refs/hash
- 正負對照報告
- cleanup receipt
- 候選 SHA 與 UA contract

**限定驗證命令／執行環境**

- python3 -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p test_spike.py
- bash -n tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh
- node --test tests/e2e/voice-audio/sip-ua-preflight/config.test.mjs tests/e2e/voice-audio/sip-ua-preflight/no-return-evidence.test.mjs

**具體外部條件**

- 授權 hosted 隔離 runner
- A04 第一階段真 Asterisk endpoint
- 受控音訊與 trace 儲存位置

### A03

**補齊一通閉環與十個 smoke 的多輪音訊分支及分層來源**

- 優先度：P1；本輪觀察：#3855 的 schema/validator/素材已合併；#3910 新增 130 筆 synthetic corpus，但該實跑僅 5 scenarios，真人 holdout 不可因此補數。。
- 原任務：`VOICE-E2E-CORPUS-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/fixtures/voice-audio-e2e/](../../tests/fixtures/voice-audio-e2e/)；[tests/fixtures/voice-customer-service/stratified-corpus-plan.json](../../tests/fixtures/voice-customer-service/stratified-corpus-plan.json)；[tests/e2e/voice-audio/sip-to-llm-sim/synthetic-corpus-130.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/synthetic-corpus-130.mjs)；[tests/e2e/voice-audio/sip-to-llm-sim/audio-synth.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/audio-synth.mjs)
- 正式符號／邊界：`validateCorpus`、`playbackAssets`、`SYNTHETIC_CORPUS_130`、`validateSyntheticCorpus130`、`synthesizeSpeechToUlawFrames`
- 寫入範圍：`tests/fixtures/voice-audio-e2e/`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：與 A06 先定回覆/事件到 caller WAV 分支契約；首通與 smoke 不等 130 真人收齊或 SIP 全部完成。真人來源/評分由原 VCS-LANGGEOQA-001 接回，不另建語言分類器。
- 相關 PR：[#3855](https://github.com/ajoe734/drts-fleet-platform/pull/3855)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 將首通 VA-B01 與十個 smoke 的追問、澄清、更正、同意/拒絕、改期/取消 WAV 分支納入既有 manifest。
2. 沿 canonical case_id / turn_id / source_utterance_ref 綁素材、codec、hash、source_type、合成器與版本。
3. 把新 synthetic130 可重用文字/合成輸入接回單一語料索引，分開 corpus 定義數、實際播放數、模型評測數、真人數。
4. 並行採集原分層真人 holdout，維持 consent、speaker/script/session/hash 分割與獨立評分。
5. 修正 current README 仍把離線 unit/contracts 寫為 D0 或指向被取代規格的說法；歷史證據不重寫。

**沿用能力**

- 既有 corpus manifest/schema/validator/playback assets
- #3910 synthetic corpus 作合成來源
- 原五層 holdout 協議

**應移除或不得新增的路徑**

- 新輸出中的 130 定義數等同 130 實測數宣稱
- current README 的 D0=offline 錯誤用語
- 同一 case/turn 的重複 corpus 索引

**正向驗收**

- 首通與 smoke 所有必要音訊分支可播放且 hash 可驗。
- synthetic 與 human_consented 分母明確區分。
- 語言/否定/時間/地點 reference 可用於事後語意評分。

**拒絕／故障驗收**

- 缺素材時記 not_run/blocked，不自動注入固定確認。
- synthetic speaker_id 不可當真人說話者數。
- Mandarin TTS 的台語文字標記不等於台語發音與理解已驗證。

**必交證據**

- 素材 manifest/hash/version
- case/turn branch coverage
- consent/provenance 受控引用
- 實際播放與模型評測分母
- 真人分層獨立評分

**限定驗證命令／執行環境**

- git diff --check

**具體外部條件**

- 合成素材生成的現行受控資源
- 真人 holdout 的同意來源與母語獨立評分者（不作首通 synthetic D2 前置）

### A04

**將固定 PBX package 組成兩階段真 Asterisk hosted runtime**

- 優先度：P1；本輪觀察：已有固定 Asterisk package/module inputs；#3910 使用自製 ARI/SIP loopback，未提供真 Asterisk 正式叫車閉環。。
- 原任務：`VOICE-E2E-ASTERISK-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh](../../tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh)；[tests/e2e/voice-audio/sip-ua-spike/pbx_peer.py](../../tests/e2e/voice-audio/sip-ua-spike/pbx_peer.py)；[tests/e2e/voice-audio/sip-to-llm-sim/pbx-sip-ari-bridge.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/pbx-sip-ari-bridge.mjs)；[docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md](../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)
- 正式符號／邊界：`startSipAriBridge`、`startAriLoopbackServer`
- 寫入範圍：`docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：runtime 產品/infra 變更 scope 由原 ASTERISK 卡確認，本文不臆造現行授權。階段一不等 A02；階段二才消費 A02 選型，避免整卡循環相依。
- 相關 PR：[#3813](https://github.com/ajoe734/drts-fleet-platform/pull/3813)、[#3821](https://github.com/ajoe734/drts-fleet-platform/pull/3821)、[#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 階段一重用固定 package 與核定 PBX 設定提供最小 PJSIP/ARI endpoint，讓 SPIKE 先測。
2. 階段二接正式 Stasis/Bridge/ExternalMedia/Worker，不用 synthetic ARI core 代替 Asterisk。
3. 輸出 image/module/config hash、readiness、run namespace、channel/bridge 清理與 fault teardown 收據。
4. 正式 runtime 路徑由 COMPOSE 唯一入口消費；實際新增路徑由原卡依現有 PBX layout 核定。

**沿用能力**

- #3813/#3821 固定 package 與 module inputs
- 既有 PBX 設定及 Stasis/ExternalMedia 接線
- SPIKE 選定 UA contract

**應移除或不得新增的路徑**

- 正式 D2 profile 中以 synthetic ARI peer 取代真 PBX 的接線
- 同用途第二套 runtime 啟動入口（完成 caller inventory 後收斂）

**正向驗收**

- hosted 真 Asterisk 版本與必要 modules 可重查。
- 正式 Worker 音訊經真 Stasis/Bridge/ExternalMedia。
- 成功、掛斷、故障都清理 channel/bridge/media 資源。

**拒絕／故障驗收**

- 套件存在或 readiness 200 不可當語音通話通過。
- 自製 UDP/ARI bridge 不可標成實際 Asterisk。
- 有殘留資源或 cleanup 失敗不可隱藏成成功。

**必交證據**

- runtime image/module/config hashes
- PBX readiness / channel / bridge trace
- 正式 Worker media correlation
- cleanup receipt

**限定驗證命令／執行環境**

- bash -n tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh
- git diff --check

**具體外部條件**

- 授權 hosted PBX runtime 與隔離 namespace
- 現行已核定 PBX infra write scopes

### A05

**收斂唯一音訊注入擷取 driver 與故障量測**

- 優先度：P1；本輪觀察：UA spike 與 #3910 各有可重用 codec/packet/capture 能力；尚未核實正式 Asterisk/API/PG 全鏈 caller/assistant 音訊 bundle。。
- 原任務：`VOICE-E2E-RTP-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/sip-ua-spike/audio.py](../../tests/e2e/voice-audio/sip-ua-spike/audio.py)；[tests/e2e/voice-audio/sip-ua-spike/caller.py](../../tests/e2e/voice-audio/sip-ua-spike/caller.py)；[tests/e2e/voice-audio/sip-ua-spike/verify_capture.py](../../tests/e2e/voice-audio/sip-ua-spike/verify_capture.py)；[tests/e2e/voice-audio/sip-to-llm-sim/sip-rtp-ua.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/sip-rtp-ua.mjs)；[tests/e2e/voice-audio/sip-to-llm-sim/audio-synth.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/audio-synth.mjs)
- 正式符號／邊界：`placeSipCall`、`encodeRtpPacket`、`decodeRtpPacket`、`synthesizeSpeechToUlawFrames`
- 寫入範圍：`tests/e2e/voice-audio/sip-ua-spike/`；`tests/e2e/voice-audio/sip-to-llm-sim/sip-rtp-ua.mjs`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：A02 與本卡對同目錄保持一位 writer；本卡可先準備介面與 codec tests，最終接線才依 UA contract 凍結，不引入第三套 UA。
- 相關 PR：[#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850)、[#3855](https://github.com/ajoe734/drts-fleet-platform/pull/3855)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 按 A02 凍結 UA contract 重用 packet/codec/capture helpers，完成 caller injection 與 assistant capture。
2. 將 RTP sequence/timestamp/source 綁到 Call-ID/session，重建可受控播放的 WAV 並計算 hash。
3. 同 driver 加入 barge-in、loss/jitter 與回程阻斷控制，提供量測給 SCENARIO/FAULT。
4. 盤點並刪除定案後沒有使用的重複 driver，保留有獨立目的的明示診斷 profile。

**沿用能力**

- 既有 spike audio/capture verifier
- #3910 SIP/RTP codec helpers
- CORPUS PCMU assets

**應移除或不得新增的路徑**

- UA 定案後重複且無 caller 的同用途 injection/capture implementation
- 把自播或 echo 當 assistant 回程的判準

**正向驗收**

- caller/assistant 音源分離、trace/hash 可核對。
- 雙向 timing、loss/jitter 指標可量測。
- return/no-return 對照能定位回程邊界。

**拒絕／故障驗收**

- 只計 packet 數或音量不能宣稱語意/業務完成。
- 上游無聲不算回程阻斷證明。
- 同一檔案由兩張卡同時改不可直接平行合併。

**必交證據**

- caller/assistant WAV controlled refs/hash
- RTP source/sequence/timestamp summary
- fault control settings
- UA driver version

**限定驗證命令／執行環境**

- node --test tests/e2e/voice-audio/sip-to-llm-sim/sip-to-llm-sim.test.mjs
- git diff --check

**具體外部條件**

- A02 driver contract milestone
- 受控音訊 artifacts storage

### A06

**建立事件驅動多輪 caller 及逐案業務成功判準**

- 優先度：P0；本輪觀察：#3910 hosted run 的 booking/Geo autonomous_tools 均為空仍 passed；現行 passed 只驗媒體，全場任意工具 >=1 可使 overall pass。。
- 原任務：`VOICE-E2E-SCENARIO-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/sip-to-llm-sim/run-sip-to-llm-sim.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/run-sip-to-llm-sim.mjs)；[tests/e2e/voice-audio/case-map/case-map.mjs](../../tests/e2e/voice-audio/case-map/case-map.mjs)；[tests/fixtures/voice-customer-service/cases-86.json](../../tests/fixtures/voice-customer-service/cases-86.json)；[docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md](../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)
- 正式符號／邊界：`runSimulation`、`scenarioDefs`、`loadCaseMap`
- 寫入範圍：`tests/e2e/voice-audio/sip-to-llm-sim/run-sip-to-llm-sim.mjs`；`docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：A03/A05/A07/A08 先按介面並行；本卡最小閉環不等待全部 130 人聲或 86 素材。共用 runner 由 A13 指定單一 writer；正式 schema/provider 缺陷回原 VCS owner。
- 相關 PR：[#3851](https://github.com/ajoe734/drts-fleet-platform/pull/3851)、[#3853](https://github.com/ajoe734/drts-fleet-platform/pull/3853)、[#3855](https://github.com/ajoe734/drts-fleet-platform/pull/3855)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 先對首通 VA-B01 定義 pending/refine/readback/confirm/receipt/hangup 狀態與有界等待。
2. 根據模型實際回覆及正式事件選下一段 caller WAV，支援地點更正、拒絕與補問，不固定線性 sleep。
3. 每個具業務名稱的 scenario 使用自己的 semantic/business postconditions，連 API-DB 權威 outcome。
4. 未知 route、unavailable 工具、工具參數重試耗盡、未建單或未完成 Geo 均不得由有聲回程覆蓋成 pass。
5. expected_tools 只事後評分，不呼叫工具、不注入確認、不替 LLM 選下一步工具。

**沿用能力**

- canonical cases-86.json 與 loadCaseMap
- 既有 corpus/audio branches
- API-DB 正式 readback validators

**應移除或不得新增的路徑**

- 業務 scenario 只驗 SIP/RTP/audible 的成功條件
- 以全場 totalToolCalls>=1 取代逐案結果的 overall 判準
- 未使用的 fixed-order 或 fixed-sleep 對話排程

**正向驗收**

- VA-B01 由真 caller 音訊驅動 Geo、權威讀回、後讀回確認與正式 receipt。
- Geo 澄清/更正正確保留線索及 revision。
- 每案結果有自己的 postcondition 與 artifact 引用。

**拒絕／故障驗收**

- 重播 #3910 booking/Geo 無工具結果應判未完成而非 pass。
- KB 成功不能抵 booking/Geo 失敗。
- 沒有素材或未聽完 readback 不可自動注入同意。

**必交證據**

- scenario event/turn trace
- 逐案 semantic reference 與實際工具/業務結果
- caller branch identifiers
- failure first-boundary report

**限定驗證命令／執行環境**

- node --test tests/e2e/voice-audio/sip-to-llm-sim/sip-to-llm-sim.test.mjs
- node --test tests/e2e/voice-audio/case-map/case-map.test.mjs
- git diff --check

**具體外部條件**

- A03 首通素材分支與 A05 driver milestone
- 正式 API-DB outcome oracle

### A07

**把實際媒體與業務收據接入唯一 evidence bundle**

- 優先度：P0；本輪觀察：#3854 bundle/validator 已合併；#3910 artifact 只有 report JSON，130 corpus 定義數與 5 scenario 執行數需要分開。。
- 原任務：`VOICE-E2E-EVIDENCE-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/evidence/format.mjs](../../tests/e2e/voice-audio/evidence/format.mjs)；[tests/e2e/voice-audio/evidence/validate.mjs](../../tests/e2e/voice-audio/evidence/validate.mjs)；[tests/e2e/voice-audio/evidence/store.mjs](../../tests/e2e/voice-audio/evidence/store.mjs)；[tests/e2e/voice-audio/provider/native-tool-events.ts](../../tests/e2e/voice-audio/provider/native-tool-events.ts)；[tests/e2e/voice-audio/sip-to-llm-sim/run-sip-to-llm-sim.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/run-sip-to-llm-sim.mjs)
- 正式符號／邊界：`scopeShape`、`manifestSha256`
- 寫入範圍：`tests/e2e/voice-audio/evidence/`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：format/validator 一位 writer；A06/A08/A09 提供實際觀測與收據契約，A13 只接線。歷史 artifact 不重寫、不補算通過。
- 相關 PR：[#3854](https://github.com/ajoe734/drts-fleet-platform/pull/3854)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)、[#3960](https://github.com/ajoe734/drts-fleet-platform/pull/3960)

**實作與交付步驟**

1. 以既有 schema 接實際 RTP/provider/API/DB collectors，不新增第二種業務結果格式。
2. 統一 candidate/profile/case/attempt、Call-ID/session、proposal/confirmation/receipt/order/dispatch/cleanup 關聯。
3. 分開 corpus 定義數、實際播放案例數、模型評測數與原分層驗收分母；5 不可說成 130。
4. 新產出 deterministic 診斷統一 media_only_deterministic 命名；保留歷史 bundle hash 與原非 SIP D2 有效範圍。
5. 診斷媒體成功與業務成功分欄；缺必要 artifacts、未知 route 或業務未完成不可 passed。

**沿用能力**

- 既有 format/validate/store
- 正式 Worker native tool observations
- canonical case-map evidence levels

**應移除或不得新增的路徑**

- 新輸出的 deterministic 相容別名
- 手填成功 manifest 代替真 collector 的產物
- 將異候選或不同 profile 拼成單一 pass 的聚合

**正向驗收**

- 同 run 的雙向音訊、provider input/tool/result、正式 receipt/dispatch/cleanup 可追溯。
- 缺證據與 not_run/blocked/failed/pass 映射明確。
- bundle 可由獨立 reviewer 重建結論。

**拒絕／故障驗收**

- 音訊 hash 存在不代表 WAV 已可取回。
- artifact ZIP digest 不能冒稱 JSON 單檔 hash。
- media_only_deterministic 不可認列 live D2。

**必交證據**

- 完整 candidate/config/model/schema/data manifest
- 受控 caller/assistant WAV refs/hash
- API/DB/dispatch/cleanup receipts
- 每案 case/profile/attempt 與分母

**限定驗證命令／執行環境**

- node --test tests/e2e/voice-audio/evidence/evidence.test.mjs
- git diff --check

**具體外部條件**

- 受控 artifacts storage 與回讀機制

### A08

**以正式音訊產生的 API/PG 副作用驗證訂單與派遣**

- 優先度：P0；本輪觀察：#3853 正式 migration/PG fixture/readback/dispatch 模組已合併可重用；#3910 仍用 Map/ord_sim，未知 voice route 回通用 HTTP200。。
- 原任務：`VOICE-E2E-API-DB-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/api-db/](../../tests/e2e/voice-audio/api-db/)；[tests/e2e/voice-audio/sip-to-llm-sim/voice-api-sim-gateway.mjs](../../tests/e2e/voice-audio/sip-to-llm-sim/voice-api-sim-gateway.mjs)
- 正式符號／邊界：`withVoiceAudioDatabase`、`assertAwaitingFirstDispatch`、`assertDispatchRun`、`handleVoiceApiSimRequest`、`executeSimulatedTool`
- 寫入範圍：`tests/e2e/voice-audio/api-db/`；`tests/e2e/voice-audio/sip-to-llm-sim/voice-api-sim-gateway.mjs`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：A13 擁有 HTTP/API/Worker 共用 composition；本卡擁有 DB assertions，產品服務修正回原 owner。診斷 gateway P0 由單一 writer 配合 A06/A07 一次修改，不保留新舊成功語意。
- 相關 PR：[#3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804)、[#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818)、[#3853](https://github.com/ajoe734/drts-fleet-platform/pull/3853)、[#3886](https://github.com/ajoe734/drts-fleet-platform/pull/3886)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)、[#3966](https://github.com/ajoe734/drts-fleet-platform/pull/3966)

**實作與交付步驟**

1. 重用正式 migrations 與隔離 PG fixtures，只 seed 租戶/線路/商品/供給等前置資料。
2. 在真 caller/模型/正式 HTTP API 產生效果後，readback 同一 confirmation/receipt/order/work/job/offer/task 及版本。
3. 接入改單/取消、重複確認、掛斷、handoff/recording、晚到 receipt 的實際狀態。
4. 正式 D2 profile 移除 sim gateway 接線；保留診斷時未知 route/method 明確拒絕，未知工具維持 unavailable 並使相關業務 scenario 不通過。
5. 為 scope 隔離及 teardown 提供可核對 receipt；不重寫 domain 或在 fixture 直接建預期結果。

**沿用能力**

- api-db fixture/seed/readback/dispatch validators
- 正式 API tool gateway 與 domain services
- 已合併 R03 confirmation/qualification/history/callback 修正

**應移除或不得新增的路徑**

- 正式 D2 使用 startVoiceApiSimGateway 的接線
- 未知 /callcenter/voice/\* 通用200成功 fallback
- fixture 代替 caller/LLM 觸發預期業務效果的測試路徑

**正向驗收**

- 一次有效確認只有一筆權威效果，receipt/order/dispatch 各鍵與要求一致。
- 改單/取消作用於相同授權單與正確版本。
- 掛斷與重放不重建訂單，清理可驗。
- 既有fixture hosted gate恰好1個test passed、0 skipped、1份voice-audio-d1 receipt，sourceSha等於實際checkout candidate；此D1 gate不替代音訊業務閉環。

**拒絕／故障驗收**

- 未知 route/method 或工具不支持不能返回業務成功。
- ord_sim 或 Map 成功不能代替正式 PG receipt。
- 跨scope、過期確認、重複/缺失/錯綁 receipt 要拒絕。

**必交證據**

- 正式 API correlation 與 PG readback
- receipt/order/work/job/offer/task IDs 的去識別關聯
- migration/data candidate hashes
- isolation/cleanup receipt

**限定驗證命令／執行環境**

- env VOICE_AUDIO_HOSTED_PG=1 timeout 540s pnpm exec vitest run tests/e2e/voice-audio/api-db/fixture.hosted.test.ts
- node --test tests/e2e/voice-audio/sip-to-llm-sim/sip-to-llm-sim.test.mjs
- git diff --check

**具體外部條件**

- 授權 hosted 隔離 PostgreSQL/PostGIS；fixture.hosted 命令僅在該環境執行
- 正式 API composition 與受控測試資料 namespace
- 由授權 hosted job 注入 VOICE_AUDIO_PG_CONTROL_URL，指向隔離 PostgreSQL/PostGIS；不得在本 VM 啟動資料庫。

### A09

**串正式 Worker 真模型觀測、工具契約與 API 結果回送**

- 優先度：P1；本輪觀察：#3893 離線 preflight、#3960 native tool observations 已合併；#3910 已真 hosted Gemini Live，但20次 resolve_location invalid，未證實正式業務完成。。
- 原任務：`VOICE-E2E-LIVE-PROVIDER-001`、`VOICE-E2E-LIVE-PROVIDER-001-DEV`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/provider/](../../tests/e2e/voice-audio/provider/)；[apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts](../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts)；[packages/contracts/src/voice-agent-tools.ts](../../packages/contracts/src/voice-agent-tools.ts)；[tools/voice-d2-live-provider/](../../tools/voice-d2-live-provider/)
- 正式符號／邊界：`preflightProvider`、`buildProviderToolCatalog`、`voiceAgentToolCallSchema`、`receiveTools`、`subscribeNativeProviderObservation`
- 寫入範圍：`tests/e2e/voice-audio/provider/`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：產品 contracts/provider 欄位由原 owner 持有單一 writer，不能本卡私改另一份schema。A04/A05/A06/A08按介面並行；正式執行才等端到端必要資源。
- 相關 PR：[#3752](https://github.com/ajoe734/drts-fleet-platform/pull/3752)、[#3893](https://github.com/ajoe734/drts-fleet-platform/pull/3893)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)、[#3960](https://github.com/ajoe734/drts-fleet-platform/pull/3960)

**實作與交付步驟**

1. 接既有正式 Worker/provider adapter 到真 Asterisk 與正式 API，保存真 input delivery/output/tool/result/usage。
2. 消費已合併 preflight、worker profile、native tool event 模組，不另建 adapter/catalog。
3. 將 resolve_location provider JSON schema 與 strict Zod 各 mode 條件落差交原 VCS-CONTRACT/VCS-GEMINI 後續 owner 修正並驗證。
4. 補去識別 toolName/mode/schemaDigest/issue.path/issue.code 與有限次修復觀測；公開既有 report 無 args，不假稱20筆根因已確定。
5. 綁定實際執行授權/額度/成本與候選；preflight ok 永不冒充 liveAuthorized 或 D2 pass。

**沿用能力**

- #3752 真 provider harness
- provider preflight/worker-profile/native-tool-events
- 唯一 VOICE_AGENT_TOOL_REGISTRY 與正式 adapters

**應移除或不得新增的路徑**

- 第二份 provider tool catalog
- 把 preflight 或輸出音訊成功視為業務通過的判準
- 任何為綠燈放寬正式 validator 的替代路徑

**正向驗收**

- 真 provider session 可關聯 caller audio input、tools、result 回送與usage。
- search/refine/select 合法參數能通過唯一契約，無效參數可有限次恢復。
- 每案業務後置條件可由正式結果驗證。

**拒絕／故障驗收**

- 20 invalid 的觀測不可被 overall 任一工具成功遮蔽。
- 沒有 raw args/issue證據不得聲稱已定位實際每筆錯誤。
- preflight liveAuthorized:false 不可被抹成已批准。

**必交證據**

- provider session/input delivery/tool/result/usage observations
- schema digest 與去識別 validation issues
- 實際候選與model/protocol profile
- 執行額度與成本 receipt

**限定驗證命令／執行環境**

- timeout 120s node --test tests/e2e/voice-audio/provider/preflight.test.mjs
- timeout 120s node --test tests/d2/voice-customer-service/budget-and-privacy.test.mjs
- git diff --check

**具體外部條件**

- 授權 live provider 帳號/配額與 hosted runtime
- 原 contracts/provider owner 的 schema修正交付

### A10

**逐案驗證音訊、API、provider 故障與權威恢復**

- 優先度：P1；本輪觀察：原 fault probes 可重用；正式 provider recovery #3968 仍 open，不可用 fail-closed 或 simulator recovery 當 VA-R06 通過。。
- 原任務：`VOICE-E2E-FAULT-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/](../../tests/e2e/voice-audio/)；[tools/voice-d2-live-provider/](../../tools/voice-d2-live-provider/)；[apps/voice-media-worker/src/server/native-voice-route.ts](../../apps/voice-media-worker/src/server/native-voice-route.ts)
- 正式符號／邊界：`handleDuplexEvent`、`NativeVoiceCallRoute`
- 寫入範圍：`tests/e2e/voice-audio/`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：範圍需收斂為原卡核定 fault 子範圍，不能廣泛改其他leaf。準備可立即並行；VA-R06 執行依原 VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212 合併，不阻塞其他已具備故障案。
- 相關 PR：[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)、[#3968](https://github.com/ajoe734/drts-fleet-platform/pull/3968)

**實作與交付步驟**

1. 用同一 scenario/UA driver 注入插話、caller drop、RTP loss/jitter、API timeout/晚到 receipt、真 provider disconnect。
2. 對各故障明確驗 session/lease/generation、pending work、confirmation、order/receipt 的權威狀態。
3. #3968 合併固定候選後執行真 provider 有界 reconnect 與 snapshot 恢復，驗晚到事件不污染新 generation。
4. handoff 等待/連線/接通中斷各自保留並驗對應權威結果。

**沿用能力**

- 既有 provider/PBX/API fault probes
- A05 RTP fault controls
- A06 scenario 與 A08 readback

**應移除或不得新增的路徑**

- 以比較 collector 或 simulator 恢復冒充正式 route 恢復的結論
- 把 terminate/fail-closed 記成 reconnect 成功的判準

**正向驗收**

- 真斷線後依權威snapshot有界恢復或正確中止。
- 已完成交易可查、未完成工作狀態明確。
- 插話/晚到事件/重放不重單、不重用確認、不污染新 generation。

**拒絕／故障驗收**

- fixture 注入恢復快照不能代替產品恢復。
- fail-closed不可認列 reconnect。
- fault 被注入但沒有觀察權威結果不能通過。

**必交證據**

- fault injection timeline
- 正式 route/provider/generation events
- API/PG state before/after
- receipt replay 與 cleanup artifacts

**限定驗證命令／執行環境**

- git diff --check

**具體外部條件**

- 授權 hosted 故障注入環境
- #3968 正式合併候選供 VA-R06 使用

### A11

**補原86案各層級素材與執行證據對照**

- 優先度：P1；本輪觀察：#3851 的86案與77個D2義務、原owner/交疊層級映射已合併；映射存在不等於案例已執行。。
- 原任務：`VOICE-E2E-CASE-MAP-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/case-map/](../../tests/e2e/voice-audio/case-map/)；[tests/fixtures/voice-customer-service/cases-86.json](../../tests/fixtures/voice-customer-service/cases-86.json)；[docs/04-uat/target-voice-customer-service-acceptance.md](../../docs/04-uat/target-voice-customer-service-acceptance.md)
- 正式符號／邊界：`loadCaseMap`
- 寫入範圍：`tests/e2e/voice-audio/case-map/`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：可立即與A03/A06/A07/A15更新契約與證據引用，不等最終runtime。canonical案例變更須原manifest owner單一writer。
- 相關 PR：[#3851](https://github.com/ajoe734/drts-fleet-platform/pull/3851)、[#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885)、[#3899](https://github.com/ajoe734/drts-fleet-platform/pull/3899)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 依唯一86案manifest補所需素材、profile、resource、semantic/business postcondition及run refs。
2. 保留77案D2與其D1/D3交疊義務；9個沒有D2義務的案依原層級。
3. 把十smoke順序與原case IDs接回實際結果，不重建案例ledger。
4. 每個not_run/blocked有具體缺口、原task/owner接回與依賴。

**沿用能力**

- cases-86.json
- loadCaseMap
- 原驗收owner與層級義務

**應移除或不得新增的路徑**

- 重複的全案例catalog/ledger
- 把77義務當完整服務分母的計算
- 把D0改稱unit或把全部D2強迫改SIP的說明

**正向驗收**

- 86 IDs無漏重，原owner/層級可回溯。
- 77 D2義務與9非D2案分清。
- 每個適用結果綁case/profile/attempt/candidate。

**拒絕／故障驗收**

- 不能為湊86/86音訊把D3/D4案塞進D2。
- 不能以mapping存在推算passed。
- 新增SIP profile不可作廢合格原非SIP D2。

**必交證據**

- case/postcondition/material/resource/run mapping
- 逐層級分母與未跑原因
- 原task接回引用

**限定驗證命令／執行環境**

- node --test tests/e2e/voice-audio/case-map/case-map.test.mjs
- git diff --check

### A12

**接唯一 hosted D2 啟動契約與嚴格結果收集**

- 優先度：P1；本輪觀察：#3863已有offline/D1 gates；#3910有真hosted live模擬workflow，但業務判準不足且只上傳report JSON。。
- 原任務：`VOICE-E2E-CI-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[.github/workflows/ci.yml](../../.github/workflows/ci.yml)；[.github/workflows/ci-integ.yml](../../.github/workflows/ci-integ.yml)；[.github/workflows/voice-d2-live-provider-probe.yml](../../.github/workflows/voice-d2-live-provider-probe.yml)；[.github/workflows/voice-sip-llm-sim.yml](../../.github/workflows/voice-sip-llm-sim.yml)
- 正式符號／邊界：`offline-sim-unit`、`hosted-sip-to-llm-live`
- 寫入範圍：`.github/workflows/ci.yml`；`.github/workflows/ci-integ.yml`；`.github/workflows/voice-d2-live-provider-probe.yml`；`.github/workflows/voice-sip-llm-sim.yml`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：workflow由本卡單一writer，A13先凍結介面後可平行實作；不把最終COMPOSE完成作編寫CI前置，避免彼此等待。現行核定授權沿用，不要求使用者重批已授權工作。
- 相關 PR：[#3863](https://github.com/ajoe734/drts-fleet-platform/pull/3863)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 維持offline、D1真PG與D2 live獨立job與明確分母；接A13唯一啟動介面。
2. 核對candidate checkout、built image digest、runner/config/profile，不能以workflow ref混用另候選結果。
3. 加入逐scenario業務gate與未知route拒絕回歸，取消全場任意工具成功抵全案完成。
4. 強制time/cost/concurrency/no-skip；失敗仍保存去識別artifact，cleanup失敗明示。
5. artifact接A07的受控音訊/trace/API/DB/dispatch/cleanup引用，保留diagnostic profile但不維護第二套業務harness。

**沿用能力**

- 既有ci/ci-integ D1 gates
- 既有WIF/hosted執行與artifact機制
- A13啟動契約與A07 bundle

**應移除或不得新增的路徑**

- 把整體workflow success等同每案業務成功的gate
- 新舊並行的正式D2業務入口
- 只保留成功artifact或隱藏skip/cleanup失敗的流程

**正向驗收**

- 同候選執行、每案gate、no-skip與artifact完整。
- 失敗輸出可定位第一邊界，cleanup結果可見。
- offline/D1/live與diagnostic/正式業務標記不混淆。

**拒絕／故障驗收**

- 5 scenarios不得報成130 live完成。
- booking/Geo零業務結果須使相應案失敗。
- 未知route200、skip或不同SHA資料不能造成假綠燈。

**必交證據**

- workflow/job IDs與exact候選
- image digest/config hashes
- per-case結果與artifact indexes
- time/cost/cleanup receipt

**限定驗證命令／執行環境**

- node --test tests/e2e/voice-audio/sip-to-llm-sim/sip-to-llm-sim.test.mjs
- git diff --check

**具體外部條件**

- 授權hosted runner/WIF與受控artifact/cost配置

### A13

**串唯一正式 D2-Audio-SIP 首通叫車閉環**

- 優先度：P0；本輪觀察：已合併多個leaf；#3910是hosted真模型＋自製PBX/API模擬，未證實同版真Asterisk→正式API/PG→dispatch閉環。。
- 原任務：`VOICE-E2E-COMPOSE-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/](../../tests/e2e/voice-audio/)；[docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md](../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)；[docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md](../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
- 正式符號／邊界：`preflightProvider`、`loadCaseMap`、`withVoiceAudioDatabase`、`startVoiceApiSimGateway`、`startAriLoopbackServer`
- 寫入範圍：`docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md`；`docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：唯一runner的新檔/既有檔scope由原COMPOSE卡和A06/A12核定，不臆造授權。介面工作無整卡硬相依；最終run readiness須A02/A04/A05/A06/A07/A08/A09必要milestones到位。不得等待86全部素材/130真人或PSTN才做M2。
- 相關 PR：[#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818)、[#3851](https://github.com/ajoe734/drts-fleet-platform/pull/3851)、[#3853](https://github.com/ajoe734/drts-fleet-platform/pull/3853)、[#3854](https://github.com/ajoe734/drts-fleet-platform/pull/3854)、[#3855](https://github.com/ajoe734/drts-fleet-platform/pull/3855)、[#3863](https://github.com/ajoe734/drts-fleet-platform/pull/3863)、[#3886](https://github.com/ajoe734/drts-fleet-platform/pull/3886)、[#3893](https://github.com/ajoe734/drts-fleet-platform/pull/3893)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)、[#3960](https://github.com/ajoe734/drts-fleet-platform/pull/3960)、[#3966](https://github.com/ajoe734/drts-fleet-platform/pull/3966)

**實作與交付步驟**

1. 先凍結唯一啟動介面、module contracts、profile與結果bundle，讓各leaf平行。
2. 正式profile組真Asterisk、正式Worker、liveprovider、正式HTTP API、隔離PG與正式dispatch runner。
3. 診斷profile可保留自製bridge/API sim，但必須明示scope並使用共用工具/證據契約，不作正式業務pass。
4. 交付一條VA-B01：caller音訊→自主Geo/booking→權威readback→caller確認→一張receipt/order→dispatch→結果音訊→cleanup。
5. 若正式產品有缺陷，回原VCS/R03/W7 owner修；不在harness補第二條產品流程。

**沿用能力**

- 已合併CASE-MAP/CORPUS/EVIDENCE/API-DB/provider leaf
- 固定Asterisk package
- 正式Worker/API/tool registry/domain/dispatch

**應移除或不得新增的路徑**

- 正式D2 profile中的synthetic PBX/API替代
- 第二套正式業務harness入口與相容別名
- harness直接注入預期工具/確認/訂單的捷徑

**正向驗收**

- 同candidate/config/schema/data/model的同Call-ID/session可串雙向音訊、provider、工具、proposal、receipt、order、dispatch。
- 真正一張權威訂單與正式派遣結果可讀回，caller收到一致語音。
- 資源隔離及teardown成功可重查。

**拒絕／故障驗收**

- sim gateway、直接API注入或預先seed訂單不得算首通閉環。
- 媒體可聽但無業務結果不得passed。
- 跨SHA拼接或只看merged不能算完整產品證據。

**必交證據**

- 首通VA-B01完整bundle
- API/Worker/PBX/runtime/config/model/data manifest
- caller/assistant WAV controlled refs
- receipt/dispatch/cleanup receipts

**限定驗證命令／執行環境**

- git diff --check

**具體外部條件**

- 授權隔離hosted完整composition
- 必要leaf milestone交付
- 原產品P0/schema修正的合併候選

### A14

**同版執行首通、十smoke及原分層86案矩陣**

- 優先度：P1；本輪觀察：已有case-map及部分元件/診斷run；尚未核實最新候選完整D2-Audio-SIP閉環與逐層級總驗收。。
- 原任務：`VOICE-E2E-86-RUN-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/case-map/](../../tests/e2e/voice-audio/case-map/)；[tests/fixtures/voice-customer-service/cases-86.json](../../tests/fixtures/voice-customer-service/cases-86.json)；[docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md](../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)；[docs/04-uat/target-voice-customer-service-acceptance.md](../../docs/04-uat/target-voice-customer-service-acceptance.md)
- 正式符號／邊界：`loadCaseMap`
- 寫入範圍：`docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md`
- 硬相依：A11, A12, A13
- 協調：此卡是實際整合執行，故依case-map/CI/composition完成；各案按必要資源分批，不把真人130或PSTN當synthetic D2全域前置。VA-R06另依正式recovery候選。
- 相關 PR：[#3851](https://github.com/ajoe734/drts-fleet-platform/pull/3851)、[#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)

**實作與交付步驟**

1. 固定單一受驗候選與profile/data/config/model；先完成A13首通VA-B01。
2. 依case-map完成十smoke，保留實際回覆分支與各案postconditions。
3. 擴到77個D2義務並保留原D1/D3交疊；其餘9案按原D1/D3/D4義務記錄。
4. 逐案記passed/failed/not_run/blocked/not_applicable、attempt與artifact，失敗回原task修正；新候選重跑受影響範圍。

**沿用能力**

- canonical86案與10smoke映射
- A13唯一composition
- A07 evidence與原驗收owners

**應移除或不得新增的路徑**

- 異候選/重試挑成功拼成單一總pass的報告
- 把所有86案硬塞SIP D2的執行矩陣

**正向驗收**

- 首通→10smoke→77D2義務具逐案同版證據。
- 86完整分層矩陣無漏重且分母/未跑原因明確。
- 每次候選變更的失效與重測範圍可追溯。

**拒絕／故障驗收**

- case-map存在不等於已跑。
- D3人聲/席位不能由synthetic代替。
- 沒有完整閉環不能以simulation overall success算M2。

**必交證據**

- candidate/profile/attempt matrix
- 逐案音訊/工具/業務artifacts
- 未跑/失敗與原task接回
- 重試與candidate失效記錄

**限定驗證命令／執行環境**

- node --test tests/e2e/voice-audio/case-map/case-map.test.mjs
- git diff --check

**具體外部條件**

- A13完整hostedcomposition
- 各案適用D3真人/席位及D4試點資源（只阻擋相應案例）

### A15

**持續獨立覆核每個里程碑並接回原總驗收**

- 優先度：P1；本輪觀察：已有evidence結構與#3976唯讀對帳入口；不能用leaf merged、82個reconciler tests或#3910overall success當母卡完成。。
- 原任務：`VOICE-E2E-REPORT-001`
- 能力角色：沿用原任務現行 owner；本文件不重新派工；獨立審查：沿用原任務現行獨立 reviewer；須與實作者分離。實際人員取現行看板，不由本文指派。
- 來源：[tests/e2e/voice-audio/evidence/](../../tests/e2e/voice-audio/evidence/)；[tests/unit/system-remediation/sr-accept-001/run-capability-evidence-reconciliation.ts](../../tests/unit/system-remediation/sr-accept-001/run-capability-evidence-reconciliation.ts)；[docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md](../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)；[docs/04-uat/project-progress-feedback-20261213.md](../../docs/04-uat/project-progress-feedback-20261213.md)
- 正式符號／邊界：`runReconciliation`、`readCurrentTaskAuthority`、`readArchivedTaskAuthority`
- 寫入範圍：`docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：可立即報告既有run與每個新milestone，不等待A14全部86完成；報告writer與受驗產品owner分離。共用驗收文件與A14按段落/時間交接單一writer。
- 相關 PR：[#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885)、[#3899](https://github.com/ajoe734/drts-fleet-platform/pull/3899)、[#3910](https://github.com/ajoe734/drts-fleet-platform/pull/3910)、[#3967](https://github.com/ajoe734/drts-fleet-platform/pull/3967)、[#3976](https://github.com/ajoe734/drts-fleet-platform/pull/3976)

**實作與交付步驟**

1. 每個milestone立即獨立查candidate、case/profile/attempt、已跑/未跑分母、音訊、receipt、dispatch與cleanup。
2. 區分真模型hosted診斷、正式D2、真人D3與D4；#3910只認其實際scope，明列booking/Geo未完成。
3. 每個失敗定位第一邊界、原task/owner接回、修復候選與再驗結果。
4. 把去識別真receipt與候選快照分開交原SR-ACCEPT reconciler，不由board狀態自生證據。
5. 不同意見以固定SHA/symbol、實際run/artifact與原驗收條文書面回覆；每項originalgate仍走既有record-acceptance。

**沿用能力**

- 既有evidence validator與原驗收文件
- #3976唯讀reconciliation入口
- 現行ReviewBus/record-acceptance流程

**應移除或不得新增的路徑**

- 影子總看板或單獨新案例ledger
- 把merged/test數/工具schema當產品驗收成功的結論
- 讓reviewer修改受驗候選以湊通過的流程

**正向驗收**

- 每個結論由獨立reviewer從artifact重建。
- 分母、scope、candidate與未跑/失敗清楚。
- 原卡required_acceptance逐項有真證據或明確缺口。

**拒絕／故障驗收**

- board done或reconciler測試不得自動成為live receipt。
- #3967/#3976 replacement PR不能誤判成production多入口。
- 沒有runtime接回receipt不得宣稱已派工或全部done。

**必交證據**

- 里程碑獨立review report
- 精確source/run/artifact/receipt refs
- 成本/cleanup/失敗分類
- 原task接回與record-acceptance證據

**限定驗證命令／執行環境**

- node --test tests/e2e/voice-audio/evidence/evidence.test.mjs
- git diff --check

**具體外部條件**

- 獨立reviewer與實際artifacts讀回
- 原總驗收母卡所需獨立實測receipts

## 6. 非語音平台

### P01

**把已合併的企業與 Partner 修復納入同版真實流程驗收**

- 優先度：P1；本輪觀察：修復 PR 已合併；待統一候選端到端驗收。
- 原任務：`ENTERPRISE-EMBED-S2-FLOW-20261209`、`PARTNER-BOOKING-PUBLIC-AND-PROGRAM-REAL-FLOWS-20261209`、`PARTNER-BOOKING-CANCEL-20261209`
- 能力角色：企業與 Partner 前端實作角色；獨立審查：獨立流程與授權驗收角色。實際人員取現行看板，不由本文指派。
- 來源：[apps/enterprise-dispatch-web/app/embed](../../apps/enterprise-dispatch-web/app/embed)；[apps/enterprise-dispatch-web/lib/api-client.ts](../../apps/enterprise-dispatch-web/lib/api-client.ts)；[apps/enterprise-dispatch-web/components/enterprise-booking-lifecycle.tsx](../../apps/enterprise-dispatch-web/components/enterprise-booking-lifecycle.tsx)；[apps/partner-booking-web/app/[tenantSlug]/program/site](../../apps/partner-booking-web/app/[tenantSlug]/program/site)；[apps/partner-booking-web/lib/submit-partner-booking.ts](../../apps/partner-booking-web/lib/submit-partner-booking.ts)；[apps/partner-booking-web/lib/partner-booking-read-model.ts](../../apps/partner-booking-web/lib/partner-booking-read-model.ts)
- 正式符號／邊界：`getEmbedAccess`、`EnterpriseDispatchApiClient`、`createTenantBooking`、`siteContent`
- 寫入範圍：`原 app route/components 與其既有 integration/e2e tests、該兩任務驗收文件；沒有新 API namespace。`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P01 是文件 local key，不是 runtime board ID。
- 相關 PR：[#3881](https://github.com/ajoe734/drts-fleet-platform/pull/3881)、[#3873](https://github.com/ajoe734/drts-fleet-platform/pull/3873)、[#3784](https://github.com/ajoe734/drts-fleet-platform/pull/3784)

**實作與交付步驟**

1. 凍結含 #3881/#3873 的候選；host handoff → 建單 → 重整/另開頁讀回 → 查詢 → 合法取消；關聯 UI、API、order/booking ID、quota/approval 與 persistence evidence。直接訪問歷史 success/tracking URL 也必須讀真資料。

**沿用能力**

- verified enterprise session/handoff
- canonical booking draft/API
- persisted Partner booking read model

**應移除或不得新增的路徑**

- 只提供樣板成功且無正式 caller 的歷史 branch；確認 caller 後才移除

**正向驗收**

- 合格 session 建立的同一訂單可跨 S1/S2 或 site 合法讀回且只有一筆 durable order；取消後 quota/狀態一致。

**拒絕／故障驗收**

- wrong host/expired handoff/other tenant/不存在 booking、直接 success URL、重送同 idempotency key、API 失敗都不能產生假成功或第二筆訂單。

**必交證據**

- candidate/deployed SHA、限定 runner 命令/exit、去識別 order ID、DB/API readback、quota/approval 對照；原 PR merged 與 deployment/acceptance 分開列。

**限定驗證命令／執行環境**

- pnpm --filter @drts/enterprise-dispatch-web test --maxWorkers=1
- pnpm --filter @drts/partner-booking-web test --maxWorkers=1

**具體外部條件**

- 指定 candidate 的 hosted service 與受控 tenant/partner 身份
- API/DB readback 存取

### P02

**司機偏好實際參與派單與 auto-accept**

- 優先度：P1；本輪觀察：半徑與 auto-accept 候選 #3882 open；binding #3875 merged。
- 原任務：`DRIVER-AUTO-ACCEPT-RADIUS-IN-DISPATCH-20261209`、`DRIVER-PLATFORM-BINDING-STATES-20261209`
- 能力角色：派車核心實作角色；獨立審查：獨立司機與派車契約審查角色。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/driver-settings/driver-settings.service.ts](../../apps/api/src/modules/driver-settings/driver-settings.service.ts)；[apps/api/src/modules/owned-mobility/owned-mobility.service.ts](../../apps/api/src/modules/owned-mobility/owned-mobility.service.ts)；[apps/driver-app/lib/settings-form.ts](../../apps/driver-app/lib/settings-form.ts)；[apps/driver-app/app/settings.tsx](../../apps/driver-app/app/settings.tsx)
- 正式符號／邊界：`maxAcceptRadius`、`autoAcceptEnabled`、`OwnedMobilityService`
- 寫入範圍：`#3875 + settings contract；主 writer 只改 `owned-mobility` 的指定 dispatch functions/相應 test，與 voice core changes 共享檔時排單一寫入順序。`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P02 是文件 local key，不是 runtime board ID。 與所有寫入 OwnedMobilityService 的 voice/dispatch 工作序列執行。
- 相關 PR：[#3882](https://github.com/ajoe734/drts-fleet-platform/pull/3882)、[#3875](https://github.com/ajoe734/drts-fleet-platform/pull/3875)

**實作與交付步驟**

1. 審查 #3882 完整 head 與 merged binding 契約；在 canonical dispatch candidate builder 讀取設定並處理 GPS 新鮮度/半徑，再以同一 task accept writer 執行 auto-accept。不得在 native client 另算半徑或偷偷產生第二個 accept 流程。

**沿用能力**

- driver settings repository
- platform binding/presence contract
- canonical dispatch candidate builder/task accept writer

**應移除或不得新增的路徑**

- 候選內與正式 dispatch writer 重複的半徑或 auto-accept 邏輯（先盤 caller）

**正向驗收**

- 半徑內 fresh location + 合法供應/binding 可入候選；auto-accept 成功後 task/order/driver binding 一致。

**拒絕／故障驗收**

- 越界、無/過期定位、off-duty、不合格供應、disabled auto-accept、重複候選、兩司機 race、設定改變時都不得誤接或有雙 task。

**必交證據**

- 精確 head Review+CI、unit/PG 合同測試、設定與 dispatch 同版同 order readback；PR open 不能記為完成。

**限定驗證命令／執行環境**

- 候選 #3882 所列精確 dispatch/settings 範圍 Vitest 與 PG regression；整合時記錄可執行命令及完整 head

**具體外部條件**

- 同版受控司機、定位與供應資料
- hosted PG 測試環境

### P03

**Fleet 舊訓練空殼已移除；後續收斂訓練指標讀模**

- 優先度：P2；本輪觀察：本輪已刪 loadTraining/TrainingView、本地 FleetTraining 型別及唯一鏡像測試；正式 Academy 完整保留，剩 dashboard/drivers 訓練指標的一致性工作。
- 原任務：`SR-FLEET-DATA-001`、`FLEET-TRAINING-AUTHORIZED-CALLER-20261015`、`SR-ACADEMY-FE-001`
- 能力角色：車行前端與 Academy 整合角色；獨立審查：獨立車行身份與讀模審查角色。實際人員取現行看板，不由本文指派。
- 來源：[apps/fleet-partner-portal-web/lib/fleet-portal-data.server.ts](../../apps/fleet-partner-portal-web/lib/fleet-portal-data.server.ts)；[apps/fleet-partner-portal-web/lib/academy-data.server.ts](../../apps/fleet-partner-portal-web/lib/academy-data.server.ts)；[apps/fleet-partner-portal-web/lib/academy-api.server.ts](../../apps/fleet-partner-portal-web/lib/academy-api.server.ts)；[apps/fleet-partner-portal-web/app/training/page.tsx](../../apps/fleet-partner-portal-web/app/training/page.tsx)；[apps/fleet-partner-portal-web/app/dashboard/page.tsx](../../apps/fleet-partner-portal-web/app/dashboard/page.tsx)；[apps/fleet-partner-portal-web/app/drivers/page.tsx](../../apps/fleet-partner-portal-web/app/drivers/page.tsx)；[tests/unit/system-remediation/sr-fleet-data-001/sr-fleet-data-001.test.ts](../../tests/unit/system-remediation/sr-fleet-data-001/sr-fleet-data-001.test.ts)；[tests/unit/fleet-training-authorized-caller-20261015](../../tests/unit/fleet-training-authorized-caller-20261015)
- 正式符號／邊界：`loadTraining`、`TrainingView`、`loadFleetTraining`、`loadFleetDriverQuizAttempt`、`trainingCompletion`、`trainingAvailable`
- 寫入範圍：`apps/fleet-partner-portal-web/lib/fleet-portal-data.server.ts（後續僅 dashboard/driver metrics 來源）`；`apps/fleet-partner-portal-web/app/dashboard/page.tsx`；`apps/fleet-partner-portal-web/app/drivers/page.tsx`；`與 metrics caller 對應的既有 unit tests/驗收文件；正式 Academy 權限邏輯保留`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P03 是文件 local key，不是 runtime board ID。

**實作與交付步驟**

1. 逐一確認 dashboard/drivers 訓練指標的規格需求；有需要者以 fleet+driver identity 接現有 Academy summary/roster read model。
2. 未要求或 API 尚無權威來源的欄位刪掉或明確 unavailable；不得新造 training-v2 endpoint 或在前端假造完成狀態。
3. 保持正式 training page、verified principal/fleet selector 與原 scope-denial tests；舊 stub 清除本輪已完成，不重派。

**沿用能力**

- verified Academy principal/fleet selector
- Academy summary/roster/attempt readers
- 正式 training page 的現有範圍拒絕測試

**應移除或不得新增的路徑**

- 已完成：fleet-portal-data.server.ts::loadTraining、TrainingView、該檔 FleetTraining 本地型別。
- 已完成：sr-fleet-data-001 的 loadTraining import 與唯一鏡像測試。
- 後續僅刪規格不需且無權威來源的 dashboard/drivers 顯示欄位；不得刪使用中的 Academy adapter 或 fixture 型別。

**正向驗收**

- 同一 fleet 訓練頁/roster/drilldown/指標來自同一資料；完成、未完成、過期顯示一致。

**拒絕／故障驗收**

- 跨 fleet/無 session/缺 selector/403/空 roster/讀取失敗保留既有拒絕與空態；不能把未知訓練狀態當完成。

**必交證據**

- 前後 caller inventory；existing `fleet-training-authorized-caller-20261015` 測試；刪除舊鏡像 test 清單；實際 page caller 的限定測試/同版 acceptance。
- 本輪 stub cleanup：source refs=0、正式 training page callers 保留、限定 git diff --check exit 0；既有 sr-fleet-data 單檔 Vitest 4.1.4：exit 0，1 file / 33 tests passed，505 ms。

**限定驗證命令／執行環境**

- 本輪已執行：timeout 120s node node_modules/vitest/vitest.mjs run tests/unit/system-remediation/sr-fleet-data-001/sr-fleet-data-001.test.ts --maxWorkers=1
- pnpm exec vitest run tests/unit/fleet-training-authorized-caller-20261015 tests/unit/system-remediation/sr-academy-fe-001 tests/unit/system-remediation/sr-fleet-data-001 --maxWorkers=1
- pnpm --filter @drts/fleet-partner-portal-web typecheck

### P04

**完整退役 passenger-web / concierge / tenant-portal executable shells**

- 優先度：P2；本輪觀察：退休 app 不在正式部署清單，但 workspace/CI/測試仍可執行；需先遷移 caller。
- 原任務：`REFERRAL-EMBED-MIGRATE-20260616`、`SYS-UI-005`
- 能力角色：平台入口與 CI 清理角色；獨立審查：獨立跨 app caller 與 coverage 審查角色。實際人員取現行看板，不由本文指派。
- 來源：[apps/passenger-web](../../apps/passenger-web)；[apps/concierge-portal-web](../../apps/concierge-portal-web)；[apps/tenant-portal-web](../../apps/tenant-portal-web)；[pnpm-workspace.yaml](../../pnpm-workspace.yaml)；[pnpm-lock.yaml](../../pnpm-lock.yaml)；[playwright.config.ts](../../playwright.config.ts)；[playwright.concierge-map-booking.config.ts](../../playwright.concierge-map-booking.config.ts)；[playwright.tenant-map-booking.config.ts](../../playwright.tenant-map-booking.config.ts)；[.github/workflows/ci.yml](../../.github/workflows/ci.yml)；[.github/workflows/ci-integ.yml](../../.github/workflows/ci-integ.yml)；[tools/ci/i18n-guard.mjs](../../tools/ci/i18n-guard.mjs)；[tests/unit/ui17-map-20260924/canvas-regression.test.ts](../../tests/unit/ui17-map-20260924/canvas-regression.test.ts)；[tests/integ/oidc-pkce-bff-route.test.ts](../../tests/integ/oidc-pkce-bff-route.test.ts)；[tests/unit/tenant-booking-lifecycle-canonical-flow-20261015/address-handoff.test.tsx](../../tests/unit/tenant-booking-lifecycle-canonical-flow-20261015/address-handoff.test.tsx)；[tests/unit/client-idempotency.test.ts](../../tests/unit/client-idempotency.test.ts)
- 正式符號／邊界：`retired workspace package build/dev/start`、`buildCallCenterMapFallbackReview`、`retired tenant auth route callers`
- 寫入範圍：`此切片單獨 writer 管 3 retired app + 明列 tests/config/workflow + lockfile；不得同時碰 voice/core/生產部署行為。`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P04 是文件 local key，不是 runtime board ID。 先遷移跨 app 測試與正式 caller，再刪 retired app、workspace、CI；保留 retired host 404 保護。
- 登錄注意：本切片須先解決現行原卡/後續卡歸屬；不能把文件 local key 當已登錄 ID。

**實作與交付步驟**

1. ①列所有跨 app imports、auto route roots、build/test/deploy refs；②把仍有價值的 map/booking/idempotency/auth 行為驗證移到當前正式 caller；③刪退休 executable files 和獨有 config/test runner；④同步移除 workspace/CI/lockfile importer；⑤保留短 README 指向正式 app 與歷史 commit；⑥更新 docs/URL inventory 為單一正式入口。

**沿用能力**

- passenger-app-web/referral-embed/tenant-console 正式入口
- map/booking/idempotency/auth 有效測試案例
- 退休 host 404 與 deploy allowlist 拒絕測試
- 短退休 README 與歷史 commit

**應移除或不得新增的路徑**

- 遷移 caller 後的三個 retired executable shells
- 獨有舊 webServer/config/test runner
- retired workspace/CI package entries 與 lockfile importer

**正向驗收**

- 正式 caller 的原有 map/booking/idempotency/auth coverage 仍通過；workspace/CI/開發指令不再能選出退休 app。

**拒絕／故障驗收**

- 舊 host 404、deploy allowlist 拒退休名稱、舊 URL 不 fallback 到假成功、不透過兼容 route 再保留整套舊流程。

**必交證據**

- 刪除前後 module/route/workspace/deploy reference 清單、測試搬遷 mapping、scoped build/typecheck、未遷移 caller 為 0。

**限定驗證命令／執行環境**

- 先產生 production import、Next route、workspace、CI/deploy 前後引用清單
- pnpm exec vitest run tests/unit/ui17-map-20260924/canvas-regression.test.ts tests/unit/client-idempotency.test.ts --maxWorkers=1
- 遷移後以正式 caller 的限定 auth/map test 命令驗證並記錄命令；不啟 retired app

### P05

**Native/Driver 裝置驗收，不重建 web/native 業務 engine**

- 優先度：P1；本輪觀察：已有 native runtime 與離線驗證工作；真機同版 evidence gate 須依原卡逐項讀回。
- 原任務：`SR-LIVE-DRIVER-001`、`SR-LIVE-DRIVER-001-DEV`、`PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV`、`NATIVE-SIGNED-BUILD-READBACK-20261123`、`PAX-NATIVE-STORE-20261009`、`PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123`、`DRIVER-OPS-INSTRUCTION-AND-ACTION-RECEIPTS-20261209`
- 能力角色：Native 裝置驗收與司機整合角色；獨立審查：獨立 native lifecycle 與證據審查角色。實際人員取現行看板，不由本文指派。
- 來源：[apps/passenger-app/lib/native-passenger-runtime.ts](../../apps/passenger-app/lib/native-passenger-runtime.ts)；[apps/driver-app/lib/driver-location-offline-queue.ts](../../apps/driver-app/lib/driver-location-offline-queue.ts)；[apps/driver-app/lib/driver-sos-outbox.ts](../../apps/driver-app/lib/driver-sos-outbox.ts)；[apps/driver-app/lib/api-client.ts](../../apps/driver-app/lib/api-client.ts)；[docs/03-runbooks/system-remediation-20260906/SR-LIVE-DRIVER-001.md](../../docs/03-runbooks/system-remediation-20260906/SR-LIVE-DRIVER-001.md)；[docs/04-uat/passenger-app-20261009/PAX-NATIVE-STORE-20261009.md](../../docs/04-uat/passenger-app-20261009/PAX-NATIVE-STORE-20261009.md)
- 正式符號／邊界：`native-passenger-runtime`、`driver location offline queue`、`driver SOS outbox`、`task action acknowledgement`
- 寫入範圍：`保留 canonical native runtime + API clients、web 共用 contract；app code僅改真機發現之缺陷，驗收檔案與工具依原卡拆領域；不為測試加第二 native engine。`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P05 是文件 local key，不是 runtime board ID。；PAX裝置/3DS、Driver背景GPS與離線驗收可立即平行；僅涉及新半徑/auto-accept的最終Driver journey需要P02候選。此處不設整卡P02硬相依。
- 相關 PR：[#3894](https://github.com/ajoe734/drts-fleet-platform/pull/3894)、[#3971](https://github.com/ajoe734/drts-fleet-platform/pull/3971)、[#3977](https://github.com/ajoe734/drts-fleet-platform/pull/3977)

**實作與交付步驟**

1. 固定 native binary/build profile/hash 和 backend SHA；驗證登入、3DS return/resume、背景 GPS、斷網 queue replay、permission deny、SOS ack、task指令/回執與登出換人隔離；提供已授權裝置結果。離線 validator 的合併只算驗證工具完成。

**沿用能力**

- canonical native runtime/API clients
- 既有 signed-build readback 與 -DEV validators
- 既有 web/native 共用業務契約

**應移除或不得新增的路徑**

- 不得為驗收新增第二套 native booking/payment engine

**正向驗收**

- 同版真機完整 journey，背景/離線恢復只寫一筆、3DS回到付款工具同帳號；action ack 可持久化回讀。

**拒絕／故障驗收**

- 拒絕授權/沒有 GPS/切換帳號/重複 callback/過期 return token 不誤完成，不把通知送給前一使用者；沒有實際受理回執不顯示已處理。

**必交證據**

- build hash、OS/device、操作與時間、去識別 order/device association、API/DB readback，截圖只作輔助。

**限定驗證命令／執行環境**

- 依 SR-LIVE-DRIVER 與原 native task 指定命令執行同 binary/hash 的受控裝置案例；保存實際命令/exit
- 離線 validator 命令依已合併原卡執行；不以 validator pass 取代裝置結果

**具體外部條件**

- Android/iOS 授權裝置
- 可取回 signed binary/build hash
- 受控 sandbox accounts 與同版 backend
- 背景/離線/3DS/推播操作證據

### P06

**PSP 回執與 retry_capture 的真實 provider 閉環**

- 優先度：P1；本輪觀察：既有 ECPay/Passenger charge core 可重用；backoffice retry_capture 仍不可用，真 PSP 閉環待驗。
- 原任務：`SR-LIVE-FINANCE-001`、`INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123`、`SR-LIVE-MAIL-001`
- 能力角色：支付與財務整合角色；獨立審查：獨立支付冪等與帳務對帳審查角色。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/billing-settlement/payment-recovery.port.ts](../../apps/api/src/modules/billing-settlement/payment-recovery.port.ts)；[apps/api/src/modules/billing-settlement/billing-settlement.service.ts](../../apps/api/src/modules/billing-settlement/billing-settlement.service.ts)；[apps/api/src/modules/passenger-app/payment/payment-charge.service.ts](../../apps/api/src/modules/passenger-app/payment/payment-charge.service.ts)；[apps/api/src/modules/passenger-app/payment/ecpay-payment-provider.ts](../../apps/api/src/modules/passenger-app/payment/ecpay-payment-provider.ts)；[docs/03-runbooks/system-remediation-20260906/SR-LIVE-FINANCE-001.md](../../docs/03-runbooks/system-remediation-20260906/SR-LIVE-FINANCE-001.md)
- 正式符號／邊界：`retry_capture`、`PassengerCoreManualPaymentRecoveryPort`、`PaymentChargeService`
- 寫入範圍：`支付 contract/finance single writer + 授權 sandbox；payment provider/port/相關測試/finance UAT。Bank PDF、Ops export 已合入的功能只做同版回歸，不重新派工。`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P06 是文件 local key，不是 runtime board ID。

**實作與交付步驟**

1. 核對 production 配置選到的 provider與受控 sandbox；既有 ECPay charge/receipt 可重用；`retry_capture` 目前在 backoffice recovery port 不可用，需明確決定與既有 Passenger charge writer 接法，再接同一 attempt/ledger/outbox，而非旁寫一份 payment state；清掉「repo沒有任何PSP」的過時註解。

**沿用能力**

- 現有 ECPay charge/receipt
- Passenger fenced charge writer
- canonical attempt/ledger/outbox
- 合法 manual recovery

**應移除或不得新增的路徑**

- 聲稱整個 repo 沒有任何 PSP 的過時註解
- 若實作重複 payment authority，收斂到既有 writer；不先刪 unavailable adapter

**正向驗收**

- 實際 provider receipt 對得上 order/payment/attempt/ledger；一次 capture 的 server readback與reconciliation一致。

**拒絕／故障驗收**

- timeout/replay/重複 callback/已成功後重試/金額或幣別不一致/不合格權益被拒，不能 double-charge 或把 unavailable 轉成 accepted。

**必交證據**

- authorized sandbox、issuer eligibility receipt、provider reference、去識別對帳、candidate/live SHA；offline mock pass不等於真金流完成。

**限定驗證命令／執行環境**

- 依 SR-LIVE-FINANCE-001 受控 sandbox runner 保存實際命令/exit 與 receipt index
- 執行限定 payment charge/recovery/ledger 合同測試，命令由原卡驗收清單固定

**具體外部條件**

- authorized financial sandbox
- issuer eligibility receipts
- 可取回 provider receipt/reference
- 受控對帳與 same-SHA deployment

### P07

**Forwarder 真平台 adapter 與權威回執**

- 優先度：P1；本輪觀察：Forwarder core 與 binding 已有實作；正式 Grab adapter 仍 MISSING_PROVIDER_CONTRACT。
- 原任務：`SR-LIVE-FORWARD-001`、`SR-LIVE-FORWARD-001-DEV`、`DRIVER-PLATFORM-BINDING-STATES-20261209`
- 能力角色：外部平台介接角色；獨立審查：獨立平台權威狀態與回執審查角色。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/forwarder/forwarder.module.ts](../../apps/api/src/modules/forwarder/forwarder.module.ts)；[apps/api/src/modules/forwarder/grab-taiwan.adapter.ts](../../apps/api/src/modules/forwarder/grab-taiwan.adapter.ts)；[apps/api/src/modules/forwarder/forwarder.service.ts](../../apps/api/src/modules/forwarder/forwarder.service.ts)；[apps/api/src/modules/forwarder/forwarder-adapter.interface.ts](../../apps/api/src/modules/forwarder/forwarder-adapter.interface.ts)；[docs/04-uat/system-remediation-20260906/SR-LIVE-FORWARD-001.md](../../docs/04-uat/system-remediation-20260906/SR-LIVE-FORWARD-001.md)
- 正式符號／邊界：`FORWARDER_ADAPTERS`、`GrabTaiwanAdapter`、`SandboxAdapter`、`relayDriverAccept`、`rejectForwardedOrder`、`syncNativeStatus`
- 寫入範圍：`供應商 contract/隔離sandbox/credentials由授權執行方；adapter owner 單寫 forwarder core，-DEV 證據工具獨立 agent。不要讓驗收卡順手擴寫共用 adapter。`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P07 是文件 local key，不是 runtime board ID。 adapter core 單一 writer；證據/驗收 agent 不在原卡內順手擴寫共用 adapter。
- 相關 PR：[#3875](https://github.com/ajoe734/drts-fleet-platform/pull/3875)、[#3888](https://github.com/ajoe734/drts-fleet-platform/pull/3888)、[#3975](https://github.com/ajoe734/drts-fleet-platform/pull/3975)

**實作與交付步驟**

1. 具體供應商 contract/provider action 的 canonical semantics；有授權契約後完成簽署 ingress/egress、平台 accepted/completed/cancel/lost_race readback；使用現有 repository/reconciliation，不新建第二套外部訂單 storage。

**沿用能力**

- canonical Forwarder repository/reconciliation
- 單一共享 SandboxAdapter instance
- 既有 driver task mirror

**應移除或不得新增的路徑**

- 不得用第二套外部 order storage/adapter instance 取代 canonical mirror
- 有真契約才替換 fail-closed adapter；保留測試 sandbox

**正向驗收**

- 四種平台狀態與 PG readback吻合，真回執可關聯 driver task；forwarded order不生成 owned order。

**拒絕／故障驗收**

- 簽章不符、重放/逆序、平台取消後到達完成、lost_race、單司機退出但其他候選仍有資格，均不造成本地假承接或終態覆寫。

**必交證據**

- 四個原 live gate：authorized_forwarder_sandbox、signed_ingress_egress_receipts、cancel_lost_race_reconciliation、live_candidate_sha。不能因某 -DEV PR merged 就把原 live card關閉。

**限定驗證命令／執行環境**

- pnpm exec vitest run tests/unit/forwarder.test.ts --maxWorkers=1
- 依 SR-LIVE-FORWARD-001 執行授權供應商四類情境，保存實際命令與雙向回執索引

**具體外部條件**

- authorized_forwarder_sandbox
- signed_ingress_egress_receipts
- cancel_lost_race_reconciliation
- live_candidate_sha

### P08

**Agency 真資料來源與部署後讀取驗收**

- 優先度：P1；本輪觀察：agency dev/prod rail wiring 已存在；來源欄位與部署後 read-only flow 需逐項證據。
- 原任務：`BUREAU-R11-EXISTING-TRIP-RECORD-SOURCE-FOLLOWTHROUGH-20261025`、`BUREAU-R13-AGENCY-PORTAL-DEPLOY-WIRING-20261025`
- 能力角色：機關資料與部署整合角色；獨立審查：獨立來源欄位與揭露範圍審查角色。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/agency-access/agency-portal.controller.ts](../../apps/api/src/modules/agency-access/agency-portal.controller.ts)；[apps/api/src/modules/agency-access/agency-portal.service.ts](../../apps/api/src/modules/agency-access/agency-portal.service.ts)；[apps/agency-portal-web](../../apps/agency-portal-web)；[.github/workflows/deploy-dev.yml](../../.github/workflows/deploy-dev.yml)；[operations/verification/production-release-rail/rail.cjs](../../operations/verification/production-release-rail/rail.cjs)
- 正式符號／邊界：`AgencyPortalService`、`agency trip_records read/export`、`TOPOLOGY`
- 寫入範圍：`read-only portal/service/export tests；既有 authority存取與 policy 不改為平行 agency trip writer。`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P08 是文件 local key，不是 runtime board ID。
- 相關 PR：[#3979](https://github.com/ajoe734/drts-fleet-platform/pull/3979)、[#3950](https://github.com/ajoe734/drts-fleet-platform/pull/3950)、[#3942](https://github.com/ajoe734/drts-fleet-platform/pull/3942)、[#3487](https://github.com/ajoe734/drts-fleet-platform/pull/3487)

**實作與交付步驟**

1. 逐欄核對同一 trip 的 plateNo/route summary/provenance/distance/duration/fare/payment/toll；從現有 source/repository取得，權限與匯出沿用原 contract；核對實際部署 login/IAP/session/negative entry結果，不能再只寫一份「待規劃部署」。

**沿用能力**

- existing trip/ledger source
- agency read-only scope/exports/audit
- existing deployment rail

**應移除或不得新增的路徑**

- 與現在已有 agency rail 不符的舊部署缺口敘述
- 禁止新增 agency 專用平行 trip writer

**正向驗收**

- 列表、詳細與CSV同條件同欄位，provenance可追到既有trip source；稽核有查詢紀錄。

**拒絕／故障驗收**

- 其他機關/未授權scope/缺source/空結果/部分資料缺失不填假值；不能不小心披露原始encodedPolyline。

**必交證據**

- same candidate/deployed SHA、欄位對照、匿名fixture或授權資料seed、CSV digest與API readback、身份拒絕矩陣。

**限定驗證命令／執行環境**

- pnpm --filter @drts/agency-portal-web test --maxWorkers=1
- 以原 R11/R13 的同版受控 runner 核對列表/詳細/CSV/拒絕矩陣並保存實際命令

**具體外部條件**

- 同版授權機關身份
- 受控 trip/ledger 資料
- 實際 deployed SHA 與 audit readback

### P09

**文件/PDF/通知的可取回輸出，與程式修復分開結案**

- 優先度：P1；本輪觀察：已有離線 validators 與 receipt association；live 輸出/接收端 gate 不因 -DEV merged 而關閉。
- 原任務：`SR-LIVE-DOC-001`、`SR-LIVE-PUSH-001`、`SR-LIVE-MAIL-001`、`SR-ACCEPT-001`
- 能力角色：文件與通知驗收角色；獨立審查：獨立 artifact 真實性與接收範圍審查角色。實際人員取現行看板，不由本文指派。
- 來源：[docs/03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md](../../docs/03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md)；[docs/03-runbooks/system-remediation-20260906/SR-LIVE-PUSH-001.md](../../docs/03-runbooks/system-remediation-20260906/SR-LIVE-PUSH-001.md)；[docs/03-runbooks/system-remediation-20260906/SR-LIVE-MAIL-001.md](../../docs/03-runbooks/system-remediation-20260906/SR-LIVE-MAIL-001.md)；[docs/04-uat/system-remediation-20260906/SR-ACCEPT-001.md](../../docs/04-uat/system-remediation-20260906/SR-ACCEPT-001.md)
- 正式符號／邊界：`artifact bytes/digest/signature`、`notification subscription/recipient binding`、`SR-ACCEPT receipt evidence validator`
- 寫入範圍：`每個artifact/notification owner自己的runner與UAT檔；不改核心訂單；依賴受控recipient/device/寄送資源，與API功能卡平行。`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P09 是文件 local key，不是 runtime board ID。
- 相關 PR：[#3976](https://github.com/ajoe734/drts-fleet-platform/pull/3976)

**實作與交付步驟**

1. 最新 -DEV 已補離線 validators，應重用；取回 real PDF bytes/signature/hash、通知provider receipt與recipient/device binding，將實際 case和candidateSHA綁定。filtered revenue export/Bank statement重用已合併契約，驗證filter、金額、排序、artifact immutable性。

**沿用能力**

- 已合併 -DEV validators
- statement/PDF/export canonical contract
- 現有 push transport/device resolver

**應移除或不得新增的路徑**

- 把離線 contract test 當接收端已收到的完成敘述
- 不新增平行 artifact/notification authority

**正向驗收**

- UI→API→artifact bytes→digest/signature一致；通知只到此用戶且可重開正確行程。

**拒絕／故障驗收**

- 過期download、撤銷subscription、帳號切換、repeat event、錯帳單scope、錯digest/錯recipient拒絕，不以HTML/JSON冒充PDF；純contract pass不能算接收端已收到。

**必交證據**

- 可取回sanitized receipt index、raw bytes digest、run/exit、時間、source/deployed SHA、原live卡每個gate值。

**限定驗證命令／執行環境**

- 依各原 live card 的 runner 執行并保存實際命令/exit
- SR-ACCEPT 使用真實 current/archive authority + candidate inputs + 可取回 receipt，不產造假的 gate 值

**具體外部條件**

- 受控接收者與裝置
- artifact raw bytes 與 immutable digest
- provider/mail/push receipts
- same-SHA deployment

### P10

**AV/ROC/Recorder 保留介面，先讓模擬與實車能力有清楚界線**

- 優先度：P2；本輪觀察：Phase 2 source 中有 mock command/in-memory recorder/ROC fallback；現行 runtime 原卡 ID 未取得。
- 原任務：尚未取得 current 原卡；由原領域 Supervisor 查核後掛回或依既有機制建立有來源的後續卡。
- 能力角色：Phase 2 車載與 ROC 整合角色；獨立審查：獨立實車能力與證據持久化審查角色。實際人員取現行看板，不由本文指派。
- 來源：[apps/api/src/modules/tesla-integration/tesla-integration.service.ts](../../apps/api/src/modules/tesla-integration/tesla-integration.service.ts)；[apps/api/src/modules/vehicle-evidence/vehicle-evidence.service.ts](../../apps/api/src/modules/vehicle-evidence/vehicle-evidence.service.ts)；[apps/api/src/modules/vehicle-evidence/vehicle-evidence.ports.ts](../../apps/api/src/modules/vehicle-evidence/vehicle-evidence.ports.ts)；[apps/roc-console-web/lib/roc-page-data.ts](../../apps/roc-console-web/lib/roc-page-data.ts)
- 正式符號／邊界：`issueCommand`、`recorderRegistry`、`healthSnapshots`、`segmentIndex`、`artifactCatalog`、`bookmarks`、`FALLBACK_*`
- 寫入範圍：`Phase 2 provider/recorder owner；限這些modules與ROC read model，與Phase 1/voice無相依時可平行。`
- 硬相依：此切片的起始工作無新增整卡硬相依；保留原任務實際相依，具體整合里程碑如下。
- 協調：沿用原任務 owner/reviewer 與單一 writer；本 JSON 的 P10 是文件 local key，不是 runtime board ID。
- 登錄注意：本切片須先解決現行原卡/後續卡歸屬；不能把文件 local key 當已登錄 ID。

**實作與交付步驟**

1. 定義mock與真provider capabilities/來源標示；完成選定provider transport+durable receipts/repository+recorder健康/manifest完整性，對沒有能力的command明確unavailable；ROC讀失敗不可呈現真實車輛正常營運的假象。

**沿用能力**

- 既有 provider/recorder ports
- 明確 test mode 的 mock/sandbox
- ROC canonical read model

**應移除或不得新增的路徑**

- 缺真 provider 仍顯示 mock acknowledged 為真實成功的混淆
- 不得把有註冊 caller 的待介接能力當 dead code 整包刪除

**正向驗收**

- 真provider receipt、車載artifact manifest/digest與persistent readback一致，健康資料時效性可查。

**拒絕／故障驗收**

- provider缺失/重試/重啟/證據遺失/時鐘偏移/過期health都不得回mock success或發新dispatch。

**必交證據**

- 隔離模擬與實裝run、硬體/adapter版本、durability重啟結果、受控receipt、Phase 2專用驗收文件。

**限定驗證命令／執行環境**

- 按原 Phase 2 卡固定 provider/recorder 範圍 unit/integration 命令並記錄
- 執行受控 adapter restart/health/manifest 驗收；模擬和硬體結果分開

**具體外部條件**

- 原 Phase 2 任務登記與 owner 對照
- 選定 provider/recorder 契約與授權硬體
- 真 provider receipt 與 artifact manifest
- durability restart evidence

## 7. 完成與不同意見的處理

每張原卡至少回覆：finding/local key、接受/附證據不同意/待驗、精確SHA、檔案+symbol、正式caller、差異、正向與拒絕結果、run/job/artifact、剩餘gate、cleanup映射。以同一GitHub工作鏈的書面文件交回，不能只寫「已完成」或貼不同候選的綠燈。

完成定義由原 required_acceptance 決定；本包新增更具體的驗證要求，不降低原範圍。局部工具合併可完成該leaf，但不能關掉母卡的live/device/provider驗收。已存在同責任候選先審查與接續，不再開一套重做。
