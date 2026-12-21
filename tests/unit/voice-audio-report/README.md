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

## 修復重測與正式重新凍結

`VOICE-E2E-REPORT-001-DEV-10` 合併後，原卡 `VOICE-E2E-REPORT-001` 的獨立覆核人員可在 `triage_retest_and_signoff` 的缺陷重驗步驟使用[唯讀核對入口](./refreeze-review.ts)。由 repo 根目錄執行，第一個目錄沿用上方私有音訊快照，第二個目錄沿用[發布證據 v1 快照](../voice-release-evidence/README.md)。兩份索引由控制端獨立提供，保持唯讀。缺少發布快照時可省略第二個參數。

```sh
timeout 60s pnpm exec tsx tests/unit/voice-audio-report/refreeze-review.ts "$PRIVATE_SNAPSHOT" "$RECEIPT_DIR"
```

`runRefreezeReview([audioDir, releaseDir])` 直接執行 `runReport` 和 [runCoverage](../voice-release-evidence/run-coverage.ts)。stdout 完整保留音訊報告，只加 `refreezeReview`。依 `caseId`、`runIdHash` 找到失敗或阻礙的原始 attempt。每項 finding 分兩步讀。

1. `paired` 表示原報告已有 `retestEvidence`。沿用 [reconcileRemediation](./remediation-routing.mjs) 的案例摘要、責任 owner、修復任務及重測範圍，再由 [matchRetestEvidence](./retest-history.mjs) 核對同任務、同 profile、同一新候選與固定 scope 的整組重測。原始失敗、後續退步、個別 run、費用、全部 86 案與未決核准仍在原報告。
2. `versionStatus: "aligned"` 表示至少一組的版本證據符合。以 `groups[].index` 回查原 attempt 的 `retestEvidence[index]`，逐組讀 `gaps`。只有缺口為空的組符合。失敗版須在[正式 manifest §3](../../../docs/04-uat/voice-customer-service-release-candidate.md) 的取代鏈上，重測版須等於該鏈唯一有效且與 §2 一致的 merge SHA，並符合 [coverage.ts](../voice-release-evidence/coverage.ts) 核實的 `Freeze` 與帳本。PR head 另列，不能替代 merge。核對以本次 checkout 的正式文件為準，覆核人須確認文件版本與來源。

缺證時為 `unknown`。各層 `gaps` 分列來源、逐案及逐組原因，例如 `missing_or_invalid_freeze`（含帳本不符）、`candidate_history_unavailable`（缺件、格式改變或矛盾）、`unknown_failure_baseline`、`no_new_freeze`、`superseded_freeze`、`unregistered_freeze`、`missing_complete_retest`、`superseded_retest` 或 `freeze_sha_mismatch`。舊組與新組同時存在時保留兩者，不能拼接。輸入有錯即暫停給予版本符合判定。

- 退出 0 表示有待核對的失敗或阻礙，且每一項都有符合版本的完整重測組。發布報告其他未滿足的 QA 義務仍須逐項處理。
- 退出 1 表示缺證或沒有可核對的失敗／阻礙。省略發布目錄沿用 `--initial`。空音訊快照仍列 86 案。
- 退出 2 表示輸入錯誤。若有 stdout，查看 `inputIssues`、`rejected` 與 `refreezeReview.gaps`。音訊索引無法讀取或參數錯誤時只有固定錯誤碼，禁止沿用舊輸出。

`pendingHumanReview` 保留嚴重度、修復是否納入該版本、影響範圍、獨立覆核與簽核。原卡需人工判定 P0／P1、重凍結及重驗義務，核實執行時間與凍結先後、控制端來源和實際證據。入口不推定合併內容或授權，不寫入 manifest、帳本或驗收。維持 `liveAuthorized=false`、`livePasses=0`、`full_acceptance_pass_credit=false`。

### D2 音訊歷史與發布證據

`VOICE-E2E-REPORT-001-DEV-11` 接回原卡 `VOICE-E2E-REPORT-001` 的 `triage_retest_and_signoff`。覆核人使用上方同一命令，另讀 `refreezeReview.scopeConsistency`。**退出 0 和版本 aligned 只回答重測版本問題。** 同一凍結版本仍可能少了失敗紀錄，或使用不同的 profile。以下命令列出有單側或雙側歷史、尚未核對一致的案例。沒有歷史的案例仍須查完整報告。

```sh
jq '.refreezeReview.scopeConsistency | {gaps, releaseRejected, differences: [.cases[] | select(.status != "matched" and (.groups | length) > 0)]}' "$REVIEW_JSON"
```

[compareD2Scopes](./scope-consistency.ts) 逐案讀取 [byScope](./reconcile.mjs) 與 [audioScopes](../voice-release-evidence/coverage.ts)，保留 86 案。77 案有 D2 義務，其餘 9 案為 `not_applicable`，含 D4 專屬的 A07、A08。分組鍵是 `caseId`、`candidateSha`、`profileSha256`、`scopeSha256`。兩側只用正式讀取器已綁定的 profile，按 UTF-8 原值計算 SHA-256。發布端另外投影核實格式的 run 雜湊和時間，跨報告差異不列逐次識別、時間、收據內容或檔案位置。

- `groups[].audio` 與 `release` 各列次數、依時序的正式狀態、最新判決和原始 `fullyAccepted`。少一側為 null，缺口指出方向。兩側都有唯一分組時，核對數量、歷史、最新判決、時間及逐次 `runIdHash`。只有相同順序的唯一雜湊才能讓 `runBinding` 成為 `matched`。相同狀態或時間無法識別 run。
- 逐案 `matched` 表示有歷史且每組都對上。已辨識差異為 `mismatch`。單側缺組、無歷史、重複或無法唯一綁定時保留 `unknown`，逐組看 `gaps`。讀取錯誤或遭拒的嘗試可能無法歸案，整份核對暫停給予一致判定，保留已讀歷史及 `releaseRejected` 的索引與原因碼。
- `audioStatus` 保留原音訊報告的逐案判決。`releaseD2` 另列發布項目的路徑、判決、收據狀態、音訊判決、核實與未執行旗標。比對可以核實兩側保存的歷史，即使尚未提交 D2 收據。歷史相符不補發收據，也不證明來源真實、成品一致或已取得驗收。獨立 `formal_composition` 路徑仍由發布讀取器判決。維持原 owner、未決覆核與簽核限制。

### D2 驗收差異

`VOICE-E2E-REPORT-001-DEV-12` 接回原卡 `VOICE-E2E-REPORT-001` 的 `triage_retest_and_signoff`。用同一份 `refreezeReview.scopeConsistency` 找出歷史相符但驗收有差異的案例。

```sh
jq '.refreezeReview.scopeConsistency.cases[] | select(.status == "matched" and .acceptanceStatus == "mismatch") | {caseId, groups: [.groups[] | select(.acceptance.status == "mismatch")]}' "$REVIEW_JSON"
```

