# 離線返回音訊與停用返回的成對驗證

`VOICE-E2E-CI-001-DEV-6` 的基線是 fetch 後的 `origin/dev` `3a701de20cfb05e98658d119148098c953b7c217`，已含 [#4110](https://github.com/ajoe734/drts-fleet-platform/pull/4110)（`063fd7266`）。沿用[隔離 PostGIS 收據](postgis-receipt.md)的做法，由控制端獨立固定來源與檔案摘要。本卡交付[同步核對函式](media-receipt.mjs)與[離線單測](media-receipt.test.mjs)。合併後將候選、獨審、CI 和 dev 合併紀錄交回 `VOICE-E2E-CI-001`。原卡保留實際 hosted 驗收。

## COMPOSE 接回位置

只有 `VOICE-E2E-COMPOSE-001` 接共用入口與實際 workflow。依[執行提案](hosted-plan.md)，保留[範例](hosted-workflow.yml.example)的受保護手動選擇、`media_only_deterministic` 條件與 10 分鐘時限。以以下流程取代 `jobs.media` 的 `Require offline media adapter` 整個佔位步驟。接妥前保留 `exit 1`。

1. 從核實的來源 repo、workflow 與事件鎖定候選、run ID 及 attempt。在乾淨 checkout 量測 `git rev-parse HEAD`。以選定 SHA 和獨立控制值呼叫 [preflightHostedPlan](hosted-plan.mjs)。選擇失敗或非指定 profile 即停止。候選與實測 checkout 必須是相同非零小寫 40 hex。兩個執行識別值採無前導零的正十進位字串。重跑要重新固定整對，不能沿用舊 attempt 的成功項。
2. 在無外連環境只使用受控的合成素材。先固定正例兩個方向各自預期的完整 WAV 及負例的獨立 runner 紀錄。從該次來源的可信採集流程保存兩份收據原始檔的 SHA-256 與角色歸屬。四個引用都用 [artifactRef](../evidence/format.mjs) 建立。不得用待驗下載重建控制值、用封存檔摘要代替檔案摘要，或用消費端 run 代替來源。函式不查 GitHub，也無法從檔案本身證明來源或合成素材的真實性。
3. 控制端核實來源完成狀態，傳入每筆觀測的 `{ kind, conclusion, bytes }`，包含重複、失敗及略過項。不可先按名稱覆寫、只挑成功項或把 log 文字當成 conclusion。獨立保留上游失敗，驗證例外或 `mediaPassed !== true` 也令步驟失敗。只輸出去識別診斷，原始檔、封包、路徑、日誌與 runner 紀錄留在私有區。

```js
import { verifyMediaReceipt } from "./ci/media-receipt.mjs";

const result = verifyMediaReceipt(
  {
    candidateSha: lockedSha,
    checkoutSha: measuredHead,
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

兩份檔案都以 [manifestBytes](../evidence/format.mjs) 寫入，`identity` 只含上列四個來源欄位。傳入原始 Buffer 或 Uint8Array。[verifyArtifactBytes](../evidence/store.mjs) 核對快照，再逐位元組比對固定身分與內容重建的標準格式，含末尾 LF。重複鍵、增添自報結果、調換角色或錯輪次都不能通過。

- **返回正例**用 `manifestBytes({ ...identity, kind: "returnAudio", packets })`。依到達順序合併 [PCMU 雙向軌跡](../rtp/README.md)，每包只含 `direction`（caller 或 callee）、`ssrc`、`payloadType`、`sequenceNumber`、`timestamp`、整數 `arrivalMs` 和 160 個 0–255 整數的 `payload`。此乾淨合成診斷上限 2,000 包，等於兩向各 20 秒的 20 ms 幀。先用 `analyzeTrackPackets` 排除缺包、重複及重排，避免重建時填補大段空白。再用 [analyzeBidirectionalCall](../rtp/track-analysis.mjs) 核對兩軌、SSRC、時序及非靜音。兩軌 PCM 不得相同，重建 WAV 須分別符合預定方向的摘要。
- **停用返回負例**用 `manifestBytes({ ...identity, kind: "noReturn", runner })`。逐字節核對控制端的 [runner 紀錄及九份檔案契約](../sip-ua-preflight/README.md#既有產物與缺件)。依 [verifyNoReturnEvidence](../sip-ua-preflight/no-return-evidence.mjs) 從控制端指定的獨占、無連結絕對目錄重讀檔案。核對抑制參數、程序狀態、捕獲計數、清場、輸入與 ingress WAV、PCAP 的去程標記及完整等待。回程可無封包或只有數位靜音。僅有逾時日誌不足。測試的 runner、封包與所有檔案皆為合成資料。

`returnAudio.status` 和 `noReturn.status` 各自報告。無觀測或成功項缺 bytes 記 `not_found`，明確略過記 `skipped`。重複項、非成功結論、缺控制證據或核驗失敗記 `failed`。共用來源無效或未知角色時兩項皆失敗。只有唯一的 `success` 項通過內容驗證才記 `passed`，並附該檔摘要。兩者都通過才有 `mediaPassed: true`。所有結果固定 `profile: "media_only_deterministic"`、`liveAuthorized: false`、`livePasses: 0`，依[驗收矩陣](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)只計診斷。

## 重現與交審證據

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
