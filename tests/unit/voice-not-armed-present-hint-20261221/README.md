# VOICE-NOT-ARMED-PRESENT-HINT-20261221 驗證紀錄

觸發情境為既有 run `50847171779` 的 B01。依 [語音工具契約 §5](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md)，乘客要執行時由系統播放摘要，再核對播放後的回答。

基準為 `326152de3615179c26911360aaf3758c0da2f017`。先加入四個決定的測試，重現版本為 `ce7d7ba7f85ba6c5912d6c0576ffc44bb607ce17`。修正版對應本目錄的 [present-hint.test.ts](present-hint.test.ts) 與 [voice-confirmation.service.ts](../../../apps/api/src/modules/voice-booking/voice-confirmation.service.ts)，完整候選 SHA 記於本卡 handoff。

| 驗收情境                       | 正式路徑與檢查結果                                                                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| prepare 後未 present           | `fixture().preview(undefined)` 走一般 `prepare_booking`。舊版四例只收到 `This proposal is not the active confirmation target.`，差異只有訊息。修正後 confirm、reject、correct、unclear 都維持 `rejected` 和 `CONFIRMATION_NOT_ARMED`，同一提案能接續 present。                       |
| 可用提案與隱私                 | `respondToProposalConfirmation` 只在查無 active、狀態為 prepared、期限仍在未來時選用固定字串。一般 reject 也可回到 prepared，因此提示限定本次確認。測試逐字比對，未插入電話、地址、逐字稿或識別碼值。                                                                                |
| 過期、失效、被取代或其他確認中 | 時間到期保留原錯誤與 expired 更新。依 V0147 與 `savePreparedProposal`，舊版本使用 invalidated。測試涵蓋 expired、invalidated、presenting、awaiting_confirmation、confirmed、另一筆取消提案佔用確認、取代後結束確認。舊目標均無新提示。                                               |
| 授權、證據與寫入               | 產品 diff 僅變更既有拒絕分支的 message。四例均核對提案未變、無確認與訂單命令。播放中及播放後缺來源仍依既有規則拒絕。                                                                                                                                                                 |
| 模型回傳                       | `VoiceDomainToolPorts.handleRespondToConfirmation` 將 message 交給 rejected，經 `voiceToolExecutionResultSchema`、`NativeVoiceCallRoute` 與 `GeminiLiveDuplexSession.submitToolResult`，實測送出到 `toolResponse.functionResponses[0].response.error_message`。未修改 ports 或契約。 |

## 本機重跑

Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4。在 repo 根目錄執行。

```bash
d=tests/unit/voice-not-armed-present-hint-20261221
service=apps/api/src/modules/voice-booking/voice-confirmation.service.ts
timeout 90s pnpm exec vitest run "$d"
timeout 180s pnpm exec vitest run --maxWorkers=3 "$d" tests/unit/voice-customer-service/{book,confirm,gemini}.test.ts tests/unit/voice-gemini-confirmation-preempt-20261217 tests/unit/voice-r03-confirm-utterance-evidence-20261210 tests/unit/voice-w7-rebook-preflight-20261212
timeout 60s pnpm exec eslint "$service" "$d/present-hint.test.ts" --max-warnings=0
timeout 30s pnpm exec prettier --check "$service" "$d/present-hint.test.ts"
timeout 320s env NODE_OPTIONS=--max-old-space-size=8192 pnpm typecheck:root
```

- 第一行測試舊版 4/4 失敗（exit 1），修正後 4/4 通過，補齊邊界與 Gemini 後 14/14 通過（exit 0）。相關回歸含本卡共 13 檔 543/543 通過（exit 0）。
- 補測時嘗試在同一任務再 prepare，fixture 在建立新版前拒絕，未計為產品重現。改以 invalidated 儲存狀態及兩筆實際 present 驗證舊目標。
- ESLint、Prettier 均通過（exit 0）。
- 根目錄 typecheck 首次缺少三個前端工作區依賴連結（exit 2）。在隔離工作樹的 apps/node_modules/@drts 暫時連結 tenant-auth、passenger-client、ui-web 到各自的 packages 原始碼後重跑通過（exit 0），已移除暫時連結。
- 沿用 W7 fixture 的儲存、電話與訂單服務替身。Gemini 案例替代 HTTP、PBX 與 WebSocket，驗證實際送出內容。未連線 PG、付費模型或啟動服務，未部署或發布。獨立同 SHA 審查、完整 CI 與合併 dev 由交接後的候選流程記錄。
