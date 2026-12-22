# 受控語音驗證的去識別摘要

`VOICE-E2E-CI-001-DEV-7` 接 [hosted-plan 的失敗、取消及證據第 4 項](hosted-plan.md#失敗取消及證據)。母卡 `VOICE-E2E-CI-001` 保留正式工作流、全量 no-skip 和外部驗收。[提案](hosted-workflow.yml.example) 的 `d2`、`always()` 仍以 `exit 1` 停用。本模組沒有 CLI、網路、上傳或清理副作用。

## COMPOSE 接回位置

由 `VOICE-E2E-COMPOSE-001` 在唯一入口的 teardown 階段接入。執行失敗也保留第一個失敗和原 job 結論。依 [runLifecycle](../compose/lifecycle.mjs) 對 ready 結果等待 `dispose()`，對失敗或取消核對 `firstFailure`、`cleanup`、`lateArrivals`。先停止收費，核對所有權、資源回收、殘留與費用收據。無所屬 run 就不操作。有 release 失敗、遲到資源未結清或缺清理證據就停止發布、封鎖後續執行並交 owner。不可把 ready 或空清單當作清理證明。

完成 [evidence v2](../evidence/README.md) 私有保存與讀回後，在受保護的控制程式中呼叫 [upload-summary.mjs](upload-summary.mjs)。只接受解碼後的普通資料，控制端與執行來源分開取得。

- `control` 由控制端保管。含候選鎖定值 `candidateSha`、實測 `checkoutSha`、獨立鎖定且實測的三個元件版本 `workerSha`、`apiSha`、`schemaSha`、GitHub `workflowRunId`、`workflowRunAttempt`，執行前凍結的 `pins: { scopeSha256, planSha256 }`，以及私有發布收據綁定這次 SHA/run/attempt 的 `runSha256`。不得從待核對的 manifest、摘要或 dispatch 回填；禁止由 `candidateSha`／`checkoutSha` 自動補值，或從 `apiImageDigest`、`workerImageDigest` 等 image digest 推定 Git SHA。已移除接受缺少三個元件 SHA 的舊路徑。五個 SHA 必須同為非零小寫 40 hex 且等於 `candidateSha`，兩個 GitHub ID 是無前導零的正十進位字串。
- 控制端另給 `retentionDays`（整數 1 至 7）、原執行 `conclusion`（`success`、`failure`、`cancelled`、`timed_out`、`skipped`）及獨立的 `cleanupConclusion`（僅接受已確認的 `success`）。控制端負責來源真實性與權限，禁止讓受測程式提供這些值。
- `source` 只含從該次執行收據取得的上述七個身分欄位（`candidateSha`、`checkoutSha`、`workerSha`、`apiSha`、`schemaSha`、`workflowRunId`、`workflowRunAttempt`）與 `bundle: { run, plan, cases }`。從 `readBundle` 明取三項，捨去其結構摘要。run 與各案的內部識別碼由 collector 用 [createCorrelationHasher](../evidence/validate.mjs) 及每 run 私密金鑰處理。不得以 GitHub attempt 替代各案的 attempt hash。
- `artifacts` 是獨立暫存的 Map，只含這份 bundle 引用的全部相異受控 URI 與 Buffer 或 Uint8Array。兩個入口都呼叫 [verifyBundleArtifacts](../evidence/store.mjs)，由它執行 `validateBundle` 和正式摘要、WAV、收據位元組檢查。比對驗出的 run digest，防止同一 scope 和 plan 下換件。拒絕傳入驗證聲明。[REPORT](../../../unit/voice-audio-report/reconcile.mjs) 仍用自己的 `verifyAttemptArtifacts` 和 `reconcileMilestoneEvidence` 做正式判定。

```js
import {
  buildUploadSummary,
  verifyUploadSummary,
} from "./ci/upload-summary.mjs";

const staged = await buildUploadSummary(control, source, artifacts);
if (!staged.summaryVerified) throw new Error(staged.reason);
// 發布邊界如有中間存放，第四參數要換成實際讀回的完整封套。
const checked = await verifyUploadSummary(
  control,
  source,
  artifacts,
  staged.upload,
);
if (!checked.summaryVerified) throw new Error(checked.reason);
const { name, retentionDays, json } = checked.upload;
```

只准使用最後重建的凍結封套。名稱為 `voice-audio-<完整 SHA>-<run>-<attempt>`，留存天數取同一封套，唯一檔案 `summary.json` 使用 `json` 原文（UTF-8、標準排序、末尾 LF）。不可掃目錄、另加日誌或重新序列化。白名單只投影版本、七項身分（`candidateSha`、`checkoutSha`、`workerSha`、`apiSha`、`schemaSha`、`workflowRunId`、`workflowRunAttempt`）、期限、原結論、run/scope/plan 摘要、證據類別、物件數、完整分母與四種原始計數，固定 `liveAuthorized: false`、`livePasses: 0`。不帶 URI、識別對照、逐字稿、原音或原始錯誤。對投影及實際封套執行 [scanObjectForDeniedPatterns](../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs)，核對時再比對整份封套，含 JSON 原文。

`summaryVerified` 只表示摘要核對結果。失敗、取消、逾時或略過即使有完整診斷也保留 `originalConclusion`，不能用摘要覆寫執行結果。缺件、略過及結構通過均無 live 信用。拒絕時沒有 `upload`，僅保留固定狀態、可辨認的原結論（否則 null）與 `invalid_control`、`source_mismatch`、`artifact_unverified`、`privacy_denied` 或 `upload_mismatch`。禁止重用上次輸出、回顯例外或降級發布。將清理或發布失敗另記於私有診斷，保留原失敗，原本成功者也須擋下。

## 基線與驗證

2026-12-20 fetch 的 `origin/dev` 為 `75f31766c868da3186b0d9938ecf23f633dd1675`。指定的 `358416e60de2666cee6a424c363f98c6c867b195` (#4119) 是其祖先。其後 `ci/`、store、隱私工具無差異，reconcile 新增 semanticReview 投影，位元組驗證入口不變。另有 COMPOSE 資源釋放和 FAULT 更新，未改上述接點。

在基線用 `timeout 15s node --input-type=module` 取 evidence.test.mjs 首個 test 前的合成 `example()`。正式入口驗過 41 件後，對摘要單換 attempt、增加 unapproved 或改留 8 天，原掃描三者皆放行，加入 transcript 才拒絕。退出 0，見工作樹 `.local/VOICE-E2E-CI-001-DEV-7/baseline.log`。以下第一條探針用相同基線的獨立合成失敗組再現缺口，見 `repro.log`。未曾上傳。

```bash
ci=tests/e2e/voice-audio/ci
base=75f31766c868da3186b0d9938ecf23f633dd1675
git show 610379626ff08a7479b3583ebcd61a1fd6f8bb5c:"$ci/upload-summary.test.mjs" | (cd "$ci" && timeout 15s node --input-type=module)
timeout 30s node --test "$ci/upload-summary.test.mjs"
timeout 90s node --test "$ci"/{discovery,hosted-plan,offline-receipt,offline-results,postgis-receipt}.test.mjs
timeout 90s node --test tests/e2e/voice-audio/evidence/evidence.test.mjs tests/unit/voice-audio-report/*.test.mjs tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 60s python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py
git show "$base:$ci/media-receipt.test.mjs" | (cd "$ci" && timeout 30s node --input-type=module)
timeout 30s node --test "$ci/media-receipt.test.mjs"
timeout 15s node --check "$ci/upload-summary.mjs"
timeout 15s node --check "$ci/upload-summary.test.mjs"
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$ci"/upload-summary*.mjs
timeout 30s node_modules/.bin/prettier --check "$ci"/upload-summary.*
timeout 15s python3 tools/ci/git/check_commit_trailers.py --base "$base" --head HEAD
git diff --check "$base" HEAD
```

程式與測試版 `4e6490af6cd22b2a70528183af61e403e6660fc3`，Node v22.23.2、Python 3.12.3。下列日誌位於上述目錄的 `4e6490af6/`，含文件的同版複驗路徑與完整 SHA 見本卡 handoff。只有控制端收據、物件存放與資料是合成的，沒有模擬驗證器。

| 驗收／觸發                 | 依據與結果                                                                                                                                                                         | 限時檢查與證據                                                                                                                                                            | 限制                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| 來源、替換摘要或受控物件   | `prepare` 綁四項身分與三個摘要。跨 attempt、改封套、自報驗證、重封另一份案例及替換 bytes 均拒絕                                                                                    | `summary.log` 共 12 過、0 敗、0 略過、退出 0。fetch 與 Socket.connect 呼叫皆 0                                                                                            | 未驗真實收據簽發                                  |
| 留存、白名單與敏感值       | 原探針可放行的三項均拒絕。1–7 逐一接受，額外欄位、重複鍵、符合電話模式的合法格式 ID 皆無輸出                                                                                       | 同上第 2–3、6、8、12 案                                                                                                                                                   | 未設 GitHub 留存                                  |
| 失敗、清理、分母及成功對照 | 原失敗、blocked、not_run 全保留。清理未確認及缺件拒絕。另以 evidence.test.mjs 的 `example({ deterministic })` 兩類成功組，逐一核對 success、failure、skipped，換 caller WAV 均拒絕 | 同上第 1、9–11 案。上層 `probes.sh` 的 `timeout 20s node --input-type=module` 退出 0，`pass-probe.log` 各驗 41／23 件，六組均零 live                                      | 未執行 SIP、provider、DB 或實際清理               |
| 相關回歸及交審             | CI 其餘五套 91 過、evidence／REPORT／隱私 198 過、Python 4 過，皆 0 敗、0 略過                                                                                                     | `ci-other.log`、`related.log`、`gates.log`、`results.log` 及語法、lint、格式、trailers、diff 均退出 0                                                                     | Codex2 同 SHA 獨審、完整 CI 及 dev 合併待既有流程 |
| 既有媒體回歸未解           | [verifyReturn](media-receipt.mjs) 將 JSON 陣列交給 [prepareTrack](../rtp/track-analysis.mjs)，後者要求 Uint8Array。基線和本版同 10 案失敗，兩檔與相依模組無差異                    | `baseline-media.log` 與 `media.log` 各 4 過、10 敗、0 略過、退出 1。合成單包直接呼叫 analyzeTrackPackets 得 invalid_payload_bytes，同內容轉型後通過，見 `media-probe.log` | 獨立於摘要，回報母卡另追。未改收據或放寬 RTP 契約 |

## VOICE-E2E-CI-001-DEV-19 元件版本核對

`VOICE-E2E-CI-001-DEV-19` 基於 `origin/dev` `b26fa726ad0300725f56c6adad696adb193e18c3` 開發，對照 PR [#4254](https://github.com/ajoe734/drts-fleet-platform/pull/4254)（合併提交 `8155bbddeea816d690d6cbbf35b9a169c8e87428`）的元件來源版本規則，補齊 `upload-summary.mjs` 的 `workerSha`、`apiSha`、`schemaSha` 驗證與摘要投影。原重現基準提交 `ca828a406` 完整 SHA 為 `ca828a40695aa29aae068900b696f73b2b054721`。母卡 `VOICE-E2E-CI-001` 保留原交付與外部驗收，未修改原卡或其候選。

程式與測試提交版為 `aec1f64d5d1f99d86b5b7704bc9f7836f9224faf`（Node `v22.23.2`、Python `3.12.3`）。以 `git grep -n -E 'buildUploadSummary|verifyUploadSummary|upload-summary\.mjs' -- .` 盤點全部呼叫端：除 [upload-summary.mjs](upload-summary.mjs) 本體外，唯一既有程式呼叫端為 [upload-summary.test.mjs](upload-summary.test.mjs)，已同步更新並新增 [upload-component-revisions.test.mjs](upload-component-revisions.test.mjs)；無任何接受缺少元件版本的舊相容入口殘留。

```bash
ci=tests/e2e/voice-audio/ci
git show ca828a406:tests/e2e/voice-audio/ci/upload-summary.test.mjs | (cd "$ci" && timeout 30s node --input-type=module)
timeout 15s node .local/VOICE-E2E-CI-001-DEV-19/probe.mjs
timeout 30s node --test "$ci/upload-summary.test.mjs"
timeout 30s node --test "$ci/upload-component-revisions.test.mjs"
timeout 120s node --test "$ci"/*.test.mjs
timeout 90s node --test tests/e2e/voice-audio/evidence/evidence.test.mjs tests/unit/voice-audio-report/*.test.mjs tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 60s python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py
timeout 15s node --check "$ci/upload-summary.mjs" "$ci/upload-summary.test.mjs" "$ci/upload-component-revisions.test.mjs"
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$ci/upload-summary.mjs" "$ci/upload-summary.test.mjs" "$ci/upload-component-revisions.test.mjs"
timeout 30s node_modules/.bin/prettier --check "$ci/upload-summary.mjs" "$ci/upload-summary.test.mjs" "$ci/upload-summary.md" "$ci/upload-component-revisions.test.mjs"
timeout 30s node tools/ci/check-repo-classification.mjs
timeout 30s python3 tools/ci/check_spec_source_archive.py
timeout 15s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
git diff --check origin/dev...HEAD
```

機器證據存於本工作樹 `.local/VOICE-E2E-CI-001-DEV-19/`（含 `baseline-ca828a406-test.log`、`baseline-probe.json`、`after-ca828a406-test.log`、`after-probe.json`、`probe.mjs` 及最終候選 SHA 前 12 碼分目錄複驗日誌）。

| Finding／驗收項                                       | 原始碼依據與修改位置                                                                                                               | 舊版重現 → 修正版結果                                                                                                                                                                             | 命令、退出碼、執行版本與證據位置                                                                                                                                   | 未驗項與具體限制                                               |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| 控制端及執行來源缺少 `workerSha`/`apiSha`/`schemaSha` | [upload-summary.mjs](upload-summary.mjs)：`ZERO_SHA`、`revisionKeys`、`identity`、`controlShape`、`sourceShape`、`prepare`         | `ca828a406` 測試於基線 12/12 過（退出 0）；`baseline-probe.json` `legacyBuild`/`legacyVerify` 皆 `summaryVerified=true` 且無元件 SHA；修正後舊測試 1 過 11 敗（退出 1），舊呼叫 `invalid_control` | `baseline-ca828a406-test.log`、`after-ca828a406-test.log`、`baseline-probe.json`、`after-probe.json`（Node `v22.23.2`）                                            | 離線合成邊界，未執行真實 hosted 控制端量測或上傳               |
| 摘要保留元件版本並拒絕缺值、全零、錯版、交換與換件    | `prepare`、`buildUploadSummary`、`verifyUploadSummary`；[upload-component-revisions.test.mjs](upload-component-revisions.test.mjs) | 雙邊同漂移 `workerSha` 於 `after-probe.json` 得 `source_mismatch`；正例保留五個 SHA 且拒絕缺值、畸形、巢狀欄位、全零、逐欄錯版、重複鍵、跨候選摘要交換與替換/增刪 artifact                        | `upload-component-revisions.test.mjs` 6/6（0 敗/略過/todo，退出 0）；`upload-summary.test.mjs` 12/12（0 敗/略過/todo，退出 0）                                     | 未驗真實物件存放簽發或外部 CI artifact 上傳                    |
| 既有結論、清理、隱私、留存與 `livePasses=0` 全數保留  | `prepare` 既有 `conclusion`、`cleanupConclusion`、`retentionDays`、`scanObjectForDeniedPatterns`、`noCredit` 與凍結封套            | 四種非成功結論均保留 `originalConclusion`、`denominator=3`、`liveAuthorized=false`、`livePasses=0`；清理失敗、留存超界、敏感 ID 皆拒絕；`fetch`/`Socket.connect` 呼叫皆 0                         | `ci/*.test.mjs` 230/230、evidence/REPORT/隱私 234/234、Python PR checks 4/4（均 0 敗/略過，退出 0）；語法、ESLint、Prettier 均退出 0                               | 未啟動服務、未跑 Playwright／Docker Compose／付費供應商        |
| 移除舊入口並同步既有呼叫端與 COMPOSE 接回契約         | [upload-summary.test.mjs](upload-summary.test.mjs)、本文 `COMPOSE 接回位置`；無自動由 `candidateSha` 或 image digest 補值路徑      | 全庫 `git grep` 確認無未更新呼叫端；舊四欄 `control`、`source` 與舊摘要 JSON 一律拒絕（`invalid_control`/`source_mismatch`/`upload_mismatch`）                                                    | `git grep` 盤點與最終候選 SHA 分目錄 `.local/VOICE-E2E-CI-001-DEV-19/<final-sha-12>/` 全套檢查、`check-repo-classification`、`check_spec_source_archive`、trailers | 正式執行期元件 SHA 量測接線屬 COMPOSE 既有負責人，缺證維持拒絕 |
| 同候選獨立審查與 CI 通過後依原流程合併 `dev`          | 僅異動本卡 4 個 `write_scopes` 檔案；最終候選 SHA 與草稿 PR 見 handoff                                                             | 實作、文件與離線回歸已完成                                                                                                                                                                        | 見 handoff 之 `CANDIDATE_SHA`、PR `headRefOid` 及遠端分支核對                                                                                                      | 待 Codex2 同 SHA 獨審、完整 hosted CI 與 `dev` 合併            |

母卡 `VOICE-E2E-CI-001` 接回位置：由 COMPOSE（`tests/e2e/voice-audio/compose/`）既有負責人於唯一入口 teardown 階段呼叫 `buildUploadSummary` 與 `verifyUploadSummary`，獨立提供並保管五個非零完整 SHA（`candidateSha`、`checkoutSha`、`workerSha`、`apiSha`、`schemaSha`）及控制端收據。本卡不修改 COMPOSE、母卡或工作流，亦不代行 hosted、付費或上傳操作。
