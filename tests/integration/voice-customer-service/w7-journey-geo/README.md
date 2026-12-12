# VOICE-W7-JOURNEY-GEO-PG-20261212

37 案的書面 DB 義務與實際測試對照在 [case-index.json](./case-index.json)。
這是 D1 component evidence 索引，沒有任何完整 VA 案通過、凍結 F4、真人、電話、
真地理、D2/D3 或支付成功聲明。原案例規格保持唯讀。

目前有 25 個正式 domain/repository PG probes，對應 37 案的部分資料庫義務。
新增的 3 個退款 probes 與 2 個 B11 獨立取消／重訂 probes 均尚未 hosted 執行。
B11 的跨產品可售性 preflight、正式複合流程及持久化補償追蹤仍缺證據；各案保留具體限制。
逐案測試的 `hosted_r03_original_20` 欄對應舊組合 run 的精確 title 結果，
只有 13 個通過的 probes 有獨立資料庫讀回。現行修正版尚待 hosted 驗證。
原 F2 compose fixture 的第二筆訂單與 receipt 是 SQL clone，
只能證明讀取與 linking guard，不能當作第二次產品建單成功。
本組新增的兩單 probe 兩次都走正式 prepare/confirm/transaction，沒有 SQL 植入成功收據。

## 證據與版本

[hosted-evidence.json](./hosted-evidence.json) 保存完整 checkout/run head SHA、
run/job/artifact URL、真 PG 命令、退出狀態、原始小型 zip/log 的既有絕對路徑、大小與 SHA-256。
不複製既有大檔。歷史來源的測試檔案內容與本分支相同，ledger 記錄內容 hash。

- DBQA run `48230547413` / job `148053860424` / artifact `16248673968`：
  5 passed、0 skipped，exit 0；實際 checkout 為
  `b7c4698fa877facc6e85df415d5e8ed342e71a72`，不是 run head
  `0831d52db54b3509f71f9bd084944bf42933e2d2`。
  這五案是 A06/R02/R04/R07/R08，保留為回歸來源，不給本組 37 案整案 credit。
- F2 compose run `48190712412` / job `147919748304` / artifact `16231453900`：
  checkout `7d9ce081a90d29c5b3683b668270a64cee49ed98`，3 passed、0 skipped，exit 0。
