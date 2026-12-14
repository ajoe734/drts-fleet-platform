# W7 語音模型斷線恢復

`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212` 的 VA-R06 離線驗收紀錄。基準為 `f072287ee20d275152616557a7ea83e37227d325`。下列實作與測試的版本為 `b03227d6eae131c8a185bd0169f04bf42346e92b`。最終候選 SHA、PR 與驗證結果由同一任務的 handoff 記錄。

## 重跑方式

在已安裝 workspace 依賴的 repo 根目錄使用 Bash。單元測試不需要服務、網路或資料庫。

```bash
timeout 100s pnpm --filter @drts/contracts build
timeout 140s pnpm exec vitest run --maxWorkers=2 tests/unit/voice-w7-provider-recovery-20261212
timeout 110s pnpm --filter @drts/voice-media-worker typecheck
timeout 120s pnpm exec tsc --project tests/unit/voice-w7-provider-recovery-20261212/tsconfig.json --incremental false --noEmit
files=$(git diff --name-only f072287ee...HEAD -- apps/voice-media-worker/src tests/unit/voice-w7-provider-recovery-20261212)
timeout 100s pnpm exec eslint --max-warnings=0 $(printf '%s\n' $files | grep '\.ts$')
timeout 45s pnpm exec prettier --check $files
git diff --check f072287ee...HEAD
```

以下範圍涵蓋上述恢復測試、既有 provider、工具排程、確認證據、主程式組裝及 PBX 案例。

```bash
timeout 140s pnpm exec vitest run --maxWorkers=2 \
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

## 邊界與判準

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
