# W7 非閘門模擬／Replay 預檢報告與 Shared Dev 真實憑證盤點（F2）

> **環境後續更新（ChatGPT，2026-12-09 R03）：**本文件Section B屬原時間切片；[最新部署複驗](voice-llm-redesign-progress-reverification-20261209-r03.md#63-最近完成的部署worker成功當次native未啟用)已觀察internal key mount、SMS驗證true與passenger真OTP成功，native兩旗標仍false。Section A的D1_replay_non_gating定位維持，不能替代真電話／真人混語；Gemini的#3692 workload identity交付已合併、新部署仍待結果，不應把API key視為所有路徑唯一前提。

- **日期**：2026-12-09（Asia/Taipei）
- **對應產品基線**：**`F2`**（`7d9ce081a90d29c5b3683b668270a64cee49ed98`）
- **誠實邊界聲明**：
  - 本文件 Section A 全部結果均屬於 **`evidence_class: D1_replay_non_gating`**。依據 `target-voice-customer-service-execution-tasks.md`，**任何模擬／replay 測試均不得解除 `VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001`、`VCS-INTEGRATION-001` 或 `VCS-RELEASE-001` 之 `blocked` 狀態**。
  - 本文件 Section B 僅依可驗證的 GitHub CLI 輸出與 `Deploy — Dev` [run 48197643281](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48197643281) 實際部署紀錄盤點中繼資料與 Secret 名稱有無，**不含任何秘密值**。

---

## Section A：Item 2 — 非閘門模擬／Replay 預檢結果（`D1_replay_non_gating`）

### A.1 本機已有語音單元與回歸套件重跑

在基線 `F2`（`7d9ce081a9`）隔離工作樹執行既有四組語音單元測試（共用主工作區 `node_modules` symlink）：

| 測試集合 | 實測結果 | 備註 |
| --- | --- | --- |
| `tests/unit/voice-customer-service/`、`tests/unit/voice-llm-redesign-20261207/`、`tests/unit/audit-voice-application-regression-20261018/` | **37 / 40 檔通過（336 tests passed）** | 其餘 3 檔（`recording.test.ts`、`recording-continuation-composition.test.ts`、`f02-confirmation-readback-wiring.test.ts`）在本機 VM 失敗原因皆為 `Cannot find package '@aws-sdk/client-s3'`（主工作區 `apps/voice-media-worker/node_modules` 自 Nov 23 未重跑 `pnpm install`）；此 3 檔於基線 `F2` hosted CI [run 48190712412](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48190712412) 的 `Unit tests` 與本 PR hosted CI 中均有完整 `pnpm install --frozen-lockfile` 覆蓋。 |

### A.2 新增跨模組 Replay 預檢（[`w7-dryrun-replay-precheck.test.ts`](../../tests/unit/voice-llm-redesign-20261207/w7-dryrun-replay-precheck.test.ts)）

使用記憶體狀態機對接真實 `apps/api` 與 `apps/voice-media-worker` 產品類別（`tsc -p tsconfig.check.json --noEmit` 0 error；`vitest run` **5 / 5 passed**）：

1. **`JOURNEYQA-PRECHECK-01`（多單＋F02 自然確認回讀＋Barge-in，VA-L01 / VA-B01 / VA-B03 / F02）**：
   - 未經 `markProposalReadbackCompleted` 前呼叫 `respond_to_confirmation(confirm)` 確定回絕 `CONFIRMATION_NOT_ARMED`。
   - 經 `VoiceConfirmationService.markProposalReadbackCompleted` armed 後，帶因果 `sourceUtteranceRefs` 通過並產出第一筆訂單；第二筆提案中途觸發 `correct`（模擬 barge-in 打斷更正）會使舊提案轉為 `invalidated`，重新確認後同一通話並存 2 筆獨立訂單。
2. **`JOURNEYQA-PRECHECK-02`（F11 `refund_access` 前置驗證＋部分退款人工送審，VA-S01 / VA-C\***）：
   - 無 `refund_access` grant 時，`prepare_refund` 立即拒絕 `IDENTITY_REQUIRED`，且 `evaluateVoiceRefundEligibility` 完全未被呼叫（0 calls）。
   - 具 grant 但超出自動退款上限（ceil 100 < 350）時，導向 `submit_refund_review` (`review_submitted`) 而非自動執行退款。
3. **`JOURNEYQA-PRECHECK-03`（跨帳號／未授權訂單隔離，VA-S02..S04）**：
   - 非本通話授權清單之 `orderId`，`get_booking` 與 `prepare_booking_change` 皆拒絕 `RESOURCE_NOT_ACCESSIBLE`。
4. **`TELEPHONY-PRECHECK-01`（`handoff_wait` AI 存活、撤回與 F07 PBX gateway rebind，VA-H01..H07 / F07）**：
   - `request_handoff` 進入 `handoff_wait`（`can_continue_dialogue: true`），`VoiceConfirmationService` 攔截非回撥確認（`HANDOFF_WAIT_ACTIVE`）；`cancel_handoff` 撤回後恢復 `conversation_mode: "active"`。
   - 驗證 `resolvePublicHandoffStatus` 在 `mediaAckAt = null` 時即使 DB 為 `completed`/`connected` 仍回傳 `"connecting"`（不冒充雙向接通）。
   - 驗證 `attachPbxHandoffWorker` 完成 `beginPbxHandoffTakeover`、`rebindReservedHumanHandoff(leaseEpoch=2)`、依序簽發 `[1, 2, 3]` capability token 與 `recordPbxMediaAck`。
5. **`TELEPHONY-PRECHECK-02`（`schedule_callback` 取代 `handoff_wait`＋掛斷保留已受理收據，VA-H08 / VA-H11 / VA-R09）**：
   - `prepare_callback`（含 `replace_handoff_ref` 與 ISO 區間解析 `2026-12-09T02:00:00.000Z`）於確認後原子取消等待中的手轉人並呼叫 `createCallbackDurable`。
   - 透過 `createVoiceConfirmationPort` 驗證已受理/提交之命令在通話掛斷後，`reject` 遭拒且重播回傳 `idempotent_replay: true` 與原 `ord_r09_committed` 收據。

- **預檢結論**：5 條跨模組端對端狀態鏈於 `F2` 均未發現新的產品邏輯阻塞缺陷（`VoiceHandoffService` 單元 harness 因未傳真實 `sessionService.getDialogueSnapshotRestoration` 而印出非阻斷 WARN，實機環境需完整 DI）。

---

## Section B：Item 3 — Shared Dev（`drts-dev-devcc-20260825`）與 GitHub 真實憑證／外部條件盤點

### B.1 證據來源

- `gh variable list` / `gh secret list` / `gh variable list --env dev` / `gh secret list --env dev`（2026-12-09T04:00Z）
- `Deploy — Dev` [run 48197643281](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48197643281)（`workflow_dispatch` on `7d9ce081a90d29c5b3683b668270a64cee49ed98`，2026-12-09T00:37–01:21Z；`DB migration` + `Deploy services` 皆 `success`）
- `operations/deployment/resolve-voice-media-worker-secret-mounts.sh` 與 `.github/workflows/deploy-dev.yml`

### B.2 憑證與外部條件就緒矩陣

| 類別／GCP Secret 或 GitHub 設定 | 實測狀態（2026-12-09） | 實證依據 | 所解鎖之 W7 任務／影響 |
| --- | --- | --- | --- |
| **GCP Project / Region / WIF**<br>`DEV_GCP_PROJECT_ID=drts-dev-devcc-20260825`, `DEV_GCP_REGION=us-central1`, `DEV_WIF_PROVIDER`, `DEV_WIF_SERVICE_ACCOUNT` | **PRESENT（已驗證可部署）** | `gh variable/secret list`；run `48197643281` 成功部署 14 映像與 13 項服務 | 共享 dev 部署通道就緒（`VCS-RELEASE-001` 基礎設施前提之一） |
| **Shared Dev API + Voice Media Worker**<br>`drts-dev-api` (`drts-dev-api-00348-kvw`)、`drts-dev-voice-media-worker` (`drts-dev-voice-media-worker-00006-xrq`) | **DEPLOYED ON `F2`（`7d9ce081a9`）** | `deploy-dev.yml` run `48197643281`；worker 維持 `--no-allow-unauthenticated`；`VOICE_NATIVE_ROUTE_ENABLED=false` | Worker 已存在，但原生語音路由因缺下方 API key 而關閉 |
| **PostgreSQL + PostGIS（Hosted CI & Cloud SQL）**<br>`postgis/postgis:16-3.4`（CI）／`drts-dev-db` | **PRESENT & MIGRATED TO `V0147`** | `ci-integ` run `48190712412` + `DB migration` job `147960255859` | **已可立即執行 `VCS-DBQA-001`**（本次 PR 已納入hosted PostGIS 16 驗收） |
| **Google Maps API（Geocoding / Routes / Browser）**<br>`drts-dev-google-maps-{geocoding,routes,browser}-api-key` | **PRESENT（Live PASS x3）** | Run `48197643281`：`LIVE_GEOCODING_SMOKE=PASS`、`LIVE_ROUTES_SMOKE=PASS`、`LIVE_BROWSER_MAPS_SMOKE=PASS`；`MAP_PROVIDER_MODE=external`, `backend=google` | Geo 地址解析可用於 `VCS-JOURNEYQA-001` 與 `VCS-LANGGEOQA-001`（仍缺真人評測） |
| **SMS / OTP Secrets**<br>`drts-dev-passenger-otp-pepper`＋Mitake/Twilio group | **PRESENT（但 dev 開關關閉）** | Run `48197643281` 中 `optional_group otp/sms` 未發出 absent notice（Google/LINE/FB 皆有 absent notice）；惟 `DEV_REQUIRE_SMS_VERIFICATION=false` | 若驗 VA-S01/B08/H11 真實 OTP，須確認測試手機並評估切換 `DEV_REQUIRE_SMS_VERIFICATION` |
| **`drts-dev-voice-media-internal-key`**（供 worker `VOICE_MEDIA_INTERNAL_KEY`） | **ABSENT** | Run `48197643281` log：`Optional secret drts-dev-voice-media-internal-key is absent; internal worker endpoints remain locked until configured.` | **阻斷 `VCS-INTEGRATION-001` / `VCS-TELEPHONY-001` worker 內部端點調用** |
| **`drts-dev-voice-openai-api-key`**（供 `OPENAI_API_KEY` + `VOICE_NATIVE_REALTIME_API_KEY`） | **ABSENT** | Run `48197643281` log：`Optional secret drts-dev-voice-openai-api-key is absent; native OpenAI Realtime voice route stays disabled`；`VOICE_NATIVE_ROUTE_ENABLED=false` | **直接阻斷 `VCS-INTEGRATION-001`（OpenAI Realtime 路線）與 `VCS-JOURNEYQA-001`** |
| **`drts-dev-voice-gemini-api-key`**（供 `GEMINI_API_KEY`） | **ABSENT** | Run `48197643281` log：`Optional secret drts-dev-voice-gemini-api-key is absent`；且 API 端 `LLM_GATEWAY_PROVIDER=mock` | 若啟用 Gemini Live 路線前須建立（**`VCS-INTEGRATION-001`**） |
| **PSP 支付／退款金流**<br>（Shared dev vs Staging） | **SIMULATION OVERRIDE ON DEV** | `DEV_PAX_REVIEW_DEMO_ENABLED=true` 強制 `PSP_PROVIDER=fake`、`payment_mounts_complete=false`（僅 `staging` env 設有 `STAGING_PSP_PROVIDER=ecpay`, `STAGING_PSP_SANDBOX=true`） | **阻斷 `VCS-JOURNEYQA-001` 真實退款授權收證**（規格禁止用模擬 PSP 冒充自動退款 pass） |
| **語音結果通知模式**<br>`VOICE_BOOKING_RESULT_DELIVERY` | **SIMULATION (`simulation`)** | `deploy-dev.yml` / run `48197643281` `API_ENV_VARS` | `VCS-JOURNEYQA-001` / `VCS-TELEPHONY-001` 須確認正式通知/外撥邊界 |
| **SIP Trunk / Asterisk PBX（ARI + ExternalMedia）＋ 真人客服席位** | **NOT CONFIGURED / ABSENT** | Repo 僅有 Unit/IaC 測試；`deploy-dev.yml` 與 GitHub Secrets 無 SIP/ARI trunk 憑證、無測試 DID/席位分配 | **直接阻斷 `VCS-TELEPHONY-001`** |
| **真人國台語／混語音訊語料＋雙盲標註人員** | **NOT ACQUIRED（0 real human recordings）** | `tests/fixtures/voice-customer-service/README.md`：`real_human_audio_status: "not_acquired"` | **直接阻斷 `VCS-LANGGEOQA-001`** |

---

### B.3 建議下一步外部補齊清單（依解鎖槓桿排序，不含任何秘密值）

1. **已完成（本 PR）**：Hosted PostGIS 16 真 DB 驗證套件（`VCS-DBQA-001`）已對齊基線 `F2`。
2. **立即準備即時語音模型 Secret（解鎖 `VCS-INTEGRATION-001`）**：
   - 於 GCP Secret Manager（project `drts-dev-devcc-20260825`）建立：
     - `drts-dev-voice-media-internal-key`
     - `drts-dev-voice-openai-api-key`（或／與 `drts-dev-voice-gemini-api-key`，視首批開放 provider 而定）
   - 重跑 `Deploy — Dev` 使 `drts-dev-voice-media-worker` 自動掛載並開啟 `VOICE_NATIVE_ROUTE_ENABLED=true`。
3. **為 `VCS-JOURNEYQA-001` 設定非模擬金流／通知試驗環境**：決定測試用測試電話白名單，並針對受控退款案例對齊真實沙盒（ECPay sandbox 等），避免在 `DEV_PAX_REVIEW_DEMO_ENABLED=true` 的 `PSP_PROVIDER=fake` 下宣告自動退款通過。
4. **為 `VCS-TELEPHONY-001` 到位 SIP/Asterisk + 席位**：提供真實 SIP trunk／Asterisk ARI 與 ExternalMedia 連線、測試分機／電話號碼及 Ops Console 客服測試帳號。
5. **為 `VCS-LANGGEOQA-001` 徵集真人國台語語料與雙盲標註**：依 `tests/fixtures/voice-customer-service/stratified-corpus-plan.json` 5 個分層募集母語音訊並完成標註。
