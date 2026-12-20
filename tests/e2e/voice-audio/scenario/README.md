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

---

## DEV-3：離線事後檢核、PR #4072 C04 確認停止點與介面說明

`VOICE-E2E-SCENARIO-001-DEV-3` 最初基於 `origin/dev` 的 `6e0cfa54cfa875d0094af11a4021126b7990c092`，本輪退修由 `2ef6630d6` 接續 #4089 原候選 `48d06657aa90fe681971f739214238d88db386bc`，交付離線事後檢核模組 [`verification.mjs`](./verification.mjs) 與單元測試 [`verification.test.mjs`](./verification.test.mjs)，僅計元件 **D1**。原卡 `VOICE-E2E-SCENARIO-001` 仍保留其既有交付、`depends_on: ["VOICE-E2E-CORPUS-001", "VOICE-E2E-SIP-UA-SPIKE-001"]` 與授權 hosted 驗收，本子卡不改動原卡或其候選、不重複 [`timeline.mjs`](./timeline.mjs) 與 [`execution.mjs`](./execution.mjs) 的既有符號，亦不啟動任何 SIP UA、PBX、DB、Docker 或產品服務。

### Scenario 三模組分工（DEV-1 / DEV-2 / DEV-3）

| 模組                                     | 來源子卡                       | 職責與邊界                                                                                                                                            | 嚴禁事項                                                           |
| ---------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [`timeline.mjs`](./timeline.mjs)         | `VOICE-E2E-SCENARIO-001-DEV`   | 離線編譯 `cases-86.json`（`compileCase`、`compileAllCases`）、單調時鐘 `createMonotonicClock`、純事件 reducer `applyEvent`/`runTimeline`、`beginWait` | 不寫入評分標籤或預期結果、不讀牆鐘或 sleep                         |
| [`execution.mjs`](./execution.mjs)       | `VOICE-E2E-SCENARIO-001-DEV-2` | 事件驅動播放迴圈 `executeCase`；依實際 `playback()` 快照、提案世代與租約期限送出 `play` 指令                                                          | 不讀取 `expected_tools`、不注入文字或工具、不回傳業務成敗判決      |
| [`verification.mjs`](./verification.mjs) | `VOICE-E2E-SCENARIO-001-DEV-3` | 串接 `execution.mjs` 與 `timeline.mjs` 的純事後檢核、反注入防線、PR #4072 C04 確認停止點、回讀更正與交接/租約/撤回判定                                | 不修改輸入事件或 fixture、不觸發工具、不把模擬席位計為 D3 真人服務 |

### `verification.mjs` 模組介面與契約

[`verification.mjs`](./verification.mjs) 僅匯入 `./timeline.mjs`（`REJECTIONS`、`createTimelineState`、`runTimeline`）、`./execution.mjs`（`executeCase`）及 `../evidence/format.mjs`（`fixtureFor`）：

1. **列舉與常數（`Object.freeze`）**
   - `VERIFICATION_STATUSES`：`["pass", "fail"]`。
   - `CONFIRMATION_MODES`：`{ CONFIRM: "confirm", REJECT: "reject", BARGE_IN_BEFORE_PROPOSAL: "barge_in_before_proposal" }`。區分 PR #4072 **C04**（`B01` 正向確認與 `B01-reject` 提案覆誦後拒絕）與案例 **`VA-C04`**（回讀播放期間 1150 ms 插話且不應進入 proposal）。
   - `HANDOFF_OUTCOMES`：`{ WAIT: "handoff_wait", CONNECTED: "connected", NO_ANSWER: "no_answer", WITHDRAWN: "withdrawn", LEASE_EXPIRED: "lease_expired" }`。
   - `HANDOFF_ENDPOINTS`：`{ AGENT_SIMULATOR: "agent_simulator", ISOLATED_AGENT_UA: "isolated_agent_ua", CONSENTED_HUMAN_AGENT: "consented_human_agent" }`。
   - `VERIFICATION_REASONS`：固定 snake_case 失敗碼（涵蓋注入違規、工具缺漏/未關/越界失敗、未到確認階段 `stopped_before_confirmation_stage`、舊 proposal 未失效 `old_proposal_not_invalidated`、交接缺接聽/缺橋接 ACK/非隔離通道/租約未到期/未撤回，以及 `simulated_agent_cannot_count_as_human_service`）。
2. **`detectForbiddenInjections({ events, commands, sideEffects })`**
   - 必須在 `runTimeline` 之前檢查，攔截文字注入（`text_injected`、`textInjection`）、oracle/harness 工具注入（`oracle_tool_call`、`forcedByHarness`、`injected`）、偽造成功/同意注入（`synthetic_success`、`injected_confirmation`、`injectedConsent`）、`play` 指令夾帶非媒體鍵值（`expected_tools`、`text`、`toolName`、`forceSuccess` 等）以及預建訂單（`preExistingOrders > 0`、`prebuiltOrder`）。
3. **`compareExpectedTools({ caseId, callIdHash, events, executionResult, fixtureRow, ... })`**
   - 只讀 `fixtureRow ?? fixtureFor(caseId)` 的 `expected_tools` 與 `allowed_error_codes`，在通話事後比對已接受的 `tool_call_started`／`tool_call_completed`：檢查覆蓋率（允許重複工具與與執行順序無關之集合比對）、意外工具、未關閉工具、`rejectedToolEvents`、缺失／未知 outcome 與未列入 `allowed_error_codes` 的失敗。合法結果為 `succeeded`、`committed`、`replayed`、有白名單錯誤碼的 `pending`／`failed`／`denied`；此處不宣稱 DB/API 成功。
4. **`verifyConfirmationStopPoint({ mode, ... })` 與 `verifyC04StopPoints({ confirmCall, rejectCall })`**
   - 依 `git show ffbef55066ee3f6a3568df140df697515ee1a726:docs/03-runbooks/project-supervisor-continuation-20261216.md`（PR #4072 C04 規格）檢核：
     - `confirm`：須經過有效 `proposal_presented`、**晚於回讀**的明確 `confirmation_decided(confirm)`、單一綁定同版本 `receipt_committed`；要求工具證據時須唯一 `committed` 提交、所有 `committed`／`replayed` 工具綁同一收據操作、收據在提交工具起訖時間內（同操作合法 replay 可保留），且完整因果工具序列；快照無工具時序不得冒充因果證據。`requireDispatchReadback` 要求明示 `orderCount=1`、`dispatchCount=1`、`driverTaskCount===1`。
     - `reject`：須實際到達 `proposal_presented` 與**晚於回讀**的明確 `confirmation_decided(reject)`，且零 `receipt_committed`、零訂單/派單副作用、不得有任何工具 committed/replayed；要求工具證據時需完整因果工具序列與成功回覆，要求讀回時須明示三個零數量（`null` 非零證據）。
     - **未到確認階段獨立標失敗**：無論 `mode` 為 `confirm` 或 `reject`，只要 `stageReached` 停在 `no_call`、`before_session_ready`、`before_proposal`、`proposal_presented_without_decision` 或 `corrected_without_final_decision`，即使零訂單／零收據，仍設 `stoppedBeforeConfirmation: true` 並輸出 `stopped_before_confirmation_stage` 與對應缺口。
     - `verifyC04StopPoints` 要求正向確認與負向拒絕兩通各自獨立且不得共用 `callIdHash`（`reused_call_id_across_c04_runs`）。
