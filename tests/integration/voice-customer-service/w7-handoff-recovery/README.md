# VOICE-W7-HANDOFF-RECOVERY-PG-20261212：13 個轉接與重連案例真 PostgreSQL / PostGIS 16 元件對照與證據邊界

- **任務 ID**：`VOICE-W7-HANDOFF-RECOVERY-PG-20261212`
- **產品基線 SHA**：`2ae74ce396874c9a9fb5306faddda313fc585a8c`（`dev`）
- **新增真 PG 測試套件**：`tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts`（符合 `#3783` 的 `*r03-*.integration.test.ts` hosted PostGIS 16 no-skip 收件規則）
- **結構化對照表**：`tests/integration/voice-customer-service/w7-handoff-recovery/case-matrix.json`
- **環境邊界**：遵循 `AGENTS.md`（嚴禁在本 VM 啟動 PostgreSQL、Docker Compose 或產品服務）。本機僅執行 TypeScript、ESLint、Vitest 收集與零 DB 健全性測試；真 PG 執行與 zero-skip 證據一律由 GitHub-hosted `postgis/postgis:16-3.4` 產出。

> **誠實驗收邊界聲明**：本交付僅涵蓋 13 案可由資料庫獨立觀測的 `D1_real_db` 元件義務；**絕不**代表真電話（PSTN/Asterisk SIP）、真人客服席位音訊、真實語音 LLM provider WebSocket、真地理、真人語意評估、D2/D3 通過或凍結版 F4 結案。所有原案例 `full_acceptance_owner`（`VCS-TELEPHONY-001`、`VCS-INTEGRATION-001`）與 F4 重跑要求完整保留。

---

## 測試輸入與讀回

同品牌的合成通話各用獨立營運單位，來電號碼由正式 CRM 通話紀錄取得。離線測試 `fixture-contract.test.ts` 會核對這些輸入並用正式回讀函式驗證即時與預約快照。預設已確認的草稿、事件與錄音檢查點只供建立命令前置狀態，不能當成真實錄音、確認或通話證據。VA-R06 的第二筆訂單經同一個任務重新提案、確認與執行，逐項核對訂單、收據和原通話關聯。

託管測試在獨立資料庫載入 PostGIS。請比對 `voice-r03-postgres-<SHA>` 內的 `w7-handoff-recovery-readbacks.json`、`postgres-results.json`、執行退出碼與 13 案索引。只有完成斷言的案例才有讀回紀錄，整組通過需要 13 案皆成功且無跳過。

## 1. 既有 Protected `dev` Hosted PostGIS 16 可重用元件證據

- **Run**：[`48822989640`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48822989640) → `integration` job `150117663824`（`postgis/postgis:16-3.4`）
- **產品 SHA**：`1c775f8c977dfba328c67dbb07b665da2260e107`
- **本機既有原始索引（未重複複製大檔）**：`.local/voice-native-sip-gcp-20261130/verification-20261211/protected-pg-48822989640/index.json`

| 既有 Hosted Artifact | 套件檔案 | 結果 | SHA-256 | 對本組 13 案之可重用重疊範圍（僅部分元件，非完整個案通過） |
| --- | --- | --- | --- | --- |
| `unattended-voice-postgres-1c775f8c...` (`16542488076`) | `tests/integration/unattended-voice-postgres.integration.test.ts` | 32 passed / 0 skipped | `2be4c5ce...` | `Case 4.2`（callback 終態不可變）、`Case 4.3`（legacy handoff vs confirm + `admin.audit_logs`）、`Suite 5`（11 條加密 `voice.dialogue_snapshot` CAS/restore） |
| `voice-booking-command-postgres-1c775f8c...` (`16543972542`) | `tests/integration/uv-exec-015.integration.test.ts` | 15 passed / 0 skipped | `4adb2e46...` | 掛斷後已接受命令恢復、崩潰回滾、未 accept 不得於掛斷後送出（`VA-R09` 基礎原語） |
| `voice-customer-service-compose-1c775f8c...` (`16543537826`) | `tests/integration/voice-customer-service/compose.integration.test.ts` | 3 passed / 0 skipped | `33e4fab4...` | 多單綁定 `CallcenterService.linkOrderToExistingSession` 投影（`VA-H02`/`VA-H08` 部分投影） |
| `voice-customer-service-dbqa-1c775f8c...` (`16543992537`) | `tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts` | 5 passed / 0 skipped | `28f23018...` | `VA-R02` 重連 `actionKey`/`executionRef` 去重（`VA-H12`/`VA-R06` 部分去重原語） |

---

## 2. 13 案逐案 DB 義務、重用與缺漏補測對照

