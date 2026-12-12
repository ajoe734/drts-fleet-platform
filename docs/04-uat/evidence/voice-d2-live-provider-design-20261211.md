# VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211 — design evidence

Owner Codex；reviewer Claude2；2026-12-11。此為原 task 的首份 evidence，後續逐項補充，不以新摘要覆蓋未解項。

## Baseline 與來源

- 工作 branch：`codex/voice-r03-d2-live-provider-harness-20261211`，baseline `c50b7b211b4e60c0802cc550e4ce3e6726587b85`；讀取時 `origin/dev` 同 SHA。
- 已用指定 release CLI `show` 核對本 task 與 VCS-INTEGRATION-001，並 `start` 本 task。後者八案仍未跑 D2，write_scopes 空；其 provider key blocker 已有 Supervisor 的 Vertex 補充，PBX 非八案必要環境。
- `cases-86.json` 中 `full_acceptance_owner=VCS-INTEGRATION-001` 精確為 VA-R01/R03/R05/R06/A01/A02/A04/A05，全部 telephony_pbx=not_required；已逐案讀 reproducible_inputs／critical_evidence_keys。
- R03 文件不在 baseline tree；唯讀 GitHub contents API 於固定來源 `59a168d3cff712060562454981bc962fb0216ae8` 查得 §4 F01（正式入口待 live）、F03（跨 response／timeout／重連待 live）及 §7 VCS-INTEGRATION-001 八案列。未把該檔複製到 scope 外。
- 已讀部署 workflow、branch strategy §11、custom-domain runbook、anchor/candidate lifecycle；live GitHub variables 經 pagination 查得 dev project `drts-dev-devcc-20260825`、region `us-central1`。這不代表 GCP IAM 或 provider round trip 已驗證。

## Finding／驗收矩陣

| Finding／驗收 | 原始碼依據／本輪位置 | baseline → 本輪結果 | 命令／證據 | 未驗與具體限制 |
| --- | --- | --- | --- | --- |
| R03 §4 F01／§7；先設計後實作 | `server.ts` main、provider-composition composeVoiceMediaProviders、dialogue-provider-composition hosted access；設計 §1/2/5 | baseline 無 hosted probe；本輪只有設計，不宣稱實作完成 | source read；設計頁 | 待 Claude2 設計判讀；無 runtime |
| main synthetic leg 邊界 | `server.ts:244` createPbxGatewayFromEnv、`:528` attachNativeVoiceCallBridge；`pbx-gateway.ts:1386` env factory | gateway 區域變數且 bridge 只從 gateway 建構；設計採 Job loopback protocol 邊界 | 設計 §2 | 尚未實證 ARI／ExternalMedia emulator 可覆蓋；若需產品 seam，須 Supervisor 擴 scope，不能直接另造 loop |
| R03 §4 F03；VA-R01 | GeminiLiveDuplexSession receiveTools 接完整 args、requestResponse 明確 unsupported | 查明 Gemini 無 OpenAI arguments.done；網路 fragmentation 不算原案 | 設計 §3 R01 | 缺可用的對應協議／授權 provider 時 not_run；不降低原案 |
| VA-R03/R05/R06 | NativeVoiceCallRoute executeToolCall／handleDuplexEvent；Gemini submitToolResult／appendApplicationEvent／reconnect | 已讀正式路徑；未做任何 live reproduction | 設計 §3 | 真 pending fixture、hosted DB、runtime 自動重連與觀測均待驗 |
| VA-A01/A02/A04/A05 | main／native route／19-tool registry fixture／API controller | 已列 boot、catalog、API/DB 與 caller 證據要求 | 設計 §3 | 不能以 source grep 或 setup flags 當 D2 pass |
| cohort schema compatibility／synthetic 邊界 | cohort-report.schema.json 根 additionalProperties=false；schema evidence_class enum | 不能直接把逐案 status 加到 cohort；規劃分檔並嚴格驗 schema | 設計 §4 | 尚未產出 report、尚無 schema check 的 runtime 證據 |
| IAM／public log／成本 | workload-identity-token-source metadata access token；deploy-dev WIF/runtime SA；設計 §1/4 | 無 IAM 寫入、無 token 讀取、無付費呼叫 | live variable read 退出0；設計人工核對 | 未確認 Job deploy／Vertex／invoker scopes；US$5 的保守價格計算及可限制性須實作驗證，未到位不啟動 provider |
| current-dev dry-run run/Job/artifact | 預定 workflow_dispatch only | not_run → not_run（僅設計） | 無 run/job/artifact | workflow 尚未實作／發布，設計先審為明確前置條件 |
| voice_r03_d2_live_provider_harness_20261211_merged_with_ci_and_review | 本 task required_acceptance | 尚未滿足 | checkpoint 不等於 candidate | 實作、檢查、final candidate review、CI、merge 均未執行 |

## 本輪檢查

只做文件與引用核對，不增加鏡像 unit tests，不啟動本 VM runtime。`git diff --check HEAD^ HEAD` 退出0；Python 從 cases-86.json 選取 assigned owner 的集合，與設計表格八案比對，結果 `design case mapping: 8/8; evidence link resolves`，退出0。`git status --short` 為空。沒有啟動產品測試、CI、provider、Job 或背景檢查。

首份設計 checkpoint `ad3b5117a` 已普通 non-force push 到同名 origin branch；本次補入檢查結果仍是設計 checkpoint，不是 final implementation candidate。PR 與最後 checkpoint 身分由 machine-truth blocker 訊息記錄。

## 設計審閱請求（不是 candidate handoff）