5. **`verifyProposalLifecycle({ callIdHash, events, executionResult, proposalIdHash, expectCorrection, expectedFinalDecision, ... })`**
   - 檢核回讀後更正（`decision: "correct"`）、必須有更正後完成的較新版本回讀（`atMs` 晚於最後更正）；升版並更換 `playbackIdHash`，兩版都帶 `playbackGeneration` 時嚴格遞增。無錄製更正事件時 `expectCorrection: true` 不會被純狀態快照冒充；禁止舊版或已到期提案產生收據，僅計入綁定已呈現 proposal／版本／播放的過時確認或收據拒絕；重複 `sip_bye` 不算舊提案攔截。
6. **`verifyHandoffLifecycle({ callIdHash, attemptIdHash, events, executionResult, expectedOutcome, agentEndpoint, callerChannelIdHash, claimHumanService, executionMode, strictNoRejections })`**
   - 檢核 `handoff_wait`、隔離 `agentChannelIdHash` 接聽（`handoff_connected`）、同通話/attempt/lease/owner/channel 且 `answeredAtMs < mediaAckAtMs < deadlineMs` 的橋接 `handoff_media_ack`、到期無人接聽 `no_answer`、撤回 `withdrawn` 與 `lease_expired`。
   - 離線或模擬端（`agent_simulator`、`isolated_agent_ua`）永遠輸出 `humanServiceCredit: { countsAsHumanService: false, d3HumanAgentSatisfied: false, evidenceLevel: "D1_offline_contract" }`；若試圖宣告為真人服務（`claimHumanService: true`）則直接失敗。
7. **`verifyScenarioRun(options)` 與 `executeAndVerifyCase(executionOptions, verificationOptions)`**
   - `executeAndVerifyCase` 以唯讀 tap 包裝 `executionOptions.source` 側錄原始觀察再轉交 `executeCase`（絕不把 `verificationOptions` 或 `expected_tools` 傳入 `executeCase`），執行完成後才呼叫 `verifyScenarioRun` 輸出 `{ execution, recordedEvents, verification }`。只把當前 wait 截止前、執行器尚未停止時送達的觀察作為評分候選；`recordedEvents` 保留完整原始 tap 供診斷，後續 callback 不能補成功。`caseId`、`callIdHash`、`events`、`executionResult` 只能由執行器與 tap 決定：外層或 `tools`／`confirmation`／`proposal`／`handoff` 選項不可置換這四個證據身分；仍可設定評分選項。獨立離線重播完整已錄事件可直接呼叫 `verifyScenarioRun`。tap 可能收錄 guard 到期或執行器停止後的 callback；包裝入口以 executor 的受理時窗、最終 `execution.state` 與拒絕紀錄判定，不能以 `execution.state.atMs > replayed.atMs` 猜受理。純 `verifyScenarioRun({ events })` 才能獨立驗證**另一份完整錄製**，不得把停止後的 tap 附在原 executor 上補造接通或確認。靜默鬧鐘仍由執行器狀態補足期限，不在 `recordedEvents` 增造任何業務事件。

### 與 COMPOSE 及原卡接線位置

未來在 `VOICE-E2E-SCENARIO-001`（於 `VOICE-E2E-CORPUS-001` 與 `VOICE-E2E-SIP-UA-SPIKE-001` 解阻後）及 `VOICE-E2E-COMPOSE-001` 的 `run.mjs` 整線順序如下，各層維持單一責任：

```js
import { runLifecycle } from "../compose/lifecycle.mjs";
import { validateBundle } from "../evidence/validate.mjs";
import {
  executeAndVerifyCase,
  verifyScenarioRun,
  verifyC04StopPoints,
} from "../scenario/verification.mjs";

// 1. COMPOSE runLifecycle({ runId, stages, scheduler, overallTimeoutMs }) 取得隔離資源（DB、Asterisk/UA、Provider）
// 2. 使用 execution.mjs / verification.mjs 執行並側錄事件（executeCase 不接觸 expected_tools）：
//    const { execution, recordedEvents, verification } = await executeAndVerifyCase(
//      { caseId, playbackIndex, callIdHash, source, clock, timeoutMs, send, signal },
//      { fixtureRow, confirmation, proposal, handoff },
//    );
// 3. executeCase 於步驟完成或 sip_bye 即停訂閱，故此時尚無 teardown_complete，
//    不能在上述入口要求 requireCleanTeardown: true。COMPOSE 另行持續收集真實
//    confirmation_decided、receipt_committed、tool 與 teardown_complete 至完整錄製；
//    然後 verifyScenarioRun({ caseId, callIdHash, events: completeRecording,
//      fixtureRow, confirmation, requireCleanTeardown: true });
//    C04 兩通完整獨立錄製交 verifyC04StopPoints({ confirmCall, rejectCall })。
//    不可用 executeCase 停止後的 tap callback 補造成功。
// 4. 結束後由 COMPOSE 呼叫 result.dispose() 逆序清理，並由 evidence/validate.mjs 的 validateBundle 驗證真實 hosted artifacts。
```

### DEV-3 正反例覆蓋與離線驗證證據

以下離線檢核由 #4089 候選 `48d06657aa90fe681971f739214238d88db386bc` 接續到新分支（base `2ef6630d6`），以 Node.js `v22.23.2`、限時命令重跑；使用單調時鐘與離線事件流（無 sleep、無 SIP UA/PBX/DB/Docker/瀏覽器）。表中舊版 DEV-3 的 13/71/369 為原候選紀錄；本輪結果見下方退修表。

