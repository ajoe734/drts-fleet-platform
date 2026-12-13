# F07 — 開發修正與回歸驗證回覆（R01）

## F07 — 回覆輪次 R01

- 回覆者／原任務 owner：Antigravity（依 `VOICE-LLM-VERIFY-20261208` 稽核結果補齊 worker 端 rebind；原任務 `VCS-HANDOFF-001`、`VCS-PBX-001`、`VCS-COMPOSE-001`）
- 回覆日期與時間（Asia/Taipei）：2026-12-08 17:38
- 原 VCS 任務及 reviewer：`VCS-HANDOFF-001`（PR #3652 已承接 API `reserve` `handoff_wait` guard）、`VCS-PBX-001`（PR #3658）、`VCS-COMPOSE-001`（本 PR 候選為 `pending-repository-review`）
- 回覆類型：接受並修正
- 原報告固定連結與具體主張：[F07 — 新 handoff_wait 和舊 PBX reservation 條件互相衝突](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L139-L148)
- 原查核產品完整 SHA：`f9ce8667831d729ad844510eee87c0a773b56713`
- 本次修正基準／分支：基於 `origin/dev` `3c4499ecff3400b90881e8763e71b91e76576cf0`，分支 `fix/voice-llm-f07-pbx-rebind-20261208`（實際候選完整 SHA 以本 PR 最新提交為準）
- 同意與不同意的範圍：完全同意原報告 F07 兩段判讀（1. API `reserve` 拒絕 `handoff_wait`，已由 PR #3652 處理；2. `pbx-handoff-worker.ts` 呼叫 `beginPbxHandoffTakeover` 後未採用回傳 `session/handoff/reboundLeaseEpoch`，仍用舊 `coordinator.token` 與原 `reservation` 送出 `completeReservedHumanHandoff`／`activateHumanHandoffMedia`／`reportPbxDialFailure`，由本 PR 修正）。

### 正式呼叫鏈與修正

- 入口 → caller → callee → 外部邊界：
  `PbxGateway` (`call.media_attached` + `media.ready`) → `attachPbxHandoffWorker` / `processHandoff`（`apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts`）→ `api.beginPbxHandoffTakeover`（`apps/voice-media-worker/src/server/voice-api-client.ts`）→ `gateway.rebindReservedHumanHandoff`（`apps/voice-media-worker/src/pbx/pbx-gateway.ts`）→ `api.issueCapability(reboundLeaseEpoch)` + `gateway.bindPbxCarrierRecovery` → `gateway.completeReservedHumanHandoff` → `gateway.activateHumanHandoffMedia` → `api.recordPbxMediaAck`
- 固定檔與符號：
  1. `apps/voice-media-worker/src/server/voice-api-client.ts`：新增匯出 `PbxHandoffTakeoverReceipt` 型別並更新 `VoiceApiClient.beginPbxHandoffTakeover` 回傳型別，明確承接 `reboundLeaseEpoch`、`session.leaseEpoch`、`session.sessionVersion`、`handoff.bridgeAttempts`。
  2. `apps/voice-media-worker/src/pbx/pbx-gateway.ts`：新增 `PbxGateway.rebindReservedHumanHandoff(leg, update)`，以不可變快照更新 `this.reservedAnswers` 中該 `leg` 對應的 `leaseEpoch`、`expectedSessionVersion` 與 `expectedBridgeAttempt`，使後續 `completeReservedHumanHandoff`（`preparePbxHandoffCompletion`／`completePbxHandoff`／`recoverCommittedPbxHandoff`）與 `activateHumanHandoffMedia` 以 takeover 後的同一 attempt/epoch 驗證。
  3. `apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts`：在 `isWaitingHandoff` 分支接收 `beginPbxHandoffTakeover` 回執，呼叫 `gateway.rebindReservedHumanHandoff`，當 `reboundLeaseEpoch !== session.leaseEpoch` 時重新簽發 `activeCoordinator = await capabilityFor(reboundLeaseEpoch)` 並呼叫 `gateway.bindPbxCarrierRecovery(voiceSessionId, activeCoordinator.token, signal)`；之後的 `reportFailure(..., activeCoordinator.token)`、`completeReservedHumanHandoff(..., activeCoordinator.token)`、`activateHumanHandoffMedia` 與 `recordPbxMediaAck` 一律採用更新後的 `activeReservation` 與 `activeCoordinator.token`。