- 原 PR [#3817](https://github.com/ajoe734/drts-fleet-platform/pull/3817) 保留為 owner 分支。
  原組合 draft [#3819](https://github.com/ajoe734/drts-fleet-platform/pull/3819) 的
  `9de025c2f5909cb3a608529091b7bcef34521c1f` 保留不動。
  **draft PR 的 candidate gate 會跳過完整 CI**，不能把其排隊狀態稱為 PG 待跑。
- 已用原 workflow 的 `workflow_dispatch` 啟動
  [run 48907673101](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48907673101)，
  immutable 組合 SHA `eeb518fdbf633d72ae4c8ed723b2d59e6499a643`，含 20 probes、
  #3783 gate 與 #3794 修復。GitHub-hosted integration job
  [150451275645](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48907673101/job/150451275645)
  已完成，R03 exit 1。PostgreSQL 16.4、PostGIS 3.4.3；29 項中 16 通過、13 失敗、0 跳過。
  W7 通過 13、失敗 7，確認交易 suite 失敗 6，SMS suite 通過 3。
  已下載 [artifact 16594082947](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48907673101/artifacts/16594082947)
  並核對 SHA-256、完整收件檔案、exact titles 與 13 組獨立讀回。失敗 probes 無讀回。
  其中 C07 的跨 session 確認與零交易、G08 的過期／穩定識別，以及 G11 的
  去回程、上下車和跨 session 隔離均有通過的部分資料庫斷言。
- W7 六項於確認時拒絕。正式 `ServiceAreaService.evaluate` 的最小重現確認原座標落在
  `TPE_STATION_PICKUP_BLOCK`，改用同服務區內的可上車 synthetic 座標。L01/B02 第二次
  prepare 的同 task/field 由正式 repository 提升解析版本，fixture 改用讀回版本。
  兩項修正均待匹配的 hosted 執行結果。
- 確認交易 suite 的 6 項失敗發生於 `resolveDispatchQueueState` 讀取未初始化的
  `complianceFlags`。上游組合 [run 48904027528](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48904027528)
  的 R03 產物已驗到 6 個 TX 與 3 個 SMS 測試全部通過、零跳過，該次 checkout 未收錄 W7。
- 修正版 [run 48926234209](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48926234209)
  使用 immutable 組合 `238af5a94f4543cd47a35cffa144adfede414033`，以 9 項通過的
  上游 checkout 為基礎。完整 R03 接收全部 25 個 W7 probes 與 9 個既有 R03 測試，
  等待 integration 結果與匹配的讀回產物。2026-12-12 04:45 UTC 查詢時，candidate、
  Repo classification 和 changes 已通過。[integration job 150494397041](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48926234209/job/150494397041)
  已建立，仍在佇列，runner ID 為 0，尚無 steps 或 artifact。兩個 W7 測試原始檔與
  共用 payment harness 的 bytes 均與 owner 分支一致。
- 觀測時 `dev` 為 `bf3ffc975718e0c32ec2fa07aecda42e7ccb3050`，仍缺 #3783 的專用
  R03 gate。#3783 與 #3794 仍各自開啟；#3797 為其既有驗證組合。保留這次 hosted
  SHA 與原 PR，待專用 gate 進入正常 CI，再對 #3817 的候選核對實際 R03 結果。
  #3811 已提供 C07、G08、G11 的 in-memory 契約回歸，PG 斷言仍使用本索引的
  hosted 讀回。[#3811 案例與驗收邊界](https://github.com/ajoe734/drts-fleet-platform/blob/d9560b38f42b3bcee06656416ed584d522ca642d/tests/fixtures/voice-no-pbx-acceptance/README.md#f4-handoff-to-existing-d2-harness-3752)

## 執行與邊界

本 VM 不啟 DB、Docker、產品或 browser server。PG suite 只接受
`UV_BOOKING_TEST_DATABASE_URL`，不 fallback 到一般 `DATABASE_URL`。
隔離子資料庫使用正式 migrations 的 voice/runtime 最小集合（含 V0056 相關欄位片段），
另套 V0036 與 V0145；不是全 migration-chain rollout 證據。
`postgres-harness.ts` 列出完整順序；seed 只有 synthetic session/admission 與 expiry/fault 狀態。

地圖 provider 是 synthetic stub；VoiceLocationService、V0147 repository、confirmation、
OwnedMobilityService、ComplaintService 與 knowledge SQL 未 mock。
車輛供給、tenant quota、runtime 音訊與 LLM 未接入。退款新增 probes 重用
`tests/unit/pax-qa-20261009/payment-postgres-harness.ts` 的完整正式 migration runner，
使用正式 bind/capture 服務建立前置金流狀態，沒有 SQL 插入成功退款收據。
退款的 PSP、已完成旅程依賴與 gateway authorizedOrderIds 為明示 fixture；
refund grant、prepare/confirm、PaymentRefundService／Repository、ComplaintService
及 billing／journal 讀回均為正式實作。退款資料庫版本另逐 probe 保存。
新 artifact 會保存實際 `git HEAD`、workflow SHA、run ID、PostgreSQL/PostGIS 版本及逐測試 SQL readbacks。
`afterEach` 的 status 可能仍為暫態，**最終 pass 只看 JSON reporter**。

本機可重跑索引核對（不建立服務）：

```sh
python3 tests/integration/voice-customer-service/w7-journey-geo/validate-evidence.py
```

下列命令會核對原 run 的 exact titles、全部 R03 檔案、13 組通過的讀回及當時
test/harness 版本，並因該次 R03 失敗回傳 exit 1：

```sh
python3 tests/integration/voice-customer-service/w7-journey-geo/validate-evidence.py \
  --source-ref eeb518fdbf633d72ae4c8ed723b2d59e6499a643 \
  --results <artifact>/postgres-results.json \
  --expected-files <artifact>/expected-files.txt \
  --readbacks <artifact>/w7-journey-geo-readbacks.json \
  --checkout-sha eeb518fdbf633d72ae4c8ed723b2d59e6499a643 \
  --run-id 48907673101
```

上述 historical 模式只驗證舊 checkout，不給目前新增 probes credit。新 run 驗證
時省略 `--source-ref`、提供新 checkout SHA／run ID，必須對上目前完整 25 probes。

## 驗收與未解 finding

B09／B10 已增加以下未執行 probes（原缺口：前一 anchor `855a5f283` 尚未接入
paymentRefund，無退款 PG fixture；這是覆蓋新增，不是產品修復或舊版失敗重現）：

- B09：`prepare_refund` read-only、review_required／submit_refund_review，確認後
  一筆審核案件／intent／resource link／application event receipt；PSP refund 及
  readRefund 零呼叫，charge／billing／refund journal 不變。
- B10：eligible_auto 確認，正式退款 journal 與 synthetic PSP receipt，兩 authority
  狀態及 voice actor；payment same-key 與 confirmation replay 不重複退款。
- B10 拒絕：prepare 後 grant 撤銷或政策上限縮緊，PSP 零呼叫、無 refund key、
  confirmation 未 consumed、無 committed intent／resource link。

以上均待 matching hosted 結果。gateway 授權清單／PSP stub 邊界與尚未覆蓋的
政策版本切換、payment／voice 兩交易間 crash 恢復列在 case-index，不冒稱完整 B10。
B11 本輪新增 2 個未執行 probe：

- 同產品新方案 proposal／取消 preview 不改舊單；分開確認後舊單 cancelled v2、
  新單獨立，兩個 operation_ref 與 receipt projection 各自可讀。取消由 committed
  intent 投影；實體 command_receipt 只有原建單與重訂各一筆。
- 新單 order/link 寫入後、command_receipt 寫入前注入 SQL transport failure，
  新單交易及 confirmation consumption 回滾、舊取消保持；intent 仍 drafting、
  receipt projection 為 null、get_operation_status 為 drafting。明確重試與 replay
  最終只有一筆重訂。fixture 沒有造補償案件／收據。

`handlePrepareBookingChange`、`handlePrepareBookingCancellation` 及建單是不同 action
路徑；測試安排順序不表示產品會強制 preflight，也不是九人座／輪椅跨產品可售性。
SQL 錯誤會拋出，並非本案指定的競態 error envelope；draft 狀態與重試不等於正式
補償追蹤。這些仍為驗收缺口，沒有 B11 hosted PG credit，也不宣稱產品無補償能力。

| Finding／驗收項                                  | 原始碼與修改位置                                                                                                                        | 驗證結果／證據                                                                              | 未驗項與修正邊界                                                                             |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 逐案對照                                         | `case-index.json`；fixtures `expected_effects`                                                                                          | 37 個 title/tool/DB 義務、25 個 exact test titles；本輪檢查見 ledger                        | 斷言描述不等於執行結果；逐案 limits 保留                                                     |
| B09 退款送審 fixture                             | `handlePrepareRefund` → `PaymentRefundService` → `ComplaintService`；新增 W7 B09 probe                                                  | 舊 anchor 無 probe → 新增 1 probe；scoped checks exit 0，hosted 未執行                      | synthetic PSP／gateway；需新 25-probe hosted SHA                                             |
| B10 自動退款與拒絕 fixture                       | `PaymentRefundRepository`／billing V0115；新增 W7 B10 2 probes                                                                          | 舊 anchor 無 probe → journal／receipt／replay／grant／policy assertions；hosted 未執行      | 無 real PSP、跨交易 crash 或政策版本 rollout 證據                                            |
| B11 獨立取消／重訂與第二交易故障                 | `cancelRebookFixture`、`failNextConfirmationWrite`；正式 ports／confirmation／repositories                                              | 前 anchor 無 B11 probe → 新增 2 probe；local checks 見 ledger，PG 未執行                    | 仍缺跨產品可售性、正式複合 preflight／持久化補償追蹤；不是產品修復                           |
| 指定兩單取消                                     | W7 suite：`VA-L06 / VA-B04 / VA-C12`；`VoiceDomainToolPorts.handlePrepareBookingCancellation` / `OwnedMobilityService.cancelOwnedOrder` | 原 run 在建單 fixture 受阻，未到取消的業務斷言；修正版待 hosted                             | 無 assigned task/quota，不能證明釋放；取消狀態由 committed intent 投影，非新 command_receipt |
| 歷史 SHA 誤歸屬                                  | `hosted-evidence.json`                                                                                                                  | 原始 checkout log 確認 b7c4698，zip digest 與 GitHub 相符；非產品修復，不適用舊版失敗 probe | 不冒稱此 run 執行於 F2 純產品 SHA 或目前候選                                                 |
| G03 原子性與歷史                                 | `VoiceLocationService.executeConversationalResolve`；`VoiceBookingRepository.upsertLocationTask` / `invalidateProposalsForTask`         | 原 run 的順序式 CAS/失效 probe 通過，附 SQL 讀回                                            | 兩次呼叫未共用交易；未證明並行原子失效，也無持久化撤銷歷史；產品修復不在本 task write scopes |
| `case_indexed_hosted_postgis_component_evidence` | W7 suite、harness、index、ledger                                                                                                        | 原 20-probe run 部分通過，完整 R03 exit 1；修正版 25 probes 待執行                          | 等待新組合 hosted 結果與 artifact，再逐案更新；F4 仍須重跑                                   |
| `independent_candidate_review_ci_and_dev_merge`  | 原 PR #3817；reviewer Claude2                                                                                                           | 尚未 handoff、review 或 merge                                                               | 上游修復與同 candidate review、CI、正常 dev merge 待完成                                     |

先前 20-probe 本機 checks：scoped TypeScript、ESLint 與索引核對 exit 0；Vitest 載入
20 tests / 20 skipped（exit 0，只證明收集與缺 URL 時不連 DB）；`git diff --check` exit 0。
先前 23-probe 結果記錄於 ledger 的 `refund_probe_round`；本輪 25-probe checks
見 `b11_component_round`。收集檢查不給 PG credit。
logs 位於 canonical `.local/w7-journey-geo-*-round2.*`。
前輪 full-root TypeScript 在 120 秒 timeout，沒有 root typecheck pass 聲明。
