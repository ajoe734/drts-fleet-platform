# VOICE-CLOCK-AND-CANCEL-PREVIEW-20261225 修正與驗證報告

- **Task ID**: `VOICE-CLOCK-AND-CANCEL-PREVIEW-20261225`
- **Owner**: `Gemini`
- **Reviewer**: `Claude`
- **Branch**: `gemini/voice-clock-and-cancel-preview-20261225`
- **Base SHA (`origin/dev`)**: `6ad0f588d10379ca8130e7d687c720fd1f06f133`
- **Environment**: Local development VM (Node + Vitest, in-memory mock transports only; zero shared dev/prod DB connections, zero Docker containers, zero paid provider calls, zero deployments, zero manual workflow dispatches)
- **Prior Fix Check**: Verified on `origin/dev` (`6ad0f588d10379ca8130e7d687c720fd1f06f133`) that `apps/voice-media-worker/src/providers/native-voice/current-time-context.ts` did not exist and `apps/voice-media-worker/src/server/native-voice-route.ts:417-418` still emitted `"確認摘要由系統播放。請立即呼叫 present_confirmation，不要自行朗讀摘要。"` for all `prepare_*` tools.

## 變更檔案清單

- `apps/voice-media-worker/src/providers/native-voice/current-time-context.ts`（新增）：共用 `VOICE_TIME_ZONE`、`getTaipeiTimeSnapshot`、`formatTaipeiCurrentTimeContext`、`buildMainDialogueSystemInstructions`，透過 `Intl.DateTimeFormat` 以 `Asia/Taipei`（`+08:00`、`hourCycle: "h23"`）與 UTC 偏移計算今天、明天、後天與凌晨跨日規則，外部可注入 `VoiceClock`，不修改 `VOICE_BASELINE_SYSTEM_INSTRUCTIONS`。
- `apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts`：新增可選 `options.now?: VoiceClock`；`sendSetup()` 主對話分支改呼叫 `buildMainDialogueSystemInstructions(this.options.now)`，隔離確認子連線維持 `this.isolatedInstructions` 原文且不呼叫時鐘。
- `apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts`：新增可選 `options.now?: VoiceClock`；建構時不固化舊指示，於每次 `openTransport()` `"open"` 與 `requestResponse()` 呼叫 `buildMainDialogueSystemInstructions(this.now)`（覆蓋先前 `session.updated` 回傳的舊 `instructions`），隔離確認決定維持 `input.instructions` 原文。
- `apps/voice-media-worker/src/providers/native-voice/native-voice-adapter.ts`：新增可選 `options.now?: VoiceClock`；`connect()` 改呼叫 `buildMainDialogueSystemInstructions(this.now)`。
- `apps/voice-media-worker/src/server/native-voice-route.ts`：`mainDialogueResult()` 保留剝除 `authoritative_readback` 與 `readback_summary`；僅對 `result.tool === "prepare_booking_cancellation"` 成功結果調整 `readback_instruction`，其餘 `prepare_*`（含 `prepare_booking`、`prepare_booking_change`）與 `present_confirmation` 維持原文不變。
- `tests/unit/voice-clock-and-cancel-preview-20261225/repro-defects.test.ts`（新增）：修正前／修正後同一份最小重現測試。
- `tests/unit/voice-clock-and-cancel-preview-20261225/voice-clock-and-cancel-preview.test.ts`（新增）：跨年、月底（含閏年與非閏年 2 月）、週末、午夜前後、無效日期、三條路徑位元組一致、重連／新連線刷新、隔離確認不受影響、`prepare_booking`/`prepare_booking_change` 原文保留、被拒取消不附指示，以及 Gemini／OpenAI 兩條路徑的取消兩段式測試。

未修改 `packages/contracts/**`、`spoken-consent.ts`（`isExplicitConsent`）、既有確認判定或任何既有測試斷言。

## 證據檔案與 SHA-256

| 證據來源 | 路徑 | SHA-256 |
| --- | --- | --- |
| DEV-5 原始報告 | `/home/lupin/workspace/drts-fleet-platform/.local/voice-e2e-live-provider-001-dev-5/a0870df867/report.md` | `00e7530ae192afe1a2a2a20df5434e2c163f815cff6c12f05a4a6ae3eee2b342` |
| DEV-5 時鐘重現腳本 | `/home/lupin/workspace/drts-fleet-platform/.local/voice-e2e-live-provider-001-dev-5/a0870df867/repro/repro-clock-setup.mjs` | `5c6aa5184a9ffe591134d23b3c39c930939399ca5346f6e25b697f354542637e` |
| DEV-5 VA-C01 重現腳本 | `/home/lupin/workspace/drts-fleet-platform/.local/voice-e2e-live-provider-001-dev-5/a0870df867/repro/repro-vac01-instruction.mjs` | `e7cdcf40f63a0f50c43bf079e92dc8f0a5a37de78aaf10d557bce9eff66e86e5` |
| 修正前重現失敗輸出 | `/home/lupin/workspace/drts-fleet-platform/.local/voice-clock-and-cancel-preview-20261225/before-repro.log` | `4b1b7ad5f67da49b3bd21c924a83bb4ab724648772a0914583e6556a8591b00e` |
| 修正後重現通過輸出 | `/home/lupin/workspace/drts-fleet-platform/.local/voice-clock-and-cancel-preview-20261225/after-repro.log` | `833e9927c365cab640f3a50e44dc6823764cbfe67439c0edf080411a1929de02` |

