# W7 語音模型斷線恢復

`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212` 的 VA-R06 離線驗收紀錄。基準為 `f072287ee20d275152616557a7ea83e37227d325`。首輪實作與測試的版本為 `b03227d6eae131c8a185bd0169f04bf42346e92b`。最終候選 SHA、PR 與驗證結果由同一任務的 handoff 記錄。

## 重跑方式

在已安裝 workspace 依賴的 repo 根目錄使用 Bash。單元測試不需要服務、網路或資料庫。

```bash
timeout 100s pnpm --filter @drts/contracts build
timeout 140s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm --filter @drts/voice-media-worker typecheck
timeout 210s pnpm exec tsc --project tests/unit/voice-w7-provider-recovery-20261212/tsconfig.json --incremental false --noEmit
files=$(git diff --name-only f072287ee...HEAD -- apps/voice-media-worker/src tests/unit/voice-w7-provider-recovery-20261212)
timeout 120s pnpm exec eslint --max-warnings=0 $(printf '%s\n' $files | grep '\.ts$')
timeout 60s pnpm exec prettier --check $files
timeout 20s git diff --check f072287ee...HEAD
```

以下範圍涵蓋上述恢復測試、既有 provider、工具排程、確認證據、主程式組裝及 PBX 案例。

```bash
timeout 360s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 \
  tests/unit/voice-w7-provider-recovery-20261212 \
  tests/unit/voice-customer-service/openai.test.ts \
  tests/unit/voice-w7-provider-turn-20261212 \
  tests/unit/voice-native-sip-gcp/uv-native-001.test.ts \
  tests/unit/voice-w7-provider-wire-20261212 \
  tests/unit/voice-customer-service/{gemini,compose}.test.ts \
  tests/unit/voice-native-sip-gcp/{uv-native-002,uv-native-003,uv-pbx-003}.test.ts \
  tests/unit/voice-llm-redesign-20261207/{f02-confirmation-readback-wiring,f03-scheduler-deadlock,dual-native-provider-wiring}.test.ts \
  tests/unit/voice-r03-confirm-utterance-evidence-20261210 \
  tests/unit/voice-confirmation-readback-wiring-20261209
```

## 首輪邊界與判準

測試走 `main`、`attachNativeVoiceCallBridge`、`NativeVoiceCallRoute`、正式 OpenAI 或 Gemini adapter 與 `VoiceApiClient`。HTTP server、PBX、provider 傳輸、token、API 的 fetch 回應和計時器使用行程內替身。測試讓既有傳輸發出關閉或錯誤，只有產品路由發起重連。測試中的合成資料僅驗證請求與處理邏輯，不證明訂單成立或真實服務可用。

每通主路由最多重連兩次，依次延遲 250 與 500 毫秒，每次含 API 工作限時 15 秒。只有建立替代連線失敗時才再次排程。恢復途中停止接收雙向音訊、工具與舊回讀事件。原撤權訊號、掛斷、媒體清空失敗、授權或快照驗證失敗均停止。正式入場允許 `connecting`，恢復要求 API 仍回報 `active`、同一通話與 AI 控制權。未取得有效工作快照時不建立空白對話。

