# W7 語音模型斷線恢復

`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212` 的 VA-R06 離線驗收紀錄。基準為 `f072287ee20d275152616557a7ea83e37227d325`。首輪實作與測試的版本為 `b03227d6eae131c8a185bd0169f04bf42346e92b`。最終候選 SHA、PR 與驗證結果由同一任務的 handoff 記錄。

最新退修結果見文末「PR #3968 工具回應中斷、過期建單與獨立回撥」。下列命令以驗證當時的 dev 為基準，各輪所用 SHA 見對應紀錄。

## 重跑方式

在已安裝 workspace 依賴的 repo 根目錄使用 Bash。單元測試不需要服務、網路或資料庫。

```bash
timeout 100s pnpm --filter @drts/contracts build
timeout 120s pnpm --filter @drts/control-plane-auth build
timeout 140s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 tests/unit/voice-w7-provider-recovery-20261212
timeout 150s pnpm --filter @drts/voice-media-worker typecheck
timeout 300s pnpm --filter @drts/api typecheck
timeout 240s pnpm exec tsc --project tests/unit/voice-w7-provider-recovery-20261212/tsconfig.json --incremental false --noEmit
files=$(git diff --name-only origin/dev...HEAD)
timeout 150s pnpm exec eslint --max-warnings=0 $(printf '%s\n' $files | grep '\.ts$')
timeout 70s pnpm exec prettier --check $files
timeout 20s git diff --check origin/dev...HEAD
timeout 35s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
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

### 擴充 API 範圍前的離線檢查

驗證版本為 `f69e9a6b1b621185ffe4d1433727b43abf6acc4e`。依上方指令執行，結果如下。此版本是退修中的工作錨點，仍未符合 `voice_w7_provider_session_recovery_20261212_offline_regression`。

- 專項通過 93/94，20 檔擴大回歸通過 698/699。兩者都只在 B 的 `createOrGetTaskIntent` 入參斷言失敗，都退出 1，無跳過。日誌為 `guard-focused.log`、`guard-suite.log`。
- worker、測試型別、ESLint、Prettier 和 diff 檢查均退出 0。見 `guard-results.log` 與 `guard-checks.sh`。
- 重現 B 可在專項指令後加 `-t 'VA-R06 B revalidates'`。測試直接關閉原傳輸，透過正式 adapter、route、`createNativeToolCallExecutor`、`VoiceApiClient` 送出請求。行程內 fetch 以契約 schema 解析後呼叫正式 `VoiceDomainToolPorts.executeToolCall`，替代查詢與儲存 IO。未經實際 HTTP 授權、資料庫及外部媒體環境。

### 擴充 API 範圍前的 B 修正邊界

`executionRef` 同時參與產生 operation 和 proposal。直接重用會再次命中同一個 `proposal_ref`，而 `VoiceBookingRepository.createProposal` 對衝突讀回舊列，不能藉此取得新的確認條件。需由 Supervisor 核對 `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts` 的寫入範圍。應在同一授權 session 內核對 task、動作、目標資源與既有收據，僅讓未受理工作沿用原 operation 與 intent，依新的工具事件重驗 proposal。需一併檢查六個 prepare 處理函式、相同事件重送、新工作、已受理與跨通話拒絕。未改 API、未實際建單。

## PR #3968 再驗與同版交審

沿用 Codex2 對 `ec9058436ff4e06ff60fb36d3fce3fcbdccdbc8f` 的 A–E。保留 `f22261acc32db32d252d8c3f741a4049b3abccb8`，以一般合併 `59a8efb8b85b440198f5516bbbc2c89ef51f15dc` 同步 dev `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`（含 #3966 回撥綁定）。本輪程式與測試版為 `0ca69c99b493468f6f84cf3bf40d011ec4a2ab9c`。交審候選的完整 SHA 與 CI run 由原任務 progress／handoff 記錄。

### B 的失敗與修正

舊版 `f22261acc` 專項加 `-t 'VA-R06 B revalidates'`，1 項失敗、93 項未選取，退出 1。最初工作樹的 zod 連結失效，修正本工作樹指向既有 pnpm 套件的連結後才計入重現。舊版 [CI 49356070510，attempt 1，job 151899231487](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49356070510/job/151899231487#step:9:1) 第九步為單元測試第 4/4 分片。去識別首錯與本機 `old-repro.log` 一致，`recovery.test.ts:1201` 第二次 prepare 的 operation 應為 `op_book_9af464a6de57`，實得 `op_book_45d6d1d6fa98`。該分片 4819 通過、1 失敗、39 略過，退出 1。

六個一般 prepare 完成各自的地點、訂單、身分、退款或回撥驗證後，交由 `VoiceDomainToolPorts.savePreparedProposal` 儲存。V0147 唯一鍵為 session 與 operation。新工作依 session、工具與 task 配置 operation。恢復時以 `VoiceSessionService.getDialogueSnapshotRestoration` 讀回原 operation，包含舊版鍵。在與 `VoiceConfirmationService` 相同的 session 列鎖內核對權限、工作、動作、目標、intent、確認及收據，並以新世代與當次工具事件產生 proposal。回傳儲存列的實際到期時間。舊提案與尚未受理的舊確認失效，新提案仍須回讀及確認。

| Finding／驗收項                                                                | 原始碼依據與修改位置                                                                                                                                                                                                                         | 舊版重現與修正版結果                                                                                                                                                                                                      | 命令、版本與證據                                                                                                                                                                                               | 未驗項與限制                                                        |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| B，重驗更換 operation，或同一 callId 又取出原 proposal                         | `handlePrepareBooking`、`handlePrepareBookingChange`、`handlePrepareBookingCancellation`、`handlePrepareCustomerCase`、`handlePrepareRefund`、`handlePrepareCallback`，以及 `VoiceBookingRepository.createOrGetTaskIntent`、`createProposal` | `4e427d3f7` 選取 26 項，24 失敗、2 通過。修正 `d40e4b350` 後 26 項全過。六工具共八種 effect，過期後重新準備，新提案仍屬原 intent。第三代沿用同 operation，改人數後重做回讀。                                              | 專項加 `-t 'VA-R06 B'`，`b-more-before.log` 退出 1、`b-more-after.log` 退出 0。每次 92 項未選取。                                                                                                              | 關閉行程內傳輸觸發正式重連。另用 domain 層儲存替身測舊版鍵。        |
| B／D，跨通話、動作或目標錯置，受理與收據間的競態                               | `savePreparedProposal`、`findSessionById`、`listSessionIntents`、`findActiveSessionConfirmation`、`findOperationReceiptByExecutionRef`、`findReceiptByActionKey`                                                                             | `b2bde746f` 在已受理確認或 pending commit 仍回 ok，32 過、2 失敗。修正 `4ba6ce685` 後 34 過。其他拒絕含不同通話、租約、訂單、effect、漏列、歧義及過期快照。允許獨立新工作。                                               | 同上篩選，`b-edge-before.log` 退出 1、`b-edge-after.log` 退出 0。                                                                                                                                              | 行程內模擬儲存時序，未驗 PostgreSQL 鎖與回滾。                      |
| B，重送同一事件換 task 或斷線前已有收據                                        | `savePreparedProposal` 的首次 prepare 與重送檢查                                                                                                                                                                                             | `95c53abf4` 新增後 35 過、2 失敗。修正 `0ca69c99b` 後 37 過，碰撞時不留下第二筆 intent，相同事件不延展期限。                                                                                                              | 同上篩選，`replay-before.log` 退出 1、`replay-after.log` 退出 0。                                                                                                                                              | 不發送真實命令。                                                    |
| A、C、D、E 與 `voice_w7_provider_session_recovery_20261212_offline_regression` | `native-provider-recovery.ts`、`native-voice-route.ts`、原生 main、兩種 adapter、正式 API ports 與原測試目錄                                                                                                                                 | `0ca69c99b` 已保留 PBX 雙訊號、拒絕矛盾 effect、晚到收據保護、空白通話自行寫入快照及失權／掛斷／耗盡回歸。專項 129/129，含專項 20 檔 734/734，均零略過。原 94 與 699 項均包含在內。另跑共用 ports 11 檔 129/129，零略過。 | 上列指令與文末補充指令。單元、API／worker／測試型別、ESLint、Prettier、diff 及 trailers 均退出 0。工作樹 `.local/voice-w7-provider-recovery-20261212/` 下 `repair.results`、`repair-*.log`、`edge-ports.log`。 | 專項與 20 檔有重疊，不相加。無實際 HTTP、資料庫或電信驗證。         |
| `same_sha_review_ci_dev_merge`                                                 | PR #3968，Codex2                                                                                                                                                                                                                             | 待同一候選的受保護 CI、獨審及 dev 合併。                                                                                                                                                                                  | GitHub bus 依頭版 SHA 收證，需含原失敗分片。                                                                                                                                                                   | F4 真實通話、計費與部署均未執行，真實驗收留給 VCS-INTEGRATION-001。 |

### 共用 ports 與重跑範圍

僅改本分支一般 prepare。對 `0ca69c99b` 用 `git merge-tree --write-tree --name-only HEAD <sha>` 分別核對兩個候選，均退出 0。#3887 `1a34d986cd14f04be8a07c33290b2b7339d7c697` 的換車預查仍有各自的 `refs.createOp` 與 `refs.cancelOp`，沒有把兩個動作併成一般 prepare。#3972 `e1f4d3eb3745400ee197fba9992e03b9e16f6e72` 的 `readbackAddress` 仍優先採用司機看到的地址。證據為 `merge-check-*.log`。這是各別靜態合併檢查，未修改這兩個候選，也未驗證它們合併後的執行結果。

本輪使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4。原重跑方式的專項及 20 檔指令保持相同。另跑下列共用 ports 案例。當中 handoff 替身缺少快照讀取方法的警告來自既有單元案例。新增 B 使用正式工具處理與同一份 worker 快照，替代儲存、HTTP、授權輸入、訂單／退款外部服務與 OTP 傳輸。測試未啟動 listener、產品服務、Docker、資料庫或瀏覽器，沒有通話、真 provider 或實測收據。

```bash
timeout 280s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 \
 tests/unit/voice-llm-redesign-20261207/{voice-llm-redesign,r02-domain-ports-fixes,f05-f06-f08-f11-fixes,w7-dryrun-replay-precheck}.test.ts \
 tests/unit/voice-r03-{callback-recipient,history-order-auth}-20261210 \
 tests/unit/voice-w7-rebook-receipt-20261212 \
 tests/unit/uv-exec-020.test.ts tests/unit/voice-w7-sip-replay-prep/replay.test.ts \
 tests/unit/audit-voice-application-regression-20261018/voice-domain-tool-ports.test.ts
```

## PR #3968 掛斷與告知競態

退修依據是 DEV-3 的 `bcdce21c37f7ff5a9df3742662c7566e79cc7f62` 與本卡 `6b01bcf8b1c158be1df062b340cf198fc815a0f3`。以 `28079400b35fac9e3682d617eda5963b1680370c` 一般合併 dev `356be0da368dc9cbd4976072678a1a70659844c4`。本輪修正版為 `a1e81a963df6d08c3268e49f203d3909a6a7a23d`。只改 worker 的 `native-voice-route.ts`、本目錄回歸與紀錄，保留 A–E 的程式與原 PR 歷史。沒有修改共用 ports 或 DEV-3 原檔。

`StasisCallController.handleStasisEnd` 移除 carrier 後，`endCall` 等 ARI 清理才發出 `call.ended`。`PbxGateway` 要求 socket 關閉後即轉送此事件，對端回報 `media.closed` 可能更晚。`NativeVoiceCallBridgeSource` 接收兩個終止事件與 `call.rejected`。`attachNativeVoiceCallBridge.endSession` 只按非空 sessionId 清除 pending、音訊、綁定與 route，先解除登記再呼叫 `NativeVoiceCallRoute.close`，由既有 `NativeProviderRecovery.cancel` 清理計時器與未完成請求。沒有 sessionId 的拒絕訊號不會用 channelId 猜測通話。

正式 gateway 只接受控制器對同一通話驗過的單次 MEDIA_START、media.ready 與 ARI 掛接。先關 socket 時保留阻擋，等控制器移除 carrier 即可釋放該 ID。僅提供事件、沒有即時索引的來源保留終止 ID 至 bridge 關閉。關閉 bridge 時只移除自己的事件監聽。告知與授權查詢晚到時須仍是同一個 pending，有效通話恢復時沿用同一 route 與原重試預算，替代連線升至新世代，拒絕舊世代回呼。

### 本輪可重跑命令

沿用上方專項、20 檔、11 檔 ports、型別與靜態檢查。以下在本卡工作樹執行。DEV-3 案例只暫存於本目錄，校對 blob 後執行，隨即移除。重現舊版時在對應 SHA 執行相同命令，不重設進行中的工作樹。

```bash
(
  set -eu
  dir=tests/unit/voice-w7-provider-recovery-20261212
  name=notice-bridge-boundary.test.ts
  src=bcdce21c37f7ff5a9df3742662c7566e79cc7f62:tests/unit/voice-r03-natural-recording-consent-20261210/$name
  test ! -e "$dir/$name"
  trap 'rm -f -- "$dir/$name"' EXIT
  git show "$src" > "$dir/$name"
  test "$(git hash-object "$dir/$name")" = "$(git rev-parse "$src")"
  timeout 90s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 "$dir/$name" --reporter=verbose
)
timeout 140s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 tests/unit/voice-w7-provider-recovery-20261212 -t 'PBX opening|PBX terminal|PBX shutdown|PBX keeps concurrent|call.ended|call.rejected' --reporter=verbose
timeout 120s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 tests/unit/voice-r03-natural-recording-consent-20261210/dtmf-first-answer.test.ts
timeout 120s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 tests/unit/audit-voice-application-regression-20261018/qualified-readback-composition.test.ts
```

本機使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4。因共用依賴連結指向已移除的工作樹，本輪只在指定工作樹連結既有 pnpm 套件，再建置 contracts 與 control-plane-auth。證據位於主工作區 `.local/voice-w7-provider-recovery-20261212/bridge-6b01bcf8b1/`，命令及退出碼見 `checks.sh`、`*.commands`、`*.results`。測試以行程內 ARI、admission、音訊和 provider 傳輸、HTTP 回應與時鐘替身驅動正式控制器、gateway、gate、bridge 與 adapter。本卡延遲告知 Promise，DEV-3 另經正式錄音告知及 DTMF，延遲 API 回覆。沒有由測試呼叫重連或增設故障入口。

| Finding／驗收項                                                         | 依據與修正                                                                                 | 舊版重現與修正版結果                                                                                                                                                                        | 證據與限制                                                                                                                        |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 告知未結束，已掛斷但 API 仍回 AI、active                                | DEV-3 原 blob `95b699565015ee9a207ea85962f750df03d550cd`，`finishAttach` 核對 pending 身分 | `6b01bcf8b` 的 socket close outstanding 多建 1 次，6 過、1 敗，退出 1。修正後 7/7，退出 0                                                                                                   | `before-notice.log`、`tests-notice.log`                                                                                           |
| 反向關閉、重複 ready、拒絕、舊回呼與計時器                              | `recovery.test.ts` 的正式 PBX 案例與事件替身，`endSession`、`close`                        | `527b5a778` 選取 10 項，9 敗、正常通話 1 過，退出 1。`1078bee78` 10 項全過，退出 0。兩次均未選 129 項。兩種關閉順序各在掛斷後建立 0 次、重連 0 次，正常通話只建立 1 次                      | `bridge-before.log`、`bridge-after.log`。包含同一事件重複發出、無 sessionId、取消進行中的收據讀取、保留外部監聽                   |
| StasisEnd 到 call.ended 之間，ARI 清理尚未完成                          | `carrierAttached` 用 `getHandoffCarrierChannel` 複查即時索引，涵蓋 gate 與重試             | `40d5ea9a5` 的 `-t 'during teardown\|PBX keeps concurrent'` 有 2 敗、1 過、139 未選，退出 1。告知結束會建立 1 次，退避到期會開第 2 條連線。`a1e81a963` 合併選取 13 項全過、129 未選，退出 0 | `teardown-before.log`、`teardown-after.log`。另一通話維持原連線                                                                   |
| A–E 與 `voice_w7_provider_session_recovery_20261212_offline_regression` | 本目錄、DTMF、既有合併套件與 ports                                                         | `a1e81a963` 專項 142/142（含 B 37 項）、20 檔含專項 747/747、另 11 檔 ports 129/129、DTMF 23/23，無略過。worker、API、測試型別，以及 ESLint、Prettier、diff、trailers 均退出 0              | `tests-*.log`、`types.results`、`static.results`。含快照失敗、回退、跨代音訊與收據、重試耗盡。另有下列 audit 失敗，整體驗收未結案 |
| `same_sha_review_ci_dev_merge`                                          | PR #3968，Codex2                                                                           | 舊版 CI 通過，整合分片 4/4 失敗。新版本仍須同 SHA 受保護 CI、獨審與 dev 合併                                                                                                                | 本輪只推工作錨點。待合併後再通知 DEV-3 同步重驗。未執行服務、資料庫、瀏覽器、部署或計費，真實 F4 留給 VCS-INTEGRATION-001         |

### 整合分片 4/4 第 9 步仍有三項失敗

舊版 `6b01bcf8b` 的 [CI 49458326533](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49458326533) 第一次執行已通過。同期 [integration 49458326486，job 152375586512](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49458326486/job/152375586512#step:9:1) 查詢時整體仍在執行。第 4/4 分片第 9 步已退出 1，4864 過、3 敗、39 略過。三項失敗都在 `qualified-readback-composition.test.ts` 第 584、695、847 行的 `prepare_booking`，預期 `ok`，得到 `rejected`。原 VA-R06 B 的 operation 斷言未出現在這三項。兩個 run 的紀錄見 `run-49458326533.json`、`run-49458326486.json` 與 `old-shard4-errors.txt`。

上述 audit 單檔命令在 `6b01bcf8b` 與 `a1e81a963` 都是 7 過、3 敗，無略過，退出 1（`before-audit.log`、`tests-audit.log`）。另用 Vitest setup 觀察原 `VoiceBookingRepository.createOrGetTaskIntent` 入參與回傳值，不重寫方法或回應，三次都確認 session 相符，但回傳 taskRef 等於輸入 action，operationRef 等於輸入 taskRef，action 等於輸入 operationRef（`observe.sh`、`audit-observe.log`，退出 1）。

- `apps/api/src/modules/voice-booking/voice-booking.repository.ts` 的 `createOrGetTaskIntent` 第 1385–1404 行依序送出 session、action、task、operation、effect、目標類型、目標參照、status。`mapIntentRow` 依欄名回傳，V0147 以 session 與 operation 去重。
- `tests/unit/audit-voice-application-regression-20261018/qualified-readback-composition.test.ts` 第 162–181 行的資料庫替身依 session、task、operation、action 取值，以第三個參數去重並固定 status。正式 `VoiceDomainToolPorts.savePreparedProposal.matchesIntent` 正確拒絕錯置的資料。
- 此檔在本輪寫入範圍外。待協調後只修正替身的入參對應、去重及狀態，保留原斷言、正式核對及 REBOOK 邏輯，再重跑單檔、既有套件與整合分片。

## PR #3968 整合分片 4/4 的回讀回歸

本次從工作錨點 `a014c45b0bf50203c6970baab76cae28f182152b` 一般合併 dev `f81248dd0cbf3eb47eb904fb89e896fe474b88e2`。合併後重現版本為 `5b164139d1d6c1004c227e584edd5a9046638bb1`，替身修正版為 `f77acf47c19613875fc3c919580d82466a03ebdf`。本輪保留 #3972 的地址回讀、前述橋接與 A–E 修正。未改正式 ports、REBOOK 或 DEV-3。原十案自 `describe` 起的內容雜湊完全相同。

2026-12-15 10:25 UTC 查詢錨點的 [CI 49507364097](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49507364097) 有 11 項通過、4 項略過，Product smoke acceptance 和 Voice audio D1 排隊。[整合 49507364120](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49507364120) 的 candidate 通過、10 項略過，changes 與 Repo classification 排隊。查詢時兩者均無最終結論，未重送。

### 三案失敗的修正與隔離驗證

`qualified-readback-composition.test.ts` 的 `harness` 僅更改 `INSERT INTO voice.intent` 資料庫替身。依 `VoiceBookingRepository.createOrGetTaskIntent` 傳入的 session、action、task、operation、effect、目標類型、目標參照與 status 還原資料列，依 V0147 的 `uq_voice_intent_session_operation_ref` 限定同一通話與非空 operation。狀態直接取第八個參數。保留 `mapIntentRow` 與 `VoiceDomainToolPorts.savePreparedProposal` 的 `matchesIntent` 檢查。

下列指令從根目錄重跑。第一個指令單獨執行原十案。第二個指令只在記憶體內對同一測試模組加一案，經正式 repository 與同一替身跑並行重試、循序重送、不同通話同 operation、同一 task 不同 operation 和目標欄位。這些是行程內模擬，沒有驗證 PostgreSQL 的鎖或交易隔離。

```bash
timeout 120s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 tests/unit/audit-voice-application-regression-20261018/qualified-readback-composition.test.ts --reporter=verbose
timeout 120s node --input-type=module <<'JS'
import { startVitest } from "vitest/node";
const file = "tests/unit/audit-voice-application-regression-20261018/qualified-readback-composition.test.ts";
const probe = `
it("checks intent identity across sessions and concurrent retries", async () => {
  const { repository } = await harness();
  const create = { voiceSessionId: SESSION_ID, action: "create_owned_order",
    taskRef: "task", operationRef: "op", effect: "create_booking" };
  const other = { ...create, voiceSessionId: "33333333-3333-4333-8333-333333333333" };
  const change = { ...create, operationRef: "op2", action: "change_booking",
    effect: "change_booking", targetResourceType: "order", targetResourceRef: "order-1" };
  const [a, retry, b, c] = await Promise.all(
    [create, create, other, change].map(input => repository.createOrGetTaskIntent(input))
  );
  expect.soft(a).toMatchObject({ ...create, status: "drafting", targetResourceType: null, targetResourceRef: null });
  expect.soft(retry).toEqual(a);
  expect.soft(b).toMatchObject({ ...other, status: "drafting" });
  expect.soft(c).toMatchObject({ ...change, status: "collecting" });
  expect.soft(new Set([a.intentId, b.intentId, c.intentId]).size).toBe(3);
  expect.soft(await repository.createOrGetTaskIntent(create)).toEqual(a);
  expect.soft(await repository.listSessionIntents(SESSION_ID)).toHaveLength(2);
  expect.soft(await repository.listSessionIntents(other.voiceSessionId)).toEqual([b]);
});
`;
const ctx = await startVitest("test", [file], {
  watch: false, maxWorkers: 1, testTimeout: 20000, reporters: ["verbose"]
}, { plugins: [{name: "intent-probe", enforce: "pre", transform(code, id) {
  if (id.endsWith(file)) return code + "\n" + probe;
}}] });
await ctx.close();
JS
```

本輪沿用前述專項、20 檔、11 檔 ports、DEV-3 原 blob、DTMF、型別、ESLint、Prettier、diff 與提交檢查。另跑下列兩項。使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4。主工作區 `.local/voice-w7-provider-recovery-20261212/readback-a014c45b0b/` 保存 `merge.sha`、`scope.log`、`anchor-checks.json`、`*.commands`、`*.results` 及下列日誌。

```bash
timeout 140s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 tests/unit/voice-w7-provider-recovery-20261212 -t 'PBX opening|PBX terminal|PBX shutdown|PBX keeps concurrent|call.ended|call.rejected|VA-R06 B' --reporter=verbose
timeout 150s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts
```

| Finding／驗收項                                                  | 依據與修改位置                                         | 重現與修正結果                                                                                                                                                   | 證據及限制                                                                                                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原第 584、695、847 行的 `prepare_booking` 回 `rejected`          | 回讀組裝的 intent 替身及正式 `matchesIntent`           | `5b164139d` 7 過、3 敗，退出 1。修正版原十案 10/10，退出 0。涵蓋確認回讀、行李與特殊需求、HTTP 用戶端至 controller 的行程內組裝。                                | `before.log`、`after.log`、`tests-audit.log`，零略過                                                                                              |
| 不同通話共用同一 intent、狀態錯誤                                | `createOrGetTaskIntent`、`listSessionIntents` 與 V0147 | 舊版三個鍵僅一筆，建單狀態為 collecting。加測後共 7 過、4 敗，退出 1。修正版三個鍵三筆，重送維持原 ID，建單 drafting、改單 collecting，11/11 通過，退出 0。      | `probe-before.log`、`probe-after.log`，零略過。含原十案                                                                                           |
| 掛斷與正常接通、VA-R06 B、GEO                                    | `recovery.test.ts`、DEV-3 告知、DTMF 及 #3972          | 兩種掛斷順序均零連線、零重連，正常一條。PBX 13 項與 B 37 項全過，篩選時 92 項未選。DEV-3 7/7、DTMF 23/23、GEO 16/16，均退出 0。                                  | `fix-boundaries.log`、`tests-notice.log`、`tests-dtmf.log`、`fix-geo.log`。選取的 50 項包含於專項                                                 |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 上述修正版、A–E 及既有合併套件                         | 專項 142/142、含專項 20 檔 747/747、另 11 檔 ports 129/129，零略過。API、worker、專項及回讀測試型別、ESLint、Prettier、diff、31 筆非合併提交 trailers 均退出 0。 | `tests-*.log`、`types.results`、`fix-typing.results`、`static.results`。既有 ports 測試的 handoff 替身缺少快照讀取方法，仍有相同警告              |
| `same_sha_review_ci_dev_merge`                                   | PR #3968，Codex2                                       | 以最終推送的分支與 SHA 對照新 CI。須查整合分片 4/4 第九步、四片報告內原十案與專項實跑數、全部必要 CI、同 SHA 獨審及受保護 dev 合併。                             | 候選 SHA、最終重跑結果與 run ID 隨原任務記錄。合併後交錄音 DEV-3 同步重驗。未開服務、連真 provider、撥號、部署或計費，F4 留給 VCS-INTEGRATION-001 |

## PR #3968 重驗資料、撤回排隊與同類新工作

Codex2 對候選 `2c2b06e42d66ea8cdd9d33de4259c72ea054d10b` 的獨審退修，generation `2e1e1b15343b423aa7883663a3fe30b0`。前一候選 `ec9058436ff4e06ff60fb36d3fce3fcbdccdbc8f` 的 A–E 原案例仍列入回歸。舊候選兩個 CI run 49520074667、49520074565 已成功，未取得同版獨審通過。新候選 SHA 與 PR head 隨原任務 handoff 記錄。

依[對話契約 §2、§4、§8.1、§9.2](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 及 [VA-R06、VA-H05](../../fixtures/voice-customer-service/cases-86.json)，先在 `57703f4aef478788f072ef12b269b2fb2a903df5` 只加測試，產品與舊候選相同。下方第一個命令選取 25 項，19 敗、6 過、134 未選，退出 1（`repro.log`）。三組案例首次全過的工作錨點為 `959ba9711c6050b9392ae16a15ff975255cb3bc6`。

| 觸發條件                                  | 正式依據與修正邊界                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 重現與窄範圍結果                                                                                                                                                                                                                                                                                                |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F，第二代不知道待重驗行程                 | `VoiceDomainToolPorts.handleGetOperationStatus` 經 `readSessionTasks` 取得同通話快照，按 activeProposalRef 讀 `VoiceBookingRepository.findProposalByRef`。只有第二代起、同時具 session_execute 與 order_read_bound、仍為 AI 控制且無收據的草稿，才經 `readDraftPreparation` 核對 intent、task、operation、effect、資源授權。`publicPreparation` 從 proposal 的 locationEvidenceRefs、timing、passengerCount 等挑選公開輸入。API 與 `NativeTasks.reconcile` 各用一次嚴格的工具 schema。 | 兩個不同上下車點與人數的案例及改為只讀實收事件的 B 八例，舊版都缺 revalidation。修正後第二代只從 `dialogue_restored` 取 name 和 args，沿用 task、intent 與 operation，換 proposal，不繼承確認。六種 prepare、跨通話、錯誤動作、收據、唯讀、惡意欄位等，`68921050b` 選取 56 過，退出 0（`draft-boundary.log`）。 |
| VA-H05，正式撤回成功後仍為 connecting     | `VoiceHandoffToolPorts.executeHandoffTool`、`VoiceHandoffService.enqueueWaitingHandoff/cancelHandoff` 及 `VoiceSessionRepository.casUpdateSessionControl` 保留原媒體。`NativeProviderRecovery` 分開記錄初始 admitted、lease 0 與後續 session 版本，要求原 PBX 雙訊號綁定仍有效。`recordToolResult` 核對取消回應、排隊參照與版本，撤銷舊確認。只接受同綁定、更新版本的 collecting/active。                                                                                              | 舊版未斷線與已恢復兩種情況各有一次查詢未達 API、一次立即斷線少一條連線。修正後可查詢、改單、寫快照及恢復。等候、未取消、未掛接、接手、撤權、換租約、過舊版本及已見 active 後回退仍拒絕。`a09c976b1` 選取 37 過，退出 0（`cancel-boundary.log`）。                                                               |
| 省略 task_ref，另一張訂單同類操作被擋     | `NativeTasks.rejection` 以 `preparationTarget` 比對，下單用行程與時間，改單、取消及退款用原訂單，案件用目標案件或關聯訂單，回撥用聯絡參照。收據資源可能是退款編號，另由原 intent 取得仍獲授權的 target_booking_ref。無法判別不同目標時保留重送防護。                                                                                                                                                                                                                                   | 舊版首代取消、退款、改單與恢復後已有收據的取消、退款共五敗。修正後兩個目標由 API 配置不同 task 和 operation，重送原工作未達 API，未授權新目標仍由 API 拒絕。                                                                                                                                                    |
| 換代後重新使用呼叫 ID，或先從查詢認識收據 | `NativeVoiceCallRoute.enqueueToolProposal` 只對已確認快照寫入、較新世代、同種類且目標不同的無參照新工作放行重用的 ID。同代重複、懸而未決的呼叫、舊回覆與原目標均保留防護。一般 prepare 在沒有 task_ref 時以 `newTaskSeed` 區隔新一代的工具事件。                                                                                                                                                                                                                                       | `c9c7edfd3` 目標測試 9 敗（`target-before.log`）。`75af6082e` 仍有 2 敗、28 過。只改編號的 `ab74f4c8b` 仍有 2 敗、68 過，兩案均在 route 收到空輸出（`target-match.log`、`target-after.log`，以上退出 1）。`959ba9711` 含原 provider turn 回歸選取 78 過，退出 0（`target-route.log`）。                         |

### 本輪重跑與限制

從本分支根目錄依上述指令建置兩個依賴。各窄測命令依次對應重現、F、VA-H05、目標比對及重用 ID。測試沿用正式 route 與 provider adapter，在行程內關閉原傳輸，由產品啟動恢復。`domain` 走正式工具處理，以記憶體替代 repository、HTTP、外部訂單、付款與驗證服務。`queueOnAdmittedLeg` 使用正式工具、服務與 `VoiceHandoffQueueService` 的記憶體模式，替代 session CAS 與儲存 IO。未測真實 PG、加密儲存、電信或 provider，沒有新增故障入口。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 140s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 "$dir" -t 'VA-R06 F|VA-H05|distinct targets|VA-R06 B (resumes|revalidates)' --reporter=verbose
timeout 140s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 "$dir" -t 'VA-R06 F|VA-R06 B|restores a ready' --reporter=verbose
timeout 140s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 "$dir" -t 'VA-H05|VA-R06 A|handoff|admission|lease|control_owner|connecting' --reporter=verbose
timeout 140s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 "$dir" -t 'distinct targets' --reporter=verbose
timeout 160s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 "$dir" tests/unit/voice-w7-provider-turn-20261212 -t 'distinct targets|VA-R06 D|VA-R06 F|VA-R06 B|reconnect|detaches a hung' --reporter=verbose
timeout 180s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 tests/unit/voice-customer-service/{handoff,query}.test.ts tests/unit/audit-voice-application-wiring-20261003/handoff-service-cancellation.test.ts
```

