# VOICE-W7-REBOOK-PG-20261212

## C07 與 VA-B11

本卡依 ffbef550、ba38f088 的 C07、VCS-CHANGE-001 及 cases-86.json 驗證 D1 的業務與持久化部分。#3817 的同產品案例和不合法改單負例保留。六人輪椅 accessible_van 走 #4270 的拒絕案。VoiceBookingDraftService.qualifyResolved 不提供該產品，validateBookingRequirements 也會將超過四人或特殊設備需求轉人工。不能用一般預約車的成功紀錄證明無障礙服務可售。

可售對照沿用 #3887 的已派車情境。原單為一人即時車，已派車輛可載兩件行李。乘客現在需要三件行李及預約時間。測試使用合成的來電、地點、音訊、車籍及派車輸入。assigned-taxi.ts 以 V0012 補車籍，透過正式派車組合、工作流程與資源保留寫入。原旅程測試的連線池每次獨立借用連線，沒有外層交易。車籍快取以該筆合成車籍回應，預查和提交仍須讀取正式矩陣、鎖定車籍、驗證資格、所有權、版本與兩個答案。

| 觸發情境             | 程式及證據                                                    | 預期                                                                                                                                       |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 取消後重用第一個回答 | caller-leg.ts、prepareAssignedRebook、readRebookConfirmations | 正式覆誦各自完成，第一次的回答不能消耗第二張票。原單取消及派車釋放各一次                                                                   |
| immediate-success    | registerAssignedRebookTests、assertRebookEvidenceSequence     | 新單為 taxi_reservation，獨立讀回三件行李。重播同一訂單，兩筆操作各自可查，無追蹤事件                                                      |
| receipt-rollback     | observeReplacementFault、assertReplacementFaultSequence       | 新單收據寫入拋出同一例外並回滾。原取消和 pending 追蹤持久存在。查詢據實回覆結果待確認。相同提案與回答重試後只結案一次                      |
| capacity-lost        | VehicleEligibilityRepository.amendMatrix、recordRebookFailure | 取消後降低可用容量。拒絕新建，確認被消耗，失敗事件與另筆追蹤同時可查。回覆明示新單失敗，未承諾客服立案                                     |
| 重新連線             | get_operation_status、readRebookFollowupSnapshot              | 重建工具埠與 repository。逐一查詢取消、新建及存在的追蹤參照。每次用獨立唯讀 SQL 和兩筆正式收據比對，保留同一取消事件與原有訂單、稽核和關聯 |

## 2026-12-21 原卡進度

- #4044 審查與 CI 候選為 6ce585fe8c4571a02f8337a52f9e5c77c6f90543。 [PG 產物 16918246696](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49566165183/artifacts/16918246696) 實際 checkout 6ce6523e7c2a7889c9157d8dc4f0cdc60cc71730，13 檔 231 過。取消由已提交的 intent 投影，兩張實體建單收據分屬原單與新單。回滾後新單收據零張，重試及重播後一張。
- #3887 候選為 6d72437618b72717a2bd90410f3ea91d4ceff532。 [PG 產物 17407232268](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50716047879/artifacts/17407232268) 實際 checkout dbb8eeb1999c6398b9a37bb17615d54b415592db，17 檔 293 過。兩份產物均已核對 SHA-256，零失敗、零待驗，均無本次跨產品成功及追蹤案例。
- #4268 候選 155fb884f6734808899c4cd8c8069bde3bd57622 合併至 bdc5955a34c36902631ab49f0a3843e17495b085。該基線加本卡最小回歸，兩案失敗。舊 captureReplacementPlan 不區分預約對照，assertResponse 將交易後新增的追蹤欄位當成原失敗事件。a134e9096 修正後兩檔 121 過。命令與增量證據在本工樹 .local/VOICE-W7-REBOOK-PG-20261212/，見 before.log、after.log、history.log、checks.sh 及 results.txt。
- 預演使用 #4270 的 745dc7a53f140af87b4e604a6b17b6a8c98077e9 加上 registerAssignedRebookTests(createOriginalTaxi)。本機停用資料庫，預演只確認四案可發現，均略過。等 #4270 合併後接入正式頂層檔案，再以同候選的 GitHub 隔離 PostGIS 驗證。

程式版 `8b12088813e506b101defca6e858869f6ca802a0` 的限時離線結果如下。下列單測範圍有重疊。

