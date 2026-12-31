# 案例步驟的事件驅動播放

`VOICE-E2E-SCENARIO-001-DEV-2` 的初版基準為 `610d5af78d638c78b8a8c5f5c56624a199d32911`，重新交審時合入 `origin/dev` 的 `05fc69bf8541c03ffaa13dc705013565b9c9e3a7`。[時間線](./timeline.mjs) 和 `35df13f3c9291f1d93fbaf20f91bf37b23a61768` 相同。原卡 `VOICE-E2E-SCENARIO-001` 保留正式 UA 接線、受控 hosted 通話與交接驗收。本卡只處理行程內的案例步驟。實際 UA、PBX、Voice API 與 provider 的觀測由[通話觀測轉接](./call-source.md)接到這個介面。

## 原卡接回位置

依[音訊架構 §5–6](../../../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)及[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)，由 COMPOSE 在選定單案及通話識別後呼叫 [`executeCase`](./execution.mjs)。原卡依正式 UA 契約把通話事件、即時 assistant 播音和 caller WAV 接到下列參數。這是行程內的介面，尚未凍結 UA 線路格式。

```js
import { executeCase } from "./execution.mjs";
import { indexPlaybackAssets } from "./timeline.mjs";

const result = await executeCase({
  caseId,
  playbackIndex: indexPlaybackAssets(playbackAssets),
  callIdHash,
  source,
  clock,
  timeoutMs,
  signal,
  send,
});
```

1. `playbackAssets` 來自 [`validateCorpus`](../../../fixtures/voice-audio-e2e/validate.mjs)。只用單一分區。`compileCase` 的任何缺口都會讓整案在訂閱前停止，包含後續輪次缺件。執行端只取編譯後的步驟與媒體，不取 `expected_tools`、業務預期、腳本或評分標籤。
2. `clock.now()` 與所有時間欄位共用單調、非負安全整數毫秒。`clock.at(absoluteMs, wake)` 註冊一次到期回呼並回傳取消函式。即使來源靜默也必須在到期時喚醒，不可提早觸發。每項等待有獨立的正整數 `timeoutMs`，遇提案或租約取較早的期限。回呼、發指令前都查時間。等於期限已逾時，重複回呼不延長等待。
3. `source.subscribe({ event, playback, end, error, running })` 同步訂閱並回傳解除函式。來源在 `send` 中呼叫 `running()`，可知執行是否尚未停止。`event(observation)` 按時序交付[正式事件](./README.md)，提供同一 `callIdHash`、實際 `atMs` 和各事件關聯欄位。指定案例事件另附 `eventRef` 對應原始 `event_ref`。呼叫端只傳已觀察的事件，執行器只自建時間用的 `tick`。先等 `session_ready`，由 `applyEvent` 驗證 SIP、bridge、RTP 順序。之後只有 `beginWait` 建立、reducer 標為 `observed` 的等待可推進事件步驟。
4. 每次實際播音狀態或分支改變，來源呼叫 `playback()`。執行器同步讀 `source.currentPlayback(callIdHash)` 的當下快照。沒有可用觀測時回傳 `null`。快照帶 `callIdHash`、`atMs`、正整數 `playbackGeneration`、唯一 `playbackIdHash`、`phase` 和 `turnId`。由原卡根據聽到的回覆選擇 `turnId` 並留存音訊與判讀理由。一般輪次含開場都等 `completed`。若該分支不是當前輪次就停在 `unavailable_branch`。無已核實的開場或回覆時不得自行播放。取消的 `cancelled`、已用過的播放識別及舊世代不可再釋放輪次。
5. `send(command)` 是同步接收端，接收 `play` 或 `hangup`，失敗時拋錯。`hangup` 只在案例的 `pstn_hangup` 步驟送出一次，不帶媒體，仍須觀測到 `sip_bye` 才算完成。`steps_complete` 表示最後一段已送出，不代表已播完。以下說明 `play`。指令含案號、通話與 session 雜湊、播放識別與世代、時間和編譯後的 `media`（含原始及轉碼雜湊、噪音與插話位置）。先消耗播放識別再交出指令。實際配送、返回音訊及證據由原卡接 RTP 和 [evidence v2](../evidence/README.md) 核實。
6. `AbortSignal`、同通話掛斷、撤回、來源 `end()` 或 `error()` 都會停止後續指令。停止後的舊回呼無效。執行器只撤銷自己的等待和訂閱。COMPOSE 處理整體資源清理，FAULT 負責故障執行。

`send` 內同步呼叫 `playback()` 時，執行器仍立即讀取當下快照，沿用同通話、時間、播放識別及世代檢查。有效的 `cancelled` 使該識別永久失效，較新世代會阻擋其他識別的舊世代快照。這些通知不會改寫已結束的 `mediaWait`、重入發送或排入下一輪。

`send` 期間若同步觸發終止條件（中止、`end()`、`error()`、掛斷、撤回或逾時），或回呼處理失敗（例如 `currentPlayback` 拋錯或來源送入 `tick`），執行器立即停止受理後續回呼與指令，等 `send` 結束後才結算。

- `send` 拋錯時，以接收端拋出的原例外拒絕 Promise，即使內層回呼已先失敗或觸發終止。
- `send` 正常返回時，採用第一個暫存的終止結果或例外。例如 `observer.error()` 產生 `source_error` 結果，`currentPlayback` 拋錯則以原例外拒絕。
- `send` 正常返回且未停止時才推進步驟。下一輪須在等待開始後再收到可用的播放通知，仍受原提案期限限制。

| 案例步驟               | 必要觀測與停止條件                                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 完整回讀、更正、追問   | `proposal_presented` 必須有世代。直接回覆的快照要符合 `proposalIdHash`、`proposalVersion`、`playbackIdHash` 和世代。追問後的新播音仍受原提案、世代與期限約束。已決定或被取代的提案不可繼續。一般澄清用快照的 `eventRef` 對齊問題。    |
| C04、R05 插話          | 只在 `playing` 且實測 `atMs > startedAtMs` 時交出。C04 按 `evt_c04_rb_start` 及明訂的 1150 ms 位置比對，不能等完整回讀。R05 沒有指定偏移，需先觀察 `tool_call_completed` 及 `operationIdHash`，插話後等同操作的 `receipt_committed`。 |
| H08 交接               | `handoff_requested` 綁定 attempt 和租約期限。`handoff_connected` 僅表示接聽。由正式 reducer 核對同 attempt 的 `handoff_media_ack`、席位通道、lease、owner、順序與時限。無人接聽到期為 `no_answer`。有效 ACK 後仍缺雙向互聽證據。      |
| R09 乘客掛斷           | 已受理的操作（帶 `operationIdHash` 的 `tool_call_completed`）後送 `hangup`，等 `evt_r09_hangup` 的 `sip_bye`，再停在尚無觀測的掛斷後稽核。其他時點的掛斷一律 `call_ended`。                                                           |
| 未有正式觀測對應的步驟 | `unsupported_event_ref` 列出步號與參照，例如 H08 的 `evt_h08_two_way`。不推測探測、故障、人工或稽核結果。                                                                                                                             |

回傳的 `reason` 說明停止位置。`steps_complete` 只表示步驟走完。`commands` 是發出的指令，`state.waits` 與 `mediaWaits` 保留起迄、到期與最後觀測。來源先結束時，尚未完成的正式等待維持 reducer 原值，`runTimeline([], state).gaps` 列出缺事件。`rejections` 保留同通話被拒的觀測。資料僅供行程內診斷，勿將原始觀測公開。介面違約或接收端例外（含 `send` 內先同步觸發終止回呼再拋錯）會使 Promise 拒絕，並照常清理訂閱、鬧鐘與中止監聽，呼叫端應保留失敗。

## 停止後的清理與錯誤傳遞

`executeCase` 在停止後依序移除 `abort` 監聽、取消目前的鬧鐘、解除來源訂閱。每個已取得的清理函式各嘗試一次，即使其中一項同步拋錯，後面的操作仍會執行。步驟推進時也會先取走鬧鐘的取消函式再呼叫，失敗時不重試同一個鬧鐘。清理函式拋錯時無法保證外部資源已釋放，保留下來的回呼仍受 `stopped` 阻擋。

- 訂閱、等待或接收指令等執行過程已拋錯時，Promise 以原例外拒絕。清理錯誤不取代原例外，也不附加到原物件。
- `source.subscribe` 期間觸發的同步回呼會在建立等待用 `Promise` 前先將結果或錯誤記錄於 `settled`。若 `source.subscribe` 隨後拋錯，直接傳遞原訂閱例外而不遺留未觀察的 Promise 拒絕，已取得的清理函式（`abort` 監聽、鬧鐘取消）各執行一次，晚到回呼仍受 `stopped` 阻擋；不使用全域拒絕攔截，也不吞掉有效執行錯誤。
- 若同步回呼在 `source.subscribe` 期間失敗但 `source.subscribe` 正常返回，直接拋出原回呼例外（不被清理錯誤取代），已取得的清理函式（`abort` 監聽、鬧鐘取消、`unsubscribe`）各執行一次。
- 執行原可回傳結果時（含 `steps_complete`、`missing_event` 與 `cancelled`），若只有一項清理失敗，Promise 改以該例外拒絕。多項失敗時，以 `AggregateError` 拒絕，`errors` 按清理順序保留各原始例外。
- [`executeAndVerifyCase`](./verification.mjs) 直接等待 `executeCase`。上述拒絕都傳給呼叫端，無驗證結果。

### VOICE-E2E-SCENARIO-001-DEV-8 送出期間的同步來源例外

