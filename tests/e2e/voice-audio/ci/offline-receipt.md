# 離線 runner 收據與來源核對

`VOICE-E2E-CI-001-DEV-4` 從 `origin/dev` 的 `2ef6630d6036fcf5d6318ef57a92b0bcb43c2b2d` 開發。依 [C16](https://github.com/ajoe734/drts-fleet-platform/blob/ffbef55066ee3f6a3568df140df697515ee1a726/docs/03-runbooks/project-supervisor-continuation-20261216.md#c16) 接回原卡 `VOICE-E2E-CI-001` 的 D1 離線階段。

基準中 [#4062](https://github.com/ajoe734/drts-fleet-platform/pull/4062) 的 [offline-results.mjs](offline-results.mjs) 轉換三種 runner，[discovery.mjs](discovery.mjs) 核對計畫與逐案報告，[hosted-plan.mjs](hosted-plan.mjs) 在執行前核對候選及 checkout。[evidence v2](../evidence/format.mjs) 與 [store](../evidence/store.mjs) 提供編碼及內容驗證。查過這些函式的呼叫端與工作流範例，尚無入口在執行後把報告、實際 checkout、版本及保存的 artifact 綁在一起。

## COMPOSE 接回方式

由 [COMPOSE](../compose/README.md) 控制收集與執行。以下為記憶體介面，兩個函式都不啟動 runner、不取用 URI、不寫檔。任一例外或 `offlinePassed !== true` 都須擋下並保留失敗證據。

1. 控制端獨立鎖定 PR head 的完整非零 SHA，量測乾淨 checkout 的 HEAD，並獨立量測三個元件來源版本（皆為 40 位小寫十六進位非零 commit SHA），分別保存為 `candidateSha`、`checkoutSha`、`workerSha`、`apiSha`、`schemaSha`。五者必須齊備且一致。禁止由 `candidateSha` 或 `checkoutSha` 自動補齊未知實測值。PR merge ref 另記。依 [discovery 接線](README.md) 從候選樹取得完整 `trackedFiles`，由交付紀錄提供 `missingModules`。
2. 在執行前用 [#4062 的三個 collect 函式](offline-results.md) 取得 `collectedTests`。Node 使用註冊樹及絕對檔案路徑，Vitest 使用 `ctx.collect()`，Python 使用 `TestLoader`。保存鎖定且核實的收集版本 `collectionVersions`，每份版本資料都需有 `{ node, vitest, python }` 三個非空字串。以下計畫摘要、收集資料及完整檔案樹一併保存在執行端無法改寫的位置。

```js
import { buildOfflinePlan, discoverOfflineFiles } from "./ci/discovery.mjs";
import {
  encodeOfflineReceipt,
  verifyOfflineReceipt,
} from "./ci/offline-receipt.mjs";
import { artifactRef, digestBytes } from "./evidence/format.mjs";

const { planSha256 } = buildOfflinePlan({
  candidateSha,
  files: discoverOfflineFiles(trackedFiles),
  tests: collectedTests,
  missingModules,
});
```

3. 獨立執行後由控制端量測 `executionVersions` 與三個元件來源版本（`workerSha`、`apiSha`、`schemaSha`），從程序終態取得整體 `status`。趁 Vitest 原生方法仍可呼叫時轉換結果。Node 的 `files` 是交給該次 runner 的 repo 相對路徑，`cwd` 是解析基準。兩個 `options` 都可傳既有的 `processOutcomeFor`。Python 每檔一列，`testIds` 沿用預收集值，`outcome.successes` 來自 `addSuccess`，`processOutcome` 必填。保留所有重複及失敗項。已移除忽略元件版本的舊編碼路徑；缺少或格式不符的 `metadata` 欄位（含 `workerSha`、`apiSha`、`schemaSha`、`candidateSha`、`checkoutSha`、全零 SHA 及未知欄位）一律拋出 `EvidenceError`。

```js
const original = encodeOfflineReceipt(
  {
    candidateSha,
    checkoutSha,
    workerSha,
    apiSha,
    schemaSha,
    planSha256,
    versions: executionVersions,
    status,
  },
  {
    node: { events, files: nodeFiles, options: { cwd } },
    vitest: { modules: executedModules },
    python: pythonRuns, // [{ file, testIds, outcome, processOutcome }, ...]
  },
);
const artifact = artifactRef(digestBytes(original));
```

4. 受控採集端在產生原件時固定 `artifact`，隨同上述控制資料在獨立紀錄保存。稍後核對時只傳入該紀錄及取回的原始 `Buffer` 或 `Uint8Array`。不可從待驗檔重建引用、從報告或候選自動回填元件版本欄位或另傳已解碼的報告。

```js
const result = verifyOfflineReceipt(
  {
    candidateSha,
    checkoutSha,
    workerSha,
    apiSha,
    schemaSha,
    trackedFiles,
    collectedTests,
    missingModules,
    planSha256,
    collectionVersions,
    executionVersions,
    artifact,
  },
  retrievedBytes,
);
```

[offline-receipt.mjs](offline-receipt.mjs) 用 `discoverOfflineFiles` 與 `buildOfflinePlan` 重建預期分母並比對原摘要。用 `verifyArtifactBytes` 重算同一份快照的 SHA-256，僅解碼這份快照，要求完全符合 `manifestBytes({ checkoutSha, workerSha, apiSha, schemaSha, versions, report })`。先核對候選、checkout 與 `control`/`receipt` 兩端的 `workerSha`、`apiSha`、`schemaSha`（各自非零且等於候選與 checkout），再逐一用 `assertRunnerVersion` 比對收集、實跑和收據版本。任一來源版本缺漏、全零、錯版或交換都在計分前拋出 `EvidenceError`。雜湊只能確認保存後的內容一致，控制端（正式量測入口屬 COMPOSE 既有負責人）仍須確保原始量測、執行器和保存紀錄可信；缺證期間維持拒絕。

`verifyOfflineReport` 是唯一逐案判定。回傳保留 `expected`、`executed`、`passed`、`failed`、`skipped`、`cancelled`、`issues` 與 `missing`。另列 `notFound = missing.tests.length`，`observed` 保留原始轉換列供追查，包含未得分的重複項、todo 及錯版列。不得從這些列另算通過數。候選或計畫不符的報告整份不計分。來源缺失、內容受損或無法建計畫時拋錯，沒有可計分的收據。

## 驗證紀錄

程式與測試版本 `e4be2c658487043d5719f40061784323e9a0f251`。Node v22.23.2，[收據測試](offline-receipt.test.mjs) 只模擬 runner 邊界及控制資料，直接使用正式轉換、計畫、摘要及核對函式。既有 offline-results 回歸另含實際離線 runner fixture。從 repo 根目錄重跑以下命令。

```sh
ci=tests/e2e/voice-audio/ci
timeout 20s node --test "$ci/offline-receipt.test.mjs"
timeout 90s node --test "$ci"/{discovery,offline-results,offline-receipt,hosted-plan}.test.mjs
timeout 10s node --check "$ci/offline-receipt.mjs"
timeout 10s node --check "$ci/offline-receipt.test.mjs"
timeout 30s pnpm exec eslint --max-warnings=0 "$ci"/offline-receipt*.mjs
timeout 20s pnpm exec prettier --check "$ci"/offline-receipt*
git diff --check 2ef6630d6036fcf5d6318ef57a92b0bcb43c2b2d
```

機器證據在本工作樹 `.local/VOICE-E2E-CI-001-DEV-4/`。最終候選、PR 與同版複驗紀錄由 handoff 指定。

| 驗收與觸發情境             | 依據及舊版重現                                                                                                                                                                                  | 本版結果與證據                                                                        | 邊界                                              |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------- |
| checkout 或內容被換        | 基線以 `timeout 15s node --input-type=module` 將 Python 一案送入 `verifyOfflineReport`。換 HEAD 或在 JSON 尾加空格仍 1/1。退出 0，見 `baseline.log`                                             | 收據測試 2、11 擋下兩例及同案改序後的合法 JSON                                        | 離線 bytes                                        |
| 來源、版本與計畫           | 基線無收據入口。測試 3–7 逐一刪除控制欄位，替換版本、候選、計畫、預收集列或缺件，測試重複 JSON 鍵                                                                                               | 來源證據缺失、錯版或內容不符均無法通過，報告 SHA 或計畫錯誤計 0 案通過                | 控制端負責保管                                    |
| 漏檔、重複、略過及原生身分 | 測試 1、8–10 經三個 `map*Results`，同名 Vitest 保留兩個 ID，Python 保留套件路徑，缺件保留 SCENARIO                                                                                              | 混合例固定 5 案，未發現 1、略過 1、失敗 1、通過 2。重複項不給分，程序及檔案失敗均擋下 | 合成案例                                          |
| Python 誤標成 Node 檔案    | 中間版 `c8fae2b797f0b16b9180fad331cb3465ba98b798` 在預收集加 Node 的 Sample → test_a，另以 Python 的 Sample.test_a 補該檔，合併後誤判通過。限時 20s 重現退出 1，見 `c8fae2b79/wrong-runner.tap` | `fromRunner` 在合併前核對副檔名，測試 12 拒絕                                         | 採集端編碼時核對                                  |
| 離線回歸與接回             | 上述命令，單測 12 過，四套合計 80 過、0 敗、0 略過、0 取消。見 `e4be2c658/regression.tap`                                                                                                       | 測試、語法、ESLint、Prettier 及差異檢查均退出 0                                       | Gemini 同 SHA 獨審、必要 CI 及 dev 合併待流程收錄 |

`offlinePassed` 只涵蓋離線計畫。缺少模組不會轉成略過或補算完整覆蓋。本卡未接工作流、未啟動服務、未跑 hosted 或外部驗收。合併後由原卡接回 COMPOSE 與 SCENARIO，另完成正式驗收。這些單元結果不計入 UI、真通話、86 案或 D2 通過數。

### Gemini 退修紀錄（PR [#4098](https://github.com/ajoe734/drts-fleet-platform/pull/4098)）

[Commit trailers](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50591100003/job/156105013776) 在舊候選 `54947c995103748c70a8a79a5f1a9f98eeaf28b4` 失敗。`tools/ci/git/check_commit_trailers.py` 的 `commits_in_range` 逐筆檢查非合併提交，`SUBJECT_RE` 拒絕末筆的 `test(...)` 標題。在原分支追加提交仍會檢查到這一筆。

保留原分支及 PR，從同一父提交 `e4be2c658487043d5719f40061784323e9a0f251` 在 `codex/voice-e2e-ci-001-dev-4-trailer-repair` 重新提交文件。改用任務編號開頭的標題並保留三個 trailers。修正版 `4b34f9b049f40644f125abd9cb86c1e6a1c54f6f` 與舊候選的 Git tree 相同，後續只補本節紀錄。

| 驗證項目   | 命令及結果                                                                                                                                                           | 證據                                                |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 提交格式   | Python 3.12.3 執行 `timeout 15s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD`，舊候選退出 1，父提交 3 筆、修正版 4 筆均退出 0         | `old.log`、`repaired.log`                           |
| 內容及回歸 | `git diff --exit-code 54947c995103 4b34f9b049f4` 退出 0。上列限時命令重跑收據 12/12、四套合計 80/80，0 敗、0 略過、0 取消。語法、ESLint、Prettier 及差異檢查均退出 0 | `4b34f9b049f4/{unit.tap,regression.tap,checks.log}` |
| 倉庫檢查   | `timeout 30s node tools/ci/check-repo-classification.mjs` 及 `timeout 30s python3 tools/ci/check_spec_source_archive.py` 均退出 0                                    | `4b34f9b049f4/{classification.log,archive.log}`     |

本輪證據相對於主工作區的 `.local/VOICE-E2E-CI-001-DEV-4/trailer-repair/`。含本節的交審版本另以 SHA 前 12 碼分目錄保存完整複驗結果。最終 SHA 及替代 PR 見 handoff，仍須由 Gemini 獨審並核對同版 CI 與 dev 合併結果。

## VOICE-E2E-CI-001-DEV-18 元件來源版本綁定

`VOICE-E2E-CI-001-DEV-18` 基於 `origin/dev` `c0ed3bc80c2103e7fc8c7183dc0ead32c7fa4e0b`（PR [#4205](https://github.com/ajoe734/drts-fleet-platform/pull/4205) 合併提交）開發，依 [C16](../../../../docs/03-runbooks/project-supervisor-continuation-20261220.md#c16)（`ba38f088d0754113bc508a45f8beb064e0925537`）補齊離線收據的 `workerSha`、`apiSha`、`schemaSha` 來源版本綁定與跨版本拒絕回歸。母卡 `VOICE-E2E-CI-001` 保留原交付與外部驗收，未修改原卡或其候選。

程式與測試提交版為 `b9abff93610817023c2abac3e7e40418f55a1442`（Node `v22.23.2`）。已盤點全部 `encodeOfflineReceipt` / `verifyOfflineReceipt` 呼叫端並一次更新，無忽略欄位的相容路徑：[offline-receipt.mjs](offline-receipt.mjs)、[offline-receipt.test.mjs](offline-receipt.test.mjs)、[offline-component-revisions.test.mjs](offline-component-revisions.test.mjs)、[discovery-paths.test.mjs](discovery-paths.test.mjs)、[node-terminal-accounting.test.mjs](node-terminal-accounting.test.mjs)、[python-identity-boundary.test.mjs](python-identity-boundary.test.mjs)、[todo-accounting.test.mjs](todo-accounting.test.mjs)、[vitest-identity-boundary.test.mjs](vitest-identity-boundary.test.mjs)。

```sh
ci=tests/e2e/voice-audio/ci
timeout 15s node .local/VOICE-E2E-CI-001-DEV-18/probe.mjs
timeout 30s node --test "$ci/offline-component-revisions.test.mjs"
timeout 60s node --test "$ci"/{offline-receipt,offline-component-revisions,discovery-paths,python-identity-boundary,todo-accounting,vitest-identity-boundary}.test.mjs
timeout 120s node --test "$ci"/*.test.mjs
timeout 15s node --check "$ci/offline-receipt.mjs" "$ci/offline-receipt.test.mjs" "$ci/offline-component-revisions.test.mjs" "$ci/discovery-paths.test.mjs" "$ci/node-terminal-accounting.test.mjs" "$ci/python-identity-boundary.test.mjs" "$ci/todo-accounting.test.mjs" "$ci/vitest-identity-boundary.test.mjs"
timeout 30s pnpm exec eslint --max-warnings=0 "$ci/offline-receipt.mjs" "$ci/offline-receipt.test.mjs" "$ci/offline-component-revisions.test.mjs" "$ci/discovery-paths.test.mjs" "$ci/node-terminal-accounting.test.mjs" "$ci/python-identity-boundary.test.mjs" "$ci/todo-accounting.test.mjs" "$ci/vitest-identity-boundary.test.mjs"
timeout 20s pnpm exec prettier --check "$ci/offline-receipt.mjs" "$ci/offline-receipt.test.mjs" "$ci/offline-receipt.md" "$ci/offline-component-revisions.test.mjs" "$ci/discovery-paths.test.mjs" "$ci/node-terminal-accounting.test.mjs" "$ci/python-identity-boundary.test.mjs" "$ci/todo-accounting.test.mjs" "$ci/vitest-identity-boundary.test.mjs"
```

機器證據存於本工作樹 `.local/VOICE-E2E-CI-001-DEV-18/`（含 `baseline.json`、`after-probe.json`、`b9abff936108/probe.json` 及最終候選 SHA 分目錄驗證摘要）。

| Finding／驗收項                            | 原始碼依據與修改位置                                                                                                                                                                              | 舊版重現 → 修正版結果                                                                                                                                                                                                    | 命令、退出碼、執行版本與證據位置                                                                                                          | 未驗項與具體限制                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 三個元件 SHA 未納入收據與 artifact 雜湊    | `offline-receipt.mjs`：`encodeMetadataShape`、`controlShape`、`receiptShape`、`encodeOfflineReceipt`、`verifyOfflineReceipt`                                                                      | `c0ed3bc80` 探針 `sameBytes=true`、兩份收據 SHA-256 皆為 `68a61a3edf...` 且 `offlinePassed=true`；修正後 `sameBytes=false`（`ddb9178410...` vs `7dad5bf2b3...`），僅同候選通過 5/5，錯版於計分前拋出 `EvidenceError`     | `probe.mjs` 前後退出 0，Node `v22.23.2`；`.local/VOICE-E2E-CI-001-DEV-18/{baseline.json,after-probe.json}`                                | 正式執行期量測入口屬 COMPOSE 既有負責人，缺證維持拒絕 |
| 缺值、全零、錯版、交換來源與重複鍵         | `offline-component-revisions.test.mjs`；`verifyOfflineReceipt` 核對 `control.<field>` 與 `receipt.<field>`                                                                                        | 同候選正例（含前導零非零 SHA）通過 5/5；逐欄缺值、畸形、全零、錯版、交換來源與重複 JSON 鍵均拒絕（`invalid_format`/`zero_component_sha`/`component_revision_mismatch`/`checkout_mismatch`/`noncanonical_manifest_file`） | `offline-component-revisions.test.mjs` 6/6、`offline-receipt` 等六檔 45/45（均退出 0、0 skip）                                            | 離線邊界模擬，未啟動服務或執行 hosted 工作            |
| 移除舊編碼路徑與全部呼叫端同步             | 搜尋全部呼叫端後更新 6 支既有測試檔與 `offline-receipt.md`；無相容預設值                                                                                                                          | 舊版 `legacyEncodeError=null`；修正後舊 5 鍵 `metadata` 與缺欄位舊收據均拋 `invalid_format`，未知欄位拋 `unknown_field`                                                                                                  | `probe.mjs`（`metadata.workerSha: invalid_format`）與全部 8 支受影響測試檔、`node --check`、`eslint --max-warnings=0`、`prettier --check` | 未改 COMPOSE、workflow 或母卡候選                     |
| 保留 Node/Vitest/Python 逐案判定與離線回歸 | `offline-receipt.test.mjs`、`discovery-paths.test.mjs`、`node-terminal-accounting.test.mjs`、`python-identity-boundary.test.mjs`、`todo-accounting.test.mjs`、`vitest-identity-boundary.test.mjs` | 既有 mixed 5 案（`notFound=1`、`skipped=1`、`failed=1`、`passed=2`）與 `todo`、`node-terminal`、Python/Vitest 邊界完整保留；若該混合收據任一元件 SHA 漂移則於計分前拋錯                                                  | `timeout 120s node --test "$ci"/*.test.mjs` 224/224 pass（0 fail、0 cancelled、0 skipped、0 todo、退出 0）                                | 不計入 D2、真通話、UI 或 86 案驗收通過數              |
| 同候選獨審、必要 CI 與合併交回母卡         | 本卡 9 個 `write_scopes` 檔案；最終候選 SHA 與 PR 見 handoff                                                                                                                                      | 實作與離線回歸已完成                                                                                                                                                                                                     | 最終候選 SHA 同版檢查結果保存於 `.local/VOICE-E2E-CI-001-DEV-18/<final-sha-12>/`                                                          | 待 Codex2 同 SHA 獨審、必要 hosted CI 與 `dev` 合併   |

母卡 `VOICE-E2E-CI-001` 接回位置：由 COMPOSE（`tests/e2e/voice-audio/compose/`）既有負責人於 D1 離線階段呼叫 `encodeOfflineReceipt` 與 `verifyOfflineReceipt`，獨立提供並保管 `workerSha`、`apiSha`、`schemaSha` 實測值與控制紀錄。本卡不代行 COMPOSE 接線、hosted 執行或母卡外部驗收。
