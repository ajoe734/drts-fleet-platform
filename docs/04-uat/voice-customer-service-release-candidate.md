# 連續 LLM 語音客服：凍結驗收候選 F 選取規則與 Manifest

- 日期：2026-12-08，Asia/Taipei。
- 任務：`VCS-CLEANUP-001`。本文件只定義候選 F 的選取規則與待填 manifest 格式；**實際 merge SHA 與各項 manifest 值由 Supervisor 在本任務候選實際合併進 `dev` 之後填入**，不在本文件自行先填尚未產生的自身 SHA。
- 用途：`VCS-DBQA-001`、`VCS-INTEGRATION-001`、`VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001`、`VCS-RELEASE-001` 目前均為 `blocked`，等待本文件記錄的候選 F 才能開始其各自的 hosted 驗收；這些任務只驗 F，不得另造資料或假驗。

## 1. 候選 F 的選取規則

1. F 是 `VCS-CLEANUP-001` 這次候選實際合併進 `dev` 後的 **完整 merge SHA**（40 字元），不是 PR 分支 head、不是 squash 前的 commit，也不是本 worktree 當前尚未合併的 HEAD。
2. 合併前必須滿足：
   - 本候選通過既有 reviewer（`Claude2`）核准同一 `REVIEWED_SHA`；
   - GitHub bus 記錄的對應 CI 全綠；
   - [cleanup-evidence.md](../03-runbooks/voice-customer-service-cleanup-evidence.md) 第 7 節 VA-A03 判讀為 `passed`（若合併時的實際 SHA 與 evidence 文件查核時的 SHA 不同，須先依該文件第 3 節方法對新 SHA 重跑全 repo reference 掃描，確認結論不變，再視為 F 的有效前提）。
