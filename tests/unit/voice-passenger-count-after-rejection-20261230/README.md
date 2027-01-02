# VOICE-PASSENGER-COUNT-AFTER-REJECTION-20261230

F20 電話語音叫車。來電者聽完一位乘客的覆誦，拒絕或更正後只改成兩位。模型未給 `task_ref`，地點與時間相同。系統應再次覆誦，等候同意，不能直接建單。

## 問題與修正範圍

基底為 `origin/dev` 的 `9754d5bf08d2f12ad7dd8e58a7273052bf827c1f`（#4983），已含 #4998 的 `e04a28babcdff5aa8e0cd0aa2399cad5781bbf9b`。原反例來自提交 `17468c0ffc9554ac9d476f3ac2da0265a818fbd6` 的 `passenger-count.test.ts`（未併入 dev）。

- `native-voice-route.ts` 的 `NativeVoiceCallRoute.enqueueToolProposal` 在呼叫執行器前先查 `tasks.rejection`。原本 `native-provider-recovery.ts` 的 `NativeTasks.record` 略過否定答覆，`preparationTarget` 又只比較兩地和時間，因此第二次準備在本機被視為重複。
- `NativeTasks.record` 只為一般建單保留當次提案的準備參數，核對呈現與回答的工具、執行編號、提案、確認編號及 API 決定。`isPassengerCorrection` 僅讓省略任務編號、只改人數的請求略過該筆尚未提交的草稿。其他同路線任務和收據仍會阻擋。提案失效、換版或重連時 `retire` 移除狀態，沒有寫入快照。未修改 `preparationTarget`、`canReusePrepareId` 或 #4983 測試。
- `voice-agent-tools.ts` 限定人數為 1 至 8 的整數。既有 `VoiceBookingRepository.findDeclinedBooking` 與 `VoiceDomainToolPorts.savePreparedProposal` 在交易內核對播放完成、最後答覆、租約、地點歸屬與訂單狀態。媒體端不填入推測的任務編號。沿用 V0086、V0106、V0147 和既有依賴。

## 第一版驗證

2026-12-30，指定 VM 工作樹，Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、隔離 PostgreSQL 16.4（`postgis/postgis:16-3.4`）。機器紀錄在主工作區 `.local/voice-passenger-count-after-rejection-20261230/`。下表修正版為 `420a3e64e7d92bbfe2873808897628676566dcbe`。

| 驗收                  | 舊版 → 修正版                                                                                                                                                                                        | 退出碼與證據                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 拒絕、更正後只改人數  | 基底加原反例（收在 `6231651f82`）兩例都回 `RESOURCE_NOT_ACCESSIBLE` → 兩例都允許送 API                                                                                                               | `base.sha`、`base.log` 退出 1 → `scoped-unit.log` 退出 0               |
| 正式路由和 PostgreSQL | `6231651f82` 加整合案例（收在 `83fcf55b13`）兩例都已記錄否定，第二次準備仍遭攔截 → 2/2 經閘道送出，原任務、操作及 intent 不變，舊提案失效，第二版播放「乘客 2 位」，新確認為 awaiting_answer，零訂單 | `route-base.log` 退出 1 → `scoped-route.log` 退出 0                    |
| 拒絕邊界與重連        | 新增回歸涵蓋尚未拒絕、答覆錯配、其他欄位改變、跨任務、換車、已接受、處理中、成功收據、重連及舊提案                                                                                                   | `scoped-unit.log` 合計 26/26，退出 0                                   |
| 測試型別              | API 工作階段字串改由契約驗證為媒體端列舉                                                                                                                                                             | `types-initial.log` 退出 2 → `types-second.log` 在 `e035f84575` 退出 0 |

`passenger-count.test.ts` 模擬工具回應。`passenger-count.integration.test.ts` 透過 `startCall` 執行正式 Gemini 適配器、NativeVoiceCallRoute、確認播放器、VoiceToolGatewayService、確認服務、快照與資料庫儲存流程。供應商連線、地理服務、合成音訊、來電、Asterisk、HTTP 傳輸和能力簽章由測試替代。未撥打實際電話、使用付費服務、部署或發布。

