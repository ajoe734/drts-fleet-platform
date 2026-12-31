# 觸發通話 Voice API 來源歸因診斷

[trigger-source-attribution.mjs](./trigger-source-attribution.mjs) 在
`createScenarioCall` 與 `triggerApi` 的既有觀測邊界上，對無法核實或綁定矛盾的
`sessions` POST／GET、頂層 `capabilities` POST 以及 `recording-confirmation-evidence/query` POST（缺少或為空 session 段、尚未觀測到本通 `StasisStart`、
admission 尚未完成／失敗／缺件、`ambiguous` 異通道 `StasisStart`、多通道共用同 session 或同 `carrier_leg_id`、同通道重綁不同 session、
跨通重用前通 session／`carrier_leg_id`、本通路由與契約內文識別矛盾（`tool-executions` 的
`trustedContext.voiceSessionId` 缺漏／不符與選填 `trustedContext.confirmationUtterance.callerLegId`（依契約為 `voiceSessionId`）、
`pbx-recording-events` 的選填 `payload.callerLegId`（依契約為已受理 `carrier_leg_id`）、`events`／`events/` 的選填 `legId`（依契約對應 `voice.call_leg`，僅排除已知屬前通或其他已受理通道之腿，不假設所有合法事件只能有一種腿）、受理回覆已提供時 `recording-events` 與 PBX 契約路由的 `carrier_leg_id`／`brand_id` 矛盾（即使本通省略 `carrier_leg_id`，仍排除已知綁定於其他已受理通道的 `carrier_leg_id`），或 PBX 路由的 `carrierChannelId`
與已知本通通道矛盾；`recording-confirmation-evidence/query` 因無 session 路由，須具備本通正面已受理的 `carrier_leg_id` 證據（僅品牌相符不足，且不將 `carrier_leg_id` 改為所有受理的必填欄位）。嚴格區分兩種 `callerLegId` 語意與 ARI `carrierChannelId`；UUID 型通話腿識別（`carrier_leg_id`／`legId`／`payload.callerLegId`）在雜湊比對前會統一正規化為小寫連字號標準格式，且僅接受嚴格符合 PostgreSQL `uuid` 輸入語法者（大小寫、成對大括號 `{...}`、32 位元無連字號、僅於每 4 位 hex 邊界第 4/8/12/16/20/24/28 位後允許單一連字號，不含任何前後空白），非 UUID 不透明識別及含空白或非 4 位邊界連字號之畸形字串則維持精確語意，絕不作為同通正面證據或前通相符歸因；不將 SIP `Call-ID` 與錄音 `scope.callId` 比對，不解析憑證或改變授權，也不將選填欄位改為必要），以及其他 session／leg）透過
`rejectBeforeObserve()` 在進入 `line.observeFetch`（工具觀測）與 `forward()`
之前即以 `line.diagnostics().foreign.voiceApi` 採 fail-closed 拒絕，並對首筆
`foreign.voiceApi` 由 `0` 增至 `1` 的拒絕事件寫入最小去識別診斷
`trace.voiceApiSource`。尾端空路徑段（例如 `tool-executions/`、`pbx-recorded-disclosure/`、`recording-events/`）會在解析階段正規化，多餘非空路徑段（如 `tool-executions/extra`）則會於觀測前拒絕，使判定與 `call-source.mjs` 觀測一致。`tool-executions` 的 `providerCallId` 屬 provider wire
ID，不會與 ARI 通道比對；JSON 解析失敗不會跳過來源拒絕或外洩原文。
`pbx/admissions` 由包裝 `line.observeFetch` 單次追蹤，
同時涵蓋經由 `triggerApi` 與直接呼叫 `line.observeFetch` 的測試路徑。此機制
不放寬 admission、不改變合法同通轉送、工具計數、確認、重撥、逾時或任何通過
判定；真跨通、矛盾與無法核實的請求一律維持 `trigger_source_error`，在進入工具
觀測與轉送上游前停止。

## 為什麼既有 A01 收據無法判定來源