本機使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4 與 Prettier 3.8.2。證據在主工作區 `.local/voice-w7-provider-recovery-20261212/rework-2c2b06e42d/`，命令與退出碼見 `commands.log`、`results.log`。34 檔沿用上述 20 檔、11 檔 ports、回讀、DTMF 和 GEO 的測試路徑合併執行，使用 `timeout 480s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`。相關型別、格式與提交檢查見上方重跑方式。

### 回讀能力缺失時的轉接回歸

`959ba9711` 的專項 185/185、另三檔轉接與查詢 20/20，退出 0（`fix-focused.log`、`fix-related.log`）。擴大回歸 34 檔 967 過、1 敗、0 略，退出 1（`fix-combined.log`）。`main-confirmation-readback-wiring.test.ts:1540` 的非交易轉接應收到 ok，實得 undefined。該案例的 API 替身只回簡短成功訊息及 providerCallId。`recordToolResult` 將恢復用的關聯核對套在 request_handoff，提前關閉了原通話。

`f6331fff763659a95c6afbdb804acb9e12c9cf83` 允許轉送簡短的排隊回覆。只有可核對的請求才記錄排隊參照，請求本身不能恢復業務。撤回時仍須核對對應工具、executionRef、handoff_ref、取消狀態與原租約。加測三種不一致的取消回應，即使 session 已變成 collecting 也必須停止。沒有更動原回讀套件或降低斷言。下列測試共 197 過、0 敗、0 略，退出 0（`ack.log`）。

```bash
timeout 180s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 tests/unit/voice-w7-provider-recovery-20261212 tests/unit/voice-confirmation-readback-wiring-20261209/main-confirmation-readback-wiring.test.ts --reporter=verbose
```

| 驗收項                                                           | 本輪結果及證據                                                                                                                                                                                                                                                                                                                             | 邊界                                                                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | `f6331fff7` 34 檔 971 過、0 敗、0 略，退出 0。依路徑、完整案名與次數比對原 925 例，全部保留。新增 F 17 例、VA-H05 17 例及 distinct targets 12 例。含恢復 188 例（其中 B 37 例）與回讀 10 例。見 `ack-combined.log`、`ack-combined.json`、`ack-verified.log` 與同目錄 `verify.py`。                                                         | 既有 handoff 替身缺少快照讀取方法的警告仍在。報告的合成對話與儲存測試不代表實際通話或交易。                         |
| 掛斷、回讀與靜態檢查                                             | 上方 DEV-3 原 blob 7/7、含原十例的並行重試 probe 11/11，無略過。worker、API、專項及回讀型別、ESLint、Prettier、diff、42 筆 trailers 皆退出 0。見 `ack-notice.log`、`ack-audit-probe.log`、`ack-worker.log`、`ack-test.log`、`fix-api.log`、`fix-audit-types.log`、`fix-lint.log`、`ack-prettier.log`、`ack-diff.log`、`ack-trailers.log`。 | API 型別檢查跨最後一次 worker 與測試修正，API 檔案未變。最終提交僅更新本紀錄，候選重跑結果與 SHA 見 handoff。       |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 等待 Codex2 同 SHA 獨審、新版受保護 CI 及 dev 合併。                                                                                                                                                                                                                                                                              | 未啟動產品或測試服務、DB、Docker 或瀏覽器，未撥號、連真 provider、部署或計費。F4 真實驗收留給 VCS-INTEGRATION-001。 |

## PR #3968 未綁單草稿、呼叫 ID 重用與退款原訂單

Codex2 對 `85f0fb35427c7984cda9728e5da6b68c228cc567` 的獨審退修，generation `8c261d34b39d45ce863b644d15f450e6`。沿用 [VA-R06](../../fixtures/voice-customer-service/cases-86.json) 第 8178–8204 行與[對話契約](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) §1、§2、§4、§6.4、§9.2。前輪的兩趟行程、轉接撤回和不同訂單直接準備仍在回歸範圍。以下 G、H、I 是本輪 `recovery.test.ts` 的案名。最後的程式與測試版本為 `7d6fef2e104ebe2191f2697c9e014a8f53b48848`，更新本紀錄後以原任務 handoff 的完整 SHA 為候選。

| 觸發情境                                                      | 正式路徑與修改                                                                                                                                                                                                                                                                                                                                                                                                                  | 舊版重現與修正結果                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G，過期待確認的建單工作宣告 order，尚未綁單                   | 整合案例 `w7-r03-handoff-recovery.integration.test.ts` 第 2012–2019 行、V0086 與 V0147、`VoiceBookingRepository.createOrGetTaskIntent` 保留既有類型。僅在建單的 `savePreparedProposal.matchesIntent` 與 `readDraftPreparation` 共用 `isUnboundBooking`，要求 boundOrderId 和 targetResourceRef 皆空，類型只能為空或 order。                                                                                                     | `84c06a4d5` 選 7 例，3 敗、4 過，退出 1。空類型可回讀，order 回 rejected。另有錯誤類型與已指定目標仍取得行程。修正 `cd7295bb1` 選 61 過，退出 0。原 proposal 失效，新版沿用 intent、task、operation，經正式 presentProposalConfirmation 只回讀第二版。錯類、已綁定、已受理及跨通話仍拒絕。見 `g-{before,after}.log`。 |
| H，新 response 沿用舊 OpenAI call_id，明帶伺服器發的 task_ref | `NativeVoiceCallRoute.enqueueToolProposal` 仍要求目前連線、回應、較新世代及先前成功寫入的 prepare。`NativeTasks.reconcile` 確認權威重驗資料，`canReusePrepareId` 僅對仍未受理的同一草稿、相同目標放行明確重驗。新 proposal 不繼承舊資格。省略 task_ref 仍要求可辨識的不同新目標。                                                                                                                                               | `357af0038` 選 6 例，1 敗、5 過，退出 1。resumed/one 無回覆，resumed/two 正常。`08b64b59d` 選 91 過，退出 0。只依實收重驗資料回一次結果，原 operation 換新 proposal 並重新回讀。舊線、錯回應、同代重送、缺證明、錯目標、尚未完成及已受理仍隔離。見 `h-{before,after}.log`。                                           |
| I，先查到已完成的自動退款或送審收據                           | `VoiceConfirmationService.respondToProposalConfirmation` 將 proposal 設為 consumed，`executeConfirmedProposalEffect` 經 `bindIntentResource` 寫入退款或案件編號。`handleGetOperationStatus` 經 `refundTarget` 按同一 session、intent、operation 找唯一已消耗 proposal，核對收據、task、effect、payload 與 resourceRefs，再查訂單讀權和有效 refund_access。resource_ref 保留結果 ID，target_booking_ref 僅表示仍獲授權的原訂單。 | `481d3530f` 選 37 例，12 敗、25 過，退出 1。首代及替代連線都拒絕第二張訂單，另有結果 ID 撞名時錯認原訂單。`f887dee36` 選 77 過，退出 0。重送同張訂單未到 API，另一張只新建草稿，兩種 effect 都只執行一次。缺失、重複、關聯矛盾或失權時不提供目標。見 `i-{before,after}.log`。                                         |
| I 延伸，查收據並準備第二張訂單後再次斷線                      | `NativeTasks.record` 記下首次透過查詢認識的收據，`merge` 在下一次正常寫入一併保存。讀取本身不推進輸入，`beginRecovery` 仍拒絕遺失已知 operation 的快照。                                                                                                                                                                                                                                                                        | `f887dee36` 的記憶體探針 4 敗，`7c08a6fd9` 固定測試 4 敗、8 過，皆退出 1。先前只寫入新工作，下一次恢復因此停止。`7d6fef2e1` 專項 213 過，退出 0，兩種收據都能和第二張訂單的重驗資料一同恢復。見 `next-drop-{before,repro,after}.log`。                                                                                |

### 重現與證據