[compareGroup](./scope-consistency.ts) 沿用原本的歷史 `status`、`gaps` 和 `runBinding`。只有完整且唯一對上的 run 序列才交給 [compareBoundAcceptance](./acceptance-consistency.ts)。逐案 `acceptanceStatus` 彙整各組的 `acceptance.status`。任一組有差異即為 `mismatch`，至少一組且全部相符才是 `matched`。缺組、重複、順序無法對上、遭拒或讀取錯誤時，受影響的組只回 `unknown`。沒有歷史的 D2 案為 `unknown`，其餘 9 案維持 `not_applicable`。相符時兩側仍可能都缺件。退出碼和重凍結判決不變。

- `groups[].acceptance.fullyAcceptedMismatch` 核對兩側原判決，方向見同組 `audio.fullyAccepted`、`release.fullyAccepted`。
- `scopeGaps` 比對逐組缺件，含歷次未解修復和最後一次技術通過時的成品、證據類別與待核准層級。`attemptGaps` 只列逐次修復或重測缺件有差異的項目，`index` 從該組首次執行的 0 起算。各自去重、排序，`audioOnly` 表示只有音訊側列為缺件，`releaseOnly` 反之。缺欄或未知原因碼保留 `unknown`，不轉印來源文字。
- 兩側都呼叫 [reconcileMilestoneEvidence](./reconcile.mjs)。[發布讀取器](../voice-release-evidence/run-coverage.ts) 從 [coverage](../voice-release-evidence/coverage.ts) 的 `audioScopes` 保留上述欄位，沒有逐次 `artifactsVerified`。[音訊讀取器](./run-report.mjs) 會在同一程序核實成品，該證明無法隨 JSON 傳遞。因此同一份 bundle 也可能只有發布側列出 `missing_verified_artifacts`。這不能推論檔案內容不同。不要將發布收據的 `verified`、帳本缺件或個別核准內容混入比對。

### D2 逐次歸因

`VOICE-E2E-REPORT-001-DEV-13` 接回原卡 `VOICE-E2E-REPORT-001` 的 `triage_retest_and_signoff`。用同一份重新凍結審查結果逐案檢視歸因。即使正式歷史都為 `failed`，或最後一次已通過，仍須核對每次失敗。

```sh
jq '.refreezeReview.scopeConsistency.cases[] | select(.outcomeStatus == "mismatch") | {caseId, groups: [.groups[] | select(.outcome.status == "mismatch") | {candidateSha, profileSha256, scopeSha256, differences: .outcome.differences}]}' "$REVIEW_JSON"
```

[發布入口](../voice-release-evidence/run-coverage.ts) 從 `audioScopes[].attempts[]` 投影 [reconcile.mjs](./reconcile.mjs) 的 `harnessOutcome`。兩側沿用 `harnessOutcomeFor` 的判定。未接聽 `no_answer`、無音訊 `no_audio`、逾時 `timeout`、一般失敗 `failed` 各自核對，另保留 `blocked`、`not_executed`、`success`。技術成功仍可能是正式的 `not_run`。

- [compareGroup](./scope-consistency.ts) 沿用既有分組與完整、唯一、同序的 run 綁定。[逐次核對](./outcome-consistency.ts) 要求兩側時間相同，所有類別都在固定清單內。`groups[].outcome.differences` 只列組內從 0 起算的 `index`、`audio` 與 `release` 類別，不列通話內容、執行識別、時間、首敗階段或來源診斷。
- 缺欄、未知類別、時間不符、重複或無法綁定時，該組僅回 `status: "unknown"`，不採用局部差異。任一組有確定差異，逐案 `outcomeStatus` 為 `mismatch`。有歷史且每組相符才是 `matched`，其餘 D2 案為 `unknown`。9 案無 D2 義務，維持 `not_applicable`。
- 歸因不改變歷史 `status`、驗收 `acceptanceStatus`、重測與重新凍結判決、退出碼或實測信用。歸因相同也不能證明原始階段或成品一致。

### D2 逐次核對首敗與前序成功

`VOICE-E2E-REPORT-001-DEV-14` 合併後，原卡 `VOICE-E2E-REPORT-001` 在 `triage_retest_and_signoff` 讀取同一份 [runRefreezeReview](./refreeze-review.ts) 結果。即使 `outcomeStatus` 相符，也要核對 `stageStatus`。例如 `RTP_INGRESS` 和 `OUTPUT_AUDIO` 都歸為 `no_audio`，修復位置可能不同。

```sh
jq '.refreezeReview.scopeConsistency.cases[] | select(.stageStatus == "mismatch") | {caseId, groups: [.groups[] | select(.stage.status == "mismatch") | {candidateSha, profileSha256, scopeSha256, differences: .stage.differences}]}' "$REVIEW_JSON"
```

- [recordAttempt](./reconcile.mjs) 在驗證 bundle 後呼叫 [projectFailureTrace](./failure-trace.mjs)。[發布入口](../voice-release-evidence/run-coverage.ts) 從 [audioScopes](../voice-release-evidence/coverage.ts) 逐次保留 `firstFailedStage` 與 `lastSuccessfulStage`。後者只看首敗前最後一次成功。首步失敗時為 `null`，沒有失敗時兩欄均為 `null`，包括成功與未執行。阻礙可能有失敗紀錄，不能用 `blockerStage` 填補。
- [compareGroup](./scope-consistency.ts) 綁定同組唯一且同序的 run。[compareBoundStages](./stage-consistency.ts) 要求時間一致且嚴格遞增。缺欄、未列於 [STAGES](../../e2e/voice-audio/evidence/format.mjs) 的值、不合法的空值組合或綁定不完整，該組只回 `unknown`。差異只列組內從 0 起算的 `index` 及 `audio`、`release` 兩側的階段欄位，省去追蹤內容、雜湊、關聯識別與診斷文字。
- 任一組有差異，逐案 `stageStatus` 為 `mismatch`。有歷史且每組相符才為 `matched`。其餘 D2 案為 `unknown`，無 D2 義務的 9 案為 `not_applicable`。原歷史、歸因、驗收、重凍結判決與退出碼維持不變。

### D2 逐次核對執行與通話身分

`VOICE-E2E-REPORT-001-DEV-15` 合併後，由原卡 `VOICE-E2E-REPORT-001` 的 `triage_retest_and_signoff` 接回。即使歷史、歸因與階段都相符，仍可能是不同執行。用同一份審查結果找出差異。

```sh
jq '.refreezeReview.scopeConsistency.cases[] | select(.executionStatus == "mismatch") | {caseId, groups: [.groups[] | select(.execution.status == "mismatch") | .execution.differences]}' "$REVIEW_JSON"
```