| Finding／驗收項                                                        | 原始碼依據與修改位置                                                                                                 | 舊版重現 → 修正版結果                                                                                                                                                                                                              | 命令、退出碼、執行版本與證據位置                                                                                                                                           | 未驗項與具體限制                                                        |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `expected_tools` 純事後比對與反注入守衛                                | [`verification.mjs`](./verification.mjs) `detectForbiddenInjections`、`compareExpectedTools`、`executeAndVerifyCase` | 基準無 `verification.mjs`；修正版對 `VA-B01`/`VA-C03`/`VA-A01`/`VA-R05` 正例全過，注入文字/工具/成功/預建訂單與缺漏/未關/被拒/越界失敗全攔截，改寫 `expected_tools` 不影響 `executeCase` 指令                                      | `timeout 30s node --test --test-reporter=spec tests/e2e/voice-audio/scenario/verification.test.mjs`（exit 0，13/13 pass，0 fail/skip）；Node `v22.23.2`                    | 僅離線 D1 契約驗證；真實 LLM 工具呼叫做證留待原卡與 hosted provider run |
| PR #4072 C04 確認停止點（正向確認、覆誦後拒絕、未到確認失敗）          | [`verification.mjs`](./verification.mjs) `verifyConfirmationStopPoint`、`verifyC04StopPoints`                        | 基準無離線 C04 停止點判定；修正版驗過 B01 正向確認、B01-reject 提案覆誦後拒絕、`VA-C04` 1150 ms 插話；未到提案（`before_proposal`）或未到決定（`proposal_presented_without_decision`）即使零訂單亦獨立標 fail                      | 同上 `verification.test.mjs` 第 5–8 案（exit 0）；依 `git show ffbef55066ee3f6a3568df140df697515ee1a726:docs/03-runbooks/project-supervisor-continuation-20261216.md` 對讀 | 不在本地啟動 `voice-full-booking-sim.yml`、真 PG 或真實 provider        |
| 回讀後更正與舊 proposal 失效                                           | [`verification.mjs`](./verification.mjs) `verifyProposalLifecycle` 與 `timeline.mjs` `applyEvent`                    | 修正版串接 `executeAndVerifyCase` 跑完 `VA-C03` v1→`correct`→v2 確認與收據，v1 過時確認與收據均被 `STALE_GENERATION`/`RECEIPT_WITHOUT_CONFIRMATION` 攔截；重用 `playbackIdHash` 與恰好到期邊界皆失敗                               | 同上 `verification.test.mjs` 第 9–10 案（exit 0）                                                                                                                          | 語音原檔仍受限於 CORPUS 真人/合成覆蓋缺口；待原卡整合真實 RTP/provider  |
| 交接等待、隔離 agent UA 接聽、橋接 ACK、租約、無人接聽、撤回與模擬界線 | [`verification.mjs`](./verification.mjs) `verifyHandoffLifecycle`、`verifyScenarioRun`                               | 修正版驗過 `handoff_wait`、`VA-H08` 隔離 UA 接聽+ACK、`no_answer`、`lease_expired`、接聽前後 `withdrawn`、缺 ACK/同通道/錯綁定/重複 ACK/到期 ACK 拒絕，且 `claimHumanService` 於模擬端必定失敗並保持 `countsAsHumanService: false` | 同上 `verification.test.mjs` 第 11–13 案（exit 0）；含既有情境與關聯模組回歸共 `71/71` 及 `369/369` 全過（exit 0）                                                         | 雙向 PSTN/真人工席位語音（D3 `evt_h08_two_way`）保留原卡外部驗收        |
| 靜態語法、格式、Lint 與同 SHA 獨立審查／CI                             | `tests/e2e/voice-audio/scenario/{verification.mjs,verification.test.mjs,README.md}`                                  | 新增檔案經語法、Prettier、ESLint（`--max-warnings=0`）、trailer 與 scope 分類檢查皆通過                                                                                                                                            | 原候選 `node --check`、`eslint --max-warnings=0`、`prettier --check`、`git diff --check`、`check_commit_trailers.py`（均 exit 0）                                          | 同 SHA 獨立審查（`Gemini`）與 hosted CI 待交接後由既有 review/bus 收錄  |

### #4089 退修 F1–F4：同一任務逐項定位與回歸

Gemini 審查 `48d06657aa90` 指出下表四項。移植原候選檔案的本地錨點 `d2a9a207cfed081358689fb575ea73b418cbaea2` 與原候選此三檔內容相同；先新增 F1–F4 最小回歸，執行 `timeout 40s node --test --test-name-pattern='^F[1-4]:' tests/e2e/voice-audio/scenario/verification.test.mjs`：**exit 1、0 pass/4 fail**（實測各項 `actual` 與 `expected` 不符；非缺套件）。修復後同命令 **exit 0、4 pass/0 fail**。外界皆以離線假時鐘/錄製事件/素材索引替代；被測函式本身未 mock。臨時輸出 `/tmp/pi-voice-dev3-red.log` 與 `/tmp/pi-voice-dev3-green.log` 非 durable artifact；本表與測試碼保留重現依據。

| Finding / 驗收          | 正式呼叫路徑與修復位置                                                                                                               | 舊候選重現 → 本輪結果                                                                                                                                                             | 尚未驗證               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| F1 鬧鐘期限脫鉤         | `executeAndVerifyCase → executeCase.tick → resolveTimeline`：採用 executor 已推進時鐘的實際狀態（原 #4093 僅重播補 tick，見後續 F6） | `VA-H08` 原錄製至 10ms、內部到 100ms，原 `handoff` fail / `wait` → `no_answer` pass / `expired`；`VA-C03` 原漏到期 → `proposal_expired` 且確認 fail；只提供未到期錄製事件仍不誤判 | 真 PBX / 提案 readback |
| F2 pending 空白名單     | `compareExpectedTools` 對所有 pending 查白名單，無碼時用 `OPERATION_PENDING`                                                         | `VA-B01` 空白名單中帶 `RESOURCE_NOT_ACCESSIBLE`（或無碼）原 pass → `disallowed_tool_failure`；`VA-R05` 合法 `OPERATION_PENDING` 保留正向                                          | 真 provider            |
| F3 派遣讀回缺席         | `verifyConfirmationStopPoint` 的 `requireDispatchReadback` 強制核對 sideEffects 三項數量                                             | confirm 原省略/null sideEffects pass → `invalid_side_effect_count`；完整 order/dispatch/driver task 各 1 仍 pass                                                                  | 正式 DB 收據           |
| F4 更正未完成／代次不升 | `verifyProposalLifecycle` 要求更正事件後至少兩版且回讀時間、ID/代次新鮮                                                              | 原 v1 correct 無 v2 在無 `expectedFinalDecision` 時 pass → `old_proposal_not_invalidated`；重用代次、不晚於更正、無更正事件皆 fail；v2 新代次 pass                                | 真音訊回讀             |

#4093 `a8134e0de` 當時 `timeout 60s node --test --test-reporter=spec tests/e2e/voice-audio/scenario/verification.test.mjs` **17/17 pass**；`timeout 60s node --test --test-reporter=spec tests/e2e/voice-audio/scenario/*.test.mjs` **75/75 pass**；`timeout 120s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs` **373/373 pass**（三者 exit 0；fail/skip/cancel 皆 0）。`eslint --max-warnings=0`、`node --check` 亦 exit 0；同 SHA reviewer、hosted CI、merge 與原卡授權 hosted 驗收皆 pending，不能以本地 D1 冒充。另見本輪結案命令檢查結果。

```sh
timeout 15s node --check tests/e2e/voice-audio/scenario/verification.mjs
timeout 15s node --check tests/e2e/voice-audio/scenario/verification.test.mjs
timeout 30s node --test --test-reporter=spec tests/e2e/voice-audio/scenario/verification.test.mjs
timeout 30s node --test tests/e2e/voice-audio/scenario/*.test.mjs
timeout 90s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs
timeout 60s ./node_modules/.bin/eslint tests/e2e/voice-audio/scenario --max-warnings=0
timeout 30s ./node_modules/.bin/prettier --check tests/e2e/voice-audio/scenario
git diff --check origin/dev...HEAD
```