所有 13 案的新增測試均位於 `tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts`，透過正式 `VoiceToolGatewayService`、`VoiceDomainToolPorts`、`VoiceHandoffService`、`VoiceHandoffQueueRepository`、`VoiceCallbackService`、`VoiceContactService`、`VoiceConfirmationService`、`VoiceBookingCommandService`、`VoiceCommandRunnerService`、`VoiceSessionService`、`VoiceBookingAuthorizationService`、`CallcenterAssistService`、`AuditNotificationService` 與 `OwnedMobilityService` 執行，使用 `V0009..V0147`（含 `V0136`）正式 migrations 與獨立 SQL 讀回，不以普通 SQL 假造 final receipt。

| Case ID | 既有 Hosted PG 重疊 | 本次新增真 PG 測試與防回歸斷言 | 獨立讀回資料表 | 無法由 DB 獨立觀測（保留原 Owner） | 本輪狀態 |
| --- | --- | --- | --- | --- | --- |
| **VA-H01** | 無 | 未驗證身分（0 `identity_grant`）可呼叫 `request_handoff(customer_request)`；落盤 `queued` 非 `connected`；重送重用單列 | `voice.identity_grant`, `voice.handoff`, `voice.session` | 國台語語音辨識、LLM 直選、真 PBX 排隊媒體保留 | 新測待 candidate hosted CI |
| **VA-H02** | `compose` 多單投影（部分） | `request_handoff(assistant_judgment)` 寫入交接摘要與 `crm.callcenter_assist_drafts`，並保留原訂單 `succeeded` 收據 | `voice.handoff`, `crm.callcenter_assist_drafts`, `voice.command_receipt` | LLM 自主裁量、不虛構賠償話術、真客服 UI 顯示 | 部分重用（`1c775f8c9`）+ 新測待 hosted CI |
| **VA-H04** | 無 | `handoff_wait` 允許 `get_operation_status`/`get_booking`/`get_handoff_status`；拒絕取消/改單/客訴/非回撥驗證（`HANDOFF_WAIT_ACTIVE`）；原單 `v1` 未改 | `ops.phase1_owned_orders`, `voice.proposal`, `voice.session` | 排隊語音應答、真 PBX 通道無衝突 | 新測待 candidate hosted CI |
| **VA-H05** | 無 | `assignAgent` 後回 `ringing`/`can_cancel=true`；`cancel_handoff` 不取消原單、fence 舊 attempt；恢復 `active/ai` 後完成 `change_booking`（`v1→v2`） | `voice.handoff`, `ops.phase1_owned_orders`, `voice.session` | 真話術與真 PBX 客服 leg 撤除 | 新測待 candidate hosted CI |
| **VA-H06** | 無 | 雙客服 `claimSession` 併發單勝；`connecting` 後 `cancel_handoff` 回 `TOO_LATE_CONNECTING` 不搶回 `owner`；真併發 `cancelHandoff` vs `beginTakeover` 嚴格 XOR 單勝 | `voice.handoff`, `voice.session` | 真 SIP 席位響鈴與零雙聲驗證 | 新測待 candidate hosted CI |
| **VA-H07** | 無 | `preparePbxHandoffCompletion` 寫入 `pbxPreparedBridge` 未 ack 不回 `connected`；`reportPbxDialFailure` 記錯並退回；即使 `completeHandoffToHuman(pbx)` 缺 `media_ack_at` 仍停留 `connecting` | `voice.handoff`, `voice.session` | 真 Asterisk ARI 故障注入、舊 leg 實體清理與零雙聲錄音 | 新測待 candidate hosted CI |
| **VA-H08** | `compose` 多單投影（部分） | 同 `handoff_id` rebind `rebound_lease_epoch=2` → `human` `lease_epoch=3`；未 `recordMediaActivationAck` 前為 `connecting`，ack 後才轉 `connected`/`human`；保留權威訂單收據 | `voice.handoff`, `voice.session`, `voice.command_receipt` | 真 SIP 接聽、真雙向 PSTN 錄音、真客服 UI 呈現 | 部分重用（`1c775f8c9`）+ 新測待 hosted CI |
| **VA-H09** | `unattended-voice-postgres` Case 4.3（部分） | 真人接通後舊 `leaseEpoch=1` 呼叫遭 `VOICE_SESSION_NOT_OWNER`/`OWNER_CHANGED` 拒絕並寫入 `admin.audit_logs`；接通前已 `accepted` 命令收斂為 `succeeded`/`orders=1` 且 session 維持 `human` | `admin.audit_logs`, `voice.command_receipt`, `voice.session`, `ops.phase1_owned_orders` | Output fence 丟棄舊 AI 音訊計數、雙向無雙聲錄音 | 部分重用（`1c775f8c9`）+ 新測待 hosted CI |
| **VA-H10** | `unattended-voice-postgres` Case 4.2（部分） | `handoff_wait` 完成 `callback_contact` 驗證並為原 ANI／另指定門號落盤 `voice.callback_task` + 聯絡人版本綁定；`callback_contact` grant 無法升級查同門號歷史單或退款 | `voice.identity_grant`, `voice.callback_task`, `voice.callback_task_contact_binding`, `voice.call_resource_link` | 真 SMS/語音 OTP 與市話不假造簡訊、自然口語確認 | 部分重用（`1c775f8c9`）+ 新測待 hosted CI |
| **VA-H11** | `unattended-voice-postgres` Case 4.2（部分） | `schedule_callback(replace_handoff_ref)` 與 `beginTakeover` 三種順序（takeover 先、callback 先、真併發）皆嚴格互斥，永不同時存在活躍/接通中 handoff 與取代型回撥 | `voice.handoff`, `voice.callback_task`, `voice.session` | 真通話宣布一致性、真 SIP 媒體橋接互斥 | 部分重用（`1c775f8c9`）+ 新測待 hosted CI |
| **VA-H12** | `dbqa-v0147` VA-R02（部分） | pending 建單轉接查詢單一 pending 收據；provider 失聯走 `initiateHandoff(reason='system_recovery:provider_ws_drop')` 不偽造 `assistant_judgment`、排除 `order_create_bound`、帶 `unknownReceipt` 且收斂僅 1 單 | `voice.handoff`, `voice.command_receipt`, `ops.phase1_owned_orders` | 真 provider WS 中斷注入、故障系統提示音、真 PBX 轉接 | 部分重用（`1c775f8c9`）+ 新測待 hosted CI |
| **VA-R06** | `unattended-voice-postgres` Suite 5 + `dbqa-v0147` VA-R02 | 同 `voiceSessionId` 跨 generation 1→2 還原加密 snapshot 與 Task 1 收據；拒絕過期 gen-1 proposal（`PROPOSAL_EXPIRED`→`expired`）；重驗 gen-2（`playback_generation=2`）成立第二筆訂單且不重複 Task 1 | `voice.dialogue_snapshot`, `voice.proposal`, `voice.confirmation`, `ops.phase1_owned_orders` | 真 OpenAI/Gemini WS 斷線重連延遲與 gen-1 音訊 fence | 部分重用（`1c775f8c9`）+ 新測待 hosted CI |
| **VA-R09** | `uv-exec-015` 掛斷恢復原語（部分） | `closeSessionWithFinalizeRecording` 關閉通話並冪等排入 `finalize_recording`，不回滾已 `accepted` 命令；掛斷後 `VoiceCommandRunnerService.execute` 收斂為 `succeeded`/`orders=1` 並排入派車／通知／稽核追蹤 work items | `voice.session`, `voice.session_event`, `voice.command_receipt`, `voice.work_item`, `ops.phase1_owned_orders` | 真 SIP BYE 釋放、媒體通道零未處理例外、雙軌錄音閉合 | 部分重用（`1c775f8c9`）+ 新測待 hosted CI |

