# 離線返回音訊與停用返回的成對驗證

`VOICE-E2E-CI-001-DEV-6` 的基線是 fetch 後的 `origin/dev` `3a701de20cfb05e98658d119148098c953b7c217`，已含 [#4110](https://github.com/ajoe734/drts-fleet-platform/pull/4110)（`063fd7266`）。沿用[隔離 PostGIS 收據](postgis-receipt.md)的做法，由控制端獨立固定來源與檔案摘要。本卡交付[同步核對函式](media-receipt.mjs)與[離線單測](media-receipt.test.mjs)。合併後將候選、獨審、CI 和 dev 合併紀錄交回 `VOICE-E2E-CI-001`。原卡保留實際 hosted 驗收。

## COMPOSE 接回位置

只有 `VOICE-E2E-COMPOSE-001` 接共用入口與實際 workflow。依[執行提案](hosted-plan.md)，保留[範例](hosted-workflow.yml.example)的受保護手動選擇、`media_only_deterministic` 條件與 10 分鐘時限。以以下流程取代 `jobs.media` 的 `Require offline media adapter` 整個佔位步驟。接妥前保留 `exit 1`。

1. 從核實的來源 repo、workflow 與事件鎖定候選、run ID 及 attempt。在乾淨 checkout 量測 `git rev-parse HEAD`，並由控制端獨立鎖定且實測三個元件版本 `workerSha`、`apiSha`、`schemaSha`。以選定 SHA 和獨立控制值呼叫 [preflightHostedPlan](hosted-plan.mjs)。選擇失敗或非指定 profile 即停止。五個版本識別（`candidateSha`、`checkoutSha`、`workerSha`、`apiSha`、`schemaSha`）必須全部為相同且非零的小寫 40 hex。禁止由 `candidateSha`／`checkoutSha` 自動填補未觀測元件版本，禁止由套件或檔案 SHA-256 推定 Git SHA，且不保留缺少三個元件 SHA 的舊四欄相容旁路。兩個執行識別值採無前導零的正十進位字串。重跑要重新固定整對，不能沿用舊 attempt 的成功項。
2. 在無外連環境只使用受控的合成素材。先固定正例兩個方向各自預期的完整 WAV 及負例的獨立 runner 紀錄。從該次來源的可信採集流程保存兩份收據原始檔的 SHA-256 與角色歸屬，並確認兩份收據皆嵌入相同的五個非零 SHA 與兩個執行識別值。四個引用都用 [artifactRef](../evidence/format.mjs) 建立。不得用待驗下載重建控制值、用封存檔摘要代替檔案摘要，或用消費端 run 代替來源。函式不查 GitHub，也無法從檔案本身證明來源或合成素材的真實性。
3. 控制端核實來源完成狀態，傳入每筆觀測的 `{ kind, conclusion, bytes }`，包含重複、失敗及略過項。不可先按名稱覆寫、只挑成功項或把 log 文字當成 conclusion。獨立保留上游失敗，驗證例外或 `mediaPassed !== true` 也令步驟失敗。只輸出去識別診斷，原始檔、封包、路徑、日誌與 runner 紀錄留在私有區。

**COMPOSE 接線缺件**：現行 [hosted-workflow.yml.example](hosted-workflow.yml.example) 的 `jobs.media` 仍為佔位 `exit 1`，尚未接上獨立量測並證明 `checkoutSha`、`workerSha`、`apiSha`、`schemaSha` 的生產端採集器。來源生產端無法提供這五項非零同版證據時，`verifyMediaReceipt` 一律拒絕（`invalid_format`／`candidate_mismatch`／`receipt_mismatch`），`jobs.media` 須維持阻擋（`exit 1`）。

```js
import { verifyMediaReceipt } from "./ci/media-receipt.mjs";

const result = verifyMediaReceipt(
  {
    candidateSha: lockedSha,
    checkoutSha: measuredHead,
    workerSha: measuredWorkerSha,
    apiSha: measuredApiSha,
    schemaSha: measuredSchemaSha,
    workflowRunId: sourceRunId,
    workflowRunAttempt: sourceAttempt,
    returnAudio: {
      artifact: registeredReturnRef,
      callerWav: expectedCallerRef,
      calleeWav: expectedReturnRef,
    },
    noReturn: {
      artifact: registeredSuppressionRef,
      directory: privateSyntheticDirectory,
      runner: frozenRunner,
    },
  },
  observations,
);
if (result.mediaPassed !== true) throw new Error("media_pair_failed");
```

## 收據與判決

兩份檔案都以 [manifestBytes](../evidence/format.mjs) 寫入，`identity` 含七個身分欄位（`candidateSha`、`checkoutSha`、`workerSha`、`apiSha`、`schemaSha`、`workflowRunId`、`workflowRunAttempt`）。傳入原始 Buffer 或 Uint8Array。[verifyArtifactBytes](../evidence/store.mjs) 核對快照，再逐位元組比對固定身分與內容重建的標準格式，含末尾 LF。重複鍵、缺漏或錯版元件 SHA、增添自報結果、調換角色或錯輪次都不能通過。

- **返回正例**用 `manifestBytes({ ...identity, kind: "returnAudio", packets })`。依到達順序合併 [PCMU 雙向軌跡](../rtp/README.md)，每包只含 `direction`（caller 或 callee）、`ssrc`、`payloadType`、`sequenceNumber`、`timestamp`、整數 `arrivalMs` 和 160 個 0–255 整數的 `payload`。此乾淨合成診斷上限 2,000 包，等於兩向各 20 秒的 20 ms 幀。`verifyReturn` 先以 `capture` 驗證全部 JSON 封包，再以原陣列重建 `manifestBytes` 比對快照。兩者都通過才依到達順序建立 `rtpPackets`，每包只用一次 `Uint8Array.from` 轉換 payload，保留其他欄位。先將這批封包按方向篩選，用 `analyzeTrackPackets` 排除缺包、重複及重排，避免重建時填補大段空白。再將同一批完整封包交給 [analyzeBidirectionalCall](../rtp/track-analysis.mjs) 核對兩軌、SSRC、時序及非靜音。兩軌 PCM 不得相同，重建 WAV 須分別符合預定方向的摘要。
- **停用返回負例**用 `manifestBytes({ ...identity, kind: "noReturn", runner })`。逐字節核對控制端的 [runner 紀錄及九份檔案契約](../sip-ua-preflight/README.md#既有產物與缺件)。依 [verifyNoReturnEvidence](../sip-ua-preflight/no-return-evidence.mjs) 從控制端指定的獨占、無連結絕對目錄重讀檔案。核對抑制參數、程序狀態、捕獲計數、清場、輸入與 ingress WAV、PCAP 的去程標記及完整等待。回程可無封包或只有數位靜音。僅有逾時日誌不足。測試的 runner、封包與所有檔案皆為合成資料。

`returnAudio.status` 和 `noReturn.status` 各自報告。無觀測或成功項缺 bytes 記 `not_found`，明確略過記 `skipped`。重複項、非成功結論、缺控制證據或核驗失敗記 `failed`。共用來源無效或未知角色時兩項皆失敗。只有唯一的 `success` 項通過內容驗證才記 `passed`，並附該檔摘要。兩者都通過才有 `mediaPassed: true`。所有結果固定 `profile: "media_only_deterministic"`、`liveAuthorized: false`、`livePasses: 0`，依[驗收矩陣](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)只計診斷。

## DEV-6 重現與交審證據

基線在 `sip-ua-preflight/` 用 `timeout 15s node --input-type=module`，取同版 `no-return-evidence.test.mjs` 前 239 行的合成 fixture，將 runner 的 candidate_sha 換為基線。正例以 `payload(450)` 和 `payload(950)` 各一包、相異 SSRC 呼叫雙向分析，負例呼叫 `verifyNoReturnEvidence`。再移除 callee，並用 `trace(true)` 將第一個反向幀換為有聲後重新封存。單項分別拋出 `empty_track:callee` 和 `Return audio on wire`。相同 SHA 的手動 media 預檢前後皆為 `ok: true`，沒有成對判決。探針退出 0，見工作樹 `.local/VOICE-E2E-CI-001-DEV-6/baseline.log`。

程式與測試版本 `9e2063bcf3c811536ffc7d2b44b3d60e62c08111`。在 repo 根目錄用 Bash、Node v22.23.2、Python 3.12.3 執行。證據位於上述目錄下的 `9e2063bcf3c8/`。含文件的候選複驗按 SHA 前 12 碼另存，完整 SHA 及 PR 見本卡 handoff。

```bash
voice=tests/e2e/voice-audio
ci=$voice/ci
base=3a701de20cfb05e98658d119148098c953b7c217
timeout 20s node --test "$ci/media-receipt.test.mjs"
timeout 90s node --test "$ci"/{discovery,hosted-plan,offline-receipt,postgis-receipt,media-receipt}.test.mjs "$voice"/{rtp/track-analysis,rtp/track-evidence,sip-ua-preflight/no-return-evidence,evidence/evidence}.test.mjs
timeout 60s python3 -B -m unittest -v tools/ci/test_voice_audio_pr_checks.py
timeout 10s node --check "$ci/media-receipt.mjs"
timeout 10s node --check "$ci/media-receipt.test.mjs"
timeout 40s node_modules/.bin/eslint --max-warnings=0 "$ci"/media-receipt*.mjs
timeout 25s node_modules/.bin/prettier --check "$ci"/media-receipt*
timeout 15s python3 tools/ci/git/check_commit_trailers.py --base "$base" --head HEAD
timeout 10s git diff --check "$base" HEAD
```

| 驗收與觸發情境              | 基線依據與本版行為                                                                                     | 限時驗證與證據                                                                                                                    | 未驗範圍                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 雙向及停用返回、live 零計數 | 上述兩份軌跡原先只有單項結果。`verifyReturn`、`verifySuppression` 成對通過才給媒體診斷，負例有聲即失敗 | `unit.tap` 1–3、12–13，含正例缺軌、靜音、複製和錯向                                                                               | 無 SIP、PBX 或 provider                                       |
| 版本、來源與各檔完整性      | 預檢只鎖候選與 checkout。`diagnose` 加上個別摘要及內嵌來源核對，重算摘要仍拒絕舊 attempt 和換件        | `unit.tap` 6–11、14                                                                                                               | 來源與下載邊界用合成資料                                      |
| 缺件、略過、失敗與重複      | 範例尚無成對彙整。`verifyMediaReceipt` 保留個別狀態，拒絕重複替代                                      | `unit.tap` 4–5、14，全套 14 過，退出 0                                                                                            | 未執行 hosted job                                             |
| COMPOSE 接回及回歸          | 保留 media 佔位失敗，接回契約見上節                                                                    | `regression.tap` 含本套共 348 過，Python 4 過，均 0 敗、0 略過、退出 0。語法、lint、格式、trailers、diff 退出 0，見 `summary.log` | Gemini 同 SHA 獨審、正式 CI、dev 合併及原卡外部驗收待既有流程 |

## DEV-8 雙向 JSON 封包回歸

`VOICE-E2E-CI-001-DEV-8` 於 2026-12-20 fetch 的 `origin/dev` 為 `5d5e0d6584331d8c5c6843b97050172e40db3846`，與 [DEV-7 的回歸紀錄](upload-summary.md#基線與驗證)同版。原 14 案在該版 4 過、10 敗。正例經 `verifyMediaReceipt → diagnose → verifyReturn → analyzeTrackPackets → prepareTrack` 時，JSON 陣列不符合 [RTP 的 Uint8Array 契約](../rtp/track-analysis.mjs)。程序內的 `node:inspector` 監聽例外，記下 `invalid_payload_bytes`。公開診斷仍是 `invalid_media_evidence`。未替換驗證器或修改 RTP。

測試提交 `8afc61b9adfda5c69a07e51a56bea6e753863f12` 保留基線實作。新增的[邊界測試](media-payload-boundary.test.mjs)每次重算收據摘要，兩個預期 WAV 固定取自原始合成幀。只送正例時，停用返回仍為 `not_found`，整對不得通過。程式與測試修正版為 `c0757ce0a4b280c3459a883da8e127fad20e0d14`。以下使用 Node v22.23.2、Python 3.12.3。機器證據位於工作樹 `.local/voice-e2e-ci-001-dev-8/`，修前紀錄在頂層，修後在 `c0757ce0a4b2/`。含文件的候選以相同 `checks.sh` 複驗，按 SHA 前 12 碼另存，完整 SHA 及 PR 見本卡 handoff。

| 觸發與驗收       | 核對位置與結果                                                                                                                                                                                         | 證據與退出碼                                                                                               | 限制                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| 合法雙向 JSON    | 基線原案 4 過、10 敗。測試提交的邊界案 8 過、1 敗，僅合法雙向遭拒。加強原案後 3 過、11 敗，另揭露重複包未到達 `unclean_track`                                                                          | `baseline.tap`、原案首例 `trace.tap`、`red.tap`、`strengthened.tap` 均退出 1，0 略過                       | 合成收據與音訊                          |
| 原始位元組與轉換 | `verifyReturn` 保留原始比對。0、255 在兩向 WAV 均吻合。-1、256、0.5、數字字串均為 `invalid_integer`，159／161 個樣本與類陣列物件均為 `invalid_list_size`。將 0 改寫為 0.0 仍因 `receipt_mismatch` 被拒 | `boundary.tap` 9 過                                                                                        | 不建立 SIP 連線                         |
| 雙向及停用返回   | 原檔與加強版各 14 過。保留靜音、錯向、換件、停用後實際有聲等斷言。重新固定含多餘空白的收據仍失敗，缺包與重複包明確回報 `unclean_track`                                                                 | `original.tap`、`receipt.tap`                                                                              | 合成 PCAP，零 live 信用                 |
| 收集與相關回歸   | `discoverOfflineFiles` 從本版追蹤檔選出 50 份，兩份媒體測試各一次。discovery 17 過、相關 Node 398 過、Python 4 過。語法、ESLint、Prettier、trailers 與 diff 通過                                       | `files.log`、`discovery.tap`、`related.tap`、`gates.log`、`summary.log`。修後各項退出 0，測試 0 敗、0 略過 | 收集數不代表整套均已執行                |
| 交回母卡         | 由 Codex2 獨審同一候選，GitHub bus 追蹤必要 CI 與 dev 合併。合併後將候選、審查、CI 與合併 SHA 交回 `VOICE-E2E-CI-001`，接回上節 COMPOSE 的 `jobs.media`                                                | 待候選流程記錄                                                                                             | 母卡保留 hosted 與外部驗收，未執行 live |

在各對應版本的 repo 根目錄執行。修前的探針只在程序內記錄拋出例外時的堆疊，移除 `--import` 仍可重現斷言失敗。

```bash
voice=tests/e2e/voice-audio
ci=$voice/ci
ev=.local/voice-e2e-ci-001-dev-8
base=5d5e0d6584331d8c5c6843b97050172e40db3846
# 基線
timeout 60s node --test "$ci/media-receipt.test.mjs"
timeout 30s node --import "./$ev/trace.mjs" --test --test-name-pattern='^verified duplex' "$ci/media-receipt.test.mjs"
# 測試提交
timeout 30s node --import "./$ev/trace.mjs" --test "$ci/media-payload-boundary.test.mjs"
timeout 30s node --test "$ci/media-receipt.test.mjs"
# 修正版
git show "$base:$ci/media-receipt.test.mjs" | (cd "$ci" && timeout 30s node --input-type=module)
timeout 60s node --test "$ci/media-receipt.test.mjs"
timeout 30s node --test "$ci/media-payload-boundary.test.mjs"
timeout 30s node --test "$ci/discovery.test.mjs"
timeout 90s node --test "$ci"/{hosted-plan,offline-receipt,offline-results,postgis-receipt,upload-summary}.test.mjs "$voice"/{rtp/track-analysis,rtp/payload-validation,rtp/track-evidence,sip-ua-preflight/no-return-evidence,evidence/evidence}.test.mjs
timeout 60s python3 -B -m unittest -v tools/ci/test_voice_audio_pr_checks.py
for file in "$ci"/media-*.mjs; do timeout 15s node --check "$file"; done
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$ci"/media-*.mjs
timeout 30s node_modules/.bin/prettier --check "$ci"/media-*.mjs "$ci/media-receipt.md"
timeout 15s python3 -B tools/ci/git/check_commit_trailers.py --base "$base" --head HEAD
timeout 15s git diff --check "$base" HEAD
```

## VOICE-E2E-CI-001-DEV-20 候選與元件版本核對

`VOICE-E2E-CI-001-DEV-20` 對照初始基準 `46feec28824cebae323a78db93ed8ac07428584b`（已含 PR [#4273](https://github.com/ajoe734/drts-fleet-platform/pull/4273) 合併提交 `75b8988a56b5a32d9039ab11c691328f0c04104a`）與快轉後之最新 `origin/dev` `0f6f4a40db48ead20630303c8cc8452e3c63a0df`（兩者於 `tests/e2e/voice-audio/ci/` 無差異）。母卡 `VOICE-E2E-CI-001` 保留原交付與外部驗收，未修改原卡、其候選或工作流。

程式與測試提交版為 `1598913c03a8a7a650c91453c597e29702ad3d64`（Node `v22.23.2`、Python `3.12.3`）。以 `git grep -n -E 'verifyMediaReceipt|verifyPostgisReceipt|media-receipt|postgis-receipt' -- ':!*.md'` 盤點全部非文件呼叫端：[media-receipt.test.mjs](media-receipt.test.mjs)、[media-payload-boundary.test.mjs](media-payload-boundary.test.mjs)、[postgis-receipt.test.mjs](postgis-receipt.test.mjs) 均已同步更新並新增共用回歸 [diagnostic-component-revisions.test.mjs](diagnostic-component-revisions.test.mjs)，無任何接受缺元件 SHA 的舊相容入口殘留。

機器證據位於本工作樹 `.local/VOICE-E2E-CI-001-DEV-20/`（含基線重現、紅燈 `red-diagnostic-component-revisions.tap`、舊測試反例 `after-old-media-test.log`／`after-old-postgis-test.log`、呼叫端清單 `callers.log`、`1598913c03a8/` 與最終候選 SHA 前 12 碼分目錄複驗結果）。

```bash
ci=tests/e2e/voice-audio/ci
voice=tests/e2e/voice-audio
base=46feec28824cebae323a78db93ed8ac07428584b
# 基線首個正例重現（缺元件 SHA 仍通過）
timeout 30s node --test --test-reporter=tap --test-name-pattern='^verified duplex audio and suppressed return give only offline media credit$' "$ci/media-receipt.test.mjs"
# 修正後執行舊版測試反例（首個正例皆失敗）
git show "$base:$ci/media-receipt.test.mjs" | (cd "$ci" && timeout 30s node --input-type=module)
# 修正後離線單測與回歸
timeout 30s node --test --test-reporter=tap "$ci/diagnostic-component-revisions.test.mjs"
timeout 30s node --test --test-reporter=tap "$ci/media-receipt.test.mjs"
timeout 30s node --test --test-reporter=tap "$ci/media-payload-boundary.test.mjs"
timeout 120s node --test --test-reporter=tap "$ci"/*.test.mjs
timeout 90s node --test --test-reporter=tap "$voice"/{rtp/track-analysis,rtp/payload-validation,rtp/track-evidence,sip-ua-preflight/no-return-evidence,evidence/evidence}.test.mjs
timeout 60s python3 -B -m unittest -v tools/ci/test_voice_audio_pr_checks.py
timeout 15s node --check "$ci/media-receipt.mjs" "$ci/media-receipt.test.mjs" "$ci/media-payload-boundary.test.mjs" "$ci/postgis-receipt.mjs" "$ci/postgis-receipt.test.mjs" "$ci/diagnostic-component-revisions.test.mjs"
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$ci/media-receipt.mjs" "$ci/media-receipt.test.mjs" "$ci/media-payload-boundary.test.mjs" "$ci/postgis-receipt.mjs" "$ci/postgis-receipt.test.mjs" "$ci/diagnostic-component-revisions.test.mjs"
timeout 30s node_modules/.bin/prettier --check "$ci/media-receipt.mjs" "$ci/media-receipt.test.mjs" "$ci/media-payload-boundary.test.mjs" "$ci/media-receipt.md" "$ci/postgis-receipt.mjs" "$ci/postgis-receipt.test.mjs" "$ci/postgis-receipt.md" "$ci/diagnostic-component-revisions.test.mjs"
timeout 30s node tools/ci/check-repo-classification.mjs
timeout 30s python3 tools/ci/check_spec_source_archive.py
timeout 15s python3 -B tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
timeout 15s git diff --check origin/dev...HEAD
```

| Finding／驗收項                                   | 原始碼依據與修改位置                                                                                                                             | 舊版重現 → 修正版結果                                                                                                                                                                                             | 命令、退出碼、執行版本與證據位置                                                                                                     | 未驗項與具體限制                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| 控制端及收據缺少 `workerSha`/`apiSha`/`schemaSha` | [media-receipt.mjs](media-receipt.mjs)：`ZERO_SHA`、`revisionKeys`、`pins`、`verifyMediaReceipt`                                                 | 基線首個正例 1/1 通過（退出 0）；紅燈 `diagnostic-component-revisions.test.mjs` 0 過 5 敗（退出 1）；修正後執行舊 `media-receipt.test.mjs` 1 過 13 敗（退出 1，首例失敗），舊四欄 `control` 拒絕 `invalid_format` | `baseline-media-first-positive.tap`、`red-diagnostic-component-revisions.tap`、`after-old-media-test.log`（Node `v22.23.2`）         | 離線合成資料，未執行真實控制端量測或 hosted job    |
| 逐欄缺失、全零、異版、重複鍵與跨候選替換          | [diagnostic-component-revisions.test.mjs](diagnostic-component-revisions.test.mjs)、[media-receipt.test.mjs](media-receipt.test.mjs)             | 同候選五項非零 SHA（含前導零）通過；逐欄缺失、畸形、巢狀包裝、全零、異版、混合漂移、重複 JSON 鍵與跨候選替換皆拒絕；`fetch`/`Socket.connect` 呼叫為 0                                                             | `1598913c03a8/`：`diagnostic-component-revisions` 5/5、`media-receipt` 14/14、`media-payload-boundary` 9/9（0 敗/略過/取消，退出 0） | 無真實 SIP、PBX、provider 或網路下載               |
| 保留原始位元組、媒體內容、獨立狀態與零 live 計分  | `verifyReturn`、`verifySuppression`、`verifyArtifactBytes`、`verifyNoReturnEvidence`、`diagnostic` 固定 `liveAuthorized: false`、`livePasses: 0` | 尾端空白篡改仍為 `artifact_digest_mismatch`；靜音 callee、PCAP 實際回傳音訊、`not_found`、`skipped` 均保留原語意與零 live 信用                                                                                    | `1598913c03a8/`：`ci/*.test.mjs` 235/235、相關 5 套 316/316、Python PR checks 4/4（均 0 敗/略過/取消/todo，退出 0）                  | 不計入 live、UI 或 86 案正式驗收通過數             |
| 移除舊缺欄入口、更新呼叫端與明列 COMPOSE 接線缺件 | [media-receipt.test.mjs](media-receipt.test.mjs)、[media-payload-boundary.test.mjs](media-payload-boundary.test.mjs)、本文 `COMPOSE 接回位置`    | 全庫 `git grep` 確認無未更新呼叫端；無由 `candidateSha`／摘要填補元件版本路徑；已列出 `jobs.media` 缺件                                                                                                           | `callers.log` 與最終候選 SHA 分目錄語法、ESLint、Prettier、分類、歸檔、trailers 與 diff check 結果                                   | 正式執行期元件 SHA 採集屬 COMPOSE，接線前阻擋      |
| 同候選獨立審查、CI 與 `dev` 合併交回母卡          | 僅異動本卡 8 個 `write_scopes` 檔案；最終候選 SHA 與草稿 PR 見 handoff                                                                           | 程式、測試與文件已完成                                                                                                                                                                                            | 最終候選 SHA 分目錄複驗與 handoff 之 `CANDIDATE_SHA`／PR head 核對                                                                   | 待 Claude2 同版獨審、完整 CI、`dev` 合併與母卡驗收 |

母卡 `VOICE-E2E-CI-001` 接回位置：由 COMPOSE（`tests/e2e/voice-audio/compose/`）既有負責人在 `hosted-workflow.yml.example` 的 `jobs.media` 接上獨立量測與保存五個非零同版 SHA（`candidateSha`、`checkoutSha`、`workerSha`、`apiSha`、`schemaSha`）的採集流程後再呼叫 `verifyMediaReceipt`。本卡不修改母卡、COMPOSE 或工作流。
