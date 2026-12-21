# VOICE-W7-REBOOK-FOLLOWUP-20261212

## 驗收範圍

依據 C07（ffbef550、ba38f088）、VCS-CHANGE-001 與 VA-B11。這裡驗證正式跨產品工具、確認、收據讀回和追蹤交易的接線。沿用 #3887 的測試資料及正式資格判斷，模擬儲存、登入憑證、來電身分、外部訂單寫入與通知佇列。#3817 的同產品測試和舊執行紀錄保留。

- 第二個答案通過獨立確認後，建單交易完成或回滾才執行 #4118 的獨立追蹤交易。原單取消收據、新單操作與 #4052 追蹤事件有各自的參照。追蹤事件沿用 V0147 的唯一 event_ref。沒有正式客服案件受理、退款或補償承諾。
- 查詢兩筆 operation_ref 或已持久化的 followup_ref 均使用 get_operation_status。追蹤開啟後保留同一參照，成功重試只追加結案事件。重連只讀，必須有當前授權，並核對原本的提案、確認與收據。傳輸或收據寫入拋錯時保留 #4245 要求的原例外，透過查詢取回兩項結果與追蹤。未提交的草稿沒有建單收據。
- 另見 #4104、#4191、#4208 的 PostgreSQL 快照核對工具。後續 PG 工單在比對 create_booking_failed 時，須分開核對原交易已寫入的失敗投影和交易後才取得的追蹤欄位。實際 PostgreSQL、語音與全案驗收未在 VM 執行。

## 離線重跑

```bash
d=tests/unit/voice-w7-rebook-followup-20261212
v=apps/api/src/modules/voice-booking
files=("$v"/{voice-booking.repository,voice-confirmation.service,voice-domain-tool-ports,voice-rebook-confirmation,voice-rebook-preflight,voice-rebook-followup}.ts packages/contracts/src/voice-agent-tools.ts "$d"/workflow.test.ts)
timeout 120s pnpm exec vitest run --maxWorkers=2 "$d"
timeout 240s pnpm exec vitest run --maxWorkers=2 tests/unit/{voice-w7-rebook-*,voice-customer-service,voice-llm-redesign-20261207,voice-confirmation-readback-wiring-20261209,voice-w7-provider-recovery-20261212,audit-voice-application-regression-20261018/{voice-domain-tool-ports,qualified-readback-composition}.test.ts}
timeout 180s pnpm exec tsc -p "$d/tsconfig.json" --incremental false --noEmit
timeout 130s pnpm exec eslint "${files[@]}" --max-warnings=0
timeout 60s pnpm exec prettier --check "${files[@]}" "$d/tsconfig.json" "$d/README.md"
git diff --check origin/dev...HEAD
```

## 2026-12-21 首輪紀錄

本輪程式版為 `bf9069b2462788ebcb0543851d4b13731e5e81ae`。最小重現基準為 `149d6d74e78fff795588f6decae65692855053f2`。增量日誌與命令退出碼見本工單工作樹的 `.local/voice-w7-rebook-followup-20261212/results.txt`。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。

| 情境或驗收項                               | 原始碼與結果                                                                                                                                                                                                                  | 證據與限制                                                                                                                                                                                             |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 取消後新單失敗或交易回滾                   | VoiceDomainToolPorts.handleRespondToConfirmation、rebookFollowup。基準版兩案皆沒有追蹤事件。修正後確認取消、失敗或未知、追蹤開啟、重試成功與一次結案。回呼不重複建單                                                          | before.log 退出 1。最小案例見 792ebf2fd。unitFinal.log 18 過，退出 0                                                                                                                                   |
| 轉接後撤權或確認紀錄遺失                   | verifiedBinding、verifiedRebookAnswers、hasRebookAccess、handleGetOperationStatus。e24cd6f15 遺失確認仍回傳結果，e551ac0be 加入重現。程式版於讀回前核對原租約的兩次覆誦、已消耗的答案及新租約的當前權限。回滾保留未消耗答案   | unit2.log 15 過 1 敗，退出 1。unitFinal.log 通過。以重新建立工具埠模擬重連，未啟動外部服務                                                                                                             |
| 工具目錄比對                               | 16ee59145 改動 get_operation_status 的描述導致 VOICE-LLM-01 失敗。已還原描述，僅更新既有系統指示                                                                                                                              | regression1.log 退出 1。catalog.log 8 過，退出 0。程式版 types3、lint2、format、diff 均退出 0                                                                                                          |
| 原 #4245 收據寫入故障注入                  | replacement-fault-observation.test.ts 的 fixture 沒有提供 #3887 的預查事件及成對確認。verifyStep 在寫入收據前即回傳 CAPABILITY_UNAVAILABLE。原測試以同一份檔案配合記憶體載入的合併前 a758ea0a8 程式 39 過，基準版 14 過 25 敗 | pre3887.log 退出 0、baselineFault.log 退出 1。locate.log 僅加觀察輸出，指定案 1 敗、38 未選。regression2.log 65 檔過、1 檔敗，2566 過、25 敗，退出 1。需協調此檔範圍，保留真實收據寫入、例外及回滾斷言 |
| voice_w7_rebook_followup_20261212_evidence | 本輪有離線正反例，相關回歸仍有上述阻礙                                                                                                                                                                                        | 未驗證同版 PG、音訊或 VA-B11 全案                                                                                                                                                                      |
| same_sha_independent_review_ci_dev_merge   | 尚未交審                                                                                                                                                                                                                      | 待 Claude2 同版獨審、CI 與 dev 合併                                                                                                                                                                    |

### C07 原候選核對

已核對下列原卡的 `reviewed_sha`、`ci_sha` 和合併歷史。依據為 #3887 的 `acceptance-6d72437618b7/acceptance.md`、同目錄兩份 `VOICE-*.json` 及本輪 `pr-*.json`。這些結果只屬於原卡。

| 原 PR | 審查人及候選                                      | 整合 CI                                                                                | dev 合併                                   |
| ----- | ------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------ |
| #3887 | Gemini `6d72437618b72717a2bd90410f3ea91d4ceff532` | [50716047879](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50716047879) | `30bef26e3776d7f8f004dd99497e6ace156c4dbd` |
| #4118 | Codex2 `0a92c4c61eb379171a9f8f178e042b49a20fb497` | [50657750994](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50657750994) | `af6b86af16169e5b796deaaf847fa92ece8a763e` |
| #4104 | Codex `40396b7a213ef389a35fabb590eb8d365239a5be`  | [50650624123](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50650624123) | `f9f3fe4574a6e1cad39ff9065377e61500efb558` |
