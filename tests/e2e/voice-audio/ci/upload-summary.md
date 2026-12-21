# 受控語音驗證的去識別摘要

`VOICE-E2E-CI-001-DEV-7` 接 [hosted-plan 的失敗、取消及證據第 4 項](hosted-plan.md#失敗取消及證據)。母卡 `VOICE-E2E-CI-001` 保留正式工作流、全量 no-skip 和外部驗收。[提案](hosted-workflow.yml.example) 的 `d2`、`always()` 仍以 `exit 1` 停用。本模組沒有 CLI、網路、上傳或清理副作用。

## COMPOSE 接回位置

由 `VOICE-E2E-COMPOSE-001` 在唯一入口的 teardown 階段接入。執行失敗也保留第一個失敗和原 job 結論。依 [runLifecycle](../compose/lifecycle.mjs) 對 ready 結果等待 `dispose()`，對失敗或取消核對 `firstFailure`、`cleanup`、`lateArrivals`。先停止收費，核對所有權、資源回收、殘留與費用收據。無所屬 run 就不操作。有 release 失敗、遲到資源未結清或缺清理證據就停止發布、封鎖後續執行並交 owner。不可把 ready 或空清單當作清理證明。

完成 [evidence v2](../evidence/README.md) 私有保存與讀回後，在受保護的控制程式中呼叫 [upload-summary.mjs](upload-summary.mjs)。只接受解碼後的普通資料，控制端與執行來源分開取得。

- `control` 由控制端保管。含候選鎖定值 `candidateSha`、實測 `checkoutSha`、GitHub `workflowRunId`、`workflowRunAttempt`，執行前凍結的 `pins: { scopeSha256, planSha256 }`，以及私有發布收據綁定這次 SHA/run/attempt 的 `runSha256`。不得從待核對的 manifest、摘要或 dispatch 回填。兩個 SHA 同為非零小寫 40 hex，兩個 GitHub ID 是無前導零的正十進位字串。
- 控制端另給 `retentionDays`（整數 1 至 7）、原執行 `conclusion`（`success`、`failure`、`cancelled`、`timed_out`、`skipped`）及獨立的 `cleanupConclusion`（僅接受已確認的 `success`）。控制端負責來源真實性與權限，禁止讓受測程式提供這些值。
- `source` 只含從該次執行收據取得的上述四個身分欄位與 `bundle: { run, plan, cases }`。從 `readBundle` 明取三項，捨去其結構摘要。run 與各案的內部識別碼由 collector 用 [createCorrelationHasher](../evidence/validate.mjs) 及每 run 私密金鑰處理。不得以 GitHub attempt 替代各案的 attempt hash。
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

只准使用最後重建的凍結封套。名稱為 `voice-audio-<完整 SHA>-<run>-<attempt>`，留存天數取同一封套，唯一檔案 `summary.json` 使用 `json` 原文（UTF-8、標準排序、末尾 LF）。不可掃目錄、另加日誌或重新序列化。白名單只投影版本、四項身分、期限、原結論、run/scope/plan 摘要、證據類別、物件數、完整分母與四種原始計數，固定 `liveAuthorized: false`、`livePasses: 0`。不帶 URI、識別對照、逐字稿、原音或原始錯誤。對投影及實際封套執行 [scanObjectForDeniedPatterns](../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs)，核對時再比對整份封套，含 JSON 原文。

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