2026-12-30 開發 VM `930729729bfcd74b90059c99296c14f6ceb0c8ba` 的
`dev49/isolated-r2` 收據顯示：`VA-R01` 觸發完成後，`VA-A01` 在最後一筆
`speech_started`（`563 ms`）的時段觸發 `trigger_source_error`、
`foreign.voiceApi = 1`、`foreign.ari = 0`，並已取消且釋放。舊紀錄未保存
API 請求到達時刻、路由類別、當時的 `StasisStart` 與 admission 狀態，也未
比對是否與前通已綁定 session 相符。基準重跑（`.local/voice-3502-20261230/a01/baseline.mjs`）
證明六種拒絕路徑都能產生與原 A01 相同的 `events`、`frames`、`sourceError`；
三個正常對照組（正常同通、admission 早於 ARI、前通回覆晚於切換）皆正常轉送，
未觀察到觀測器自身誤歸屬。

原失敗與清場均須保留，不能將原 A01 假定為舊通請求，也不能計為 D2 live
或 D3 證據。

## `trace.voiceApiSource` 固定欄位

僅於首筆 `foreign.voiceApi`（`0 -> 1`）發生時記錄；每筆請求僅以自身
同步觀測到的 `beforeForeign`／`afterForeign` 增量單次結算（`settled`），
不在後續非同步回呼重評，也禁止借用其他請求的快照。若 `scope === "sessions"` 的請求未符合已驗證同通條件（`verifiedSameSession`：
非 `ambiguous`、未重用前通已綁定 session、具備非空 session token、已觀測本通 `StasisStart`、該通道無
pending admission、已綁定 session 與請求一致、無其他通道共用同一 session，且通過契約內文同通識別檢查），
`triggerApi` 會在呼叫 `line.observeFetch` 前先透過 `rejectBeforeObserve()`
補計一次 `foreign.voiceApi`（不重複計算）並立即以 `healthy()` 拋出
`trigger_source_error`，確保請求在進入工具觀測（`toolStarted`、`toolCompleted`、
`unmatchedTools`、`held`）與 `forward()` 之前即被攔截；同時保留首筆去識別的
`requestKind`、`stage`、`carrierObserved`、`ordinal` 與相對時序，無法核實或
矛盾時歸屬相關欄位維持 `"unknown"`、`false`、`null`。
`triggerApi` 安全解析 `tool-executions` 的 `toolCall`（`null` 或畸形 JSON 不拋
`TypeError`／`SyntaxError`），並在 `triggerApi` 實際觀測過 `pbx/admissions` 或完成
合法 `sessions` 交換後才更新前通雜湊參照，以排除相鄰通話重用同一 session 且不影響
同通重複受理、先入舊回呼晚回覆或未經 `triggerApi` 完成的單元測試重用同 `library`。
正常通話、純 ARI 錯誤或未觀測工具錯誤不寫入此欄。所有字串皆來自封閉
allowlist，缺件或矛盾一律記 `"unknown"` 或 `null`。

| 欄位                    | 意義與允許值                                                                                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `category`              | `bound_other_session`、`bound_other_leg`、`admission_pending`、`admission_not_observed`、`awaiting_stasis`、`unknown`                                                               |
| `requestKind`           | `events`、`tool_executions`、`recorded_disclosure`、`recording_events`、`recording_confirmation_query`、`confirmation_readback`、`handoff`、`dialogue_snapshot`、`booking_control`、`recovery`、`input_resolutions`、`capability_issue`、`session_read`、`other_session_post` |
| `stage`                 | `sip_invite`、`sip_answer`、`bridge_join`、`rtp_first_frame`、`session_ready`、`ready`、`unknown`                                                                                   |
| `carrierObserved`       | 請求當刻是否已觀測到符合本通 `callId` 的 ARI `StasisStart`（布林值）                                                                                                                |
| `admissionState`        | `bound`、`pending`、`not_observed`、`other_leg_only`、`unverified_channel`、`unknown`                                                                                               |
| `sameSessionVerifiable` | 僅在 `bound_other_session` 時為 `true`，其餘皆為 `false`                                                                                                                           |
| `sameSession`           | 可核實時為 `false`；無法核實時為 `null`                                                                                                                                             |
| `previousSessionMatch`  | 僅與同一 `library` 上一通已明確綁定且未矛盾的雜湊比對（布林值），缺件或矛盾為 `null`                                                                                                |
| `ordinal`               | 本通內第幾筆受觀測 Voice API（POST／GET）請求（從 `1` 起算的正整數）                                                                                                               |
| `atMs`                  | 請求到達時的單調時鐘整數毫秒，否則為 `null`                                                                                                                                         |
| `sinceLastEventMs`      | 與最後一筆已記錄事件的相對毫秒差，無法計算為 `null`                                                                                                                                 |
| `sinceLastFrameMs`      | 與最後一筆 UA frame 的相對毫秒差，無法計算為 `null`                                                                                                                                 |
| `sinceCarrierStasisMs`  | 與本通首次 `StasisStart` 的相對毫秒差；未觀測到或無法計算為 `null`                                                                                                                  |