### #4093 退修 F5–F9：Codex 獨立審查與本輪離線回歸

Codex 退回 #4093 `a8134e0de5acb3e62e6598bfd9adea2f440e9666`；前輪 #4089 `48d06657aa90fe681971f739214238d88db386bc` 的 F1–F4 在 #4093 重現 4/4 通過。Codex 用 Node v22.23.2、`verification.test.mjs` helper 和正式 verifier 做的本輪五項舊版 probe **exit 0（5 個錯誤接受）**；以下新測試直接呼叫正式函式，對同樣觸發輸入斷言 fail，並保留正例。程式／測試錨點 `80c9f807e`（尚非審查候選）；本輪 closeout SHA 見 task handoff。測試只模擬錄製事件、時鐘、素材與外界事件來源，不 mock `verification.mjs`、`execution.mjs` 或 reducer。命令於本 task worktree 執行；結果限 D1，不取代原卡 hosted evidence。

| Finding／驗收                  | 正式呼叫路徑及修正邊界                                                                                                                                                                   | #4093 舊版重現 → 本輪新測試結果                                                                                                                                       | 限制／後續                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| F5 證據身分被選項取代          | `executeAndVerifyCase → verifyScenarioRun → compareExpectedTools/verifyConfirmationStopPoint/verifyProposalLifecycle/verifyHandoffLifecycle`：兩層評分選項均先展開，最後固定四種證據身分 | 只錄 ready 5 筆、`execution.reason=missing_event` 原可偽造完整確認 pass；跨通話 B 證據冒充 A 亦 pass → 兩者 fail；獨立完整離線 B 錄製 pass                            | tap 並非獨立第三方證據；整線由原卡驗證                                 |
| F6 guard 過期但 tap 收錄舊 ACK | `executeAndVerifyCase → resolveTimeline`：執行時鐘晚於錄製重播時使用 executor 最終狀態／拒絕；工具僅以 executor 已完成項作佐證                                                           | 100ms 送 99ms ACK：原 execution expired、verification connected pass → 兩者一致 fail；99ms 準時送達仍 connected pass；F1 無事件鬧鐘回歸維持                           | 真 UA/PBX/雙向音訊待原卡                                               |
| F7 C04 四種漏檢                | `verifyConfirmationStopPoint`、`hasCausalBookingToolSequence`：晚於回讀、confirm tool/receipt 同 operation、reject 禁 committed/replayed、兩通明示工具與讀回                             | mismatch operation、reject committed、reject 缺工具／null 副作用、confirm 同刻決定，原各 pass → 新各 fail；完整 confirm+reject pair pass，未到確認的零訂單早停仍 fail | 讀回數量為離線參數，真 PG/API 交 evidence v2 的 `validate.mjs:704–770` |
| F8 未知／缺 outcome            | `compareExpectedTools` 只接受正式 outcome 及離線 pending 契約                                                                                                                            | t5 無 outcome／`error` 原各 pass → `disallowed_tool_failure`；VA-R05 白名單 pending pass                                                                              | 工具真結果與權限由 hosted 判定                                         |
| F9 第二次 BYE 冒充過時攔截     | `verifyProposalLifecycle` 只計特定 proposal/version/playback 綁定的 confirmation/receipt 拒絕                                                                                            | v1→v2 後兩次 `sip_bye` 原 `staleAttemptsBlocked` 非空 → fail/空；v1 過時確認與收據仍受拒且既有正例 pass                                                               | 新播放在真 provider 的觀測待原卡                                       |

本輪 Node.js `v22.23.2`：`timeout 45s node --test --test-name-pattern='^F[5-9]:' tests/e2e/voice-audio/scenario/verification.test.mjs` **5/5 pass**，`timeout 60s node --test tests/e2e/voice-audio/scenario/verification.test.mjs` **22/22 pass**，`timeout 30s node --test tests/e2e/voice-audio/scenario/*.test.mjs` **80/80 pass**，`timeout 120s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs` **378/378 pass**；各 0 fail/skip/cancel，exit 0。原 17/75/373 是 #4093 結果而非新候選。`node --check`、ESLint、Prettier、diff／trailers 請以最後 closeout 同 SHA 檢查為準；CI 與 Codex 同 SHA 複核 pending。CI `50589404039` 舊版 smoke job `156099994395` failure、voice audio D1 job `156099984205` cancelled，非本輪正向證據，未在 VM 重送或啟動服務。

### #4093 `0d511a837965d1a23dd96971a00556bf35e909f0` 退修：F6/F7/F9 延伸、F10 與接線

Codex 以 Node v22.23.2 的正式函式 probe 對舊候選提出五組最小重現；退修詳見 `ai-status.sh show VOICE-E2E-SCENARIO-001-DEV-3`（`codex-20261220T061916Z-d595442d`），舊版 probe 各 **exit 0、負例誤 pass**。在本檔相關的 `verification.test.mjs` F6 extension／F10／F7 extension／F9 extension 呼叫正式函式；修正版限三個授權檔案。其餘 F1–F9 原樣回歸仍在同一套 unit 中。輸入源、時鐘及 sideEffects 是離線 fixture，未模擬 verifier/reducer 的產品邏輯。

