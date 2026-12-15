# 86 案通話時間線與有界等待

`VOICE-E2E-SCENARIO-001-DEV` 交付離線編譯與事件檢查，基於 `origin/dev` 的 `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`。依 [#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885) 校正版的[架構 §5–6](../../../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)及[驗收矩陣](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)，以下單測只計元件 D1。

## 逐案查看執行步驟與缺件

從儲存庫根目錄執行下列只讀查詢。每行是一案，保留步驟、實際可用的媒體雜湊、缺件位置與清場順序。

```sh
timeout 30s node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
import { validateCorpus } from "./tests/fixtures/voice-audio-e2e/validate.mjs";
import { compileAllCases, indexPlaybackAssets } from "./tests/e2e/voice-audio/scenario/timeline.mjs";
const assetRoot = new URL("./tests/fixtures/voice-audio-e2e/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", assetRoot), "utf8"));
const { playbackAssets } = await validateCorpus(manifest, { assetRoot });
for (const plan of compileAllCases(indexPlaybackAssets(playbackAssets))) {
  console.log(JSON.stringify(plan));
}
JS
```

- [`loadCaseMap()`](../case-map/case-map.mjs) 提供案例順序。`compileAllCases(index)` 核對 fixture SHA-256 和 [evidence v2 的 `fixtureSha256`](../evidence/format.mjs) 一致後，逐案呼叫 `compileCase(caseId, index)`，以 `fixtureFor(caseId)` 讀取 [canonical 86 案](../../../fixtures/voice-customer-service/cases-86.json)。
- `compileCasePlan(row, index)` 只使用案號、`reproducible_inputs.turns_or_steps` 與已驗證的播放素材。事件步驟保留 `event_ref` 供原卡比對真實觀測。執行計畫不含腳本、工具參數或預期結果。事後評分端另從 fixture 取 `expected_tools`、`allowed_error_codes`、`expected_proposal_effects`。
- [`validateCorpus()`](../../../fixtures/voice-audio-e2e/validate.mjs) 驗證來源與位元組。`indexPlaybackAssets(playbackAssets, partition)` 預設只用 `dev_tuning`，按案號及 `source_utterance_ref` 對應 `turn_id`。同輪依 `utterance_id` 排序選第一段語音，噪音另列 `overlays`，保留明訂的 `barge_in_offset_ms`。缺語音時列 `no_playback_asset_for_case_turn`，缺事件參照時列 `missing_event_ref`。不借用別案、跨分區或以噪音補語音。
- 基準版有 207 步，其中 98 步有事件參照，109 步有語音參照。[manifest](../../../fixtures/voice-audio-e2e/manifest.json) 涵蓋 VA-L01 第一輪及其噪音、VA-R05 插話，共 2 個語音輪次。60 案共缺 107 段語音，包含 VA-L01 的其餘兩輪。26 案的 `readiness` 為 `ready`，其中 25 案僅需事件參照，1 案為 VA-R05。`ready` 只表示編譯輸入齊備，實際事件及案例驗收均須另取證。

## 以觀測推進時間線

[`timeline.mjs`](./timeline.mjs) 的 `applyEvent(state, event)` 回傳 `{state, outcome}`。事件帶非負整數 `atMs`，業務事件另帶 `callIdHash`。拒絕時保留輸入狀態與最後觀測，理由見 `REJECTIONS`。測試以 `createMonotonicClock().advance(ms)` 控制時間，不讀系統時鐘或 sleep。

`beginWait(state, target, timeoutMs)` 從目前時間開始等待，例如 `{type: "tool_call_completed", callIdHash, toolCallIdHash}`。依目標中的每個欄位比對已接受的事件。每筆 `state.waits` 保留 `startedAtMs`、`deadlineMs`、`endedAtMs`、`status` 和期限內同通話的 `lastObserved`。只有小於期限的相符觀測可結束等待。沒有新事件時由呼叫端送 `tick` 推進時間，不能以它代表接通或執行成功。

`runTimeline(events, initial)` 依序回傳狀態、逐筆 `outcomes`、`rejections` 及 `gaps`。空輸入或只有 tick 且沒指定等待時列 `no_events`。尚缺指定事件時列 `missing_event`，達到期限列 `event_timeout`。若要重現時序，沿用上批的 `state` 並保留各批的拒絕紀錄。

| 觀測             | 順序與關聯                                                                                                                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 通話與工具       | `sip_invite → sip_answer → bridge_join → rtp_first_frame → session_ready`。工具以同一通話與 `toolCallIdHash` 配對開始及完成。                                                                                                                                         |
| 回讀、更正與收據 | `proposal_presented` 表示觀察到本次回讀完成。更正須提高 `proposalVersion`。若有 `playbackGeneration`，決定須同時吻合該代與 `playbackIdHash`。已決定、舊代、掛斷後或 `atMs >= expiresMs` 均不能確認。帶 proposal 的收據限已確認的相同版本，依 `operationIdHash` 去重。 |
| 等待與接通       | `handoff_requested` 建立 `wait`。`handoff_connected` 僅記席位接聽時間，仍待 `handoff_media_ack`。兩者須同通話、attempt、lease、owner 及席位通道，且接聽時間小於 ACK 時間，ACK 時間小於 `deadlineMs`。撤回、無人接聽、租約到期或掛斷後不接受接通。                     |
| 清場             | 按 `TEARDOWN_STEPS` 掛斷、釋放 bridge 與外部媒體、關閉 provider session、釋放 DB 範圍。`sip_bye` 後仍可觀察已受理的收據。`teardown_complete` 要求已掛斷且無未完成工具或等待中交接。                                                                                   |

## 退修與驗證證據

Claude 在 [#3989](https://github.com/ajoe734/drts-fleet-platform/pull/3989) 候選 `d85199a0d6c0bc6b79f7c106bf0901e2a8b1bee3` 指出到期邊界不一致。接手錨點 `f07680a52` 的三份檔案與該候選相同。下表的測試名稱對應 [timeline.test.mjs](./timeline.test.mjs)。測試呼叫正式編譯器和 reducer，以離線事件替代外界觀測。程式與測試版本為 `341a2135422ce3405461e3c5143df873b7b54a0a`，交審完整 SHA 及 PR 由本卡 handoff 記錄。

| 驗收項或觸發條件             | 依據與重現結果                                                                                                                                                         | 修正與驗證                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 退修，確認恰在到期時抵達     | [v2 驗證器](../evidence/validate.mjs) 要求 `decidedMs < expiresMs`。舊版 23 項全綠，但 `expiresMs=100` 時同刻先 tick 拒絕、直接確認卻接受。新測試套舊 reducer 退出 1。 | `ed76f4e1b` 的 `applyConfirmationDecided` 改用 `>=`，下列邊界測試退出 0。99 ms 可確認，100 ms 兩路均回 `expired_proposal`，不寫入決定。 |
| 86 案缺件與評分隔離          | `1635865ce` 的結果夾帶 comparison、未保留事件參照。改寫工具後整份比對失敗，缺事件參照仍 ready，3 項退出 1。                                                            | `d3654dcf7` 的 `compileCasePlan` 移除評分輸出，保留事件與插話位置。「rewriting expected_tools」逐案比對完整結果，編譯 9 項退出 0。      |
| 交接、租約、撤回及 ACK       | `ed76f4e1b` 無 tick 仍接受到期接聽、錯租約 ACK，未等媒體就標接通。3 項退出 1。                                                                                         | `1635865ce` 的 `applyHandoffProgress` 核對綁定、接聽和期限。跨通話、掛斷、無人接聽與撤回負例均通過。                                    |
| 有界等待、最後值與缺事件     | `d3654dcf7` 的空輸入及純 tick 沒有缺件資訊。                                                                                                                           | `1e7869817` 增加 `beginWait` 與 `runTimeline.gaps`。等待、時鐘及期限 12 項退出 0。後續逐階檢查直至清場。                                |
| 舊播放代次、回讀後更正與收據 | `1e7869817` 接受錯代確認及 session 前收據。2 項退出 1。                                                                                                                | `b050abc8c` 的 `applyConfirmationDecided`、`applyReceiptCommitted` 核對播放與收據版本，相關 9 項退出 0。保留掛斷後清場前的正例。        |
| 同版獨立審查、CI 與 dev 合併 | 本機只驗元件。                                                                                                                                                         | 由 Claude 與 GitHub bus 記錄同一候選的審查、CI、merge SHA，未以本機結果代替。                                                           |

Node.js 22.23.2，從儲存庫根目錄重跑。邊界 1/1、情境 36/36、含相依模組共 214/214 通過，失敗、跳過和取消均為 0。下列命令均退出 0。

```sh
timeout 30s node --test --test-name-pattern='confirmation at expiresMs' tests/e2e/voice-audio/scenario/timeline.test.mjs
timeout 30s node --test tests/e2e/voice-audio/scenario/timeline.test.mjs
timeout 90s node --test tests/e2e/voice-audio/scenario/timeline.test.mjs tests/e2e/voice-audio/case-map/case-map.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs tests/e2e/voice-audio/evidence/evidence.test.mjs
timeout 15s node --check tests/e2e/voice-audio/scenario/timeline.mjs
timeout 15s node --check tests/e2e/voice-audio/scenario/timeline.test.mjs
timeout 30s ./node_modules/.bin/prettier --check tests/e2e/voice-audio/scenario
git diff --check origin/dev...HEAD
timeout 10s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
```

一般環境使用 `timeout 60s ./node_modules/.bin/eslint tests/e2e/voice-audio/scenario --max-warnings=0`。本機共用的 `@eslint/js` 符號連結已失效，直接執行退出 2。以下只在此 Node 行程將該匯入指向 pnpm 已安裝的 9.39.4，沿用儲存庫設定，退出 0。沒有變更共用依賴。

```sh
timeout 60s node --import 'data:text/javascript,import {registerHooks} from "node:module";import {pathToFileURL} from "node:url";registerHooks({resolve(s,c,next){return next(s==="@eslint/js"?pathToFileURL("node_modules/.pnpm/@eslint+js@9.39.4/node_modules/@eslint/js/src/index.js").href:s,c)}})' node_modules/eslint/bin/eslint.js tests/e2e/voice-audio/scenario --max-warnings=0
```

## 接回原卡

`VOICE-E2E-SCENARIO-001` 在選定 UA 後，由 COMPOSE 接上播放與事件來源。依實際 assistant 音訊、回讀結束和 caller leg 證據選分支，使用 `beginWait` 與 `applyEvent` 檢查時序，再由 evidence v2 驗證真實 artifacts。缺素材或觀測時保留缺口，不送文字、預期工具或成功紀錄。這裡沒有執行 UA、PBX、RTP、provider、DB 或瀏覽器，沒有產生 D2 通話證據。真實通話、完整語料與外部驗收保留在原卡。
