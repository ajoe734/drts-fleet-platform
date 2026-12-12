# VOICE-W7-JOURNEY-GEO-PG-20261212

37 案的書面 DB 義務與實際測試對照在 [case-index.json](./case-index.json)。
這是 D1 component evidence 索引，沒有任何完整 VA 案通過、凍結 F4、真人、電話、
真地理、D2/D3 或支付成功聲明。原案例規格保持唯讀。

目前有 20 個正式 domain/repository PG probes，對應 34 案的部分資料庫義務。
VA-B09、VA-B10 與 VA-B11 尚無符合其義務的 PG probe；各案列出具體缺口。
只有 VA-L04 的 multi-order fence/link projection 有可沿用的歷史 hosted 證據，
其餘新斷言仍為 `not_run`。原 F2 compose fixture 的第二筆訂單與 receipt 是 SQL clone，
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
  #3783 gate 與 #3794 正式修復。尚未取得 integration job/artifact/exit status。
  只由 GitHub-hosted `postgis/postgis:16-3.4` 執行；未改 workflow 或排除其他失敗檔。
- 2026-12-12 01:16 UTC 續查：`Repo classification` job `150414723621` 與
  `candidate` job `150414724045` 仍為 queued，artifact 數為 0；R03 尚未開始。
  其他 10 個 skipped jobs 是未選用的外部診斷／驗收，不是 R03 assertions。
  前次 REST 觀測兩個 jobs 的 `runner_name` 為空，本次 connected tools 未回傳 runner
  欄位；兩者均未提供排隊原因，不能推斷 billing 或容量。
  索引重驗為 37 案／20 titles、exit 0；觀測時 owner／PR head
  為 `b8eadb12409b1eaf2e4bca023467811df6676084`，evidence branch 仍為上述
  immutable SHA。`git fetch origin` 確認 `dev` 已前進至
  `99ba91118425c5f7846f07d50a43118824ff3b20`；保留原 run 的 SHA，未因 trunk
  前進而 merge 或改寫。詳見 ledger 的 `active_hosted_dispatch.last_observation`；未交候選。

恢復 hosted 驗證的條件是原 run 產生 integration job 與最終結果／artifact。
在此之前沒有 JSON reporter、readbacks 或測試退出碼可供核對；不以重複 dispatch
或本 VM 的 DB 取代。成功時執行下列 validator；失敗時先讀完整 R03 結果，
修正本 scope 內的失敗，其他 suite 的失敗保留並交 Supervisor 協調。

## 執行與邊界

本 VM 不啟 DB、Docker、產品或 browser server。PG suite 只接受
`UV_BOOKING_TEST_DATABASE_URL`，不 fallback 到一般 `DATABASE_URL`。
隔離子資料庫使用正式 migrations 的 voice/runtime 最小集合（含 V0056 相關欄位片段），
另套 V0036 與 V0145；不是全 migration-chain rollout 證據。
`postgres-harness.ts` 列出完整順序；seed 只有 synthetic session/admission 與 expiry/fault 狀態。

地圖 provider 是 synthetic stub；VoiceLocationService、V0147 repository、confirmation、
OwnedMobilityService、ComplaintService 與 knowledge SQL 未 mock。
車輛供給、tenant quota、支付 domain、runtime 音訊與 LLM 未接入。
新 artifact 會保存實際 `git HEAD`、workflow SHA、run ID、PostgreSQL/PostGIS 版本及逐測試 SQL readbacks。
`afterEach` 的 status 可能仍為暫態，**最終 pass 只看 JSON reporter**。

本機可重跑索引核對（不建立服務）：

```sh
python3 tests/integration/voice-customer-service/w7-journey-geo/validate-evidence.py
```

取得 hosted artifact 後，用下列方式核對 exact titles、全部 R03 檔案、zero skips、
20 組非空 readbacks、實際版本及 test/harness 內容一致性；舊 19-probe 結果會被拒絕：