| 命令或核對項                                                                                                                                                                            | 結果與證據                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `timeout 90s pnpm exec vitest run tests/unit/voice-w7-rebook-pg-20261212/{replacement-requirements,rebook-evidence-sequence}.test.ts -t 'distinct load\|tracking added' --maxWorkers=1` | 基線加回歸退出 1，兩案失敗，119 未選。修正後移除名稱篩選，退出 0                                  |
| `timeout 120s pnpm exec vitest run --maxWorkers=2 tests/unit/voice-w7-rebook-pg-20261212`                                                                                               | 11 檔 680 過，退出 0，unit-final.log                                                              |
| `timeout 170 pnpm exec vitest run --maxWorkers=2 tests/unit/voice-w7-rebook-* tests/unit/voice-customer-service/change.test.ts`                                                         | 24 檔 1,151 過，0 敗、0 略過，退出 0，regress-final.json                                          |
| 限時 tsc、ESLint、Prettier、git diff --check                                                                                                                                            | 皆退出 0。tsc 以根設定縮至本卡測試與 #4270 接線預演，詳見 preview.json、results.txt               |
| 預演選案                                                                                                                                                                                | vitest list 隱藏略過案，初次計數退出 1。probe.sh 改讀 collection.json，四案皆略過，選案檢查退出 0 |

## 取消覆誦與派車保留紀錄

在 `70e417e408f0320de05696d514e3a83c80d04a87` 加入 dispatch-readback.test.ts，執行 `timeout 90s pnpm exec vitest run --maxWorkers=1 tests/unit/voice-w7-rebook-pg-20261212/dispatch-readback.test.ts` 退出 1。模擬 SELECT 回傳司機保留版本 3、車輛版本 2，舊 dispatchSnapshot 仍接受。V0087 以版本 1 保留資源，OwnedMobilityRepository.releaseDispatchResourceReservations 每次釋放增加一版。本案司機尚未接單，取消後兩筆都應為版本 2。

`02599cee671084eeaef358b93e8196f314aa36d2` 的 assigned-taxi.ts 在覆誦後、送出取消回答前獨立讀取 beforeAnswer，比對原單、兩筆尚未提交的操作、原建單收據及派車保留。取消後逐筆比對 reservation_id、resource_id 及版本。單案修正後退出 0。最初 tsc 退出 2，已改為僅對多列的 intents 忽略排列次序。沿用上表限時單測及回歸命令，分別為 12 檔 681 過、25 檔 1,152 過，退出 0。限時 tsc（兩個測試目錄）、ESLint、Prettier、git diff --check 重驗皆退出 0。離線模擬僅驗證讀回判斷，實際 SQL 待驗。

本輪增量在工樹 `.local/VOICE-W7-REBOOK-PG-20261212/dispatch-*`。本輪工樹未保留上一輪的本機日誌，上表為前次提交紀錄。#4270 的 745dc7a5 樹中，ci-integ 的 R03 glob 包含 18 檔，含 w7-r03-rebook.integration.test.ts。此檔待合入 dev 後接線，檔案清單不能證明 hosted 已執行。

## 重連查詢不能改寫確認紀錄

`72e73101e3003b3bf526a89d69512f3750bcbf21` 在原版 `43230cb5aacde8187ff94d3ea31182410fd5c0cc` 加上回歸。新建遭拒後重連兩次，模擬最後一次查詢讀到新單確認的 confirmed_at 被清空。舊 assertRebookEvidenceSequence 只檢查命令後的確認，仍接受這組證據。執行 `timeout 90s pnpm exec vitest run --maxWorkers=1 tests/unit/voice-w7-rebook-pg-20261212/rebook-evidence-sequence.test.ts -t 'fresh unchanged confirmation'` 退出 1，1 敗、55 未選。

`15b10917aca05b8d52b6a6a66e5a08df7276aa11` 在 hosted-rebook.ts 的 reconnect 每次呼叫 get_operation_status 後以 readRebookConfirmations 獨立讀回。驗證器比對同次命令與查詢後的通話、提案、確認、訂單與稽核，允許 SQL 列順序改變，拒絕借用命令或前次查詢的快照。故障回滾也沿用 assertUnchangedConfirmations。單案重驗退出 0，1 過、55 未選。沿用上表限時單測及回歸命令，12 檔 682 過、25 檔 1,153 過，皆零失敗與略過。兩個測試目錄的 tsc、相對 origin/dev 變更的 TypeScript 檔案 ESLint 與 Prettier、git diff --check 皆退出 0。