主工作區 `.local/voice-w7-provider-recovery-20261212/rework-85f0fb3542/` 的 `commands.log` 和 `results.log` 記錄命令、版本與退出碼。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。先依本文開頭建置兩個依賴。窄測只統計選取案例，其餘未選。舊版對照在候選工作樹用 Vitest 前置 transform 讀出舊產品原始碼，全程保留工作樹版本。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 140s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 "$dir" -t 'VA-R06 [GHI]' --reporter=verbose
timeout 140s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 "$dir" --reporter=verbose
timeout 140s node --input-type=module <<'JS'
import { execFileSync } from "node:child_process";
import { startVitest } from "vitest/node";
const old = "85f0fb35427c7984cda9728e5da6b68c228cc567";
const changes = execFileSync("git", ["diff","--name-only",old,"HEAD","--","apps"],{encoding:"utf8"}).trim().split("\n");
const seen = new Set();
const ctx = await startVitest("test", ["tests/unit/voice-w7-provider-recovery-20261212"], {
  watch:false, maxWorkers:1, testTimeout:20000, reporters:["verbose"], testNamePattern:/VA-R06 [GHI]/
}, {plugins:[{name:"before", enforce:"pre",transform(_code,id){
  const path=changes.find(f=>id.endsWith("/"+f));
  if(!path) return;
  seen.add(path);
  return execFileSync("git",["show",old+":"+path],{encoding:"utf8"});
}}]});
await ctx.close();
console.log("Compared",old,[...seen]);
if (seen.size !== 3) throw Error("Incomplete substitution");
JS
```

`old-product.log` 用同一組最終測試替換三個產品模組為舊候選，G、H、I 合計 16 敗、9 過、188 未選，退出 1。修正後 25 例全過。行程內 Wire 只關閉傳輸，由正式 route 進行恢復。沿用 HTTP、PBX、時鐘、資料庫 IO 和外部能力替身。退款經正式 prepare、present、respond、effect 及 `VoiceBookingRepository.findOperationReceiptByExecutionRef` 的列映射。播放完成、語音證據、付款、案件、資源連結與查詢回傳資料均為模擬。沒有驗證 PostgreSQL 查詢執行或交易鎖，也沒有執行實際退款、撥號或付費通話。

| 驗收項                                                           | 程式版結果與重跑方式                                                                                                                                                                                                                                                 | 交付邊界                                                                                                   |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | `7d6fef2e1` 沿用前輪 34 檔與另 3 檔命令，分別 996/996 和 20/20，均退出 0，無失敗或略過。`verify.py` 比對檔案、完整案名與次數，原 971 全保留，新增 G 7、H 6、I 12。含專項 213 與回讀 10。見 `final-combined.{log,json}`、`final-verify.log`、`final-related.log`。    | 既有 handoff 替身仍有缺少快照方法的警告。合併後交錄音 DEV-3 同步重驗。                                     |
| 原回歸與靜態檢查                                                 | 上述 DEV-3 原 blob 7/7、回讀並行探針 11/11，皆退出 0 且無略過，見 `notice.log`、`audit-probe.log`。worker、測試型別及 ESLint 退出 0，見 `final-{worker,test-types,lint}.log`。API 與回讀型別在 `f887dee36` 通過，此後兩處程式未改，見 `api.log`、`audit-types.log`。 | 最後提交只更新本紀錄。候選以 `candidate-*` 日誌及 handoff 記錄重跑、格式、差異、trailers 與 PR head 核對。 |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 待 Codex2 同 SHA 獨審、受保護 CI 和 dev 合併。舊 SHA 的 49582962149、49582962645 查詢時仍排隊。                                                                                                                                                             | 未開啟服務、瀏覽器、DB 或 Docker，未連真實 provider、部署或計費。F4 實測留給 VCS-INTEGRATION-001。         |

## PR #3968 回撥取代排隊與暫存草稿

Codex2 對 `2aa43411703f28c5eb557e9e956c85d5fddb1b4f` 的獨審退修，generation `77b5a191b5934e6381c487428826940f`。上一輪 `85f0fb35427c7984cda9728e5da6b68c228cc567` 的 G–I 及直接撤回案例保留。本輪依[對話契約 §8.1、§8.4、§9.2](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 及 [VA-H05、VA-H11、VA-R06](../../fixtures/voice-customer-service/cases-86.json) 驗證排隊期間的回撥。產品與測試版為 `a320030ad6589e742a83c8f5e8b84cbb33f2f701`，最後候選 SHA 見 handoff。

| 觸發條件                                            | 原始碼依據與修正位置                                                                                                                                                                                                                                                                                                                                                                                                                                       | 重現、修正與核對                                                                                                                                                                                                                                                                    |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| J，原 PBX 已掛接，回撥成功取代排隊後仍為 connecting | `VoiceDomainToolPorts.executeConfirmedProposalEffect` 在確認交易中執行 `VoiceHandoffService.cancelHandoff`、建立回撥、綁定 intent。V0086 的原媒體狀態可維持 connecting。`NativeProviderRecovery.recordToolResult` 比對同一請求的排隊、準備時指明的排隊及成功收據的 replaced_handoff_ref，核對 proposal、執行關聯、effect、operation 及 callback_ref。讀取快照時 `verifySession` 要求同一通話、scope、route、lease、AI 控制及更高版本的 collecting/active。 | `26de62572` 查詢未到 API，斷線只見原連線。改為 active 時查詢可用。`37cb57e7b` 兩種媒體皆可查詢及恢復，連同直接撤回等 22 過，退出 0。收據缺漏、錯誤排隊、錯操作、未撤回、接手、版本或媒體回退、失權與寫入失敗仍停止。見 `jk-before.log`、`j-after.log`、`pending-after.log`。        |
| K，回撥已提交，原訂單仍待確認                       | `NativeVoiceCallRoute.enqueueToolProposal` 由 `recordToolResult` 決定何時寫入。取代成功才經 `persistTask` 的授權讀取、resolveInput CAS 與快照回執核對。`NativeTasks.finishWait/merge` 一併保存收據及既有工作。`checkOperation` 重查原 operation 並核對 callback 資源。                                                                                                                                                                                     | `26de62572` 在 active 媒體建立第二條連線後，只有訂單快照，未查收據即關閉。修正後只查原兩筆 operation，依實收資料重驗訂單，第三代仍是同一張訂單草稿和一筆已完成回撥。單獨回撥也能建立首份快照。漏掉任一已保存工作或回撥 ID 矛盾仍拒絕。見 `repeated-drop.log`、`pending-after.log`。 |
| K，未提交預覽後直接撤回排隊，再準備改單             | 排隊時暫存回撥和先前綁定。撤回時撤銷舊確認，僅移除這次等候新增且未受理的草稿。若原本已有工作，保留原綁定供重驗。此處只撤銷 worker 的預覽資格，不改寫後端 intent。重查該預覽仍為草稿時不再加入恢復清單，若收據已出現則照常對帳。                                                                                                                                                                                                                            | `26de62572` 有預覽會終止，省略時可重驗改單。`debc7edf8` 的 57 例皆過。追加撤回後查詢預覽的情境，`55b330c6b` 1 敗、12 過，退出 1。`c0c0fd8a7` 60 過，退出 0。含改寫預覽、舊確認拒絕及對帳時版本回退。見 `k-after.log`、`lookup-{before,after}.log`。                                 |
| J、K 延伸，排隊中另約回撥，或回覆僅有 pending       | 未取代的回撥不開放恢復。若稍後直接撤回等候，將未寫入的成功或待對帳 operation 一併保存。保持 `beginRecovery` 對已知工作完整性的檢查。                                                                                                                                                                                                                                                                                                                       | `47a507e31` 擴測 3 敗、26 過，退出 1，含未提交預覽、另約後撤回及矛盾失敗收據。`debc7edf8` 修正。另將已提交回撥的 HTTP 回應延後，`0095791f2` 1 敗、2 過，退出 1。`a320030ad` 58 過，退出 0，待對帳的回撥仍只建立一次。見 `boundaries-before.log`、`pending-{before,after}.log`。     |

### 探針與重跑方式

主工作區 `.local/voice-w7-provider-recovery-20261212/rework-2aa4341170/` 的 `commands.log` 記錄檢查起始 SHA 及參數，`results.log` 記錄結束時 SHA 和退出碼。工具為 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。窄測未選例另跑完整回歸。

- Codex2 探針來源為主工作區 `.orchestrator/logs/20261215T162828600623Z-codex-codex2-187ecc.log` 第 75 行。原候選用 `review.mjs` 重現 4 敗、2 過、213 未選，退出 1。固定測試 `26de62572` 得到相同結果。正式 route 只接收行程內傳輸關閉，透過 OpenAI metadata、唯一決定和相符的 response.done 驅動確認。實際執行回讀完成登記、確認、撤回、回撥與收據映射。外部 HTTP、SQL、授權、OTP、PBX、語音、播放和計時器由行程內替身提供。
- 在新增相同 import 的測試上直接疊加探針會載入失敗，`reviewer-after.log` 退出 1，未執行案例。改以記憶體 transform 載入舊測試後，在 `debc7edf8` 觀察到原單向同步仍有 2 敗、4 過。快照 CAS 把 HTTP 端的版本推至 8，回撥 SQL 替身在 get_operation_status 後把舊版本 7 蓋回去。此時兩筆工作均已寫入並查詢，最後版本檢查正確拒絕。僅在呼叫 ports 前補 `Object.assign(h.session, b.session)`，同組 6 過，退出 0。見 `review-versions.mjs`、`review-synced.mjs` 及 `reviewer-{versions,synced}.log`。固定測試雙向同步，另有明確的回退負例。
- 以最終 34 例換回舊版兩個 worker 模組，27 敗、7 過、213 未選，退出 1，見 `old-product.log`。在本文開頭的依賴建置後執行以下命令。舊版對照沿用上一節的 transform，將 old 設為 `2aa43411703f28c5eb557e9e956c85d5fddb1b4f`、篩選改為 `/VA-R06 [JK]/`、要求載入 2 個模組。完整範圍同前輪 34 檔加另 3 檔，清單見 `candidate-{combined,related}.txt`。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
e=/home/lupin/workspace/drts-fleet-platform/.local/voice-w7-provider-recovery-20261212/rework-2aa4341170
timeout 180s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 "$dir" -t 'VA-R06 [JK]|VA-H05|pending|handoff-wait callback' --reporter=verbose
timeout 180s node --input-type=module < "$e/old.mjs"
timeout 480s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 $(cat "$e/candidate-combined.txt")
timeout 180s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 $(cat "$e/candidate-related.txt")
```

| 驗收項                                                           | 執行結果與證據                                                                                                                                                                                                                                                                                                                                                                      | 尚未驗證                                                                                                                            |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | `a320030ad` 的 `combined.{log,json}` 為 34 檔 1030 過，含恢復 247 與回讀 10。`verify.py` 依檔名、完整案名、次數核對 996 舊案全保留，新增 J 20、K 14。另 3 檔 20 過，見 `related.log`。均退出 0，零失敗、零略過。                                                                                                                                                                    | 既有轉接替身仍有缺快照方法的警告。未驗 PostgreSQL 的實際鎖、回滾及跨服務交易。                                                      |
| 原回歸與靜態檢查                                                 | DEV-3 告知原 blob 在記憶體載入，7/7。回讀並行探針含原十例共 11/11，皆退出 0，無略過。專項型別首跑因清理函式回傳 VitestUtils 退出 2，`55b330c6b` 改為 void。`a320030ad` 的 worker、專項型別及 ESLint 退出 0。API、回讀型別在 `c0c0fd8a7` 啟動，退出 0，相關檔案此後無變動。見 `notice.log`、`audit-probe.log`、`initial-types.log`、`{worker,test-types,lint,api,audit-types}.log`。 | 最後提交只更新本紀錄。候選重跑、格式、差異、trailers 及 PR head 以 handoff 及 `candidate-*` 證據為準。合併後交錄音 DEV-3 同步重驗。 |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 待 Codex2 以新 SHA 獨審、受保護 CI 及 dev 合併。舊候選的 49589419612、49589419482 單次查詢時仍 pending。                                                                                                                                                                                                                                                                   | 僅離線模擬。未開啟服務、瀏覽器、資料庫或 Docker，未連真實 provider、撥號、部署或計費。F4 實測留給 VCS-INTEGRATION-001。             |

## PR #3968 退款重試、唯讀收據與排隊回撥修正

Codex2 退回 `d7fcc33200ab2e1c8761073cf0a998c0740d2d42`，generation `df03041a1e4d4b6ba6723d96a37a3297`。這輪的 L、M、N 對應原退修第 1、2、3 項。依[對話與工具契約 §2、§4、§8.1、§8.4、§9.2](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md)及 [VA-R06、VA-H05、VA-H11](../../fixtures/voice-customer-service/cases-86.json) 檢查。程式與測試版為 `5ccb5aa98af85bbd968b8f2bb5439ce33ccfd009`，更新本文後的候選 SHA 見同一任務 handoff。

| 觸發情境                                                                | 實際路徑與修正                                                                                                                                                                                                                                                                                                                                         | 舊版重現與修正結果                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| L，已對帳的退款或送審改帶未核發參照                                     | `NativeTasks.rejection` 對沒有已知綁定的退款按原訂單比對。`VoiceDomainToolPorts.savePreparedProposal` 在 session 鎖內先查既有 intent。`refundOrder` 共用原收據、唯一 consumed proposal、task、operation、effect、payload 及原訂單核對。V0147 只保證同一 session 的 operation 唯一，換 key 前必須確認是另一張訂單。公開目標仍先驗讀權及 refund_access。 | `dc20328db` 的路由及直接 ports 共 4 敗，退出 1。原操作已執行一次，又產生相同 payload 的草稿，未重複退款或送審。`226f768c4` 相關 75 過，退出 0。原參照、省略及未核發參照都不能重建同一筆。另一張訂單仍可建立及修改草稿。見 `l-{before,after}.log`。                                         |
| M，首次查到成功收據，尚未寫入即斷線                                     | `NativeTasks.beginRecovery` 只將未寫入的收據加入查詢清單，仍要求有效且非空的權威快照。`NativeProviderRecovery.restore` 以新世代的讀取權限重查原 operation，`reconcile/checkOperation` 比對工作、動作、目標、狀態與退款結果。唯讀查詢不推進輸入，仍由 `merge` 在下次正常寫入時保存。                                                                    | `cc7e99736` 選 17 例，12 敗、5 過，退出 1。四個正例中替代線均未重查。八個負例雖停止，卻未查到指定的矛盾或缺失。`f58524bcc` 相關 93 過，退出 0。第一或第二代讀到的兩種收據均在之後每條線重查，操作不重送。見 `m-{before,after}.log`。                                                       |
| M 延伸，首次寫入沿用 API 原有工作，其後首次查詢，下一份快照卻少了此工作 | `rememberSnapshot` 在通過檢查的讀取及 V0106 寫入回執記住已保存的 task、kind、operation。再讀必須仍有這些綁定，不能以尚未寫入為由補回。                                                                                                                                                                                                                 | 開發中 `bf0a66bfa` 仍錯誤恢復，1 敗、退出 1。`0c0d4b494` 已停止，連同快照等 56 過、退出 0。見 `carried-{before,after}.log`。                                                                                                                                                               |
| N，重連後在 handoff_wait 修改取代同一排隊的回撥時段                     | `savePreparedProposal/waitingCallbackProposal` 在同一交易核對 V0086、V0136、V0147 的 session、intent、唯一未撤銷 proposal 與仍可取消的 handoff。併發鎖定的排隊不予修改。只允許同一通話、scope、lease、聯絡人、驗證事件及目的，重驗授權、期限與收據。沿用 operation，增加提案版本，撤銷舊提案及播放中或待回答的確認。                                   | `1118be789` 選 25 例，2 敗、23 過，退出 1。重連後拒絕修改，首代對照雖能修改，舊提案仍為 awaiting_confirmation。`57928dde5` 相關 76 過、退出 0。兩代都能連改兩次，舊提案在 API 與路由均失效，撤回後不能續改。另驗開始接線、修改中撤權與缺少排隊參照。見 `n-{before,after}.log`、`lmn.log`。 |

### 本輪重跑與證據

主工作區 `.local/voice-w7-provider-recovery-20261212/rework-d7fcc33200/` 中的 `commands.log`、`results.log` 記錄各次命令、SHA 及退出碼。使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。先依本文開頭建置 contracts 和 control-plane-auth。小範圍檢查未選的案例另跑全套。