- [compareGroup](./scope-consistency.ts) 先綁定候選、profile、scope、案例與唯一同序的 run。[compareBoundExecutions](./correlation-consistency.ts) 要求兩側時間相同且嚴格遞增，只比對 [projectAttemptCorrelation](./attempt-correlation.mjs) 在正式驗證後投影的四欄。差異只列組內從 0 起算的 `index` 和 `fields` 類別（`attempt`、`call`、`channel`、`worker_session`）。
- [readFreeze](./refreeze-review.ts) 用 [runCoverage](../voice-release-evidence/run-coverage.ts) 的 `forReview` 取得同次讀取的發布投影。WeakMap 只以該次投影的 attempt 物件為鍵。公開發布 JSON 不含這些身分值，重新解析也無法還原關聯。若發布輸入錯誤或缺投影，審查捨棄發布側資料，保留獨立音訊報告與 `release_input_error`。
- 逐組 `execution.status` 只在完整相符時給 `matched`。可比的身分有差異為 `mismatch`，兩側全程明確沒有執行為 `not_applicable`。缺欄、拒收、歷史未綁定或只剩公開 JSON 為 `unknown`。混有未執行者不給整組相符。逐案 `executionStatus` 優先列確定差異，所有組相符才給相符。無 D2 義務或所有組皆未執行為 `not_applicable`，其餘含無歷史的 D2 案為 `unknown`。診斷不改變歷史、階段、歸因、重測或驗收信用。

### DEV-18 逐次費用、未驗用量與預算判決

`VOICE-E2E-REPORT-001-DEV-18` 合併後，原卡 `VOICE-E2E-REPORT-001` 在 `triage_retest_and_signoff` 沿用同一份 [重新凍結覆核結果](./refreeze-review.ts)。先看 `refreezeReview.costConsistency.gaps`，再查有差異、缺件或尚未驗證預算的執行。退出碼仍只反映原本的版本與輸入檢查。

```sh
jq '.refreezeReview.costConsistency | {status, gaps, groups: [.groups[] | .runs |= map(select(.status != "matched" or .budgetVerified == false)) | select(.runs | length > 0)]}' "$REVIEW_JSON"
```

- [runReport](./run-report.mjs) 與 [reconcileReleaseCoverage](../voice-release-evidence/coverage.ts) 都使用 [reconcileMilestoneEvidence](./reconcile.mjs) 的 `scopeReports[].runCosts`。每筆來自 [projectRunCost](./cost-review.mjs)，多案共用一次執行仍只列一筆。發布端保留獨立的 `audioCostScopes`，不從逐案 `audioScopes` 推算費用。[runCoverage](../voice-release-evidence/run-coverage.ts) 在序列化前分離這些資料，僅將無輸入錯誤的 `forReview` 讀取綁定到當次發布物件。公開 JSON 或索引自填的用量摘要無法還原這份資料。
- [compareRunCosts](./cost-consistency.ts) 依候選 SHA、profile 的 SHA-256、scope SHA-256 分組，以唯一 `runIdHash` 配對並核對時間。組內 `index` 從 0 起算，按兩側執行聯集的時間排序，同時以 run 雜湊定序。單側缺件看 `missing_audio_run` 或 `missing_release_run`，時間不同看 `attempt_time_mismatch`。比對結果不列原始 profile、執行雜湊、時間、金額、定價或收據。完整音訊報告仍須受控保管。
- `fields` 列出不同的已報費用 `billedUsdMicros`、上限 `costCeilingUsdMicros`、未驗用量案數 `casesWithUnverifiedUsage`、超支 `budgetExceeded`、預算核實 `budgetVerified`。同一個 scope 投影漏傳或誤傳欄位須查核。若原始上限變動，正式驗證器要求重新固定 scope，兩端會分組列出缺件。
- 有明確欄位差異為 `mismatch`，完整對應且五欄相同為 `matched`，其餘為 `unknown`。拒收、輸入錯誤、重複或無效投影會暫停整批核對。即使相符，兩側可能同時缺用量或超支。只有相符且原判決已核實才列 `budgetVerified=true`。零費用不能補足缺少的用量。保留 86 案、原始失敗、重測、人評與外部授權，核對不授予實測或驗收信用。

#### DEV-18 驗證紀錄

基準 `origin/dev` 為 #4258 的 `f4da54d68bc03f6c40bdb304e40630bab3b3796e`。使用合成控制端目錄、觀測、WAV 與收據，未替換正式讀取器或驗證器。機器證據在本工作樹 `.local/VOICE-E2E-REPORT-001-DEV-18/`。候選完整 SHA、限時命令、退出碼及計數見 `candidate/results.log`。

| 觸發條件與驗收             | 核對依據與結果                                                                                                                                                                                                             | 證據與未驗項                                                                                                                                                                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 固定同次執行只變更發布用量 | [usage-only](./refreeze-review.test.ts) 重新綁定案例、評審及 run 摘要，兩個入口均接受。第二次執行從 0 變為上限 200 微美元，原覆核逐字相同。修正後只列位置 1 的 `billedUsdMicros`，公開發布 JSON 與原失敗判讀維持相同。     | `timeout 60 node_modules/.bin/vitest run tests/unit/voice-audio-report/refreeze-review.test.ts -t usage-only --maxWorkers=1`。測試版 `03d6d4497701e561a8cb057fbfa6c20a1e64a89e` 的 `repro.log` 退出 1，修正版 `debf499cf7e1ce712331264b2bff04036363dea8` 的 `fixed.log` 退出 0，各有 46 項未選。 |
| 共用、重試、預算與缺件     | [雙入口](./refreeze-review.test.ts) 兩案共用一次 73 微美元、缺用量與已報零、200 → 201 超支後重試、換序、改版、改上限、兩側各自拒收。[逐欄測試](./cost-consistency.test.ts) 固定識別改五欄，核對等時、缺件、重複及跨組。    | `candidate/focused.log`。只改固定 scope 內的上限屬投影層測試。                                                                                                                                                                                                                                   |
| 發布隱私及回歸             | [發布入口](../voice-release-evidence/run-coverage.test.ts) 拒絕自填摘要，雙入口測試確認跨讀取隔離、公開 JSON 無法還原私有資料。兩目錄 Vitest、Node 音訊、工作流守門、嚴格型別、lint、格式、trailers 與差異檢查依候選重跑。 | `12c81c22ea3551b235220949ef4a8f98b5bdd923` 的 `initial/results.log` 記錄 Vitest 613、Node 246、工作流 4 項通過。新增跨版與拒收案例後見 `candidate/results.log`。Gemini 同版獨審、完整 CI 與 dev 合併由候選流程接續。未啟動服務、通話、部署或原卡外部驗收。                                       |

#### DEV-18 首輪 CI 失敗與重驗