| Finding／驗收                                    | 呼叫路徑與修正邊界                                                                                                                                                                                                                                                        | 0d511a8 舊版 → 新測試結果                                                                                                                                                                                 | 命令、版本及限制                                                                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| F6 到期同刻 ACK、同批 BYE、停止後補 confirmation | `executeAndVerifyCase → tappedSource/guardedClock → executorObservations → resolveTimeline`：原始 tap 只診斷；以 guard 當時活躍 wait／實際送達及 executor 終局狀態判受理，不再以 `executionAtMs > replayed.atMs` 猜事件受理；獨立完整錄製走 `verifyScenarioRun({events})` | deadline=100、100ms 送 100ms ACK 或 99ms ACK 加 BYE：原 connected/pass → fail/wait；99ms 準時 ACK pass；`observer.end()` 後同步整批完整 B01：原 pass → fail/missing_event，獨立錄製 pass；F1 靜默鬧鐘照舊 | `timeout 50s node --test tests/e2e/voice-audio/scenario/verification.test.mjs`，26/26（0 fail/skip/cancel，exit 0）；僅 D1，真 UA/PBX 待原卡 |
| F10 時鐘超前漏計已受理 open tool                 | `resolveTimeline → extractToolsForCall → compareExpectedTools`：不得只保留 completed，已受理的 started 不論 executor final clock 是否更晚均計 open                                                                                                                        | 原 98ms end 誤 pass／openTools=[] → 97ms 受理的 extra 工具在 97ms 或 98ms end 都 fail/open_tool_call                                                                                                      | 同上，F10 case；實際工具結果待 hosted                                                                                                        |
| F7 重複／錯操作、收據時窗與無時序快照            | `verifyConfirmationStopPoint → hasCausalBookingToolSequence`：所有 effect 工具同操作、**恰一** committed，收據在提交工具 [startedAtMs, completedAtMs] 之內；要求因果證據時無事件時序的快照不得冒充，快照決定時間仍須晚於提案回讀                                          | 增添 other 或同 op 第二 committed、other replayed，81/96ms 窗外收據原誤 pass → fail；同 op replay pass；reject 決定與讀回同 60ms、只給 `runTimeline` 快照原誤 pass → fail；雙通正常 pair pass             | 同上，F7 extension case；真 order/dispatch 數量待 hosted evidence/validate                                                                   |
| F9 以最終版倒推「舊案攔截」                      | `verifyProposalLifecycle → staleAttemptsBlocked`：比對各版呈現、更正／替代／到期**截至被拒事件當時**，同毫秒按錄製順序；未曾呈現或未更正的收據拒絕不算                                                                                                                    | v1@10 更正@20 前 9/10/15ms 拒絕原誤算 → 空／fail；同 20ms 更正前不計、更正後計；25ms 舊版拒絕與原 F9 過時確認正例仍計                                                                                     | 同上，F9 extension case；真 provider 播放待原卡                                                                                              |
| 接線示例與完整錄製                               | `executeAndVerifyCase` 固定 top-level `fixtureRow` 身分；`execution.mjs` 步驟完成/BYE 就停訂閱；COMPOSE 另持續收集真實決定、收據、工具與 teardown，完整錄製再離線評分                                                                                                     | 原示例 `tools:{fixtureRow}` 被 top-level undefined 覆寫，`requireCleanTeardown:true` 在停止點尚無 teardown_complete；已改文件示例與補證邊界，無須鏡像文案測試                                             | 文件內容對讀 `verification.mjs` / `execution.mjs:179,246,358–363`；後續 hosted COMPOSE／原卡驗收不在本 VM 執行                               |

本輪本機執行 Node v22.23.2：`timeout 50s node --test tests/e2e/voice-audio/scenario/verification.test.mjs` **26/26 pass**、`timeout 90s node --test tests/e2e/voice-audio/scenario/*.test.mjs` **84/84 pass**、`timeout 120s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs` **382/382 pass**，皆 exit 0，無 fail/skip/cancel；`node --check`、`eslint --max-warnings=0`、`prettier --check`、`git diff --check` exit 0（最終 closeout SHA 需再核對）。未啟 SIP UA/PBX/DB/產品服務/Docker。舊候選 CI runs `50590414336` in_progress、`50590414376` queued（本輪僅查一次，非新候選證據）；同 SHA 新候選 review/CI/merge 及原卡 hosted acceptance 尚待 bus 與原卡 owner。

### #4093 `8620b51df4be750fccd6187311acac1afcdd28fa` 退修：受理邊界、C04 回覆工具時序、播放綁定與重複收據

Codex 唯讀 review（`codex-20261220T063256Z-8279c4a6`；task status `next`）使用 Node v22.23.2、正式函式和 `verification.test.mjs` helper，四組 probe exit 0 但舊版誤判通過。原候選的 F6/F10/F7/F9 舊觸發及其他回歸已通過；新測試 `F6 follow-up` 等四例覆蓋本輪觸發，仍保留同一 verifier／reducer，只有外部事件、clock、sideEffects 由離線 fixture 模擬。原卡 `VOICE-E2E-SCENARIO-001` 的 COMPOSE 完整錄製接線與 hosted 驗收仍依上節，不由本 VM 代行。

| Finding／驗收               | 來源、修改及受理邊界                                                                                                                                                                                                  | 8620b51 舊 probe → 本輪回歸                                                                                                     | 未驗／限制                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| F6 過時更正                 | `executeCase.observe` 對 21ms 時鐘下 20ms 更正記 `non_monotonic_clock`；`executeAndVerifyCase` 將原始 tap 與 executor 受理候選分離，`resolveTimeline` 按原始 event 身分去掉 executor 拒絕項；不把未受理事件當校正證據 | 舊版 corrections=20ms/pass → `missing_correction`/fail；20ms 準時送更正仍 pass；F1 靜默到期與停止後回呼既有回歸保留             | 真 provider 錄音由原卡驗收                            |
| F10 外通話 BYE、無效撤回    | `executeAndVerifyCase` 的 tap 不把 B 的 BYE 或未受理撤回當作 A 停止；`resolveTimeline → extractToolsForCall` 與 executor 最終工具狀態核對                                                                             | 舊版 extra 已 started、openTools=[]/pass → 兩種觸發皆 `open_tool_call`/fail；真正 BYE、clock 推進與完整錄製仍由既有測試覆蓋     | 真工具呼叫待 hosted                                   |
| F7 C04 回覆工具過早啟動     | `hasCausalBookingToolSequence` 要求 `respond_to_confirmation.startedAtMs > activeProposal.presentedAtMs`，不能只核對完成時間；兩種模式均驗證                                                                          | 舊版 confirm/reject 各自提前到 6/49/59ms 皆誤 pass → 六種皆 `missing_booking_tool_sequence`/fail；82ms 正例與同操作 replay 保留 | 真讀回與副作用數量須對照 hosted evidence/validate.mjs |
| F9 舊確認播放與重複同刻收據 | `verifyProposalLifecycle` 只認與呈現版一致的 confirmation playback ID/generation（舊 receipt 只需 proposal version）；同刻排序按逐筆錄製序號而非 JSON 第一次相等索引                                                  | 舊版 `never`/42 誤計 stale/pass → 空/fail；同一 receipt 在更正前後各送一次原 0/fail → 只計後一次/ pass；pb1/1 正例保留          | 真播放綁定及外部 acceptance 待原卡                    |

`verification.mjs` 只比對錄製資料／執行器狀態，不注入工具或成功紀錄；離線檢查僅屬 D1。Node v22.23.2，本輪限時正式單元檢查：`timeout 40s node --test tests/e2e/voice-audio/scenario/verification.test.mjs` **30/30 pass**，`timeout 40s node --test tests/e2e/voice-audio/scenario/*.test.mjs` **88/88 pass**，`timeout 120s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs` **386/386 pass**（全部 exit 0、fail/skip/cancel 0）；syntax、ESLint、Prettier、diff 的最終 SHA 結果另見 handoff。CI、同 SHA review 與 merge 尚待 bus；未在本 VM 啟動服務、SIP UA、PBX、DB、browser 或 Docker。

### #4093 `90a6601566cdce60f2d1f22ec18ec1e30c6b015c` 退修（Codex `codex-20261220T064455Z-cb75bb60`）

