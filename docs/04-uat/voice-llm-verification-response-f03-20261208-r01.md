# F03 — 開發修正與回歸驗證回覆（R01）

## F03 — 回覆輪次 R01

- 回覆者／處理人：Antigravity（依 `VOICE-LLM-VERIFY-20261208` 稽核結果修正；原任務 `VCS-AUDIO-001` / `VCS-COMPOSE-001`）
- 回覆日期與時間（Asia/Taipei）：2026-12-08 15:25
- 原 VCS 任務及 reviewer：`VCS-AUDIO-001`、`VCS-COMPOSE-001`（原 reviewer：`Claude2` / `Claude`，本 PR 候選為 `pending-repository-review`）
- 回覆類型：接受並修正
- 原報告固定連結與具體主張：[F03 — 工具排列可能讓整通對話卡住，已用正式類別重現](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L91-L106)
- 原查核產品完整 SHA：`f9ce8667831d729ad844510eee87c0a773b56713`（當時 `native-voice-route.ts` sha256：`f46fa9b2a3299492c5f4b5ac3f42984e23be0cfc4b18dea0269df3fd7c4bd68b`）
- 本次修正基準／分支：基於 `origin/dev` `e59ec5ba000262cf9b3fff4980ee279cb93c8064`，分支 `fix/voice-llm-f03-scheduler-20261208`（實際候選完整 SHA 以本 PR 最新提交為準）
- 同意與不同意的範圍：完全同意原報告 F03 判讀；原診斷檔 `evidence/voice-llm-redesign-20261208-scheduler-probe.mjs` 與 `.json` 原樣保留不改動。

### 正式呼叫鏈與修正

- 入口 → caller → callee → 外部邊界：
  `NativeVoiceDuplexEvent (tool_proposal)` → `NativeVoiceCallRoute.enqueueToolProposal`（`apps/voice-media-worker/src/server/native-voice-route.ts:822-934`）→ `options.executeToolCall` → `duplexSession.submitToolResult` → `duplexSession.requestResponse()`
- 根因與修正：
  1. **原根因**：在 `enqueueToolProposal` 的 `isMutation` 分支中，程式碼在建立 `next` 後**同步**更新 `this.toolMutationTail = next.catch(() => undefined)`。同一 event-loop tick 內排在該 mutation 之後的 read 工具會鏈接在新的 `this.toolMutationTail`（即等待 `next` 完成）並**同步**加入 `this.activeReadPromises`；當 `next` 開始執行並 `await Promise.allSettled([...this.activeReadPromises])` 時，反過來等待排在自己之後的 read，形成 Promise 循環等待（`MR` 與 `RMR` 均卡死）。
  2. **修正方式**（`apps/voice-media-worker/src/server/native-voice-route.ts:912-925`）：在推進 `this.toolMutationTail` 之前，先同步快照 `const priorReads = [...this.activeReadPromises]` 與 `const prevTail = this.toolMutationTail`，並只讓 `next` 等待 `prevTail` 與 `priorReads`；排在 mutation 之後的 read 只等待 `this.toolMutationTail`，不再被當成前置 read。
- 沿用能力與保留邊界：沿用既有 `NativeVoiceCallRoute` 的並發讀／序列化寫語意、`submittedToolCallIds` 去重與 `requestResponse()` batch drain；未更動 `server.ts`（留待 `VCS-COMPOSE-001` 整合 F01/F02）。

### 修前／修後回歸結果

執行正式 `NativeVoiceCallRoute` 類別（僅以測試替身取代外部 `NativeAudioDuplexSession` 與 `NativePbxAudioPort` I/O，不複製 scheduler 算法）：

| 情境 | 修前結果（`e59ec5ba00`） | 修後結果（本分支） | 命令、環境與驗證輸出 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| `RRM`（兩讀後寫） | `passed` | `passed` | `pnpm vitest run tests/unit/voice-llm-redesign-20261207/f03-scheduler-deadlock.test.ts`（Node v22.23.2，Vitest v4.1.4，exit 0） | 僅替代外部 PBX/duplex I/O；未經真 provider/PSTN |
| `MR`（先寫後讀） | `failed`（0/2 提交，卡住） | `passed`（`M0 -> R1` 完成，1 `requestResponse`，`activeToolExecutions === 0`） | 同上 | 同上 |
| `RMR`（讀寫讀） | `failed`（僅 `R0` 提交，卡住） | `passed`（`R0 -> M1 -> R2` 依序完成，`activeToolExecutions === 0`） | 同上 | 同上 |
| `RMRM`（連續交替） | `failed`（僅 `R0` 提交，卡住） | `passed`（`R0 -> M1 -> R2 -> M3` 嚴格 barrier） | 同上 | 同上 |
| 重複 `callId`（讀＋寫） | `failed`（`dup-m` 卡住未執行） | `passed`（各執行並提交 1 次） | 同上 | 同上 |
| mutation 拋錯後接續 read | `failed`（0/2 提交） | `passed`（`M0` 回 `unavailable`，`R1` 回 `ok`） | 同上 | 同上 |
| 工具執行中 `route.close()` | `failed`（`activeToolExecutions === 2` 未歸零） | `passed`（無結果送出且 `activeToolExecutions === 0`） | 同上 | 同上 |
| 既有 D1 驗收測試回歸 | `passed` | `passed`（8/8 通過） | `pnpm vitest run tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts`（exit 0，合併執行 2 files / 15 tests 全過） | — |
| 原 probe 檔案保護檢查 | 原 probe 執行診斷 | `passed`（依設計拒絕變更後檔案 hash，exit 1） | `node --disable-warning=ExperimentalWarning docs/04-uat/evidence/voice-llm-redesign-20261208-scheduler-probe.mjs` | 原 probe 與 JSON 原樣保留 |

- TypeScript 編譯備註：在本機 worktree 編譯 `@drts/contracts` 後執行 `pnpm --filter @drts/voice-media-worker typecheck`，`src/server/native-voice-route.ts` 為 **0 錯誤**；因本機共用的 `node_modules` 早於 `@aws-sdk/client-s3` 引入，`src/recording/s3-object-store-client.ts:7` 出現 1 筆既有環境缺套件錯誤（待 GitHub hosted CI 完整依賴環境覆核）。
- 尚未完成項與下游邊界：F01（`server.ts` `main()` native transport 接線）、F02（`playConfirmationReadback` 與 `sourceUtteranceRefs`）仍屬 `VCS-COMPOSE-001`；真 provider／PSTN 下的 D2–D4 旅程仍為 `not_run`。
- 請 ChatGPT 重查的具體問題：請複驗 `apps/voice-media-worker/src/server/native-voice-route.ts` `enqueueToolProposal` 之 `priorReads`／`prevTail` 快照修正與 `tests/unit/voice-llm-redesign-20261207/f03-scheduler-deadlock.test.ts` 7 項回歸及 hosted CI 結果，判定 F03 動態死鎖是否可由「已重現缺陷」更新為「單元回歸已消除（待 D2 真連線驗證）」。

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗
- 如須更正原報告：不適用
- 原 VCS 任務 required_acceptance 的影響：待複驗