[PR #4275](https://github.com/ajoe734/drts-fleet-platform/pull/4275) 首輪候選 `956c3066c82d0579573f44d7fd9bc512ad648d37` 已由 Gemini 獨審。[單元分片 1/4](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50752929359/job/156622674303) 在 #4258 基準上有 25 項失敗，全部來自重訂收據故障測試。其餘分片查詢時仍在執行。

| 觸發情境                             | 定位與修正                                                                                                                                                                                                                           | 同一命令的重驗結果                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 重訂流程提前返回，未觸發收據寫入故障 | [#4268 的定位紀錄](../voice-w7-rebook-followup-20261212/README.md) 說明 `verifyStep` 缺少 `latestRequest`。合入 dev `bdc5955a34c36902631ab49f0a3843e17495b085`，沿用上游補齊請求與成對確認的測試資料。兩個報告目錄的程式及測試未變。 | 首輪本機 14 過、25 敗，退出 1，失敗名稱與 CI 完全相同。合入後 `2db9ab6a349a76630f9c893f16197c0551c10142` 共 45 過、0 敗、0 略過，退出 0。 |

`timeout 90 node_modules/.bin/vitest run tests/unit/voice-w7-rebook-pg-20261212/replacement-fault-observation.test.ts --maxWorkers=1` 使用離線模擬連線。增量證據見 `.local/VOICE-E2E-REPORT-001-DEV-18/ci-50752929359/` 的 `shard1.txt`、`baseline.log`、`names.diff`、`merged.log` 與 `results.log`。新候選須重新獨審、跑完整 CI 並合併 dev。原卡的外部驗收仍待授權。

### DEV-17 逐次語意評審與助理音訊

`VOICE-E2E-REPORT-001-DEV-17` 合併後，原卡 `VOICE-E2E-REPORT-001` 在 `triage_retest_and_signoff` 沿用上方兩份快照與 [重新凍結覆核入口](./refreeze-review.ts)。覆核人可用下列指令找出待查的組別。組與執行位置均從 0 起算。完整音訊報告原有的評審與錄音雜湊仍須留在受控環境。

```sh
jq '.refreezeReview.scopeConsistency.cases[] | .caseId as $caseId | .groups | to_entries[] | select(.value.semantic.status != "matched") | {caseId: $caseId, group: .key, semantic: .value.semantic}' "$REVIEW_JSON"
```

- [compareGroup](./scope-consistency.ts) 要求同案、候選、profile、scope、唯一同序的 run、時間、正式歷史與執行身分均相符。每次取 [projectSemanticReview](./semantic-review.mjs) 的原始判決及計畫下限。改一筆判決會連帶改變案例摘要，故此處按執行身分綁定。修復歸屬仍獨立要求相同案例摘要。
- [runCoverage](../voice-release-evidence/run-coverage.ts) 將評審欄位私下綁定至當次發布投影的執行物件。公開發布 JSON 不含這些欄位，重新解析或自行補欄也不能恢復綁定。[逐次核對](./semantic-consistency.ts) 依評審識別配對，忽略列序。差異只列 `index` 和固定 `fields`。人數下限、實際人數、評審集合分別為 `minimum_raters`、`rater_count`、`rater_set`。同一評審比較 `method`、`verdict`、`review_audio`。另比對觀測錄音 `observed_audio`，並重新計算評審所指錄音是否相符，對應關係改變列 `audio_binding`。即使兩側都指錯音訊，也會核對摘要是否不同。
- 組內缺評審、缺觀測音訊、重複評審、欄位矛盾、拒收或綁定不全回 `unknown`。可定位的差異回 `mismatch`。兩側同樣人數不足或指錯音訊也不能判為 `matched`。正式 v2 契約只接受 `independent_human`，其他方法由讀取器拒收，方法差異碼另以投影層測試驗證。
- 逐案 `semanticStatus` 優先列確定差異，所有組均相符才列相符。77 個 D2 案中沒有歷史或資料不足者待查，其餘 9 案為 `not_applicable`。相符只描述兩份來源的紀錄，保留原判決、退出碼、零實測信用與人工獨審及簽核要求。音訊位元組核實仍由原音訊讀取器處理。

#### DEV-17 驗證紀錄

由指定的 `1057366f3faa280cf7c67522ae32a72aa7f96716` 快轉至 `8e78a217a324e1c3d9ddbb41f59008ee684f7eae`，兩報表目錄相同。只合成來源快照、觀測、檔案及 WAV。證據位於本工作樹 `.local/VOICE-E2E-REPORT-001-DEV-17/`，最終同版 SHA、命令、退出碼與計數見 `candidate/results.log`，下表未執行項目由原卡或候選流程接續。

| 觸發與驗收           | 正式路徑及結果                                                                                                                                                                                                   | 限時驗證與限制                                                                                                                                                                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同一失敗執行只改判決 | [verdict-only](./refreeze-review.test.ts) 固定 VA-L03 執行與正式失敗，兩份快照均通過檔案驗證。舊版覆核完全相同，修正後只報位置 0 的 `verdict`                                                                    | `b8d1075a00dd1f70fbea625771011036fe7b8ff2` 的 `repro.log` 退出 1，`7ceb3c1cd97f24b6a4b39e92031bbb8daf12123d` 的 `fixed.log` 退出 0。命令為 `timeout 60 node_modules/.bin/vitest run tests/unit/voice-audio-report/refreeze-review.test.ts -t verdict-only --maxWorkers=1` |
| 評審、音訊與重試位置 | [投影測試](./semantic-consistency.test.ts) 涵蓋集合替換、方法、交換判決及音訊雙側錯綁。正式入口重封案例後驗證人數、下限、音訊、拒收、無評審、重複與換序。後次成功不抹除先前判決差異                              | `reader.log`、`order.log` 退出 0。只測合成輸入，未核發真人評審信用                                                                                                                                                                                                        |
| 版本、完整性與保密   | [分組測試](./scope-consistency.test.ts) 及 [發布測試](../voice-release-evidence/run-coverage.test.ts) 涵蓋錯版、缺件、重複、注入、公開序列化與 86 案。另在讀取後改動最新正式狀態，原先仍給語意相符，修正後為未知 | `7d86148a1a4196b7a1a866ce0cca8d74d7d23d90` 加入測例後 `stale-repro.log` 退出 1，`828dd706c4c6922bc9284852df9c10ddff18a7ee` 的 `stale-fixed.log` 退出 0。沿用前述命令，篩選 `fixed-history`                                                                                |
| 離線回歸及交接       | 兩報表目錄 Vitest、Node 音訊測試、工作流守門、兩目錄嚴格型別、lint、格式及 Git 檢查見 `candidate/results.log`                                                                                                    | Gemini 同版獨審、完整 hosted CI 與合併由候選流程追蹤。未啟動服務、通話、部署或代行原卡外部驗收                                                                                                                                                                            |

### DEV-16 修復歸屬及重測範圍核對

此增量交回原卡 `VOICE-E2E-REPORT-001` 的 `triage_retest_and_signoff`；不代行 86 案實測、真實通話、人評或外部簽核。沿用上方兩份正式快照入口。逐案讀 `refreezeReview.scopeConsistency.cases[].remediationStatus`，逐組讀 `groups[].remediation`：

```sh
jq '.refreezeReview.scopeConsistency.cases[] | select(.remediationStatus == "mismatch") | {caseId, groups: [.groups[] | select(.remediation.status == "mismatch") | .remediation.differences]}' "$REVIEW_JSON"
```

[compareGroup](./scope-consistency.ts) 先核對同案、候選、profile、scope 及完整同序且唯一的 run；[compareBoundRemediation](./remediation-consistency.ts) 再逐次核對兩個正式核對器已接受的私有案例摘要 `caseSha256`，相同失敗紀錄才比較歸屬（`layer`、`owner`、`fixTaskId`）及 `retestScope` 的案例集合。範圍依 [reconcileRemediation](./remediation-routing.mjs) 契約核對，順序不影響集合；缺少、無效或不同的案例摘要及缺少案例綁定、歸屬或範圍時回 `unknown`，不得從失敗階段或缺件推測。未有失敗或阻礙的組為 `not_applicable`；混合可比與不適用組遵循既有逐案彙整規則。發布讀取器只以同次投影的 attempt 物件 WeakMap 保留歸屬，不修改公開發布 JSON；序列化後無法恢復私有歸屬。差異只顯示組內位置與 `layer`、`owner`、`fix_task`、`retest_scope` 類別，不顯示任務、案例集合、案例摘要、執行或通話識別。原版本判決、退出碼與零實測信用不變。

| 驗收／觸發                           | 正式依據及原始判斷 → 增量結果                                                                                                                                                                                                                                                                                                                                                                   | 證據與限制                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 同案同執行不同合法範圍               | [兩目錄入口測試](./refreeze-review.test.ts) 固定候選、profile、scope、run、時間、關聯、失敗結果與後續重測，僅改 L03 失敗宣告的合法範圍（二案改為一案），其餘必要索引不變。兩份讀取器均接受。變更前 `compareD2Scopes` 未比較歸屬；測試去掉新增欄位後逐欄核對舊診斷相同；新診斷報 `retest_scope` 位置 0。                                                                                         | 合成 WAV、控制端快照；保留前後 release 公開 JSON 相同及原 findings 相同的斷言。 |
| 同值、錯案、跨次、缺證、不適用及隱私 | [投影測試](./remediation-consistency.test.ts) 核對同值及集合換序、不同合法範圍、歸屬類別、錯案／錯置、雙次交換、缺證、公開 JSON 往返失綁及無失敗組。不完整組不報相符。                                                                                                                                                                                                                          | 不重建 owner 路由；正式入口測試核對輸出無原始識別。                             |
| 回歸／交審                           | 起始 `origin/dev` 為 `5113ad7b788edf06993780ac0f2ffc68cc379acb`（已包含 #4216）。首次候選 `0c508ade0c18f9f207fe43230609a65ee495c8b1`：Vitest 兩目錄 557 過、Node 音訊 246 過、CI 守門 4 過；scoped TS、lint、格式檢查通過。root TS 退出 2，有 88 項非本卡 workspace exports／型別問題，無本卡診斷。R1 命令、SHA 與退出碼見本節下表及本工作樹 `.local/VOICE-E2E-REPORT-001-DEV-16/results.log`。 | 候選交 Codex 同版獨審，完整 CI／merge 待 lifecycle；不代表原卡驗收。            |

#### Codex R1：不同失敗紀錄被誤認相符

審查來源：PR #4234，候選 `0c508ade0c18f9f207fe43230609a65ee495c8b1`，Codex 退修 R1（2026-12-21）。[reconcileRemediation](./remediation-routing.mjs) 已驗證並保留每次 `caseSha256`；[run-coverage](../voice-release-evidence/run-coverage.ts) 用 WeakMap 綁同次正式投影；[compareGroup](./scope-consistency.ts) 只驗證同序唯一 run，原 [routing](./remediation-consistency.ts) 卻丟掉案例摘要，因此不同失敗紀錄甚至缺摘要時仍 `matched`。修正僅在既有私有投影逐次比對正式案例摘要；不同／缺少／非 64 位小寫 hex 皆 `unknown`，不公開摘要、不重算歸屬、不改任何驗收或版本判決。

| Finding／驗收                   | 正式路徑與舊版重現 → 修正結果                                                                                                                                                                                                                                                                                                                                  | 命令／版次／證據                                                                                                                                                                                                                                       | 未驗                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| R1 交換兩次失敗、錯摘要、缺摘要 | [正式入口](./refreeze-review.test.ts) 固定版本、profile、scope、run、時間、SIP 失敗，交換已重算並獲兩端讀取器接受的失敗身分。原版逐次摘要不同、執行 mismatch 但修復 matched；同版投影缺摘要亦 matched。修正版逐次為 unknown；同快照同摘要為 matched。 [投影單測](./remediation-consistency.test.ts) 核對錯綁、缺或無效摘要及雙次換序仍只要各位置同摘要可匹配。 | 首版 `0c508ade0c18f9f207fe43230609a65ee495c8b1` 執行限時 Vitest 2 敗／39 略過（正式斷言 matched≠unknown，投影 matched≠unknown），修正版見本輪交審 SHA；命令及輸出於 `.local/VOICE-E2E-REPORT-001-DEV-16/r1-repro.log`、`r1-fixed.log`、`results.log`。 | 合成快照／WAV，非真人通話；外部 CI／合併／86 案實測待 lifecycle／原卡。 |
| 正向範圍與未執行                | [正式入口](./refreeze-review.test.ts) 相同摘要合法範圍差異仍僅 `retest_scope`，原報告與公開發布不變；同值 matched。投影測試保留無失敗 not_applicable、錯案、缺件及阻礙契約。                                                                                                                                                                                   | `058b2369fbea857bffdf3a2c35b3b1808c236aa7` 限時 Vitest 558 過／0 敗、Node 音訊 246 過／0 敗、CI 守門 4 過／0 敗，lint、格式退出 0。scoped tsc 首次退出 2（測試隱式 any／缺 `!`），修正後退出 0；最終候選重檢結果見本輪 `results.log`。                 | 同上。                                                                  |

本輪證據檔在工作樹及 canonical root 的 `.local/VOICE-E2E-REPORT-001-DEV-16/`（只保存本輪小型增量 log）；交審 SHA、退出碼、精確命令及結果見 `results.log`。限時離線檢查：`timeout 180 node_modules/.bin/vitest run tests/unit/voice-audio-report/*.test.ts tests/unit/voice-release-evidence --maxWorkers=1`、`timeout 90 node --test tests/unit/voice-audio-report/*.test.mjs tests/e2e/voice-audio/evidence/evidence.test.mjs tests/e2e/voice-audio/ci/upload-summary.test.mjs tests/d2/voice-customer-service/budget-and-privacy.test.mjs`、`timeout 60 python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py`、同 DEV-11 scoped tsc／eslint／prettier、trailers 與 `git diff --check`。此回歸不聲稱全庫 typecheck 或 hosted CI 已過。

### DEV-15 交付核對

起始 `origin/dev` 為 `5d5b7100411007d43bef08ce72c73b5ab17dc8ad`。從已推送的 `d819a0904` 接續，合入 `f3efa90b9e392d2a50b265c765e41639b8528a5c`，兩個報告目錄在該基準與 #4209 合併版 `59cd91010dc5d5c312fbd4b28b74c3d11f18aa95` 相同。沿用正式核對器。修正前為 `1af45f2422319b3dba8126bd22b065c5f23ac82b`，補測版為 `386d40baa6b6ac2b4510f4d01b266a0d34bc58c2`，程式及測試版為 `18d97d92892e093b6a33636444b63663507d2dc3`。本輪工作樹的 `.local/VOICE-E2E-REPORT-001-DEV-15/<短 SHA>/results.log` 記錄完整 SHA、命令與退出碼。最終候選見 handoff。

| 驗收情境               | 正式依據與修正前後結果                                                                                                                                                                                                                                   | 證據及限制                                                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同 run 不同執行        | [入口測試](./refreeze-review.test.ts) 固定 B04 的時間、結果、階段與分組，逐欄換身分，同步重算觀測、交付證明、案例、評審與 run 引用。兩份快照均獲接受。原審查輸出完全相同，修後同身分相符，四種差異各自只報對應類別。公開發布輸出逐字相同，差異不含關聯值 | 前輪 `c0a33dca4` 4 敗。本輪 `1af45f242/probe.log` 退出 1，4 敗、31 未選。`18d97d928/probe.log` 退出 0，4 過、32 未選。合成 WAV、觀測及收據，未替換讀取器      |
| 跨次調換、缺證與未執行 | 原入口重讀 stdout，遺失綁定。改用同次投影後，L03 先兩次失敗再成功，交換前兩次身分只報位置 0、1。缺 channel 的組為未知，明確未執行為不適用。拒收重複 run 不採信剩餘歷史。空歷史保留 86 案，77 未知、9 不適用                                              | 前輪 `b403535ce` 兩目錄 545 過、7 敗。本輪 `1af45f242/entry.log` 退出 1，28 過、7 敗。`18d97d928/entry.log` 退出 0，36 過，含先前七項及新增錯誤案例           |
| 輸入錯誤、CLI 與隱私   | 收據未映射時發布仍有有效 merge，原審查沿用該值，修後退出 2 且不採用投影。CLI 可分別指出 L03 階段差異與 B04 通話差異。[投影測試](./correlation-consistency.test.ts) 另驗損壞、錯序、時間漂移及公開欄位注入                                                | `386d40baa/additional.log` 退出 1，2 敗、34 未選。`18d97d928/additional.log` 退出 0，2 過、34 未選。同版 `projection.log` 退出 0，14 過。損壞投影僅在單測合成 |
| 限時離線回歸           | Vitest 4.1.4 兩目錄 553 過（含入口及投影），Node 22.23.2 音訊 246 過，工作流守門 4 過，各套 0 敗、0 略過。TypeScript 5.9.3、lint、格式、trailers 與差異檢查皆退出 0                                                                                      | `18d97d928/results.log` 與分項紀錄。Pi 同版獨審、完整 CI 與合併 dev 由候選流程追蹤。未部署、通話或代行原卡實際 86 案、人評與簽核                              |

重現及回歸命令如下。Node、兩目錄 Vitest、工作流守門及型別檢查沿用 DEV-11 命令區塊的相應四行。

```sh
D=tests/unit/voice-audio-report
R=tests/unit/voice-release-evidence
base=f3efa90b9e392d2a50b265c765e41639b8528a5c
timeout 60 node_modules/.bin/vitest run "$D/refreeze-review.test.ts" -t fixed-execution --maxWorkers=1 --reporter=verbose
timeout 60 node_modules/.bin/vitest run "$D/refreeze-review.test.ts" -t 'partial release|CLI boundary' --maxWorkers=1 --reporter=verbose
timeout 60 node_modules/.bin/vitest run "$D/refreeze-review.test.ts" --maxWorkers=1 --reporter=verbose
timeout 60 node_modules/.bin/vitest run "$D/correlation-consistency.test.ts" --maxWorkers=1 --reporter=verbose
timeout 60 node_modules/.bin/eslint --max-warnings=0 "$D"/*.ts "$R"/*.ts
timeout 30 node_modules/.bin/prettier --check "$D"/*.ts "$R/coverage.ts" "$R/run-coverage.ts" "$D/README.md"
timeout 15 python3 -B tools/ci/git/check_commit_trailers.py --base "$base" --head HEAD
git diff --check "$base" HEAD
```

### DEV-14 交付核對

首次交審。起始 `origin/dev` 為 `09afe396717c1e8d9f26724678457b87ab38fe30`，包含 #4203 `118a01b690d485f15ec32239cd0623a06e1c4013`，兩個報告目錄與該合併版相同。未改動核對器或舊草稿。重現版為 `9a17497c52ac9084bdac2cbdb17498329b791970`，修正初版為 `942b916670d6bcd7fea2f4f6e01b61cc2a988ec0`，程式與測試版為 `b288d3e208d5edcb274d0d5a7a0dadbe56d28143`。本卡工作樹 `.local/VOICE-E2E-REPORT-001-DEV-14/<短 SHA>/results.log` 記錄命令、完整版本與退出碼，分項結果在同目錄。最終候選見 handoff。

| 驗收情境           | 正式路徑與結果                                                                                                                                                                                                     | 證據與限制                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同為無音訊         | [入口測試](./refreeze-review.test.ts) 固定 L03 的候選、profile、scope、run、時間與正式失敗。兩側均接受合法快照，首敗由 RTP 入口換到音訊輸出。舊版發布與審查輸出均相同。修正後第 0 次顯示兩側階段，歷史及歸因仍相符 | `09afe3967/baseline.log` 退出 0。三例合計 `9a17497c5/probe.log` 退出 1，3 敗、25 未選，`942b91667/fixed.log` 退出 0，3 過、25 未選。合成觀測、收據、WAV 和評審，未替換讀取器 |
| 同首敗的前序成功   | 另兩例固定首敗為 `OUTPUT_AUDIO`，前序由 SIP 或無前序改為 RTP。舊版均漏報，修正後各定位第 0 次。成功及未執行保留雙空值。兩次失敗互換後即使成功仍列第 0、1 次                                                        | 同上及 `b288d3e20/entry.log`，共 78 過。含 [投影測試](./stage-consistency.test.ts) 14 項，模擬缺欄、未知、重複、錯序及時間差，無局部結論                                     |
| 隱私與判決         | 發布投影及逐次差異排除 trace 摘要、URI 和通話關聯。維持 86 案、原驗收缺件、版本判決、CLI 退出 0／1／2 與零實測信用                                                                                                 | 同上，含 CLI 子程序。未通話、部署或寫回帳本。實際 86 案、真人評審與簽核留原卡另驗                                                                                            |
| 限時離線回歸及交審 | Node 22.23.2 共 246 過、Vitest 4.1.4 兩目錄 532 過（含入口）、工作流守門 4 過，均 0 敗、0 略過。TypeScript 5.9.3、lint、格式、trailers 及差異檢查均退出 0                                                          | `b288d3e20/results.log` 與同層紀錄。Pi 同版獨審、完整 CI 與合併 dev 由候選流程追蹤                                                                                           |

重現與修正用下列命令。其餘檢查沿用 DEV-11 命令區塊自第二個 `timeout` 起的命令，保留下列 `base`，入口加 `--reporter=verbose`，lint 和格式另含 `"$R/coverage.ts"`。

```sh
D=tests/unit/voice-audio-report
R=tests/unit/voice-release-evidence
base=09afe396717c1e8d9f26724678457b87ab38fe30
timeout 60 node_modules/.bin/vitest run "$D/refreeze-review.test.ts" -t fixed-stage --maxWorkers=1 --reporter=verbose
```

### DEV-13 交付核對

首次交審。起始 `origin/dev` 為 `44b8658d0e20488ae534fe1949aab732c11dd68a`，兩目錄與 #4198 合併版 `0b03d46cbd32f45ce91fa9b2bbc49b95e07c24a4` 相同。未修改核對器或套用舊草稿。下表對應重現版 `7f18bea6da6477c8f08c8818d25d55f99fc38c69`、修正初版 `8992e645be5f2674137605aaa7197bff6a222685` 和程式測試版 `739b19fc3ea6817ef1d564cc6b2cb8f1487a8269`。機器證據在本卡工作樹 `.local/VOICE-E2E-REPORT-001-DEV-13/`，回歸命令、版本、退出碼與分項紀錄見各短 SHA 子目錄的 `results.log` 和同層檔案。最終候選 SHA 見 handoff。

| 驗收情境       | 依據與結果                                                                                                                                                                                                                                                | 證據與限制                                                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 正式入口漏報   | [固定執行測試](./refreeze-review.test.ts) 固定 L03、候選、profile、scope、run 和時間。首敗從 SIP 換為 RTP、供應商音訊或 PBX 媒體，重新計算案例與 run 摘要。兩側均接受且正式狀態均為失敗。舊版發布輸出及審查逐欄相等，修正後分別辨識無音訊、逾時與一般失敗 | `baseline.log` 差異檢查退出 0。`probe.log` 退出 1，3 敗、21 未選。`fixed.log` 退出 0，3 過、21 未選。離線合成觀測、WAV、評審及收據，未替換正式讀取邏輯 |
| 互換與缺件     | 同組輸出音訊及 worker 首敗互換後成功，仍列第 0、1 次相反方向。保留兩項 `no_new_freeze`。[投影測試](./outcome-consistency.test.ts) 核對未知、缺欄、重複、時間和順序差異，無部分結論或敏感文字                                                              | `entry.log` 退出 0，60 過。舊格式或未知值以投影測試模擬                                                                                                |
| 分母與隱私     | `runRefreezeReview` 和 CLI 保留 86 案、原歷史、驗收缺件及 0／1／2 退出契約。重複拒收後維持未知。逐次差異不暴露 run、通話或追蹤雜湊                                                                                                                        | 同上。未通話、部署、寫回帳本或代行原卡真人及 hosted 驗收                                                                                               |
| 限時回歸與交審 | Node 22.23.2 共 246 過、Vitest 4.1.4 兩目錄共 514 過、工作流守門 4 過，各套 0 敗、0 略過。TypeScript 5.9.3、lint、格式、trailers 及差異檢查均退出 0                                                                                                       | `739b19fc3/results.log` 與分項紀錄。Gemini 同 SHA 獨審、完整 CI 和合併 dev 交候選流程追蹤                                                              |

重現及修正初版用下列命令。其餘回歸沿用 DEV-11 命令區塊自第二個 `timeout` 起的檢查，保留此處的 `base`，lint 和格式另含 `"$R/coverage.ts"`。

```sh
D=tests/unit/voice-audio-report
R=tests/unit/voice-release-evidence
base=44b8658d0e20488ae534fe1949aab732c11dd68a
timeout 60 node_modules/.bin/vitest run "$D/refreeze-review.test.ts" -t fixed-run --maxWorkers=1
```

### DEV-12 交付核對

首次交審。起始 `origin/dev` 為 `b2b1e65dd9be7d08d22cf2b8c027d83d96d2e996`，兩個報告目錄與 #4190 合併版 `f86cce1c43646550c22b6e7ce06d8d2d5a4a0281` 相同。保留現行核對器，未重套舊草稿。下表對應重現版 `35ab9bee1adaab7130ba93fc51dfe26235ec381e` 和程式測試版 `c5de51d50f27e3c02533c6c58926b0ab247f798d`。本卡工作樹的 `.local/VOICE-E2E-REPORT-001-DEV-12/` 保存增量紀錄，各版命令、退出碼和完整 SHA 見短 SHA 子目錄的 `results.log`。最終候選見 handoff。

| 驗收情境           | 依據與結果                                                                                                                                                                                               | 證據與限制                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 歷史相符卻漏報差異 | [正式入口測試](./refreeze-review.test.ts) 對同一批執行讀兩份快照。舊版兩例都為歷史相符且無驗收診斷。修正後 B04 兩側均未完全驗收，只有發布側缺成品核實。L03 原始失敗組和該組第 0 次均定位發布側待重測核實 | `baseline.log` 目錄比對退出 0。`repro.log` 退出 1，2 敗、18 未選。修正後 `fixed.log` 退出 0，2 過、18 未選。合成 WAV、收據、評審及觀測，使用實際讀取器 |
| 逐組與逐次缺件     | [投影測試](./acceptance-consistency.test.ts) 固定識別和狀態，只換 `fullyAccepted`、核准缺件或缺件所屬次序。核對雙向差集、重複代碼、相同快照、無法唯一綁定與敏感文字                                      | `entry.log` 含 14 項投影測試。正式案例表的 77 個 D2 案都有待核准項目，因此單側更換核准或布林值只在投影層模擬                                           |
| 分母、退出及隱私   | `runRefreezeReview` 與 CLI 保留 86 案、原歷史、0／1／2 退出契約及實測信用限制。拒收重複 run 後不採信剩餘歷史。跨報告差異不列原始 profile、run 雜湊、時間、任務或路徑                                     | `entry.log` 44 過，含子程序。未通話、部署、寫回帳本或代行原卡外部驗收                                                                                  |
| 限時回歸及交審     | Node 22.23.2 音訊 246 過，Vitest 4.1.4 兩目錄 498 過（含入口），工作流守門 4 過，各套 0 敗、0 略過。TypeScript 5.9.3、lint、格式、trailers 與 diff 皆退出 0                                              | `c5de51d50/results.log` 與分項紀錄。同 SHA Gemini 獨審、完整 CI 及合併由候選流程追蹤                                                                   |

重現用下列命令。其餘回歸沿用下方 DEV-11 命令區塊自第二個 `timeout` 起的檢查，保留此處的 `base`。

```sh
D=tests/unit/voice-audio-report
R=tests/unit/voice-release-evidence
base=b2b1e65dd9be7d08d22cf2b8c027d83d96d2e996
timeout 60 node_modules/.bin/vitest run "$D/refreeze-review.test.ts" -t fixed-history --maxWorkers=1
```

### DEV-11 交付核對

首次交審。起始 `origin/dev` 為 `a16316f1ea3149898feb359a96a7edc73d48cd65`。兩個目錄分別與 #4182 `3accb446bfee18e5678f9ad5cdc938701cab4cd9`、#4168 `5d5b8a8e4ba3c7856f51903d0865d83ec8644f7a` 相同。沿用正式核對器，未套用舊草稿。下表對應 [入口測試](./refreeze-review.test.ts)、[分組測試](./scope-consistency.test.ts) 與程式版 `1aea3bbea975b4b8787f164f8177f2a1a56aacde`。機器證據在本卡工作樹 `.local/VOICE-E2E-REPORT-001-DEV-11/`，候選完整 SHA 由 handoff 記錄，各版結果在短 SHA 子目錄。

| 驗收情境                     | 依據與實際結果                                                                                                                                                                                                           | 證據及限制                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| 固定凍結與音訊，只換發布快照 | `runRefreezeReview` 呼叫兩個正式讀取器。重現版 `c764b86d7d4b89f151fddc9c0c11377a032e0a09` 兩例均缺診斷。修正後 L03 從失敗、通過變成只剩通過，顯示次數與歷史差異。B04 換 profile 顯示雙向缺組。兩例保留原版本判決與 86 案 | 基準見 `baseline.log`。`repro.log` 退出 1，2 敗、13 未選。修正後 `entry3.log` 退出 0，27 過。快照、WAV 和收據為合成資料 |
| 身分、順序與缺件             | `runCoverage` 限定欄位，`compareGroup` 分辨同狀態不同 run、次序、最新判決與時間。缺件、重複、過期收據及無法唯一綁定時保留未知與原判決                                                                                    | 同上。正式入口測試含拒收與 CLI。缺雜湊、重複分組及單鍵變化另以投影層測試核對                                            |
| 獨立路徑與驗收界線           | R01 無音訊歷史時，非 SIP 的 D2 仍核實。A07、A08 保留 D4。發布端未執行與音訊正式狀態並列，不回顯受控資料                                                                                                                  | 同上。未執行真通話、真人評審、部署、外部驗收或簽核，不寫帳本                                                            |
| 限時回歸及交審               | Node 22.23.2 音訊 246 過，Vitest 4.1.4 兩目錄 481 過，工作流守門 4 過，均 0 敗、0 略過。TypeScript 5.9.3、lint、格式、trailers 與差異檢查退出 0                                                                          | `1aea3bbea/results.log` 與同目錄分項紀錄。Gemini 同 SHA 獨審、完整 CI 與合併 dev 由候選流程追蹤                         |

```sh
D=tests/unit/voice-audio-report
R=tests/unit/voice-release-evidence
base=a16316f1ea3149898feb359a96a7edc73d48cd65
timeout 60 node_modules/.bin/vitest run "$D/refreeze-review.test.ts" -t 'fixed-freeze' --maxWorkers=1
timeout 60 node_modules/.bin/vitest run "$D"/*.test.ts --maxWorkers=1
timeout 90 node --test "$D"/*.test.mjs tests/e2e/voice-audio/evidence/evidence.test.mjs tests/e2e/voice-audio/ci/upload-summary.test.mjs tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 180 node_modules/.bin/vitest run "$D"/*.test.ts "$R" --maxWorkers=1
timeout 60 python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py
timeout 90 node_modules/.bin/tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --resolveJsonModule --esModuleInterop --strict --skipLibCheck --noUncheckedIndexedAccess --exactOptionalPropertyTypes --isolatedModules --types node "$D"/*.ts "$R"/*.ts
timeout 60 node_modules/.bin/eslint --max-warnings=0 "$D"/*.ts "$R/run-coverage.ts"
timeout 30 node_modules/.bin/prettier --check "$D"/*.ts "$R/run-coverage.ts" "$D/README.md"
timeout 15 python3 -B tools/ci/git/check_commit_trailers.py --base "$base" --head HEAD
git diff --check "$base" HEAD
```

### DEV-10 交付核對

本次 fetch 的 `origin/dev` 為 `cc65d9ce6be134159b83718cfbc42700289e25aa`，音訊報告與 #4176（`40f4d4fcc92708df896be0dd06c7ad7f755a3a85`）相同。指定工作樹起始乾淨，無未提交的 reconcile 草稿。比對原專用分支留存的草稿 `24d381983`（與 `dd5b3ac8f` 同 blob）、#4024 與 #4176，舊版 `withRetestVerification(history, requiresD2Report)` 已由現行分組索引、歸屬和成品核驗取代。本卡只讀現行結果，未覆蓋核對器或發布工具。

首次交審。下表以 [refreeze-review.test.ts](./refreeze-review.test.ts) 和程式版 `e7add83366fd1db7fae18d5173a4aad1fd2073e3` 為準。機器證據在本卡工作樹 `.local/VOICE-E2E-REPORT-001-DEV-10/`，同版重跑結果見候選短 SHA 子目錄的 `results.log`，完整 SHA 由 handoff 記錄。

| 觸發與驗收           | 正式依據與實際結果                                                                                                                                                             | 證據及限制                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| 只換凍結 SHA         | 基準 `buildRetestIndex`、`matchRetestEvidence` 對固定集合都配對一組。新入口取同一份兩案實體快照，只替換發布 merge 及帳本對應 SHA，有效版退出 0，未登錄版退出 1，原報告逐欄一致 | `draft.log`、`repro.mjs`、`baseline.log`、`repro-test.log`，重現版 `6bd968b20`。合成收據、觀測、WAV、評審及帳本，正式驗證函式未替換 |
| 修復與版本           | `readFreeze`、`review` 保留已取代組，拒絕 PR head 借用、舊版、自身、未知起點、錯任務、錯歸屬及跨 profile／scope。多組只有當前組符合                                            | `entry2.log` 13 過，含 CLI。建構初版多列未引用的 checkpoint，讀取器拒絕，修正合成輸入後通過                                         |
| 分母、缺件、人工判定 | 省略凍結、帳本不合、私有檔缺失及空索引各自保留報告與原因。與 `runReport` 深比較，未授予實測或正式驗收                                                                          | 同上。未執行 hosted、通話、真人評審或 86 案獨立驗收                                                                                 |
| 限時回歸與交審       | Node 22.23.2 音訊 246 過，Vitest 發布與新入口 467 過（含上述 13 項），工作流守門 4 過。各套 0 敗、0 略過。型別、lint、格式、trailers、差異檢查均退出 0                         | `e7add8336/results.log` 及同目錄分項紀錄。Pi 同 SHA 獨審、完整 CI 與合併由候選流程追蹤                                              |

```sh
D=tests/unit/voice-audio-report
E=.local/VOICE-E2E-REPORT-001-DEV-10
timeout 15s node "$E/repro.mjs"
timeout 60s node_modules/.bin/vitest run "$D/refreeze-review.test.ts" --maxWorkers=1
timeout 90s node --test "$D"/*.test.mjs tests/e2e/voice-audio/evidence/evidence.test.mjs tests/e2e/voice-audio/ci/upload-summary.test.mjs tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 180s node_modules/.bin/vitest run "$D/refreeze-review.test.ts" tests/unit/voice-release-evidence --maxWorkers=1
timeout 60s python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py
timeout 90s node_modules/.bin/tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --resolveJsonModule --esModuleInterop --strict --skipLibCheck --noUncheckedIndexedAccess --exactOptionalPropertyTypes --isolatedModules --types node "$D"/refreeze-review*.ts
timeout 60s node_modules/.bin/eslint --max-warnings=0 "$D"/refreeze-review*.ts
timeout 30s node_modules/.bin/prettier --check "$D"/refreeze-review*.ts "$D/README.md"
base=cc65d9ce6be134159b83718cfbc42700289e25aa
timeout 15s python3 -B tools/ci/git/check_commit_trailers.py --base "$base" --head HEAD
git diff --check "$base" HEAD
```
