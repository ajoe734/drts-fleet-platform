# VOICE-TOOL-SCHEMA-PARITY-20261215 · 語音工具參數核對

## 來源與範圍

[工具契約 §2、§3.3、§5](../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 與[定位契約](../../../docs/02-architecture/target-voice-multilingual-and-conversational-geo.md)規定由同一目錄宣告參數，參照、授權、費用、版本與確認證據仍由後端驗證。

[voice-agent-tools.ts](../../../packages/contracts/src/voice-agent-tools.ts) 的 `VOICE_AGENT_TOOL_REGISTRY`、`voiceAgentToolArgsSchemas` 和 `voiceAgentToolCallSchema` 共用參數檢查。兩個原生 session 用 `parseVoiceProviderToolCall`，API 的 `VoiceToolGatewayService.executeToolCall` 再以 `voiceToolExecutionRequestSchema` 驗證工具和可信上下文。輸出目錄仍由 `buildProviderToolCatalog()` 產生。Gemini setup 用 `parametersJsonSchema`，OpenAI session 和 response 經 `getRealtimeVoiceTools()` 用 `parameters`，比較器也取相同目錄。

## 19 個工具的修正前後

基準 `8ed78701a9074874551f8e7ed401470424eb071e`。原本的頂層必填、列舉與拒絕未宣告欄位保留，工具名稱、業務 description、系統提示詞、並行與轉接權限都未改。下表列出補入參數 description 的限制。所有文字長度均為去除首尾空白後的 UTF-16 單位，參照一律 1–160。日期遵循 `voiceDatetimeOffsetRegex`，有效日期加 T 和 HH:mm，可有秒及小數秒，末尾須有 Z、±HH:mm 或 ±HHmm，例如 `2026-12-17T09:20+08:00`。正整數上限為 9007199254740991。

| 工具                           | 原本對外說明與缺口                                               | 修正後可讀出的規則                                                                                                                   |
| ------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| resolve_location               | 只要求 mode、field，未說明各分支、線索更新型別或數量             | 下表詳列三種模式及 op。field 限 pickup 或 dropoff，禁止自填座標。                                                                    |
| search_service_knowledge       | query 必填，無長度                                               | query 1–600。                                                                                                                        |
| begin_identity_verification    | purpose、method、target 必填，target 只要求 kind                 | contact_ref 只帶 kind、contact_ref。claimed_contact 只帶 kind、phone，電話去空白後可有前置 +，須 8–15 位 ASCII 數字。                |
| complete_identity_verification | challenge_ref、code 必填，無長度                                 | 參照上限與 code 1–32。                                                                                                               |
| list_bookings                  | 全選填，from、to 是任意字串                                      | from、to 都要上述日期與位移，status 1–200、hint 1–600。空物件合法。                                                                  |
| get_booking                    | booking_ref 必填，無長度                                         | booking_ref 遵循參照限制。                                                                                                           |
| prepare_booking                | 上下車參照、timing、passenger_count 必填，漏列時間分支和數量限制 | timing 見下表。人數 1–8、行李 0–8 均為整數。能力 0–4 項，限 wheelchair 或 child_seat。產品偏好 1–200、乘客指示 1–600，所有參照有界。 |
| prepare_booking_change         | booking_ref、changes 必填，但看似接受空變更                      | changes 至少一項。沿用上下車、接送點、時間、人數、行李、能力、乘客指示限制。無產品偏好或聯絡人變更欄位。                             |
| prepare_booking_cancellation   | booking_ref 必填，無長度                                         | booking_ref、可選 task_ref 遵循參照限制，reason 若有須 1–600。                                                                       |
| present_confirmation           | proposal_ref 必填，無長度                                        | 只收 proposal_ref，遵循參照限制。                                                                                                    |
| respond_to_confirmation        | proposal_ref、decision 必填，已有決定列舉                        | 補參照長度。保留 confirm、reject、correct、unclear，禁止自行加 confirmed 或語音證據。                                                |
| get_operation_status           | operation_ref 必填，無長度                                       | operation_ref 遵循參照限制。                                                                                                         |
| prepare_customer_case          | mode、category、description 必填，漏列補件規則                   | append 必有 case_ref，create 仍可選。description 1–2000，參照有界。                                                                  |
| get_customer_case              | 兩欄均選填，表面可全空                                           | case_ref、hint 至少一項，也可兩者都有。hint 1–600。                                                                                  |
| prepare_refund                 | booking_ref、reason 必填，金額只寫整數                           | reason 1–600，requested_amount_minor 若有須正安全整數。保留金額授權。                                                                |
| request_handoff                | initiated_by 和兩欄文字必填，已給原始長度，漏去空白語意          | reason_summary、customer_goal 各去空白後 1–600。保留兩種發起者。                                                                     |
| get_handoff_status             | handoff_ref 必填，無長度                                         | handoff_ref 遵循參照限制。                                                                                                           |
| cancel_handoff                 | handoff_ref 必填，無長度                                         | handoff_ref 遵循參照限制。                                                                                                           |
| prepare_callback               | contact_ref、callback_window、pending_goal 必填，無長度          | callback_window 1–200、pending_goal 1–600，含 replace_handoff_ref 在內的參照有界。                                                   |

| 分支                  | 必填                                                                                                        | 選填、互斥及數量                                                                                                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| search                | mode、field、description 1–600                                                                              | 只可再給 task_ref、clues。clues 可含 locality、landmark、entrance_description、road_names 1–6 項、mobility_constraints 1–8 項，文字各 1–200。relation 限 near、beside、opposite、behind、at_entrance。 |
| refine                | mode、field、location_task_ref、正整數 expected_resolution_version、description 1–600、clue_updates 0–12 項 | 可給 reject_candidate_refs 1–10 項。兩陣列合計至少一項，即使只排除候選也必須給 clue_updates。                                                                                                          |
| set / remove          | set 只給 op、field、value。remove 只給 op、clue_ref                                                         | set 的 locality、landmark、entrance_description 收 1–200 文字，road_names、mobility_constraints 收 1–8 項 1–200 文字，relation 限上述五值。                                                            |
| select                | mode、field、location_task_ref、正整數 expected_resolution_version、candidate_ref                           | 只可再給 pickup_point_ref。                                                                                                                                                                            |
| on_demand / scheduled | 即時只給 mode。預約須 mode、帶位移的 pickup_at 和 time_zone 1–200                                           | 訂車和改時間共用同一份 timing。即時不能帶有內容的預約欄位。                                                                                                                                            |

`variantFields` 從嚴格分支取得可用鍵。只有合法判別值下、其他分支專屬且值為 `""`、`null`、`[]` 的鍵可移除。空格、空物件、未知鍵、有效分支的空欄位、錯誤模式與非空多餘值仍交 Zod。沒有預填時間、位置、身分或確認決定。空的能力清單與零件行李在改單仍是有效變更。

## 官方依據與回覆流程

- [Google Cloud Gemini Live 函式呼叫](https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/multimodal-live#function_calling)與 [Gemini Live 工具](https://ai.google.dev/gemini-api/docs/live-tools)說明在 setup 宣告函式、以相符 ID 回傳工具結果。[FunctionDeclaration 與 Schema](https://ai.google.dev/api/caching#FunctionDeclaration)列出參數、陣列項目、列舉與描述，`parametersJsonSchema` 的範例包含封閉物件。
- [OpenAI RealtimeFunctionTool](https://developers.openai.com/api/reference/resources/realtime) 將 parameters 定義為 JSON Schema。[Realtime 函式呼叫](https://developers.openai.com/api/docs/guides/realtime-conversations#function-calling)列出參數與回傳事件。[Function calling](https://developers.openai.com/api/docs/guides/function-calling)及 [JSON Schema 範例](https://developers.openai.com/api/docs/guides/structured-outputs)補充封閉物件與陣列結構。
- 目錄只用 `type`、`properties`、`required`、`description`、`enum`、`items`、`additionalProperties`。條件、範圍、格式與多型 value 以文字表達，避免將 Zod 的判別聯集、正則或自訂 refine 直接交給模型。沒有啟用 strict structured outputs，也不假定即時模型會強制執行每條規則。
- `GeminiLiveDuplexSession.receiveTools` 送一次 toolResponse。`OpenAiRealtimeDuplexSession.handleServerEvent` 送一次 function_call_output，僅有參數錯誤的普通回合在 completed 後送一次 response.create。再錯須等新輸入或合法提案，避免自動重試迴圈。含合法提案的回合交原本的 route 批次處理。取消、插話、隔離確認與傳輸失敗都不能觸發額外確認。
- 錯誤提示只從宣告和已知模式取文字。回覆外層保留協定必要 ID，內容排除原始參數、未知鍵名、Zod issue、內部追蹤 ID。未知工具、錯誤 ID 或不成物件的封包不產生提案。

## 交接與驗證

- #3887 的 `10829b270dbcc38ffc0f3d858822683b085d3b4b` 在共用契約增加換車提示。#3968 的 `2c2b06e42d66ea8cdd9d33de4259c72ea054d10b` 同時涉及 Gemini pendingConnect 及 OpenAI 重連、傳輸、播放與事件。本卡修改共用參數契約與兩端工具事件。相容性檢查見下表，未合入未審分支。
- [registry.test.ts](registry.test.ts) 從公開欄位、列舉、指示與界限生成正常資料，逐葉改值、刪鍵，再送真實 argSchema 和完整 tool call。反向列舉 Zod 結構，另測條件、授權及空值。單側漂移實驗分別變更公開人數必填及上限，或在獨立 Zod 分支收緊人數、新增選填鍵及枚舉，原檢查均能偵測。
- [providers.test.ts](providers.test.ts) 僅模擬 WebSocket。兩端使用正式 session、目錄、事件分派和驗證。含 B01 即時、B02 預約、B03 改時間、B04 取消、三種定位、覆誦與回答。確認退回不產生提案，同 ID 重播不重送，新 ID 更正只產生一次合法提案。未使用實際音訊，未驗證建單、派單、計費或真實通話結果。DEV-4 仍需按原驗收比對呼叫 ID 有效性、參數結果、回覆及模型後續動作，不能推定原八次停頓都是同一原因。

### 離線驗證紀錄

Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、Zod 4.6.7。證據目錄為 `.local/voice-tool-schema-parity-20261215/db9973e9b/`。未執行產品服務、PG、瀏覽器、直播模型、部署或手動 workflow。

| 觸發情境                | 舊版 → 修正                                                                                                                                                                                                                             | 退出碼及紀錄                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| search 只傳 mode、field | 8ed78701a 在正式 Zod 被拒，公開 mode 缺說明。Gemini 回「args.description: Invalid input: expected string, received undefined」，另案外洩未知鍵。OpenAI 未送工具結果且錯誤事件含未知鍵。f72a4e9ef 加模式說明，7735061c5 統一退回與更正。 | 原 providers.test.ts 退出 1，19 敗 2 過，before.log。原雙端案例與既有 session、隔離確認回歸退出 0，66 過，duplex.log。 |
| 參數錯誤重播或發送失敗  | 7735061c5 增測送出失敗時拋出傳輸例外。8b37d6934 的 sendArgumentRecovery 限定原連線並改用固定錯誤訊息。                                                                                                                                  | replay-first.log 退出 1，53 過 1 敗。replay.log 退出 0，55 過，含回覆與續答兩種失敗。                                  |
| 契約單側變動與 B01–B04  | 9da20f0f8 兩檔 51 過。db9973e9b 使用真正的 Zod 延伸分支與穩定斷言訊息，涵蓋所有工具。                                                                                                                                                   | registry.log、parity-final.log 退出 0。專項 2 檔 101 過，0 敗、0 略過。                                                |
| 型別、格式及 lint       | 契約編譯、worker 型別、ESLint 和 Prettier 通過。單獨對測試檔呼叫 tsc 未載入工作樹 paths，連到共用 node_modules 舊契約，退出 2。改用與根 tsconfig 相同的工作樹來源別名後通過。                                                           | build-contract.log、check-worker-final.log、alias-final.log、lint.log、lint-tests.log、format.log 均退出 0。           |
| 舊版目錄固定值          | db9973e9bf8c8818171485985c20648fc1700056 的 19 個工具更新參數，既有 models-profiles.json 未同步。                                                                                                                                       | regression-last.log 退出 1，46 檔 766 過、5 敗、0 略過。另有既有轉接測試替身缺快照方法警告。                           |

擴大回歸的五項失敗分別為 `voice-llm-redesign.test.ts:997` 和 `uv-native-004.test.ts:602` 的目錄比對，以及 `uv-native-004.test.ts:908,1203,2595` 的驗證器拒絕。後三項使用 `operations/verification/unattended-voice-eval.mjs:283,500` 比對 `JSON.stringify(tools_catalog.tools)` 的 SHA-256。此值不同於加上版本再排序的 `computeVoiceToolRegistryHash()`。

### #4039 固定目錄修正與重驗

在 `4c9fb566d940c933da535b9a23bcfc4fffee0002` 重現上述五項失敗。取得寫入範圍後，`c87a76704775b06d626dab66e28c83dc0d17dd20` 只替換 [models-profiles.json](../../fixtures/unattended-voice/models-profiles.json) 的 `tools_catalog.tools`。以工作樹的 `voice-agent-tools.ts` 直接執行 `buildProviderToolCatalog()`，按原順序逐項深比對，另比對序列化字串與雜湊。19 個工具的名稱、類型和業務說明均不變。陣列前 2606 位元組和後 1072 位元組完全相同，保留模型設定、版本和行為政策。整份檔案的摘要會隨陣列改變，簽章、授權檢查和原測試斷言均未修改。

- 原目錄 SHA-256 為 `0f3387f89500272ab3ce854bdc33c17ce36c1749a656a0587860c6bb41954d45`。
- 從契約原始碼與編譯產物分別產生的工具陣列，以及更新後的固定陣列，序列化後的 SHA-256 均為 `2fe9a0f67cd90064c002001054e79dbaca0b469d6fec671d072ab408df8b1d3c`。此處記錄實算值，驗證時重新產生目錄。

本輪紀錄在 `.local/voice-tool-schema-parity-20261215/4c9fb566d-fixture/`。各組測試分開計數，專項包含在擴大回歸內。以下修正後的測試均零失敗、零略過。

| 驗收情境                          | 修正前後與範圍                                                                                                                                                                                           | 退出碼與證據                                                                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 兩項目錄比對、三項驗證器拒絕      | 原兩檔 78 過、5 敗、0 略過。同步 19 項後原兩檔 83 全過。                                                                                                                                                 | `before-fixture.log` 退出 1，`generate.log`、`after-fixture.log` 退出 0。                                                                   |
| 雙端更正、重播、B01–B04、單側漂移 | 兩端 session 55 過，加上參數契約共 101 過。                                                                                                                                                              | `providers.log`、`parity.log` 退出 0。                                                                                                      |
| 擴大回歸與簽章驗證                | 46 檔由 766 過、5 敗改為 771 全過。另跑離線來源收據驗證 58 過。既有轉接替身缺少 `getDialogueSnapshotRestoration` 的警告仍在。                                                                            | `regression.log`、`receipts.log` 退出 0。                                                                                                   |
| 契約、worker、專項型別與格式      | 測試型別沿用工作樹根 tsconfig 的 paths。Prettier 包含固定目錄。                                                                                                                                          | `contracts.log`、`worker.log`、`test-types.log`、`lint.log`、`format.log` 退出 0。                                                          |
| #3887、#3968                      | 兩次合併預演均無衝突。#3968 的 patch-id 因鄰近的 OpenAI 註解不同而異，逐檔雙向比對確認雙方增刪行完整保留。Vitest 額外載入預演樹的共用契約與兩個 session，跑專項和既有 Gemini、OpenAI 測試，4 檔 122 過。 | `3968.log` 的含上下文比對退出 1，差異見 `3968-context.diff`。`lines-3887.log`、`lines-3968.log`、`overlap-tests.log` 退出 0。僅驗重疊檔案。 |

候選 SHA、分支及 PR head 由 handoff 記錄。交接後仍需 Claude 同 SHA 獨審、完整 CI 和受保護 dev 合併，再通知 DEV-4。離線的合成簽章和模擬連線不代表真實通話已驗收。

### #4039 第 2、3 片退修

Claude 已審的 `2260a410fbdd55ceef79b6b04152d3bf92851a6e` 在 [CI 49556141383](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49556141383) 有兩個失敗。原分支合併 `origin/dev` 的 `e433d1759` 後，W7、兩個 session 及工具契約與退回版相同。下列紀錄在 `.local/voice-tool-schema-parity-20261215/2260a410f-wire/repair-1853/`，各組測試有重疊。

| 觸發情境                                                                                                                         | 定位與修正                                                                                                                                                                                                                                                                                                                                                                           | 重現及重驗                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [第 3 片](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49556141383/job/152750955640) 的 `dispatcher.test.ts:114`  | OpenAI `handleServerEvent` 可直接回覆參數錯誤。原測試把兩次傳送都算成業務派送。`04460f33b` 在 [dispatcher.test.ts](../voice-w7-provider-wire-20261212/dispatcher.test.ts) 同時核對 `tool_result_sent` 的呼叫雜湊與 `function_call_output`。壞 JSON 零回覆，`bad-schema` 恰一次 `INVALID_TOOL_ARGUMENTS`，`first-call` 恰一次成功。保留派送順序、重播前後不重送，以及完成後續答一次。 | 原版 W7 13 過 2 敗，`before.log` 退出 1。修正斷言後派送 5 案全過，`dispatcher.log` 退出 0。正式 route 在 `executeToolCall` 僅派送 `first-call` 一次。                                                                                                                |
| [第 2 片](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49556141383/job/152750955668) 的 `observation.test.ts:138` | Gemini `receiveTools` 漏處理整個 `args` 為 `null` 的封包。`30c836e0b` 只在此入口恢復 `call?.args ?? {}`。省略、`null`、空物件在 19 個工具中只有 `list_bookings` 可產生空參數提案。其餘 18 個工具逐筆退件，`get_booking` 提示缺 `booking_ref`。                                                                                                                                       | `603c8c8f1` 新增 [providers.test.ts](providers.test.ts) 案例，原 session 加 W7 共 70 過 20 敗，缺 1 個提案與 18 個退件，另有原觀測失敗。`gemini-red.log` 退出 1。改入口後相同 90 案全過，`gemini-green.log` 退出 0。另跑 W7 15 過、0 敗、0 略過，`wire.log` 退出 0。 |

當 Gemini 的整個 `args` 是陣列、字串、數字或布林值時，仍拒絕提案。物件中的 `status: null`、錯誤型別和未知鍵仍回參數錯誤。直接送入共用 Zod 的 `null` 在 19 項都失敗。測試沿用記憶體傳輸，W7 另替換 PBX 與執行回呼以控制完成順序。此輪未改 OpenAI 產品碼、觀測器、`observation.test.ts`、`memory.ts`、授權或共用契約。

`30c836e0b` 重跑原 15 個引用測試檔，從 449 過、2 敗變為 Vitest 468 過加 node:test 3 過，含新增 20 案。專項 121 過，雙端與既有 provider 測試 96 過，均零失敗、零略過。見 `refs.log`、`node.log`、`parity.log`、`providers.log` 和 `exits.txt`。契約、worker、專項、W7 型別及 ESLint 均退出 0。

#3968 交審 `fde9ab8a83f142443d10ddc07f42a03fb0d8f141` 後已核對共用檔無未提交修改。與 #3887 的 `10829b270` 及此版 #3968 分別預演，雙向比對重疊檔增刪行、載入三個預演檔跑 142 案皆通過，見 `overlap-before.log`、`lines-3887.log`、`lines-3968.log` 和 `overlap.log`。未合入其他 PR。新候選仍需同版獨審及完整 CI，包含原本失敗的兩片。

### 重跑命令

```bash
D=tests/unit/voice-agent-tool-schema-parity-20261215
P=apps/voice-media-worker/src/providers/native-voice
C=packages/contracts/src/voice-agent-tools.ts
F=tests/fixtures/unattended-voice/models-profiles.json
W=tests/unit/voice-w7-provider-wire-20261212
timeout 120s pnpm exec vitest run --maxWorkers=2 "$W" "$D/providers.test.ts"
timeout 120s pnpm exec tsc -p "$W/tsconfig.json" --incremental false --noEmit
# 這份清單內的 native-tool-events.test.ts 只做離線投影，測試禁止網路呼叫。
refs=$(git grep -lE 'OpenAiRealtimeDuplexSession|GeminiLiveDuplexSession|voice_tool_proposal_invalid|tool_result_sent' -- tests/ | grep -E '\.test\.(ts|mjs)$')
timeout 30s node --test $(grep '\.test\.mjs$' <<< "$refs")
timeout 240s pnpm exec vitest run --maxWorkers=2 $(grep '\.test\.ts$' <<< "$refs")
timeout 30s pnpm exec tsx -e '
  const assert = require("node:assert/strict")
  const { createHash } = require("node:crypto")
  const { buildProviderToolCatalog } = require("./packages/contracts/src/voice-agent-tools.ts")
  const actual = buildProviderToolCatalog()
  const pinned = require("./tests/fixtures/unattended-voice/models-profiles.json").tools_catalog.tools
  const digest = v => createHash("sha256").update(JSON.stringify(v)).digest("hex")
  assert.equal(actual.length, 19)
  assert.equal(pinned.length, actual.length)
  actual.forEach((tool, i) => assert.deepEqual(pinned[i], tool))
  assert.equal(JSON.stringify(pinned), JSON.stringify(actual))
  assert.equal(digest(pinned), digest(actual))
  console.log(actual.length, digest(actual))
'
timeout 180s pnpm exec vitest run --maxWorkers=2 tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts tests/unit/voice-native-sip-gcp/uv-native-004.test.ts
timeout 100s pnpm exec vitest run "$D/providers.test.ts"
timeout 120s pnpm exec vitest run --maxWorkers=2 "$D"
timeout 300s pnpm exec vitest run --maxWorkers=2 "$D" tests/unit/voice-customer-service/ tests/unit/voice-llm-redesign-20261207/ tests/unit/voice-r03-confirm-utterance-evidence-20261210/ tests/unit/voice-r03-history-order-auth-20261210/ tests/unit/voice-no-pbx-acceptance/scenarios.test.ts tests/unit/voice-native-sip-gcp/uv-native-00{1,4}.test.ts tests/unit/uv-exec-026.test.ts tests/unit/audit-voice-application-regression-20261018/qualified-readback-composition.test.ts
timeout 120s pnpm exec vitest run tests/contract/unattended-voice-source-receipts.test.ts
timeout 155s pnpm exec tsc -p packages/contracts/tsconfig.json --incremental false
timeout 180s pnpm exec tsc -p apps/voice-media-worker/tsconfig.json --noEmit --incremental false
mkdir -p .local/voice-tool-schema-parity-20261215
T=.local/voice-tool-schema-parity-20261215/tsconfig.tests.json
printf '{"extends":"../../tsconfig.json","compilerOptions":{"incremental":false},"include":["../../%s/*.test.ts"]}\n' "$D" > "$T"
timeout 180s pnpm exec tsc -p "$T"
timeout 180s pnpm exec eslint "$C" "$P/"{gemini-live,openai-realtime}-duplex-session.ts "$D/"*.test.ts "$W/dispatcher.test.ts" --max-warnings=0
timeout 180s pnpm exec prettier --check "$C" "$P/"{gemini-live,openai-realtime}-duplex-session.ts "$D" "$F" "$W/dispatcher.test.ts"
timeout 30s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
timeout 45s git merge-tree --write-tree HEAD 10829b270dbcc38ffc0f3d858822683b085d3b4b
timeout 45s git merge-tree --write-tree HEAD fde9ab8a83f142443d10ddc07f42a03fb0d8f141
```
