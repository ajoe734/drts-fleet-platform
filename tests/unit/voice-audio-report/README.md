# 逐案語音證據離線報告

`VOICE-E2E-REPORT-001-DEV-9` 為 `VOICE-E2E-REPORT-001` 補上[正式入口](./run-report.mjs)。86-RUN 交付私有快照後，由未參與執行的覆核人員在受控環境重讀。入口只讀本機檔案，輸出去識別 JSON。它不開通話、不連網、不改候選、不寫驗收。來源真實性、實際人評、外部核准和最終交付仍由原卡獨立核對。

使用 Node 22.23.2 或專案相容版本。唯一參數是控制端準備的目錄。

```sh
node tests/unit/voice-audio-report/run-report.mjs "$PRIVATE_SNAPSHOT"
```

## 快照契約

沿用 [run-coverage](../voice-release-evidence/run-coverage.ts) 的索引版本、音訊陣列與檔案映射。這裡只取音訊部分，不載入 release 帳本。控制端須保護目錄與上層路徑，讀取期間保持不變。目錄不得經符號連結。`index.json` 與成品皆為目錄下的非空一般檔，單一硬連結。不掃描目錄。

空索引為 `{"version":1,"audioAttempts":[],"artifacts":[]}`。用 UTF-8 和 `JSON.stringify` 寫入，可縮排、加結尾換行。欄位值均為不含空白的結構化代碼、摘要或數值。重複鍵、非標準編碼或未知封套欄位會被拒絕。

每筆 `audioAttempts` 沿用 [reconcile.mjs](./reconcile.mjs) 的一次執行輸入，另附控制端保管的 `runSha256`。同案同 scope 依時間遞增，保留全部失敗和重試。下例的 `receipt` 來自獨立的控制端紀錄，`published` 是以該收據的 run 摘要及 pins 呼叫 [readBundle](../../e2e/voice-audio/evidence/store.mjs) 的結果。

```js
const { candidateSha, profile, attemptedAt, pins, runSha256 } = receipt;
const { run, plan, cases } = published;
const audioAttempt = {
  candidateSha,
  profile,
  attemptedAt,
  pins,
  runSha256,
  bundle: { run, plan, cases },
};
```

- `pins` 只含執行前凍結的 `scopeSha256` 和 `planSha256`。`runSha256` 是私有發布收據的 run 摘要。依[受控摘要規則](../../e2e/voice-audio/ci/upload-summary.md) 獨立取得三者，不得從待驗 bundle 或上傳摘要回填。入口無法辨識控制端整份索引被改寫，收據與目錄權限是信任邊界。
- 可附原判讀器的 `remediation[caseId]` 和 `retestOf.fixTaskId`。不傳 `summary`、`artifactVerification` 或 `artifactsVerified`。只使用去識別 profile、任務代碼和 [evidence v2](../../e2e/voice-audio/evidence/README.md) 要求的每次執行關聯雜湊。
- `artifacts` 每筆只有 `immutable_ref`、`sha256`、`file`。前兩者取自 run 或 case 引用的 `uri` 和 `sha256`。僅接受 `voice-evidence://controlled/sha256/<64 位小寫 hex>` 且摘要一致。URI 只作鍵。檔名須符合 `^[A-Za-z0-9][A-Za-z0-9_.-]*$` 且排除 `index.json`。共用成品只列一次，拒絕重複鍵、重複檔名、未引用的映射。

## 讀取結果

`runReport([directory])` 回傳 Promise，內含 `status`、`stdout`、`stderr`。CLI 使用相同退出碼與輸出。

- 退出 0 表示索引及成品核對沒有輸入錯誤。空索引也會輸出 86 案，77 案 `not_run`、9 案 `not_applicable`。失敗、阻礙及未執行仍按原結果列出。
- 退出 2 且有 stdout 時，查 `inputIssues` 和 `rejected`。兩者以原始 `audioAttempts` 的零起算位置和原因碼定位。run 摘要不符的嘗試不進歷史。缺檔、錯誤 bytes 或 WAV 驗證失敗時，結構有效的嘗試仍交原核對器，`artifactsVerified` 為 false。其他嘗試獨立核實。
- 退出 2 且只有 stderr 時，索引、檔案邊界、參數或隱私檢查失敗。只提供固定錯誤碼，禁止沿用上次輸出。

