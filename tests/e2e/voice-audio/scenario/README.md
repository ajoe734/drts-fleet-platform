# 86 案時間線編譯與有界等待狀態機

`VOICE-E2E-SCENARIO-001-DEV`。原卡 `VOICE-E2E-SCENARIO-001` 保留原交付與外部驗收；本卡只做可離線驗證的開發，不代行 SIP/RTP/provider 的 hosted 執行，也不改原卡或其候選。設計依據為 [#3847 固定架構](https://github.com/ajoe734/drts-fleet-platform/blob/35e4cfa5c33ca24f6a63f38693d06f28a9c3a7ad) §5 的封閉迴路多輪對話與 bounded event wait、[驗收矩陣 §4、§6](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)，以及[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md) 對 `VOICE-E2E-SCENARIO-001` 的下一步要求：「實際回覆驅動的多輪 WAV 分支、bounded wait、確認時序、hangup；先支援 1 條閉環」。

本模組重用 [`case-map/case-map.mjs`](../case-map/case-map.mjs) 的 `loadCaseMap()`、[`evidence/format.mjs`](../evidence/format.mjs) 的 `fixtureFor()`（v2 schema，`VERSION = 2`），以及 [`tests/fixtures/voice-audio-e2e/validate.mjs`](../../../fixtures/voice-audio-e2e/validate.mjs) 的 `validateCorpus()`。不複製案例正文、工具白名單或語料 schema。

## 兩個獨立部分

### 1. 案例時間線編譯（`compileCasePlan` / `compileCase` / `compileAllCases`）

唯讀載入 [`cases-86.json`](../../../fixtures/voice-customer-service/cases-86.json) 的 `reproducible_inputs.turns_or_steps`，對每一步依是否帶 `source_utterance_ref` 分類為 `caller_audio` 或 `system_event`。`caller_audio` 步驟用 `indexPlaybackAssets(playbackAssets)`（`playbackAssets` 來自 `validateCorpus` 的回傳）以 `case_id`/`turn_id` 查找已驗證語料；找不到時記錄 `missing_material: "no_playback_asset_for_case_turn"` 並列入 `gaps`，不自行合成或改播其他素材。噪音疊加（`noise_overlay`）素材另列在 `media.overlays`，由排程端決定播放時機。

`teardown` 固定為 `sip_bye_or_hangup → release_bridge_and_external_media → close_provider_session → release_db_scope`，只依步驟與語料編排，不依 `expected_tools`／`allowed_error_codes`／`expected_proposal_effects` 排程——這三者連同 `expected_proposal_effects` 只進入回傳值的 `comparison` 欄位，供之後事後比對，編譯器本身不讀它們。改寫 `expected_tools` 重新編譯會得到完全相同的 `steps`/`media_plan`/`teardown`（見 `timeline.test.mjs` 的對照測試）。

`compileCase(caseId, playbackIndex)` 讀真實 fixture row；`compileCase` 作用於 `loadCaseMap()` 的原順序；`compileAllCases(playbackIndex)` 逐案回傳同一份報告，未知 case id 或缺 `turns_or_steps` 回傳 `readiness: "blocked"` 而非丟例外。

### 2. 有界等待事件 reducer（`applyEvent` / `runTimeline`）

`createMonotonicClock()` 提供一個外部可控、單調遞增的時間源；呼叫端用 `clock.advance(ms)` 推進，模組本身不 sleep、不讀 wall clock。`applyEvent(state, event)` 是純函式：事件含顯式 `atMs`，不被接受時回傳原 `state` 參照（無副作用），只有在規則允許時才 `structuredClone` 並套用。`runTimeline(events)` 摺疊一串事件並回傳 `{ state, outcomes, rejections }`。

涵蓋的事件：`sip_invite`／`sip_answer`／`bridge_join`／`rtp_first_frame`／`session_ready`／`tool_call_started`／`tool_call_completed`／`proposal_presented`／`confirmation_decided`／`receipt_committed`／`handoff_requested`／`handoff_connected`／`handoff_media_ack`／`handoff_withdrawn`／`sip_bye`／`teardown_complete`，以及用於推進時鐘但不帶業務語意的 `tick`。

- **順序**：每通電話的 `stage` 固定走 `CALL_STAGES`（`invited → answered → bridged → rtp_active → session_ready → ended`）；工具、proposal、handoff 只在 `session_ready` 之後的通話上接受。跳階或對未知 `callIdHash` 送事件回傳 `out_of_order_stage`／`unknown_call`。
- **關聯**：每個 handoff attempt 綁定建立時的 `callIdHash`；`handoff_connected`／`handoff_media_ack` 若夾帶不同的 `callIdHash` 回傳 `cross_call_ack`——這是拒絕跨通話 ACK 的唯一判準，不比對其他欄位。
- **最後觀測值與舊 generation**：每個 `proposalIdHash` 保留 `lastVersion`／`playbackIdHash`；重新 `proposal_presented`（例如回讀後更正）須帶更高版號才會覆蓋，否則拒絕 `stale_generation`。`confirmation_decided` 必須引用目前的 `lastVersion`，版號不符一律視為舊 generation 拒絕，不論其內容是否仍與目前文字相符。
- **逾時**：`proposal_presented` 的 `expiresMs` 與 `handoff_requested` 的 `deadlineMs` 都是有界等待。`confirmation_decided` 在超過 `expiresMs` 後直接拒絕 `expired_proposal`；沒有人decide 時，顯式 `tick` 事件會把逾期的 proposal 標 `expired`、逾期的 handoff attempt 標 `expired`（租約失效／無人接聽負例），之後任何遲到的 `handoff_connected` 都視同撤回後的假接通，拒絕 `connected_after_withdrawal`——不需要真的等待，只需要推進可控時鐘。
- **撤回**：`handoff_withdrawn` 只能作用在 `wait` 狀態；之後任何 `handoff_connected` 一樣拒絕 `connected_after_withdrawal`。
- **清場**：`teardown_complete` 要求該通話已 `sip_bye`（`stage === "ended"`），且沒有仍在 `started` 的工具呼叫、沒有仍在 `wait` 的 handoff attempt，否則拒絕 `open_tool_call_at_teardown`／`open_handoff_at_teardown`。`expired`／`cancelled`／`connected` 的 handoff 不會卡住清場。

`REJECTIONS` 列出全部拒絕代碼；詳見模組原始碼的各 `apply*` 函式。

## 尚未涵蓋、留給後續接回原卡的部分

- 本模組只編譯「步驟＋語料」得到的靜態計畫，尚未接上「依模型實際回覆選分支」的 runner；real SIP/RTP/Asterisk/native provider、真人工具選擇與真 DB 仍待 ASTERISK／RTP／LIVE-PROVIDER／COMPOSE 等任務按[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md) 完成並接線。
- 目前 `tests/fixtures/voice-audio-e2e/manifest.json` 只涵蓋 `VA-L01`／`VA-R05` 兩個 turn；`compileAllCases` 對其餘帶 `source_utterance_ref` 的案例誠實回報 `no_playback_asset_for_case_turn`，不是本模組的缺陷，是 CORPUS 尚待補齊的語料缺口。
- reducer 的事件詞彙與狀態是這個 DEV 卡自定、供離線驗證用的簡化模型，不是 `apps/voice-media-worker` 的正式執行路徑或 `evidence/format.mjs` 的 `observedShape`；COMPOSE 把真事件接上本模組或等價邏輯前，不能把這裡的通過結果當成正式執行證據。
- 連接真 UA／PBX／瀏覽器／容器屬於本機 VM 禁止範圍，本卡不執行、也不在此新增相關程式。

## 離線驗證

```sh
timeout 30s node --test tests/e2e/voice-audio/scenario/timeline.test.mjs
timeout 30s node node_modules/.bin/prettier --check tests/e2e/voice-audio/scenario
timeout 60s node node_modules/.bin/eslint tests/e2e/voice-audio/scenario --max-warnings=0
```

| 本輪離線結果                             | 狀態                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node --test timeline.test.mjs`（23 項） | 全數通過，含對真實 `cases-86.json` 與真實 `tests/fixtures/voice-audio-e2e/manifest.json` 的 86 案編譯、expected_tools 改寫不影響執行計畫、clock 順序／逾時／舊 generation／撤回／跨通話 ACK／清場的正反例                                                                                                                                                                                                                                                               |
| `prettier --check`                       | 通過（本輪開發機 `node_modules/.bin/prettier` 經由一個已被封存的其他 worktree 的 pnpm 符號連結，目前指向不存在的路徑；改以同一 pnpm store 下 `node_modules/.pnpm/prettier@3.8.2/node_modules/prettier/bin/prettier.cjs` 直接核對，結果通過）                                                                                                                                                                                                                            |
| `eslint --max-warnings=0`                | **未完成**：同一批斷鏈的 pnpm 符號連結也波及 `eslint` 的遞移依賴（例如 `@eslint/js` 透過 `packages/eslint-config/base.mjs` 匯入時 `ERR_MODULE_NOT_FOUND`），不是本次新增程式造成，且修復屬共用 `node_modules`／pnpm store 範圍，超出本卡 write_scope。已人工核對本模組風格（具名匯出、無未用匯入／變數、無隱式 any）符合 `eslint-config/base.mjs` 的 `js.configs.recommended`／`tseslint.configs.recommended`，但無法以工具覆驗，交後續或 reviewer 在修復共用環境後重跑 |

首輪開發涵蓋案例時間線編譯與事件 reducer 的離線正反例；SIP/RTP/PBX/provider 的 hosted 執行、COMPOSE 的真事件接線與整體 86 案證據矩陣仍待原卡 `VOICE-E2E-SCENARIO-001` 按既有驗收流程接回。