## 去識別與邊界保證

- 不記錄 session ID、原始 URL 路徑、電話號碼、音訊、逐字稿、原始請求／回應內容或例外訊息。
- 跨通比對只透過模組內 `WeakMap` 保存前通已驗證的單向雜湊與 hasher 參照，不跨 `library` 共用，也不在失敗或矛盾後保留。
- 不變更 86 案清單、授權範圍、`call-source.mjs`、`drive-call.mjs`、產品程式、工作流或正式分母。
- 與 DEV-47（`9b85cc04820ecadd2b8a3332695fce4de0872f69`）僅共用 `scenario-triggers.mjs`，匯入置於 `createUaCaller` 之後以維持三方合併無衝突。

## 驗證與證據矩陣

離線執行（已由 `tests/e2e/voice-audio/ci/discovery.mjs` 自動收取）：

```sh
timeout 90s node --no-warnings --test tests/e2e/voice-audio/compose/trigger-source-attribution.test.mjs
```

| Finding／驗收項                         | 原始碼依據與修改位置                                                                                                   | 舊版重現 → 修正版結果                                                                                                   | 命令與證據位置                                                                               | 未驗項與具體限制                                   |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| A01 `foreign.voiceApi=1` 無法區分來源   | `scenario-triggers.mjs`（`createScenarioCall`、`triggerApi`）；新增 `trigger-source-attribution.mjs`                 | `930729729b` 基準 9/9（6 種拒絕產生相同 `sourceError`）→ 新增 `trace.voiceApiSource` 精確分類，3 正向與 15 負向全數符合 | `.local/voice-3502-20261230/dev52/baseline-before.json`；`trigger-source-attribution.test.mjs` | 原 A01 歷史收據無到達時刻，歷史來源仍未知          |
| 真跨通與未知維持拒絕、零轉送、去識別    | `trigger-source-attribution.mjs`（閉合 allowlist、不改變 `healthy()` 判斷）                                            | 所有負向維持 `trigger_source_error`、`forwarded=0`、`played=0`、`commands=0`；敏感字串零外洩                            | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 不構成 D2 live 或 D3 證據                          |
| Codex2 F1：空 session ID 與交錯同步歸因 | `trigger-source-attribution.mjs`（不跳過空 ID `sessions`、單次 `settled` 同步增量判定）；`scenario-triggers.mjs` 移除非同步重複 `entered()` | `e8ce865833` 紅燈（單筆空 ID 漏記；合法 `events@563` 與空 ID `recording-events@564` 交錯錯歸 `events`/`ordinal=2`/`563`）→ 修正版正確歸因該筆 `recording_events`、`category="unknown"`、保留時序且零轉送／工具／確認 | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 不推定歷史 `dev49/isolated-r2` 或 `dev52/isolated-r1` 實跑起因 |
| Codex2 F2：未綁定缺段 `/sessions` 與未見 `StasisStart` 拒絕 | `trigger-source-attribution.mjs`（包裝 `line.diagnostics` 補計 `extraForeignVoiceApi`，於 `(!hasSessionId \|\| !carrierObserved)` 且底層未遞增時補計 1 次、`clock.now()` 容錯）；`scenario-triggers.mjs` 不動 | `346f030c83` 紅燈（等待中 564ms、`StasisStart` 前 118ms、未送 admission 563ms 的無尾斜線 `/sessions` 轉送 1 次回 201 且無 `voiceApiSource`，嚴格探針退出 1）→ 修正版一律於 `forward()` 前拒為 `trigger_source_error`、`foreign.voiceApi=1`、`forwarded=0`、`category="unknown"` 並保留時序 | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 隔離代理證據，不推論產品 API 接受或原實跑起因 |
| Codex2 F3 & F4：矛盾綁定轉送與拒絕前工具觀測副作用 | `trigger-source-attribution.mjs`（`verifiedSameSession` + `rejectBeforeObserve()`、包裝 `line.observeFetch` 單次追蹤 `pbx/admissions`）；`scenario-triggers.mjs`（`through()` 前呼叫 `rejectBeforeObserve()` 攔截） | `cdb029fd7e` 紅燈（雙組探針 6 過 5 失敗退出 1：同 Call-ID 異通道前後到達與雙通道共用同 session 均轉送回 201；畸形 admission 前 `StasisStart` 之 `tool-executions` 寫入 `unmatchedTools`/`held` 的 `tool_call_started`/`tool_call_completed`）→ 修正版探針 11/11 通過退出 0，零轉送、零工具與確認副作用，保留重複同通道 `StasisStart`／同通道同 session 再受理／真跨通對照 | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 隔離代理證據，不推論產品 API 接受、建單或歷史實跑起因 |
| Codex2 F5 & F6：內文同通識別矛盾／安全解析與相鄰通話 session 重用 | `trigger-source-attribution.mjs`（`inspectSessionBody` 核對 `tool-executions` 必填 `trustedContext.voiceSessionId` 及 PBX 契約 `carrierChannelId` 矛盾，不比對 wire `providerCallId`；`priorEntry` 排除跨通重用且僅於 `triggerApi` 實際觀測後發布）；`scenario-triggers.mjs`（安全解析 `toolCall`、完成後呼叫 `ingress?.completed?.()`） | `02f93466da` 紅燈（`f5-f6-probe.mjs` 8 過 11 失敗退出 1：矛盾／缺欄／schema 有效工具、JSON `null` 工具 `TypeError`、`carrierChannelId` 矛盾之 handoff/disclosure、相鄰重用 session 之 `recording-events`）→ 修正版 19/19 通過退出 0，零轉送、零工具／播放／指令副作用，保留正反對照與 F1–F4 | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 隔離代理證據，不推論產品 API 接受、建單或歷史實跑起因 |
| Codex2 F5a & F5b：已受理腿／品牌矛盾與尾斜線路由正規化 | `trigger-source-attribution.mjs`（`admitted` 保存選填去識別 `carrier_leg_id`／`brand_id` 雜湊，`inspectSessionBody` 核對 `recording-events` 與 PBX 契約路由而不把 SIP Call-ID 當 `scope.callId`；`trimTrailingEmpty` 正規化 `rest` 尾空段並匯出 `isToolExecutionRoute`，對齊 `call-source.mjs` 並拒絕多餘段如 `tool-executions/extra`）；`scenario-triggers.mjs`（改用 `isToolExecutionRoute(url, request)` 偵測 `toolCall`） | `092a45c862` 紅燈（`f5a-f5b-probe.mjs` 6 過 7 失敗退出 1：跨通 closure／單欄腿或品牌矛盾／正確通道配錯 `carrierLegId` 之 disclosure、`tool-executions/`、`pbx-recorded-disclosure/`、`tool-executions/extra` 皆誤轉送）→ 修正版通過（見 `verification.md` §Round 6），零轉送、零工具／播放／指令副作用，保留省略選填受理欄位與原 F1–F6 對照 | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 隔離代理證據，不推論產品 API 接受、建單或歷史實跑起因 |
| Codex2 F5c、F5d & F7：確認與錄音同意 `callerLegId` 矛盾、頂層 `capabilities`／`GET sessions`／`recording-confirmation-evidence/query` 跨通重送 | `trigger-source-attribution.mjs`（`tool-executions` 核對選填 `confirmationUtterance.callerLegId` 為 `voiceSessionId`；`pbx-recording-events` 核對選填 `payload.callerLegId` 為已受理 `carrier_leg_id`；擴展 `parseVoiceApiRoute`／`startByLine` 涵蓋 `POST /capabilities`、`GET /sessions/:id*` 及 `POST /recording-confirmation-evidence/query`，不解析 GET 空 body 或憑證）；`scenario-triggers.mjs` 未修改 | `ea759af6fc` 紅燈（`f5c-f5d-f7-probe.mjs` 8 過 10 失敗退出 1：F5c 綁定與 R09 確認誤放行並進入 `held`、F5d 語音錄音同意誤轉送、F7 三類前通請求原樣轉送 201）→ 修正版 `18/18` 通過退出 0，零轉送／`held`／`confirmation_decided`／`receipt_committed`／掛斷副作用，保留正反對照與 F1–F6 | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 隔離代理證據，不推論產品 API 接受、核發權限、建單或歷史實跑起因 |
| Codex2 Round 8 F7 & F5（①/②）：缺本通 `carrier_leg_id` 之頂層查詢、`events.legId` 跨通重送、本通缺腿時他通道已受理腿 | `trigger-source-attribution.mjs`（`matchesOtherChannelCarrierLeg`；`isRecordingQueryRoute` 要求 `boundCarrierLeg && legKey === boundCarrierLeg`；`inspectSessionBody` 核對 `events`／`events/` 選填 `legId` 並於 `pbx-recording-events`、`recording-events`、PBX 契約路由及 `events` 排除他通道已受理腿，保留合法多腿與選填欄位）；`scenario-triggers.mjs` 未修改 | `81f5e7d9cd` 紅燈（`f7-f5-r8-probe.mjs` 7 過 12 失敗退出 1：兩組均於 563ms 誤轉送回 201）→ 修正版見 `verification.md` §Round 8，零轉送／工具／播放／指令副作用，保留正反對照與 F1–F7 | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 隔離代理證據，不推論產品 API 接受、建單或歷史實跑起因 |
| Codex2 Round 9 F5：同一受理腿 UUID 大小寫／PG 等值表示比對漏攔 | `trigger-source-attribution.mjs`（新增 `canonicalizeCarrierLegId`／`hashCarrierLeg` 並在全部 8 個 `carrier_leg` 雜湊處統一套用；保留非 UUID 不透明識別精確語意與 F7 正面證據，不正規化 session／brand／channel）；`scenario-triggers.mjs` 未修改 | `459fbdcea6` 紅燈（`f5-uuid-r9-probe.mjs` 8 過 17 失敗退出 1：大小寫／mixed／braced／compact／padded 皆於 563ms 誤轉送回 201）→ 修正版見 `verification.md` §Round 9，零轉送／工具／播放／指令副作用，保留同通／多腿／選填／不透明識別與 F7 對照 | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 隔離代理證據，不推論產品 API 接受、PG 寫入、建單或歷史實跑起因 |
| Codex2 Round 10 F5／F7：UUID 正規化過寬（剝除前後空白、允許每 2 位 hex 插入連字號） | `trigger-source-attribution.mjs`（以嚴格 `PG_UUID` 取代 `UUID_WRAPPER`／`UUID_HEX_PAIRS`：禁止空白、成對 `{...}`、僅允許 4 位 hex 邊界單一連字號）；`trigger-source-attribution.test.mjs`（修正 Round 9 `legAPadded` 為 `legATail8_4` 並新增 Round 10 PG 邊界、前通診斷與不透明識別對照）；`scenario-triggers.mjs` 未修改 | `b03d29c56a` 紅燈（`f5-f7-uuid-r10-probe.mjs` 44 過 24 失敗退出 1：G1 `16/24`、G2 `5/7`、G3 `23/37`；畸形末段 `10+2` 與空白變形誤轉送並誤報 `previousSessionMatch=true`）→ 修正版見 `verification.md` §Round 10，零轉送／工具／播放／指令副作用並與 PG 16 `pg_input_is_valid` 37/37 一致 | `trigger-source-attribution.test.mjs`；`.local/voice-3502-20261230/dev52/verification.md`    | 隔離代理與 PG 型別輸入證據，不推論產品 API 接受、寫入、建單或歷史實跑起因 |
| DEV-47 三方合併相容（不接手 H11）       | `scenario-triggers.mjs` 僅 3 處最小變更（`import` 置於 `createUaCaller` 後）                                           | `git merge-tree --write-tree HEAD 9b85cc04820ecadd2b8a3332695fce4de0872f69` 驗證無衝突並於暫存合併樹執行測試            | `.local/voice-3502-20261230/dev52/merge-trial-dev47.txt`                                     | 未修改或推送 DEV-47 分支                           |
| 同 SHA 獨立審查、完整 CI、合併 `dev`    | 草稿 PR 交接至 `Codex2`                                                                                                | 待審查與 GitHub bus 觸發完整 CI                                                                                         | 見 PR 與 `verification.md`                                                                   | 僅依實際 run 結果更新，不預填通過                  |