- 審查來源為主工作區 `.orchestrator/logs/20261215T165736206993Z-codex-codex2-9cae76.log` 第 73 行。`probe.mjs` 在原候選重現 7 敗、3 過、247 未選，退出 1。`review-adapt.mjs` 將相同探針接到新增的閘道和共用排隊 fixture，10 過、297 未選，退出 0。見 `reviewer-before.log`、`probe-final.log`。
- `old.mjs` 沿用 G–I 的記憶體 transform，old 改為這輪退回的 SHA，篩選 `/VA-R06 [LMN]/`，只替換兩個產品模組。相同 50 例在舊產品上 19 敗、31 過、247 未選，退出 1。其中 1 敗是舊版在進入修改中撤權情境前就拒絕，並未放行失權操作。M 延伸是修復中發現的邊界，原候選會提早終止。新版 L 4、M 18、N 28 全過，退出 0。見 `old-product.log`、`lmn.log`。
- 行程內只關閉 Wire，由正式 route、OpenAI adapter 和原計時器觸發恢復。沿用真正的 VoiceToolGatewayService、領域工具、確認與排隊服務、收據列映射。HTTP、授權資料、SQL IO、OTP、播放、付款和案件外部效果由行程內替身提供。SQL 替身供應排隊與提案列，未連 PostgreSQL 執行查詢、驗鎖或回滾。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
base=/home/lupin/workspace/drts-fleet-platform/.local/voice-w7-provider-recovery-20261212
export E="$base/rework-d7fcc33200" PREV="$base/rework-2aa4341170"
timeout 180s node --input-type=module < "$E/old.mjs"
timeout 180s node --input-type=module < "$E/review-adapt.mjs"
timeout 180s pnpm exec vitest run --maxWorkers=1 --testTimeout=20000 "$dir" -t 'VA-R06 [LMN]'
timeout 140s pnpm exec vitest run --maxWorkers=2 "$dir"
timeout 480s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 $(cat "$PREV/candidate-combined.txt" "$PREV/candidate-related.txt")
```

| 驗收項                                                           | 本機結果與證據                                                                                                                                                                                                                              | 尚未驗證                                                                                                                                               |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 程式版 37 檔 1100 過，零失敗、零略過，退出 0。恢復 297、回讀 10。`verify.py` 逐檔及完整案名核對前輪 34 檔 1030 例，另 3 檔 20 例，新增 50 例。見 `combined.{log,json}`、`verified.log`。API、worker、專項型別皆退出 0，見 `initial-*.log`。 | 既有轉接替身缺快照方法的警告仍在。候選的單跑、全套重跑、型別、ESLint、Prettier、差異與提交檢查見 handoff 和 `candidate*` 證據。                        |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 由 Codex2 同 SHA 獨審，受保護 CI 及 dev 合併交 GitHub bus 追蹤。原候選的 49595558587、49595558504 本輪查詢時仍 pending。                                                                                                           | 尚未取得新候選獨審、CI 和合併證據。僅行程內模擬，未開服務、資料庫、Docker 或瀏覽器，未連真實 provider、撥號、計費或部署。F4 留給 VCS-INTEGRATION-001。 |

## PR #3968 工具回應中斷、過期建單與獨立回撥

Codex2 退回 `6c90cb1405c949ddff3653d57afc59072b9ab5f7`，generation `a99596ddf6224314ac3f3b5a0532e6ba`。O、P、Q 分別對應這輪第 1、2、3 項。依 [VA-R06](../../fixtures/voice-customer-service/cases-86.json) 及[對話與工具契約 §2、§4、§8.1、§8.4、§9.1、§9.2](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 驗證。程式與測試版 `7cd478647cc8d693afe086a24e10258d9aef38ec`，補本文後的候選 SHA、遠端與 PR head 見本輪 handoff。

| 觸發情境                                           | 正式路徑與修正邊界                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 舊版重現與修正結果                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O，第二份草稿已寫入，HTTP 回應前 Wire 中斷         | `createNativeToolCallExecutor` 完成 admission 後經 `NativeVoiceCallRoute` 的 `onDispatch` 留下唯一執行中 prepare 的查詢線索。沿用 `newTaskSeed/deterministicRef` 規則，已保存的 operation 優先。替代線以專用 executionRef 關聯原 proposal，透過既有 `get_operation_status` 查證。`VoiceDomainToolPorts.readPreparation` 驗同通話、scope、租約、兩項能力、V0147 intent、proposal、動作、存取權與收據。只有缺回應的這個事件可補工作，普通工具輸入無此權限。`NativeProviderRecovery.restore/saveTask` 核對回應與目標，完成 V0106 CAS、寫入回執及最後權限複查才恢復媒體。 | `ae58d582a` 的 26 例中 19 敗、7 過，退出 1。舊版漏掉第二筆，六個正常送達對照均過。新測試只用收到的公開參數重驗，檢查原 intent、task、operation 不變，舊 proposal 失效。另以正式確認路徑完成一次退款，恢復只帶收據。未落地、資料矛盾、撤權、儲存失敗均停止，不依賴晚到回呼。`19d3a519b` 相關 100 過，退出 0，見 `o-before.log`、`o-after.log`。 |
| O 延伸，已對帳的草稿遇到重啟的 call ID             | `NativeProviderRecovery.run` 只在驗證、寫入及恢復成功後，讓原事件取得與正常回應相同的 `preparedTask` 綁定。仍經 `canReusePrepareId` 檢查世代、參照、目標及是否未受理。                                                                                                                                                                                                                                                                                                                                                                                                | `d91433455` 1 敗、1 過，退出 1。原事件仍被當作未回應，無法重驗。`7cd478647` 相關 75 過，退出 0。錯參照、重複事件、普通模型查詢均不能取得例外，第三條線沿用原操作。見 `reuse-{before,after}.log`。                                                                                                                                              |
| P，過期建單改帶未核發的 task_ref                   | `NativeTasks.rejection` 以伺服器核發的工作或已保存的 collecting 工作辨認獨立行程。`savePreparedProposal/distinctTrip` 在 session 鎖內核對快照、intent、原提案的上下車地點與時間。時區表示不同但同一時刻、只改人數都不能另開草稿。                                                                                                                                                                                                                                                                                                                                     | `f5b7fe3bd` 路由及直接 ports 共 5 敗、6 過，退出 1。`3c49aa872` 相關 78 過，退出 0。原參照能更新提案，未核發及省略參照不能複製同一行程。保留另一筆已核發工作、不同地點與不同時間。見 `p-{before,after}.log`。                                                                                                                                  |
| Q，等候時另約回撥，省略 replace_handoff_ref 後改期 | `handlePrepareCallback` 用 `findActiveHandoffForSession` 將 V0086 原排隊與租約綁進伺服器 payload，保留空的取代欄位。`savePreparedProposal/waitingCallbackProposal` 在交易內重查同一可撤回排隊、唯一有效提案、驗證事件、聯絡人、目的和收據，只能改時段。舊確認失效，撤回後 `NativeTasks.rejection` 拒絕重用已退休預覽。                                                                                                                                                                                                                                                | `051fd5c1a` 3 敗、54 過，退出 1。恢復後拒絕修改，無斷線對照未撤銷舊確認，另 1 例在撤權注入前已拒絕。`372da10f2` 相關 109 過，退出 0。兩代可連改兩次，保留原排隊。換排隊、兩種模式互換、已接手、失權、過期、錯目標與已提交均拒絕。見 `q-{before,after}.log`。                                                                                   |

### 本輪重跑與證據

主工作區 `.local/voice-w7-provider-recovery-20261212/rework-6c90cb1405/` 的 `commands.log`、`results.log` 記錄命令、版本和退出碼。工作樹內暫存的 `.local/voice-w7-repair-6c90/` 已移到上述位置。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。共享依賴缺根層 zod 連結，Vitest 以別名指向既有 `.pnpm/zod@4.6.7/node_modules/zod`，未更動共用套件。型別檢查依賴的 contracts 與 control-plane-auth 宣告僅存記憶體。

- 審查來源為主工作區 `.orchestrator/logs/20261215T172634421235Z-codex-codex2-b3e384.log` 第 79 行。`cmd79.sh` 只在記憶體追加該組測試，原候選 8 敗、10 過、297 未選，退出 1。延遲回應時五個工具各多一筆 operation，退款被拒絕，未執行交易。修正版同組 18 過，退出 0。見 `before.log`、`probe-after.log` 與 `candidate-probe.log`。
- `old.mjs` 以 git show 讀取原候選的 worker 路由、確認接線、恢復及領域 ports 四個模組，經 Vitest transform 執行同一批 69 個新案例，29 敗、40 過、297 未選，退出 1。O、P、Q 新版分別 29、11、29 過。見 `old-final.log`、`reuse-after.log`。狹義篩選未選的案例另跑全套。
- 原有 hung mutation 測試的固定狀態回應無法證明已保存提案。改由真正的閘道準備前後兩筆，保留舊訊號取消、排隊讀取、來源語音隔離與舊回應不送出的斷言。第一次調整時音訊插話已結束前一個 response，改在插話後啟動新 response。兩次失敗見 `o-first.log`、`o-next.log`。初期測試型別檢查因對未知型別遞增而失敗，改為設定明確不同的 lease，見 `early-types.log`、`mid-types.log`。
- 僅由行程內 Wire 中斷驅動正式 route、OpenAI adapter、VoiceApiClient、VoiceToolGatewayService、領域 ports 及確認流程。沿用 HTTP、PBX、授權資料、SQL IO、OTP、付款及其他外部效果替身。退款案例的結果由正式領域綁定及 repository 列映射取得。未驗 PostgreSQL 交易、鎖或回滾。若新草稿尚未寫入、缺少有效基礎快照或無法核對事件，會停止恢復。worker 的查詢線索依賴現有 API 分配規則，變更規則時須同步核對六工具測試。

```bash
export T=tests/unit/voice-w7-provider-recovery-20261212
export E=/home/lupin/workspace/drts-fleet-platform/.local/voice-w7-provider-recovery-20261212/rework-6c90cb1405
source "$E/env.sh"
bash "$E/cmd79.sh"
timeout 180s node --input-type=module < "$E/old.mjs"
TAG=focused-replay FILTER='VA-R06 [OPQH] ' bash "$E/suite.sh" "$T"
TAG=all-replay bash "$E/suite.sh" $(cat "$FILES"/candidate-{combined,related}.txt)
timeout 30s python3 -B "$E/verify.py" all-replay
bash "$E/cmd55.sh"
bash "$E/cmd50.sh"
```

| 驗收項                                                           | 本機檢查與證據                                                                                                                                                                                                               | 未完成部分                                                                                                                                                                       |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 程式版 37 檔 1169 過、0 敗、0 略過，退出 0。`verify.py` 核對上一版全部 1100 例的檔名與完整案名，無移除。專項共 366，回讀 10。API、worker、專項型別均退出 0。見 `combined.{json,log}`、`verified.log`、`initial-type-*.log`。 | 轉接舊替身仍有缺快照方法的警告。候選的專項、原探針、37 檔、型別、格式、ESLint、差異、提交與合併檢查結果見 `candidate*.log` 及 handoff。                                          |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 以新候選交 Codex2 同 SHA 獨審。舊版 49601617730、49601617735 本輪查詢均 pending，見 `before-runs.log`。                                                                                                             | 新候選的獨審、受保護 CI 及 dev 合併仍待 GitHub bus 收錄。全程未開 listener、產品服務、DB、Docker 或瀏覽器，未連真 provider、撥號、計費或部署。真實 F4 留給 VCS-INTEGRATION-001。 |

## PR #3968 已完成的行程、修改途中斷線與等候回撥更正

Codex2 本輪退回 `2c75347c64e995c2c6b793f0dd0a101a78b13dae`，generation `cc3d36565cbd41cc998e73fda94d7d5f`。R、S、T、U 依序對應第 1 至 4 項。依 [VA-R06](../../fixtures/voice-customer-service/cases-86.json) 及[對話與工具契約 §2、§4、§5.1–5.3、§8.1、§8.4、§9.1–9.2](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 驗證。程式與測試版 `5634e54bc050da0bb9dfe71207daf2c6f5b2f4e7`。僅追加本文後的完整候選 SHA 及同版證據見 handoff、`candidate.sha` 與 `results.log`。

| 觸發情境                                            | 正式路徑與修正邊界                                                                                                                                                                                                                                                                                                                  | 原候選與修正後的結果                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R，已完成的同一行程換未核發參照                     | `NativeTasks.rejection` 將已完成行程納入目標比對。`VoiceDomainToolPorts.savePreparedProposal` 在 session 鎖內核對快照、intent 的 action/effect、`findOperationReceiptByExecutionRef`、`consumedProposal` 及原行程。`distinctTrip` 比對上下車參照及時間。成功收據可先於快照或已入快照。既有 B/D 對照改用實際不同目的地或已核發工作。 | 審查 2 敗 6 過 → 8 過。舊版將已提交的 `op_book_c250197197b2` 另開成 `op_book_9a80fe4f6ef8`，沒有送出第二張單。固定 R 11 敗 10 過 → 21 過。直接 ports 也驗錯誤收據、錯動作、跨通話或缺 consumed。首代直接呼叫 API 在 `985bb1ccb` 仍有 1 敗 8 過，補上首代既有行程的比對後，含相關測試 122 過。見 `r-{before,after}.log`、`r-first-{before,after}.log`。 |
| S，同工作修改目的地或時間，已存提案但 HTTP 回應未到 | `NativeProviderRecovery.restore` 只把未回應事件交給該工作。`NativeTasks.reconcile` 先驗原操作、task、動作、事件提案及這次的目標。只有核對成功的建單修改能更新舊目標，仍須取得 V0106 寫入回執。普通讀取不能改綁定。`readPreparation` 排除已受理確認。首代已保存的建單也在鎖內換版並撤銷舊確認。                                      | 審查 4 敗 8 過 → 12 過。固定 S 11 敗 13 過 → 24 過。涵蓋首代和第二代發出修改、上車點、人數、未延遲對照、錯事件、錯目標、撤權、已受理與第三條線沿用 call ID。另驗首代舊提案失效和版本遞增。舊 HTTP 仍未釋放時已恢復，不重送 prepare。見 `s-final.log`。                                                                                                 |
| T，既有回撥先進排隊，再連改時段                     | `savePreparedProposal/waitingCallbackProposal` 在 session 鎖內讀 V0147 最新提案，對照 V0086、V0136、V0147 的有效 handoff、通話、scope 和租約。只有初次從 active 進入等候才可補排隊綁定。後續只可改時段，檢查授權、聯絡人驗證事件、目的及有效期。新提案依次為 v2、v3，撤銷前一版與其播放或回答 slot。                                | 審查 5 敗 → 5 過。固定 T 16 敗 6 過 → 22 過。舊版 evening 與 morning 都是 v2。新版直接透過 API 對 evening 做 `present_confirmation` 得 `PROPOSAL_EXPIRED`，已有播放 slot 也可合法改期。改目的、換排隊、過期、接手、撤權或已受理都不產生新版。見 `t-after.log`。                                                                                        |
| U，等候時回答 correct 後改期                        | `VoiceConfirmationService` 讓 proposal、slot 失效並寫入 decision。`hasCallbackCorrection` 只認同一最新提案的權威 `invalidated/correct` 記錄，核對通話、intent、effect、purpose、hash、租約與期限。沿用原 operation，重新 present 取得新 confirmation。一般失效、較早版本的更正及已提交工作不能重用。                                | 審查 4 敗 4 過 → 8 過。固定 U 5 敗 20 過 → 25 過。重連前後、取代和非取代均驗有無 correct。另驗錯 slot、錯租約、過期、撤回、換目標、接手與失權。全程保留原排隊，未提交回撥。見 `u-{before,after}.log`。                                                                                                                                                 |

### 對照方式與執行紀錄

主工作區 `.local/voice-w7-provider-recovery-20261212/rework-2c75347c64/` 保存本輪增量。`commands.log` 與 `results.log` 列出每次命令、SHA 與退出碼。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。使用既有 pnpm zod 4.6.7 別名。API 與 worker 的依賴宣告只存記憶體。

- 審查來源為主工作區 `.orchestrator/logs/20261215T175428365768Z-codex-codex2-9ac774.log` 第 81 行。原命令 `probe.sh` 在退回版為 15 敗、18 過、366 未選，退出 1。新版 `review.sh` 沿用同 33 例，只把原本在記憶體插入的建單替身與確認 helper 換成測試檔共用的 `domain/confirmProposal`。33 過、458 未選，退出 0。見 `before.log`、`fixed-probe.log`。再跑前輪 O、P、Q 原探針 18 過，退出 0，見 `prior-probe.log`。
- `old.mjs` 在 Vitest 記憶體內以 git show 換入退回版的 `native-provider-recovery.ts` 與 `voice-domain-tool-ports.ts`，對照相同的 92 個固定案例。原版 43 敗、49 過、366 未選，退出 1，見 `old-final.log`。表內固定案例採用最終測試檔，另跑完整回歸包含所有未選案例。
- 中間結果 `s-before.log`、`s-after.log` 另有延遲替身攔住新世代同名事件的問題，已依世代限定。`t-before.log` 的 owner 案原期待回傳拒絕，正式閘道失權會直接終止，現檢查終止、無新輸出與無額外寫入。這兩項初測差異未列入舊版缺陷數。
- 首代 API 加入比對後，`0cb09b480` 的 37 檔曾有 1 敗、1260 過，退出 1。歷史查詢也可帶 create_owned_order，當時被當成已提交的行程而要求讀取通話快照。`5634e54bc` 以持久操作參照與提交狀態辨認既有建單，原多工作測試與 R 合計 22 過，退出 0，未修改多工作測試。中間失敗的 `combined` 紀錄移至 `multitask-failed.{log,json}`，修正後見 `multitask.log`、`combined.{log,json}`。
- 透過行程內 Wire 關閉觸發正式 route、OpenAI adapter、VoiceApiClient、VoiceToolGatewayService、領域與確認服務。沿用 HTTP、PBX、傳輸、授權資料、SQL IO、OTP、播放及回答證據、資格、訂單與派送替身。建單走 `executeConfirmedProposalEffect`、`bindIntentResource`、單次 command receipt 寫入及 repository 列映射。更正記錄來自正式 present/respond 的寫入。沒有直接呼叫 reconnect，未驗 PostgreSQL 鎖、交易隔離或回滾。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
base=/home/lupin/workspace/drts-fleet-platform/.local/voice-w7-provider-recovery-20261212
export E="$base/rework-2c75347c64" PREV="$base/rework-6c90cb1405"
timeout 200s node --input-type=module < "$E/old.mjs"
bash "$E/review.sh"
bash "$PREV/cmd79.sh"
TAG=focused-replay FILTER='VA-R06 [RSTU] ' bash "$PREV/suite.sh" "$dir"
TAG=all-replay bash "$PREV/suite.sh" $(cat "$base/rework-2aa4341170"/candidate-{combined,related}.txt)
timeout 30s python3 -B "$E/verify.py" all-replay
bash "$PREV/cmd55.sh"
bash "$PREV/cmd50.sh"
```

| 驗收項                                                           | 本機結果與證據                                                                                                                                                                                                                                                                                                             | 未驗項與限制                                                                                                                                                                      |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 程式版 37 檔 1261 過、零失敗、零略過，退出 0。專項 458、回讀 10。`verify.py` 逐案比對前版 1169 例，新增 R 21、S 24、T 22、U 25，無移除。見 `combined.{log,json}`、`verified.log`、`fixed-tsc.log`。最終候選的兩輪探針、專項、整體、型別、格式、lint、diff、trailers、merge-tree 與版本核對見 `candidate*.log` 及 handoff。 | 原有轉接測試替身仍會發出缺 `findLatestDialogueSnapshot` 的警告。未開 listener、產品服務、Docker、瀏覽器或資料庫，未連真 provider、撥號、部署或計費。F4 留給 VCS-INTEGRATION-001。 |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 交 Codex2 做同 SHA 獨立審查。本輪開始時原 PR head 符合退回版，`statusCheckRollup` 為空。見 `before-pr.json`。                                                                                                                                                                                                     | 新候選的獨審、受保護 CI 與 dev 合併待 GitHub bus 收錄。                                                                                                                           |

## PR #3968 首次綁定、提案換版、撤回等候與既有行程