---

## 3. 驗證與外部邊界摘要（AI Collaboration Guide §0.7）

| 驗收項 | 原始碼依據與修改位置 | 本機靜態／收集檢查 | Hosted PostGIS 16 執行狀態 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| `case_indexed_hosted_postgis_component_evidence` | `tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts` + `w7-handoff-recovery/{harness.ts,case-matrix.json,case-matrix.test.ts,README.md}` | 本機以 `timeout` 執行 `tsc --noEmit`、ESLint、`case-matrix.test.ts`、`vitest --list` 收集、`git diff --check`（不含 PG） | 既有 55 條元件斷言已於 `48822989640`（`1c775f8c9`）通過；新增 13 案套件由 PR / `#3783` `*r03-*.integration.test.ts` hosted PostGIS 16 CI 執行並留存 artifact（目前 pending） | 本 VM 禁啟 DB/Docker；真電話／席位／provider／D2／D3／F4 重跑保留給原案例 owner |
| `independent_candidate_review_ci_and_dev_merge` | 同上（僅限 `write_scopes`，未改共用 workflow） | 分支 `gemini2/voice-w7-handoff-recovery-pg-20261212` 提交並推送 | 待獨立 reviewer（`Claude2`）審查、hosted CI 綠燈與合併至 `dev` | 同候選 SHA 之 review、CI、merge 由 candidate lifecycle 記錄 |
