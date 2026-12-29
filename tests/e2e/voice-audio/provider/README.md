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

[既有計算器](../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs) 的 `reserveRunBudget` 以 `dry_run: false`、`includes_tts: true` 計算 Job、provider 和 TTS，無付費操作。匯出的 `pricingSha256` 是 `JSON.stringify(CONSERVATIVE_PRICING_SCHEDULE)` UTF-8 位元組的 SHA-256。該費率表僅涵蓋 `us-central1` 的 Cloud Run Job 計算費（1 vCPU + 1 GiB RAM），且沿用 [probe workflow](../../../../.github/workflows/voice-d2-live-provider-probe.yml#L347-L392) 的同區約定（將單一 `region` 同時傳入 Job `--region` 與 Gemini location）；因此 `preflightProvider` 匯出 `PRICED_JOB_REGION = "us-central1"`，只接受該費率表及下列 `region` 為 `us-central1` 的正式 Worker 組合。

| provider          | model                                | protocol  | region        |
| ----------------- | ------------------------------------ | --------- | ------------- |
| `gemini_live`     | `gemini-live-2.5-flash-native-audio` | `v1beta1` | `us-central1` |
| `openai_realtime` | `gpt-realtime`                       | `ga`      | `us-central1` |

若原卡未來改用非 `us-central1` 區域，或將 provider endpoint 與 Cloud Run Job 拆為不同區域，禁止直接套用本模組的 `us-central1` 費率；控制端必須獨立綁定 Job 區域並對應已驗證的區域費率表後才能放行。

`preflightProvider` 在 `reserveRunBudget` 通過後，重用 [budget-and-privacy.mjs](../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs) 的 `plannedProviderSessionsForCase`，逐案要求每個案例至少對應 1 個獨立計價的 session，再核對加總等於 `reserveRunBudget` 的 `planned_provider_sessions` 且不超過 `EXECUTION_ENVELOPE.maxTotalProviderSessions`（8）：

- `gemini_live`：`VA-R05` 為 2（1 對話 + 1 確認判斷）、`VA-R06` 為 5（2 × 120s 對話 + 3 × 60s 確認判斷）；其餘可獨立計價案例（`VA-R01`、`VA-R03`、`VA-A02`、`VA-A04`、`VA-A05`）各為 1。
- `openai_realtime`：每次確認回答另開 1 條轉錄連線。`VA-R05` 為 7（1 對話 + 5 轉錄 + 1 重連）、`VA-R06` 為 5（2 × 120s 對話 + 3 轉錄）；其餘可獨立計價案例各為 1。

因先逐案核對獨立計價覆蓋，再核對總 session 與上限，`VA-R05`/`VA-R06` 的額外判斷或重連連線不會抵銷未計價或共用啟動案例（如 `VA-B06`、`VA-A01`）；預備案例（`VA-C07`、`VA-G08`、`VA-G11`）在無獨立配額時仍會由 `reserveRunBudget` 以 `budget_unverified` 拒絕。所有正式上限（US$5、8 條連線、費率表）維持不變。原卡的唯讀工具情境可先比對 VA-R03 的 `get_booking` 和 `search_service_knowledge` 需求，工具仍由模型自行選擇。

| reason                          | 拒絕情境                                                                  |
| ------------------------------- | ------------------------------------------------------------------------- |
| `invalid_request`               | 計畫形狀、隔離條件、案例或預填收據不合規                                  |
| `unsafe_output`                 | 摘要含敏感內容、未知欄位、錯誤引用或其他案例                              |
| `invalid_authorization`         | 缺少受控輸入、回執非本卡批准、時間戳或引用格式錯誤                        |
| `authorization_digest_mismatch` | 回執與獨立取得的摘要不符                                                  |
| `authorization_scope_mismatch`  | 實際計畫與核准計畫不同                                                    |
| `outside_authorization_window`  | 尚未生效、已過期或窗口為空                                                |
| `invalid_cost_ceiling`          | 上限為零或超過 #3752 每次 5 美元的技術限制                                |
| `budget_unverified`             | 缺費率摘要、區域未計價、模型或協定未計價、TTS 或 session 漏計、缺獨立配額 |
| `budget_exhausted`              | 預留上界超過本次批准上限或計算器的 session 限制                           |

原卡執行前仍須核實當期費率、所有付費項目、實際 Job 資源與 `EXECUTION_ENVELOPE`，在受控端預留整次費用並強制執行窗口、併發、速率、通話時長及金額限制。未涵蓋的額外費用、無法強制上限或缺執行授權時不得啟動。取得真實收據後，才將 `executionAuthorization`、`budgetReservation` 加回 evidence scope 並凍結最終摘要。原卡另收真 Asterisk、雙向 RTP、正式 Worker、模型自選工具與同 session 回送、API/DB、usage 及清理證據。

## 離線驗證與交接

```sh
timeout 120s node --test tests/e2e/voice-audio/provider/preflight.test.mjs
timeout 120s node --test tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 30s node_modules/.bin/eslint tests/e2e/voice-audio/provider/*.mjs --max-warnings=0
timeout 30s node_modules/.bin/prettier --check tests/e2e/voice-audio/provider
```

程式與測試複驗版本 `758945692dc17a0b25ffe2c5258b4282dbf276df`（前次 PR #3893 退修版 `2db1c5058a017f8167759161b00abb0273d9b7e1`），Node `v22.23.2`。上述命令皆退出 0，預檢 14/14、共用工具 5/5，無跳過；R1 最小重現紀錄於 `/home/lupin/workspace/drts-fleet-platform/.local/voice-e2e-live-provider-001-dev/20261213T165558Z-758945692dc17a0b25ffe2c5258b4282dbf276df.txt`（SHA-256 `496f2c8c3f4a928b96137ab9db71c1aafd34a37e35f7ff5f437fe436b8f657c4`）。其後候選 `d90cc7a43857afa84c112f4279d6e6db9e575cf6` 通過 `Codex2` 複審及 `CI` run `49137244432`（14 過/4 略），但 `CI (integration trunk)` run `49137244439` 僅因檢出舊合併點 `efb3e1e3e23d5994f07ec92714f68597770d0615`（對應 #3911 合併前 `dev` `f974971a32341cce7babcd150606457e01074587`，W7 harness 為舊版 `8854d42c`）於 `integration` job `151164368046` 觸發 VOICE-R03 PG `57P01` 與下游 `ci-integ` `151204986697` 失敗；因重跑 `49137244439` 會沿用同一舊合併點 `efb3e1e3e23d`，本分支正常 `git merge origin/dev`（`c7f9d0cdeae324fd504fd6c5d1505dbb7afef93c`，含 `#3911` `a363c60eaae38db8d98a1d8b8d9a37a39731b9b7` 及修復版 W7 harness `f2481617511a2e7671f347df8c1798a4a7b23264`，合併提交 `6361e52022e77ce4edfcc322a16f3779499e5784`），維持 `preflight.mjs` 與 `preflight.test.mjs` 位元組完全不變並完成離線複驗，改版後交 `Codex2` 重新獨審並驗證全部 CI 與 R03 零跳過（不沿用舊審）。最終候選由本卡交接紀錄綁定。

| Finding／驗收項                                  | 原始碼依據與修改位置                                                                                                                                                                                                    | 舊版重現 → 修正版結果                                                                                                                                                                                                                                         | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                          | 未驗項與具體限制                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| R1（PR #3893 退修：未知定價之 Job 區域不能放行） | `tools/voice-d2-live-provider/budget-and-privacy.mjs:24-29`、`.github/workflows/voice-d2-live-provider-probe.yml:347-354,388-392`、`preflight.mjs` `PRICED_JOB_REGION` 與 `pricedProfile`、`preflight.test.mjs` 測試 14 | 舊 SHA `2db1c5058a017f8167759161b00abb0273d9b7e1` 雙邊改 `asia-east1` 實得 `{ok:true,reason:null,reservedUsdMicros:73690}`（exit 1）；改後先加測試 13/14 失敗，修正 `758945692dc17a0b25ffe2c5258b4282dbf276df` 回傳 `budget_unverified`（exit 0，預檢 14/14） | 最小重現（`timeout 30s node --input-type=module`）：舊版 exit 1、修正版 exit 0；`timeout 120s node --test tests/e2e/voice-audio/provider/preflight.test.mjs` exit 0（14 pass/0 fail/0 skip）；Node `v22.23.2`；`.local/.../20261213T165558Z-758945692dc17a0b25ffe2c5258b4282dbf276df.txt` | 採同區約定離線驗證；若未來 provider 與 Job 分區須獨立綁定 Job 區域                           |
| 驗收 1–2：可重用介面、授權範圍                   | `preflight.mjs` `preflightProvider`、`scopeShape`、`manifestSha256`、`preflight.test.mjs` 測試 1–9                                                                                                                      | 基準無此介面；`758945692dc17a0b25ffe2c5258b4282dbf276df` 驗證雙模型正例、欄位刪除、範圍／區域漂移（`authorization_scope_mismatch`）、時間窗口與舊八案／F4 回執拒絕                                                                                            | `timeout 120s node --test tests/e2e/voice-audio/provider/preflight.test.mjs` exit 0（14/14）；Node `v22.23.2`；ESLint / Prettier / `git diff --check` 皆 exit 0                                                                                                                           | 真實受控授權、核准者權限與 hosted 身分由原卡核實                                             |
| 驗收 3：超額與未知定價                           | `preflight.mjs` `estimate`、`pricedProfile`、`PRICED_JOB_REGION`、`budget-and-privacy.mjs` `reserveRunBudget`、`preflight.test.mjs` 測試 10–12、14                                                                      | 舊版 `reserveRunBudget` 對 VA-B06 計 0 session、VA-A04+VA-A01 只計 1；`758945692dc17a0b25ffe2c5258b4282dbf276df` 補齊未定價區域（含雙模型 5 個無費率 region）與少 1 微美元上限均拒絕                                                                          | `timeout 120s node --test tests/e2e/voice-audio/provider/preflight.test.mjs`（14/14）與 `tests/d2/voice-customer-service/budget-and-privacy.test.mjs`（5/5）皆 exit 0；Node `v22.23.2`                                                                                                    | 未查詢即時雲端牌價、未於受控端預留真實額度                                                   |
| 驗收 3–4：去識別與純離線                         | `preflight.mjs` `scanObjectForDeniedPatterns`、`output` 白名單、`preflight.test.mjs` 測試 13 與全域 `fetch`/`Socket.connect` 攔截                                                                                       | 舊版 `cb9311b9` 對敏感欄位回傳 `invalid_request`；現行版統一回傳 `unsafe_output` 且不回顯內容；模組載入與全套測試網路呼叫 0 次                                                                                                                                | `timeout 120s node --test tests/e2e/voice-audio/provider/preflight.test.mjs` exit 0（14/14，fetch=0、TCP=0）；Node `v22.23.2`                                                                                                                                                             | 無 hosted 執行、真 SIP/RTP 通話、API/DB 寫入或 live 通過證據                                 |
| 驗收 5：同版本交審及接回                         | PR #3893（`codex/voice-e2e-live-provider-001-dev` → `dev`）三檔 `write_scopes`、`README.md` 接線契約                                                                                                                    | `2db1c505`（R1 退修）→ `d90cc7a4`（Codex2 核准；CI `49137244432` 過、`49137244439` 因 pre-`#3911` W7 `57P01` 失敗）→ normal `git merge origin/dev`（`c7f9d0cde`，合併 `6361e5202`，不沿用舊審），推送新候選並重新交 Codex2 獨審                               | `check_commit_trailers.py`、`eslint`、`prettier --check`、`git diff --check`、離線 `node --test`（14/14 與 5/5）皆 exit 0                                                                                                                                                                 | 新候選待 Codex2 重新獨審、全部 CI 與 VOICE-R03 零跳過及 dev 合併後再回填原卡介面與 merge SHA |

### `VOICE-PROVIDER-PREFLIGHT-SESSION-BUDGET-20261226` 修正與驗證

基準 `origin/dev` `20cc24bd5242acf941e9038bc8c5e80190dd4377`（含 #4726 `edf4021fa9`）。候選 SHA 與完整離線收據綁定於本次交接及 `/home/lupin/workspace/drts-fleet-platform/.local/voice-provider-preflight-session-budget-20261226/evidence.md`。

| Finding／驗收項                                       | 原始碼依據與修改位置                                                                   | 舊版重現 → 修正版結果                                                                                                                                        | 命令、退出碼、執行版本與證據位置                                                                                                                          | 未驗項與具體限制                                  |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Gemini `VA-R05+VA-B06`、`VA-R05+VA-A01` 誤放行回歸    | `preflight.mjs` `estimate` 改用 `plannedProviderSessionsForCase` 逐案核對              | `20cc24bd52` 皆誤回 `ok: true`、`sessions: 2`、`reservedUsdMicros: 117130`；9 案子集掃描 Gemini 64 組誤放行 → 修正版皆拒（`budget_unverified`）、誤放行 0 組 | `timeout 120s node --test tests/e2e/voice-audio/provider/preflight.test.mjs`、`baseline-repro-20cc24bd52.txt`、`fixed-repro-<SHA>.txt`（Node `v22.23.2`） | 僅離線合成請求；未呼叫付費供應商                  |
| `VA-R05`、`VA-R06` 單獨送不再一律 `budget_unverified` | `preflight.mjs` `estimate` 移除 `cases.length + Number(cases.includes("VA-R06"))`      | `20cc24bd52` Gemini 單案皆 `budget_unverified` → 修正版 `VA-R05` 為 2 / `117130`、`VA-R06` 為 5 / `334330`、OpenAI `VA-R03+VA-R06` 為 3 / `986650`           | 同上；並於 `preflight.test.mjs` 驗證精準微美元上限（少 1 回 `budget_exhausted`）與 8 案／9 session 超限拒絕                                               | 真實雲端費率、受控授權與實體通話仍由原卡驗收      |
| session 數一致、上限不放寬、離線零失敗零略過          | 僅改 `preflight.mjs`、`preflight.test.mjs`、`README.md`；不改 `budget-and-privacy.mjs` | 子集掃描驗證 7 個獨立計價案全數與 `reserveRunBudget` 一致（Gemini 95 過 / OpenAI 127 過），`liveAuthorized` 恆為 `false`                                     | 完整離線入口 `tests/e2e/voice-audio/ci/run-offline.mjs` 收據與 narrow checks 記於 `.local/voice-provider-preflight-session-budget-20261226/evidence.md`   | 待同 SHA Claude 獨審與 hosted CI 全過後合併 `dev` |