每次執行由同一程序呼叫 `verifyAttemptArtifacts`，把原證明物件直接交給 `reconcileMilestoneEvidence(loadCaseMap(), attempts)`。核對器保留 `cases[].attempts`、`byScope` 和每組完整的 `scopeReports`。跨版本的 `per_scope` 需分組讀取。每次費用依 `runIdHash` 對照 `runCosts`，不可按案例加總。保留原 owner、首敗、最後成功、修復歸屬、重測、評審與未決核准。輸出不含原始成品、URI、逐字稿、收據內容或例外路徑。

依 [UAT §7](../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)，`formalStatus`、`counts.passed`、`structuralLivePasses` 均不能單獨證明實測通過。請併讀 `artifactsVerified`、`fullyAccepted`、`gaps`、`pendingApprovals` 與 `retestEvidence`。離線入口固定 `liveAuthorized: false`、`livePasses: 0`，不授予實測信用。

## 交付核對

基準 `d0b8d82ae039088f241223b5474599a3fa6049b2` 即 #4163，已含正式責任與重測核對器，未有此入口。首次交審。測試只合成控制端、檔案和觀測資料，直接呼叫正式驗證器。下表對應測試重現版 `e2082e694a127ef2834daf189b85fc42b8039d6e`、程式及測試版 `99da7f5358daf0d215864d6bfb2e597a40497ac4`。本卡工作樹的增量證據位於 `.local/VOICE-E2E-REPORT-001-DEV-9/`，同版複驗目錄取候選短 SHA，完整 SHA 見本卡 handoff。

| 驗收／觸發         | 依據與觀察                                                                                                                                                                                                                                 | 檢查與限制                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| 序列化聲明         | 基準 `reconcile.mjs` 只認同程序產生的物件。未附證明為 false，原物件為 true，JSON 往返為 `invalid_artifact_verification`。入口拒收自帶聲明                                                                                                  | `repro.sh`、`baseline.log`、`repro-test.log` 退出 0，重現測試 1 過 |
| 完整分母與逐次判讀 | `report` 與直接呼叫正式核對器深比較。空索引、失敗、逾時、無接聽、無音訊、blocked、未執行、真人評審欄位、歸屬、費用和核准皆保留                                                                                                             | `entry.log` 9 過，CLI 子程序與函式一致。評審資料為合成             |
| 換件與混版         | `loadDirectory`、`readMember`、`report` 拒絕連結、越界、錯誤摘要、同 scope 和 plan 的另一有效 run、錯綁候選或 profile。缺件保留逐次紀錄                                                                                                    | 同上，含隱私拒絕及不同 scope 各自 86 案。未驗真實私有存放權限      |
| 模擬與重測         | `pass-probe.sh` 取 #4163 的 `reconcile.test.mjs` 首個 test 前的合成資料建構函式。媒體組 28 件、live 格式組 36 件，各測完整與替換 caller WAV。四組逐欄符合正式核對器，離線實測信用均 0。只有 live 格式且 bytes 正確的合成組出現該次重測證明 | `pass-probe.log` 退出 0。沒有實際人評、服務、通話、付費或外部驗收  |
| 相關回歸           | Node 22.23.2，`related.log` 246 過（含入口 9 項），`gates.log` 4 過。各套 0 敗、0 略過，lint、格式、trailers、diff 均退出 0                                                                                                                | `results.log`。Pi 同 SHA 獨審、完整 CI 與 dev 合併由交接流程追蹤   |

```sh
D=tests/unit/voice-audio-report
E=.local/VOICE-E2E-REPORT-001-DEV-9
timeout 30s bash "$E/repro.sh"
timeout 30s node --test "$D/run-report.test.mjs"
timeout 45s bash "$E/pass-probe.sh"
timeout 90s node --test "$D"/*.test.mjs tests/e2e/voice-audio/evidence/evidence.test.mjs tests/e2e/voice-audio/ci/upload-summary.test.mjs tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 60s python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$D"/run-report*.mjs
timeout 30s node_modules/.bin/prettier --check "$D"/run-report*.mjs "$D/README.md"
base=d0b8d82ae039088f241223b5474599a3fa6049b2
timeout 15s python3 tools/ci/git/check_commit_trailers.py --base "$base" --head HEAD
git diff --check "$base" HEAD
```
