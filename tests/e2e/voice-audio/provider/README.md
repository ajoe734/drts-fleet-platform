# Live SIP provider 離線預檢

`VOICE-E2E-LIVE-PROVIDER-001-DEV` 從 `origin/dev` 的 `7edcd587e2b824aec37a3ca291ae3bf6be37bf2c` 開始。規格依據為 #3885 合併版的[架構](https://github.com/ajoe734/drts-fleet-platform/blob/5a490d70af7a6a806a659bff38db4214f9cb4505/docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[執行計畫](https://github.com/ajoe734/drts-fleet-platform/blob/5a490d70af7a6a806a659bff38db4214f9cb4505/docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)、[驗收矩陣](https://github.com/ajoe734/drts-fleet-platform/blob/5a490d70af7a6a806a659bff38db4214f9cb4505/docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)。原卡 `VOICE-E2E-LIVE-PROVIDER-001` 負責正式 provider 接線及 hosted/live 驗收，COMPOSE 負責共用入口。

預檢只接受 `D2_sip_audio_live_provider`。新版診斷名稱 `media_only_deterministic`、既有類別 `D2_sip_audio_deterministic_provider` 與輸出標籤 `D2_deterministic_media_only` 均不得作為 live 請求的 `scope.evidenceClass`。

## 原卡接回位置

在隔離 hosted 控制端確認實際候選、執行身分與預定操作後，於開始計費、建立 SIP 通話或進入正式 Worker `main()` 之前呼叫 [preflightProvider](./preflight.mjs)。函式同步比對兩組已解碼的 JSON，時間由呼叫端提供。匯入 [evidence/format.mjs](../evidence/format.mjs) 時會讀取 repo 內的 86 案目錄。模組不讀環境變數、不連網、不寫檔。

```js
import { preflightProvider } from "./provider/preflight.mjs";

const result = preflightProvider(
  { run, output: [] },
  { now, receipt, executionAuthorization },
);
if (!result.ok) throw new Error(result.reason);
```

**所有結果的 `liveAuthorized` 都是 `false`。** 成功回傳 `{ ok: true, liveAuthorized: false, reason: null, sessions, reservedUsdMicros }`，表示離線比對一致並算出預留上界。拒絕只回傳 `{ ok: false, liveAuthorized: false, reason }`。不得把 `ok` 當作批准、扣款、預留收據或 D2 通過證據。

### 兩組輸入

1. 第一個參數為 `{ run, output }`。原卡依實際執行計畫組裝 `run`，拒絕額外欄位。
   - `scope` 沿用 `scopeShape`。包含完整小寫 40 hex `candidateSha`、候選與組件版本、資料、語料、設定、prompt、工具、run namespace、模型及音訊 profile 等。限定 `environment = isolated_hosted`、`evidenceClass = D2_sip_audio_live_provider`。必填 `pricingSha256` 與正整數 `costCeilingUsdMicros`，可帶 `cloudRunRevision`。預檢前省略 `executionAuthorization` 和 `budgetReservation`，避免循環引用或採信自填收據。
   - `cases` 為 1–8 個有順序、不重複的目錄 ID。`projectIdHash`、`runnerIdHash`、`runtimePrincipalHash` 分別綁定實際專案、runner 與 runtime 身分，使用 64 位小寫 hex。依 [evidence 規約](../evidence/README.md) 以一致的受控方式雜湊識別碼，不傳原始帳號。僅接受 `dataScope = isolated_synthetic`。
   - `validFrom`、`validUntil` 和控制端的 `now` 均為 UTC 毫秒時間戳，如 `2026-01-01T12:00:00.000Z`。必須滿足 `validFrom <= now < validUntil`。
   - 與 `run` 同層的 `output` 是待檢查的公開摘要陣列，無資料時明列 `[]`。每列限當次 `caseId`、受控 `trace` 及選填的 `callIdHash`、`providerSessionIdHash`。使用 #3752 的 `scanObjectForDeniedPatterns` 和封閉欄位清單。檢查只涵蓋傳入的摘要，發布前須重新檢查實際輸出及受控物件內容。
2. 第二個參數只由受控端提供。從受保護的批准紀錄取得獨立的 `executionAuthorization` 及對應 `receipt`，用可信時鐘提供 `now`。禁止從 dispatch、測試資料或待驗回執自行建立可信摘要。
   - `receipt` 格式為 `{ version: 1, taskId: "VOICE-E2E-LIVE-PROVIDER-001", decision: "approved", approverIdHash, run }`。`approverIdHash` 為 64 位小寫 hex。兩份 `run` 的 `manifestSha256` 必須相同，包含完整範圍、案例順序、窗口及費用上限。
   - `executionAuthorization` 和 `trace` 都使用 `controlledArtifact`，即 `{ sha256, uri }`，URI 為 `voice-evidence://controlled/sha256/<sha256>`。前者的摘要必須等於 `manifestSha256(receipt)`。比對摘要只能確認內容相符。控制端須另驗批准者權限、來源、撤銷狀態及本次額度，缺少任何一項都停止。
   - `preflight.test.mjs` 的 `simulatedController` 只模擬第二個參數，不能匯入 hosted 入口。舊八案 workflow、F4 回執和費率常數都不提供本次批准。

