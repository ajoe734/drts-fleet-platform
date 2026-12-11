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