## 交付品質與驗收對照（AI_COLLABORATION_GUIDE §0.7）

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 基準分支與既有修正檢查 | `origin/dev`、`current-time-context.ts`（不存在）、`native-voice-route.ts:396-422` | 基準 `6ad0f588d10379ca8130e7d687c720fd1f06f133` 確認兩缺陷仍在 | `git fetch origin dev && git rev-parse HEAD origin/dev`（exit 0） | 無 |
| 修正前／修正後重現腳本 | `tests/unit/voice-clock-and-cancel-preview-20261225/repro-defects.test.ts` | 舊版 2 敗（exit 1：`GeminiLiveDuplexSession` 無 `Asia/Taipei`；`prepare_booking_cancellation` 回 `"請立即呼叫 present_confirmation"`）→ 修正版 2/2 過（exit 0） | `timeout 120 pnpm exec vitest run tests/unit/voice-clock-and-cancel-preview-20261225/repro-defects.test.ts`（`.local/.../before-repro.log` exit 1 → `.local/.../after-repro.log` exit 0） | 離線 mock transport；未連付費 LLM |
| `Asia/Taipei` 日期、星期、時刻與換算規則（固定時鐘注入） | `apps/voice-media-worker/src/providers/native-voice/current-time-context.ts`（`getTaipeiTimeSnapshot`、`formatTaipeiCurrentTimeContext`、`buildMainDialogueSystemInstructions`） | 新增：跨年、月底（1/31 與閏/非閏 2/28）、週末、午夜前後（23:55 / 00:05）與無效 `Date` 皆符合預期，且不改動 `VOICE_BASELINE_SYSTEM_INSTRUCTIONS` | `timeout 120 pnpm exec vitest run tests/unit/voice-clock-and-cancel-preview-20261225`（exit 0，11/11 passed） | 無 |
| 重連／新連線更新時間；隔離確認不受影響 | `gemini-live-duplex-session.ts`（`sendSetup`）、`openai-realtime-duplex-session.ts`（`openTransport`、`requestResponse`）、`native-voice-adapter.ts`（`connect`） | 新增：Gemini/OpenAI 在 T1→reconnect(T2)→close+connect(T3)→requestResponse(T4) 均更新時間（即使 OpenAI 收到帶 T1 的 `session.updated`），隔離確認連線保持原 `instructions` 且未呼叫 `now` | 同上（exit 0，11/11 passed） | 無 |
| Gemini 與 OpenAI 共用同函式、不改 `packages/contracts` | `buildMainDialogueSystemInstructions` 被三條路徑共用；`git diff --name-only` 無 `packages/contracts/**` | 三條路徑輸出位元組完全相同 | 同上 + `git diff --name-only`（exit 0） | 無 |
| `prepare_booking_cancellation` 預覽說明與移除摘要 | `apps/voice-media-worker/src/server/native-voice-route.ts`（`mainDialogueResult`） | 舊版命令立即 `present_confirmation` → 修正版要求只問費用／條件時依 `policy_note` 與費用欄位回答並等待、明確要取消時才呼叫 `present_confirmation`、且不得自行朗讀摘要；`authoritative_readback` 與 `readback_summary` 皆已剝除 | 同上（exit 0，11/11 passed） | 無 |
| `prepare_booking` 與 `prepare_booking_change` 維持原文 | `apps/voice-media-worker/src/server/native-voice-route.ts`（`mainDialogueResult`） | 驗證兩者仍回 `"確認摘要由系統播放。請立即呼叫 present_confirmation，不要自行朗讀摘要。"` | 同上（exit 0，11/11 passed） | 下節附 `prepare_booking_change` 觀察報告 |
| 取消流程兩段測試（Gemini / OpenAI） | `voice-clock-and-cancel-preview.test.ts` | 階段 1 僅問費用無 `present_confirmation` 指令且 `playConfirmationReadback` 0 次；階段 2 明確取消仍可經 `present_confirmation` → 隔離判定 → `respond_to_confirmation(confirm)` | 同上（exit 0，11/11 passed） | 離線 mock transport |
| 語音 worker 型別檢查、lint 與單元測試回歸 | `apps/voice-media-worker` + `tests/unit/voice-*` | 見下方命令與結果彙整 | 見下方 | `api-evidence.postgres.test.ts` 6 項 PG 整合測試於本機略過（未開 DB）；hosted CI 待 handoff 後執行 |
| 不改 `isExplicitConsent`、不放寬既有斷言、不連共享 dev／付費供應商 | `git diff --name-only` 僅限允許的 `write_scopes` | 未觸及 `spoken-consent.ts` 或任何既有測試檔 | `git status --short` & `git diff --name-only`（exit 0） | 無 |