候選版的完整 SHA、命令與結果見同目錄的 `offline.log`、`postgres.log`、`types.log`、`worker.log`、`lint.log`、`format.log`、`trailers.log` 及任務交接。獨立審查、完整 CI 與合併由候選流程另行記錄。

## PR #5012 第一輪退修

Claude 審查的候選為 `69c577aaf16bb72862d919c919d9eeeb8d65c46f`。2026-12-30 在同一 VM、隔離 PostgreSQL 16.4 和上述模擬邊界下重跑。下表的 `0e59471b4b` 已加入回歸案例，媒體端程式與原候選相同。修正程式為 `e4627226139d4f9bfca1ff7cdf4fb517def430f9`。

| 退修項目                                                   | 修改與驗證                                                                                                                                                                      | 舊版 → 修正版                                                                                                     | 本機證據及退出碼                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Canonical consistency（run 52775206834，job 163349867811） | 本文改用歷史提交與檔名標出未併入的反例                                                                                                                                          | 原候選引用不存在的路徑 → `da5fbb598a` 零項錯誤                                                                    | `canonical-before.log` 1 → `canonical-reference.log` 0 |
| 已記錄拒絕或更正，主對話再回報相同決定或 unclear           | `NativeTasks.record` 核對提案、工具與執行編號。非 confirm 的重報收到 `rejected / CONFIRMATION_NOT_ARMED` 時保留原判定                                                           | `0e59471b4b` 四例誤擋，30 例通過 → 34/34 通過。沒有先前決定、OPERATION_PENDING、pending、unavailable 均擋下       | `unit-before.log` 1 → `unit-after.log` 0               |
| 正式路由收到第二次 correct                                 | `NativeVoiceCallRoute` 送出主對話的回答，`VoiceConfirmationService.respondToProposalConfirmation` 找不到有效確認，原紀錄仍為 invalidated / correct。接著只改人數，省略 task_ref | `0e59471b4b` 單跑重報案例回 RESOURCE_NOT_ACCESSIBLE（另兩例未選）→ 3/3 皆以原任務及操作覆誦新版，等待同意，零訂單 | `route-before.log` 1 → `route-after.log` 0             |

本輪紀錄在主工作區 `.local/voice-passenger-count-after-rejection-20261230/round2/`。各 log 首列記載 VM 上的完整 SHA 與時間，接著是命令與結果。交審候選的回歸見 `canonical.log`、`offline.log`、`postgres.log`、`worker.log`、`types.log`、`lint.log`、`format.log`、`diff.log` 與 `trailers.log`。同 SHA 獨立審查、完整 CI 與合併仍由候選流程確認。

## 重跑

設定 `UV_BOOKING_TEST_DATABASE_URL` 指向容許建立與刪除測試庫的隔離 PostgreSQL 管理庫。未設定會跳過整合，不能計為通過。單獨重現可只保留各組第一個測試路徑。整合測試加上 `-t 'main session repeats answer: true'` 可單跑主對話重報案例。

```bash
U=tests/unit/voice-passenger-count-after-rejection-20261230
I=tests/integration/voice-passenger-count-after-rejection-20261230
python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD
timeout 420s pnpm --filter @drts/contracts build
timeout 300s pnpm --filter @drts/control-plane-auth build
timeout 420s pnpm --filter @drts/voice-media-worker typecheck
timeout 600s node --max-old-space-size=4096 node_modules/typescript/bin/tsc -p "$U/tsconfig.json" --incremental false --noEmit
timeout -k 10s 900s node node_modules/vitest/vitest.mjs run --no-file-parallelism --maxConcurrency=1 --testTimeout=30000 \
  "$U" tests/unit/voice-w7-provider-recovery-20261212 \
  tests/unit/voice-w7-rebook-preflight-20261212/preflight.test.ts \
  tests/unit/voice-gemini-location-ref-recovery-20261229
test -n "$UV_BOOKING_TEST_DATABASE_URL" || exit 1
timeout -k 10s 900s node node_modules/vitest/vitest.mjs run --no-file-parallelism --maxConcurrency=1 --testTimeout=30000 --reporter=verbose \
  "$I" tests/integration/voice-prepare-after-rejection-20261230 \
  tests/integration/voice-customer-service/r03-prepare-booking-task-binding-20261216.integration.test.ts \
  tests/integration/voice-customer-service/confirm-repeat-after-commit.integration.test.ts
```