3. F 一旦記錄，下方 DBQA/INTEGRATION/JOURNEYQA/TELEPHONY/LANGGEOQA/RELEASE 的 `assigned_cases_passed_on_f` 等驗收只對這一個 SHA 有效；candidate 交審後保持不變，任何後續修正（包含本任務自己的退修）都必須產生新 SHA，不得回改已記錄的 F。
4. 若凍結後發現產品缺陷（例如 [cleanup-evidence.md 第 6 節](../03-runbooks/voice-customer-service-cleanup-evidence.md#6-已知殘留產品缺口不阻擋本次凍結-f列入-f2-範圍提示) 列出的 F02／F04，或既有防回歸測試盲區修正後新發現的問題），由原 finding 對應的 owner 在其原 task 修正、產生新候選，Supervisor 依下方第 3 節格式重新記錄為 **F2**，並在第 4 節標明哪些已用 F 做的驗收因此失效、需要在 F2 重跑。

## 2. 候選 F 的 Manifest 欄位定義（待 Supervisor 填值）

| 欄位 | 內容規則 | 值（合併後填） |
| --- | --- | --- |
| **`F4` 候選基線（`merge_sha`，目前有效）** | **`adf35659c0094a012c3c08c027f0d2d5601ea2fe`**（`VOICE-R03-F4-CANDIDATE-REFREEZE-20261211` 於 2026-12-21 重算凍結）；在 `F3` 之後合併母卡十五項相依與 SMS 前提共 16 筆（#3761/#3794、#3818、#3804、#3886、#3966、#4071、#3972、#3756、#4028、#4075、#3816、#3783、#3829、#3835、#3968、#3771），解除 F02 可信 utterance、F04 歷史訂單、F05/F06/F09 確認交易與資格、F08 回撥對象、F13 一般計程車／Google 入口／ports、自然錄音同意等 R03 缺口。完整查證見 [voice-r03-f4-freeze-20261221.md](./evidence/voice-r03-f4-freeze-20261221.md) |
| `F3` 候選基線（`merge_sha`，已由 `F4` 取代） | **`0fe49a47744d726aae819ca0aeff1a2d9c17ef8d`**（`dev` head，2026-12-10）；在 `F2` 之後含語音產品變更 PR [#3692](https://github.com/ajoe734/drts-fleet-platform/pull/3692)（`4f2bae1be8`，OpenAI Realtime + Vertex AI Gemini Live 雙 provider 接線、Gemini 預設模型改為 `gemini-live-2.5-flash-native-audio`、Cloud Run metadata OAuth token）與 PR [#3717](https://github.com/ajoe734/drts-fleet-platform/pull/3717)（`3bada9aa6`，確認回讀正式播放接線與 fail-closed readiness） |
| `F2` 候選基線（`merge_sha`，已由 F3 取代） | **`7d9ce081a90d29c5b3683b668270a64cee49ed98`**（原凍結為產品基線 **F2**；含 [#3687](https://github.com/ajoe734/drts-fleet-platform/pull/3687)、[#3669](https://github.com/ajoe734/drts-fleet-platform/pull/3669) F02 與 [#3685](https://github.com/ajoe734/drts-fleet-platform/pull/3685) F11） |
| `merge_sha`（原 `F`） | `527724b19293821ee38ed7005c2158102cbfa33c`（已由 `F2` 取代，保留供歷史對照） |
| `merge_pr` | 原 `F`：[#3686](https://github.com/ajoe734/drts-fleet-platform/pull/3686)（squash merge，headRefOid `a87f740bb3368433dbb677ae6892582f869940a6`，mergedAt 2026-12-08T22:48:41Z）；**`F2`**：[#3687](https://github.com/ajoe734/drts-fleet-platform/pull/3687) + [#3669](https://github.com/ajoe734/drts-fleet-platform/pull/3669) + [#3685](https://github.com/ajoe734/drts-fleet-platform/pull/3685)（`7d9ce081a90d29c5b3683b668270a64cee49ed98`，mergedAt 2026-12-08T23:51:49Z；後續 W7 測試/文件 PR 若零 `apps/`/`packages/`/`infra/` 變更，不改變 `F2` 產品位元組） |
| `dev_ancestor_check` | **`F4`**：`git merge-base --is-ancestor adf35659c0094a012c3c08c027f0d2d5601ea2fe origin/dev` → exit 0；母卡十五項相依＋SMS 前提共 16 筆 merge SHA 逐一以 `--is-ancestor` 核實 → 全數 exit 0（見 [freeze 紀錄](./evidence/voice-r03-f4-freeze-20261221.md) §2）。以下為 `F3` 原記錄：`0fe49a4774` 為 `origin/dev` head；`git merge-base --is-ancestor 7d9ce081a90d29c5b3683b668270a64cee49ed98 origin/dev` → exit 0、`4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5` → exit 0（`527724b192` 亦仍為 ancestor → exit 0） |
| `schema_manifest` | `V0147__voice_continuous_llm_multi_task.sql`（`F`、`F2`、`F3`、`F4` 下皆為最新 voice-booking 核心檔；`F4` 下 sha256 仍為 `07cba50f186ddc5dac94201fceb2774db9ac3e9eb6c9156b690907ec37e7c46e`，未變更；`F3→F4` 另新增 `V0148__voice_geo_call_budget.sql`、`V0150__subsidy_rules.sql`、`V0151__voice_handoff_reason_capacity.sql`，`git diff 7d9ce081a9..0fe49a4774 -- infra/migrations apps/api/src/modules/voice-booking` 為空） |
| `config_profile_manifest` | **`F4` 相對 `F3` 的 runtime 旗標**：R03 修正均在既有 `apps/api/src/modules/voice-booking`／`apps/voice-media-worker` 模組內落地，未發現新增 env key 名稱（各任務 PR 描述與本輪 diff 審視一致）；`VOICE_BOOKING_RESULT_DELIVERY` 仍由 `.github/workflows/deploy-dev.yml:1390` 於 `DEV_PAX_REVIEW_DEMO_ENABLED=true`（現行變數值，2026-10-15 設定）時注入 `=twilio`，此為讀工作流程原始碼與變數值得到的靜態判讀，**非**已確認的 F4 部署期實際值（見下方 `runtime_manifest` 的 deploy-dev 缺口）。以下為 `F3` 相對 `F2` 原記錄：（`apps/voice-media-worker`）：`VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN`、`VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED`（既有，現由 `deploy-dev.yml` 依 `aiplatform.googleapis.com` 或 `drts-dev-voice-openai-api-key` 自動開啟）、`VOICE_CONFIRMATION_READBACK_MODE`、`VOICE_CONFIRMATION_TTS_PROVIDER`、`VOICE_CONFIRMATION_TTS_API_KEY`、`VOICE_CONFIRMATION_TTS_ACCESS_TOKEN`、`VOICE_CONFIRMATION_TTS_GCP_PROJECT`、`VOICE_CONFIRMATION_TTS_USE_METADATA_TOKEN`、`VOICE_CONFIRMATION_TTS_LANGUAGE`、`VOICE_CONFIRMATION_TTS_MODEL`、`VOICE_CONFIRMATION_TTS_URL`、`VOICE_CONFIRMATION_TTS_VOICE`；`VOICE_NATIVE_GEMINI_MODEL_ID` 預設值改為 `gemini-live-2.5-flash-native-audio`（舊預設 `gemini-live-2.5-flash` 於 `us-central1` 實測 HTTP 404）。以下為 `F2` 原記錄：`F2`（`7d9ce081a9`）與 `F` 無新增 env key（`git diff 527724b192..7d9ce081a9 -- apps/ packages/` 無 `process.env` 變更）：`server.ts`：`VOICE_MEDIA_INTERNAL_KEY`、`VOICE_PBX_CALLBACK_NOTICE_DIR`、`VOICE_PBX_RECORDING_NOTICE_DIR`、`VOICE_DIALOGUE_PROVIDER_NAME`。`dialogue-provider-composition.ts`：`VOICE_DIALOGUE_PROVIDER_NAME`、`VOICE_NATIVE_PROVIDER`、`VOICE_NATIVE_GEMINI_ACCESS_TOKEN`、`VOICE_NATIVE_GEMINI_PROJECT`、`VOICE_NATIVE_GEMINI_LOCATION`、`VOICE_NATIVE_GEMINI_MODEL_ID`、`VOICE_NATIVE_GEMINI_VOICE`、`VOICE_NATIVE_REALTIME_API_KEY`、`OPENAI_API_KEY`、`VOICE_NATIVE_REALTIME_URL`、`VOICE_NATIVE_INPUT_TRANSCRIPTION_MODEL`。`language-router.ts`：`VOICE_REPLY_VERIFIED_LANGUAGES` |
| `runtime_manifest` | **`F4`（`adf35659c0094a012c3c08c027f0d2d5601ea2fe`）**：`CI (integration trunk)` → [run 50826238630](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50826238630) **success**（`integration` job [156862722360](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50826238630/job/156862722360)：R03 真 PostgreSQL 18 檔 327/327 passed、0 failed、0 pending；DBQA V0147 5/5 passed、0 pending，detail 見 [freeze 紀錄](./evidence/voice-r03-f4-freeze-20261221.md) §5）。**`Deploy — Dev` 缺口**：最新成功部署 run [50708287957](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50708287957)（headSha `06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`）早於 F4，`git diff --shortstat` 對 `apps packages infra` 有 192 檔差異（含多個語音模組檔），不滿足零差異規則，故**沒有** F4 本身的部署、revision 或旗標證據；該 run 的 `drts-dev-api-00381-hgx`、`drts-dev-voice-media-worker-00017-cdw`（2026-12-21T03:58Z，100% 流量）僅供歷史對照，不代表 F4 現況，詳見 freeze 紀錄 §6。以下為 **`F3`（`0fe49a4774`）** 原記錄：`CI (integration trunk)` → [run 48509232558](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48509232558) **success**（`integration` job `149023505857`：`VCS-DBQA-001 real PostgreSQL suite: 5 passed, none skipped`、`VCS-COMPOSE-001 hosted cutover suite: 3 passed, none skipped`、PostgreSQL command/crash matrix 15 passed、UV-EXEC-024 32 passed；`Unit tests` `149032614101` success）；`Deploy — Dev` → [run 48594930617](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48594930617)：`Build & push images (voice-media-worker)` `149324904223`、`DB migration` `149327927448`、`Deploy services` `149329507507`、`Dev health check` `149334494395` 皆 success（Cloud Run revision 名稱與 env 待具 GCP 權限者以 `gcloud run services describe drts-dev-voice-media-worker` 回填）。前一版 `4f2bae1be8` 部署 [run 48308100487](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48308100487) success，revision `drts-dev-voice-media-worker-00009-5k5` 實測 `VOICE_NATIVE_ROUTE_ENABLED=true`、`VOICE_NATIVE_PROVIDER=auto`、`VOICE_NATIVE_GEMINI_MODEL_ID=gemini-live-2.5-flash-native-audio`、`VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN=true`。以下為 `F2` 原記錄：三者 `package.json` `version` 均為 `0.1.0`。**`F2` 產品基線（`7d9ce081a9`）**：`CI (integration trunk)` → [run 48190712412](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48190712412) **success**（含 PostGIS 16 `integration` job [147919748304](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48190712412/job/147919748304) success）；`Deploy — Dev` → [run 48197643281](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48197643281) **success**（`drts-dev-api-00348-kvw`、`drts-dev-voice-media-worker-00006-xrq`，`DRTS_CANDIDATE_SHA=7d9ce081a90d29c5b3683b668270a64cee49ed98`）。原 `F`：`CI (integration trunk)` on `a87f740bb` → [run 48175932471](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48175932471/job/147865817068) success |
| `data_version` | 由後續驗收任務在執行時回填（DBQA 證據見 `voice-customer-service-dbqa-evidence-f2-20261209.md`） |

## 3. 候選歷史

| 候選 | merge_sha | 狀態 | 備註 |
| --- | --- | --- | --- |
| F | `527724b19293821ee38ed7005c2158102cbfa33c` | **已由 F2 取代** | PR [#3686](https://github.com/ajoe734/drts-fleet-platform/pull/3686)，reviewer `Claude2` 於 2026-12-08T22:46:14Z approve `a87f740bb3368433dbb677ae6892582f869940a6`；候選 CI [run 48175932471](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48175932471/job/147865817068) success；[cleanup-evidence.md](../03-runbooks/voice-customer-service-cleanup-evidence.md) 第 7 節 VA-A03 = passed；squash merge 於 2026-12-08T22:48:41Z 進 `dev` |
| F2 | `7d9ce081a90d29c5b3683b668270a64cee49ed98` | **已由 F3 取代** | 在 `F` 之後依序合併 PR [#3687](https://github.com/ajoe734/drts-fleet-platform/pull/3687)（`3c8ecb3471`）、PR [#3669](https://github.com/ajoe734/drts-fleet-platform/pull/3669)（`4e22bb6aab`，F02 自然確認回讀完成與 `sourceUtteranceRefs` 接線）、PR [#3685](https://github.com/ajoe734/drts-fleet-platform/pull/3685)（`7d9ce081a9`，F11 `refund_access` 授權前置檢查）。VA-A03 複檢確認 `apps/voice-media-worker/src/dialogue/intent-routing/` 仍不存在、`apps/`/`packages/` 零舊入口殘留（僅 `reply-guard.ts:8` 為歷史 JSDoc 註解）；trunk CI [run 48190712412](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48190712412) 與 shared dev 部署 [run 48197643281](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48197643281) 全綠 |

| F3 | `0fe49a47744d726aae819ca0aeff1a2d9c17ef8d` | **已由 F4 取代** | 在 `F2` 之後合併語音產品 PR [#3692](https://github.com/ajoe734/drts-fleet-platform/pull/3692)（52/52 checks 綠，merge `4f2bae1be8`）與 [#3717](https://github.com/ajoe734/drts-fleet-platform/pull/3717)（`3bada9aa6`），其餘為非語音產品 PR。VA-A03 複檢：`origin/dev` tree 無 `apps/voice-media-worker/src/dialogue/intent-routing/`。trunk CI [run 48509232558](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48509232558) success；shared dev 部署 [run 48594930617](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48594930617) 之 Deploy services / Dev health check success |

| **F4** | **`adf35659c0094a012c3c08c027f0d2d5601ea2fe`** | **已凍結（目前有效基線）** | `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211` 於 2026-12-21 重算：在 `F3` 之後合併母卡十五項相依＋SMS 前提共 16 筆 PR（詳見 [freeze 紀錄](./evidence/voice-r03-f4-freeze-20261221.md) §2），全數以 `git merge-base --is-ancestor` 核實為祖先。trunk CI [run 50826238630](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50826238630) success，`integration` job 327/327 R03 案例與 5/5 DBQA 案例皆通過、0 略過。**尚無與 F4 零差異的成功 `Deploy — Dev` run**，部署與旗標證據待補（見 freeze 紀錄 §6） |

## 4b. F4 失效範圍記錄

- **觸發原因**：F3（`0fe49a4774`）凍結後，R03 §2 全部確認缺口（F02 可信 utterance、F04 歷史訂單、F05/F06/F09 確認交易與資格、F08 回撥對象、F13 一般計程車／Google 入口／ports、自然錄音同意）陸續合併，`apps/api/src/modules/voice-booking`、`apps/voice-media-worker` 與對應 migration 均有產品位元組變更，依第 1 節第 3–4 點須重新凍結。
- **對已執行 W7 證據之影響**：`VCS-DBQA-001` 已於 `F2` 完成並結案。訂正（Codex #4289 審查退回）：`F3→F4` 的 `apps/api/src/modules/voice-booking` **並非無核心檔變更** —— `git diff --shortstat 0fe49a4774 adf35659c0 -- apps/api/src/modules/voice-booking` 是 **37 檔變更，+13,466／−5,555 行**（含 `voice-confirmation.service.ts`、`voice-domain-tool-ports.ts`、`voice-booking.controller/module/repository.ts`、`voice-callback.service.ts` 等），`V0151__voice_handoff_reason_capacity.sql` 也對 `voice.handoff` 表執行 `ALTER COLUMN`。`VCS-DBQA-001` 的證據不因此作廢的真正理由只限 **schema 本身**：`infra/migrations/V0147__voice_continuous_llm_multi_task.sql` 這一個檔案在 F3→F4 之間 sha256 未變（`07cba50f186ddc5dac94201fceb2774db9ac3e9eb6c9156b690907ec37e7c46e`），且 F4 trunk CI 已重跑同一 `dbqa-v0147.integration.test.ts`，結果 `5 passed, none skipped`；V0148／V0150／V0151 是另外新增的 migration，不改動 V0147 既有欄位定義，但不代表 `voice-booking` 模組整體無變更。完整可核對差異清單見 [voice-r03-f4-diff-name-status-20261221.md](./evidence/voice-r03-f4-diff-name-status-20261221.md)。`VCS-INTEGRATION-001`／`VCS-JOURNEYQA-001`／`VCS-TELEPHONY-001`／`VCS-LANGGEOQA-001`／`VCS-RELEASE-001` 在 `F3` 凍結期間均無已宣告通過的驗收，無需作廢；後續一律以 **`F4`** 為唯一有效候選。F3 上執行過的任何確認類旅程（建單／改單／取消／回撥／退款確認）不得當作 F4 的通過證據，因為相關缺口（F06 自鎖、F08 回撥綁定錯誤對象等）在 F3 當時尚未修正。

## 4a. F3 失效範圍記錄

- **觸發原因**：`apps/voice-media-worker` 在 `F2` 後有產品位元組變更（#3692 雙 native provider 與 Vertex metadata token；#3717 確認回讀播放與 readiness），依第 1 節第 3–4 點須重新凍結。
- **對已執行 W7 證據之影響**：
  - `VCS-DBQA-001`：已於 `F2` 完成並結案。`F2..F3` 無 `infra/migrations` 與 `apps/api/src/modules/voice-booking` 變更，且 `F3` trunk CI `integration` job 已重跑同一 `dbqa-v0147.integration.test.ts`，結果 `5 passed, none skipped`；DB 層證據不因 F3 失效。
  - `VCS-INTEGRATION-001`、`VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001`、`VCS-RELEASE-001`：在 `F2` 期間均無已宣告通過的驗收，無需作廢；後續一律以 **`F3`** 為唯一有效候選。

## 4. F2 失效範圍記錄

- **觸發原因**：`F`（`527724b192`）凍結後，原 finding owner 合入產品修正：
  1. PR [#3669](https://github.com/ajoe734/drts-fleet-platform/pull/3669)（`4e22bb6aab`）：修復 **F02**（自然確認回讀完成呼叫與 `sourceUtteranceRefs` 接線，`VCS-CONFIRM-001` / `VCS-AUDIO-001`）。
  2. PR [#3685](https://github.com/ajoe734/drts-fleet-platform/pull/3685)（`7d9ce081a9`）：修復 **F11**（退款資格評估前先驗證 `refund_access` grant，VA-S01）。
  3. PR [#3687](https://github.com/ajoe734/drts-fleet-platform/pull/3687)（`3c8ecb3471`）：`VCS-CLEANUP-001` 後續補充。
- **對已執行 W7 證據之影響**：經查核，在 `F`（`527724b192`）凍結期間，6 項 W7 任務（`VCS-DBQA-001`、`VCS-INTEGRATION-001`、`VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001`、`VCS-RELEASE-001`）**均無已宣告通過的 W7 驗收證據**，故不存在需作廢之已通過 W7 報告；所有後續 W7 正式驗收一律以 **`F2`（`7d9ce081a90d29c5b3683b668270a64cee49ed98`）** 為唯一有效產品候選。

## 5. 依賴此候選（目前為 F4）的下游任務

| 任務 | 目前狀態 | 需要候選的理由 |
| --- | --- | --- |
| `VCS-DBQA-001` | done（F2；F3、F4 trunk 重跑均 5/5） | 真 PG migration/schema/repository hosted dry run 須綁定單一候選 |
| `VCS-INTEGRATION-001` | blocked | native provider/registry/route 驗真須綁定單一候選 |
| `VCS-JOURNEYQA-001` | blocked | 38 個 L/B/C/S 案例的真旅程須綁定單一候選 |
| `VCS-TELEPHONY-001` | blocked | 13 個 H/R09 案例的真線路/席位證據須綁定單一候選 |
| `VCS-LANGGEOQA-001` | blocked | 19 個 M/G 案例的原音訊/地理驗證須綁定單一候選 |
| `VCS-RELEASE-001` | blocked | 86 案例彙整、部署與回復演練須綁定單一候選 |

這些任務各自的 `assigned_cases_passed_on_f` 只對上方第 3 節記錄的實際 `merge_sha` 有效；任一任務發現產品缺陷，依第 1 節第 4 點流程處理，不自行在此文件宣告通過。