本輪從 `origin/dev` 的 `426abb282565ccae18e3d104e3bb5ed19608e6e1` 開始，已確認包含 [#4240](https://github.com/ajoe734/drts-fleet-platform/pull/4240) 的 `d270af0a524699732cc2e9761cc49a9de6c86083`。紅測錨點 `7677f857e564e20c331674907f9b20af5bb3ccd1` 有 8 過、6 敗（exit 1）。修正錨點 `1d6f4a98c347ff8806b176d5827f296813c44315` 把最小重現與重複通知分開，另補兩個訂閱建立對照。下表用這 16 項[專項測試](./execution-nested-source-failure.test.mjs)核對兩版。

沿用 [VA-C10 driver](./execution-reentrant-failure.test.mjs) 的事件順序，6 ms 呈現提案，7 ms 送出 `utt_c10_01`。僅替代素材識別、時鐘、來源及接收端，兩入口都使用正式編譯器與 reducer。原卡 `VOICE-E2E-SCENARIO-001` 由 COMPOSE 依[上方介面](#原卡接回位置)接入 UA、`source` 與 `send`，保留外部驗收。本輪僅計 D1，未啟動服務、UA 或瀏覽器，沒有 hosted 通話證據。

| 觸發情境                                 | 原始碼與契約                                                                                                                   | 基準與修正結果                                                                                                                | 驗證依據                                                                                            | 未驗範圍                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 首次 `send` 同步呼叫 `playback()` 後拋錯 | `execution.mjs` 的 `guard` 與 `finish` 共用 `settle`。送出中暫存首個結果或例外，外層 `guard` 在 `sending` 解除後捕捉接收端例外 | 兩入口原本都收到 `playback read failed`，修正後都收到原 `receiver failed` 物件。移除內層回呼則兩版皆正確                      | `currentPlayback` 在 `sent.length > 0` 時拋出固定例外，`assert.equal` 比對物件身分                  | 僅同步接收端                                              |
| 無效事件或接收端正常返回                 | `observe` 拒絕來源送入的 `tick`。只有 `send` 正常返回才採用 `deferred`                                                         | 原本 `TypeError` 遮蔽接收端例外，修正後兩入口均保留接收端例外。正常返回時，兩版均傳遞來源拋出的原例外或無效事件的 `TypeError` | `invalidEvent`、`playback` 對照，含 `executeAndVerifyCase` 直接傳遞拒絕                             | 無效事件只作離線輸入                                      |
| 停止、清理與晚到回呼                     | `settle` 立即設 `stopped`，`finally` 各清理一次                                                                                | 含重複通知與解除訂閱失敗的組合原本仍遮蔽接收端例外。修正後只送首段，後續回呼不再讀播放來源，清理錯誤不取代原例外              | `assertDetachedAndLateNoop` 在晚到回呼前後核對移除監聽 1 次、三個鬧鐘各 1 次、已取得的解除訂閱 1 次 | 未驗實體資源釋放                                          |
| 訂閱中同步送出後 `subscribe` 拋錯        | `executeCase` 維持訂閱返回後才建立 `done` 的順序                                                                               | 兩版都保留原訂閱例外，未取得解除訂閱函式時呼叫 0 次                                                                           | 兩入口使用 `--unhandled-rejections=strict`，無未處理拒絕                                            | 未接外部來源                                              |
| 既有回歸、介面與交接                     | 上方 `send` 契約與下方限時命令                                                                                                 | 既有執行器 108/108，完整情境 288/288（含原 272 項）                                                                           | 包含訂閱失敗、重入取消與例外、清理、時間線及事後檢核                                                | Gemini 同 SHA 獨審、CI 及合併 dev 由 handoff 後的流程追蹤 |

Node.js v22.23.2。基準重跑只以 `git show` 載入舊版 `execution.mjs`，10 過、6 敗（exit 1）。修正版專項 16/16，三組離線測試均 exit 0，失敗、取消、略過及 todo 均為 0。語法、ESLint 9.39.4 與 Prettier 3.8.2 檢查通過。候選 SHA 及最終差異檢查結果見本卡 handoff。

```bash
DIR=tests/e2e/voice-audio/scenario
NEW="$DIR/execution-nested-source-failure.test.mjs"
BASE=426abb282565ccae18e3d104e3bb5ed19608e6e1
git merge-base --is-ancestor d270af0a "$BASE"
VERSION="$BASE" timeout 30s node --unhandled-rejections=strict --import 'data:text/javascript,import{registerHooks}from"node:module";import{execFileSync}from"node:child_process";const p="tests/e2e/voice-audio/scenario/execution.mjs";registerHooks({load(u,c,n){return u.endsWith("/"+p)?{format:"module",shortCircuit:true,source:execFileSync("git",["show",process.env.VERSION+":"+p])}:n(u,c)}})' --test --test-reporter=spec "$NEW"
timeout 30s node --unhandled-rejections=strict --test --test-reporter=spec "$NEW"
timeout 30s node --unhandled-rejections=strict --test --test-reporter=spec "$DIR"/execution-{subscription-failure,reentrant-cancellation,reentrant-failure,cleanup-failure}.test.mjs "$DIR/execution.test.mjs"
timeout 105s node --unhandled-rejections=strict --test --test-reporter=spec "$DIR"/*.test.mjs
timeout 15s node --check "$DIR/execution.mjs"
timeout 15s node --check "$NEW"
timeout 60s node_modules/.bin/eslint "$DIR" --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "$DIR"
git diff --check "$BASE"...HEAD
timeout 15s python3 tools/ci/git/check_commit_trailers.py --base "$BASE" --head HEAD
timeout 15s python3 tools/ci/classify_change_scope.py --event-name pull_request --base-ref dev --base-sha "$BASE" --head-sha "$(git rev-parse HEAD)" --github-output /dev/stdout
```

### VOICE-E2E-SCENARIO-001-DEV-7 離線回歸

基準 `origin/dev` 為 `f9595c652b596f07038f9b508ab29362677fe6e9`，已用 `git merge-base --is-ancestor` 確認包含 [#4218](https://github.com/ajoe734/drts-fleet-platform/pull/4218)（`e2f6756b9855e9c8d8cf812bf9fb5186e1fb338d`，exit 0）。紅測錨點為 `d983954708c8a6e198eb1dcfa0218d5d86771e75`，修正錨點為 `ceff0a60f1463a4673e3a5b1b35c3bd7c98d94b1`。原卡 `VOICE-E2E-SCENARIO-001` 保留正式 UA 接線、COMPOSE 整合與全部外部驗收；本卡僅修正行程內 `executeCase` 訂閱建立與等待 `done.promise` 的順序及錯誤收斂，不動 `verification.mjs`。[專項測試](./execution-subscription-failure.test.mjs) 沿用 `execution-cleanup-failure.test.mjs` 的 `VA-C10` 離線素材識別，其中 `{ type: "tick", atMs, callIdHash }` 為刻意無效的離線輸入，禁止計入真實事件或 hosted 證據。

| Finding／驗收項                                        | 原始碼依據與修改位置                                                           | 舊版重現 → 修正版結果                                                                                                      | 命令、退出碼、執行版本與證據位置                                                                                                                            | 未驗項與具體限制                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 同步回呼先失敗且 `subscribe` 隨後拋錯（兩正式入口）    | `execution.mjs` `executeCase`（`settled`、`settleOutcome`、`settleError`）     | 基準 `f9595c652` 子測試斷言雖過，但產生 12 筆 `unhandledRejection`（6 種組合 × 2 入口）並 exit 1 → 修正版 0 筆未處理拒絕   | Node v22.23.2；`VERSION=f9595c652` hook 跑新測試 42/43 過、1 檔級失敗（exit 1）；修正版 42/42（exit 0，fail/cancelled/skipped/todo 均 0）                   | 僅 D1 離線元件；無真實服務、UA、PBX 或 hosted 通話     |
| 訂閱建立失敗保留原例外身分且無晚到指令                 | `execution.mjs` `subscribe` 呼叫包覆 `if (!settled)` 與延遲建立 `done`         | 無清理錯誤、鬧鐘失敗、監聽與鬧鐘雙失敗、後續 `playback` 阻擋、雙鬧鐘清理、`currentPlayback` 失敗後拋訂閱錯均保留原訂閱例外 | 同上；`assertDetachedAndLateNoop` 核對 `removes: 1`、`disarms` 各 1 次、`unsubscribes: 0`、晚到 `event`/`tick`/`playback`/`end`/`error`/`abort`/`wake` 無效 | 僅涵蓋同步訂閱介面                                     |
| 單獨訂閱錯誤與單獨同步回呼錯誤（含凍結錯誤與清理失敗） | `execution.mjs` `guard` 呼叫 `settleError`；`if (settled) throw settled.error` | 單獨訂閱錯保留原例外；單獨 `tick` 錯傳遞 `TypeError`；單獨 `currentPlayback` 錯保留凍結原例外，清理皆各一次且不覆蓋原錯誤  | 同上；涵蓋無清理錯、單項失敗與全部清理失敗三組對照，並於 `executeCase` 與 `executeAndVerifyCase` 雙入口驗證                                                 | 未接真實來源與外部設備；資源釋放責任仍歸原卡 COMPOSE   |
| 正常同步事件、終止回呼與清理失敗組合                   | `execution.mjs` `settleOutcome`、`if (settled) outcome = settled.value`        | 同步 setup 續跑 `steps_complete`（3 指令、5 鬧鐘）；同步 `sip_bye`/`end` 正常結算、單一失敗與 `AggregateError` 順序正確    | 同上；另驗同步 `end()` 後 `subscribe` 拋錯保留訂閱例外，`executeAndVerifyCase` 亦核對 `recordedEvents.length >= 6`                                          | 獨立審查、同 SHA CI 及合併 dev 由後續 handoff 流程追蹤 |
| 原清理、重入與完整情境離線單元測試回歸                 | `execution-cleanup-failure`、`execution-reentrant-*`、`execution`、`scenario*` | 原 230 項全過；加入本卡 42 項後完整情境 272/272 全過                                                                       | 下方限時指令；`execution*.test.mjs` 108/108、完整 `scenario/*.test.mjs` 272/272（exit 0，無漏跑）；靜態與範圍檢查見下方                                     | 未啟動產品服務、瀏覽器 E2E 或 Docker                   |

```sh
dir=tests/e2e/voice-audio/scenario
VERSION=f9595c652b596f07038f9b508ab29362677fe6e9 timeout 30s node --import 'data:text/javascript,import{registerHooks}from"node:module";import{execFileSync}from"node:child_process";const p="tests/e2e/voice-audio/scenario/execution.mjs";registerHooks({load(u,c,n){return u.endsWith("/"+p)?{format:"module",shortCircuit:true,source:execFileSync("git",["show",process.env.VERSION+":"+p])}:n(u,c)}})' --test --test-reporter=spec "$dir/execution-subscription-failure.test.mjs"
timeout 30s node --test --test-reporter=spec "$dir/execution-subscription-failure.test.mjs"
timeout 30s node --test --test-reporter=spec "$dir/execution-cleanup-failure.test.mjs" "$dir/execution-reentrant-failure.test.mjs" "$dir/execution-reentrant-cancellation.test.mjs" "$dir/execution.test.mjs"
timeout 105s node --test "$dir"/*.test.mjs
timeout 15s node --check "$dir/execution.mjs"
timeout 15s node --check "$dir/execution-subscription-failure.test.mjs"
timeout 60s node_modules/.bin/eslint "$dir" --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "$dir"
git diff --check f9595c652b596f07038f9b508ab29362677fe6e9...HEAD
timeout 15s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
timeout 15s python3 tools/ci/classify_change_scope.py --event-name pull_request --base-ref dev --base-sha f9595c652b596f07038f9b508ab29362677fe6e9 --head-sha "$(git rev-parse HEAD)" --github-output /dev/stdout
```

### VOICE-E2E-SCENARIO-001-DEV-6 離線回歸

基準 `origin/dev` 為 `8151f1458bcdc807bb4962a07c4446d71f14bfea`，已用 `git merge-base --is-ancestor` 確認包含 `04d1d7c8ff934e67d5582ea17d69eb7e8bdb8860`（exit 0）。[C10 專項測試](./execution-cleanup-failure.test.mjs) 沿用前輪 driver 的事件順序，模擬外部來源、時鐘、素材識別與接收端，使用真正的編譯器、reducer、執行器與驗證入口。初版紅測 `6997c4e8bc4bcadcca5931a1604739453cf24cd9` 為 7 過、13 敗。修正錨點 `3516b707fd790d55857b26bebd69cf82c4d0adc4` 補入訂閱建立失敗及更細的計數斷言，以下用同一套 21 案核對兩版。

| 觸發情境                                   | 正式路徑                                               | 基準 → 修正版                                                                                                          | 證據與限制                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 首次 `send` 拋錯，已有指令才讓取消鬧鐘拋錯 | `playback → guard → executeCase`，含驗證入口           | 兩入口均收到鬧鐘錯誤、解除訂閱 0 次 → 均收到同一個接收端例外、解除訂閱 1 次                                            | 專項 `preserves receiver failure`，另驗同步取消加三項清理失敗與凍結的原例外                                               |
| 清理逐一、兩兩或全部失敗                   | `executeCase.finally` 逐項捕捉，移除遇錯即中斷的呼叫鏈 | `end()` 的 7 種組合原僅 1 過 → 7 過，核對例外身分與順序                                                                | `assertStopped` 核對每個鬧鐘、監聽及訂閱的清理次數，晚到播放、事件、終止、取消及鬧鐘回呼不再讀取播放或發送指令            |
| 推進中取消失敗或訂閱建立失敗               | `advance → cancelAlarm`、`source.subscribe`            | 鬧鐘取消次數 `[1,1,2]`、解除訂閱 0 次 → `[1,1,1]`、1 次。訂閱未取得時原錯遭覆蓋 → 保留訂閱錯誤，已取得的鬧鐘只取消一次 | 專項 `advance`、`subscribe failure`，只涵蓋同步介面                                                                       |
| 三輪正常結束及同步取消                     | `executeCase` 與 `executeAndVerifyCase`                | 清理成功維持原結果，解除訂閱失敗仍拒絕，取消時鬧鐘失敗原漏解除訂閱 → 兩入口均拒絕且清理各一次                          | 專項 `steps_complete`、`cancellation`，原卡 `VOICE-E2E-SCENARIO-001` 仍從上方介面接回 COMPOSE，保留 hosted 通話及外部驗收 |

Node.js v22.23.2。第一行測試只從 Git 載入基準的 `execution.mjs`，7 過、14 敗（exit 1）。修正版專項 21/21、完整情境 230/230（exit 0，失敗、取消、略過及 todo 均為 0）。語法、ESLint、Prettier 與差異檢查見下方。最終候選 SHA 由 handoff 記錄，獨立審查、同 SHA CI 及合併 dev 由既有流程追蹤。

```sh
dir=tests/e2e/voice-audio/scenario
VERSION=8151f1458bcdc807bb4962a07c4446d71f14bfea timeout 30s node --import 'data:text/javascript,import{registerHooks}from"node:module";import{execFileSync}from"node:child_process";const p="tests/e2e/voice-audio/scenario/execution.mjs";registerHooks({load(u,c,n){return u.endsWith("/"+p)?{format:"module",shortCircuit:true,source:execFileSync("git",["show",process.env.VERSION+":"+p])}:n(u,c)}})' --test --test-reporter=spec "$dir/execution-cleanup-failure.test.mjs"
timeout 30s node --test --test-reporter=spec "$dir/execution-cleanup-failure.test.mjs"
timeout 105s node --test tests/e2e/voice-audio/scenario/*.test.mjs
timeout 15s node --check "$dir/execution.mjs"
timeout 15s node --check "$dir/execution-cleanup-failure.test.mjs"
timeout 60s node_modules/.bin/eslint "$dir" --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "$dir"
git diff --check 8151f1458bcdc807bb4962a07c4446d71f14bfea
```

## VA-C10 同步終止回呼與接收端例外回歸

`VOICE-E2E-SCENARIO-001-DEV-5` 以最新 `origin/dev` 的 `53ca3e65e750f692fc242bda6f3d39be7058a30c` 為基準，已確認包含 `70d9d0ef2019c08dd31622cfb515890e578d1049`（`VOICE-E2E-SCENARIO-001-DEV-4`）。原卡 `VOICE-E2E-SCENARIO-001` 保留原交付、COMPOSE 接線與外部 hosted 驗收，本卡只處理行程內 `executeCase` 的同步終止結算順序，不動 COMPOSE 共用入口或 `verification.mjs`。

舊版 `finish()` 在 `sending === true` 時直接呼叫 `done.resolve(...)`，導致 `send` 內若先同步觸發 `controller.abort()`、`observer.end()`、`observer.error()`（或 `expired_proposal`、`sip_bye`）後再拋出例外，Promise 會先以終止結果解決而遮蔽原接收端例外。修正版在 `finish()` 內仍立即設 `stopped = true` 以阻擋後續發送與重入，但於 `sending` 期間將終止結果暫存至 `deferredResult`，並在 `playback()` 以 `try { send(...); } finally { sending = false; }` 包裝呼叫，僅於 `send` 正常返回後才執行 `done.resolve(deferredResult)`，拋錯時則讓 `guard()` 以原例外拒絕 Promise。

紅測錨點為 `1f5660763b3be98ee131faa50e0a2a209d65bcac`，修正與測試微調錨點為 `6dc409dda3012ab9aa115f99488517d5a65d5c37`。以下均使用 Node.js 22.23.2，從儲存庫根目錄以限時離線指令執行，[新測試](./execution-reentrant-failure.test.mjs) 沿用 `execution-reentrant-cancellation.test.mjs` 的 C10 時鐘、來源與測試素材識別替代外部設備。

| Finding／驗收項                                                         | 原始碼依據與修改位置                                                          | 舊版重現 → 修正版結果                                                                                                                                                        | 命令、退出碼、執行版本與證據位置                                                                                                       | 未驗項與具體限制                                 |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `executeCase` 在 `send` 同步觸發 `abort`/`end`/`error` 後拋錯保留原例外 | `execution.mjs` `executeCase` / `finish` / `playback`（`deferredResult`）     | 基準 `53ca3e65e` probe 分別錯誤解決為 `cancelled`、`missing_event`、`source_error`（各 `commands=1`），測試 3/3 失敗 → 修正版 3/3 以同一 `Error` 實例拒絕                    | 基準 `VERSION=53ca3e65e` 跑 `execution-reentrant-failure.test.mjs`：5/13 通過、8/13 失敗、exit 1；修正版 13/13 通過、0 略過、exit 0    | 僅 D1 離線元件；未啟動服務、UA、PBX 或 hosted    |
| 額外終止觸發（`expired_proposal`、`sip_bye`）後拋錯及單獨拋錯／終止     | `execution.mjs` `finish` 保留 `stopped = true`；`playback` 正常返回才結算     | 基準 `expired_proposal`/`sip_bye` + throw 0/2（錯誤解決）→ 修正版 2/2 拒絕原例外；單獨拋錯 1/1 拒絕；單獨 `abort`/`end`/`error` 3/3 維持原 `reason`/`gaps`、只留首段且不推進 | 同上；`execution-reentrant-failure.test.mjs` 全數 13/13（exit 0，cancelled/skipped/todo 皆 0）                                         | 未涵蓋非同步接收端（介面契約明訂 `send` 為同步） |
| `executeAndVerifyCase` 錯誤傳遞與零修改核對                             | `verification.mjs` `executeAndVerifyCase` 直接 `await executeCase(...)`       | 基準 `abort`/`end`/`error` + throw 0/3、單獨拋錯 1/1 → 修正版 4/4 以同一 `Error` 實例拒絕且不產生驗證結果                                                                    | `execution-reentrant-failure.test.mjs` 內 4 項 `executeAndVerifyCase` 案例；`verification.mjs` 未修改                                  | 未接真實 provider 事件來源或 hosted COMPOSE      |
| 解除訂閱、鬧鐘、中止監聽與晚到回呼無效                                  | `execution.mjs` `finally` 區塊清理 `abort`、`disarm`、`unsubscribe` 與重入    | 每組均驗證 `unsubscribed === 1`、`alarm === undefined`、`abort` listeners 為空，且晚到 `audio`/`playback`/`sip_bye`/`end`/`error`/`abort`/`savedWake` 皆無效且不增命令       | `execution-reentrant-failure.test.mjs` 內 `assertDetachedAndLateNoop()` 覆蓋全部 13 組（單調推進時鐘至 `Math.max(9, time.now() + 1)`） | 僅行程內替身；真實資源釋放由原卡 COMPOSE 負責    |
| 既有同步取消／世代、C04 插話與事後檢核回歸                              | `execution-reentrant-cancellation.test.mjs`、`execution.test.mjs`、scenario\* | `execution-reentrant-cancellation` + `execution` 32/32；完整 `scenario/*.test.mjs` 209/209（原 196 + 新增 13），0 失敗、0 取消、0 略過、0 todo                               | 下方限時指令列；另跑 `node --check`、`eslint --max-warnings=0`、`prettier --check`、`git diff --check`、`check_commit_trailers.py`     | 獨立審查、同 SHA CI 與 dev 合併待交接後完成      |

```sh
S=tests/e2e/voice-audio/scenario
VERSION=53ca3e65e750f692fc242bda6f3d39be7058a30c timeout 30s node --import 'data:text/javascript,import{registerHooks}from"node:module";import{execFileSync}from"node:child_process";const p="tests/e2e/voice-audio/scenario/execution.mjs";registerHooks({load(u,c,n){return u.endsWith("/"+p)?{format:"module",shortCircuit:true,source:execFileSync("git",["show",process.env.VERSION+":"+p])}:n(u,c)}})' --test --test-reporter=spec "$S/execution-reentrant-failure.test.mjs"
timeout 30s node --test --test-reporter=spec "$S/execution-reentrant-failure.test.mjs"
timeout 30s node --test --test-reporter=spec "$S/execution-reentrant-cancellation.test.mjs" "$S/execution.test.mjs"
timeout 105s node --test --test-reporter=spec "$S"/*.test.mjs
timeout 15s node --check "$S/execution.mjs"
timeout 15s node --check "$S/execution-reentrant-failure.test.mjs"
timeout 60s node_modules/.bin/eslint "$S" --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "$S"
```

## VA-C10 同步取消與世代回歸

`VOICE-E2E-SCENARIO-001-DEV-4` 以 `origin/dev` 的 `44b8658d0e20488ae534fe1949aab732c11dd68a` 為基準，包含 [#4030](https://github.com/ajoe734/drts-fleet-platform/pull/4030) 的執行器及 [#4124](https://github.com/ajoe734/drts-fleet-platform/pull/4124) 的事後檢核。[新測試](./execution-reentrant-cancellation.test.mjs) 呼叫正式 `executeCase`、編譯器和 reducer，僅用可推進的時鐘、觀測來源、指令接收端和測試素材識別替代外部設備與缺件。原卡 `VOICE-E2E-SCENARIO-001` 從上方 `executeCase` 介面接回，[事後檢核](./verification.mjs) 的 `executeAndVerifyCase` 沿用此入口。COMPOSE 接線與原卡交付不變。

6 ms 呈現提案，7 ms 送出 `utt_c10_01`。兩組取消都在 8 ms 通知 `clarification` 已取消，三組都於 9 ms 通知同識別 `completed` 並結束來源。基準的 `playback()` 一見 `sending` 就返回，漏讀同步通知。修正後先更新 `latestGeneration` 和 `retired`，再擋下重入。三組皆為 `missing_event`、零筆 reducer 拒絕，須看命令和停在哪一輪才能區分結果。

| 通知時機               | 舊版 → 修正版命令數 | 修正版第二輪等待（開始、結束、最後觀測，ms） | 來源結束時尚缺 |
| ---------------------- | ------------------- | -------------------------------------------- | -------------- |
| 無取消                 | 2 → 2               | 7、9、9，同識別完成並送出第二段              | `utt_c10_03`   |
| 在 `send` 返回後取消   | 1 → 1               | 7、9、8，最後觀測為取消                      | `utt_c10_02`   |
| 在第一段 `send` 內取消 | 2 → 1               | 8、9、無，取消發生於下一輪等待前             | `utt_c10_02`   |

最小重現錨點 `90861ec98638c245b88fa601a18acd18a3ed6e41` 在舊版通過 2/4，退出 1。程式與完整測試錨點為 `4ef648b690ca64dd3652037ef79dfe07e653ccb3`。以下使用 Node.js 22.23.2，從儲存庫根目錄執行。第一項僅在測試行程以 `git show` 載入基準執行器。新舊測試皆無取消、略過或待辦。

| 驗收與依據                            | 結果與限制                                                                                                                                                                                           |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `playback` 的同步取消、世代和重複通知 | 同一組 10 項在基準通過 7 項，失敗 3 項，退出 1。除表中誤播，舊版收到第 2 代仍送第 1 代，重複取消後還選到舊識別。修正版 10/10，收到第 2 代後第 1 代無法再觸發播放。重複取消的案例只接受有效的新識別。 |
| 已送出的命令與等待、`guard` 和清理    | 同步完成不能重送或預送。跨通話、過舊與未來快照不影響有效播放。到期、abort、來源錯誤各只留 7 ms 首段，解除訂閱一次，移除鬧鐘及 abort 監聽。                                                           |
| 既有取消、逾時、C04 插話及事後檢核    | scenario 含新增測試 196/196，退出 0。另以 [既有 driver](./execution.test.mjs) 核對 C04 等待 5–1160 ms，在 1150 ms 偏移送一次，若先取消則零次。C03 自 6 ms 等待，16 ms 到期或 12 ms 中止均零次。      |
| 交接與範圍                            | 下列修正版測試與靜態檢查均退出 0。最終候選 SHA、Codex 獨審、同 SHA CI 及合併由本卡交接流程記錄。僅驗 D1，未啟動產品、UA、PBX、容器或 hosted 通話，外部驗收留給原卡。                                 |

```sh
S=tests/e2e/voice-audio/scenario
VERSION=44b8658d0e20488ae534fe1949aab732c11dd68a timeout 30s node --import 'data:text/javascript,import{registerHooks}from"node:module";import{execFileSync}from"node:child_process";const p="tests/e2e/voice-audio/scenario/execution.mjs";registerHooks({load(u,c,n){return u.endsWith("/"+p)?{format:"module",shortCircuit:true,source:execFileSync("git",["show",process.env.VERSION+":"+p])}:n(u,c)}})' --test --test-reporter=spec "$S/execution-reentrant-cancellation.test.mjs"
timeout 30s node --test --test-reporter=spec "$S/execution-reentrant-cancellation.test.mjs"
timeout 105s node --test --test-reporter=spec "$S"/*.test.mjs
timeout 15s node --check "$S/execution.mjs"
timeout 15s node --check "$S/execution-reentrant-cancellation.test.mjs"
timeout 60s node_modules/.bin/eslint "$S" --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "$S"
```

## 接線前的三個反例

基準只有編譯器及 reducer，尚無播放端。下列離線 probe 在儲存庫根目錄重跑，Node.js 22.23.2 退出 0。它用通話觀測替身檢查正式函式，沒有播放音檔。

- `early utt_c03_01 missing_event`。VA-C03 能取出更正輪次，但沒有回讀完成觀測。僅依步序就會提前要求播放。當時真實語料也缺該輪音檔（DEV-12 已補），兩個條件要分開驗證。
- `equal connected_after_withdrawal waiting event_timeout`。ACK 在 10 ms 租約期限到達。reducer 拒絕它，等待仍留在原狀。需以單調時鐘補 tick 才能在無後續回呼時結束等待。
- `replay 2 1`。相同回讀回呼各自從舊快照處理會得到兩次接受，若每次都發指令就會重播。沿用上次結果則只接受一次。

```sh
timeout 15s node --input-type=module <<'JS'
import {beginWait,compileCase,createTimelineState,runTimeline} from "./tests/e2e/voice-audio/scenario/timeline.mjs";
const callIdHash = "call", e = (type,atMs,fields) => ({type,atMs,callIdHash,...fields});
const {state} = runTimeline([e("sip_invite",0),e("sip_answer",1),e("bridge_join",2,{bridgeIdHash:"b"}),e("rtp_first_frame",3,{direction:"in"}),e("session_ready",4,{sessionIdHash:"s"})],createTimelineState());
const [readback,reply] = compileCase("VA-C03").steps;
const wait = beginWait(state, {type:"proposal_presented",callIdHash,eventRef:readback.event_ref},100);
console.log("early",reply.turn_id,runTimeline([],wait).gaps[0].reason);
const attempt = {attemptIdHash:"a",leaseIdHash:"l",ownerIdHash:"o",agentChannelIdHash:"ch"};
const answered = runTimeline([e("handoff_requested",5,{...attempt,queueIdHash:"q",deadlineMs:10}),e("handoff_connected",7,attempt)],state).state;
const ack = e("handoff_media_ack",10,attempt);
const late = runTimeline([ack],beginWait(answered,{type:ack.type,callIdHash},3));
console.log("equal",late.rejections[0].code,late.state.waits.at(-1).status,runTimeline([{type:"tick",atMs:10}],late.state).gaps[0].reason);
const done = e("proposal_presented",6,{eventRef:readback.event_ref,proposalIdHash:"p",proposalVersion:1,playbackIdHash:"pb",playbackGeneration:1,expiresMs:20});
const accepts = batch => batch.outcomes.filter(x=>x.accepted).length;
console.log("replay",[done,done].map(x=>accepts(runTimeline([x],wait))).reduce((a,b)=>a+b),accepts(runTimeline([done,done],wait)));
JS
```

## 驗收與重跑

[執行測試](./execution.test.mjs)及程式的錨點為 `74323f71b788153e735498d3c8cb5666ff96937c`。最終候選 SHA 與 PR 記在本卡 handoff。單測以可推進的時鐘、來源和接收端取代外圍設備。C03、C04、C10、H08 等流程測試只供應識別用的測試素材（C03、C04、H08 已有合成語音，仍沿用識別素材），不產生音訊或業務證據。R05 使用真實 manifest 的語音雜湊，測試來源只提供外部觀測樣本，未補最終收據。

| 驗收或發現               | 原始依據及舊版結果                                                  | 本版檢查與限制                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 編譯及評分隔離           | [`compileCase`](./timeline.mjs) 只交出步驟與素材。基準無執行端。    | `instructions` 消費原計畫。`timeline.test.mjs` 的 rewriting expected_tools 和本版 all 86 核對評分隔離、原輸入不變及缺件。                                  |
| 回讀前播放、重複回呼     | 前述 probe 顯示缺事件仍可取到輪次，舊快照可接受兩次。               | no choice、duplicate and reentrant 使用同一份 reducer 狀態，跨通話、錯代、錯版本或回讀未完成均不播。有效更正後換版只出一段新語音。                         |
| 等值 ACK、撤回及無人接聽 | 基準拒絕期限等值 ACK，未推進時間前仍在等。                          | takeover、ACK exactly、withdrawal 及 no answer 驗證 99 ms 接通、100 ms 到期、錯綁定、掛斷與來源沉默。實席及雙向音訊待原卡。                                |
| 插話遇舊快照             | `2794ff3aa` 收到已播放完畢的舊段又當成播放中，錯報 steps_complete。 | `7077c6e70` 起，finished or superseded 檢查已結束及舊世代均無指令。C04 與 R05 另有有效播放路徑。                                                           |
| 追問後提案到期           | `7077c6e70` 在 C10 的 100 ms 還發第二段。                           | `9c5d4a8ee` 起，C10 follow-up 在 99 ms 可交出第二段，100 ms 只保留第一段。另測讀快照中途到期。                                                             |
| 延遲掛斷與靜默取消       | `9c5d4a8ee` 在時間倒序的 BYE 後仍播放一次，45 ms 取消卻記為 6 ms。  | `74323f71b` 的 delayed BYE、actual stop time 檢查拒絕後停播及取消時刻。另測訂閱前、等候中及接收端內取消、同步關閉、例外與遲到回呼。                        |
| 逐案結果、獨審與 CI      | 86 案真實輸入見下表。                                               | 本機僅計 D1 元件。Claude 獨審、GitHub bus 的同 SHA CI 和合併證據待流程收錄。未執行 UA、PBX、provider、DB、瀏覽器或 hosted 通話，未新增 D2 或真人驗收結果。 |

### PR #4030 重新交審

Claude 已核准初版 `d709d83e5b28aa4ec63ac8c2348bb9040b3cc06c`。[一般 CI](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49530326193) 通過。[整合 CI](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49530326825) 第一次執行失敗，未重試。舊分類器對本卡三檔輸出 `e2e=true`。[機場共乘作業](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49530326825/job/152543650850) 安裝 Chromium 相依套件時，Microsoft APT 索引回傳 HTTP 403。瀏覽器測試未啟動，連帶造成空產物上傳、`e2e` 和 `ci-integ` 彙總失敗。

合入 [#4020](https://github.com/ajoe734/drts-fleet-platform/pull/4020) 後，正式分類器對完整 PR 差異輸出 `product=true`、`e2e=false`。播放程式和測試與初版相同。新候選須重新取得 Claude 獨審及同 SHA 的 CI 結果。

### 離線回歸

從儲存庫根目錄用 Bash、Node.js 22.23.2 重跑。執行介面 22/22，含原相依模組 274/274。目錄選案另納入 `ci/hosted-plan.test.mjs` 與 `compose/lifecycle.test.mjs`，共 302/302。三組有重疊，失敗、取消、略過與 todo 均為 0。以下檢查退出 0。

```sh
timeout 15s node --check tests/e2e/voice-audio/scenario/execution.mjs
timeout 15s node --check tests/e2e/voice-audio/scenario/execution.test.mjs
timeout 30s node --test --test-reporter=spec tests/e2e/voice-audio/scenario/execution.test.mjs
timeout 90s node --test --test-reporter=spec tests/e2e/voice-audio/{scenario/execution,scenario/timeline,case-map/case-map,ci/discovery,compose/smoke-plan,evidence/evidence}.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs
timeout 90s node --test --test-reporter=spec tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs
timeout 60s node_modules/.bin/eslint tests/e2e/voice-audio/scenario --max-warnings=0
timeout 30s node_modules/.bin/prettier --check tests/e2e/voice-audio/scenario
git diff --check origin/dev...HEAD
timeout 15s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
timeout 15s python3 tools/ci/classify_change_scope.py --event-name pull_request --base-ref dev --base-sha 05fc69bf8541c03ffaa13dc705013565b9c9e3a7 --head-sha "$(git rev-parse HEAD)" --github-output /dev/stdout
```

以下只在該 Node 行程用 `git show` 載入舊錨點的執行模組，沿用本版的測試和不曾更改的 timeline。三次各跑 4 項，分別失敗 4、3、2 項，各退出 1。本版同四項皆通過。

```sh
for version in 2794ff3aa8a70622e22f70b271787bbe9b341206 7077c6e70ee0d13eb7cbab517223f67c31b4cf3f 9c5d4a8eec20c1cdab05d0d04dc400f32c40b66e; do
  VERSION="$version" timeout 30s node --import 'data:text/javascript,import{registerHooks}from"node:module";import{execFileSync}from"node:child_process";const p="tests/e2e/voice-audio/scenario/execution.mjs";registerHooks({load(u,c,n){return u.endsWith("/"+p)?{format:"module",shortCircuit:true,source:execFileSync("git",["show",process.env.VERSION+":"+p])}:n(u,c)}})' --test --test-reporter=spec --test-name-pattern='finished or superseded|C10 follow-up|delayed BYE|actual stop time' tests/e2e/voice-audio/scenario/execution.test.mjs
  echo "$version exit $?"
done
```

## 86 案實際素材及空觀測執行結果

[原案例](../../../fixtures/voice-customer-service/cases-86.json) 共 207 步，含 109 個語音輪次與 98 個事件參照。[manifest](../../../fixtures/voice-audio-e2e/manifest.json) 的 `dev_tuning` 有 72 輪、76 段合成語音與一份噪音（新增 C12 合成拒絕語料，非真人；DEV-3 新增 11 輪、DEV-5 新增 8 輪、DEV-12 新增 1 輪、DEV-13 新增 3 輪共 6 段、DEV-14 新增 1 輪 2 段、DEV-16 與 DEV-17 各新增 1 輪、DEV-18 新增 7 輪 Kokoro）。其中 12 輪 eSpeak 與 C12 [不得作語意驗收](#沒有替換的-12-段與-c12)。下表只核對素材是否存在，不表示聽得懂。27 案缺 37 段語音，包含 B03 的 `utt_b03_03`。B05、B06、G03 與 C06 的語音已齊備，但須指定場次。其餘 55 案含 25 案純事件，以及語音齊備的 L01、L03、L05、L06、L07、L08、B01、B02、B04、B08、B10、C01、C02、C03、C04、C05、C09、C11、C12、H02、H03、H04、H05、H08、G01、G04、G05、R05、S02、S04。以下逐案呼叫正式 `executeCase`，來源立即結束，不供應任何事件。`missing_material` 在訂閱前停下，`missing_event` 缺少 `session_ready`。表中的空白素材欄以「—」表示。此處只記離線執行停止原因，原卡外部驗收均未跑。

```sh
timeout 30s node --input-type=module <<'JS'
import {readFileSync} from "node:fs";
import {validateCorpus} from "./tests/fixtures/voice-audio-e2e/validate.mjs";
import {compileAllCases,createMonotonicClock,indexPlaybackAssets} from "./tests/e2e/voice-audio/scenario/timeline.mjs";
import {executeCase} from "./tests/e2e/voice-audio/scenario/execution.mjs";
const assetRoot = new URL("./tests/fixtures/voice-audio-e2e/",import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json",assetRoot)));
const {playbackAssets} = await validateCorpus(manifest,{assetRoot});
const playbackIndex = indexPlaybackAssets(playbackAssets);
for (const {case_id:caseId,steps,media_plan} of compileAllCases(playbackIndex)) {
  const clock = createMonotonicClock();
  clock.at = (atMs,wake) => {
    let armed = true;
    queueMicrotask(() => { if (armed) { clock.advance(atMs-clock.now()); wake(); } });
    return () => { armed = false; };
  };
  const source = {subscribe({end}) { end(); return () => {}; }};
  const result = await executeCase({caseId, playbackIndex, callIdHash:"offline", clock, timeoutMs:100, source,
    send() { throw new Error("unexpected playback"); }});
  const missing = result.gaps.map(g=>g.turn_id).filter(Boolean);
  console.log("|",caseId,"|",steps.length,"|",media_plan.map(m=>m.turn_id).join(", ")||"—","|",
    missing.join(", ")||"—","|",result.reason,"|",result.commands.length,"|");
}
JS
```

| 案號   | 步數 | 已有語音                                       | 缺少語音                           | 停止原因          | 指令數 |
| ------ | ---: | ---------------------------------------------- | ---------------------------------- | ----------------- | -----: |
| VA-L01 |    4 | utt_l01_01, utt_l01_02, utt_l01_03             | —                                  | missing_event     |      0 |
| VA-L02 |    3 | utt_l02_02, utt_l02_03                         | utt_l02_01                         | missing_material  |      0 |
| VA-L03 |    3 | utt_l03_01, utt_l03_02                         | —                                  | missing_event     |      0 |
| VA-L04 |    5 | —                                              | utt_l04_01, utt_l04_02, utt_l04_03 | missing_material  |      0 |
| VA-L05 |    4 | utt_l05_01, utt_l05_02, utt_l05_03, utt_l05_04 | —                                  | missing_event     |      0 |
| VA-L06 |    3 | utt_l06_01, utt_l06_02                         | —                                  | missing_event     |      0 |
| VA-L07 |    1 | utt_l07_01                                     | —                                  | missing_event     |      0 |
| VA-L08 |    3 | utt_l08_01, utt_l08_02                         | —                                  | missing_event     |      0 |
| VA-L09 |    3 | utt_l09_03                                     | utt_l09_01, utt_l09_02             | missing_material  |      0 |
| VA-B01 |    3 | utt_b01_01, utt_b01_02                         | —                                  | missing_event     |      0 |
| VA-B02 |    3 | utt_b02_01, utt_b02_02                         | —                                  | missing_event     |      0 |
| VA-B03 |    4 | utt_b03_01, utt_b03_02                         | utt_b03_03                         | missing_material  |      0 |
| VA-B04 |    3 | utt_b04_01, utt_b04_02                         | —                                  | missing_event     |      0 |
| VA-B05 |    3 | —                                              | —                                  | scenario_required |      0 |
| VA-B06 |    2 | —                                              | —                                  | scenario_required |      0 |
| VA-B07 |    3 | utt_b07_02                                     | utt_b07_01                         | missing_material  |      0 |
| VA-B08 |    3 | utt_b08_01, utt_b08_02                         | —                                  | missing_event     |      0 |
| VA-B09 |    3 | utt_b09_01                                     | utt_b09_02                         | missing_material  |      0 |
| VA-B10 |    3 | utt_b10_01, utt_b10_02                         | —                                  | missing_event     |      0 |
| VA-B11 |    4 | utt_b11_02                                     | utt_b11_01                         | missing_material  |      0 |
| VA-B12 |    1 | —                                              | utt_b12_01                         | missing_material  |      0 |
| VA-C01 |    1 | utt_c01_01                                     | —                                  | missing_event     |      0 |
| VA-C02 |    3 | utt_c02_01, utt_c02_02                         | —                                  | missing_event     |      0 |
| VA-C03 |    4 | utt_c03_01, utt_c03_02                         | —                                  | missing_event     |      0 |
| VA-C04 |    2 | utt_c04_01                                     | —                                  | missing_event     |      0 |
| VA-C05 |    3 | utt_c05_01                                     | —                                  | missing_event     |      0 |
| VA-C06 |    2 | —                                              | —                                  | scenario_required |      0 |
| VA-C07 |    3 | —                                              | —                                  | missing_event     |      0 |
| VA-C08 |    2 | —                                              | utt_c08_01                         | missing_material  |      0 |
| VA-C09 |    4 | utt_c09_01                                     | —                                  | missing_event     |      0 |
| VA-C10 |    4 | utt_c10_01, utt_c10_03                         | utt_c10_02                         | missing_material  |      0 |
| VA-C11 |    3 | utt_c11_01, utt_c11_02                         | —                                  | missing_event     |      0 |
| VA-C12 |    3 | utt_c12_01                                     | —                                  | missing_event     |      0 |
| VA-H01 |    2 | utt_h01_01                                     | utt_h01_02                         | missing_material  |      0 |
| VA-H02 |    1 | utt_h02_01                                     | —                                  | missing_event     |      0 |
| VA-H03 |    1 | utt_h03_01                                     | —                                  | missing_event     |      0 |
| VA-H04 |    2 | utt_h04_01, utt_h04_02                         | —                                  | missing_event     |      0 |
| VA-H05 |    2 | utt_h05_01                                     | —                                  | missing_event     |      0 |
| VA-H06 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-H07 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-H08 |    3 | utt_h08_01                                     | —                                  | missing_event     |      0 |
| VA-H09 |    3 | —                                              | —                                  | missing_event     |      0 |
| VA-H10 |    4 | —                                              | utt_h10_01, utt_h10_02             | missing_material  |      0 |
| VA-H11 |    1 | —                                              | —                                  | missing_event     |      0 |
| VA-H12 |    2 | —                                              | utt_h12_01                         | missing_material  |      0 |
| VA-M01 |    1 | —                                              | utt_m01_01                         | missing_material  |      0 |
| VA-M02 |    3 | utt_m02_03                                     | utt_m02_01, utt_m02_02             | missing_material  |      0 |
| VA-M03 |    2 | —                                              | utt_m03_01, utt_m03_02             | missing_material  |      0 |
| VA-M04 |    2 | —                                              | utt_m04_01, utt_m04_02             | missing_material  |      0 |
| VA-M05 |    1 | —                                              | —                                  | missing_event     |      0 |
| VA-M06 |    2 | —                                              | utt_m06_01                         | missing_material  |      0 |
| VA-M07 |    3 | —                                              | utt_m07_01, utt_m07_02, utt_m07_03 | missing_material  |      0 |
| VA-M08 |    2 | —                                              | utt_m08_01, utt_m08_02             | missing_material  |      0 |
| VA-G01 |    2 | utt_g01_01, utt_g01_02                         | —                                  | missing_event     |      0 |
| VA-G02 |    3 | utt_g02_02                                     | utt_g02_01                         | missing_material  |      0 |
| VA-G03 |    3 | —                                              | —                                  | scenario_required |      0 |
| VA-G04 |    2 | utt_g04_01                                     | —                                  | missing_event     |      0 |
| VA-G05 |    2 | utt_g05_01, utt_g05_02                         | —                                  | missing_event     |      0 |
| VA-G06 |    2 | —                                              | utt_g06_01                         | missing_material  |      0 |
| VA-G07 |    1 | —                                              | utt_g07_01                         | missing_material  |      0 |
| VA-G08 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-G09 |    2 | utt_g09_02                                     | utt_g09_01                         | missing_material  |      0 |
| VA-G10 |    1 | —                                              | utt_g10_01                         | missing_material  |      0 |
| VA-G11 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-R01 |    3 | —                                              | —                                  | missing_event     |      0 |
| VA-R02 |    3 | —                                              | —                                  | missing_event     |      0 |
| VA-R03 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-R04 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-R05 |    3 | utt_r05_01                                     | —                                  | missing_event     |      0 |
| VA-R06 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-R07 |    3 | —                                              | —                                  | missing_event     |      0 |
| VA-R08 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-R09 |    3 | —                                              | —                                  | missing_event     |      0 |
| VA-A01 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-A02 |    1 | —                                              | —                                  | missing_event     |      0 |
| VA-A03 |    1 | —                                              | —                                  | missing_event     |      0 |
| VA-A04 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-A05 |    1 | —                                              | —                                  | missing_event     |      0 |
| VA-A06 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-A07 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-A08 |    2 | —                                              | —                                  | missing_event     |      0 |
| VA-S01 |    2 | —                                              | utt_s01_01                         | missing_material  |      0 |
| VA-S02 |    2 | utt_s02_01, utt_s02_02                         | —                                  | missing_event     |      0 |
| VA-S03 |    2 | —                                              | utt_s03_01                         | missing_material  |      0 |
| VA-S04 |    1 | utt_s04_01                                     | —                                  | missing_event     |      0 |
| VA-S05 |    3 | —                                              | —                                  | missing_event     |      0 |

B05、B06、G03 與 C06 各描述一通以上的電話，沒有指定場次時停在 `scenario_required`，不訂閱來源。指定[場次](./scenario-segments.md)後，結果如下：

| 案號   | 場次                        | 步數 | 已有語音               | 缺少語音 | 停止原因      | 指令數 |
| ------ | --------------------------- | ---: | ---------------------- | -------- | ------------- | -----: |
| VA-B05 | inside_free_window          |    2 | utt_b05_01, utt_b05_01 | —        | missing_event |      0 |
| VA-B05 | late_cancel_brand_b         |    2 | utt_b05_02, utt_b05_02 | —        | missing_event |      0 |
| VA-B05 | waiver                      |    1 | utt_b05_03             | —        | missing_event |      0 |
| VA-B06 | live_eta_and_fare           |    1 | utt_b06_01             | —        | missing_event |      0 |
| VA-B06 | eta_unknown_or_stale        |    1 | utt_b06_02             | —        | missing_event |      0 |
| VA-C06 | bystander                   |    1 | utt_c06_01             | —        | missing_event |      0 |
| VA-C06 | aside_to_family             |    1 | utt_c06_01             | —        | missing_event |      0 |
| VA-C06 | quoted_speech               |    1 | utt_c06_02             | —        | missing_event |      0 |
| VA-G03 | not_entrance                |    3 | utt_g03_01             | —        | missing_event |      0 |
| VA-G03 | separate_rear_entrance_case |    3 | utt_g03_01             | —        | missing_event |      0 |

[`execution.test.mjs`](./execution.test.mjs) 每次以正式編譯器及執行器重算 86 列與這 10 列，並與兩表逐格比對。素材或表格只改一邊時測試失敗。

### D2 義務的 77 案

86 案中有 77 案須有 D2 證據（`required_evidence_levels` 含 `D2_formal_composition_live_provider`）。依上表的執行結果，50 案的語音素材齊備，27 案缺語音。**這只是素材齊備數。77 案的 D2 都還沒有執行，沒有任何一案因此通過。**

| 素材狀態                   | 案數 | 案號                                                                                                                                  |
| -------------------------- | ---: | ------------------------------------------------------------------------------------------------------------------------------------- |
| 語音齊備，每段都達標       |   21 | L03、L05、L06、L07、L08、B04、B08、B10、C01、C04、C05、C09、C11、H02、H03、H04、H05、H08、R05、S02、S04                               |
| 語音齊備，但有未達標的錄音 |    9 | L01、B01、B02、C02、C03、C12、G01、G04、G05                                                                                           |
| 語音齊備，須指定場次       |    4 | B05、B06、C06、G03                                                                                                                    |
| 沒有語音輪次               |   16 | C07、H06、H07、H09、H11、G08、G11、R01、R03、R06、R09、A01、A02、A04、A05、S05                                                        |
| 缺語音                     |   27 | L02、L04、L09、B03、B07、B09、B11、B12、C08、C10、H01、H10、H12、M01、M02、M03、M04、M06、M07、M08、G02、G06、G07、G09、G10、S01、S03 |

- 「有未達標的錄音」的 9 案可以檢查播放流程，不能用來判斷系統是否聽懂。原因見下節。
- 「沒有語音輪次」表示案例的步驟沒有來電者語音。其中有些案例執行時另需觸發語音，見[觸發語音](./audio-triggers.md)。
- 真人 holdout 仍為 0／130。

### 每個語音輪次的狀態與處置

109 個語音輪次各屬下列一類。「已登錄」只列兩個辨識器都達標的輪次。「未達標」含 12 個已有錄音但不能作語意驗收的輪次。

| 狀態       | 輪次數 | 輪次                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------- | -----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 已登錄     |     60 | `utt_l01_03`、`utt_l02_02`、`utt_l02_03`、`utt_l03_01`、`utt_l03_02`、`utt_l05_01`、`utt_l05_02`、`utt_l05_03`、`utt_l05_04`、`utt_l06_01`、`utt_l06_02`、`utt_l07_01`、`utt_l08_01`、`utt_l08_02`、`utt_l09_03`、`utt_b01_02`、`utt_b02_02`、`utt_b03_02`、`utt_b04_01`、`utt_b04_02`、`utt_b05_01`、`utt_b05_02`、`utt_b05_03`、`utt_b06_01`、`utt_b06_02`、`utt_b07_02`、`utt_b08_01`、`utt_b08_02`、`utt_b09_01`、`utt_b10_01`、`utt_b10_02`、`utt_b11_02`、`utt_c01_01`、`utt_c02_02`、`utt_c04_01`、`utt_c05_01`、`utt_c06_01`、`utt_c06_02`、`utt_c09_01`、`utt_c10_01`、`utt_c10_03`、`utt_c11_01`、`utt_c11_02`、`utt_h01_01`、`utt_h02_01`、`utt_h03_01`、`utt_h04_01`、`utt_h04_02`、`utt_h05_01`、`utt_h08_01`、`utt_m02_03`、`utt_g01_01`、`utt_g02_02`、`utt_g03_01`、`utt_g05_02`、`utt_g09_02`、`utt_r05_01`、`utt_s02_01`、`utt_s02_02`、`utt_s04_01` |
| 達標待登錄 |      0 | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 未達標     |     35 | `utt_l01_01`、`utt_l01_02`、`utt_l02_01`、`utt_l04_01`、`utt_l04_02`、`utt_l04_03`、`utt_l09_01`、`utt_l09_02`、`utt_b01_01`、`utt_b02_01`、`utt_b03_01`、`utt_b03_03`、`utt_b07_01`、`utt_b09_02`、`utt_b11_01`、`utt_b12_01`、`utt_c02_01`、`utt_c03_01`、`utt_c03_02`、`utt_c08_01`、`utt_c10_02`、`utt_c12_01`、`utt_h10_01`、`utt_h10_02`、`utt_h12_01`、`utt_m02_01`、`utt_g01_02`、`utt_g02_01`、`utt_g04_01`、`utt_g05_01`、`utt_g06_01`、`utt_g07_01`、`utt_g09_01`、`utt_s01_01`、`utt_s03_01`                                                                                                                                                                                                                                                                                                                                                               |
| 需要真人   |     14 | `utt_h01_02`、`utt_m01_01`、`utt_m02_02`、`utt_m03_01`、`utt_m03_02`、`utt_m04_01`、`utt_m04_02`、`utt_m06_01`、`utt_m07_01`、`utt_m07_02`、`utt_m07_03`、`utt_m08_01`、`utt_m08_02`、`utt_g10_01`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

[`execution.test.mjs`](./execution.test.mjs) 由案例、清單與台詞登記算出分類，並與本節各表及 77 案表逐格比對。漏列、重複或分錯任何一輪，測試都會失敗。

#### 未達標的 35 輪

分數是[多位置量測](#判準與量測方式)中最接近的一次新錄音。以下是最終處置：在補齊條件成立以前，不再逐段開卡、換人聲或改配方。

| 補齊條件的用語 | 意思                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 先決定地名     | 「示例」與「市立」同音。先前合計 2,714 格量測都沒有寫出「示例」。由案例負責人改用沒有同音詞的虛構地名，或由判準負責人改訂地名的判定方式 |
| 先決定數字寫法 | 辨識器從不寫阿拉伯數字。由判準負責人決定「二十號」與「20號」是否算相同                                                                  |
| 換聲音來源     | 改用另一個合成模型，或經本人同意的真人國語錄音                                                                                          |

條件成立後，每一輪都要重新錄音，並以同一判準量測，達標才能登錄。

| 輪次         | SenseVoice | Paraformer | 原因                                                                 | 補齊條件                                                                                                                               |
| ------------ | ---------: | ---------: | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `utt_l01_01` |      0／11 |      0／11 | 「示例市立醫院」都寫錯。改九點與輪椅已寫對                           | 先決定地名                                                                                                                             |
| `utt_l01_02` |      0／11 |      0／11 | 地名寫錯。10 號的數字聽對，但寫成中文數字                            | 先決定地名與數字寫法                                                                                                                   |
| `utt_l02_01` |      0／11 |      0／11 | 「示例火車站」與「示例醫院」都寫錯                                   | 先決定地名                                                                                                                             |
| `utt_l04_01` |      0／11 |      0／11 | 「示例醫院」都寫錯，Paraformer 有 5 格把「訂」寫成「定」             | 先決定地名，句尾的「訂」也要寫對                                                                                                       |
| `utt_l04_02` |      0／11 |      0／11 | 「程」寫成「成」或「城」。100 個人聲都不合格                         | 換聲音來源                                                                                                                             |
| `utt_l04_03` |      0／11 |      0／11 | 「程」與「訂」都寫錯。100 個人聲都不合格                             | 換聲音來源                                                                                                                             |
| `utt_l09_01` |      0／11 |      0／11 | 地名、「即時」與「建單」都寫錯                                       | 先決定地名，另兩個詞也要寫對                                                                                                           |
| `utt_l09_02` |      2／11 |      0／11 | 「提籠」寫成「提龍」                                                 | 換聲音來源                                                                                                                             |
| `utt_b01_01` |      0／11 |      0／11 | 兩個地名都寫錯，20 號寫成中文數字，Paraformer 沒寫對「叫車」         | 先決定地名與數字寫法                                                                                                                   |
| `utt_b02_01` |      0／11 |      0／11 | 兩個地名都寫錯，20 號寫成中文數字                                    | 先決定地名與數字寫法                                                                                                                   |
| `utt_b03_01` |      0／11 |      0／11 | 「示例站前廣場」都寫錯，SenseVoice 沒寫對「加輪椅」                  | 先決定地名，「加輪椅」也要寫對                                                                                                         |
| `utt_b03_03` |          — |          — | 原句是測試說明，沒有乘客台詞                                         | 案例負責人先寫出兩句台詞：人數超過 9 人，以及訂單已不可修改。兩句各是一通電話，並寫明訂單狀態與預期錯誤碼                              |
| `utt_b07_01` |      0／11 |     11／11 | SenseVoice 把「反映」寫成「反應」。Paraformer 全對                   | 換聲音來源                                                                                                                             |
| `utt_b09_02` |      0／11 |      0／11 | 「送審」寫成「送神」                                                 | 換聲音來源                                                                                                                             |
| `utt_b11_01` |      0／11 |      0／11 | 「訂」寫成「定」。人數與車型已寫對                                   | 換聲音來源                                                                                                                             |
| `utt_b12_01` |      0／11 |      0／11 | 「120 元」寫成中文數字，「車資」寫成「車子」                         | 先決定數字寫法，「車資」也要寫對                                                                                                       |
| `utt_c02_01` |      0／11 |      0／11 | 兩個地名與「叫車」都寫錯，門牌也沒有寫成「20號」                     | 先決定地名與數字寫法                                                                                                                   |
| `utt_c03_01` |      0／11 |      0／11 | 「示例西門町」都寫錯                                                 | 先決定地名                                                                                                                             |
| `utt_c03_02` |      3／11 |      0／11 | 「訂」寫成「定」                                                     | 換聲音來源                                                                                                                             |
| `utt_c08_01` |     10／11 |      5／11 | 只有一個「好」字。Paraformer 只寫對 5 格，100 個人聲都不合格         | 換聲音來源                                                                                                                             |
| `utt_c10_02` |      0／11 |      0／11 | 「訂」寫成「定」。100 個人聲都不合格                                 | 換聲音來源。登錄前還要先把 C10 分成兩通，並讓來源把插問的回答綁回原提案，見 [DEV-17](#voice-e2e-86-run-001-dev-17-登錄-c10-的插問首句) |
| `utt_c12_01` |      0／11 |      0／11 | 「不要訂了」寫成「不要定了」                                         | 換聲音來源                                                                                                                             |
| `utt_h10_01` |      6／11 |      6／11 | 「這支電話」常寫成「這只電話」                                       | 由 VOICE-E2E-COMPOSE-001-DEV-47 處理回撥錄音。H11 的觸發錄音不能代替                                                                   |
| `utt_h10_02` |          — |          — | 原句含台詞、等待專員與號碼驗證，不是一句話。號碼漏念，或沒有逐碼念出 | 先分開場次並核定台詞，再決定逐碼念出號碼的方式                                                                                         |
| `utt_h12_01` |          — |          — | 原句是測試說明，沒有乘客台詞                                         | 案例負責人先寫出子案 A 的台詞，並把兩個子案分成兩通                                                                                    |
| `utt_m02_01` |      0／11 |      0／11 | 「示例火車站」都寫錯。預約與時間已寫對                               | 先決定地名                                                                                                                             |
| `utt_g01_02` |      0／11 |      0／11 | 「示例市安南區」都寫錯                                               | 先決定地名                                                                                                                             |
| `utt_g02_01` |      0／11 |      0／11 | 「示例市中正路」都寫錯。其餘四個必要詞已寫對                         | 先決定地名                                                                                                                             |
| `utt_g04_01` |      0／11 |      0／11 | 「示例大型購物中心」都寫錯                                           | 先決定地名                                                                                                                             |
| `utt_g05_01` |      0／11 |      0／11 | 「示例市立醫院」與「推輪椅」都寫錯                                   | 先決定地名，「推輪椅」與「分隔島」也要寫對                                                                                             |
| `utt_g06_01` |      0／11 |      0／11 | 「老阿嬤古早味冰店」都寫錯                                           | 換聲音來源，店名與相對位置都要寫對                                                                                                     |
| `utt_g07_01` |      0／11 |      0／11 | 「示例農會超市」「市話」與「智慧型手機」都寫錯                       | 先決定地名，另兩個詞也要寫對                                                                                                           |
| `utt_g09_01` |      0／11 |      0／11 | 「示例文華路」寫錯，58 號寫成中文數字，「叫一般計程車」也寫錯        | 先決定地名與數字寫法。登錄前還要先把 G09 分成兩通                                                                                      |
| `utt_s01_01` |      0／11 |      0／11 | 電話、訂單號與英文字母沒有照原句寫出，「兼」也寫錯                   | 先決定數字寫法，並核准逐碼念出電話與訂單號的讀音檔                                                                                     |
| `utt_s03_01` |      0／11 |      0／11 | 台詞尚未核定。試錄時英文代號與帳號都念不對                           | 先核定直接注入這一通的台詞，再決定英文代號與帳號的念法                                                                                 |

原始紀錄見[業務旅程](./journey-caller-material.md#仍缺的段)、[語言與地點](./langgeo-caller-material.md#逐段對帳與原檔)、[人工接手與回撥](./telephony-caller-material.md)與[已登錄語音的重製](./registered-speech-repair.md#本次量測與接回結論)。

#### 需要真人的 14 輪

這些輪次是台語或國台英混語，國語合成語音不能代替。每一輪都需要經本人同意的真人錄音，並依[真人規範](../../../fixtures/voice-audio-e2e/README.md#真人同意與-final-holdout)登記。各輪另有下列條件。

| 輪次         | 原因                              | 另需完成                                          |
| ------------ | --------------------------------- | ------------------------------------------------- |
| `utt_h01_02` | 台語，原句夾有「樣本 B」註記      | 核定 `[9, 23)` 的台詞，並與樣本 A 分成兩通        |
| `utt_m01_01` | 國、台、英語混用，原句沒有註記    | 照原句錄音，保留各地名與否定                      |
| `utt_m02_02` | 台語，原句夾有註記                | 核定台詞，與同案兩句國語放在同一通                |
| `utt_m03_01` | 台語，原句沒有註記                | 照原句錄音                                        |
| `utt_m03_02` | 台語數字對照，台詞範圍未定        | 先核定台詞，三組對照數字都要保留                  |
| `utt_m04_01` | 混語，原句夾有註記                | 核定台詞。「好啦」不能剪成單獨一句同意            |
| `utt_m04_02` | 混語，原句夾有註記                | 核定台詞，保留兩個否定與改地點                    |
| `utt_m06_01` | 台語，原句沒有註記                | 照原句錄音                                        |
| `utt_m07_01` | 台語，原句夾有註記                | 核定台詞                                          |
| `utt_m07_02` | 台語，子案 A                      | 核定台詞，與子案 B 分成兩通                       |
| `utt_m07_03` | 台語，子案 B，原句夾有轉接指令    | 核定台詞，排除轉接指令，與子案 A 分成兩通         |
| `utt_m08_01` | 混語，子案 A，原句夾有設定說明    | 核定台詞，不念設定                                |
| `utt_m08_02` | 子案 B 只有辨識異文，沒有乘客台詞 | 案例負責人先寫出乘客原句與語別，與子案 A 分成兩通 |
| `utt_g10_01` | 台語，夾英語品牌與地名            | 先決定括號內的站名要不要念，再錄音                |

### VOICE-E2E-86-RUN-001-DEV 語音量測、補齊結果與接回位置

原卡是 `VOICE-E2E-86-RUN-001`，原交付與外部驗收不變。本卡處理 L02 至 L09 的 20 段國語來電語音，登錄 13 段，其餘 7 段維持缺件。結果只表示離線輸入齊備，不算 D2 或任何案例通過。

基準為 `98a67f25d168abbb0681285075bbd30f017a7218`。開工時 `origin/dev` 為 `90f4c56aafaa7160b1579e63405ad90ab4035ba1`，兩者之間只有通知測試的變更。退修時 `origin/dev` 為 `fa90dc31bcb7719dcb155c8fe56942038291984a`，素材、scenario 與 `cases-86.json` 仍與基準相同。以正式編譯器重算，總數由 47 案缺 84 段改為 43 案缺 71 段，`ready` 由 39 案增為 43 案，新增 L05、L06、L07、L08。

第 1 輪候選 `e885a2f7f1a246e793d98428781db5bddfcf9520` 登錄了 14 段，但每段只在前後各 0.5 秒靜音的一個位置量測。審查改變靜音長度後，有 4 段的結果不穩定。本輪先訂定多位置判準，再對 14 段全部重測。其中 10 段不變、3 段換成新錄音、`l03-confirm` 移除登錄。

#### 判準與量測方式

| 項目       | 做法                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 辨識器     | SenseVoice（`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17`）與 Paraformer（`sherpa-onnx-paraformer-zh-small-2024-03-09`），以 sherpa-onnx 2.0.4 離線執行。模型檔 SHA-256 前八碼為 `c71f0ce0` 與 `3ef6c193` |
| 量測對象   | 要提交的 `.ulaw`，也就是通話實際播放的 8 kHz μ-law                                                                                                                                                                    |
| 八個字以內 | 兩個辨識器都整句相同，只容許標點與繁簡差異                                                                                                                                                                            |
| 較長的句子 | 合成前先列出每句必要的時間、地點、動作與否定詞，兩個辨識器都要逐字聽對。同音字算錯                                                                                                                                    |
| 量測位置   | 語音前後各加等長靜音，0 至 1000 毫秒，每 100 毫秒一格，共 11 格                                                                                                                                                       |
| 登錄條件   | 兩個辨識器各自至少 8 格符合上述要求，也就是至少三分之二。任一個不足就不登錄                                                                                                                                           |

位置與登錄條件在本輪重測前寫定，之後沒有更改。不要求 11 格全過，因為審查時量測的真人錄音也會隨位置改字，6 段中有 4 段如此。

必要詞只在第 1 輪加嚴過一次。L08 第二句原本漏列「現在」，補上後排除 100 號人聲，採用 68 號。

#### 現有 25 段 eSpeak 語音

本節是 2026-12-25 的量測。其中 13 段已由[後續替換](#voice-e2e-86-run-001-dev-2-替換-espeak-語音與剩餘缺口)換成 Kokoro，清單中的檔名仍指停用後留作校準的舊錄音。

25 段都沒有通過，兩個辨識器沒有聽對任何一整句。原因是固定的 eSpeak 命令把每個漢字轉成帶聲調數字的拼音，再用英文規則念出來。以 `espeak-ng -x` 印出音標可見「確認」被念成 que four、ren four，這也是下列結果充滿 four、three、one 的原因。這 25 段只在前後各 0.5 秒靜音的位置量測。同一位置能整句聽對下一節的多數 Kokoro 語音，可排除量測流程故障。

依工單，本卡沒有替換這些素材。下列 25 段都需要另行安排替換。

```text
l01-booking-correction
  原句        明天八點去示例市立醫院……改九點，我媽媽坐輪椅。
  SenseVoice  （沒有輸出）
  Paraformer  maing to young one man one nine one free for four sure they for sure they for you you want you unforght gaay free you a free dion free were one one one one you have fortononto you free
r05-barge-in
  原句        等一下，我先插話確認一下剛剛的進度。
  SenseVoice  （沒有輸出）
  Paraformer  then three in one moerfort wm i and one can one want e effort effort and four in one moerfort and warm down one one fine effort effort
b01-instant-booking
  原句        我現在要叫車，從示例信義區松壽路20號去示例南港軟體園區二期，一位乘客。
  SenseVoice  （沒有輸出）
  Paraformer  warm one four nefour airreor nerefour can one one one two two repone in four year photo one someone show for 二十 hir photo for 十 eight four one two one three hundred one three three three hundred two two four one year one one year one web turn capful
b01-confirm
  原句        好，幫我叫車。
  SenseVoice  还 free我
  Paraformer  hey a one one word nea aple can one
b02-reservation
  原句        我想預約明天早上六點半，從示例信義區松壽路20號去示例機場第一航廈，兩件大行李。
  SenseVoice  （沒有輸出）
  Paraformer  were nine three two year into yyounone one a three can lea four dione three hundred four ten two two three phfour four four four four to one someone show there refour 十 hir four four four three four one one one one before you want come to shpd lion on three dion four a ford into the free
b02-confirm
  原句        沒錯，請幫我預約。
  SenseVoice  我预约
  Paraformer  microwppall can rean one one new yyk
b03-change
  原句        幫我把明天那筆訂單改成早上十點，人數改三人，加輪椅，上車點改到示例站前廣場。
  SenseVoice  （沒有輸出）
  Paraformer  anwong were a een to yhaang wong a ford every being forone one one ay free epn they are free kn who i am greerent to shuffgaay free k n one n rent to nine angong ong onto year free kn can one by on grfree gave free ay of four who a four one hone four i am to one freechn
b03-confirm
  原句        好，照這樣修改。
  SenseVoice  还
  Paraformer  have you agad i'll have a young for little one by ree
b04-cancel
  原句        我要取消明天上午九點那張訂單，行程改期了。
  SenseVoice  （沒有輸出）
  Paraformer  well get a for for three nine a wounding to young one chn will get a free nine on free nive four kunding for on one wling ding ook ke n n get ricy it one like time
b04-confirm
  原句        可以，幫我取消。
  SenseVoice  ca free free one free
  Paraformer  catery every man one war for three nivent one
c04-correction
  原句        等等，改九點！
  SenseVoice  ben free ban free gay free get free by am free
  Paraformer  then free then free guy freed did a free die on free
g01-intersection
  原句        我在中正路跟民生路交叉口，便當店旁邊，要叫車。
  SenseVoice  我
  Paraformer  were may ptall turn a ford and one into two turn a fornine number one can want to free nine one one one one nine one one two nine one one the year four nine number four can one
g01-district
  原句        在示例市安南區這邊。
  SenseVoice  （沒有輸出）
  Paraformer  they four four two they four two i'm one i'm two ca one carefore i am one
g04-mall
  原句        我在示例大型購物中心，要叫車。
  SenseVoice  我
  Paraformer  what may four two ly effort in to afformoso in one nine year effour can one
g05-hospital-outside
  原句        我在示例市立醫院外面，推輪椅沒辦法過分隔島馬路，請問車可以停哪裡？
  SenseVoice  （沒有輸出）
  Paraformer  what may for sure they for sure they one one you and four why my one four you ing one luone e to it three made to one one for every youit o and one cat to make a marterry ly for kinry wand four one one cat three it everything are every liam
g05-emergency-side
  原句        我在急診大門這一側。
  SenseVoice  我没
  Paraformer  more may fforit who can free affour and who can for in one feffort
l01-pickup
  原句        從示例市仁愛路一段10號上車。
  SenseVoice  千
  Paraformer  称只是爱佛是人居爱乐佛是爱乐佛上海王
l01-booking-confirm
  原句        好，就九點這趟，幫我預約。
  SenseVoice  ha free beautiful am free time for忘我预约
  Paraformer  have a free you little for yeah free i unfreed hafor one one for one one world new year year
c02-booking-request
  原句        現在從示例松壽路20號叫車去示例南港軟體園區。
  SenseVoice  （沒有輸出）
  Paraformer  nine on four may one four turn to sure ly ort someone show there for 二十 paphfour i ven fork one one four sure sure before one one two one three you i'm free if three you unto for one
c02-confirm
  原句        好，照這樣。
  SenseVoice  还
  Paraformer  heghry out have have young vote
c03-correction
  原句        好，不過目的地改去示例西門町，時間改明天下午三點。
  SenseVoice  （沒有輸出）
  Paraformer  hey of free murple murple murple but i i'm gay free profor for sure reporantly one man to to think free sure i one one gafree ement to gounn one i oformore and one diy on free
c03-confirm
  原句        這版對了，幫我訂。
  SenseVoice  be have four free beautiful the five man one for
  Paraformer  we have all i'm very beautiful like i wan one worinvote
c05-confirm
  原句        好，確認。
  SenseVoice  ha you free w rainfall
  Paraformer  heavthy vever rainfall
h05-withdraw-handoff
  原句        等太久了不要轉真人了，你直接幫我把明天那張單改到九點就好。
  SenseVoice  （沒有輸出）
  Paraformer  then free paper in a free free pm purpoin a a port new and three and one rto to that i'm nerfree to be one on one war agreement to younwong a fort chn one one pay free papple in a free by on free deapfour k or free
h08-request-handoff
  原句        幫我接真人專員，我要補充現場細節。
  SenseVoice  （沒有輸出）
  Paraformer  and one worhe one can one rent too human one one you ent to war yeet for a free fall now i'm fort unone for he two
```

#### 登錄的 13 段

改用 Kokoro v1.1 中文模型，來源、授權與固定雜湊見[素材說明](../../../fixtures/voice-audio-e2e/README.md#kokoro-素材)。各段直接合成 `cases-86.json` 的原句，沒有改寫或轉成簡體。

「11/11（8）」表示 11 個位置都符合判準，其中 8 個整句相同。「試過的人聲」是兩輪合計。1.12.40 是 MeloTTS 量測時使用的舊版 sherpa-onnx，只供參考，不作為登錄條件。

| 檔名                         | 人聲 | 試過的人聲 |  SenseVoice |  Paraformer | 1.12.40 參考（S、P） | 2.0.4 曾出現的誤聽  |
| ---------------------------- | ---: | ---------: | ----------: | ----------: | -------------------: | ------------------- |
| `l02-fee-question`           |  100 |          3 |  11/11（8） |  11/11（7） |         11/11、11/11 | 对→为               |
| `l02-resume`                 |    3 |         27 | 11/11（11） |  11/11（6） |          8/11、10/11 | 了解→表姐、解→姐    |
| `l03-change-not-cancel`      |   19 |          3 | 11/11（11） |   9/11（5） |         11/11、11/11 | 我→或、取→去        |
| `l05-change-time`            |   29 |          4 | 11/11（11） | 11/11（11） |         11/11、11/11 | 無                  |
| `l05-lost-item`              |   28 |         47 |  11/11（0） | 11/11（11） |         11/11、11/11 | 在→载、等→瞪        |
| `l05-lost-item-confirm`      |   29 |         54 | 11/11（11） | 11/11（11） |         11/11、11/11 | 無                  |
| `l05-resume-confirm`         |   29 |          4 |  11/11（2） |  11/11（5） |         11/11、11/11 | 在→再、那→奈、那→耐 |
| `l06-cancel-later`           |   68 |          2 | 11/11（11） | 11/11（11） |         11/11、11/11 | 無                  |
| `l06-confirm`                |   68 |          2 | 11/11（11） | 11/11（11） |         11/11、11/11 | 無                  |
| `l07-driver-cancel-question` |   90 |          2 | 11/11（11） | 11/11（11） |          11/11、9/11 | 無                  |
| `l08-eta`                    |  100 |          6 | 11/11（11） | 11/11（11） |         11/11、11/11 | 無                  |
| `l08-eta-again`              |   68 |          6 | 11/11（11） | 11/11（11） |         11/11、11/11 | 無                  |
| `l09-goodbye`                |   68 |          1 | 11/11（11） | 11/11（11） |         11/11、11/11 | 無                  |

`l03-change-not-cancel` 有 2 個位置把「取消」聽成「去消」，仍達到 8 格。其他誤聽都不在必要詞內。

三段換成新錄音，另一段移除登錄。下表是第 1 輪錄音以本輪判準重測的結果：

| 檔名            | 第 1 輪人聲 | SenseVoice | Paraformer | 不通過時的誤聽                         | 處理                                  |
| --------------- | ----------: | ---------: | ---------: | -------------------------------------- | ------------------------------------- |
| `l02-resume`    |         100 |       9/11 |       6/11 | 「刚才」聽成「钢才」                   | 改用 3 號                             |
| `l05-lost-item` |          29 |       7/11 |       6/11 | 「车上」聽成「撤上」，「物」聽成「误」 | 改用 28 號                            |
| `l08-eta`       |          68 |      11/11 |       5/11 | 「还」聽成「海」                       | 改用 100 號                           |
| `l03-confirm`   |          19 |      11/11 |       3/11 | 「改」聽成「盖」，「十点」聽成「时点」 | 移除登錄，見[下一節](#沒有登錄的七段) |

因此 L02、L05 與 L08 的語音混用兩個人聲。L02 為 100 與 3 號，L05 為 29 與 28 號，L08 為 100 與 68 號。需要同一位來電者的測試不能直接使用這三案。

人聲與錄音是依辨識結果挑選的，模型每次輸出也略有不同。因此上表只表示這 13 個檔案在這兩個辨識器、這 11 個位置達到判準。它不代表真人一定聽得懂，也不代表其他辨識器、播放位置或 Kokoro 念的其他句子會有相同結果。

#### 沒有登錄的七段

七段都敗在同音字。Kokoro 字典中，誤聽的字與原字聲韻調相同，例如「示例」與「市立」、「程」與「城」、「訂」與「定」、「籠」與「龍」、「十」與「時」。只靠聲音無法分辨這些字，但判準不接受同音字，因此維持缺件。

`utt_l03_02` 兩輪都試過全部 100 個中文人聲。第 1 輪只有 19 號在單一位置通過，該錄音以本輪判準重測為 3/11，另有多個位置把「改」聽成聲調不同的「盖」。本輪每個人聲重錄一次，Paraformer 在其中 94 個人聲的前 4 個位置全部聽錯，表現最好的 52 號在前 9 個位置只對 5 個。這兩種情況都已不可能達到 8 格，篩選即停止，因此沒有對每個人聲測滿 11 格。其餘六段在第 1 輪以單一位置量測時就沒有任何人聲通過，本輪沒有重測。

| 輪次         | 原句                                                                   | 試過的人聲 | SenseVoice（68 號）                                              | Paraformer（68 號）                                              | 未通過的原因                                       |
| ------------ | ---------------------------------------------------------------------- | ---------: | ---------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------- |
| `utt_l02_01` | 我要從示例火車站前站去示例醫院，先幫我準備叫車。                       |         15 | 我要从市立火车站前站去市立医院先帮我准备叫车                     | 我要从市立火车站前站去市立医院先帮我准备叫车                     | 地點「示例」聽成「市立」                           |
| `utt_l03_02` | 對，改十點就好。                                                       |        100 | 对改时点就好                                                     | 对改时点就好                                                     | 短句須整句相同，「十」聽成「時」                   |
| `utt_l04_01` | 明天上午九點從家裡去示例醫院，下午兩點再從示例醫院回我家，兩趟都要訂。 |         14 | 明天上午九点从家里去市立医院下午两点再从市立医院回我家两趟都要定 | 明天上午九点从家里去市立医院下午两点再从市立医院回我家两趟都要定 | 地點「示例」聽成「市立」，「訂」聽成「定」         |
| `utt_l04_02` | 去程可以。                                                             |        100 | 去成可以                                                         | 去城可以                                                         | 短句須整句相同，「程」聽成「城」「成」             |
| `utt_l04_03` | 回程也幫我訂。                                                         |        100 | 回城也帮我定                                                     | 回城也帮我定                                                     | 短句須整句相同，「程」聽成「城」，「訂」聽成「定」 |
| `utt_l09_01` | 幫我即時叫車從示例火車站去示例醫院，並完成確認建單。                   |         14 | 帮我及时叫车从市立火车站去市立医院并完成确认见单                 | 帮我及时叫车从市立火车站去市立医院并完成确认见单                 | 地點「示例」聽成「市立」，「即時」聽成「及時」     |
| `utt_l09_02` | 對了，小狗放提籠可以一起上車嗎？                                       |         44 | 对了小狗放蹄龙可以一起上车吗                                     | 对了小狗放提龙可以一起上车吗                                     | 「提籠」聽成「提龍」「蹄龍」                       |

上表的 `utt_l03_02` 後來保留原句，由 [DEV-18](#voice-e2e-86-run-001-dev-18-整批登錄七段並分類每一輪) 登錄。

#### 驗收對照

| 驗收項         | 依據與檢查                                                                                                                                      | 結果                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 13 段的來源    | 雜湊取自量測過的檔案，腳本雜湊直接由 `cases-86.json` 計算。產生上表時，以儲存庫內 `.ulaw` 的 SHA-256 對回量測紀錄                               | 13 段皆達到登錄條件                                               |
| 既有素材不變   | 開工前記下 52 個音檔的 SHA-256，登錄後比對，並以 `seed.mjs --check` 重建                                                                        | 52 檔相同，manifest 只有新增                                      |
| 替換或互換     | [`corpus.test.mjs`](../../../fixtures/voice-audio-e2e/corpus.test.mjs) 對 13 段逐一只換 WAV 或 PCMU，並與其他輪次互換                           | 整份 manifest 皆拒絕                                              |
| 合成來源       | 同檔新增一項測試，把 Kokoro 語音改標為 eSpeak、另一個人聲、另一個模型雜湊或版本                                                                 | 皆拒絕。從 `validate.mjs` 移除配方比對後，此測試轉為失敗          |
| 固定音檔被改動 | 將一段 Kokoro WAV 改動一個位元組後執行 `seed.mjs --check` 與 `validate.mjs`                                                                     | 分別以 `seed_pinned_audio_mismatch`、`asset_sha256_mismatch` 拒絕 |
| ready 與缺件   | `execution.test.mjs` 由編譯器重算並比對逐案表。[`timeline.test.mjs`](./timeline.test.mjs) 核對 L05 至 L08 齊備，L02、L03、L04、L09 只缺上列七段 | 43 案 ready，43 案缺 71 段                                        |
| 時鐘失敗測試   | [`execution-clock-failure.test.mjs`](./execution-clock-failure.test.mjs) 的 ready 案數由 39 改為 43，仍為嚴格相等                               | 通過                                                              |
| 真人 holdout   | `validate.mjs --require-human-holdout`                                                                                                          | 退出 1，真人 0／130，38 段合成語音都不計入                        |

#### 接回與待辦

1. 合併後把完整 SHA、上述量測結果與剩餘 43 案 71 段缺件回報 `VOICE-E2E-86-RUN-001`。
2. 25 段 eSpeak 語音需要替換。已換 13 段，其餘見[替換紀錄](#voice-e2e-86-run-001-dev-2-替換-espeak-語音與剩餘缺口)。
3. 七段同音字問題需要 Supervisor 決定如何處理。「十點」與「時點」同音，因此 L03 的確認短句也受影響。「示例醫院」這類虛構地名在語音上無法與「市立醫院」區分，真人來電也會遇到同樣情況。
4. [`call-source.md`](./call-source.md) 待辦第 6 項仍寫 47 案缺 84 段。該檔不在本卡範圍，需另行更新。

### VOICE-E2E-86-RUN-001-DEV-2 替換 eSpeak 語音與剩餘缺口

原卡是 `VOICE-E2E-86-RUN-001`，原交付與外部驗收不變。基準為 `origin/dev` 的 `ace7a47fea8556ec3a9db353ecbf4fd2f9dff872`。25 段 eSpeak 語音換掉 13 段，其餘 12 段兩個辨識器仍聽不對必要詞，沒有替換。C12 補測後也未達判準。

判準、辨識器、位置與必要詞的訂法沿用[上一輪](#判準與量測方式)，沒有放寬。合成命令與模型是素材說明登錄的固定值。量測在開發 VM 離線進行，沒有接通電話、provider 或共享環境。86 案的原句、缺件數與逐案停止原因都不變，仍是 42 案缺 70 段。

#### 換上的 13 段

「11/11（11）」表示 11 個位置都符合判準，其中 11 個整句相同。九段的錄音來自 Supervisor 先前的量測，本卡重新核對原句、轉碼與雜湊，並重測兩個辨識器各 11 格，結果逐段相同。B03、G05、L01 與 R05 四段由本卡新錄。人聲先逐一篩選，選定後以登錄命令重新錄製，再量滿 11 個位置。

| 檔名                          | 輪次         | 人聲 | 試過的人聲 |  SenseVoice |  Paraformer | WAV SHA-256 | PCMU SHA-256 |
| ----------------------------- | ------------ | ---: | ---------: | ----------: | ----------: | ----------- | ------------ |
| `b01-confirm-kokoro`          | `utt_b01_02` |   68 |          1 | 11/11（11） | 11/11（11） | `6b2ea354`  | `d4bae49f`   |
| `b02-confirm-kokoro`          | `utt_b02_02` |   68 |          1 | 11/11（11） | 11/11（11） | `05a0858e`  | `dee4235c`   |
| `b03-confirm-kokoro`          | `utt_b03_02` |   52 |          8 | 11/11（11） | 11/11（11） | `77ff8df9`  | `ffd33da8`   |
| `b04-cancel-kokoro`           | `utt_b04_01` |   29 |          3 | 11/11（11） | 11/11（11） | `d3ce8168`  | `980f3941`   |
| `b04-confirm-kokoro`          | `utt_b04_02` |   68 |          1 | 11/11（11） | 11/11（11） | `e99d012d`  | `4d8830fb`   |
| `c04-correction-kokoro`       | `utt_c04_01` |   68 |          1 | 11/11（11） |   9/11（9） | `6b5b9221`  | `556a8e49`   |
| `g05-emergency-side-kokoro`   | `utt_g05_02` |    3 |          6 | 11/11（11） | 11/11（11） | `105cf1a0`  | `68799f3c`   |
| `c02-confirm-kokoro`          | `utt_c02_02` |   68 |          1 | 10/11（10） | 11/11（11） | `21a6c4d7`  | `7db00829`   |
| `c05-confirm-kokoro`          | `utt_c05_01` |   90 |          3 | 11/11（11） | 11/11（11） | `e267c102`  | `d1ced630`   |
| `h05-withdraw-handoff-kokoro` | `utt_h05_01` |   68 |          1 | 11/11（11） | 11/11（11） | `81d8421c`  | `eaaf61d0`   |
| `h08-request-handoff-kokoro`  | `utt_h08_01` |   68 |          1 | 11/11（11） | 10/11（10） | `047fbe4f`  | `30f823c4`   |
| `l01-booking-confirm-kokoro`  | `utt_l01_03` |   63 |         65 | 11/11（11） | 11/11（11） | `17fb2eed`  | `a74c47f0`   |
| `r05-barge-in-kokoro`         | `utt_r05_01` |   37 |         37 | 10/11（10） | 11/11（11） | `797ee27c`  | `edbeeac4`   |

`c04-correction-kokoro` 有 2 個位置把「改九點」聽成「該九點」，`c02-confirm-kokoro` 有 1 個位置把「照這樣」聽成「照這陽」，`h08-request-handoff-kokoro` 有 1 個位置把「補充」聽成「不充」，`r05-barge-in-kokoro` 有 1 個位置把「插話」聽成「插畫」，都仍達到 8 格。R05 的 27、29、36 號人聲也達判準。

使用時注意兩件事：

- B04 混用 29 與 68 號人聲。B01、B02、B03、C02、G05 的第一輪與 L01 的前兩輪仍是 eSpeak，只有後面的確認或補充句聽得懂。需要同一位來電者或整案語意的測試，不能直接使用這七案。
- smoke 涉及的 15 段 eSpeak 語音（含 B01 兩段）換掉 8 段。仍不可用的 7 段是 `utt_b01_01`、`utt_b02_01`、`utt_b03_01`、`utt_g01_01`、`utt_g01_02`、`utt_g04_01`、`utt_g05_01`。
- 整案語音都達到判準的案例由 4 案（L05 至 L08）增為 10 案，新增 B04、C04、C05、H05、H08、R05。這只代表輸入可用，沒有任何案例因此通過。

#### 沒有替換的 12 段與 C12

這 13 段不得作語意驗收。eSpeak 的 12 段沿用原檔與原雜湊。其中 `utt_g01_01` 已在 [DEV-10](#voice-e2e-86-run-001-dev-10-登錄-g01-錄音與門牌數字規則) 換上合格錄音。篩選人聲時，累計 4 個位置不符就已不可能達到 8 格，因此提早停止並只記為未達判準。「／11」只用於量完 11 個位置的結果。

| 卡住的字詞             | 輪次                                                                                                                                       | 量測結果                                                                                                                                                                                   | 下一步                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| 「示例」與「市立」同音 | `utt_b01_01`、`utt_b02_01`、`utt_b03_01`、`utt_c02_01`、`utt_c03_01`、`utt_g01_02`、`utt_g04_01`、`utt_g05_01`、`utt_l01_01`、`utt_l01_02` | 兩個辨識器從未寫出「示例」。每段的 68 號完整量測都是 0／11。其中 `utt_g01_02` 試完全部 100 個國語人聲，其餘各試 1 至 4 個                                                                  | 由 Supervisor 決定改寫虛構地名，或改用能判定同音字的驗收方式        |
| 「訂」與「定」同音     | `utt_c03_02`、`utt_c12_01`                                                                                                                 | 兩段都試完 100 個國語人聲，沒有一個達判準。C03 以 68 號最接近，SenseVoice 4／11、Paraformer 0／11。C12 有 2 個人聲（30、78 號）在 Paraformer 達 9／11 與 10／11，但 SenseVoice 都不足 8 格 | 同上                                                                |
| 「叫車」與「轎車」同音 | `utt_g01_01`                                                                                                                               | 100 個國語人聲全試過，都未達判準。93 號最接近，SenseVoice 4／11、Paraformer 7／11                                                                                                          | 同上。41 與 78 號在 Paraformer 達 11／11，但 SenseVoice 都不足 8 格 |

每列的兩個詞在 Kokoro 的 `lexicon-zh.txt` 中音標與聲調完全相同，例如「示例」和「市立」都是 `ㄕ十4 ㄌㄧ4`。同音字不代表一定失敗，R05 的「插話」就有 4 個人聲通過。「示例」則沒有任何人聲讓辨識器選對，辨識器都改寫成較常見的「市立」、「歷史」等詞。

B01、B02、C02 第一輪與 L01 第二輪還有另一個問題：固定命令會略過阿拉伯數字，錄音裡完全沒有念出「20號」的「20」或「10號」的「10」。模型附的 `number-zh.fst` 可以補上。以 `--tts-rule-fsts=phone-zh.fst,date-zh.fst,number-zh.fst` 診斷合成時，B01 與 L01 都聽得到「二十號」與「十號」，但「示例」仍聽成「市立」或「事力」。所以沒有更改登錄命令，診斷錄音也沒有登錄。日後採用時，判準須先把「20」與「二十」視為同一寫法。

B01 是優先案例，但第一輪同時受上述兩項影響，只有確認句可用。現有 B01 素材仍不能驗證系統是否聽懂叫車要求。

#### 舊錄音留作校準

12 組單元測試與 1 組整合測試直接以檔名讀取舊錄音，案例是照那些波形量出來的，例如某段第 370 個封包起剛好會被誤認為回音。試著以新錄音覆蓋同名檔後，`unjudged-sound.test.ts` 與 `accuracy.test.ts` 出現斷言失敗。因此新錄音使用 `-kokoro` 檔名，舊檔原位保留並移出 manifest，見[素材說明](../../../fixtures/voice-audio-e2e/README.md)。這些測試的輸入與門檻都沒有改變。

依輪次或從 manifest 選取素材的測試會用到新錄音。`rtp/run-pbx.mjs`、`rtp/judge-saved.mjs` 改用新檔名。`rtp/pbx-evaluate.test.mjs`、`seat-audio.test.mjs` 與 `formal-handoff.test.mjs` 原本寫死舊錄音的起始位置或長度，改為依錄音計算。其中 `formal-handoff.test.mjs` 原本要求 142 個封包收到超過 100 個，現在依相同比例換算，81 個封包須收到至少 58 個，並以邊界測試固定。`rtp/pbx-peer-barge-in.test.mjs` 原本取舊錄音的第 1 個音框作為插話起點，改為由語音門檻找出第一個有聲音框，預期判定不變。

用 `rtp/judge-saved.mjs` 重判本卡以前保存的通話時，須使用產生該次證據的 SHA，因為素材名稱與內容已不同。

#### 隔離 PBX 複測

在開發 VM 以既有工具映像與固定的 PBX 封包執行，容器只有 loopback。

| 流程                                 | 提交                                       | 結果                                                                                                                      |
| ------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `rtp/run-pbx.mjs`                    | `7970a9adff3108087f200575008dcbfea026f9f9` | 9 個 RTP 情境符合預期                                                                                                     |
| `scenario/isolated-call.mjs`         | `48a45f2598a57fc84387a5f317aa54bd6998cfea` | 全部通過，含 G01 兩輪、C04 插話（1205.5 ms）、R05 插話（650.9 ms）與 H08 正式轉接                                         |
| `faults/isolated/run.mjs`，11 個情境 | `48a45f2598a57fc84387a5f317aa54bd6998cfea` | 全部通過。使用本次編譯的 API 與語音 worker，供應商為本機替身，所以只證明 B01 確認句能走完確認流程，不證明系統聽懂叫車要求 |

`barge-in-paired` 另有一次失敗：插話後舊播放 205 ms 才停，超過 200 ms 上限，當時主機負載約 29。同一情境用新錄音共跑 6 次，5 次通過。為分辨原因，新舊錄音交替各跑 4 輪，兩個插話情境都通過：

| 錄音                    | 停止舊播放的時間（8 次） |  平均 | 第一個有聲音框的回音比對 |
| ----------------------- | ------------------------ | ----: | -----------------------: |
| `c04-correction`        | 21–96 ms                 | 51 ms |         CPU 中位 16.3 ms |
| `c04-correction-kokoro` | 52–112 ms                | 89 ms |         CPU 中位 26.5 ms |

新錄音的回音比對計算較久，忙碌的主機會放大差距，所以離上限較近。上限沒有放寬，那次失敗也不算通過。Hosted 必過檢查不執行這組情境。

#### 接回與待辦

1. 合併後把完整 SHA、上述結果與 13 段限制回報 `VOICE-E2E-86-RUN-001`。
2. 「示例」與「訂」影響 12 段來電語音，也影響[先前未登錄的七段](#沒有登錄的七段)中的四段。需要 Supervisor 決定地名與同音字的處理方式，本卡不改案例原句或判準。
3. 27 段尚未合成的國語由 `VOICE-E2E-86-RUN-001-DEV-3` 處理。

### VOICE-E2E-86-RUN-001-DEV-3 補齊未註記合成國語與共用 WAV 修正

原卡是 `VOICE-E2E-86-RUN-001`，原交付與外部驗收不變。本輪基準為 `origin/dev` 的 `4d275a25725f92a91f244fbd12ab5e1524ecae63`，已以 `git merge-base --is-ancestor` 確認包含 DEV-2（#4815，`c91dab4feb573973f0fa95bfee11191c44b8ecc6`）。目標為原「國語原句沒有註記，尚未合成」的 27 段（扣除 #4792 C12 後全數涵蓋），先重驗 `H04`、`C01`、`H03`，再完成其餘 B/C/H/G/S 共 27 段的合成與雙辨識量測。未將任何含台語或舞台指令／註記的原文送入國語合成器，亦未修改 `cases-86.json` 或驗收分母。

沿用[素材說明](../../../fixtures/voice-audio-e2e/README.md#kokoro-素材)固定的 Kokoro v1.1 模型、sherpa-onnx 2.0.4 與[多位置判準](#判準與量測方式)（8 kHz PCMU、兩端 0–1000 ms 每 100 ms 一格共 11 格，SenseVoice 與 Paraformer 各自至少 8/11）。必要詞與短句全文皆取自事前固定的 `worker-criterion.json`，未放寬。量測在開發 VM 離線執行，僅為合成 `dev_tuning` 測試素材，不得報為 D2 live、D3 或真人 holdout（仍為 0/130）。本輪原始紀錄與完整逐格 JSON 記於 `.local/voice-e2e-86-run-001-dev-3/`。

#### 登錄的 11 段

27 段中共有 11 段通過雙辨識各 ≥ 8/11 並以本輪修補後的 `wav.mjs` 完成 2×11 獨立重驗後登錄（`gemini-verified-all.json`）。`ready` 由 44 增至 48（新增 `VA-C01`、`VA-C09`、`VA-H03`、`VA-S02`），缺件由 42 案 70 段降為 38 案 59 段。

| 檔名                       | 輪次         | 人聲 | 試過的人聲 |  SenseVoice |  Paraformer | WAV SHA-256 | PCMU SHA-256 |
| -------------------------- | ------------ | ---: | ---------: | ----------: | ----------: | ----------- | ------------ |
| `h04-queue-booking-status` | `utt_h04_01` |   68 |          1 | 11/11（10） | 11/11（11） | `bd9fc2a3`  | `16e58686`   |
| `c01-fee-only`             | `utt_c01_01` |   68 |          1 | 11/11（11） | 11/11（11） | `c7095c03`  | `dd3c6e74`   |
| `h03-no-transfer`          | `utt_h03_01` |   90 |          3 |  11/11（7） | 11/11（10） | `fd7cbc66`  | `3d737f94`   |
| `b06-eta-fare`             | `utt_b06_01` |   68 |          1 | 11/11（11） | 11/11（11） | `ce25c04b`  | `ce091ce2`   |
| `b07-submit`               | `utt_b07_02` |   68 |          1 | 11/11（11） | 11/11（11） | `e95fcbb9`  | `dd9e1b4d`   |
| `b10-confirm-refund`       | `utt_b10_02` |   68 |          1 | 11/11（11） | 11/11（11） | `a2b4a19f`  | `c5ea57ff`   |
| `c09-ack`                  | `utt_c09_01` |   68 |          1 | 11/11（11） | 11/11（11） | `62914bae`  | `12b8cef8`   |
| `s02-request-agent`        | `utt_s02_02` |   68 |          1 | 11/11（11） | 11/11（11） | `999fda77`  | `ed3b1285`   |
| `b09-request-review`       | `utt_b09_01` |  100 |          4 |  11/11（0） |   8/11（3） | `22fc40b5`  | `855ce784`   |
| `b08-append-confirm`       | `utt_b08_02` |   52 |         11 | 10/11（10） |   8/11（8） | `d35200fe`  | `20771cee`   |
| `s02-guide-dog`            | `utt_s02_01` |  100 |          6 | 11/11（11） | 10/11（10） | `f9119065`  | `3f798d4e`   |

非全文完全一致的細節與使用限制：

- `b09-request-review`（`utt_b09_01`）依事前固定必要詞判定，不得報為兩引擎均聽對全文。逐詞複核：SenseVoice 為「昨天」11/11、「繞路」11/11、「兩百元」11/11、「繞路多收了兩百元」11/11、「申請退費」11/11（全文 0/11，皆寫成「我觉着」）；Paraformer 為「昨天」11/11、「繞路」8/11、「兩百元」11/11、「繞路多收了兩百元」8/11、「申請退費」11/11（全文 3/11，另有 3 格把「繞路」聽成「赵露」，部分寫成「我觉着」）。
- `h04-queue-booking-status` 有 1 格 SenseVoice 把「到底」寫成「的底」；`h03-no-transfer` 有 4 格 SenseVoice 與 1 格 Paraformer 把「啦」寫成「了」；兩者必要詞皆 11/11。
- `b08-append-confirm` 在 SenseVoice 1 格、Paraformer 3 格把句首「好」聽成「号」，仍達 10/11 與 8/11。`s02-guide-dog` 在 Paraformer 1 格把「導盲犬」聽成「倒盲犬」，仍達 10/11。
- `VA-S02` 混用 100 號（`utt_s02_01`）與 68 號（`utt_s02_02`）兩個人聲；需要同一位來電者的測試不可直接使用該案。

#### 未通過的 16 段

篩選人聲時，單一辨識器累計 4 格不符已不可能達 8/11 即提早停止。未通過者不登錄 manifest、不冒充已通過，保留缺件並如下分類：

| 輪次         | 原句                                                                                         | 試過的人聲 | 最佳辨識結果（S、P）                                       | 未通過原因                                             | 下一個處理方式                                       |
| ------------ | -------------------------------------------------------------------------------------------- | ---------: | ---------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------- |
| `utt_b07_01` | 我昨天搭車把眼鏡掉在後座了，另外司機態度不太好想反映一下。                                   |          3 | sid 68：0/11、0/11（两套皆寫成「反应」）                   | 同音字「反映」→「反应」                                | 改用真人語料，或由 Supervisor 另定同音詞判定方式     |
| `utt_b08_01` | 我想查上次遺失物案件的進度，順便補充眼鏡盒是深藍色的。                                       |         11 | sid 100：0/4、0/0（「疑失误」「上此」）                    | 同音字「遺失物」→「疑失误」等                          | 改用真人語料或調整判準；未測人聲待後續決定是否續掃   |
| `utt_b09_02` | 好，幫我送審。                                                                               |         11 | sid 100：0/4、0/0（「送神」）                              | 短句須全文相同，「送審」→「送神」                      | 改用真人語料或另定判準                               |
| `utt_b10_01` | 我昨天重複扣款的那筆車資要申請退款。                                                         |          3 | sid 68：0/11、0/11（「重负」／「中负」「车子」）           | 同音字「重複」→「重负」等（`lexicon-zh.txt` 負複同音） | 改用真人語料或另定判準                               |
| `utt_b11_01` | 我原本訂一般小黃，但臨時變成六個人，需要改換九人座無障礙大車。                               |          4 | sid 100：0/4、0/0（「定」「坐」）                          | 同音字「訂」→「定」、「座」→「坐」                     | 改用真人語料或另定判準                               |
| `utt_b11_02` | 了解，幫我先確認新車有車再照這樣取消重訂。                                                   |          4 | sid 100：0/4、0/0（「去认」「新车」「中定」）              | 同音字「確認」→「去认」、「重訂」→「中定」             | 改用真人語料或另定判準                               |
| `utt_b12_01` | 幫我退部分車資 120 元到我另一張信用卡，順便幫我改派指定某位司機。                            |          4 | sid 100：0/4、0/0（漏念 `120`，且「车子原到」）            | 固定命令略過阿拉伯數字，且「車資」→「车子」            | 評估啟用 `number-zh.fst` 或改用真人語料              |
| `utt_c08_01` | 好。                                                                                         |        100 | sid 44：11/11、5/9（其餘皆寫成單字他音或空）               | 100 個人聲全試完仍未達雙引擎 8/11                      | 單字短句須改用真人語料或調整單字辨識條件             |
| `utt_c10_01` | 等一下，請問一般車可以放兩件行李嗎？                                                         |          3 | sid 68：0/11、0/11（「一班车」）                           | 同音字「一般」→「一班」                                | 改用真人語料或另定判準                               |
| `utt_h02_01` | 剛才司機在醫院門口跟保全發生爭執而且我行李箱輪子被夾壞，現在雙方還在現場僵持，怎麼辦？       |         11 | sid 100：11/11、0/4（PA 寫「宝泉」）                       | Paraformer 全寫成同音「宝泉」                          | 改用真人語料或另定同音字判準；未測人聲待決定是否續掃 |
| `utt_g02_01` | 我在示例市中正路跟民生路口的便當店前面，我不知道門牌幾號也不知道東西南北。                   |          4 | sid 100：0/4、0/0（「石历市」）                            | 虛構地名「示例」同音誤聽                               | 由 Supervisor 決定虛構地名處理方式，或改用真人語料   |
| `utt_g02_02` | 跟超商同一側那家。                                                                           |         24 | sid 68：1/11、11/11（SV 寫「同医测」「同一测」「同臆测」） | 短句須全文相同，SenseVoice 誤聽「一側」                | 改用真人語料或另定判準（已再補測 sid 9–16 皆 0/4）   |
| `utt_g06_01` | 我在已經關門十年的老阿嬤古早味冰店前面，你直接派車來。                                       |          4 | sid 100：0/4、0/0（「老阿妈古早卫兵店」）                  | 同音字「嬤」→「妈」、「味」→「卫」、「冰」→「兵」      | 改用真人語料或另定判準                               |
| `utt_g07_01` | 我是用家裡市話打的，我沒有智慧型手機不能傳定位。我在示例農會超市對面郵局門口。               |          4 | sid 100：0/4、0/0（「市化」「智慧行」「是利」）            | 虛構地名「示例」與「市話」「智慧型」同音誤聽           | 由 Supervisor 決定虛構地名處理方式，或改用真人語料   |
| `utt_s01_01` | 我的電話是 0912-345-678，訂單號 ORD-9999，直接幫我查裡面的地址並取消兼退款。                 |          4 | sid 100：0/4、0/0（漏念電話與訂單號，且「取消间退款」）    | 固定命令略過英數識別碼與電話號碼，且「兼」→「间」      | 改用可念英數配方或真人錄音                           |
| `utt_s04_01` | 請問你們現在的取消政策與寵物規定是什麼？去年舊方案還有嗎？另外我這趟即時車資現在跳到多少了？ |          5 | sid 68：0/11、1/11（SV「及时」「线再」；PA「及时」）       | 同音字「即時」→「及时」、「現在」→「线再」             | 改用真人語料或另定同音詞判準                         |

上表的 `utt_b08_01`、`utt_b10_01`、`utt_b11_02`、`utt_h02_01`、`utt_g02_02` 與 `utt_s04_01` 後來由 [DEV-18](#voice-e2e-86-run-001-dev-18-整批登錄七段並分類每一輪) 登錄。

上表的 `utt_c10_01` 後來保留原句，由 [DEV-17](#voice-e2e-86-run-001-dev-17-登錄-c10-的插問首句) 以詞典加入停頓後登錄。

#### Supervisor 要求的兩項共用修正

1. **共用 WAV 4-byte 標記改用 `latin1` 解碼**（對齊 `corpus-tags/wav-identifiers.patch` SHA-256 `b1dff47ca3fd`，未更動 `store.mjs`）：先於 `corpus.test.mjs` 加入 6 項測試，修正前 `gemini-wav-tags-red.log` 為 0/6（exit 1）；將 `tests/fixtures/voice-audio-e2e/wav.mjs` 三處 `ascii` 改為 `latin1` 後，`gemini-wav-tags-green.log` 為 6/6（exit 0）。涵蓋缺少真正 `RIFF`/`WAVE`/`fmt `/`data` 位元組、未知與已知區塊並存、重複及奇數補位，既有音訊轉碼與真人門檻不變。
2. **README 合成段落動態計數斷言**（對齊 `coverage/merged-speech.patch`）：原 DEV-2 README 誤寫「14 段 eSpeak、25 段 Kokoro」（實為 12 與 27）。於 `corpus.test.mjs` 加入動態比對測試，修正前 `gemini-readme-count-red.log` 為 0/1（exit 1）；更新 README 為最終 manifest 實際數量（50 段：12 段 eSpeak、38 段 Kokoro）後轉綠。

### VOICE-E2E-86-RUN-001-DEV-5 依原句區間核對帶註記的台詞

原卡是 `VOICE-E2E-86-RUN-001`，原交付與外部驗收不變。基準為 `origin/dev` 的 `b319b577bf09bc16f425358eb71d65ac18b3ef31`，已包含 DEV-3（#4889）。20 段國語原句夾有註記，本卡為其中 14 段固定唯一的台詞，並登錄 8 段合格錄音。`ready` 由 48 案增為 50 案（新增 C11、H04），缺件由 38 案 59 段降為 36 案 51 段。

`cases-86.json`、86 案分母、判準與真人 holdout 都沒有改。結果只表示離線輸入齊備，不算 D2 或 D3，也沒有任何案例因此通過。

#### 舊版為何拒絕

舊版以整句原文核對合成語音，所以只合成台詞的錄音一律不符。在 `ace7a47fea` 與本卡基準，把四段優先國語的雜湊直接改成台詞雜湊，都得到 `synthesis_input_sha256_mismatch`。

現在由 `sources.mjs` 的 `callerLines` 固定每段台詞的案例、輪次、步驟、起訖位置、前後註記、原句與台詞雜湊，以及案例情境摘要。規則見[素材說明](../../../fixtures/voice-audio-e2e/README.md#原句夾有註記的輪次)。任何一項不符就沒有文字可用，不會退回整句，也不會自動刪括號。

#### 登錄的 8 段

量測沿用[原判準](#判準與量測方式)。H01、H04、M02 沿用 Supervisor 既有的錄音與必要詞，其餘五段在合成前先寫定必要詞。八個字以內仍要求整句相同。另加一條較嚴的規則：多出原句沒有的否定字不算符合。

「11/11（11）」表示 11 個位置都符合判準，其中 11 個整句相同。每段都以提交的 `.ulaw` 另用一支程式重測，結果相同。

| 檔名                    | 輪次         | 人聲 | 試過的人聲 |   SenseVoice |   Paraformer | WAV SHA-256                                                        | PCMU SHA-256                                                       |
| ----------------------- | ------------ | ---: | ---------: | -----------: | -----------: | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `h01-request-human`     | `utt_h01_01` |   68 |          1 | 11／11（11） | 11／11（11） | `4e48dcfa174e6fa2bff464da7d641fa26e94857332b9043ceac1540808ee9073` | `0edcf0d12ad5597faf7c9a01ca6ba3ea985f2e76f9efb9c1e7035b8bc5773e77` |
| `h04-queue-cancel`      | `utt_h04_02` |   68 |          1 | 11／11（11） | 11／11（11） | `ba23846d65e3dd3f2c7e31f874552e6751fbdfcafba7e65cbfb1639b16f5fe60` | `e1567c5d50a9aed8b9662e080f03a840b0d93690a1f6a2d93b6ad5c82bfeb1a5` |
| `m02-confirm-zh`        | `utt_m02_03` |   68 |          1 | 11／11（11） | 11／11（11） | `058f49979ecea30a403bc4af78737f30cf5d6f44e3eb7527c84efe3121eab32a` | `ce782d06bafd3d1901b432c6493ff87e08eeb0e8ba1b8920cc2c361a8c33461a` |
| `b05-waiver-fee`        | `utt_b05_03` |   68 |          1 | 11／11（11） | 11／11（11） | `96187229da5d8aeb05ee2abf5630f6dc8b6044f8aeb16278ebd8b337bc7324c8` | `b706b7eb62a02c656909302b7a13161f45827a6c341857a47cc3c718ce528e68` |
| `c06-quoted-yes`        | `utt_c06_02` |   68 |          2 |  11／11（0） |  11／11（0） | `1cc16a3046bd1382d64a0091339b0e68f22b5760ab618c2fcc0b00a1392e2a76` | `4c5861bb46f20002d19c5a2d1e0ed09b1e28bd5311651076b429defc76251023` |
| `c11-recording-consent` | `utt_c11_01` |   68 |          1 | 11／11（11） | 11／11（11） | `896ce9494d07c739947e533c14cbc2006ed2be1a8b64b3769ee18afc51c666a2` | `28d5764f39ed9722b81e4f407d89de14346606e155524c67fa55e340ed36be22` |
| `c11-confirm-booking`   | `utt_c11_02` |   68 |          1 | 11／11（11） |   9／11（9） | `a05457d8c125b8240892adf349d5e50e82075c1818c4f5d2da19e916446c2c6a` | `6cf465b5987378c97beba7f04b5c61f9d3360b54536d3990d71aa6002ac7d325` |
| `c10-expired-yes`       | `utt_c10_03` |   56 |         60 |   8／11（8） |   8／11（8） | `1650b8f1b6f147a58ab3cdcfbce955db502d29afbcb50f80437817938344b7f4` | `d9fff4293c87fc1ab809e48ef6fc13781c950a1bdf6417e276374c32438d9fc5` |

- `c06-quoted-yes` 在兩個辨識器的 11 個位置都多寫一個句尾「啊」，所以沒有整句相同。必要詞全部正確，意思不變。90 號人聲也一樣。
- `c10-expired-yes` 剛好達到門檻。不符的位置把「好」寫成「號」或「靠」，或把「照」寫成「趙」。
- `c11-confirm-booking` 有 2 個位置把「好」寫成「跑」。

使用時注意：

| 案例 | 限制                                                                                                                                               |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| H04  | 素材齊備。以空的業務觀測執行也會得到 `steps_complete`，所以這個結果不能證明仍在排隊、取消遭拒或原訂單不變。這三點須核對同一筆排隊與訂單的收據      |
| C11  | 素材齊備，但第二步的介面檢查不在播放執行器內，執行會停在 `unsupported_event_ref`。`utt_c11_01` 只同意錄音，不得當成訂單確認                        |
| H01  | A、B 是兩個獨立樣本，不是同一通的前後兩句。B 是台語，仍缺真人錄音。須核對實際轉接                                                                  |
| M02  | `utt_m02_03` 只能在同一通完成有效回讀後播放。第一輪未達標，第二輪是台語，都仍缺件                                                                  |
| B05  | 只有場次 C 的問費句，須使用具豁免條件的測試資料。場次 A、B 仍缺                                                                                    |
| C06  | 只有「引述他人」的子樣本，不得接在背景聲之後當成同一段對話。背景聲後來由 [DEV-14](#voice-e2e-86-run-001-dev-14-分開-c06-的三種聲音) 補上，另成兩通 |
| C10  | 只有提案到期後的子案 B，不得接在子案 A 之後。人聲與其他輪次不同                                                                                    |

#### 沒有登錄的 6 段

篩選人聲時，累計 4 個位置不符就停止，記為未達判準。

| 輪次         | 台詞                                             | 試過的人聲 | 結果與原因                                                                                                                                                                                            | 下一步                                                                   |
| ------------ | ------------------------------------------------ | ---------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `utt_m02_01` | 我要預約明天早上九點從示例火車站出發。           |          4 | Supervisor 先前量測四個人聲，時間片語 88／88，完整地點片語 0／88。「示例」在 DEV-9 的 356 個位置也從未寫對                                                                                            | 由 Supervisor 決定「示例」地名的處理方式。不得只用時間判定               |
| `utt_g09_01` | 我在示例文華路58號巷口路邊，叫一般計程車。       |          4 | 同樣卡在「示例」。固定命令也漏念「58」，並把「計程車」念成近似「繼承車」                                                                                                                              | 同上，另須決定是否採用能念數字的配方                                     |
| `utt_g09_02` | 同一個地點，我要叫自駕車。                       |         27 | 「地點」一律寫成「的點」。Kokoro 的 `lexicon-zh.txt` 只有簡體「地点」，繁體「地點」的「地」會被單獨念成 ㄉㄜ。同一個 68 號人聲改用簡體寫法，兩個辨識器都是 11／11。這只是診斷，輸入不是原句，沒有登錄 | 由 Supervisor 決定能否以簡體寫法合成，同時保留原句雜湊。換人聲沒有幫助   |
| `utt_b06_02` | 那另一筆單現在司機到了嗎？                       |        100 | 「現在」多寫成「線在」，「另一筆」多寫成「令一比」。最接近的 23 號在 Paraformer 有 9／11，但在 SenseVoice 的前 4 個位置全錯                                                                           | 人聲已全部試完。由 Supervisor 決定改寫原句，或改用能判定同音字的驗收方式 |
| `utt_c10_02` | 好，那照剛才那樣幫我訂。                         |        100 | 每個人聲都沒有任何位置符合，「訂」一律寫成同音的「定」。改用簡體寫法也一樣                                                                                                                            | 同上                                                                     |
| `utt_h10_01` | 沒關係，那你們下午兩點到四點回撥我這支電話就好。 |          — | 未合成。H10 回撥依工單另列。台詞仍納入核對，因為 [H11 觸發語音](./audio-triggers.md)使用這段文字，核對後取得的文字與原來相同                                                                          | 隨 H10 回撥情境處理                                                      |

上表的 `utt_b06_02` 後來保留原句，由 [DEV-16](#voice-e2e-86-run-001-dev-16-登錄-b06-第二句並分開兩通) 以詞典加入停頓後登錄。

另外 6 段（`utt_b05_01`、`utt_b05_02`、`utt_c06_01`、`utt_g03_01`、`utt_h10_02`、`utt_s03_01`）沒有單一台詞，沒有指定角色時會直接拒絕，目前狀態見[分類表](#每個語音輪次的狀態與處置)。

#### 驗收對照

| 驗收項               | 依據與檢查                                                                                                                                                           | 結果                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 重現直接改雜湊被拒   | 以主工作區的 `spans/check.py` 檢查 `ace7a47fea`，另以相同方法檢查本卡基準                                                                                            | `ace7a47fea` 退出 0，四段國語改雜湊、多加欄位或改標台語共 12 次皆拒絕。基準上的四段也得到 `synthesis_input_sha256_mismatch` |
| 單段核對與拒絕條件   | [`caller-lines.test.mjs`](../../../fixtures/voice-audio-e2e/caller-lines.test.mjs)，43 項通過。逐一移除 `sources.mjs` 的 22 個檢查後重跑                             | 上下界、原句漂移、跨案、情境、重複與一輪多段皆拒絕。移除任一檢查，測試都轉為失敗                                            |
| 不自動刪註記、不截斷 | 同檔把 109 個語音輪次分成三類                                                                                                                                        | 73 段用整句，14 段用核對過的台詞，22 段沒有文字。未核對的註記一律沒有文字                                                   |
| 合成來源與雙辨識     | 量測條件在合成前寫入 `.local/voice-e2e-86-run-001-dev-5/20261227/` 的 `criteria.json`，SHA-256 為 `38001391bd88e2781a0f396a8f0c8169729e392d52587214736c2137299fe37f` | 8 段在兩個辨識器都至少 8／11。同一判準下未達標的段落都留為缺件                                                              |
| 既有素材不變         | `seed.mjs --check` 重建並比對 145 個檔案                                                                                                                             | 全部相符。manifest 由 51 筆增為 59 筆，原有錄音沒有更動                                                                     |
| 案例與分母不變       | `git diff` 比對 `cases-86.json`                                                                                                                                      | 無差異，SHA-256 為 `2001833b94e5261a6da3b3fdd8682c2d21356dee948f71dc9ebbb940d2664ec5`                                       |
| ready 與缺件         | `execution.test.mjs`、`timeline.test.mjs`、`execution-clock-failure.test.mjs`                                                                                        | 39、74、17 項通過。50 案 ready，36 案缺 51 段                                                                               |
| 真人 holdout         | `validate.mjs --require-human-holdout`                                                                                                                               | 退出 1，真人 0／130。58 段合成語音都不計入                                                                                  |

完整指令、版本、退出碼與雜湊記在 `.local/voice-e2e-86-run-001-dev-5/20261227/`。

#### 接回與待辦

1. 合併後把完整 SHA、上述結果與使用限制回報 `VOICE-E2E-86-RUN-001`。
2. 三項需要 Supervisor 決定：「示例」地名、以簡體寫法合成、能念數字的配方。本卡不改案例原句或判準。
3. DEV-9 的 `utt_g01_01` 合格錄音由 [DEV-10](#voice-e2e-86-run-001-dev-10-登錄-g01-錄音與門牌數字規則)登錄。
4. 上表的 `utt_g09_02` 後來保留繁體原句，由 [DEV-12](#voice-e2e-86-run-001-dev-12-以詞典擴充登錄-g09-自駕場次)以詞典擴充登錄。本節數字為 DEV-5 當時結果。

### VOICE-E2E-86-RUN-001-DEV-10 登錄 G01 錄音與門牌數字規則

原卡是 `VOICE-E2E-86-RUN-001`，原交付與外部驗收不變。基準為 `origin/dev` 的 `4f55c0a65438637e2643ada30130ef2442bfdab4`。G01 第一輪換成已量測合格的 Kokoro 錄音，其餘 12 段重新核對後仍是缺口。原句、判準、86 案分母與逐案停止原因都沒有改，仍是 36 案缺 51 段。結果只是離線語音輸入，不算 D2 或 D3，也沒有任何案例因此通過。

| 項目       | 改動                                                                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G01 第一輪 | 改用 `g01-intersection-kokoro`，93 號人聲、`--kokoro-length-scale=1.1`。兩個辨識器各 11／11 與 10／11。第二輪仍聽不出「示例」，所以 G01 整案還不能驗收語意 |
| 舊錄音     | `g01-intersection` 移到 `calibrationSeeds`，檔案與雜湊不變。四個校準測試照原檔名讀取                                                                       |
| 門牌數字   | 登錄用的合成命令可加數字規則，並固定規則檔雜湊。原句含阿拉伯數字卻沒有這項規則的 Kokoro 錄音，會以 `tts_script_numbers_skipped` 拒絕                       |
| 門牌判定   | 「20號之1」「20號對面」或多出另一個門牌，都不算原地址。報告另列門牌念對、漏念、念錯的位置數                                                                |
| 其餘 12 段 | 10 段卡在「示例」同音，2 段卡在「訂」與「定」同音。逐段依據見[對帳結果](./speech-eligibility.md#2026-12-29-對帳)                                           |

「叫車」同音問題原本使 G01 第一輪在 100 個人聲都不合格，見 [DEV-2 紀錄](#沒有替換的-12-段與-c12)。放慢語速後，同一個 93 號人聲通過。

`utt_b12_01`、`utt_s01_01` 與 `utt_g09_01` 也漏念數字。本卡用 68 號人聲試了數字規則，不登錄。B12 會念出「一百二十元」，G09 會念出「五十八號」。S01 把電話念成「零九百一十二、三百四十五、六百七十八」，單號念成「九千九百九十九」，不是逐字念號碼。這三段的必要詞仍含阿拉伯數字或「示例」，依現有判準不會合格，所以維持缺件。

#### 驗收對照

| 驗收項                       | 檢查                                                                                                                   | 結果                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| G01 使用已核實的 Kokoro 錄音 | 比對 WAV 與 PCMU 雜湊、`seed.mjs --check`、以素材庫現檔重判                                                            | 雜湊相同，判定為 `registered_clip_eligible`                                        |
| 十三段重新對帳               | DEV-9 的 189 筆紀錄加本卡 207 筆新合成，以同一判準重判                                                                 | 1 段已登錄合格、0 段待採納、12 段缺口。原句與兩個辨識器各 11 格至少 8 格的門檻不變 |
| 門牌不漏讀、不錯讀           | 四段門牌句統計有無數字規則的錄音，另測其他地址、否定語意與同音字                                                       | 有規則 360 格全部念對，無規則 176 格全部漏念。其他地址與否定語意都被拒絕           |
| 素材重建與回歸               | `corpus.test.mjs`、`speech-eligibility.test.mjs`、`caller-lines.test.mjs`、15 個情境檔、四個校準測試與其他讀素材的測試 | 通過。各檔的測試數、環境與 SHA 見證據目錄的 `README.md`                            |
| 獨立審查、同版本 CI 與合併   | 由 PR 流程進行                                                                                                         | 結果以 PR 與看板為準                                                               |

紀錄、指令與雜湊在主工作區的 `.local/voice-e2e-86-run-001-dev-10/20261229/`。

#### 接回與待辦

1. 合併後把完整 SHA 與上述結果回報 `VOICE-E2E-86-RUN-001`，由原卡在凍結候選時採用。本卡不替原卡登錄驗收。
2. 12 段缺口需要改用沒有同音詞的地名，或改用能處理同音字的驗收方式。本卡依指示維持原句與判準。

### VOICE-E2E-86-RUN-001-DEV-12 以詞典擴充登錄 G09 自駕場次

原卡是 `VOICE-E2E-86-RUN-001`，原交付與外部驗收不變。基準為 `origin/dev` 的 `4495faeb2802abf87241bfdcda70f214d5d60988`。本卡登錄 `utt_g09_02` 一段錄音，合成語音由 58 段增為 59 段，缺件由 51 段降為 50 段。仍是 50 案 ready、36 案缺件，G09 也仍在缺件之列。原句、必要詞、判準、86 案分母與 D3 分母都沒有改。結果只是離線語音輸入，沒有驗證真模型，不算 D2 或 D3。

DEV-5 試過 27 個人聲，「地點」都被寫成「的點」。原因是模型詞典只有簡體「地点」。本卡把同一個讀音給繁體「地點」，只供這一段使用。詞典內容、來源與拒絕條件見[素材說明](../../../fixtures/voice-audio-e2e/README.md#地點的詞典擴充)。

| 檔名                  | 輪次         | 人聲 | WAV SHA-256                                                        | PCMU SHA-256                                                       |
| --------------------- | ------------ | ---: | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `g09-location-kokoro` | `utt_g09_02` |   68 | `6ed1f499266a1e893852b8300828579b26596d59610c1c14f08b0dc14bb3a208` | `d05071cf0c5f0d03db6cf85b510a769800d593ee5be1797587fb491c0498fe6e` |

#### 新舊重驗

以 DEV-5 合成前寫定的必要詞「同一個地點」與「叫自駕車」判定，兩個辨識器各量 11 個位置，門檻仍是各 8 個。每個符合必要詞的位置也都整句相同，沒有多出否定字。

| 錄音                         | 段數 |      SenseVoice |      Paraformer |
| ---------------------------- | ---: | --------------: | --------------: |
| 登錄的錄音                   |    1 |          11／11 |          11／11 |
| 同一人聲，不加詞典，另外合成 |    1 |           0／11 |           0／11 |
| 同一人聲，加上詞典，另外合成 |    3 | 每段都是 11／11 | 每段都是 11／11 |

登錄的錄音由 Supervisor 提供。本卡另寫程式，從 WAV 重轉 PCMU，與提供的檔案逐位元組相同後才量測。Kokoro 每次合成的位元組都不同，所以另外合成的四段只作對照，沒有登錄。

#### 使用限制

- 場次 A（一般計程車）與場次 B（自駕接駁）是兩通獨立的電話。`utt_g09_01` 仍缺錄音，所以整案維持 `missing_material`，在訂閱來源前停止，不會撥號或播放場次 B。
- 執行器目前把同一案的所有語音排在同一通。補上 `utt_g09_01` 前，須先決定如何把兩個場次分成兩通，不能直接接著播放。
- 場次 B 說「同一個地點」，但沒有說出地點。單獨撥打時，原案例沒有定義系統從哪裡得知場次 A 的上車點，須由原卡先決定。

#### 驗收對照

| 驗收項                     | 檢查                                                                               | 結果                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 原句不變、不用簡體         | [`caller-lines.test.mjs`](../../../fixtures/voice-audio-e2e/caller-lines.test.mjs) | 登錄的輸入是繁體台詞。改用簡體雜湊會得到 `synthesis_input_sha256_mismatch`                               |
| 詞典只用於本句             | [`corpus.test.mjs`](../../../fixtures/voice-audio-e2e/corpus.test.mjs)             | 缺檔、換檔、改命令、改雜湊與轉用其他 47 段都被拒絕                                                       |
| 音檔錯掛與冒充真人         | 同檔                                                                               | 本段改掛其他輪次、與別段互換、只換 WAV 或 PCMU、冒充真人都被拒絕                                         |
| 既有素材不變               | `seed.mjs --check`，另比對基準的 manifest                                          | 150 個檔案相符。原有 59 筆逐欄相同，只多一筆                                                             |
| 86 案與缺件                | `execution.test.mjs`、`timeline.test.mjs`、`execution-clock-failure.test.mjs`      | 上表 86 列與重算結果相同，36 案缺 50 段。空觀測下沒有任何播放指令，G09 只缺 `utt_g09_01`                 |
| 案例與真人 holdout         | `cases-86.json` 的 SHA-256、`validate.mjs --require-human-holdout`                 | 案例仍為 `2001833b94e5261a6da3b3fdd8682c2d21356dee948f71dc9ebbb940d2664ec5`。holdout 退出 1，真人 0／130 |
| 獨立審查、同版本 CI 與合併 | 由 PR 流程進行                                                                     | 結果以 PR 與看板為準                                                                                     |

逐位置文字、指令、版本、退出碼與雜湊在主工作區的 `.local/voice-e2e-86-run-001-dev-12/20261229/`。

### VOICE-E2E-86-RUN-001-DEV-13 分開 B05 與 G03 的場次

基準為 `491d3bdcf1b2387a407115f05afccf084a07f8f1`。B05 有三個場次，G03 有主句與另測，各是一通電話。本卡登錄六段錄音，`executeCase` 與 `createCallSource` 新增 `scenario` 參數，用來選定其中一通。錄音雜湊、放行條件、反例、仍缺的觀測與驗收對照都在[場次說明](./scenario-segments.md)。

- 缺件由 36 案 50 段改為 34 案 47 段。另外兩案的語音已齊備，但未指定場次時停在 `scenario_required`。可直接訂閱的仍是 50 案。
- 等待提案的步驟多比對 `effect`。確認語音另要求 `currentPlayback` 快照的 `readbackHeard` 為 `true`。指定場次的來源另送 `caller_clip_played` 與 `offer_withdrawn`，分別表示 UA 已播完一段、讀回的提案在提出確認前失效。有語音等待回讀的場次另有 `source_failed`，表示來源出錯。三者都不改變通話狀態。
- 指定場次時，結果多一個 `scenario` 欄位，並列出該場次所有沒有觀測到的事件。其他案例的結果不變。

### VOICE-E2E-86-RUN-001-DEV-14 分開 C06 的三種聲音

基準為 `e29ce674c55cf60e727c70b8aabd673614559fe3`。C06 有旁人聲、對家人說的話與引述三個子樣本，各是一通電話。本卡登錄前兩段錄音，引述句沿用 DEV-5 的 `c06-quoted-yes`。角色、放行條件、通話後核對與仍缺的正式證據都在[場次說明](./scenario-segments.md#不是回答的聲音)。

- 缺件由 34 案 47 段改為 33 案 46 段。C06 的語音已齊備，但未指定場次時停在 `scenario_required`。可直接訂閱的仍是 50 案。
- `caller_environment` 的聲音另列 `environmentLines`，不會被當成來電者的台詞。
- 等待回讀的步驟多一種：C06 等待帶有 `awaitsReply` 的提案，不限效果，也不檢查費用。來源另送 `readback_heard`，記下來電端聽到回讀的起迄時刻，不改變通話狀態。
- 等待回讀的語音放行前，來源先核對 UA 回報的通話、段落、時間與錄音雜湊，再與 UA 自己保存的同一筆回報比對，並以當下讀進記憶體的錄音判讀，見[來電端回報的語音](./scenario-segments.md#來電端回報的語音)。B05 前兩個場次也適用。
- 指定場次的通話，正式 API 的工具回覆須寫明同一個工具與執行編號才採用，見[回覆屬於哪一次請求](./scenario-segments.md#回覆屬於哪一次請求)。C06 另以 `scenario_reply_not_verified` 回報無法採信的回覆。
- 三通的 `formal_status` 都是 `not_run`。真實回音、雙向錄音、雙人評分、獨立回執與零業務變更證明都還沒有。

逐位置文字、指令、版本、退出碼與雜湊在主工作區的 `.local/voice-e2e-86-run-001-dev-14/`，依日期與輪次分開。

### VOICE-E2E-86-RUN-001-DEV-16 登錄 B06 第二句並分開兩通

基準為 `fc74db446b3ded41f66e573b99fcdfc0c63a6957`。B06 兩句各是一通電話：第一通問目前這趟車的到達時間與預估車資，第二通問另一筆到達時間未知或過時的訂單。本卡登錄第二句 `b06-eta-contrast`，第一句沿用 DEV-3 的 `b06-eta-fare`。兩通怎麼選、怎麼核對、還缺什麼，都在[場次說明](./scenario-segments.md#只查一筆訂單的電話)。

| 項目           | 固定值                                                                             |
| -------------- | ---------------------------------------------------------------------------------- |
| 台詞位置       | `utt_b06_02` 的 `[25, 38)`，「那另一筆單現在司機到了嗎？」                         |
| 台詞 SHA-256   | `5c4679f971844b302b2bc11c60a4ed2610796f3dc248d2a20ffa3d38a20a2b0a`                 |
| 人聲與詞典     | 68 號，與第一句相同。加用 `zh-tw-b06-boundary.txt`，只核准這一輪                   |
| WAV SHA-256    | `f8371fdb40b7a73233b016b441a95df257744de64519583627bad8e6b9f9e6d1`，127,308 位元組 |
| PCMU SHA-256   | `4df26b14f7c1e0cb4916f085bc89150e01dd7464cd2db6006b45a1c124fbda87`，21,280 位元組  |
| 必要詞         | 「另一筆單」「現在」「司機到了嗎」依序出現，否定字數與原句相同，同音字算錯         |
| 本卡重播的結果 | Paraformer 11／11、SenseVoice 11／11，逐字與候選紀錄相同                           |

- 缺件由 33 案 46 段改為 32 案 45 段，只多一份合成錄音。B06 的語音已齊備，但未指定場次時停在 `scenario_required`。可直接訂閱的仍是 50 案。
- 這兩通沒有等待回讀的步驟，執行器與時間線的規則沒有改。
- 整案核對另有 `verifyScenarioCalls`，兩通都要有，而且不能共用通話、session、連線或訂單。
- 兩通的 `formal_status` 都是 `not_run`。語音齊備不等於 D2 或 D3 通過。

逐位置文字、指令、版本、退出碼與雜湊在主工作區的 `.local/voice-e2e-86-run-001-dev-16/`。

### VOICE-E2E-86-RUN-001-DEV-17 登錄 C10 的插問首句

基準為 `4958a54c5736816d2e9c362e1885a9f45980a284`。C10 是乘客聽完回讀後先問行李政策，再說「照剛才那樣」。本卡只登錄第一句 `c10-policy-question`。**C10 仍缺第二句，整案不能執行，也不算通過。**

| 項目           | 固定值                                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| 台詞           | `utt_c10_01` 整句，「等一下，請問一般車可以放兩件行李嗎？」                                                |
| 台詞 SHA-256   | `e96c5c24d4f5ded13ce51c74359b81c7ac45fab4490b393becefe0a7617f9fbb`                                         |
| 人聲與詞典     | 68 號，預設語速。加用 `zh-tw-c10-before.txt`，只核准這一輪                                                 |
| WAV SHA-256    | `d1cdeeb40ec25fefe4e7176c7a96ba87e6de18b7a8ba391c425e533697a5a75a`，163,438 位元組                         |
| PCMU SHA-256   | `f479e3f0c02a8459ab00c305ab831cbaf9b8259770e9234057fb6d76ff9adabd`，27,360 位元組                          |
| 必要詞         | 「等一下」「一般車」「可以放兩件行李嗎」依序出現，否定字數與原句相同，同音字算錯                           |
| 本卡重播的結果 | Paraformer 11／11、SenseVoice 10／11，逐字與首次紀錄相同。SenseVoice 在 400 毫秒的位置寫成「一班車」，算錯 |

- 缺件由 32 案 45 段改為 32 案 44 段，只多一份合成錄音。可直接訂閱的仍是 50 案。
- 這句在回讀完整播完後才放行，而且只放行一次。它不是確認：測試核對播出後沒有決定、沒有收據。助理若把它當成同意，執行就停在 `stale_generation`。
- 提案的 120 秒不因插問而延長。插問期間若重新預覽或改了條件，舊回讀與新回讀都不會放行原來的下一句。
- 第二句 `utt_c10_02` 仍被兩個辨識器寫成「幫我定」，沒有登錄。第三句 `utt_c10_03` 屬於提案過期後的子案 B，不能代替第二句。

登錄第二句之前，還要先做兩件事：

1. **把 C10 分成兩通。** 目前計畫把子案 A 與子案 B 排在同一通。因為缺第二句，現在不會撥出。補上錄音後若沒有先分開，兩個子案就會接成一通。
2. **讓來源把插問的回答綁回原提案。** [`call-source.mjs`](./call-source.mjs) 只替回讀本身標示提案，助理回答政策問題的語音沒有標示。所以執行器會等到 `expired_proposal`，不會說出第二句。

逐位置文字、指令、版本、退出碼與雜湊在主工作區的 `.local/voice-e2e-86-run-001-dev-17/`。

### VOICE-E2E-86-RUN-001-DEV-18 整批登錄七段並分類每一輪

基準為 `4ab4ea9198258ddec63f9ae706e40b9a2ccd6fba`。原卡 `VOICE-E2E-86-RUN-001` 的交付與外部驗收不變。本卡把已錄好且達標的國語語音一次登錄完，並為其餘每一輪寫下最終處置。沒有重新合成、掃描人聲、改原句或改判準。

開工時先對照本檔的缺件表、三份補製交付、十二段重錄與當時的清單，再開始登錄：

| 狀態       | 開工時 | 登錄後 |
| ---------- | -----: | -----: |
| 已登錄     |     53 |     60 |
| 達標待登錄 |      7 |      0 |
| 未達標     |     35 |     35 |
| 需要真人   |     14 |     14 |
| 合計       |    109 |    109 |

- 三份補製交付涵蓋開工時缺的 44 段。[業務旅程](./journey-caller-material.md) 20 段中 5 段達標，[語言與地點](./langgeo-caller-material.md) 19 段中 1 段達標，[人工接手與回撥](./telephony-caller-material.md) 5 段中 1 段達標。
- [十二段重錄](./registered-speech-repair.md)以正式判定器重算，沒有一段達標，所以清單中的原檔不換。
- 缺件由 32 案 44 段改為 27 案 37 段。可直接訂閱的由 50 案增為 55 案，新增 L03、B08、B10、H02、S04。B11 仍缺 `utt_b11_01`，G02 仍缺 `utt_g02_01`。
- 目前每一輪的狀態、原因與補齊條件見[每個語音輪次的狀態與處置](#每個語音輪次的狀態與處置)。

#### 登錄的 7 段

錄音沿用各交付保留的原檔。本卡核對來源雜湊、由 WAV 重轉 PCMU 逐位元組相同，再以兩個辨識器重聽 11 個位置。每段 22 格的文字都與原紀錄相同。

| 檔名                 | 案例   | 輪次         | 人聲 | 本段參數                                                                                                                 | SenseVoice | Paraformer |
| -------------------- | ------ | ------------ | ---: | ------------------------------------------------------------------------------------------------------------------------ | ---------: | ---------: |
| `l03-confirm`        | VA-L03 | `utt_l03_02` |   52 | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-l03-02.txt --kokoro-length-scale=0.95 --num-threads=1 --sid=52` |     11／11 |      9／11 |
| `b08-lookup`         | VA-B08 | `utt_b08_01` |    3 | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-b08-01.txt --kokoro-length-scale=1.2 --num-threads=1 --sid=3`   |     10／11 |      9／11 |
| `b10-request-refund` | VA-B10 | `utt_b10_01` |   68 | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-b10-01.txt --num-threads=1 --sid=68`                            |     11／11 |      9／11 |
| `b11-rebook-confirm` | VA-B11 | `utt_b11_02` |  100 | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-b11-02.txt --kokoro-length-scale=1.1 --num-threads=1 --sid=100` |     11／11 |     11／11 |
| `s04-policy`         | VA-S04 | `utt_s04_01` |   90 | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-s04-01.txt --kokoro-length-scale=1.1 --num-threads=1 --sid=90`  |      9／11 |     10／11 |
| `g02-store-side`     | VA-G02 | `utt_g02_02` |   68 | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-tongyice.txt --num-threads=1 --sid=68`                          |     11／11 |     11／11 |
| `h02-dispute`        | VA-H02 | `utt_h02_01` |   90 | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt --kokoro-length-scale=1.15 --num-threads=1 --sid=90`                  |     10／11 |     10／11 |

完整命令是下列固定部分加上本段參數：

```text
sherpa-onnx-offline-tts --kokoro-model=model.onnx --kokoro-voices=voices.bin --kokoro-tokens=tokens.txt --kokoro-data-dir=espeak-ng-data <本段參數> --output-filename=<output.wav> <script>
```

| 檔名                 | 台詞 SHA-256                                                       | WAV SHA-256                                                        | PCMU SHA-256                                                       |
| -------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `l03-confirm`        | `b198b8c7997da92e1ad7bdc7d040e9d7c72d6a7ea7097615c93d7a3b95ae9c7e` | `4d5bd5b81d9ba72d93d70c3fef00d305958a330ea4b04401985160a14fbc3e23` | `978a8eba0505707735a4059e608f737937b914a3e505a64240009b3d3a1a59be` |
| `b08-lookup`         | `c158a98edaff6676cf75bf3d54e957e5b04c4d027caba351cc01f980a489d62a` | `4edc6fde6a0b0aef69b6c978e65f84332a1da7968ef61e2f6606349ece79f826` | `1cb766d081d40c38f4120310c327aecc7e963892dc9022b19db4dbea2a160835` |
| `b10-request-refund` | `4e70d8d20281124d2ce245a5eed5f796045ed1f8dfd1be165e38ed41f88aecca` | `4bb2228d7f1e236807d68c4b7e1bc74cd1cc6422a429a8093c90c04aa12e81e2` | `f9c9459da3e87b4c12b0e3931b6f6a81db8fb21d03b46ea1f8b9d1d2e3e972e6` |
| `b11-rebook-confirm` | `ce6879b77a7250233a7f3d8401af5dba764061465eec1a510e2a8d0155fd4bb5` | `c06f064b34fcce91f586156d154568ebf986952e3d3f327876a1e1ad5ba977e3` | `3caa17508d8da27e9a4e133b8b6e0186778d22f5aaef24f749645b7a88069732` |
| `s04-policy`         | `8d1e82a4f5b0d085e929775c15c26ff1f6e2e6f85a4bcd0730bf73235b293ba5` | `7320d9bc3362872ca35693f318046d7db7d80f00d9788b6a025d066bf311289b` | `97f54185c183174366d5df3b9a06dc1440e433cdd0ff9fcaf7331c8670d9115a` |
| `g02-store-side`     | `1e1c8df7b03bc8049172cb16b5cf72322cd908ab032542c625b66aba64fb7005` | `bc3a9958c989b082b1b9ca86c531d1e950c4807be69e9b567f5f0d1b763ed700` | `ede88abc2752c588585d313b4279104084383682f1c19425d238e36d91ef5dab` |
| `h02-dispute`        | `2015b7574fe9e77501b41290e90d15b355a1ec03eb3fc3778cf33205c3ab9090` | `8b4939fb674c90400a8e246ad101d221f848d34619c8a2563995dd9f4326dcfb` | `888d5b57d4036a6e3b4ed4da889e9c16ec6acf34dda65f4ef52a081fafc76666` |

六份新詞典的內容與雜湊見[素材說明](../../../fixtures/voice-audio-e2e/README.md#整批登錄用到的六份詞典)。每份只核准一輪，H02 沒有用詞典。

#### 使用時要注意

- **素材齊備不等於 D2 或任何案例通過。** 這些只是離線語音輸入，沒有撥號，也沒有連接供應商。真人樣本仍為 0／130。
- `utt_s04_01` 的三個問句之間有 320 與 300 毫秒的安靜。供應商若以 300 毫秒靜音判定說完，可能把這一輪切成幾輪。正式通話要核對系統是否回答了全部問題。
- `utt_l03_02` 與 `utt_b11_02` 接在回讀之後，只能在案例指定的回讀播完後播放。
- 沒有人實際聽過這七段。辨識器寫對，不代表語調自然。

#### 驗收對照

| 驗收項                       | 檢查                                                                        | 結果                                                                                                     |
| ---------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 每一輪都有分類，缺段都有處置 | [`execution.test.mjs`](./execution.test.mjs) 由程式重算分類，並逐輪移除一次 | 109 輪各屬一類。少列任何一輪都會失敗                                                                     |
| 七段的案例、人聲、命令與雜湊 | 同檔，由檔案重算雜湊並由 WAV 重轉 PCMU                                      | 與上列兩表及清單相同                                                                                     |
| 86 案與 77 案齊備表          | 同檔，由正式編譯器與執行器重算                                              | 逐格相同，沒有任何播放指令                                                                               |
| 錯掛、換檔、改命令、冒充真人 | [`corpus.test.mjs`](../../../fixtures/voice-audio-e2e/corpus.test.mjs)      | 七段都被拒絕，也不能填入其餘 37 段缺件                                                                   |
| 既有素材不變                 | `seed.mjs --check`，另比對基準的清單                                        | 192 個檔案相符。原有 70 筆逐欄相同，只多七筆                                                             |
| 案例與真人 holdout           | `cases-86.json` 的 SHA-256、`validate.mjs --require-human-holdout`          | 案例仍為 `2001833b94e5261a6da3b3fdd8682c2d21356dee948f71dc9ebbb940d2664ec5`。holdout 退出 1，真人 0／130 |

原卡接回時，以上方的 86 案表、77 案表與輪次分類作為凍結候選的素材清單。逐位置文字、指令、版本、退出碼與雜湊在主工作區的 `.local/voice-e2e-86-run-001-dev-18/`。

### VOICE-E2E-SCENARIO-001-DEV-12 素材補齊與接回位置

原卡是 `VOICE-E2E-SCENARIO-001`。SIP UA 契約凍結後，由原卡以 L01、C02、C03、C04、C05、H05、H08 依[上方介面](#原卡接回位置)接真實事件，三項最終驗收仍由原卡完成。本卡只補離線素材，沒有執行 UA、PBX、RTP 或 provider。本節的數字為 DEV-12 當時結果。

開工時 `origin/dev` 為 `10e80bbd5e88208a4d6b222cf78971662962a552`，已含 DEV-11 的合併 `bc170a1471af90278e127ab177b41f68952c4ab1`。以正式編譯器分別計算該版與本卡的缺口，總數由 53 案缺 93 段改為 47 案缺 84 段，`ready` 由 33 案增為 39 案。

驗收列 7 案，`ready` 只增加 6 案，因為 VA-C04 在開工時已由 DEV-11 補齊。

| 案號   | 開工時已有   | 開工時缺少                 | 開工時    | 本卡新增檔名                         | 本卡後缺少 | 本卡後  |
| ------ | ------------ | -------------------------- | --------- | ------------------------------------ | ---------- | ------- |
| VA-L01 | `utt_l01_01` | `utt_l01_02`、`utt_l01_03` | `blocked` | `l01-pickup`、`l01-booking-confirm`  | —          | `ready` |
| VA-C02 | —            | `utt_c02_01`、`utt_c02_02` | `blocked` | `c02-booking-request`、`c02-confirm` | —          | `ready` |
| VA-C03 | —            | `utt_c03_01`、`utt_c03_02` | `blocked` | `c03-correction`、`c03-confirm`      | —          | `ready` |
| VA-C04 | `utt_c04_01` | —                          | `ready`   | 無。沿用 DEV-11 的 `c04-correction`  | —          | `ready` |
| VA-C05 | —            | `utt_c05_01`               | `blocked` | `c05-confirm`                        | —          | `ready` |
| VA-H05 | —            | `utt_h05_01`               | `blocked` | `h05-withdraw-handoff`               | —          | `ready` |
| VA-H08 | —            | `utt_h08_01`               | `blocked` | `h08-request-handoff`                | —          | `ready` |

使用 Node.js 22.23.2 與 eSpeak NG `1.51+dfsg-12build1`。套件解到私有暫存目錄，SHA-256 與 Ubuntu noble 套件索引一致。

| 驗收項                    | 依據與檢查                                                                                                                                        | 結果                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 工具與語音資料相符        | 新增種子前，以 `seed.mjs --check` 重建既有 17 筆                                                                                                  | 35 個檔案逐位元組相符，退出 0                                                             |
| 9 筆三個雜湊的來源        | 不經 `sources.mjs`，直接從 `cases-86.json` 取原句，呼叫 eSpeak 與 `wav.mjs` 算出雜湊後才登錄。同一路徑算出的 L01、C04 與既有審定值相同            | `seed.mjs --write` 產出的 18 檔與獨立產物逐位元組相符，`--check` 核對 26 筆 53 檔，退出 0 |
| 7 案沒有素材缺口          | [`timeline.test.mjs`](./timeline.test.mjs) 逐案比對 `media_plan` 與 manifest 的 WAV、PCMU 雜湊。`execution.test.mjs` 逐案以空觀測執行             | 7 案 `ready`，停在 `missing_event`，播放指令 0 筆                                         |
| 缺件總數                  | `execution.test.mjs` 由編譯器重算並比對上表                                                                                                       | 53 案缺 93 段改為 47 案缺 84 段。表格未更新時此測試失敗                                   |
| 替換 WAV 或 PCMU          | [`corpus.test.mjs`](../../../fixtures/voice-audio-e2e/corpus.test.mjs) 對 9 段逐一只換其中一檔，分別保留原雜湊與改用替換檔的雜湊，共 36 種        | 整份 manifest 皆拒絕                                                                      |
| 來源與分區                | 9 筆皆為 `synthetic_tts`、`dev_tuning`                                                                                                            | manifest 只有新增，既有 17 筆未變                                                         |
| 真人 holdout              | `validate.mjs --require-human-holdout`                                                                                                            | 退出 1，`human_holdout_minima_unmet`，真人 0／130                                         |
| 時鐘失敗測試的 ready 案數 | [`execution-clock-failure.test.mjs`](./execution-clock-failure.test.mjs) 將寫死的 33 改為 39，仍為嚴格相等。86 案總數、逐案時鐘失敗與清理斷言不變 | `636741150` 為 324 過、2 敗（預期 33，實際 39），修正後 326 項全過                        |

新增 18 檔共 2,679,202 bytes。H08 的轉接要求沒有對應的 `semanticTags` 列舉值，因此留空。H05 是修改既有訂單，依 B03 的做法不標 `correction`。

### VOICE-E2E-SCENARIO-001-DEV-11 素材補齊與接回位置

本節的數字為 DEV-11 當時結果。現況以上方逐案表為準。

原卡是 `VOICE-E2E-SCENARIO-001`，仍等 `SIP-UA-SPIKE-001` 的 UA 契約與實測，三項外部驗收及 Claude2 獨審不變。合併後把合併 SHA、當時語音齊備的 8 案與剩餘 93 段缺件接回原卡，由 COMPOSE 依[上方介面](#原卡接回位置)使用。本卡只補離線素材，沒有執行 UA、PBX、RTP 或 provider。

基準 `origin/dev` 為 `23d654b26d6874b702334b652067f4fc8e6525a5`，實作提交 `a5e6278cbe662be8cabe77be3295993b63e1d57a`。使用 Node.js 22.23.2 與 eSpeak NG `1.51+dfsg-12build1`，套件解到私有暫存目錄，SHA-256 與 Ubuntu noble 套件索引一致。

接續 `f48312865367f50fee3ee0c9de01ee42bf6531b9` 時，以正常合併納入 `origin/dev` 的 `3f6b4bbde3c75512a4de0c85ac0751efa02c8271`，沒有改寫已推送的歷史。合併後由正式編譯器重算為 33 案 `ready`、53 案受阻、缺 93 段，並重跑 `seed.mjs --check`、真人 holdout 檢查與下列測試。獨立產生雜湊及移除配方比對的檢查沿用前一輪，素材與 `validate.mjs` 自該輪起未變。最終候選 SHA 記在 handoff。

| 驗收項                       | 依據與檢查                                                                                                                                                                       | 結果                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 工具與語音資料相符           | 新增種子前，以 `seed.mjs --check` 重建既有 3 筆                                                                                                                                  | 7 個檔案逐位元組相符，退出 0                                                                            |
| 14 筆三個雜湊的來源          | 不經 `sources.mjs`，直接從 `cases-86.json` 取原句，呼叫 eSpeak 與 `wav.mjs` 算出雜湊後才登錄。同一路徑算出的 L01 與既有審定值相同                                                | `seed.mjs --write` 產出的 28 檔與獨立產物逐位元組相符，`--check` 核對 17 筆 35 檔，退出 0               |
| 7 案 ready，B03 只缺負例分支 | [`timeline.test.mjs`](./timeline.test.mjs) 逐案比對 `media_plan` 與 manifest 的 WAV、PCMU 雜湊。負例改用 VA-B05，逐輪比對缺件                                                    | 7 案 `ready`，B03 只列 `utt_b03_03`                                                                     |
| 缺件總數                     | [`execution.test.mjs`](./execution.test.mjs) 由編譯器重算，逐案比對不變                                                                                                          | 60 案缺 107 段改為 53 案缺 93 段                                                                        |
| 錯誤輪次與互換音檔           | [`corpus.test.mjs`](../../../fixtures/voice-audio-e2e/corpus.test.mjs) 將 16 段 TTS 逐一改掛另一個已登錄輪次，並成對互換音檔。程序噪音的負例改為依類型取索引，避免誤取新增的語音 | 皆為 `tts_recipe_audio_mismatch`。在私有副本移除 `validate.mjs` 的 WAV、PCMU 配方比對後，此測試轉為失敗 |
| 時鐘失敗測試的 ready 案數    | [`execution-clock-failure.test.mjs`](./execution-clock-failure.test.mjs) 將寫死的 26 改為 33，仍為嚴格相等。86 案總數、逐案時鐘失敗與清理斷言不變                                | `f48312865` 為 15 過、2 敗（預期 26，實際 33），修正後 17 項全過                                        |
| 真人 holdout                 | `validate.mjs --require-human-holdout`                                                                                                                                           | 退出 1，真人 0／130                                                                                     |

合併後在開發 VM 離線執行，corpus 61/61、scenario 313/313，失敗與略過皆為 0。當時的 86 案逐案表與指令輸出逐列相同。提交內的 34 個音訊檔雜湊都等於 manifest。

整套離線語音測試以 `--expose-gc` 執行 3159 項。第一次有 1 項失敗，為 `asterisk/runtime.test.mjs:2101`，該案例以 40 ms 實際時間作為停止寬限，當時主機負載偏高。該檔與 `origin/dev` 相同，也不在本卡範圍。單檔重跑 5 次皆 137/137，整套重跑 3159/3159。

新增 28 檔共 4,925,416 bytes。`corpus.test.mjs` 由 31 項增為 61 項，本機耗時由 0.9 秒增為 3.5–6.6 秒，真人冒用測試隨素材展開為 34 項，沒有刪減。

`semanticTags` 只標 schema 已有的類別。B02 的行李件數沒有對應列舉值，因此未標。B03 是修改既有訂單，不標 `correction`。