| 觸發情境或驗收項                                                 | 依據與修復                                                                                                                                                                                                         | 修復前與修復後                                                                                                        | 離線證據與限制                                                                                                                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 已 ready 的主路由收到重複關閉                                    | `server.ts` 注入原撤權訊號，`native-voice-route.ts` 的 `ended` 與 `NativeProviderRecovery.schedule` 共用一次排程                                                                                                   | 基準加 `afd82e061` 案例兩項失敗，只有一條連線。自 `2e1b32d2c` 兩種 adapter 都能升至第二代                             | `before.log` 退出 1，`first.log` 退出 0。新測試亦涵蓋第三代、重試耗盡和計時器清理                                                                                          |
| 舊工具、音訊或確認證據跨代                                       | `retireConnection` 隔離佇列、取消回呼，OpenAI 暫停待送事件，Gemini 清理只限自己的 token 嘗試                                                                                                                       | 首輪回歸發現同連線的舊輸入也被略過，`d46303c5e` 改用連線訊號後既有 old-item 案例通過                                  | `reg1.log`、`reg2.log` 退出 1，部分套件無法載入。修復工作樹依賴連結後 `reg3.log` 退出 0，634 項通過                                                                        |
| PBX 清空失敗、讀快照時再斷線、獨立回讀開啟時被取消               | `abortPendingNativeOutput`、`NativeProviderRecovery.handleEvent`、`createNativeDuplexConfirmationReadbackAudioPlayer`                                                                                              | `d46303c5e` 加三項案例皆失敗，`8d21aa952` 直接取消並關閉，49 項通過                                                   | `races-before.log` 退出 1，`races-fixed.log` 退出 0                                                                                                                        |
| 已受理工作退回草稿、成功訂單資源不符、舊 proposal 被重用         | `verifySession` 核對原綁定，`restore` 以 `session_execute` 讀快照。依 `VoiceToolGatewayService.assertCurrent` 用 `order_read_bound` 查原 operation。只投影已核對的工作，`RestoredTasks` 限制確認必須經本代 prepare | `3d43e846b` 加三項矛盾收據案例皆失敗，`b03227d6e` 的 `checkOperation` 拒絕並停止。仍允許未完成工作經新 prepare 與回讀 | `consistency-before.log` 退出 1，`consistency-after.log` 退出 0。沒有自動重送交易或把舊確認當作新同意                                                                      |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | `recovery.test.ts` 及上列指令                                                                                                                                                                                      | 專項 56 項、含專項共 20 檔 661 項通過，無跳過。兩個型別檢查、ESLint、Prettier 與 diff 檢查均退出 0                    | 工作樹 `.local/voice-w7-provider-recovery-20261212/` 的 `suite.log`、`type.log`、`typetest.log`、`lint.log`、`pretty.log`。不含 PostgreSQL、真實通話、付費 provider 或部署 |
| `same_sha_review_ci_dev_merge`                                   | Gemini2 核對交接 SHA，GitHub bus 記錄受保護 CI 與 dev 合併                                                                                                                                                         | 交接時待驗                                                                                                            | 真實 F4 驗收由 `VCS-INTEGRATION-001` 負責                                                                                                                                  |

## PR #3968 退修紀錄

Codex2 審查的候選為 `ec9058436ff4e06ff60fb36d3fce3fcbdccdbc8f`。依 [VA-R06](../../fixtures/voice-customer-service/cases-86.json) 和[對話與工具契約 §4、§9.2](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md)，在 `7ed413cbe16a1816842ddaadf366da8bfafebf14` 僅加案例與行程內替身，保留舊產品程式。使用上述專項指令加 `-t 'VA-R06' --testTimeout=20000`，六項失敗、56 項未選取，退出 1，見 `repro.log`。B 初次因共用套件連結失效而載入失敗，修復工作樹的依賴連結後才計入重現。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4。本輪日誌存於工作樹 `.local/voice-w7-provider-recovery-20261212/`。