- 沿用能力與保留邊界：保留既有 `reserveAndDialHumanHandoff`、`prepareHumanHandoffMedia`、PBX bridge proof（`preparePbxHandoffCompletion` → `completePbxHandoff` → `verifyPbxHandoffOwner`）與 `handoff_pending` 舊路徑相容；未改動 API 端 `voice-handoff.service.ts`（避免與 PR #3652 寫入衝突）。

### 修前／修後回歸結果

執行正式 `attachPbxHandoffWorker`、`PbxGateway` 與 `AriHttpClient` 類別（僅以記憶體 ARI/WebSocket 替身取代外部 Asterisk 與 API HTTP I/O）：

| Finding 子項／情境 | 原版本結果（`3c4499ecff`） | 新版本結果（本分支） | 命令、環境、退出碼 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| `handoff_wait` takeover 後 `leaseEpoch`／`bridgeAttempts`／`sessionVersion` rebind 並完成 `completeReservedHumanHandoff` → `activateHumanHandoffMedia` → `recordPbxMediaAck` | `failed`（仍用 epoch-1 `coordinator.token` 與舊 `reservation`） | `passed`（重簽 epoch-2 coordinator token、rebind `reservedAnswers`、`activateHumanHandoffMedia` 帶 `expectedBridgeAttempt: 2` 與 epoch-3 human token） | `pnpm exec vitest run tests/unit/voice-llm-redesign-20261207/f07-pbx-handoff-rebind.test.ts`（4/4 passed，exit 0） | 使用記憶體 ARI/API替身；API 端 `handoff_wait` reserve guard 位於 PR #3652 |
| takeover 後 `prepareHumanHandoffMedia` 失敗上報 `setup_failed` | `failed`（使用舊 epoch-1 token 與未 rebind 之 reservation） | `passed`（以 rebound reservation 與 epoch-2 token 呼叫 `reportPbxDialFailure`） | 同上 | 同上 |
| 真實 `PbxGateway.rebindReservedHumanHandoff` + `completeReservedHumanHandoff` primary epoch 校驗 | `failed`（`reservedAnswers` 仍存舊 attempt=1／epoch=1） | `passed`（送出 `expectedBridgeAttempt: 2`、`expectedSessionVersion: 5` 並通過 `6===5+1 && 3===2+1` 校驗，未落入 recovery fallback） | 同上 | 同上 |
| 既有 `handoff_pending` 路徑相容與 PBX 既有回歸 | `passed` | `passed`（**2 files / 129 tests 全過**：`f07-pbx-handoff-rebind.test.ts` 4/4 + `uv-pbx-003.test.ts` 125/125） | `pnpm exec vitest run tests/unit/voice-llm-redesign-20261207/f07-pbx-handoff-rebind.test.ts tests/unit/voice-native-sip-gcp/uv-pbx-003.test.ts`（exit 0） | 待真 Asterisk/API 環境之 D2–D3 實測 |

- TypeScript / Lint 檢查：
  - `pnpm exec eslint apps/voice-media-worker/src/server/voice-api-client.ts apps/voice-media-worker/src/pbx/pbx-gateway.ts apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts tests/unit/voice-llm-redesign-20261207/f07-pbx-handoff-rebind.test.ts --max-warnings=0`：0 errors / 0 warnings（exit 0）。
  - `pnpm --filter @drts/voice-media-worker exec tsc -p tsconfig.json --noEmit`：本 PR 修改檔案 0 錯誤；僅本機 worktree 共用 `node_modules` 缺少 `@aws-sdk/client-s3` 導致既有 `src/recording/s3-object-store-client.ts(7,8)` 報 TS2307（待 GitHub hosted CI 完整依賴環境確認）。
- 尚未完成項與下游邊界：F07 完整跨服務驗證須待 PR #3652（API `reserve` 允許 `handoff_wait`）合併後於 `VCS-COMPOSE-001` 與真 PG／真 Asterisk（D2–D3）執行 **VA-H04/H06/H07/H08/H09**。
- 請 ChatGPT 重查的具體問題：請複驗 `pbx-handoff-worker.ts`、`pbx-gateway.ts` (`rebindReservedHumanHandoff`) 與 `voice-api-client.ts` (`PbxHandoffTakeoverReceipt`) 在合併 PR #3652 後，是否已消除 F07 的第二段 worker rebind 缺口（單元回歸階段），並將實際線性通話驗收留列 D2–D3。

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗
- 如須更正原報告：不適用
- 原 VCS 任務 required_acceptance 的影響：待複驗