與前輪 `8620b51df4be750fccd6187311acac1afcdd28fa` 的同刻獨立收據同一觸發兩次退修；按 §0.7 先在 `verification.test.mjs` 新增 `F9 independent identical receipts`，對正式 `verifyProposalLifecycle` 作負例重現：`[{...receipt},correct@20,receipt]` 的後筆本應計 1，舊候選 90a6601 實得 0（`timeout 20s node --test --test-name-pattern='^F9 independent' ...` exit 1，assert 0 !== 1，Node v22.23.2）。定位：`resolveTimeline → runTimeline.outcomes` 在 reducer 中逐筆產生受理／拒絕，而 `positionOf` 以 JSON `findIndex` 把兩筆定位到首次出現；不能依物件或內容作事件序號。本次將受理與拒絕的 reducer outcome 逐次攜帶輸入序號，只用該序號與更正比較，不改 timeline reducer、executor 或未授權檔案。

| Finding／驗收                      | 正式路徑與修正邊界                                                                                                                                                     | 舊候選重現 → 本候選回歸                                                                                         | 外部限制                        |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| F9 同刻不同物件／同參照／JSON 往返 | `resolveTimeline → verifyProposalLifecycle` 以每筆輸入 outcome 的序號對比更正；`verification.test.mjs` F9 independent                                                  | 90a6601 不同物件前後 receipt 誤判 0/fail → 後筆 1/pass；只前筆 0、只後筆 1、相同參照、JSON 往返、19/21ms 正反例 | 真 provider 收據／播放仍待原卡  |
| F9 播放綁定及注入                  | `verifyProposalLifecycle` 確認需與當版 playbackIdHash/generation 完整一致；`verifyScenarioRun → resolveTimeline` 的禁用類型過濾與 `detectForbiddenInjections` 保留診斷 | 缺任一或兩個播放欄位不可當攔截證據；pb1/1 和只含 proposal version 的收據正例；四種 forbidden 類型回 fail 不拋例 | hosted 整線待原卡               |
| F6 同物件重送                      | `executeAndVerifyCase → resolveTimeline` 每次送達的 copy 分別對應拒絕，不以原參照 Set 全刪；`verification.test.mjs` F6 same-reference                                  | 同參照正確準時更正首筆受理／次筆 stale_generation → corrections=1/pass；不同物件、21ms 遲到負例仍過             | 單機離線時鐘及模擬 event source |
| C04 唯一讀回                       | `verifyConfirmationStopPoint → verifyC04StopPoints`；`../api-db/readback.ts:1356–1363`、#4072 `ffbef5506`                                                              | driverTaskCount 2/1.5/true/"1" 原皆 pass → invalid_side_effect_count；恰 1 正例、拒絕全零、缺讀回失敗           | 真 PG/order/dispatch 待 hosted  |
| 無名已完成工具                     | `extractToolsForCall → compareExpectedTools` 預設 strict coverage 核對所有完成項；`verification.test.mjs` unknown completed tool                                       | 原無名 unknown 已完成工具被忽略/pass → unexpected_tool/fail；合法具名重複仍通過既有回歸                         | 真 provider 工具執行待原卡      |

本次只改 scenario 三檔，離線 D1，不做原卡 `VOICE-E2E-SCENARIO-001` 的 hosted 驗收。Node v22.23.2：`timeout 35s node --test tests/e2e/voice-audio/scenario/verification.test.mjs` 34/34 pass；`timeout 50s node --test tests/e2e/voice-audio/scenario/*.test.mjs` 92/92 pass；`timeout 120s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs` 390/390 pass（皆 exit 0、0 fail/skip/cancel）。`node --check` 兩個 mjs、ESLint `--max-warnings=0`、Prettier `--check`、`git diff --check` exit 0。Codex 同 SHA review、hosted CI、merge 及原卡外部 acceptance 尚未驗證；候選 SHA 於 handoff 記錄。

### #4093 `5dee4fbaf7b972c4cabc90c9a830db13fbcf7631` 退修（Codex `codex-20261220T065729Z-682990c9`）

以 Node v22.23.2 對正式 `verifyScenarioRun`、`executeAndVerifyCase`、`verifyProposalLifecycle` 補四組最小回歸；修復前 `timeout 25s node --test --test-name-pattern='^F6 rejected correction|^F6 offline executor|^F6 injected executor|^C03 correction and' tests/e2e/voice-audio/scenario/verification.test.mjs` **0/4 pass、4 fail，exit 1**（均為錯誤接受的 assertion，非缺套件）。僅模擬事件來源、音訊狀態與單調時鐘，不 mock 被驗的 reducer 或 verifier。前版 F9 同刻收據、播放及注入、F6 先受理後重送、C04 唯一讀回與無名工具回歸保留。

| Finding／驗收         | 原始碼依據與修正邊界                                                                                                                                                                                                   | 5dee4fb 舊版 → 新版重現                                                                                                                                                 | 未驗項                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| F6 停止後同參照重送   | `execution.mjs` 的 `guard/observe/finish` → `verification.mjs` `executeAndVerifyCase/resolveTimeline`：逐次記送達時鐘與原 tap 序號；晚於受理時鐘的首次拒絕不可倒扣給停止後同物件回呼，重播按實際順序／reducer outcomes | `correct@20` 於 21ms 拒、錯誤音訊停步後重送同物件，原誤 pass/有更正 → fail/無更正；先受理再重送正例維持                                                                 | 真音訊收集待原卡                                                     |
| F6 離線讀回           | `resolveTimeline`：executor 有 `reason` 而無本程序同步 witness 時不可重播 raw tap 為受理證據；以終局 state 作診斷並標 `unverifiable_execution_evidence`。只給 events 的獨立錄製仍可重播                                | H08 100ms 過期 ACK 以 `structuredClone`/JSON 複製 execution 原誤 connected/pass → fail/wait；B01 停止後完整尾段原誤 confirmed/pass → fail；99ms 及獨立完整 events 保留  | 無簽章的外來 executor snapshot 不能證明受理；需 COMPOSE 完整原始錄製 |
| F6 注入證據同源       | `executeAndVerifyCase` 將原始 tap `recordedEvidence` 附於可序列化 execution 結果；`verifyScenarioRun` 掃描原 tap 並核對外傳 events，不允許刪除/省略 injected 工具；`resolveTimeline` 排除強制注入事件，不用其評分      | t5 `forcedByHarness` 原可透過過濾 events、空陣列或省略 events 誤 pass → `forbidden_tool_injection`/fail；正常未注入工具維持                                             | 本地來源非防竄改簽章，hosted 證據待原卡                              |
| VA-C03 因果及唯一收據 | `verifyProposalLifecycle` 逐版確認已受理 `confirmation_decided.atMs > proposal_presented.atMs`；`timeline.mjs` 的 receipts 包含無 proposal 綁定的同通提交，唯一收據核對全部                                            | `correct@10`／`confirm@30` 同刻原誤 pass → fail；多一筆未綁定 bad 收據原誤 1/pass → `multiple_committed_receipts`/fail；正常 v1 更正→v2 確認及被 reducer 拒的舊收據保留 | 真收據/API/播放由原卡 hosted 驗收                                    |