### 計價與拒絕原因

[既有計算器](../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs) 的 `reserveRunBudget` 以 `dry_run: false`、`includes_tts: true` 計算 Job、provider 和 TTS，無付費操作。匯出的 `pricingSha256` 是 `JSON.stringify(CONSERVATIVE_PRICING_SCHEDULE)` UTF-8 位元組的 SHA-256。只接受該表及下列正式 Worker 組合。

| provider          | model                                | protocol  |
| ----------------- | ------------------------------------ | --------- |
| `gemini_live`     | `gemini-live-2.5-flash-native-audio` | `v1beta1` |
| `openai_realtime` | `gpt-realtime`                       | `ga`      |

每案至少計一個獨立 session，VA-R06 重連再計一個。目前 #3752 可完整估算 VA-R01、VA-R03、VA-R05、VA-R06、VA-A02、VA-A04、VA-A05。其餘案例可能只計算運算費、共用 session 或需要單獨配額，預檢會拒絕。原卡的唯讀工具情境可先比對 VA-R03 的 `get_booking` 和 `search_service_knowledge` 需求，工具仍由模型自行選擇。

| reason                          | 拒絕情境                                                      |
| ------------------------------- | ------------------------------------------------------------- |
| `invalid_request`               | 計畫形狀、隔離條件、案例或預填收據不合規                      |
| `unsafe_output`                 | 摘要含敏感內容、未知欄位、錯誤引用或其他案例                  |
| `invalid_authorization`         | 缺少受控輸入、回執非本卡批准、時間戳或引用格式錯誤            |
| `authorization_digest_mismatch` | 回執與獨立取得的摘要不符                                      |
| `authorization_scope_mismatch`  | 實際計畫與核准計畫不同                                        |
| `outside_authorization_window`  | 尚未生效、已過期或窗口為空                                    |
| `invalid_cost_ceiling`          | 上限為零或超過 #3752 每次 5 美元的技術限制                    |
| `budget_unverified`             | 缺費率摘要、模型或協定未計價、TTS 或 session 漏計、缺獨立配額 |
| `budget_exhausted`              | 預留上界超過本次批准上限或計算器的 session 限制               |

原卡執行前仍須核實當期費率、所有付費項目、實際 Job 資源與 `EXECUTION_ENVELOPE`，在受控端預留整次費用並強制執行窗口、併發、速率、通話時長及金額限制。未涵蓋的額外費用、無法強制上限或缺執行授權時不得啟動。取得真實收據後，才將 `executionAuthorization`、`budgetReservation` 加回 evidence scope 並凍結最終摘要。原卡另收真 Asterisk、雙向 RTP、正式 Worker、模型自選工具與同 session 回送、API/DB、usage 及清理證據。

## 離線驗證與交接

```sh
timeout 120s node --test tests/e2e/voice-audio/provider/preflight.test.mjs
timeout 120s node --test tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 30s node_modules/.bin/eslint tests/e2e/voice-audio/provider/*.mjs --max-warnings=0
timeout 30s node_modules/.bin/prettier --check tests/e2e/voice-audio/provider
```

實作版本 `253a142e5268b73b9229624d574ea0586d45e60b`（`preflight.mjs` 未變更）、測試版本 `d9ff966faef1322110ec188bc9dfefe07a095b18`，Node v22.23.2。上述命令皆退出 0，預檢 13/13、共用工具 5/5，無跳過。離線紀錄 SHA-256 為 `269dea88a82a69f659e3324998f730403f2a3193d383469dc30274dcfa93f998`。最終候選及複驗結果由本卡交接紀錄綁定。

| 驗收項               | 程式依據與結果                                                                                                                                                                         | 尚待驗證                                                  |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 可重用介面、授權範圍 | base 無此介面。`preflightProvider` 測試 1–9 驗證兩種模型、欄位逐一刪除、範圍差異、時間邊界與舊回執拒絕                                                                                 | 真實受控授權及身分由原卡核實                              |
| 超額與未知定價       | base 的 `reserveRunBudget` 對 VA-B06 回報 0 session，VA-A04 加 VA-A01 只計 1。測試 10–12 驗證 `estimate` 拒絕漏計、缺價及少 1 微美元的上限，VA-R06 重連另計                            | 未查即時價格、未預留真實額度                              |
| 去識別與純離線       | `cb9311b9fd33af4d473f09991480ca564e0d24d9` 對敏感欄位已拒絕但回傳 `invalid_request`。新增測試 13 重現後統一回傳 `unsafe_output`，不回顯內容。全套攔截 fetch 和 TCP connect，呼叫數皆 0 | 無 hosted 執行、通話或 live 通過證據                      |
| 同版本交審及接回     | 以本卡 PR head 交 Codex2 獨審                                                                                                                                                          | 待同 SHA CI、dev 合併後回填原卡介面及版本。merge SHA 另記 |