請 Claude2 判讀設計 §2/3/4：loopback ARI／ExternalMedia 邊界是否符合正式 main 要求、Gemini R01 協議差異的 not_run／OpenAI 路徑、provider 重連不得由 harness 代做、Job 預算 fail-closed 與雙 report 格式。若窄 seam 確有必要，請 Supervisor 核對平行任務後擴精確 scope。owner 在設計 review 前不實作；此 checkpoint 不滿足 required_acceptance，不使用 final `handoff` 鎖假完成候選。

---

## 2026-12-12 實作與 D1 驗證紀錄（Gemini2，接續 PR #3752）

- 設計審閱已完成並放行：`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211-UNBLOCK-PLANNING-DECISION`（Claude2 判讀、Codex2 覆核通過，無產品 seam 需求）。
- Codex 協作先交付 `7190b6e88ad64f985c8c885bec2f3fa2d23d8653`（`tools/voice-d2-live-provider/offline-contract.mjs` 與 `tests/d2/voice-customer-service/offline-contract.test.mjs`）；本輪 fast-forward 承接且未覆寫兩檔，直接由 workflow 入口與 report/job 模組呼叫該契約。
- 嚴格遵守 `write_scopes`，未修改任何 `apps/voice-media-worker`、`apps/api`、`.github/workflows/deploy-dev.yml` 或 `repo-classification.json`。

### 逐項實作與檢查矩陣（2026-12-12）

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版（88aadcd0 / 7190b6e8）→ 本輪結果 | 命令、退出碼與結果 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| `workflow_dispatch` 專用 probe（不改 `deploy-dev.yml`） | `.github/workflows/voice-d2-live-provider-probe.yml`、`tools/voice-d2-live-provider/probe.Containerfile` | 舊版無 workflow → 本輪完成 `workflow_dispatch`-only workflow（先 `::add-mask::` 再執行 `offline-contract.mjs`、checkout 候選 SHA 驗證、hosted build、Cloud Run Job 15m/1-task/0-retry、7 天 artifact、always 清理） | `python3` YAML 驗證 triggers=`['workflow_dispatch']`，exit 0；`git diff --check` exit 0 | GitHub default branch 為 `main`，新 workflow 在合入 default branch 前無法從遠端觸發 `workflow_dispatch`（見下方 blocker） |
| 正式 `main` loopback synthetic leg 與透明 API proxy | `tools/voice-d2-live-provider/loopback-ws.mjs`、`ari-loopback-leg.mjs`、`api-observer-proxy.mjs`、`job-runner.mjs` | 舊版僅設計 → 本輪實作 Asterisk 22.6.0 ARI REST/WS + ExternalMedia `chan_websocket` 協議核、透明 OIDC API observer/delay proxy、負向 subprocess 503 檢驗 | `timeout 30s node --test tests/d2/voice-customer-service/*.test.mjs`：19/19 pass，exit 0 | 純記憶體 D1 協議與邏輯測試；尚未在 GCP Cloud Run Job 內啟動真實 worker/API/Vertex 連線 |
| 八案判讀與雙報告相容性 | `tools/voice-d2-live-provider/scenario-evaluator.mjs`、`report-builder.mjs`、`static-inspector.mjs`、`synthetic-audio.mjs` | 舊版僅 offline-contract → 本輪補齊 8 案誠實判讀（VA-R01 Gemini `not_run: provider_protocol_has_no_arguments_delta`、VA-R06 runtime 不重連誠實 `fail`、VA-A01/A02/A05 靜態稽核不得單獨 pass）與嚴格 `cohort-report.schema.json` 驗證 | `cli.mjs preflight` + `cli.mjs collect` 乾跑驗證 exit 0；19 工具 registry SHA256=`3f5d96a1fc45661b49d22fc5f6bdc1f344d3f37114258cae793ec0559a6808a9`；5 份 artifact 全過 schema 與 deny-pattern gate | 真實 live provider / hosted DB / F14 人聲 / 真人 PSTN 皆未執行，報告維持 synthetic=true、real_human_audio_count=0 |
| 隱私門禁與 US$5 費用上限 | `tools/voice-d2-live-provider/budget-and-privacy.mjs`、`cli.mjs` | 舊版未實作 → 本輪實作保守 worst-case USD 預留（缺單價 `budget_unverified`、超限 `budget_exhausted`）與 token/JWT/email/電話/stack/raw key deny-pattern 閘門 | `budget-and-privacy.test.mjs` 5/5 pass；`pnpm exec eslint tests/d2 tools/voice-d2-live-provider --max-warnings=0` exit 0；`prettier --check` exit 0 | 實際雲端帳單與 IAM 權限尚未經 hosted dry-run 實測 |
| CI `Repo classification` 門禁（**Blocker 1**） | `repo-classification.json`（超出目前 `write_scopes`） | `tools/voice-d2-live-provider/**`（含 `7190b6e8` 的 `offline-contract.mjs`）皆未列於 `repo-classification.json` 規則 | `timeout 30s pnpm classification:check` 失敗 exit 1：`unclassified tracked file: tools/voice-d2-live-provider/...`（`probe.Containerfile` 已無 Docker boundary 錯誤） | 需 Supervisor 擴充 `write_scopes` 加入 `repo-classification.json`，新增 `^tools/voice-d2-live-provider/` 分類為 `test_only`（或 `development_tool`） |
| Current-dev 手動 dry-run（**Blocker 2**） | `.github/workflows/voice-d2-live-provider-probe.yml` | 推送後嘗試 `gh workflow run` 驗證是否可於分支觸發 | 推送後記錄實際 `gh workflow run` 回應（預期因 default branch=`main` 尚未註冊新 workflow 而回 404，或若可觸發則附真實 run/job/artifact） | 不得假稱 dry-run 通過；若需先合併至 default branch 或由已註冊 workflow 執行，明列為具體卡點 |