Node v22.23.2 修復後：`timeout 35s node --test tests/e2e/voice-audio/scenario/verification.test.mjs` **38/38 pass**；`timeout 90s node --test tests/e2e/voice-audio/scenario/*.test.mjs` **96/96 pass**；`timeout 120s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs` **394/394 pass**（皆 exit 0，0 fail/skip/cancel）。`node --check` 兩檔、ESLint `--max-warnings=0`、Prettier `--check` 三檔與 `git diff --check` exit 0；最後 commit/trailer 與 scope 檢查於交接前再核。以下結果僅 D1；COMPOSE 必須另持續收集真實決定、工具、收據與清場，不能以 executor 停止後的 tap 補成功。舊候選 CI `50593669493` 單次查詢仍 queued（head `5dee4fb`），非本 SHA 證據。新 SHA CI、同 SHA Codex review、merge 與原卡 `VOICE-E2E-SCENARIO-001` hosted 驗收未由此表放行。

### #4093 `16bc9a646ab0ef3d77f282d076229a8d628e3ec1` 退修（Codex `codex-20261220T070855Z-828ed206`）

沿用原卡 VOICE-E2E-SCENARIO-001 與上述 COMPOSE 接線：本輪僅限三個 scenario 檔案與 D1 離線檢核，不代替原卡 SIP UA、真收據或 hosted 驗收。以 Node v22.23.2 呼叫正式 `executeAndVerifyCase`、`verifyC04StopPoints`、`verifyHandoffLifecycle`、`verifyProposalLifecycle`；外部 source、時鐘與素材由既有離線 driver 模擬，被測 verifier、executor 和 reducer 未 mock。先補四組回歸，`timeout 35s node --test --test-name-pattern='^F6/F9 stopped|^F6 repeated correction identifies|^direct verifiers preserve|^C04 and C03 require' tests/e2e/voice-audio/scenario/verification.test.mjs` 在 `16bc9a6` **0/4 pass、4 fail（exit 1）**，四組皆為實際錯誤接受／漏記，非 fixture 或套件錯誤；本輪 anchor `cd93fb086` 後四組通過，最後 SHA 見 handoff。

| Finding／驗收                             | 呼叫路徑與修正邊界                                                                                                                                                                                                                                         | 前候選重現 → 本輪結果                                                                                                                                                                                                                            | 未驗／限制                                                                  |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| F6/F9 停止後同物件 receipt 重送、反向更正 | `executeAndVerifyCase.tappedSource → executeCase.guard/observe → resolveTimeline → verifyProposalLifecycle`：每次交付 executor 的輸入是獨立副本，rejection 的事件參照**只**與該次副本配對；保留原 tap 與 sourceIndex，不從第一筆時鐘／最後一筆同物件猜拒絕 | receipt@20 在 correct@20 **之前**被拒，錯誤播放停止後重送原物件原誤算後筆 1/pass → 0/fail；更正前後確實另送則 1/pass；第一次同參照更正受理、第二次 `non_monotonic_clock` 不再把第一次誤刪；先受理再拒的 stale_generation、同刻及跨毫秒正反例維持 | executor 受理需同程序 witness；clone/JSON 快照只有診斷，不以 tap 假裝受理   |
| 直接入口注入證據                          | `executionInjectionEvidence → detectForbiddenInjections/resolveTimeline` 共用原 executor 的 `recordedEvidence`（含停止後 tap）與外傳事件；注入事件不可用 executor 最終 snapshot 補成功；聚合入口亦沿用                                                     | C04 reject 注入 consent，直接呼叫 pair 時過濾／空陣列／省略 events 原皆 pass → `forbidden_success_injection`/fail；H08 ACK `syntheticSuccess` 同三種也 fail；正常 pair、隔離 UA、獨立完整錄製仍 pass                                             | tap 非防竄改簽章；真實收集由原卡整線另驗                                    |
| C04/C03 完整播放綁定                      | `verifyConfirmationStopPoint` 及 `verifyProposalLifecycle` 要求每版呈現有非空 playback ID、正整數 generation；決定（含 correct）有同一版 ID、generation，且更正升代                                                                                        | C04 confirm/reject 各自去掉代次及決定播放 ID 原 pair.pass → fail；C03 v1/v2 去代次或決定播放 ID 原 pass → fail；完整 pair、v1→v2 與不帶播放資訊的**舊 receipt 拒絕**正例保留                                                                     | timeline 通用 reducer 可容許缺欄位，完整驗收須嚴於通用重播；真音訊待 hosted |

限時本機 Node v22.23.2：`timeout 50s node --test tests/e2e/voice-audio/scenario/verification.test.mjs` **42/42**，`timeout 80s node --test tests/e2e/voice-audio/scenario/*.test.mjs` **100/100**，`timeout 120s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs` **398/398**；各 exit 0、0 fail/skip/cancel。格式、語法、ESLint、diff、trailers/scope 於最終 SHA 再核對；本機 D1 通過不等於 hosted CI／Codex 同 SHA review／merge 或原卡 acceptance 通過。本 VM 未啟服務、PBX、SIP UA、DB、Docker 或 browser。

### #4093 `80ddece6e7d7b9c36d1844720d520898872f35ae` 退修（Codex `codex-20261220T071937Z-b887d686`）

本輪限 `verification.mjs`、`verification.test.mjs`、本 README，原卡 VOICE-E2E-SCENARIO-001 的 COMPOSE hosted 錄製與外部驗收不在此 VM 代行。離線 driver 只模擬來源、時鐘、播放及 sideEffects；正式 `executeCase`、`runTimeline` 和 verifier 均未 mock。Node v22.23.2，先加三組正式函式紅測：`timeout 25s node --test --test-name-pattern='^F6/F10 terminal|^runTimeline outcome|^C04 reject cannot' tests/e2e/voice-audio/scenario/verification.test.mjs` 在舊 SHA **0/3 pass、3 fail（exit 1）**，均為受理／注入／副作用錯誤接受，非環境失敗。先前 16bc9a6 四組回歸及 F1–F9 保留。