Codex2 退回 `7902d2ff21f51773abe6d7b9e256f02867d98630`，generation `2a790110e57c43b6ae409f423c288bdc`。依 [VA-R06](../../fixtures/voice-customer-service/cases-86.json) 與[對話和工具契約 §2、§4、§5、§8、§9.1–9.2](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 調整。以下 V、W、X、Y 依序對應退修 1 至 4。程式與固定測試版為 `4933b90ccfc1d41b7eddd5059f6319b372fb5831`，只追加本文後的候選 SHA 見 `candidate.sha`、`results.log` 和交接記錄。

| 情境                                      | 權威資料與修正                                                                                                                                                                                                                          | 同一批固定案例在退回版與修正後的結果                                                                                                                                                                                                   |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V，已核發的 collecting 工作首次綁定時斷線 | `VoiceDomainToolPorts.readPreparation` 僅允許同一中斷事件填入無操作、無提案的工作。核對唯一未受理 intent、V0147 唯一首版提案、種類及授權。`NativeProviderRecovery.restore` 核對目標，等 V0106 快照寫入成功才恢復。                      | 12 敗、22 過 → 34 過。六種準備工具各驗第一及第二代，延遲與正常回應對照。原例 `op_book_57ce8222b9d3` 現在寫入第二份快照，不重送。另驗異種、異操作、錯目的地、舊提案、失權、已受理、待對帳與一般查詢。見 `v-before.log`、`v-after.log`。 |
| W，首代修改同工作，再恢復重驗或進入排隊   | `savePreparedProposal` 對既有操作走與 present/respond 共用的通話鎖。在鎖內核對工作、動作、兩種收據、唯一最新版本與確認。`authorizedPreparation` 共用原工具的目標及權限檢查。換版撤銷舊提案與播放或等候回答的 slot，同事件重播保留期限。 | 16 敗、14 過 → 30 過。建單、改單、取消、退款、建案、補件及回撥按序為失效 v1、失效 v2、prepared v3。舊提案直接呼叫 API 得 `PROPOSAL_EXPIRED`。進排隊前改過時段也可再改，保留排隊。見 `wx-before.log`、`w-after.log`。                   |
| X，排隊期間改期，取消排隊回 active 後再改 | 等候預覽不寫 active 快照。`proposalVersions` 讀取原操作的實際版本，`isCancelledWaitPreview` 比對已撤銷的原提案、時段以外的條件、租約與 V0086／V0136／V0147 同通話已取消的排隊列。排隊列上鎖中、有人接手或已取代均不能套用。             | 9 敗、8 過 → 17 過。走正式 `cancel_handoff`，有無再斷線均由 evening v2 換為 morning v3。直接回讀 v2 遭拒，播放 slot 失效，原 task 和 operation 不變，排隊仍 cancelled。未提交回撥。見 `x-before.log`、`x-after.log`。                  |
| Y，只從快照得知已成功建單，另提新行程     | `NativeTasks.rejection` 僅在省略參照、缺原行程目標且已對帳成功操作與訂單號時交 API 判斷。`savePreparedProposal` 仍在鎖內使用 `consumedProposal`、`distinctTrip`。模型只取得收據，無須傳回已完成行程的內容。                             | 4 敗、14 過 → 18 過。改上下車地點、即時改預約或改時刻可另行準備。同趟、人數調整、等價時區寫法、未核發參照及缺少可信提案或收據均不能另開，另一已核發工作可用。原訂單只有一次 command receipt。見 `y-baseline.log`、`y-after.log`。      |

### 取證與重跑

主工作區 `.local/voice-w7-provider-recovery-20261212/rework-7902d2ff21/` 保存增量。`commands.log` 列啟動時版本及命令，`results.log` 列結束時版本與退出碼。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。沿用既有 pnpm zod 4.6.7 與記憶體內依賴宣告。

- 審查原命令來自主工作區 `.orchestrator/logs/20261215T182520776968Z-codex-codex2-d642ba.log` 第 75 行。退回版 `probe.sh` 為 14 敗、24 過、458 未選，退出 1。新版 `review.sh` 沿用全部 38 例，移除與固定測試重複的 import 及測試輔助函式注入，38 過、557 未選，退出 0。見 `before.log`、`probe-fixed.log`。首次綁定、首代換版、撤回後改期、快照行程分別修復 2、8、2、2 個原失敗案例。
- `old.mjs` 在記憶體以 git show 換入退回版的 `voice-domain-tool-ports.ts` 和 `native-provider-recovery.ts`。同一批 99 例在退回版為 41 敗、58 過，退出 1，見 `old-final.log`。表內舊版數字均取自該次對照。X 在 W 先排除矛盾版本後仍有 4 敗，見 `x-before.log`。所有篩選未選案例都另跑完整回歸。
- `y-before.log` 中兩例預約測資超過正式 30 天期限，改成隔天後重測，未計入重現。`first-tsc.log` 與 `first-app-types.log` 的 TS2379 已改為有交易才傳入 executor。`revised-static.log` 的未使用變數已移除。初跑整體回歸期間有上述型別修正，交接以同 SHA 重跑的 `candidate*` 結果為準。
- 使用行程內 Wire 關閉觸發正式 route、OpenAI adapter、VoiceApiClient、VoiceToolGatewayService、領域與確認服務。HTTP、PBX、傳輸、SQL IO、身分資料、OTP、語音與播放證據、資格、訂單及派送採既有替身。建單由正式確認、資源綁定與 repository 收據映射產生，再以 `VoiceDialogueState.recordOperationReceipt` 存入快照。沒有主動呼叫 reconnect。

```bash
base=/home/lupin/workspace/drts-fleet-platform/.local/voice-w7-provider-recovery-20261212
export E="$base/rework-7902d2ff21" PREV="$base/rework-6c90cb1405" LAST="$base/rework-2c75347c64"
dir=tests/unit/voice-w7-provider-recovery-20261212
bash "$E/old.sh"   # 預期退出 1
bash "$E/review.sh"
bash "$LAST/review.sh"
bash "$PREV/cmd79.sh"
TAG=focused-replay FILTER='VA-R06 [VWXY] ' bash "$PREV/suite.sh" "$dir"
TAG=all-replay bash "$PREV/suite.sh" $(cat "$base/rework-2aa4341170"/candidate-{combined,related}.txt)
timeout 40s python3 -B "$E/verify.py" all-replay
bash "$PREV/cmd55.sh"
bash "$PREV/cmd50.sh"
```

| 驗收項                                                           | 離線證據                                                                                                                                                                                                                                                                            | 尚待驗證                                                                                                                                                                      |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 初跑 37 檔 1360 過、0 敗、0 略過，退出 0。逐案保留前版 1261 例，含本輪新增後專項 557 與回讀 10。見 `first-combined.json`、`first-verified.log`。候選的原探針、前兩輪探針、專項、整體、型別、格式、lint、diff、trailers 與合併檢查見 `candidate*.log`、`candidate.json` 與交接記錄。 | 舊轉接替身仍有缺快照方法的警告。未驗 PostgreSQL 交易、鎖與回滾。未開 listener、服務、Docker、資料庫或瀏覽器，未連真 provider、撥號、部署或計費。F4 留給 VCS-INTEGRATION-001。 |
| `same_sha_review_ci_dev_merge`                                   | 退回版 PR #3968 仍開啟，檢查列表為空，見 `before-pr.json`。推送後以 `remote-head.txt` 及 `confirmed-pr.json` 核對候選。                                                                                                                                                             | 同 SHA 的 Codex2 獨審、受保護 CI 與 dev 合併由既有流程追蹤。                                                                                                                  |

## PR #3968 重選同一地點、定位途中斷線、撤回後重驗及案件收據

Codex2 退回 `fde9ab8a83f142443d10ddc07f42a03fb0d8f141`，generation `3764fcc0c5604fda9391f12e774692d1`。相鄰前版為 `7902d2ff21f51773abe6d7b9e256f02867d98630`。依 [VA-R06](../../fixtures/voice-customer-service/cases-86.json)、[工具契約 §2、4、8、9](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 及[定位契約 §4](../../../docs/02-architecture/target-voice-multilingual-and-conversational-geo.md) 處理以下新觸發條件。程式與固定測試版為 `ffeaff9d0eb8d3f4ca1de156fa73759cb77b111e`。只追加本文後的交審 SHA 見 `candidate.sha`、`results.log` 和 handoff。

| 退修情境                                    | 正式呼叫路徑、權威資料與邊界                                                                                                                                                                                                                                                                                                                                                                                                                  | 同一批固定測試在退回版 → 修正版                                                                                                                                                                                                                         |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1，Z，同一候選重選後省略工作再建單          | `VoiceLocationService.executeConversationalResolve` 每次選取均換位置參照。`VoiceDomainToolPorts.savePreparedProposal` 在既有通話鎖內對草稿及已耗用提案呼叫 `distinctTrip`、`distinctStop`，比較已驗地點、入口、接送點及時間。版本、顯示文字或位置參照變化本身不能另發操作。                                                                                                                                                                   | 8 敗、10 過 → 18 過。Wire 與直接 ports 皆拒絕同趟重複操作。另查同址、證據不足、換地、換時、換入口或接送點及明帶原工作。既有 P、R、Y 保留另一已核發工作的對照。                                                                                          |
| 2，AA，第二項剛完成搜尋或選取，尚未 prepare | `NativeTasks.recordLocation/merge` 在序列化結果送出前沿 `persistTask` 寫 V0106 的 collecting 工作與 `locationTaskRefs`。僅省略 task 的 search 可開新工作。`restore` 透過既有 `get_operation_status` 的 worker 專用 `reconcile_location_` correlation，以實際定位工作參照唯讀查核 V0147。此讀取在 `readCollectingLocation` 要求 session、訂單讀取、定位三種 scope，以及同通話、租約、快照、工作及有效的定位列。worker 再比對欄位、版本及參照。 | 20 敗、6 過 → 26 過。恢復兩點或候選後沿用同工作 prepare。涵蓋只有定位、重新搜尋、refine 後移除線索再斷線、失權、跨通話、舊版、已撤銷候選及過期。無法核實時留下 collecting 工作供重問，不回傳失效參照。沒有重送定位、補造 operation 或改寫已成功的案件。 |
| 3，AB，非取代回撥在等候時改期，再撤回和斷線 | `readPreparation` 的一般回撥讀取改走 `readCallbackPreparation`，在通話鎖內讀取操作的唯一最新版、確認及收據。若與快照不同，沿用寫入路徑的 `isCancelledWaitPreview` 核對作廢基版、時段以外的內容、租約及已撤回的排隊列，再驗證收件人。                                                                                                                                                                                                          | 13 敗、2 過 → 15 過。直接用投影重驗保留 evening 或 afternoon，維持同操作、排隊仍取消。驗證缺件、矛盾版本、失權、已受理或無法查證撤回時不提供舊時段。過期時仍須重新 prepare，未提交回撥。                                                                |
| 4，AC，只有成功案件快照，要求補件或新案     | `NativeTasks.rejection` 對已核實且缺原目標的成功收據，僅在省略 task 時交 API 判別。`savePreparedProposal` 在通話鎖內比對 intent、收據、`consumedProposal` 與 `authorizedPreparation`，建案看原訂單、補件看原案件。原工作內容不出 API。                                                                                                                                                                                                        | 20 敗、28 過 → 48 過。含首次從快照得知、直接 ports 及 route 看過 prepare。建案與補件能接續，另一筆已授權訂單可建案。同目標重試、不同敘述、未授權、提案或綁定矛盾均拒絕。                                                                                |

### 證據與重跑

主工作區 `.local/voice-w7-provider-recovery-20261212/rework-fde9ab8a83/` 保存本輪增量。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。沿用既有 zod 4.6.7 alias 及記憶體依賴宣告。命令和起訖 SHA、退出碼分見 `commands.log`、`results.log`。本機離線檢查命令均有 timeout。

- 審查原命令取自主工作區 `.orchestrator/logs/20261215T185508685650Z-codex-codex2-d301cb.log` 第 102 行。退回版執行 `probe.sh` 得 10 敗、19 過、557 未選，退出 1，見 `before.log`。同 29 例改用測試檔共用的 Geo 和儲存替身，取消重複注入，`probe-fixed.log` 29 過、654 未選，退出 0。候選重跑見 `candidate-probe.log`。
- `old.mjs` 只在記憶體透過 git show 換入退回版的 `voice-domain-tool-ports.ts`、`native-provider-recovery.ts`。同一批 107 例由 61 敗、46 過，退出 1，變成 107 過，退出 0。兩次各有 557 例未選。見 `old-final.log`、`code-delta.{log,json}`。個別修正及中間對照另見 `z-*`、`aa-*`、`ab-*`、`ac-*`。
- `fa70e3a89` 初跑整體 37 檔，1456 過、1 敗，退出 1。首代建案後首次補件不需要讀先前建案的快照，既有 VOICE-LLM-05 替身也沒有該方法。`bf154a18a` 限定首代重試檢查的動作，未改原測試，與相關案例合計 61 過，退出 0。見 `first-combined.log`、`ac-legacy.log`。追加定位負例時缺訂單 scope 由正式 gateway 直接拋出 `VOICE_UNAUTHORIZED_SCOPE`，初測誤期待領域拒絕，已改驗正式錯誤。見 `aa-scope-before.log`、`aa-scope-after.log`，最終 AA 全過。
- 只關閉行程內 Wire，沿正式 route、OpenAI adapter、VoiceApiClient、gateway、領域、定位及確認服務。HTTP、PBX、傳輸、外部 Geo、SQL IO、身分、OTP、播放與語音證據、資格、訂單、案件採替身。使用正式確認與 repository 收據映射。模型投影只給接續需要的參照、版本、期限及公開選項，不傳定位 payload、線索值、原案敘述或舊確認。未呼叫 reconnect 或新增公開故障入口。

```bash
base=/home/lupin/workspace/drts-fleet-platform/.local/voice-w7-provider-recovery-20261212
export E="$base/rework-fde9ab8a83" PREV="$base/rework-6c90cb1405" LAST="$base/rework-7902d2ff21"
dir=tests/unit/voice-w7-provider-recovery-20261212
bash "$LAST/old.sh" # 預期退出 1
bash "$E/review.sh"
bash "$LAST/review.sh"
bash "$base/rework-2c75347c64/review.sh"
bash "$PREV/cmd79.sh"
TAG=delta-replay FILTER='VA-R06 (Z|AA|AB|AC) ' bash "$PREV/suite.sh" "$dir"
TAG=all-replay bash "$PREV/suite.sh" $(cat "$base/rework-2aa4341170"/candidate-{combined,related}.txt)
timeout 40s python3 -B "$E/verify.py" all-replay
bash "$PREV/cmd55.sh"
bash "$PREV/cmd50.sh"
```

| 驗收項                                                           | 交審證據                                                                                                                                                                                                         | 限制與待驗項                                                                                                                                                                    |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 上述 107 例與四組舊版對照。候選 37 檔、專項、原探針、前三輪探針及型別、格式、lint、diff、trailers 結果見 `candidate*.log`、`candidate.json` 與交接記錄。`verify.py` 逐案核對前版 1360 例、四組新增例數與略過數。 | 既有轉接替身缺快照方法會發出警告。未驗 PostgreSQL 交易、鎖或回滾。未開 listener、服務、Docker、資料庫、瀏覽器或真 provider，未撥號、部署或計費。F4 仍留給 VCS-INTEGRATION-001。 |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 → dev。退回版三方 SHA 一致，當時 checks 為空。新候選以 `remote-head.txt`、`confirmed-pr.json` 及 `candidate-identity.log` 核對。                                                                        | 同 SHA 的 Codex2 獨審、受保護 CI 與 dev 合併待既有 GitHub bus 收錄。                                                                                                            |

## PR #3968 定位歸屬、首次改單、提案更正與撤回等待

Codex2 退回 `a9a88d889bacfbb01584b4f682818599a1149e9e`，generation `d9d0358342324e46856e692487f98ef0`。相鄰前版 `fde9ab8a83f142443d10ddc07f42a03fb0d8f141` 的 Z 至 AC 繼續回歸。這輪以 [VA-R06](../../fixtures/voice-customer-service/cases-86.json#L8178)、[工具契約 §2、4、8、9](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 及[定位契約](../../../docs/02-architecture/target-voice-multilingual-and-conversational-geo.md#L228) 為準。程式與固定測試版 `1d8242524fa4e1892213ac211684ded1b998772c`，交審版只追加本文，完整 SHA 見 `candidate.sha`、`results.log` 及 handoff。

| Codex2 退修情境                             | 正式路徑與邊界                                                                                                                                                                                                                                                                                                                              | 退回版 → 修正版，固定案例                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1，AD，同一定位工作在首次準備時被拆分       | `VoiceDomainToolPorts.savePreparedProposal` 在通話鎖內用 `selectedStopOwners` 鎖定 V0147 的唯一對應列，經 `findLocationTaskByRef` 比對通話、工作、上下車欄位、候選、資格和效期。首次準備缺原工作或帶錯工作，在配置 intent 前拒絕。沿用正式回讀組合測試，第二點搜尋及準備都帶第一點核發的工作。                                              | 29 敗、8 過 → 37 過。第一、二代 Wire 和直接 ports 涵蓋漏帶、假參照、另一工作、交換欄位及同址獨立工作。原 Z 的不同時段仍須有已比較的原行程，第三代只能用該趟已核實的地點和時間重驗。 |
| 2，AE，僅選了新地點，沿用同一工作第一次改單 | `handlePrepareBookingChange` 保留原訂單與 grant 檢查。只容許無操作、提案或資源的 collecting 工作憑已核實位置首次綁定。回應中斷由 `readPreparation` 比對唯一首版、工作和位置。worker 的 `canBindKind` 限制 `merge` 及 `restore` 的轉換。                                                                                                     | 17 敗、7 過 → 24 過。驗證兩個欄位、第一或第二代綁定、中斷後續用、拒絕改種類與換單、無權訂單和已撤銷候選。只改一點不把另一點加入 changes。                                           |
| 3，AF，已準備，更正地點後未再準備就斷線     | `handleResolveLocation` 在外部 Geo 回來後，以正式 repository 在同一交易更新定位、作廢未提交提案及舊確認。保留原操作及準備條件。經 `readCollectingLocation`、`NativeTasks.restoreLocation/projectPreparation` 核對位置版本及有效證據。搜尋中用 `locations` 和缺少失效欄位的 `partial_preparation` 接續選取。只有資料完整才提供可執行的重驗。 | 31 敗 → 31 過。兩欄位重搜、選新點、重選、未改和已再準備。核對第三代與同一操作、過期、缺件、錯通話、版本變動、撤銷候選、舊回讀和舊 slot。                                            |
| 4，AG，排隊時定位，成功撤回後才斷線         | 正式 gateway 在等待中只允許既定工具。worker 的 `recordLocation` 暫存各工作，`endWait/finishWait` 經撤回結果核實，再由 `persistTask` 重查同一通話、scope、owner、lease 及 active 版本，一起寫入定位和待保存收據。重連仍要依授權重讀位置。                                                                                                    | 8 敗、14 過 → 22 過。第二、三代恢復搜尋、選取、多工作及回撥更正。排隊時不能建單，不落 active 快照。未撤回、撤權、租約或通話變更、轉人都不保存。                                     |

### 本輪證據與重跑

主工作區 `.local/voice-w7-provider-recovery-20261212/rework-a9a88d889b/` 僅留本輪增量。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2，沿用 zod 4.6.7 alias。指令及每次執行的起訖 SHA、退出碼見 `commands.log`、`results.log`。單檔篩選有未選案例，完整回歸逐案核對舊版。

- 主工作區 `.orchestrator/logs/20261215T192801088556Z-codex-codex2-236620.log` 第 71 行的原命令保存在 `review.sh`。退回版 `before.log` 17 敗、11 過、664 未選，退出 1。修正後 `review-first.log` 28 過，退出 0。交審版再看 `candidate-probe.log`。
- `old.mjs` 只在記憶體用 git show 換回退回版的 domain ports、native route 與 recovery。相同 114 例從 85 敗、29 過，退出 1，變成 114 過，退出 0。兩次各 664 未選，分見 `old-final.log`、`code-delta.{log,json}`。各階段見 `ad-ae-before`、`ad-first`、`ae-first`、`af-ag-before`、`af-ag-fixed`。
- 中間檢查 `af-first.log` 兩例誤改寫入紀錄，改測恢復實讀快照。初次型別檢查修正 optional 欄位與聯合型別。`first-combined.log` 1566 過、5 敗，非 DB SIP 重播沒有快照讀取。持久化儲存才需位置列鎖，原重播未改。`extra-before.log` 另見單點改單多帶欄位和不同時段重驗失敗，修正後 `extra-fixed.log` 含 SIP 重播 250 過。`delta.log` 的 refine 測試漏填必要 description，補齊後才作上述前後對照。
- 只關閉行程內 Wire。正式 main、route、OpenAI adapter、VoiceApiClient、gateway、領域、定位、確認及轉接服務，HTTP、PBX、傳輸、外部 Geo、SQL IO、身分、OTP、播放與語音證據、資格和訂單等為替身。既有轉接替身缺快照方法仍有警告。測試日誌的 3002 來自 FakeMediaWorkerServer 回傳值。未開 listener、服務、Docker、DB 或瀏覽器，未連真 provider、撥號、部署或計費，未驗 PostgreSQL 交易、鎖及回滾。F4 留給 VCS-INTEGRATION-001。

```bash
base=/home/lupin/workspace/drts-fleet-platform/.local/voice-w7-provider-recovery-20261212
export E="$base/rework-a9a88d889b" PREV="$base/rework-6c90cb1405" LAST="$base/rework-fde9ab8a83"
dir=tests/unit/voice-w7-provider-recovery-20261212
bash "$base/rework-7902d2ff21/old.sh" # 預期退出 1
bash "$E/review.sh"
bash "$LAST/review.sh"
bash "$base/rework-7902d2ff21/review.sh"
bash "$base/rework-2c75347c64/review.sh"
bash "$PREV/cmd79.sh"
TAG=delta-replay FILTER='VA-R06 (AD|AE|AF|AG) ' bash "$PREV/suite.sh" "$dir"
TAG=all-replay bash "$PREV/suite.sh" $(cat "$base/rework-2aa4341170"/candidate-{combined,related}.txt)
timeout 40s python3 -B "$E/verify.py" all-replay
bash "$PREV/cmd55.sh"
bash "$PREV/cmd50.sh"
```

| 驗收項                                                           | 證據與判讀                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 以上四組前後對照。交審版 37 檔、專項、原探針與前四輪探針、兩個 app 的型別（依賴宣告只在記憶體）、專項 tsc、格式、lint、diff、trailers 見 `candidate*.log` 與 `candidate.json`。`verify.py` 逐案核對前版 1467 例及新增 114 例，要求無失敗、無略過。 |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 → dev。核對本機、遠端與 PR 的資料見 `candidate.sha`、`remote-head.txt`、`confirmed-pr.json`、`candidate-identity.log`。同一候選的 Codex2 獨審、受保護 CI 和 dev 合併待 GitHub bus 收錄。                                                  |

## PR #3968 同行程重驗去重、重連重用 call_id、定位 CAS 中斷恢復與首代種類隔離

Codex2 退回 `138e991a4213604f7b59dff044fbf947cd1c7352`，generation `0ebb0918bd4a4eb4b433800ea45e69f2`。這輪依 [VA-R06](../../fixtures/voice-customer-service/cases-86.json#L8178)、[工具契約 §2、4、9](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 及[定位契約](../../../docs/02-architecture/target-voice-multilingual-and-conversational-geo.md#L228) 修復四項退修，永久回歸測試見 `recovery.test.ts` 的 `VA-R06 AH`–`AK`。

| Finding／驗收項                                                  | 原始碼依據與修改位置                                                                                                                                                                                                 | 舊版重現 → 修正版結果                                                                                                             | 命令、退出碼與證據位置                                                                                                                                    | 未驗項與具體限制                                                                                                                                               |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1（P1），`VA-R06 AH`，同行程更正或重連重驗時拆出重複操作／同時段 | `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`（`samePlaceEditOnly`、`distinctTiming`、`savePreparedProposal`）：通話鎖內對所有含工作或 V0147 位置列的訂車比對既有草稿、更新位置列及已耗用行程收據  | 舊版 `138e991a4213` 探針 8 敗 4 過（`before.log`，exit 1）→ 修正版探針 12/12 過；新增 `VA-R06 AH` 13 例對舊版失敗 → 新版 13/13 過 | `bash "$E/review.sh"`（exit 0，`probe-current.log`）、`old.mjs`（exit 1，`old-final.log`）、`vitest -t 'VA-R06 (AH\|AI\|AJ\|AK) '`（exit 0，`delta.log`） | 僅行程內 Wire 與假 DB；未驗真實 PostgreSQL 交易鎖及回滾，HTTP/PBX/Geo/身分/資格/訂單為替身。                                                                   |
| 2（P2），`VA-R06 AI`，重連後用原 `call_id` 重送已核對之完整重驗  | `apps/voice-media-worker/src/server/native-provider-recovery.ts`（`revalidationTarget`、`restoredDrafts`、`projectPreparation`、`canReusePrepareId`）：僅限本代已核對完整重驗目標放行一次，保留 `targets` 供多代續驗 | 舊版探針 4 敗 6 過 → 修正版探針 10/10 過；新增 `VA-R06 AI` 16 例對舊版失敗 → 新版 16/16 過                                        | 同上（`probe-current.log`、`old-final.log`、`delta.log`）                                                                                                 | 僅行程內模擬斷線重連，未連真實 OpenAI / Gemini 模型或撥號。                                                                                                    |
| 3（P2），`VA-R06 AJ`，定位 CAS 已落地但回應前斷線                | `apps/voice-media-worker/src/server/native-provider-recovery.ts`（`locationUpdateLookup`、`trackPreparation`、`restoreLocation`）：僅對已派送且與權威 `get_operation_status` 單次版本躍遷相符的欄位恢復              | 舊版探針 6 敗 6 過 → 修正版探針 12/12 過；新增 `VA-R06 AJ` 17 例對舊版失敗 → 新版 17/17 過                                        | 同上（`probe-current.log`、`old-final.log`、`delta.log`）                                                                                                 | 僅模擬 HTTP 回應延遲後關閉行程內 Wire，未開 listener 或真實 Geo 網路呼叫。                                                                                     |
| 4（P1），`VA-R06 AK`，首代將 collecting 定位錯綁至非訂車工具     | `voice-domain-tool-ports.ts`（`savePreparedProposal` `initialWrite` 與 `voice.location_task` `FOR SHARE` 檢查）及 `native-provider-recovery.ts`（`NativeTasks.rejection`）：配置 intent 前核對種類，保留合法 AE 改單 | 舊版探針 8 敗 16 過 → 修正版探針 24/24 過；新增 `VA-R06 AK` 30 例對舊版失敗 → 新版 30/30 過                                       | 同上（`probe-current.log`、`old-final.log`、`delta.log`）                                                                                                 | 依記憶體替身模擬 `voice.location_task` 查詢（已同步更新 `recovery.test.ts` 與 `qualified-readback-composition.test.ts` 的 SQL 替身）；真實 PG 查詢待整合環境。 |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 上述兩支產品檔案及兩支測試檔案（未觸及 `write_scopes` 以外檔案）                                                                                                                                                     | 本輪與前四輪探針全過（58、28、29、38、33）；專項 854/854；完整 37 檔 1657/1657（0 敗、0 略過）                                    | 專項 `focused.log`（exit 0）、37 檔 `combined.log`（exit 0）、`cmd55.sh` & `cmd50.sh`（exit 0，見 `rework-138e991a42/results.log`）                       | 既有轉接替身缺快照方法警告仍在；未開服務、DB、Docker 或瀏覽器，未撥號、連真 provider、部署或計費；F4 留給 `VCS-INTEGRATION-001`。                              |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 → `dev`，分支 `codex/voice-w7-provider-session-recovery-20261212`                                                                                                                                           | 本機 `HEAD`、遠端分支與 PR head 一致性及 merge-tree 已於交接前核對                                                                | `candidate.sha`、`candidate-identity.log`、`confirmed-pr.json`（位於 `.local/voice-w7-provider-recovery-20261212/rework-138e991a42/`）                    | 同 SHA Codex2 獨審、受保護 CI 與 `dev` 合併待 GitHub bus 收錄。                                                                                                |

### 本輪證據與重跑

增量證據存於主工作區 `.local/voice-w7-provider-recovery-20261212/rework-138e991a42/`（未複製大型歷史日誌）。最終候選 SHA、退出碼與交接身份檢查紀錄於該目錄下的 `candidate.sha`、`results.log` 與 `candidate-identity.log`。

## PR #3968 CI (integration trunk) VOICE-R03 真實 PostgreSQL 整合回歸修復

候選 `7aa58023935bcf3ea879b481487610dba5e2ab47` 通過 `CI` run `49645803586` 與 `Claude2` 獨審，但在 `CI (integration trunk)` run `49645803787` job `152945203210`（`integration` 步驟 `Run VOICE-R03 real PostgreSQL regression suite (no-skip gate)`）出現 36 敗 / 195 過（共 13 檔，5 檔失敗）。本輪僅修改 `write_scopes` 內 `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`、`tests/unit/voice-w7-provider-recovery-20261212/recovery.test.ts` 與本文，並於 `recovery.test.ts` 新增 34 例 `VA-R06 AL` 正／負向回歸測試。交審完整 SHA 見 `.local/voice-w7-provider-recovery-20261212/rework-7aa5802393/candidate.sha`、`results.log` 及 handoff。

| Finding／驗收項                                                          | 原始碼依據與修改位置                                                                                                                                                                                                                        | 舊版重現 → 修正版結果                                                                                                                                              | 命令、退出碼與證據位置                                                                                                                                         | 未驗項與具體限制                                                                                                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| CI `152945203210` (1)，缺 `getDialogueSnapshotRestoration`（32 例）      | `voice-domain-tool-ports.ts`（`hasDialogueSnapshot`、`readSessionTasks`）：`sessions: {} as never` 時，若為首代且 `sessionRepository.findLatestDialogueSnapshot` 無快照則回 `null`；若存在快照或 `gen > 1` 仍維持嚴格拒絕                   | 舊版 `7aa58023935b` `VA-R06 AL` 該組 9 敗 0 過（`before-al.log`，`TypeError`）→ 修正版 9/9 過（正例 3 過、負例 6 嚴格拒絕）                                        | `vitest run -t 'VA-R06 AL'`（`before-al.log` exit 1 → `after-al.log` exit 0）                                                                                  | 僅行程內記憶體替身驗證；`r03-history-order-auth`、`r03-qualification`、`w7-r03-journey-geo` 真實 PG 套件待交接後 `CI (integration trunk)` 重跑。 |
| CI `152945203210` (2)，首代無快照 `sessionVersion` 遞增（4 例）          | `voice-domain-tool-ports.ts`（`handleResolveLocation` `versionMismatch`、`savePreparedProposal` `directGen1NoSnapshot`）：首代無快照允許 `session.sessionVersion >= trusted.sessionVersion`，保留回退、鎖內比較及 `gen > 1`／有快照嚴格檢查 | 舊版 `7aa58023935b` `VA-R06 AL` 該組 4 敗 6 過 → 修正版 10/10 過（含 `resolve_location`、`prepare_booking_change`、`prepare_callback` active/wait）                | 同上（`before-al.log` → `after-al.log` exit 0）                                                                                                                | `r03-callback-recipient`、`w7-r03-handoff-recovery`（VA-H05/H10/H11）真實 PG 套件待 hosted CI 驗證。                                             |
| CI `152945203210` (3)，首代無快照 `trustedContext`／編輯／多單／孤兒定位 | `voice-domain-tool-ports.ts`（`savePreparedProposal`：`directGen1NoSnapshot` 允許省略 `trusted.resourceScopeId`/`routeProfileVersion`（仍嚴查 `claims`）、`directGen1Edit`、`separate`、`orphanSeededStops`）                               | 舊版 `7aa58023935b` `VA-R06 AL` 其餘 15 例 5 敗 10 過 → 修正版 15/15 過（`VA-L01` 同任務改單、`VA-B11`/`VA-L04` 多單、`r03-qualification` 無 `task_ref` 定位）     | 同上（`before-al.log` → `after-al.log` exit 0）；整體 `VA-R06 AL` 18 敗 16 過 → 34/34 過                                                                       | 同上；所有 `gen > 1`、有快照、版號回退、跨 scope 與錯綁檢查維持嚴格拒絕。                                                                        |
| `voice_w7_provider_session_recovery_20261212_offline_regression`         | 僅修改上述 3 支 `write_scopes` 內檔案                                                                                                                                                                                                       | 專項 `recovery.test.ts` 888/888 過；37 檔相關單元套件 1691/1691 過（0 敗、0 略過）；前輪 58 例探針 58/58 過；型別、lint、Prettier、diff、trailers、merge-tree 全過 | `focused.log`、`combined.log`、`probe-prev.log`、`cmd55.log`、`results.log`（均 exit 0，存於 `.local/voice-w7-provider-recovery-20261212/rework-7aa5802393/`） | 未開 listener、產品服務、Docker、PG 或瀏覽器，未撥號、連真 provider、部署或計費；F4 留給 `VCS-INTEGRATION-001`。                                 |
| `same_sha_review_ci_dev_merge`                                           | PR #3968 → `dev`，分支 `codex/voice-w7-provider-session-recovery-20261212`                                                                                                                                                                  | 本機 `HEAD`、遠端分支與 PR head 一致性及 merge-tree 已於交接前核對                                                                                                 | `candidate.sha`、`candidate-identity.log`、`confirmed-pr.json`（位於 `.local/voice-w7-provider-recovery-20261212/rework-7aa5802393/`）                         | 同 SHA `Claude2` 獨審、受保護 CI（含 VOICE-R03 PG gate）與 `dev` 合併待 GitHub bus 收錄。                                                        |

### 本輪證據與重跑（`7aa58023935b` 退修）

增量證據存於主工作區 `.local/voice-w7-provider-recovery-20261212/rework-7aa5802393/`（未複製大型歷史日誌）。最終候選 SHA、退出碼與交接身份檢查紀錄於該目錄下的 `candidate.sha`、`results.log` 與 `candidate-identity.log`。

## PR #3968 CI (integration trunk) 首代直接寫入 `voice.location_task` 選點驗證修復（`d7f5c18c5804`）

候選 `d7f5c18c58047613f1489e5b3bd4ccb51177a708` 通過 `CI` 檢查與 `Claude2` 獨審，並在 `CI (integration trunk)` run `49673674666` job `153009604576`（`integration`）中使 13 支 PG 套件全數通過（222/222），僅餘 2 支套件共 16 例失敗：`tests/integration/voice-customer-service/r03-qualification.integration.test.ts`（14 敗）與 `dev` 新增的 `r03-caller-number-admission.integration.test.ts`（2 敗），皆因 `savePreparedProposal` 呼叫 `selectedStopOwners` → `validSelection(row)` 時無條件要求 `resolvedLocation.locationRef`、`selectedCandidateRef` 與非空 `candidates`，拒絕了首代無對話快照直接透過 `upsertLocationTask` 或 SQL 寫入的合法 `voice.location_task` 列。

另同次 run `49673674666` 之 `dependency-security`（job `153009604748`）因新發布的 repo-wide `semver` ReDoS 弱點公告（ID `1253088`、`1253089`）失敗；`package.json`、`pnpm-lock.yaml` 與 `tools/ci/dependency_security.py` 皆不在本任務 `write_scopes` 內且 PR #3968 未修改該等檔案，本輪嚴守範圍不予觸碰。

| Finding／驗收項                                                  | 原始碼依據與修改位置                                                                                                                                                                                                                                                                                                                                        | 舊版重現 → 修正版結果                                                                                                                                                                                                                                                            | 命令、退出碼與證據位置                                                                                                                                         | 未驗項與具體限制                                                                                                                                           |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI `153009604576`：首代無快照直接寫入 `voice.location_task` 遭拒 | `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`（`validSelection`、`selectedStopOwners`、`savePreparedProposal`）：僅於 `directGen1NoSnapshot` 時放行無 `candidates` 且 `resolvedLocation.selectedCandidateId` 有效之直接寫入列；維持 `gen > 1`、存在快照、`locationRef` 不一致、已拒絕／錯配候選、過期與 `readCollectingLocation` 嚴格拒絕 | 舊版 `d7f5c18c5804` `VA-R06 AM` 3 正例全敗（`RESOURCE_NOT_ACCESSIBLE`）、14 負例通過（`before-am.log`，exit 1）→ 修正版 17/17 過（`after-am.log`，exit 0）                                                                                                                       | `vitest run -t 'VA-R06 AM'`（`before-am.log` exit 1 → `after-am.log` exit 0）；`VA-R06 AL` 34/34 過（`after-al.log` exit 0）                                   | 僅行程內記憶體替身驗證；`r03-qualification` 與 `r03-caller-number-admission` 真實 PG 套件待交接後 hosted `CI (integration trunk)` 重跑驗證。               |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 僅修改 `write_scopes` 內 `voice-domain-tool-ports.ts`、`recovery.test.ts`（新增 17 例 `VA-R06 AM`）與本 `README.md`                                                                                                                                                                                                                                         | 專項 `recovery.test.ts` 905/905 過；37 檔相關單元套件 1708/1708 過（0 敗、0 略過）；`contracts`/`control-plane-auth` build 及 `voice-media-worker`/`api`/測試 `tsc` 0 diagnostics；Prettier、`eslint --max-warnings=0`、`git diff --check`、commit trailers 與 `merge-tree` 全過 | `focused.log`、`combined.log`、`typecheck.log`、`checks.log`、`results.log`（均 exit 0，存於 `.local/voice-w7-provider-recovery-20261212/rework-d7f5c18c58/`） | 既有轉接替身缺快照方法警告仍在；受 VM 限制未開 listener、產品服務、Docker、PG 或瀏覽器，未撥號、連真 provider、部署或計費；F4 留給 `VCS-INTEGRATION-001`。 |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 → `dev`，分支 `codex/voice-w7-provider-session-recovery-20261212`                                                                                                                                                                                                                                                                                  | 本機 `HEAD`、遠端分支與 PR head 三方 SHA 一致性及 `merge-tree` 已於交接前核對                                                                                                                                                                                                    | `candidate.sha`、`candidate-identity.log`、`confirmed-pr.json`（位於 `.local/voice-w7-provider-recovery-20261212/rework-d7f5c18c58/`）                         | 同 SHA `Claude2` 獨審、受保護 CI（含 2 支 PG 套件重跑；另 repo-wide `semver` `dependency-security` 獨立於本任務 scope）與 `dev` 合併待 GitHub bus 收錄。   |

### 本輪證據與重跑（`d7f5c18c5804` 退修）

增量證據存於主工作區 `.local/voice-w7-provider-recovery-20261212/rework-d7f5c18c58/`（未複製大型歷史日誌）。最終候選 SHA、退出碼與交接身份檢查紀錄於該目錄下的 `candidate.sha`、`results.log` 與 `candidate-identity.log`。

## PR #3968 CI Canonical consistency 路徑引用修復（`bbc2093efc5f`）

候選 `bbc2093efc5f9d72913b845d62fec2d0d0e75764` 在 `CI` run `49679067733` job `153025830483`（`Canonical consistency`）因本文件第 624 行引用了合併於 `origin/dev` 但不存在於 PR 分支 `HEAD` 工作樹的 `r03-caller-number-admission.integration.test.ts` repo-rooted 路徑而出現 `cited-paths: 1 finding(s)` 失敗。本輪僅調整 `tests/unit/voice-w7-provider-recovery-20261212/README.md` 的引用寫法並補齊本節紀錄，未改動任何產品碼或測試邏輯。

| Finding／驗收項                                                  | 原始碼依據與修改位置                                                                                    | 舊版重現 → 修正版結果                                                                                                                          | 命令、退出碼與證據位置                                                                                                                                                                                                             | 未驗項與具體限制                                                                                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| CI `153025830483`：`Canonical consistency` `cited-paths`         | `tests/unit/voice-w7-provider-recovery-20261212/README.md` 第 624 行改以不帶 repo-rooted 前綴的檔名引用 | 舊版 `bbc2093efc5f` `cited-paths: 1 finding(s)`（exit 1）→ 修正版 `0 finding(s)`，`[consistency] OK`（exit 0）                                 | `python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`（`before-consistency.log` exit 1 → `after-consistency.log` exit 0，存於 `.local/voice-w7-provider-recovery-20261212/rework-bbc2093efc/`） | 本輪僅修正 Markdown 路徑引用，未重跑其他非變更套件。                                                                                |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 相對 `bbc2093efc5f` 僅修改 `tests/unit/voice-w7-provider-recovery-20261212/README.md`                   | 專項 `recovery.test.ts` 重跑 905/905 過（exit 0）；`prettier --check`、`check_canonical_consistency.py`、`git diff --check`、`merge-tree` 全過 | `focused.log`、`after-consistency.log`、`results.log`（均 exit 0，存於 `.local/voice-w7-provider-recovery-20261212/rework-bbc2093efc/`）                                                                                           | 受 VM 限制未開 listener、產品服務、Docker、PG 或瀏覽器，未撥號、連真 provider、部署或計費；F4 留給 `VCS-INTEGRATION-001`。          |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 → `dev`，分支 `codex/voice-w7-provider-session-recovery-20261212`                              | 本機 `HEAD`、遠端分支與 PR head 三方 SHA 一致性及 `merge-tree` 已於交接前核對                                                                  | `candidate.sha`、`candidate-identity.log`、`confirmed-pr.json`（存於 `.local/voice-w7-provider-recovery-20261212/rework-bbc2093efc/`）                                                                                             | 同 SHA `Claude2` 獨審、受保護 CI（含 `Canonical consistency` 與 `CI (integration trunk)` PG gate）與 `dev` 合併待 GitHub bus 收錄。 |

### 本輪證據與重跑（`bbc2093efc5f` 退修）

增量證據存於主工作區 `.local/voice-w7-provider-recovery-20261212/rework-bbc2093efc/`（未複製大型歷史日誌）。最終候選 SHA、退出碼與交接身份檢查紀錄於該目錄下的 `candidate.sha`、`results.log` 與 `candidate-identity.log`。

## PR #3968 合併最新 `dev`（`4630a8978c83`）與跨任務整合回歸修復（`e8a57799b1de`）

已將 `origin/dev` 最新提交 `4630a8978c83f788547eede5b52b23f4473b594b`（含 `#4058` `semver` 弱點修正及 `#4028`、`#4039`、`#4043`）以 `--no-ff` 合併至 PR #3968 分支 `codex/voice-w7-provider-session-recovery-20261212`（merge commit `a4fdd967ec77727ec6be12711543f8919ee0faf7`），未觸及 `package.json`、`pnpm-lock.yaml` 或 `gemini-live-duplex-session.ts`。合併前已核對現行並行任務寫入範圍：`VOICE-UNKNOWN-TOOL-REPLY-20261216`（`backlog`）之 `gemini-live-duplex-session.ts`／未知工具回覆邏輯未觸碰；`VOICE-LOCATION-SELECT-GUIDANCE-20261216`（PR #4059）於 `voice-domain-tool-ports.ts` 僅修改 `rejected`、`handleResolveLocation` 回傳值與 `prepare_*`，與本輪 `store.upsertLocationTask` 交易條件完全不重疊。

| Finding／驗收項                                                  | 原始碼依據與修改位置                                                                                                                                                                                                                                                                     | 舊版重現 → 修正版結果                                                                                                                                                                                         | 命令、退出碼與證據位置                                                                                                                                                   | 未驗項與具體限制                                                                                                                      |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Shard 1/4：`controller-budget-probe.test.ts` 4 例失敗            | `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`（`handleResolveLocation` `store.upsertLocationTask` 新增 `useLocationTx`：僅對未覆寫 `upsertLocationTask` 或已覆寫 `withTransaction` 的儲存庫開啟交易）                                                                  | 合併基線 `a4fdd967ec77` 4 敗 1 過（`TypeError: this.pool.connect is not a function`，`before-probe.log` exit 1）→ 修正後 `voice-r03-geo-ports-20261211` 3 檔 29/29 過（exit 0）                               | `timeout 120s pnpm exec vitest run --maxWorkers=2 tests/unit/voice-r03-geo-ports-20261211`（`before-probe.log` exit 1 → `after-probe.log` exit 0）                       | 本機無 PostgreSQL，僅離線探針；真實 PG 保留由 hosted `CI (integration trunk)` 驗證。                                                  |
| Shard 4/4：`recovery.test.ts` 30 例失敗（與 `#4039` 語意衝突）   | `apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts`（`pendingToolCalls` 改為同世代隔離重播檢查與 `reconnect()` 重設 `argumentRecovery`/`correctionAttempted`）及 `recovery.test.ts`（4 組同世代複用相同 wire `call_id` 案例改以獨立連線分測正負斷言） | 合併基線 `a4fdd967ec77` 30 敗 875 過（`before-recovery.log` exit 1）→ 修正後 `recovery.test.ts` 909/909 過（exit 0），相關 9 套件（含 `#4039` `providers.test.ts` 75/75 與 `openai.test.ts` 10/10）176/176 過 | `vitest run --maxWorkers=2 tests/unit/voice-w7-provider-recovery-20261212`（`before-recovery.log` exit 1 → `after-recovery.log` exit 0）與 `after-related.log`（exit 0） | 僅行程內 WebSocket 與替身；保留 `#4039` 同連線 wire `call_id` 去重語意，未開啟真實 provider 連線。                                    |
| `voice_w7_provider_session_recovery_20261212_offline_regression` | 僅修改 `write_scopes` 內 4 檔（`openai-realtime-duplex-session.ts`、`voice-domain-tool-ports.ts`、`recovery.test.ts` 與本 `README.md`）                                                                                                                                                  | `recovery.test.ts` 909/909、`voice-r03-geo-ports-20261211` 29/29、相關 9 套件 176/176、`tsc`（測試組態）、`eslint`、`prettier` 全數 exit 0                                                                    | `after-recovery.log`、`after-probe.log`、`after-related.log`、`typecheck-test.log`、`eslint.log`（存於 `.local/voice-w7-provider-recovery-20261212/rework-e8a57799b1/`） | 未開 listener、產品服務、Docker、PG 或瀏覽器，未撥號、連真 provider、部署或計費；F4 留給 `VCS-INTEGRATION-001`。                      |
| `same_sha_review_ci_dev_merge`                                   | PR #3968 → `dev`，分支 `codex/voice-w7-provider-session-recovery-20261212`                                                                                                                                                                                                               | 本機 `HEAD`、遠端分支與 PR head 三方 SHA 一致性及 `merge-tree` 已於交接前核對                                                                                                                                 | `candidate.sha`、`remote-head.txt`、`confirmed-pr.json`（位於 `.local/voice-w7-provider-recovery-20261212/rework-e8a57799b1/`）                                          | 舊 SHA `e8a57799b1de` 核准因合併新 SHA 失效，待 `Claude2` 同 SHA 獨立重審、受保護 CI（含 `dependency-security` 與 PG）及 `dev` 合併。 |

### 本輪證據與重跑（`e8a57799b1de` 合併 `dev`）

增量證據存於主工作區 `.local/voice-w7-provider-recovery-20261212/rework-e8a57799b1/`（未複製大型歷史日誌）。最終候選 SHA、退出碼與交接身份檢查紀錄於該目錄下的 `candidate.sha`、`remote-head.txt`、`confirmed-pr.json` 與各測試日誌。

## C02／V07 省略 task_ref 的選點與斷線恢復

`VOICE-RECOVERY-OMITTED-TASKREF-20261220` 承接 [#4072 的 C02](https://github.com/ajoe734/drts-fleet-platform/blob/ba38f088d0754113bc508a45f8beb064e0925537/docs/03-runbooks/project-supervisor-continuation-20261220.md#c02) 與 #4070。基線為 `e2f6756b9855e9c8d8cf812bf9fb5186e1fb338d`，最小重現為 `f22fd0584c98b4f2e13cd12a64bfc9d94a7babc9`，產品修正為 `5e119f1b5f98ff9ac2df4e64b9828159a553b4c5`。最終測試版本與候選 SHA 記在本卡 handoff 和主工作區 `.local/voice-recovery-omitted-taskref-20261220/` 的 `candidate.sha`、`identity.log`。

`recovery.test.ts` 的 `omittedTrip` 經 `locationCall`、正式 native route、`VoiceToolGatewayService`、`VoiceDomainToolPorts` 和 `VoiceLocationService.executeConversationalResolve`。測試用記憶體替代 PBX、provider 傳輸、HTTP、Geo 供應商與資料庫，保留工具驗證、選點、提案、快照寫入和重連投影的正式程式。資料庫鎖、唯一性及其他提案占用選點的 SQL 須由 hosted PG 驗證。

| 情境／驗收項                               | 程式依據與修正                                                                                                                                                                                     | 基線與修正結果                                                                                                                     | 命令、退出碼與證據                                                                                       | 未驗項                                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 第二地點、同欄位重搜                       | `search` 每次省略參照都取得新的 task 和 location task。V0147 的唯一索引以 session、task、field 區分。保留 `NativeTasks.recordLocation` 的 `prior \|\| issued`。                                    | 舊版兩例均過。每次搜尋及選點皆寫快照，重連只讀。以恢復的兩個選點省略 task 準備訂車，只建立一項操作。                               | 下方專項，`baseline.log` 兩過，`focused.log` 退出 0                                                      | 真通話留 C04                                                                                           |
| 已合併的提案更正選點後斷線                 | 提案有獨立 task，原投影只按該 task 找地點。`rememberMergedStops` 以獲准的兩個選點記住各自的定位列。`recordLocation` 和 `restoreLocation` 停用舊提案，`projectPreparation` 只取通過重新核對的欄位。 | 舊版預期新上車點卻收到原參照。修正後上下車更正都沿用原 operation。選點落地但回應中斷時，只查狀態，不重送也不加寫快照。             | 同一最小案例 `baseline.log` 1 敗 2 過，退出 1 → `corrected.log` 3 過，退出 0。擴充後見 `focused.log`     | 離線模擬斷線                                                                                           |
| 雙趟、錯誤歸屬、版本、效期、終態           | `restoreLocation`、`projectPreparation`、`rejection` 與 gateway。只追蹤同一通話內已確認來源的定位列，保留原 task 歸屬。                                                                            | 去程更正不改回程。跨通話、錯 task、過期、舊版本、待重選時移除失效欄位，只留部分提案。拒絕過時 select、挪用另一趟選點和已綁單重試。 | `focused.log` 共 12 過，另 909 例由篩選排除。下方整體回歸 `combined.log` 10 檔 1001 過，零跳過，均退出 0 | PG 另驗                                                                                                |
| `same_sha_independent_review_ci_dev_merge` | 分支 `codex2/voice-recovery-omitted-taskref-20261220`，PR 目標 `dev`                                                                                                                               | 本機 Worker 與測試型別、ESLint 均通過                                                                                              | 下方命令，`contracts-build.log`、`worker-typecheck.log`、`typecheck.log`、`lint.log` 均退出 0            | 待 Codex 同 SHA 獨審與 GitHub bus 收錄完整 CI、合併。本機未啟服務、PG、瀏覽器或付費 provider，未部署。 |

在重現提交和候選各自執行第一條 Vitest 命令即可比較。其餘為候選的離線回歸範圍。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
src=apps/voice-media-worker/src/server/native-provider-recovery.ts
timeout 120s pnpm exec vitest run --maxWorkers=1 "$dir" -t "C02 omitted task_ref"
timeout 300s pnpm exec vitest run --maxWorkers=2 --testTimeout=20000 "$dir" \
  tests/unit/voice-w7-provider-{turn,wire}-20261212 \
  tests/unit/voice-location-select-guidance-20261216 tests/unit/voice-r03-geo-ports-20261211
timeout 150s pnpm --filter @drts/contracts build
timeout 180s pnpm --filter @drts/voice-media-worker typecheck
timeout 240s pnpm exec tsc --project "$dir/tsconfig.json" --incremental false --noEmit
timeout 180s pnpm exec eslint --max-warnings=0 "$src" "$dir/recovery.test.ts"
timeout 90s pnpm exec prettier --check "$src" "$dir/recovery.test.ts" "$dir/README.md"
```

### PR #4227 退修後的旅程歸屬驗證

Codex 退回 `b543dc34ec4d47c9b32695dce9456355309ee9c1`（generation `e5504dc4060a410aa967c9646b5ab23e`）。以下沿用 `preparedOmittedTrip()`，讓第一趟 A 先採用兩個分別搜尋的地點。斷線後從 `dialogue_restored` 按 task 核對草稿，再把可用的 `revalidation` 原樣送回正式工具。只有第二趟 B 使用過某列的新選點時，A 才失去該列的追蹤權。單趟更正和來源各自獨立的雙趟仍可恢復。

| 情境／驗收項                               | 依據與修正                                                                                                                                                                   | 舊版重現 → 修正版結果                                                                                                                                   | 命令與證據                                                                 | 限制                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| B 採用 A 某列的新選點                      | `native-provider-recovery.ts` 的 `rememberMergedStops` 從其他草稿移除已轉用的欄位。兩欄都轉移時保留空紀錄，避免回填舊參照。`restore` 先核對所有操作再產生投影。              | 上車、再更正、下車、兩欄、B 回覆遺失共 5 例，原先 A 也收到完整呼叫。修後 A 只剩 `partial_preparation`，B 依新選點續用自己的 operation。再次斷線仍隔離。 | `baseline.log` 退出 1 → `af4905459` 的 `transfers-final.log` 17 過，退出 0 | 只驗提案，未確認或建單                                                                 |
| B 直接綁定原上車 task 且遺失回覆           | 快照仍標記 collecting。`NativeTasks.bind` 在正常回覆及查回 operation 時一併移除占位資格。                                                                                    | `e5f3a09aa` 重現 A 仍取得 B 上車點。修後只有 B 能用此列，補寫一次中斷的快照。                                                                           | `bound-baseline.log` 1 敗，退出 1 → `d254eb8c7` 的 `focused.log` 通過      | 模擬已落地、尚未回覆時斷線                                                             |
| 改用 A 訂車 task 搜尋上車或下車            | `voice-domain-tool-ports.ts` 的 `savePreparedProposal` 核對 `sameTask`、`unboundSelectedStops` 和自有定位列。`projectPreparation` 一旦見到自有列，就只從本 task 取兩個地點。 | 原先兩例都混入另一個占位地點。修後只留已選欄位。手動混用仍遭拒且不寫快照。補齊同 task 另一點後再重連，兩例都可沿原 operation 重提。                     | `baseline.log` 退出 1 → `5656aba4e` 的 `corrected.log` 7 過，退出 0        | API、資料表和契約未改                                                                  |
| C02 原正反例及整體回歸                     | 保留 `recordLocation` 的 `prior \|\| issued`、版本與效期檢查。正式 route、gateway、domain 和 Geo，沿用上節替身範圍。                                                         | 退修版新增 8 例皆敗。修正版 C02 共 20 過（篩除 909 例）。10 檔全部 1,009 過，零跳過，含跨通話、跨旅程、過期、舊版本與已綁單拒絕。                       | `old-all.log` 退出 1 → `focused.log`、`regression.log` 均退出 0            | PG 鎖及其他提案占用選點的 SQL 待 hosted 驗證                                           |
| `same_sha_independent_review_ci_dev_merge` | PR #4227 → `dev`，最終 SHA、遠端與 PR head 見 `identity.log` 及原任務 handoff                                                                                                | contracts 建置、Worker 和測試型別、ESLint、Prettier 通過                                                                                                | `contracts-build.log`、`checks-{worker,test,lint,format}.log` 均退出 0     | 待 Codex 同 SHA 獨審、完整 CI 及合併。未在 VM 啟服務或瀏覽器，未部署，真實通話留 C04。 |

主工作區增量證據在 `.local/voice-recovery-omitted-taskref-20261220/rework-b543dc34/`。環境為 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。實作與測試版本為 `d254eb8c78c3674085f2522f950405b4ef013932`。每份檢查日誌記錄當時的 HEAD、檔案 blob、命令及退出碼。

在測試提交 `6d1839e75` 與修正提交 `5656aba4e` 對照第一條命令，在 `e5f3a09aa` 與修正版對照第二條。另以 `timeout 120s node --input-type=module` 執行 `vitest/node` 的 `startVitest`，只在記憶體載入退修 SHA 的 Worker 原始碼，以最終測試檔重跑八例。完整命令與實際載入的 `REVIEWED_WORKER` 見 `old-all.log`。整體回歸和靜態檢查沿用上節命令，兩組 Vitest 均加 `--no-cache`。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref (transfers|requires)'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref transfers.*lost reply on pickup task'
```

### PR #4227 再審後的單站借用與轉用

Codex 獨審退回 `3d325f5b86086390c9d743576909853e85dcac1d`（generation `c786095ee1454a4c818bfd0d03ca6e8b`）。前一版 `b543dc34ec4d47c9b32695dce9456355309ee9c1` 的雙占位轉用、直接綁定遺失回覆與自有列隔離 8 例保留。本次差異在於新旅程 B 的另一站來自已有 operation 的 C。舊 Worker 要求兩站都還在 collecting，漏記整組來源。

最小重現見 `1f28ea711641c13d2c29d518e817ce14f447e7b4` 的 `prepareWithBorrowedStop`。沿用上節正式 route、gateway、domain、Geo 與儲存替身。C 以同 task 選 End、Start 並提案。B 省略 task，採用 Elsewhere 與 C 的另一站。重搜同列改選 Station 後斷線，B 仍收到原 Elsewhere。若先用 `preparedOmittedTrip` 讓 A 使用該列，B 提案成功後 A 也收到 B 的選點。上下車各按 task 核對 `dialogue_restored`。

`VoiceDomainToolPorts.savePreparedProposal` 的 `distinctTrip` 和 `compared` 允許不同旅程借用既有站點。續提時除了自有列與合格的 `unboundSelectedStops` 外，兩個選點與時間必須符合原提案。V0147 的 `uq_voice_location_task_field` 以及 `VoiceBookingRepository.findResolvedLocationByRef` 只認該列現行的參照。未變更 API、資料表、工具契約或 `recordLocation` 的 `prior || issued`。

| 情境／驗收項                               | 原始碼依據與修正                                                                                                                                                                         | 舊版重現 → 修正版結果                                                                                                                      | 命令與證據                                                                                                                 | 限制                                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| B 採用 A 的新選點並借用 C 另一站           | `NativeTasks.rememberMergedStops` 按欄移除先前追蹤該列的草稿。只有兩個獨立占位可跟隨更正。                                                                                               | A 原先有完整呼叫。修後只留其餘欄位與 `partial_preparation`。B 可原樣續提，保留 operation。提案回覆遺失只補寫一次，再更正、再次重連仍隔離。 | `baseline.log` 4 敗 → `fca0b6362` 的 `transfer-corrected.log` 通過                                                         | 只恢復已核准的提案                                                                                   |
| B 任一站更正或失效                         | `projectPreparation` 核對定位列與原提案的 `location_ref`。自有列仍優先。                                                                                                                 | 原本 6 例帶回過時選點，2 個未更正對照通過。修後失效欄位移除，手動送出舊值或替換值仍遭拒，沒有額外提案或快照。                              | `baseline.log` 合計 10 敗 2 過，退出 1 → `transfer-corrected.log` 12 過，退出 0                                            | API 仍負責最終授權                                                                                   |
| 斷線前讀回、重選已落地但回覆中斷           | `invalidateLocation` 可找到借用列的提案。`restoreLocation` 驗證中斷寫入，`holdToolReply` 只延遲傳輸。                                                                                    | 兩例舊提案讀回原本為 ok，修後 Worker 先拒絕。另兩例恢復新版選點只查狀態，A、B 皆無完整呼叫。                                               | `old-all.log` 4 敗 → `1759c1c15` 的 `focused.log` 全過                                                                     | 未撥打真實電話                                                                                       |
| 已完成的旅程提供一站或兩站                 | `readCollectingLocation` 不提供終態列。`completedStops` 只取快照仍列出的已完成訂車列，須核回收據及後一趟的公開提案，原參照相同且未到期。`beginLocationEdit` 於送出終態列編輯時停用舊值。 | 退修版對過期、重選、快照移除 3 例錯給完整呼叫。第一版修正誤擋合法續提，含原 VA-R06 AD。修後有效者可沿用原 operation，原訂單仍只顯示收據。  | `regression.log` 1 敗，`169eb07a5` 的 `terminal-baseline.log` 2 敗 3 過，均退出 1 → `terminal-corrected.log` 23 過，退出 0 | 終態列不能重讀，效期取自同通話的選點結果。續提由 API 再驗資料庫現值。                                |
| C02 與相鄰套件                             | 程式與測試版本 `b67816ca83514bf55bc3bc191b726e30cae11aba`。保留跨 session、旅程、版本、過期及終態拒絕。                                                                                  | 退修版新增 20 例中 17 敗 3 過。修後 40 個 C02 和原 VA-R06 AD 共 41 過，另 908 例由名稱篩除。10 檔回歸 1,029 過，零跳過。                   | `old-final.log` 退出 1 → `focused-final.log`、`regression-final.log` 退出 0                                                | PG 鎖及提案占用查詢待 hosted CI                                                                      |
| `same_sha_independent_review_ci_dev_merge` | PR #4227 → `dev`，候選完整 SHA、遠端分支、PR head 以 `identity.log` 及 handoff 為準                                                                                                      | contracts 建置、Worker 與測試型別、ESLint、Prettier 均通過                                                                                 | `contracts-build.log`、`final-{worker,test,lint,format}.log` 均退出 0                                                      | 待 Codex 同 SHA 獨審、完整 CI 及合併。VM 未啟服務、PG、瀏覽器或付費 provider，未部署。真通話留 C04。 |

增量證據在主工作區 `.local/voice-recovery-omitted-taskref-20261220/rework-3d325f5b/`。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。第一條命令可在 `1f28ea711` 和 `fca0b6362` 對照最初 12 例。在最終測試上以 `timeout 120s node --input-type=module` 執行 `vitest/node` 的 `startVitest`，只在記憶體載入退修版 Worker。完整命令、載入的 SHA 與 blob 見 `old-final.log`。10 檔回歸和靜態檢查沿用本節開頭的限時命令，Vitest 加 `--no-cache`。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref borrowed stop'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref|VA-R06 AD a verified second departure'
```

### PR #4227 終態旅程先重選與自有搜尋首次中斷

Codex 獨審退回 `d54683f3d3d42399b3c5ba8f40edd7eeda6f06fc`（generation `aa57c58e700548fa93de8c1a30e174c9`）。上輪 `3d325f5b` 的單站轉用和 `b543dc34` 的兩項歸屬回歸保留。測試提交 `abec61965ce3d088f8e15a008b74038102de3e07` 沿用退修版 Worker、正式 native route、gateway、domain、Geo 與前述儲存和傳輸替身。主工作區增量證據位於 `.local/voice-recovery-omitted-taskref-20261220/rework-d54683f3/`。

1. `selectedTrip` 確認原提案後重連，先重選完成旅程的下車點，再改上車點或另搜上車點。另一趟省略 task 以兩個新值成功提案。原 `beginLocationEdit` 清除舊值後 `recordLocation` 丟棄新值，`rememberMergedStops` 只找到一站便漏掉另一站，完全找不到便原樣投影。V0147 同通話、旅程、欄位唯一，`findResolvedLocationByRef` 只認當前有效選點。`readCollectingLocation` 不提供終態列。只應讓獲准的另一趟原樣續提，不重開收據。
2. `preparedOmittedTrip` 合併分立搜尋的兩站後，首次在訂車 task 搜尋，`holdToolReply` 於寫入後延遲回覆至斷線重連。`native-voice-route.ts` 的 `onDispatch` 先於執行，舊連線不能再記錄結果。`locationUpdateLookup` 尚無舊列便略過，但 `savePreparedProposal` 已按 `ownLocationTaskRows` 排除使用兩個占位的續提。無法核實時只留該趟部分草稿，不虛構定位列或重播搜尋。

`baseline.log` 的下列命令為 5 敗 5 過，退出 1。新增 6 例只有兩站重選後仍有效的對照通過。其餘 945 例依名稱篩除。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref (borrowed stop from a completed|interrupted first own)'
```

| 情境／驗收項                               | 原始碼依據與修正                                                                                                                                                         | 舊版重現 → 修正版結果                                                                                                                                                           | 命令、退出碼與證據                                                                                                                   | 限制                                                                                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 已完成旅程先重選，另一趟才採用             | `recordLocation` 對已核回訂單的既有列核對 task、field、版本、效期和回覆關聯，僅保留有效選點供 `completedStops` 核對。不寫終態任務。                                      | 原先借一站漏值，借兩站後過期或再選仍投影舊值。修後有效時沿後一趟原 operation 續提。過期、替換、快照移除、回覆遺失均只保留可用欄位。舊參照遭 API 拒絕時沒有增加提案或快照。      | `baseline.log` 3 敗 → `d5a5f487c` 的 `terminal.log` 25 過，擴充後 `terminal-extended.log` 28 過，均退出 0                            | 完成列無法用 collecting 查回，依本通話收到的版本、快照列、收據與新提案證據核對，續提仍由 API 重新驗證。                                            |
| 兩站均無可核實來源，及不相關草稿           | `record` 以 `unverifiedSelections` 記下未能綁定的選點，只能阻止 `rememberMergedStops` 回填相同的參照。                                                                   | 兩站新列都不在快照時，退修版仍給完整呼叫。初修用整通電話是否有定位列判斷，誤擋無關的既有草稿。改為只看當前提案引用的選點後，前者保留部分，後者可正常續提。                      | `old-final.log`、`5fed42c70` 的 `unrelated-baseline.log` 均退出 1 → `6d2bf7d76` 的 `unrelated-corrected.log` 33 過，退出 0           | 無定位列的對照沿用既有具名站點替身，未核實參照不授予任何權限。                                                                                     |
| 合成後首次自有搜尋回覆中斷                 | `locationUpdateLookup` 追蹤已送出的首次搜尋，不推算列號或版本。`recordToolResult` 正常收到拒絕就清除待處理狀態。同 session 恢復時 `beginRecovery` 只撤除該趟的占位來源。 | 原本兩欄都帶回舊占位。修後上下車分測，連續兩次斷線仍只給部分草稿。未重送搜尋或補寫快照。手動送舊組合被拒，同 task 補齊後沿原 operation 續提。另一趟正常遭拒的搜尋不影響其草稿。 | `91d917abc` 的 `own-baseline.log` 5 敗，退出 1 → `eb12cd2b4` 的 `own-corrected.log` 含既有版本檢查 24 過，退出 0                     | 連線、Geo 供應商與外部儲存用替身。                                                                                                                 |
| C02 與相鄰套件                             | Worker 與測試提交 `e862e2e554f130fcfe6d14eccfca76a6d5b4ff20`。保留 `prior \|\| issued`、跨通話、跨旅程、舊版本、效期與已綁單拒絕。                                       | 退修版新增 13 例為 11 敗 2 過，篩除其餘 949 例。修後 C02 共 53 過，連同 VA-R06 AD 為 54 過，篩除其餘 908 例。10 檔共 1,042 過，零跳過。                                         | `old-final.log` 退出 1 → `focused-final.log`、`regression-final.log` 退出 0。另 `edge.log` 4 過，退出 0                              | 補充探針只在記憶體加測正對照、提案回覆遺失、錯誤版本與錯誤關聯，未計入 10 檔總數。                                                                 |
| `same_sha_independent_review_ci_dev_merge` | PR #4227 → `dev`，最終 SHA、遠端與 PR head 核對見 `identity.log` 與 handoff。                                                                                            | contracts 建置、Worker 與測試型別、ESLint 通過。初次 Prettier 指出 Worker 換行差異，調整後通過。                                                                                | `contracts-build.log` 退出 0，`first-format.log` 退出 1 → `final-{worker,test,lint,format}.log` 退出 0。候選重跑見 `candidate-*.log` | 待 Codex 同 SHA 獨審、完整 hosted CI 與合併。未啟動產品服務、PG、瀏覽器、付費 provider 或部署。PG 交易鎖與占用查詢待 hosted 驗證，真實通話留 C04。 |

Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。用 `timeout 120s node --input-type=module` 執行 `vitest/node` 的 `startVitest`，在最終測試中只替換記憶體內的 Worker 為退修版。`old-final.log` 含完整命令與載入的 Git blob，`edge.log` 含補充探針。上述篩選命令另以以下名稱執行，10 檔回歸與靜態檢查沿用 C02 開頭命令，Vitest 加 `--no-cache`。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref borrowed stop|VA-R06 AD a verified second departure'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref (interrupted first own|requires)|VA-R06 AJ'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref|VA-R06 AD a verified second departure'
```

### PR #4227 終態列重選遭拒，另一趟才借用

Codex 獨審退回 `7aab398b7377013c5bec07f24210da123bbaeba5`（generation `f641d992deba475486e307dcda0fb895`）。保留相鄰候選的驗證。上一輪處理成功換站與首次搜尋中斷。這次 `completedSelectedTrip` 先核回第一趟收據，`borrowAfterRejectedEdit` 在原列以正確版本選錯候選，再以明天的時間省略 task 建立第二趟。沿用上節正式呼叫路徑與替身。主工作區增量證據在 `.local/voice-recovery-omitted-taskref-20261220/rework-7aab398b/`。

1. `native-voice-route.ts` 的 `onDispatch` 先於 `recordToolResult`。`NativeTasks.beginLocationEdit` 在回覆前刪了選點。`VoiceLocationService.executeConversationalResolve` 核對通話、欄位及版本後，對不屬於該列的候選回覆 `RESOURCE_NOT_ACCESSIBLE`，沒有寫入。列、版本、選點和快照次數均未變。第二趟成功採用後，`rememberMergedStops` 找不到該站，再更正時 `invalidateLocation` 未停用借用者。API 只按寫入列的 task 停用草稿，`presentProposalConfirmation` 可接受漏擋的提案。測試停在回讀，第二趟未確認或建單。
2. V0147 的 `uq_voice_location_task_field` 以通話、旅程和欄位區分定位列。`readCollectingLocation` 無法查回終態列。一欄失去來源時重連漏掉合法站點，兩欄都失去來源時 `projectPreparation` 原樣回填已失效的呼叫。修正限於 Worker。保留列的歸屬以便停用借用者，區分寫入前拒絕、已寫入與不確定回覆。只讓另一趟採用已核實、列在快照且未過期的相同參照，不重開終態訂單。

`d5898e51eed4bde080ad1bbcc70b21fcf51be94a` 的 `read-baseline.log` 為 3 敗 1 過。加上斷線分支後，`d0de1ea81c39c6e6f544d8ec53ff6c3aed363918` 的 `baseline.log` 為 9 敗 2 過，兩次均退出 1，原 962 例依名稱篩除。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref rejected edit'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref (rejected edit|borrowed stop from a completed trip .*rejected)'
```

| 情境／驗收項                               | 原始碼依據與修改位置                                                                                                                                       | 退修版 → 修正版                                                                                                                                             | 命令與證據                                                                                                                                                                                            | 未驗項與範圍                                                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 第二趟借用後再次更正，斷線前要求回讀       | `beginLocationEdit` 保留列和原參照來識別借用者，派送時先標為未核實。`invalidateLocation` 可沿原列停用第二趟提案。                                          | 舊版 3 例各多一次 API 呼叫、播放和確認，提案進入 `awaiting_confirmation`。修後皆由 Worker 拒絕，三項增量為零，提案仍為 `prepared`。無前次拒絕的對照也通過。 | `read-baseline.log` 退出 1 → `bc67e2a03` 的 `corrected.log` 共 11 過，退出 0                                                                                                                          | 含另搜新上車點，播放以呼叫次數驗證。                                                                                   |
| 單站遭拒後合法續提，或兩站遭拒後失效       | `recordLocation` 和 `locationEditDidNotWrite` 核對工具、執行關聯、定位列、欄位、預期版本與 Geo 拒絕內容。`completedStops` 排除未核實列。                   | 原先單欄漏站 2 敗，兩欄遭拒後更正、過期、移出快照、回覆遺失 4 敗。修後合法呼叫沿原 operation 續提。失效只保留可用欄位，過期兩站皆移除。                     | `baseline.log` 退出 1 → `corrected.log` 退出 0                                                                                                                                                        | 查回第一趟收據、不重開。移出快照只驗投影，其他失效案例另驗舊值重提遭拒且無新增提案、快照。                             |
| 兩站都未核實                               | `rememberMergedStops` 仍能辨識來源，禁止用完整原呼叫補值。測試於正式 gateway 回覆後分別更動關聯、列、工具、版本或錯誤碼。                                  | 原先 5 例皆回填。修後皆只給部分草稿，未授予任何站點。                                                                                                       | `old-final.log` 退出 1 → `uncertain.log` 共 9 過，退出 0                                                                                                                                              | 異常回覆在傳輸替身注入。                                                                                               |
| 已落地的停靠限制與未落地的補選要求         | Geo 先以 CAS 寫入再回 `PICKUP_NOT_SERVICEABLE`。只跟進通過版本核對的列，捨棄不合格選點。`LOCATION_AMBIGUOUS` 要求補選接送點時核對原 task、欄位與未變版本。 | 退修版 3 敗。初修仍漏掉禁止停靠後改回合法候選，以及補選前的原站。修後不沿用已覆寫的舊站，後續有效選點和未變的原站皆可供已獲准的第二趟續提。                 | `58127582b` 的 `postwrite-baseline.log` 1 敗 1 過 → `82ac7e35c` 的 `postwrite-corrected.log` 24 過。`8d4167429` 的 `clarification-baseline.log` 1 敗 → `new-final.log` 全過。失敗退出 1，通過退出 0。 | 在儲存替身補候選，選點與判定走正式 Geo。                                                                               |
| C02 原驗收與前輪退修                       | Worker 與測試提交 `34723fbe47f706933aa9a37a124830636b9d49bf`。未改 API 或 `prior \|\| issued`。                                                            | 新增 19 例在退修版 17 敗 2 過，修後 19 過。C02 與原 VA-R06 AD 共 73 過。10 檔共 1,061 過，零跳過。                                                          | `old-final.log` 退出 1 → `new-final.log`、`focused-final.log`、`regression-final.log` 退出 0                                                                                                          | 另以記憶體探針驗錯誤線索、接送點、舊版本及中斷等，`edge-first.log` 1 敗 8 過 → `edge-final.log` 9 過，不計入整體數。   |
| `same_sha_independent_review_ci_dev_merge` | PR #4227 → `dev`。完整候選 SHA、遠端與 PR head 見 `identity.log` 及任務 handoff。                                                                          | contracts 建置、Worker 與測試型別、ESLint、Prettier 通過。                                                                                                  | `contracts-build.log`、`final-{worker,test,lint,format}.log` 退出 0。候選重跑與差異核對見 `candidate-*.log`。                                                                                         | 待 Codex 同 SHA 獨審、完整 hosted CI、PG 與合併。未在 VM 啟動產品、PG、瀏覽器或付費 provider，未部署。真實通話留 C04。 |

環境沿用上節版本，見 `versions.log`。以 `timeout 120s node --input-type=module` 執行 Vitest 4.1.4 `startVitest`，僅於記憶體用退修版 Worker 替換同一測試載入的模組。`old-final.log` 記錄完整命令和 Git blob。下列兩條篩選分別排除 962、908 例。10 檔和靜態檢查沿用 C02 開頭命令，Vitest 加 `--no-cache`。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref (rejected edit|borrowed stop from a completed trip .*(rejected|prohibition|clarification))'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref|VA-R06 AD a verified second departure'
```

### PR #4227 合成旅程的禁停選點已寫入，工具才回覆拒絕

Codex 獨審退回 `525d110a64087722d42a431c1b39bc349d0343b4`（generation `caccd681ffec48779bf5f96b05e178fd`）。這次兩站各自省略 `task_ref`，合成的訂車提案仍未完成。原 `recovery.test.ts` 的 `prohibitedEdit` 只在這組案例的 Geo 搜尋替身加入第二候選 `Closed`，設定 `metadata.curbsideStopAllowed=false`。先用第一候選準備訂車，再用搜尋回傳的第二候選參照更正一站。沿用 C02 的外部服務與記憶體儲存替身，正式 native route、gateway、domain、Geo、確認和斷線恢復均參與測試。

`native-voice-route.ts` 派送後以 `recordToolResult` 回報。V0147 的 `voice.location_task` 以通話、task 和欄位區分列。`VoiceLocationService.executeConversationalResolve` 透過 `VoiceBookingRepository.upsertLocationTask` 核對通話、列與版本，先遞增版本並更換參照，再回 `PICKUP_NOT_SERVICEABLE`。`voice-domain-tool-ports.ts` 寫入時只停用定位列自身 task 的提案，合成旅程有另一個 task。`NativeTasks.beginLocationEdit` 只對終態列標記 `unverified`，舊 `recordLocation` 因此漏掉未完成旅程的寫入。此次只改 `recordLocation`，沿用工具、執行關聯、列、task、欄位、預期版本與效期核對，限 `select` 回覆相符錯誤碼、`ineligible`、新參照且版本恰增一。未改 API、`prior || issued` 或終態收據規則。

最小重現 `9873fe32b608930689270bb89a21b8c0070b5b33`，修正 `021e6d1b55e0eb7711e2c40f3871e40b1f8a857a`，擴充回歸 `fac46836b91b2553cd16c738adfc2b5f3507ee33`。主工作區增量證據在 `.local/voice-recovery-omitted-taskref-20261220/rework-525d110a/`。最終候選與遠端身份以 `identity.log` 和本卡 handoff 為準。

| 情境／驗收項                                       | 原始碼依據與修改位置                                                                               | 退修版 → 修正版                                                                                                                                   | 命令與證據                                                                                                                         | 未驗項與範圍                                                                                                                              |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 上下車任一站禁停後立即回讀，或合法改選後回讀舊提案 | `recordLocation` 呼叫 `invalidateLocation` 停用同列的舊提案，包含合成旅程                          | 舊版 4 例多一次 API 呼叫、播放和確認，狀態變成 `awaiting_confirmation`。修後 Worker 均拒絕，三項增量為零，原提案仍為 `prepared`。                 | 最小 6 例中的 4 例。`baseline.log` 退出 1 → `corrected.log` 退出 0                                                                 | 只驗到回讀，未回答確認或建單。                                                                                                            |
| 禁停後合法改選，再斷線                             | 保留定位列與新版本，去除禁停參照。`restoreLocation` 及 `projectPreparation` 只投影核回的當前選點。 | 舊版上下車各漏一站，只有部分草稿。修後拒絕時不新增快照，合法改選新增一次，重連仍有原兩列。原樣送出恢復呼叫成功，沿原 operation 使用新站和未改站。 | 最小 6 例中的 2 例。擴充後含改選已落地但回覆中斷，原先也漏站，修後只查狀態且不重送。`old-final.log` 退出 1 → `boundary.log` 退出 0 | 使用替身模擬斷線與回覆遺失。                                                                                                              |
| 禁停後尚未改選，或寫入前選錯候選                   | `readCollectingLocation` 排除禁停列。未知候選於寫入前回 `RESOURCE_NOT_ACCESSIBLE`。                | 新舊版 4 例皆過。禁停只保留另一站，手送禁停參照遭拒，提案與快照不增加。未寫入則保留原選點，原提案可回讀。                                         | 同組 11 例在退修版 7 敗 4 過，修後 11 過，篩除其餘 981 例。                                                                        | `edge-final.log` 另驗異常回覆、效期、版本、重複禁停與中斷等 19 過。`borrow.log` 另驗借用兩種來源的上下車共 8 過。均退出 0，未計入整體數。 |
| C02 原驗收與前輪退修                               | 保留跨通話、跨旅程、過期、版本及終態拒絕。                                                         | C02 及 VA-R06 AD 共 84 過，其餘 908 例由名稱篩除。10 檔共 1,072 過，零跳過。                                                                      | `focused-final.log`、`regression-final.log` 均退出 0                                                                               | PG 鎖與提案占用查詢待 hosted 驗證。                                                                                                       |
| `same_sha_independent_review_ci_dev_merge`         | PR #4227 目標為 `dev`。                                                                            | contracts 建置、Worker 與測試型別、ESLint、Prettier 通過。                                                                                        | `contracts-build.log`、`final-{worker,test,lint,format}.log` 退出 0。候選重跑與差異核對見 `candidate-*.log`。                      | 待 Codex 同 SHA 獨審、完整 CI、PG 與合併。VM 未啟動產品服務、PG、瀏覽器或付費 provider，未部署。真實通話留 C04。                          |

Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。最小重現和修正提交各跑下方第一條測試。擴充後以 `timeout 120s node --input-type=module` 和 Vitest `startVitest` 在記憶體載入退修版 Worker，與下方第二條使用同一測試及篩選，完整命令和 Git blob 見 `old-final.log`。補充探針只在記憶體追加測試，`edge-first.log` 初跑 1 敗 18 過，退出 1。第二次重連重用了 response ID，`openai-realtime-duplex-session.ts` 依 `knownResponseIds` 忽略重播。改用獨立 ID 後全過。10 檔回歸與靜態檢查沿用 C02 開頭命令，Vitest 加 `--no-cache`。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref prohibited'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref (prohibited|recovers a committed selection .*after prohibition=true)'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref|VA-R06 AD a verified second departure'
```

### PR #4227 共用同一版選點後更正或禁停

Codex 獨審退回 `9e79311dfe796275131033747aa1e117fd4d10aa`（generation `df33aba9e6d84940bc19abf9c63f210f`）。`recovery.test.ts` 的 `sharedStopTrip` 先以兩個省略 task 的選點準備 A，再以同一 task 的兩站準備 C。預約另一出發時間的 B 借 C 一站、沿用 A 未改版的另一站。`voice-domain-tool-ports.ts` 的 `distinctTrip` 和 `compared` 允許這個組合，三筆提案 task 不同，B 的兩站證據與呼叫相符。

上下車分測同列重搜改選（版本加二）和 Geo 寫入禁停才拒絕（版本加一）。`native-voice-route.ts` 經 `recordToolResult` 記錄獲准的 B 時，舊版 `NativeTasks.rememberMergedStops` 刪去 A 的同列關聯，後來的 `invalidateLocation` 因而漏掉 A。API 只按定位列自身 task 停用提案。退修版四例均讓 A 通過 `present_confirmation`，API 呼叫、播放與確認各多一次，狀態由 `prepared` 變成 `awaiting_confirmation`。

`native-provider-recovery.ts` 逐欄保留 `location_task_ref`，讓 `invalidateLocation` 能找到所有相關提案。`projectPreparation` 依每站用途決定能否投影。獨立占位列可跟隨更正，另一趟採用該列後，原旅程對該站只保留失效關聯。借用者只可沿用核實的原選點。A、B 的舊值未改時都可回讀。斷線後需重新提案，A 不再獨占該列，故仍只給部分草稿。B 借用 C 的原站可沿原 operation 續提。保留 `savePreparedProposal` 的占用檢查、`recordLocation` 的 `prior || issued` 及終態收據限制。

最小重現 `272922a41c5286ce9a0d1294268a6b009927635f`，修正 `ef9df2930f731307c98c6869c616396ca36234b0`，擴充測試 `41908df1394b36c1abe106cb6b21cee60921c8a2`。主工作區增量證據在 `.local/voice-recovery-omitted-taskref-20261220/rework-9e79311d/`。最終候選、遠端與 PR head 見 `identity.log` 和任務 handoff。

| 情境／驗收項                               | 原始碼依據與修改位置                                                     | 退修版 → 修正版                                                                                             | 命令與證據                                                                                                    | 未驗項與範圍                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 共用列更正、寫後禁停或重選同一候選         | `rememberMergedStops` 保留失效關聯，`rejection` 擋下舊提案               | 最小 4 敗 → 4 過。加同候選重選後，6 例舊版均漏擋 A。修後 A、B 都遭拒，API、播放、確認零增量。C 可正常回讀。 | 第一條命令，`baseline.log` 退出 1 → `corrected-commit.log` 退出 0                                             | 只驗回讀，未回答確認或建單。                                                    |
| 未改版或未知候選遭寫前拒絕                 | `rejectUnknownCandidate` 核對原列與寫入數，`expectReadback` 量測各項增量 | 8 例新舊均過。A 和 B 分別能回讀。                                                                           | 擴充 20 例合計 `old-final.log` 6 敗 14 過，退出 1 → `new-final.log` 全過，退出 0。各篩除 992 例。             | 沿用正式 route、gateway、domain、Geo、確認流程，以及 C02 開頭的儲存與傳輸替身。 |
| 斷線後各站歸屬                             | `projectPreparation` 逐欄檢查用途與當前選點                              | 6 例新舊均過。兩種寫入後 A、B 均只留未改站，C 完整。未寫入時 B 可原樣續提。重連不加寫快照。                 | 同組 20 例。`edge.log` 補測多個借用者、A 換新提案、單站獨立編輯、回覆遺失、缺列和過期等 20 過，退出 0。       | 補測僅在記憶體追加，未計入整體回歸。PG 鎖與 `liveClaims` SQL 待 hosted 驗證。   |
| C02 原驗收與前輪退修                       | 保留跨通話、跨旅程、舊版本、過期及已綁定訂單拒絕                         | C02 與 VA-R06 AD 共 104 過，另 908 例由名稱篩除。10 檔共 1,092 過，零跳過。                                 | 第二條命令及 C02 整體回歸，`focused-final.log`、`regression-final.log` 退出 0                                 | 未啟產品服務、PG、瀏覽器或付費 provider，未部署。                               |
| `same_sha_independent_review_ci_dev_merge` | PR #4227 目標 `dev`                                                      | contracts 建置、Worker 和測試型別、ESLint、Prettier 通過                                                    | `contracts-build.log`、`final-{worker,test,lint,format}.log` 退出 0。候選重跑與差異核對見 `candidate-*.log`。 | 待 Codex 同 SHA 獨審、完整 CI 及合併。真實通話留 C04。                          |

Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2。下方第一條在最小重現與產品修正各跑一次。擴充初跑 `boundary.log` 2 敗 28 過，退出 1。測試重選時誤帶搜尋版本，改帶首次選點後版本，`boundary-corrected.log` 30 過，退出 0。最終以相同測試和第一條篩選對照，退修版用 `timeout 120s node --input-type=module` 和 Vitest `startVitest` 只在記憶體換回 Worker，完整命令與 blob 見 `old-final.log`。整體回歸與靜態檢查沿用 C02 開頭命令，Vitest 加 `--no-cache`。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref shared'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref|VA-R06 AD a verified second departure'
```

### PR #4227 借用完成訂單的站點後，編輯明確未寫入

Codex 獨審退回 `23e68c031c567c0bf90369737f5ebd62d7fb92b1`（generation `ef1d2213d2d24fbc85e0702f47b5a6da`）。前輪 `7aab398b` 先拒絕編輯，再借站。本輪 `completedSelectedTrip` 先查回已完成訂單，`prepareLaterDeparture` 省略 task，借一站或兩站成功準備明天的行程 B，才對借用站執行 `select` 或 `refine`。

`native-voice-route.ts` 經 `native-confirmation-wiring.ts` 的 `onDispatch` 先呼叫 `trackPreparation`。退修版 `beginLocationEdit` 當場把 B 送入 `retired`。`VoiceLocationService.executeConversationalResolve` 核對通話、欄位及版本後，找不到候選或線索，或需乘客補選入口，均在寫入前返回。`recordToolResult` 收到這些結果仍無法讓 B 回讀。上下車各在 Worker 拒絕後以同一提案直呼 domain，`handlePresentConfirmation` 和 `presentProposalConfirmation` 都接受。未編輯的對照也可正常回讀。

修正限 `native-provider-recovery.ts`。已完成訂單的帶版本編輯先標記未核實，`recordLocation` 按請求的定位列處理。只有工具、執行關聯、列、欄位、版本均相符且 `locationEditDidNotWrite` 成立才解除標記。其餘結果停用依賴原列的提案。終態搜尋仍在派送時停用。`rejection` 對回讀和回答確認都檢查合併站點的效期與核實狀態。全程不把已退役的提案加回 `fresh`，不更動收據、API、重連核實或 `prior || issued`。

最小重現 `4929f329ccadb818982b29aea40288ebb102eae9`，初修 `f070af535a35edfcf036b5fbee48a07ab2eca0b2`，最終 Worker 和測試 `08a8aa41f3e70fb3aa8d9e5dc719409f344e7dc2`。主工作區增量證據在 `.local/voice-recovery-omitted-taskref-20261220/rework-23e68c03/`。最終候選、遠端及 PR head 見 `identity.log` 與任務 handoff。

| 情境／驗收項                                         | 原始碼依據與修改位置                                                                                                    | 退修版 → 修正版                                                                                                                     | 命令、結果與證據                                                                                              | 未驗項與範圍                                                                        |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 借用後選錯候選或刪除未知線索，或上車點需補選入口     | `editWithoutWrite` 驗 gateway 的錯誤碼及定位列，同列物件、版本、選點和快照寫入數皆未變。`expectReadback` 核對實際增量。 | 最小 2 敗 → 2 過。擴充 10 例均由 rejected 變 ok，API、播放、確認各增一，B 從 prepared 進入 awaiting_confirmation，原單仍 consumed。 | 第一條命令，`baseline.log` 退出 1 → `corrected.log` 退出 0。`domain-old.log` 3 個對照通過，退出 0。           | 沿用 C02 的儲存、傳輸與 Geo 供應商替身。未回答 B 或建單。                           |
| 回覆不符、另一站改選／禁停／重搜、編輯前後過期及重連 | `invalidateLocation`、`hasUnavailableStop`、`beginRecovery`。即使後續再有確定未寫入的回覆，也不能移除先前的退役紀錄。   | 12 例新舊都過。舊提案在 Worker 遭拒，三項增量為零。未寫入時重連可沿原 operation 與兩站證據續提，只接受新提案。                      | 同一測試載入退修版 `old-final.log` 10 敗 12 過，退出 1 → `new-final.log` 22 過，退出 0。各篩除 1,012 例。     | `edge.log` 補驗回覆遺失、異常補選、兩位借用者等 17 過，退出 0。補測未計入整體回歸。 |
| C02 原驗收、前輪退修                                 | 保留跨通話、跨旅程、過期、舊版本與綁單限制                                                                              | C02 和 VA-R06 AD 共 126 過，另 908 例依名稱篩除。10 檔共 1,114 過，零跳過。                                                         | 第二條命令及 C02 整體回歸，`focused-final.log`、`final-regression.log` 退出 0。                               | 本機未啟動產品、PG、瀏覽器或付費 provider，未部署。                                 |
| `same_sha_independent_review_ci_dev_merge`           | PR #4227 目標 `dev`                                                                                                     | contracts 建置、Worker 和測試型別、ESLint、Prettier 通過                                                                            | `contracts-build.log`、`final-{worker,test,lint,format}.log` 退出 0。候選重跑與差異核對見 `candidate-*.log`。 | 待 Codex 同 SHA 獨審、完整 hosted CI、PG 及合併。真實通話留 C04。                   |

工具版本同上節，見 `versions.log`。擴充重連測試初跑誤用上一條連線的 response ID，傳輸層依 `knownResponseIds` 忽略重播。`boundary.log` 2 敗 29 過，退出 1。第三條連線換新 ID 後 `boundary-corrected.log` 31 過，退出 0。舊版對照和補測以 `timeout 120s node --input-type=module` 和 Vitest `startVitest` 僅在記憶體替換 Worker 或追加案例，完整命令和 blob 見各 log。10 檔與靜態檢查沿用 C02 開頭命令，Vitest 加 `--no-cache`。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref edit after borrowing'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref|VA-R06 AD a verified second departure'
```

### PR #4227 第二趟直接綁定第一趟的原選點

Codex 獨審退回 `76e5e4570501cf3949514dfcae41379533f4e541`（generation `1951b91ad27b48469ae75e51e557257d`）。`recovery.test.ts` 的 `directlyBoundTrip` 先用 `preparedOmittedTrip` 讓 A 以兩個各自省略 task 的選點準備 Start → End。B 保留其中一站，直接在該站的 task 下選另一站 Elsewhere 並準備第二趟。退修版快照仍有三個定位列和 A 原提案，首次重連時 A 卻只剩另一站。手動送 A 的原參數可沿原 operation 續提，第二次重連兩站皆在。先續提 A 再斷線也完整。

`native-voice-route.ts` 收到成功回覆走 `recordToolResult`，回覆遺失則由 `restore` 查回 operation 後走 `reconcile`。兩者在 `NativeTasks.bind` 移除占位資格後，都會呼叫 `rememberMergedStops`。原先略過 B 的自有列，A 仍依賴兩列都處於 collecting。修正限 `native-provider-recovery.ts` 的 `rememberMergedStops`。核對 B 兩個選點各自唯一且都屬 B 後，將先前使用同一定位列的草稿中仍可跟隨更正的兩站改為 `originalOnly`。`projectPreparation` 必須核回 A 的兩個原參照才提供完整呼叫。既有 `invalidateOnly` 不變。

`voice-domain-tool-ports.ts` 的 `selectedStopOwners` 核對當前選點，`savePreparedProposal` 可在比對另一趟已綁定的 operation 且旅程可區分後，接受原證據與原時間的續提。`9e79311d` 退修的共用列仍為無 operation 的占位，A 需通過 `liveClaims`。本次保留該負例及 `recordLocation` 的 `prior || issued`，未改 API、版本、效期及收據規則。

重現提交 `1ee907c81ab1b7de8efd6a1f6d2d7205ab87bf3a`，更正對照 `9c1f9a75977a9b000f3a8f9592c2d61ede4e1c23`，Worker 修正 `d255c1e5609476ba25b2ad52f13b101b6752dd5c`，最終測試 `76466320240bc67fc5f8a8b2a8b69a210f09a722`。主工作區增量證據在 `.local/voice-recovery-omitted-taskref-20261220/rework-76e5e457/`。候選、遠端及 PR head 見 `identity.log` 與任務 handoff。

| 情境／驗收項                               | 執行路徑及核對項                                                                                              | 退修版 → 修正版                                                                                                         | 命令、結果與證據                                                                                                           | 未驗項與範圍                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 上下車各跑預約、回覆遺失、即時             | `holdToolReply` 延遲 B 回覆，只有中斷時補寫一次快照。依 task 找兩趟，實際送出 A 的重連呼叫。                  | 首次重連 6 敗 → 6 過。A 沿用原 operation 與兩站證據，舊版 invalidated，B prepared，仍僅兩個 operation。再重連兩趟完整。 | 第一條命令，`baseline.log` 退出 1。補四個更正對照後 `boundary-old.log` 8 敗 2 過，退出 1 → `corrected.log` 10 過，退出 0。 | `domain-old.log` 8 個舊版行為對照過，退出 0。驗查詢參數，未跑 PG 鎖及 SQL。                                       |
| 改任一站、B 獨立或遭拒                     | `expectReadback`、`restoredPreparation` 及正式 gateway。更正後拒絕 A 原值與僅換一站的續提，提案和快照零增量。 | 舊版改 A 另一站時有 2 例部分草稿帶新版且漏原站。修後 4 種更正都只留未改的原站。B 獨立或遭拒時 A 仍可更正續提。          | 最終 12 例同一篩選，`old-final.log` 8 敗 4 過，退出 1 → `new-final.log` 12 過，退出 0。各篩除 1,034 例。                   | `edge-first.log` 另 32 過，退出 0。含錯誤歸屬、舊版本、過期、缺列、重選回覆中斷、終態與連續重連，未計入整體回歸。 |
| C02 與前輪退修                             | 既有共用、轉用、禁停、未寫入、跨通話、跨旅程及終態限制                                                        | C02 與 VA-R06 AD 共 138 過，另 908 例依名稱篩除。10 檔 1,126 過，零跳過。                                               | 第二條命令與 C02 整體回歸，`focused-final.log`、`final-regression.log` 退出 0。                                            | 沿用本節的儲存、傳輸與 Geo 供應商替身。VM 未啟服務、PG、瀏覽器或付費 provider，未部署。                           |
| `same_sha_independent_review_ci_dev_merge` | PR #4227 目標 `dev`                                                                                           | contracts 建置、Worker 和測試型別、ESLint、Prettier 通過                                                                | `contracts-build.log`、`final-{worker,test,lint,format}.log` 退出 0。候選重跑與差異核對見 `candidate-*.log`。              | 待 Codex 同 SHA 獨審、完整 hosted CI、PG 與合併。真實通話留 C04。                                                 |

Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4、Prettier 3.8.2，見 `versions.log`。舊版對照及補測以 `timeout 120s node --input-type=module` 執行 Vitest `startVitest`，僅在記憶體載入指定 Worker 或追加案例，命令與 Git blob 見各 log。整體回歸與靜態檢查沿用 C02 開頭命令，Vitest 加 `--no-cache`。

```bash
dir=tests/unit/voice-w7-provider-recovery-20261212
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref direct binding'
timeout 120s pnpm exec vitest run --no-cache --maxWorkers=1 "$dir" -t 'C02 omitted task_ref|VA-R06 AD a verified second departure'
```