```sh
python3 tests/integration/voice-customer-service/w7-journey-geo/validate-evidence.py \
  --results <artifact>/postgres-results.json \
  --expected-files <artifact>/expected-files.txt \
  --readbacks <artifact>/w7-journey-geo-readbacks.json \
  --checkout-sha eeb518fdbf633d72ae4c8ed723b2d59e6499a643 \
  --run-id 48907673101
```

## 驗收與未解 finding

B09／B10 的缺口經讀碼定位到 `VoiceDomainToolPorts.handlePrepareRefund` →
`PaymentRefundService.evaluateVoiceRefundEligibility` 與
`PaymentRefundRepository.withRefundOrder`；目前 harness 未接入此 domain。
正式 V0115 的 charge/journal 依賴 passenger accounts、booking histories、PSP tokens
及 billing payment authority。後續 fixture 必須使用這些正式 migrations 與 repository，
並明標 PSP stub 邊界，不能 SQL 植入退款收據。B09 尚須確認送審 case 與零 PSP 呼叫；
B10 尚須確認 journal、同 key 重送、grant／政策變更拒絕與 billing 獨立讀回。
B11 的 `handlePrepareBookingChange`、`handlePrepareBookingCancellation` 及建單是不同
action 路徑；目前 probes 沒有先查新方案、兩步故障與持久化補償追蹤的 fixture。
這是測試覆蓋缺口的靜態定位，不是證明退款或取消重訂正式產品不存在，也不給 PG credit。

| Finding／驗收項                                  | 原始碼與修改位置                                                                                                                        | 驗證結果／證據                                                                              | 未驗項與修正邊界                                                                             |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 逐案對照                                         | `case-index.json`；fixtures `expected_effects`                                                                                          | 37 個 title/tool/DB 義務、20 個 exact test titles 核對 exit 0                               | 斷言描述不等於執行結果；逐案 limits 保留                                                     |
| 指定兩單取消                                     | W7 suite：`VA-L06 / VA-B04 / VA-C12`；`VoiceDomainToolPorts.handlePrepareBookingCancellation` / `OwnedMobilityService.cancelOwnedOrder` | 已增最小 probe；只取消 14:00，09:00 全列及原 create receipts 不變；hosted 待跑              | 無 assigned task/quota，不能證明釋放；取消狀態由 committed intent 投影，非新 command_receipt |
| 歷史 SHA 誤歸屬                                  | `hosted-evidence.json`                                                                                                                  | 原始 checkout log 確認 b7c4698，zip digest 與 GitHub 相符；非產品修復，不適用舊版失敗 probe | 不冒稱此 run 執行於 F2 純產品 SHA 或目前候選                                                 |
| G03 原子性與歷史                                 | `VoiceLocationService.executeConversationalResolve`；`VoiceBookingRepository.upsertLocationTask` / `invalidateProposalsForTask`         | 順序式 CAS/失效有 probe；尚無 hosted 結果                                                   | 兩次呼叫未共用交易；未證明並行原子失效，也無持久化撤銷歷史；產品修復不在本 task write scopes |
| `case_indexed_hosted_postgis_component_evidence` | W7 suite、harness、index、ledger                                                                                                        | workflow_dispatch 已啟動，尚無 pass credit                                                  | 等待完整 hosted 結果與 artifact，再逐案更新；F4 仍須重跑                                     |
| `independent_candidate_review_ci_and_dev_merge`  | 原 PR #3817；reviewer Claude2                                                                                                           | 尚未 handoff、review 或 merge                                                               | 原 PR 未包含上游 production repair；組合實證不替代同 candidate review/CI/正常 dev merge      |

本輪本機 checks：scoped TypeScript、ESLint 與索引核對 exit 0；Vitest 載入
20 tests / 20 skipped（exit 0，只證明收集與缺 URL 時不連 DB）；`git diff --check` exit 0。
logs 位於 canonical `.local/w7-journey-geo-*-round2.*`。
前輪 full-root TypeScript 在 120 秒 timeout，沒有 root typecheck pass 聲明。