| Finding／驗收        | 原碼與本輪修改邊界                                                                                                                                                                                     | 舊版 → 新版正式函式回歸                                                                                                                                                                                                                                             | 尚待驗證                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| F6 停止後首筆提案    | `executeCase.finish/guard` → `executeAndVerifyCase` 逐次輸入 witness → `resolveTimeline.witnessedPrefix`：對照終局 calls/handoffs 與內部 tick，僅取與執行器終局相符的最早連續前綴；停止後 tap 只供診斷 | `wrong@60` 後同刻或 61ms `proposal_presented` 原誤 pass → `missing_proposal_readback`；先送提案再錯誤音訊 pass；既有同物件拒絕／同刻重送回歸保持                                                                                                                    | 真 provider 來源待原卡                         |
| F10 反向漏記         | `executeAndVerifyCase.tappedSource` 不以**拒絕的** BYE 預斷停訂閱；`resolveTimeline → extractToolsForCall` 對照受理前綴與終局工具                                                                      | `sip_bye@0` 被拒後 started extra 原 openTools=[]/pass → `open_tool_call`；再完成 extra → `unexpected_tool`；預設 t1–t5 不再全部缺席；受理 BYE 後工具仍不計                                                                                                          | 真工具待 hosted                                |
| runTimeline 注入來源 | `executionInjectionEvidence → resolveTimeline` 使用 `outcomes[].event` 原始觀察作評分及禁止注入掃描；排除 synthetic ACK/forced tool 後不以受污染的快照補成功                                           | 原僅 `executionResult:runTimeline(events)` 無外傳 events 時 t5 forcedByHarness/pass、H08 syntheticSuccess/connected → `forbidden_tool_injection` 或 `forbidden_success_injection`，H08 保持 wait；截短 events 亦不可洗掉原來源；原卡正常錄製／無 witness clone 回歸 | runTimeline outcomes 是離線來源，非真 PBX 簽章 |
| C04 拒絕工具矛盾     | `verifyConfirmationStopPoint` 限 C04 reject：無副作用 `respond_to_confirmation` 完成結果不能夾帶已提交 `operationIdHash`；不改 R05 pending 契約                                                        | 嚴格 pair 的 reject t5 succeeded+`operationIdHash:op-b01-1` 原 pair.pass → `unexpected_side_effect`；無 operation 的同 pair pass                                                                                                                                    | 真 DB 操作、收據待 hosted                      |

Node v22.23.2 本機限時 `timeout 60s node --test tests/e2e/voice-audio/scenario/verification.test.mjs` **45/45**、`timeout 110s node --test tests/e2e/voice-audio/scenario/*.test.mjs` **103/103**、`timeout 120s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs` **401/401**，0 fail/skip/cancel、exit 0；最後修改後同樣檢查仍須於 handoff 前重跑。`node --check`、ESLint `--max-warnings=0`、Prettier `--check`、`git diff --check` 已 exit 0；commit trailers、scope 及 SHA 一致性以交接前結果為準。僅 D1。獨立完整 `verifyScenarioRun({events})` 可重播真實來源；執行器步驟完成後不再訂閱，COMPOSE 必須另收集全程工具、決定、收據、teardown 再核對，不能用停止後 tap 補成功。CI、同 SHA Codex review、merge 及原卡 hosted acceptance 尚未由本地證據放行。

### #4093 `77d10c7d5c76cba7e955805e7e40c5a4aef0d281` 退修（Codex `codex-20261220T073035Z-358fee5f`）

沿用原卡 VOICE-E2E-SCENARIO-001 的 hosted COMPOSE 完整錄製接回；本輪僅限 D1 離線、原三檔。Node v22.23.2，先以 `timeout 35s node --test --test-name-pattern='initial-state timeline|bare executeCase|recorded caller channel' tests/e2e/voice-audio/scenario/verification.test.mjs` 呼叫正式 `runTimeline`、`executeCase`、`verifyC04StopPoints`、`verifyScenarioRun`、`verifyHandoffLifecycle`：**舊版 0/3 pass、3 fail（exit 1）**，三處皆為錯誤接受，非環境問題。test driver 僅模擬 source、單調時鐘及播放，不 mock verifier、executor、reducer；紅測錨點 `9e2ea7919`。修復範圍與逐項重驗如下；前版 F6/F10、原注入旗標與 reject operation 的正式回歸保留。

| Finding／驗收                                         | 原始碼依據、正式路徑及修正邊界                                                                                                                                                                                                                   | 舊版 → 新版負／正例                                                                                                                                                                                                                                                       | 尚待驗證                                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| C04/H08 `runTimeline(events, initial)` 原拒絕升格成功 | `timeline.mjs:runTimeline` 原始 outcomes 保留每筆 accepted/code/序號；`verification.mjs:resolveTimeline` 只重播原受理且非注入的事件，拒絕沿用原 verdict；無法從空狀態還原原始終局時標 `unverifiable_execution_evidence`，各直接入口和聚合均 fail | BYE 後兩通 C04 各 19／18 筆被拒，原 pair.pass 且無拒絕 → 兩者 `stoppedBeforeConfirmation`/fail、缺前置證據；tick@90 的 H08 原連接成功 → fail／非 connected；乾淨 `runTimeline`、完整 events、F9 同刻序號及前輪原始注入掃描仍通過                                          | 非空 initial 的前置過程未錄製時不得推定受理；需另提供完整原始事件                                                         |
| 無 witness 的裸 `executeCase` 終局狀態                | `execution.mjs:executeCase` 沒有 wrapper 的同步 per-delivery witness／`runTimeline.outcomes`；`verification.mjs:resolveTimeline → evidenceReasons` 不從孤立 snapshot 推定工具、提案、接通，聚合與子項同報 `unverifiable_execution_evidence`      | B01 只在 t5 強制工具、裸 execution 省略 events 原預設工具 pass → fail／不得採計 t5；H08 `waits.lastObserved.syntheticSuccess` ACK 的裸 execution 原 connected/pass → 聚合與 handoff 報缺證及已知 `forbidden_success_injection`；帶 witness 的靜默到期、獨立完整錄製仍通過 | 裸結果不包含完整原始注入來源或可靠事件序號；可掃已保留的 lastObserved 旗標，但不能據此宣稱未保留者安全；真 PBX 來源交原卡 |
| H08 同 attempt 同通道                                 | `verifyHandoffLifecycle` 由 `timeline.acceptedEvents` 查該 attempt 已受理 `handoff_requested.callerChannelIdHash`，並與 agent channel 比較；外傳 hint 不能遮蔽錄製或矛盾                                                                         | request caller=agent，省略 hint 或填矛盾 caller 原均 connected/pass → `non_isolated_agent_channel`；明填 agent 仍 fail；錄製 caller 與 agent 分離正常接聽/ACK pass、模擬端無真人 credit                                                                                   | 真 UA 隔離／真人服務須 hosted 驗收                                                                                        |

本輪 scoped 修復後 **3/3 pass**；Node v22.23.2 `timeout 90s node --test tests/e2e/voice-audio/scenario/verification.test.mjs` **48/48 pass**、`timeout 120s node --test tests/e2e/voice-audio/scenario/*.test.mjs` **106/106 pass**、`timeout 130s node --test tests/e2e/voice-audio/{scenario,case-map,ci,compose,evidence}/*.test.mjs tests/fixtures/voice-audio-e2e/corpus.test.mjs` **404/404 pass**（皆 exit 0，0 fail/skip/cancel）；`node --check`、ESLint `--max-warnings=0`、Prettier `--check` 及 `git diff --check` exit 0。僅 D1，不啟 SIP UA、PBX、DB、browser、服務或 Docker。舊版 CI runs `50596662973`、`50596663034` 排隊僅屬 77d10c7，非本輪候選成功證據；新 SHA CI、Codex 同 SHA 審查、merge 與原卡 hosted acceptance 保留。