| Finding／驗收項                                                  | 原始碼依據與修改位置                                                                                                                                                 | 前後差異                                                                                                                                                                                                         | 檢查與限制                                                                                                                                                                                             |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A，入場後仍為 connecting                                         | `VoicePbxAdmissionService` 的 session INSERT 與 V0086 預設值，`attachNativeVoiceCallBridge` 及 `NativeProviderRecovery.verifySession`                                | 原本只有一條連線。`70be7e963` 允許原始 admitted、lease 0 且相同 PBX leg 仍有 media.ready 與 call.media_attached 的情況。已見 active 後回退、單一訊號、不同線路、失權或轉接均不准恢復。                           | `a-fixed.log` 選取 28 項全過，退出 0。使用行程內雙訊號，未改資料庫狀態。                                                                                                                               |
| C，booking 的收據回 cancel_booking                               | V0147 effect 值、`handleGetOperationStatus`、`checkOperation`                                                                                                        | 原本仍送 dialogue_restored。`e72f6450b` 核對工作類別與八種合法動作，缺漏或矛盾會關閉。                                                                                                                           | `c.log` 選取 19 項全過，退出 0。未操作實際訂單。                                                                                                                                                       |
| D，重查後晚到成功                                                | `NativeTasks.record`、`reconcile`、`rejection` 與原工具佇列                                                                                                          | 原本同一 task 可再次 prepare。`2549a58e2` 在佇列放行下一個寫入前保護已受理工作，撤銷該 proposal，保留不同工作。唯讀查詢不會消耗新的輸入，下一次工作寫入合併已核對的收據。                                        | `d-more.log` 選取 11 項全過，退出 0。另於 `97b065be6` 加測首次從查詢取得收據與後續快照遺漏工作，兩項失敗。`7480f8a58` 選取 15 項全過，見 `missing-before.log` 與 `missing-after.log`。                 |
| E，預設 main 沒有工作快照                                        | `NativeVoiceCallRoute.enqueueToolProposal`、`NativeProviderRecovery.persistTask`、`VoiceApiClient.resolveInput` 與 `persistDialogueSnapshot`，V0106 每個版本至多一列 | 原本 active 及 connecting 均寫入 0 次。`97b065be6` 從空快照取得第一筆 prepare 結果，通過版本與輸入檢查，使用同一 session_execute capability 寫入。驗明回應後才交予模型。缺失、過期、回退、寫入未定或撤權時停止。 | `e.log` 選取 16 項全過，退出 0。`7480f8a58` 增加跨版本合併、回應矛盾與中斷。mock fetch 只模擬 API 儲存邊界，未驗證 PG、加密或實際保留期限。                                                            |
| B，重驗更換 operation                                            | `VoiceDomainToolPorts.handlePrepareBooking` 1437–1506、`deterministicRef` 3979 起及 `VoiceBookingRepository.createOrGetTaskIntent`、`createProposal`                 | `one` 和 `two` 分別產生 `op_book_9af464a6de57`、`op_book_45d6d1d6fa98`。worker 已拒絕交付不符的新 proposal，但 repository 已收到第二個 operation。                                                               | **仍失敗**。正式工具函式配 repository IO 替身。原重現 B 使用第一次取得的 operation 補入讀取，修復 E 後改為讀取正式 worker 自行寫入的快照。相同 intent、新 proposal 及第三代對帳的正向驗收待 API 修復。 |
| 已恢復的通話在工具入場前換租約，或等候真人時改約回撥             | `createNativeToolCallExecutor` 取得的即時 session，契約 §8.1、§8.4                                                                                                   | `7480f8a58` 加案例會向不同租約申請 capability，或在 handoff_wait 用 active 快照條件擋掉合法回撥。`f69e9a6b1` 在發權前核對通話範圍與原租約，回撥維持 API 授權，等候時不寫 active 快照也不恢復媒體。               | `guard-before.log` 選取兩項失敗，退出 1。`guard-after.log` 選取 24 項全過，退出 0。                                                                                                                    |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | `7480f8a584ca7c88d3c07a963600dfb1e3b3b745`                                                                                                                           | 專項 91/92，含專項 20 檔 696/697，皆僅 B 失敗。worker 和測試型別、ESLint、Prettier、diff 檢查均通過。                                                                                                            | 上列重跑方式，專項另加 `--testTimeout=20000`。見 `round2-focused.log`、`round2-suite.log`，均退出 1，無跳過。靜態檢查見 `types.log`、`round2-results.log`，均退出 0。                                  |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 退修中                                                                                                                                                      | 未交審。原候選 CI 49350552928、49350553105 查詢時均排隊。                                                                                                                                                        | 待新候選同 SHA 審查、受保護 CI 與 dev 合併。未開服務或連真 provider。F4 留給 VCS-INTEGRATION-001。                                                                                                     |

### 最新離線檢查

驗證版本為 `f69e9a6b1b621185ffe4d1433727b43abf6acc4e`。依上方指令執行，結果如下。此版本是退修中的工作錨點，仍未符合 `voice_w7_provider_session_recovery_20261212_offline_regression`。

- 專項通過 93/94，20 檔擴大回歸通過 698/699。兩者都只在 B 的 `createOrGetTaskIntent` 入參斷言失敗，都退出 1，無跳過。日誌為 `guard-focused.log`、`guard-suite.log`。
- worker、測試型別、ESLint、Prettier 和 diff 檢查均退出 0。見 `guard-results.log` 與 `guard-checks.sh`。
- 重現 B 可在專項指令後加 `-t 'VA-R06 B revalidates'`。測試直接關閉原傳輸，透過正式 adapter、route、`createNativeToolCallExecutor`、`VoiceApiClient` 送出請求。行程內 fetch 以契約 schema 解析後呼叫正式 `VoiceDomainToolPorts.executeToolCall`，替代查詢與儲存 IO。未經實際 HTTP 授權、資料庫及外部媒體環境。

### B 的修正邊界

`executionRef` 同時參與產生 operation 和 proposal。直接重用會再次命中同一個 `proposal_ref`，而 `VoiceBookingRepository.createProposal` 對衝突讀回舊列，不能藉此取得新的確認條件。需由 Supervisor 核對 `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts` 的寫入範圍。應在同一授權 session 內核對 task、動作、目標資源與既有收據，僅讓未受理工作沿用原 operation 與 intent，依新的工具事件重驗 proposal。需一併檢查六個 prepare 處理函式、相同事件重送、新工作、已受理與跨通話拒絕。未改 API、未實際建單。