本輪工樹增量在 `.local/VOICE-W7-REBOOK-PG-20261212/reconnect-*`。離線回歸使用記憶體儲存與模擬 SQL 回傳值，實際重連的 reconnectRows 需從同候選的 domain_workflow_trace.steps 核對。#4270 仍待原 run 50762316326 的 integration job 156651054780，本卡尚未接入該頂層檔。

## 重播後保留原收據

在 `c0370f22c2e757a381c45f288f83ad376aa2352b` 加入最小回歸 `f587291d7d2548747edf8186d84808086ec23469`。模擬 SELECT 回傳值，透過 VoiceBookingRepository.findOperationReceiptByExecutionRef 讀取兩次成功結果。重播時只改取消 intent 或新單 command_receipt 的 updated_at。舊版 assertRebookOperationProjections 接受兩種變動。執行 `timeout 90s pnpm exec vitest run --maxWorkers=1 tests/unit/voice-w7-rebook-pg-20261212/operation-projection.test.ts -t 'touched only'` 退出 1，2 敗、36 未選。

`41e4bccdcd3aa6c38a1772c628f61a99875b71c0` 在 operation-projection.ts 逐次比對已出現的完整操作收據。允許回滾後的空值在重試成功時取得第一張新單收據。兩案通過，tsc 因 previous 推斷失敗退出 2。`d3d6d629bd12e3c3f41ba75f2b4cc100c2619599` 補上型別並核對正式投影中的 updatedAt。原命令重驗退出 0，2 過、36 未選。沿用上表單測與相關回歸命令，12 檔 684 過、25 檔 1,155 過，皆零失敗與略過。兩個測試目錄的 tsc 和本卡 TypeScript 變更的 ESLint 皆退出 0。

本輪增量見工樹 `.local/VOICE-W7-REBOOK-PG-20261212/receipt-results.txt`、`receipt-*.log`、`dev11-pr.json` 與 `dev11-ci.json`。本輪查詢時 #4270 的 integration job 156651054780 執行中。上述離線測試只證明驗證器能偵測收據改寫。實際重試、重播與重連的持久化結果仍須核對本卡 hosted 證據。

## 接入 R03 隔離測試

#4270 已合入 dev 的 `46feec28824cebae323a78db93ed8ac07428584b`。以 git diff --exit-code 核對該版與其候選 `745dc7a53f140af87b4e604a6b17b6a8c98077e9` 的 w7-r03-rebook.integration.test.ts，退出 0。同步後，`69498d1e848743566b58ffa9fec2b472805de1f1` 在同檔呼叫 registerAssignedRebookTests(createOriginalTaxi)，保留原預檢拒絕案及其讀回檔。#3817 的旅程測試與 ci-integ 均未修改。

本次工樹增量位於 `.local/VOICE-W7-REBOOK-PG-20261212/`。checks.sh 記錄限時命令，對應的 txt 與 log 記錄退出碼及輸出。

| 驗證項目                                       | 接線後結果                                                                                                                 | 證據                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| R03 檔案規則與案例收集                         | 18 檔涵蓋此入口。停用資料庫及 GitHub Actions 環境後，收集到拒絕、直接成功、回滾與容量不足四案。退出 0，四案皆略過，PG 待驗 | files.txt、collect.json                                  |
| 沿用上表單測與回歸命令                         | 本卡 12 檔 684 過，含本卡的相關回歸 25 檔 1,164 過。皆退出 0，零失敗、零略過                                               | unit.log、regression.log                                 |
| 限時 tsc、ESLint、Prettier 及 git diff --check | 皆退出 0。型別檢查涵蓋入口與兩個測試目錄，lint 及格式涵蓋本卡變更，格式另含本文件                                          | tsconfig.json、types.txt、lint.txt、format.txt、diff.txt |

## 待驗收

- voice_w7_rebook_pg_20261212_evidence 需核對 ci-integ 的 VOICE-R03 no-skip gate、expected-files.txt、postgres-results.json、w7-rebook-readbacks.json 及三個 w7-rebook-情境名.json。逐項讀取 candidate_version、domain_workflow_trace、per_action_receipts 和部分成功場次的 partial_success_compensation_reply。PR head、實際 checkout 與 dev 合併 SHA 分開記錄。
- same_sha_independent_review_ci_dev_merge 需 Codex2 核對本卡新增差異的獨審資格、同版獨審、完整 CI 和 dev 合併。離線單測、合成媒體及單項 PG 都不能取代真實音訊、電信與 VA-B11 全案驗收。