## 驗證命令與結果

1. `timeout 120 pnpm --filter @drts/voice-media-worker typecheck && timeout 120 pnpm --filter @drts/voice-media-worker lint && timeout 120 pnpm --filter @drts/voice-media-worker test` → **exit 0**（`tsc --noEmit` 通過、`eslint src --max-warnings=0` 0 warnings 通過、package 內無獨立測試檔 exit 0）。
2. `timeout 120 pnpm exec vitest run tests/unit/voice-clock-and-cancel-preview-20261225` → **exit 0**（2 files passed, 11/11 tests passed）。
3. `timeout 180 pnpm exec vitest run tests/unit/voice-clock-and-cancel-preview-20261225 tests/unit/voice-confirmation-readback-wiring-20261209/main-confirmation-readback-wiring.test.ts tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts tests/unit/voice-readback-completion-20261222/readback-completion.test.ts tests/unit/voice-native-sip-gcp/uv-native-001.test.ts tests/unit/voice-native-sip-gcp/uv-native-002.test.ts tests/unit/voice-native-sip-gcp/uv-native-004.test.ts tests/unit/uv-exec-026.test.ts tests/unit/voice-r03-confirm-utterance-evidence-20261210/confirmation-providers.test.ts tests/unit/voice-d2-provider-disconnect/disconnect-control.test.ts tests/unit/voice-silent-call-guard-20261224`
   - 該次 17 檔併發中 12 檔通過（`uv-native-001`: 45、`uv-native-002`: 51、`uv-native-004`: 75、`uv-exec-026`: 11、`confirmation-providers`: 24、`voice-llm-redesign`: 8、`disconnect-control`: 8、`repro-defects`: 2、`voice-silent-call-guard-20261224/{silent-paths,silence-guard,readback-retry,random-calls}`: 34+18+27+46 = 125），1 檔略過（`api-evidence.postgres.test.ts`: 6 skipped，未啟動 PG）。
   - 同輪高併發下 3 個既有測試檔出現 5000ms timeout／timer 競爭，單獨以 `--maxWorkers=2` 重跑確認：
     `timeout 180 pnpm exec vitest run --maxWorkers=2 tests/unit/voice-confirmation-readback-wiring-20261209/main-confirmation-readback-wiring.test.ts tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts tests/unit/voice-readback-completion-20261222/readback-completion.test.ts` → **exit 0**（3 files passed, 119/119 tests passed；其中 `main-confirmation-readback-wiring`: 9、`main-session-preempt`: 102、`readback-completion`: 8）。
   - `voice-clock-and-cancel-preview.test.ts` 初跑因測試替身 `playConfirmationReadback` 未呼叫 `meta.onReadbackFrameTransmitted`（`echoReference.canIsolateAnswer()` 回 false）失敗，補齊替身播放音訊幀並於 Gemini 回合補 `turnComplete: true` 後 11/11 通過（未改產品碼）。
   - 合計 16 個非 PG 測試檔共 **477 passed, 0 failed**（`api-evidence.postgres.test.ts` 6 skipped）。

## 觀察回報：`prepare_booking_change`（未修改）

依驗收條件，本任務未修改 `prepare_booking` 與 `prepare_booking_change` 的 `readback_instruction`。但經靜態核對，若未來有「先問改單差價／影響，不確定是否真要改」的純預覽情境，可能面臨與 `prepare_booking_cancellation` 相同的衝突：

- `packages/contracts/src/voice-agent-tools.ts:23`：`prepare 工具可用來回答條件；乘客確實要執行時才選 present_confirmation。`
- `packages/contracts/src/voice-agent-tools.ts:905-910`：`prepare_booking_change` 說明為 `Preview typed changes ... and their fare/dispatch impact. Does not mutate the booking.`
- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts:5176-5190`：成功回傳 `suggested_next_actions: ["present_confirmation"]`。
- `apps/voice-media-worker/src/server/native-voice-route.ts:411-420`：目前仍對 `prepare_booking_change` 回傳 `"確認摘要由系統播放。請立即呼叫 present_confirmation，不要自行朗讀摘要。"`。

建議由 Supervisor 依產品決策評估是否另開任務處理 `prepare_booking_change` 的純預覽語意；本卡不自行修改。
