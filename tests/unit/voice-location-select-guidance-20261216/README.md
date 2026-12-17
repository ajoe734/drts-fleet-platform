# VOICE-LOCATION-SELECT-GUIDANCE-20261216 · 讓語音模型可見「查到地點後要選定」

## 問題與既有證據

hosted run `49696507468`（`053cdf0dcb`，收據 artifact `full-booking-49696507468-*`）兩通真實
Gemini 通話共 4 次 `resolve_location` 全為 `mode=search`、參數完整、API 皆回
`needs_input`。模型從未呼叫 `mode=select`，直接用非 `location_ref` 的值呼叫
`prepare_booking`，於 `voice-domain-tool-ports.ts` 的 `findLocationByLocationRef`
查無而回 `LOCATION_AMBIGUOUS`，零訂單。工具說明與查詢結果都沒告訴模型還有
select 這一步。

## 修正範圍（流程與檢查不變，只補可見指引）

- `location_ref` 仍只能由後端在 `select` 成功後產生；`search`/`refine` 不自動
  選定，`prepare_booking`/`prepare_booking_change` 不接受 `candidate_ref` 或
  `location_task_ref`；版本、過期、session/scope、服務區檢查全數保留
  （`docs/02-architecture/target-voice-multilingual-and-conversational-geo.md` §4）。
- `packages/contracts/src/voice-agent-tools.ts`：
  - `resolve_location` 的業務 `description` 新增固定指引：`search`/`refine`
    只回候選（`data.candidates`），要取得 `location_ref` 須再以
    `mode=select` 帶同一個 `location_task_ref`、
    `expected_resolution_version`（＝回應的 `resolution_version`）、
    `candidate_ref`；零筆或多筆候選時先問乘客，唯一且已符合乘客描述時才可
    直接 select。
  - `prepare_booking`、`prepare_booking_change` 的
    `pickup_location_ref`/`dropoff_location_ref` 參數說明新增固定指引：
    必須是 select 成功回傳的 `location_ref`，不是 `candidate_ref`、
    `location_task_ref` 或地址文字。
  - 本地參數驗證失敗（`parseVoiceProviderToolCall` 的
    `INVALID_TOOL_ARGUMENTS`，例如空白 ref）的 `argumentGuidance` 對這兩個
    工具補上同一句固定指引。
- `apps/api/src/modules/geo/voice-location.service.ts`：`search`/`refine`
  回應在候選數 ≥1 時新增 `ResolveLocationToolOutput.suggestedNextActions =
["resolve_location"]`；候選數為 0 時不附加（不得暗示可以 select）。
  `createVoiceConversationalGeoPort`（測試用介接層）同步透傳。
- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`：
  - `handleResolveLocation` 透傳上述 `suggestedNextActions` 到
    `VoiceToolExecutionResult.suggested_next_actions`（既有欄位，只填工具
    名稱）。
  - `prepare_booking` 既有的 `LOCATION_AMBIGUOUS` 拒絕補上
    `suggested_next_actions: ["resolve_location"]` 並把訊息改成明確指向
    `mode=select`。
  - `prepare_booking_change` 原本在 prepare 階段完全不驗證
    `changes.pickup_location_ref`/`dropoff_location_ref`（只在
    `respond_to_confirmation` 真正 commit 時才驗證，與 `prepare_booking`
    的即時驗證不對稱）。新增與 `prepare_booking` 相同的即時驗證：呼叫既有
    `findLocationByLocationRef`（`repo.findResolvedLocationByRef`，以
    `location_ref` 欄位查詢且檢查 `expires_at`），查無時立即拒絕並附同一句
    指引。`candidate_ref`、`location_task_ref`、過期 ref 在這個查詢裡都是
    「查無」，收斂成同一條路徑，不需要分案判斷。commit 時的既有複查不變
    （defense in depth）。
- 新增文字一律為固定字串或列舉，未帶入乘客輸入、地址、電話或 Zod 原始
  issue。`voiceToolExecutionResultSchema` 既有欄位與 strict 驗證未改；
  Gemini、OpenAI 兩個 provider 都經 `buildProviderToolCatalog()` 的同一來源
  取得新說明。

## 測試

- `contract-guidance.test.ts`：直接核對 `VOICE_AGENT_TOOL_REGISTRY` 的固定
  說明文字，以及 `parseVoiceProviderToolCall` 對空白 `location_ref` 的
  `argumentGuidance`。
- `resolve-location-next-step.test.ts`：經
  `createVoiceConversationalGeoPort` + 正式的
  `InMemoryVoiceLocationRevisionRepository`（與
  `tests/unit/voice-customer-service/geo.test.ts` 相同的介接層，非另一套
  mock）跑 `VoiceLocationService.executeConversationalResolve`：
  search 零/一/多筆候選、refine 後零/非零候選、select 成功後
  `location_ref` 可用、select 用未知 `candidate_ref` 被拒。
- `prepare-booking-location-ref-guard.test.ts`：直接呼叫
  `VoiceDomainToolPorts.executeToolCall`：
  - `prepare_booking`／`prepare_booking_change` 以已 select 成功的
    `location_ref` 呼叫成功（回歸基準）。
  - 兩者以 `candidate_ref` 樣式、`location_task_ref` 樣式、未知／過期 ref
    呼叫皆被拒（`LOCATION_AMBIGUOUS`）且附
    `suggested_next_actions: ["resolve_location"]`。
  - `prepare_booking_change` 不含地點變更時不受影響（回歸基準）。

未改 `VOICE_BASELINE_SYSTEM_INSTRUCTIONS`，未加入任何測試專用分支或特定
地址；三個候選皆為中性範例資料。

## 離線驗證紀錄

Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4。證據目錄：
`.local/voice-location-select-guidance-20261216/`。未啟動任何產品服務、未連
PostgreSQL、未用瀏覽器，也未手動 dispatch workflow。

| 項目                                                | 命令                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 結果                                                                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本卡新增測試                                        | `pnpm exec vitest run tests/unit/voice-location-select-guidance-20261216`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 3 檔 23 過，0 敗、0 略過                                                                                                                                                              |
| 工具契約與雙 provider 一致性                        | `pnpm exec vitest run --maxWorkers=2 tests/unit/voice-agent-tool-schema-parity-20261215 tests/unit/voice-customer-service tests/unit/voice-w7-provider-wire-20261212/dispatcher.test.ts tests/unit/audit-voice-application-regression-20261018/voice-domain-tool-ports.test.ts`                                                                                                                                                                                                                                                                              | 29 檔 408 過，0 敗                                                                                                                                                                    |
| 既有地點／訂房回歸（LLM redesign、W7、PBX、歷史單） | `pnpm exec vitest run --maxWorkers=2 tests/unit/voice-llm-redesign-20261207 tests/unit/voice-native-sip-gcp/uv-native-004.test.ts tests/unit/voice-native-sip-gcp/uv-native-001.test.ts tests/contract/unattended-voice-source-receipts.test.ts tests/unit/voice-r03-confirm-utterance-evidence-20261210 tests/unit/voice-r03-history-order-auth-20261210 tests/unit/voice-no-pbx-acceptance/scenarios.test.ts tests/unit/uv-exec-026.test.ts tests/unit/audit-voice-application-regression-20261018 tests/unit/voice-confirmation-readback-wiring-20261209` | 31 檔 529 過，0 敗                                                                                                                                                                    |
| Geo 候選／接送點既有回歸                            | `pnpm exec vitest run --maxWorkers=2 tests/unit/voice-r03-geo-google-destinations-20261211 tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211 tests/unit/voice-r03-geo-ports-20261211 tests/unit/uv-exec-013.test.ts`                                                                                                                                                                                                                                                                                                                              | 7 檔 104 過，0 敗                                                                                                                                                                     |
| 契約編譯                                            | `pnpm exec tsc -p packages/contracts/tsconfig.json --incremental false`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | exit 0                                                                                                                                                                                |
| API app 型別                                        | `pnpm exec tsc -p apps/api/tsconfig.json --incremental false --noEmit`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 1 個既有、與本卡無關的錯誤（`apps/api/src/modules/auth/iap-subject.adapter.ts` 缺 `resolveGoogleIapJwtVerificationKey` export，本卡未碰 `auth`/`control-plane-auth`，確認非本卡引入） |
| voice-media-worker 型別                             | `pnpm exec tsc -p apps/voice-media-worker/tsconfig.json --noEmit --incremental false`                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | exit 0                                                                                                                                                                                |
| 本卡測試型別                                        | `pnpm exec tsc -p .local/voice-location-select-guidance-20261216/tsconfig.tests.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | exit 0                                                                                                                                                                                |
| Lint                                                | `pnpm exec eslint packages/contracts/src/voice-agent-tools.ts apps/api/src/modules/geo/voice-location.service.ts apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts tests/unit/voice-location-select-guidance-20261216/*.ts --max-warnings=0`                                                                                                                                                                                                                                                                                                     | exit 0                                                                                                                                                                                |
| Format                                              | `pnpm exec prettier --check packages/contracts/src/voice-agent-tools.ts apps/api/src/modules/geo/voice-location.service.ts apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts tests/unit/voice-location-select-guidance-20261216 tests/fixtures/unattended-voice/models-profiles.json`                                                                                                                                                                                                                                                            | exit 0                                                                                                                                                                                |
| 目錄固定值重算                                      | `node_modules/.bin/tsx -e '…buildProviderToolCatalog() vs models-profiles.json tools_catalog.tools deepEqual + sha256…'`                                                                                                                                                                                                                                                                                                                                                                                                                                     | 一致，19 個工具，sha256 `3aed0f3e357749e570d58fa7f35b94d6b219ef3bdeee7ed3049474bfeb55d65e`                                                                                            |

## 未驗項

- `tests/integration/voice-customer-service/r03-geo-ports.integration.test.ts`
  需要 `UV_BOOKING_TEST_DATABASE_URL`，本機未設定，`describe.skipIf` 跳過
  （未改動此檔）；`tests/integration/voice-customer-service/
r03-qualification.integration.test.ts` 的既有
  `pickup_location_ref: session.pickupRef` 案例是已 select 成功的合法
  ref，推論不受 `prepare_booking_change` 新增的即時驗證影響，但未在本機
  以真實 PostgreSQL 重跑；兩者皆待 hosted PostgreSQL CI 驗證。
- 真實通話驗證（VOICE-E2E-LIVE-PROVIDER-001-DEV-4 既有驗收範圍）本卡不
  宣稱已完成。
