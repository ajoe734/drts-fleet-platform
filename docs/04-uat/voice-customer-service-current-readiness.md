# 持續對話式語音客服：現行環境、產品與外部資料證據盤點

> **最新查核（ChatGPT，2026-12-09 R03）：**[第三輪部署與完整性證據](voice-llm-redesign-progress-reverification-20261209-r03.md#6-ci真-db部署已經驗到什麼)已核對新部署API00354-6rs／worker00008-dfq；internal key已mount、SMS驗證已開，當次native兩旗標仍false；真PG新增5案通過。下文是12/08原盤點，尤其未部署、OTP未寄出、舊退款policy與F07敘述不可當現況。

> **後續查核（ChatGPT，2026-12-08 R02）：**本文件保留 13:07–13:46 的原始盤點。晚間已觀察到 voice-media-worker 實際部署、native flags 仍停用及多項後續程式修復，詳見 [第二輪複驗的部署／CI／完整性證據](voice-llm-redesign-progress-reverification-20261208-r02.md)。不要將本文件當時未取得的資訊推成現在不存在，也不要以舊啟動／部署缺口覆蓋新進度。

- Task ID: `VCS-READINESS-001`
- Wave: `VOICE-LLM-REDESIGN-20261207`
- task_spec_ref: `docs/03-runbooks/target-voice-customer-service-execution-tasks.md#vcs-readiness-001`
- 查核執行：Claude（owner），2026-12-08
- 查核時間窗：2026-12-08T05:07Z – 2026-12-08T05:46Z（UTC；= 2026-12-08 13:07–13:46 Asia/Taipei）
- 查核時固定的 git 參照：本 worktree HEAD `5629ee9a4be5625aba8bd1982f651a11c7b22803`；`origin/dev` 於查核結束時已推進到 `241bccc3c20c786f5e6bb2775ab230ed2fc6d7a9`（新增 `#3640` VCS-STATE-001，於本文件完稿時尚未部署，見 §1 部署證據）。`dev` 持續前進；本文件只保留查核當下讀到的證據，後續差異需另行覆查，不回填推測。

## 0. 範圍與方法

本任務是唯讀盤點，不啟動產品／PG／PBX／瀏覽器伺服器，不執行付費 provider、真電話或部署動作，不修改任何產品碼或任務板狀態。查核工具：`git`、`gh`（已登入 `github.com` 帳號 `ajoe734`）、`gcloud`（已設定 project `drts-dev-devcc-20260825`，但本次 session 的使用者憑證已過期、非互動環境無法 `gcloud auth login` 重新驗證，見各節標記為「工具限制」之處）。

每一項發現都標示來源（檔案路徑＋行號、commit SHA、或指令與輸出）與查核時間；未取得的項目明確標記「unknown」，不以舊報告或一般業界假設值填補。`docs/04-uat/unattended-voice-external-readiness.md`（2026-09-06，`UV-EXEC-027`）是舊方案（CTI/TWM 框架）下的唯讀盤點，當時已標記 7 項 `required_acceptance` 全部缺證據；`SD-DP-20261207-001` 的取代表未將該文件列入衝突範圍，但其商品/服務區/值班/費率章節目前仍是本案唯一存在過的盤點文字，本文件在相關小節引用它僅作「上一次曾盤點、仍未解決」的歷史對照，不代表現況，且其涵蓋的供應商框架（TWM/CTI）已被 2026-11-30 之後的原生語音（OpenAI/Gemini realtime）與獨立 SIP/PBX 路線取代，不可直接套用其結論。

同一時間窗內，另一份獨立稽核 `VOICE-LLM-VERIFY-20261208`（驗證者 ChatGPT，PR #3631，merge `ea65b4bdb14c`，固定審查版本 `f9ce8667831d729ad844510eee87c0a773b56713`／`cadf21166810ca7fd0fcf067faeecbb0344bd28d`）已針對本波（PR #3625, merge `d8a7397abd847642de48efaa8ceab0c605a0ae46`）產出 14 項（F01–F14）程式層級缺口，逐一附檔案＋行號證據，且列出 33 項任務對照表。該文件與本文件查核範圍互補但不重疊：`voice-llm-redesign-completion-audit-20261208.md` 是「程式是否按設計落地」的稽核，本文件是「外部環境／帳號／營運資料現況」的盤點；下文多處直接引用其固定結論，避免重複稽核同一程式路徑。

---

## 1. 部署 SHA 與程式版本現況

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| Shared dev 目標專案／區域 | `drts-dev-devcc-20260825` / `us-central1`（非歷史已停用的 `nodal-alloy-503700-s3`） | `gh variable list` 之 `DEV_GCP_PROJECT_ID`、`DEV_GCP_REGION` | 2026-12-08T05:07:12Z |
| 最新一次成功把新版服務實際部署到 Cloud Run 的 run | GitHub Actions `Deploy — Dev` run [`47976597921`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47976597921)（`workflow_dispatch`，headSha `354260087ea7cffa7da3438ca20cc2b22c6ad462`，triggered 2026-12-08T03:09:42Z）：`Build & push images`／`DB migration`／**`Deploy services`** 三個 job 全部成功；`drts-dev-api` 等 12 個服務於 2026-12-08T03:36:44Z–03:39:15Z 期間逐一部署並切 100% 流量（例：`drts-dev-api` revision `drts-dev-api-00327-7rz`，`drts-dev-passenger-app-web` revision `...-00173-gd4`）；**整個 run 的 overall conclusion 仍是 `failure`**，失敗點是後續 `Dev health check` job 的 `Verify referral handoff session lifecycle` 步驟（與語音功能無關的 referral embed 健康檢查），不影響上述 `Deploy services` 的實際落地結果 | `gh run view 47976597921`、`gh run view 47976597921 --log --job=147184774243`、`gh run view 47976597921 --log --job=147188376920` | 2026-12-08T05:32–05:34Z |
| **目前 shared dev 已部署的程式版本（最佳判讀）** | `354260087ea7cffa7da3438ca20cc2b22c6ad462`（含 `d8a7397ab`／PR #3625 的語音大改、`f9ce866`／`cadf211` 的 VCS-REGISTER-001 adapter 修正；**不含** `7e9e90d2e`、`5629ee9a4`（VCS-CONTRACT-001 19-tool registry freeze）、`ea65b4bdb`（ChatGPT 驗證報告，純文件）、`241bccc3c`（VCS-STATE-001 #3640，merge 時間晚於本次查核）） | 上列 run 的 headSha 與逐服務部署時間；`git log --oneline origin/dev` 比對 | 2026-12-08T03:39Z（部署時間）／05:46Z（比對時間） |
| 與上述部署時間點相鄰的更早查核（ChatGPT 稽核）結論 | 稽核於 2026-12-08T02:19Z（台北 10:19）前讀取近 100 個 Actions runs，**未見** `d8a7397`／`f9ce866`／`cadf211` 的 `Deploy — Dev`，因而判定「新語音重構沒有已核實的部署證據」 | `docs/04-uat/voice-llm-redesign-completion-audit-20261208.md` §7（經 `git show origin/dev:...` 讀取） | 文件日期 2026-12-08 |
| **本文件對上述結論的更新** | 上列 ChatGPT 稽核的查核時點（02:19Z）早於 run `47976597921` 的觸發時間（03:09:42Z）與完成時間（約 03:39–03:41Z）；**該次部署在稽核完成之後才發生**，因此「沒有已核實的部署證據」只在稽核當時成立，現況已有一次把 `354260087`（含整個語音重構）部署到 shared dev 全部 12 個服務的具體證據。語音 runtime（`apps/voice-media-worker`）是否真的在服務中生效，仍受 §2 F01（正式 main 未組合 native transport factory）與下方 SIP/PBX 服務未部署的限制 | 本文件 §1 比對時間戳 | 2026-12-08T05:34–05:46Z |
| `apps/voice-media-worker` 是否有獨立 Cloud Run 服務 | **未發現**：`gh variable list` 中沒有任何 `DEV_GCP_*_SERVICE` 指向 voice-media-worker；`deploy-dev.yml` 的 `Build & push images`／`Deploy services` job 清單（api、platform-admin-web、ops-console-web、fleet-partner-portal-web、tenant-console-web、bank-console-web、referral-embed-web、enterprise-dispatch-web、channel-partner-portal-web、passenger-app-web、agency-portal-web、partner-booking-web、migrate）不含它；`origin/dev` 的 `.github/workflows/` 清單中沒有 `deploy-voice-media-worker.yml`（該 workflow 只存在於未合併分支 `feat/voice-architecture-completion-20261207`，且其中 native route/live transport/account capability flags 仍設為 `false`） | `gh variable list`；`gh run view 47976597921 --log --job=147184774243` 的 job 清單；`git ls-tree -r origin/dev --name-only -- .github/workflows/`；`voice-llm-redesign-completion-audit-20261208.md` §6.2 | 2026-12-08T05:07–05:45Z |
| GCP Cloud Run 直接查核 | **工具限制**：此 session 的 `gcloud` 使用者憑證（`elainechen@dev.cctech-support.com` 等 10 個帳號）全部需要互動式 `gcloud auth login` 重新驗證，非互動環境無法執行；`gcloud run services list`／`gcloud secrets list`／`gcloud projects describe` 均回報 `Reauthentication failed. cannot prompt during non-interactive execution.`；唯一可成功的帳號 `...-compute@developer.gserviceaccount.com` 權限不足（`ACCESS_TOKEN_SCOPE_INSUFFICIENT`）。本文件以上方 GitHub Actions 部署 job log 取代直接讀 Cloud Run revision，可信度較低但來源可追溯 | `gcloud auth list`、`gcloud projects describe drts-dev-devcc-20260825 --format=...` | 2026-12-08T05:44–05:45Z |

---

## 2. Provider／Profile 現況

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| 語音供應商帳號密鑰（GitHub Secrets/Variables） | `gh secret list`／`gh variable list` 全文檢視：**無任何** 名稱含 `TWM`／`TWILIO`／`CTI`／`SIP`／`PBX`／`VOICE`／`ASR`／`TTS`／`OPENAI`／`GEMINI` 的項目；現有與語音無關的 `OPENCLAW`（platform-admin 助理）、`GOOGLE_MAPS_*`（Geo，見 §4）不算語音供應商憑證 | `gh variable list`、`gh secret list` 全文 | 2026-12-08T05:07:12Z |
| 原生雙向語音（OpenAI Realtime／Gemini Live）程式狀態 | 程式已存在：共用 duplex／catalog／tool-result 回送邏輯已落碼（`apps/voice-media-worker/src/server/native-voice-route.ts`），但正式啟動入口 `server.ts` 的 `main()` **沒有組合** transport/hostedAccess，composition 回傳 `undefined`；即使設定 API key，正式入口也不會建立 native session（對應下游任務 `VCS-TRANSPORT-001`／`VCS-OPENAI-001`／`VCS-GEMINI-001`） | `voice-llm-redesign-completion-audit-20261208.md` F01（引用 `server.ts:309-315,610-616`、`dialogue-provider-composition.ts:176-234`，固定版本 `f9ce8667`） | 文件日期 2026-12-08 |
| 「已選用 provider／profile」的實際決策證據 | **unknown**：未發現任何已簽署採購、已核可帳號、或已記錄「選定某一 provider 作正式 profile」的證據；`SD-DP-20261207-001` 明文「供應商採購…仍以實際資料定版」，未由該決策紀錄選定 | `docs/01-decisions/SD-DP-20261207-001-llm-voice-customer-service.md`「未由本紀錄決定的事項」一節 | 文件日期 2026-12-07 |
| 國台語混語 profile（語言層） | `apps/voice-media-worker/src/language/language-router.ts` 的 profile helper 僅是文字線索 regex，**正式 apps 無 caller**；不等同舊 intent classifier 仍運作，也不能用這個文字 helper 的測試結果推論台語聽說能力已驗證 | `voice-llm-redesign-completion-audit-20261208.md` F14（引用 `language-router.ts:29-68`） | 文件日期 2026-12-08 |
| 舊方案（TWM/CTI）帳號盤點歷史 | 2026-09-06 唯讀盤點（`UV-EXEC-027`）記錄：無 TWM API Key、無 CTI 帳號、無原生語音候選（OpenAI Realtime／Gemini Live）帳號，7 項 required_acceptance 全部缺證據。該框架已部分被取代（見 §0），僅作歷史對照 | `docs/04-uat/unattended-voice-external-readiness.md` §3–§6 | 文件日期 2026-09-06 |

**結論：** provider/profile 目前是「程式已可插入任一 provider，但正式啟動路徑未組裝、也沒有已核可帳號」的狀態；不可視為「某 provider 已選定並可用」。

---

## 3. SIP／PBX／席位現況

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| Carrier handoff（DID、CLI/ANI、trunk 參數等 14 項問卷） | 截至 2026-11-30 盤點：**全部 14 項維持「未知／待取得」**，未取得電信商任何書面回覆，文件明確要求不得以範例值或業界慣例替代 | `docs/04-uat/voice-native-sip-gcp-readiness-20261130.md` §1 | 文件日期 2026-11-30 |
| GCP 語音基礎設施（GCE PBX VM、static IP 等） | 截至 2026-11-30：`gh variable list` 無任何 GCE VM／static IP／Asterisk 相關變數；`gcloud compute instances/networks/addresses list` 因 reauth 失敗未能執行，**不可假設已存在或不存在**；本次查核（2026-12-08）重新嘗試 `gcloud`，遇到相同的 reauth 工具限制（見 §1） | `docs/04-uat/voice-native-sip-gcp-readiness-20261130.md` §3.3；本文件 §1 的 `gcloud auth list` 結果 | 文件日期 2026-11-30；本次覆核 2026-12-08T05:44Z |
| 部署區域對語音延遲的適配性 | Cloud Run API／Cloud SQL 現為 `us-central1`；§7 架構決策要求的「依工具 RTT、錄音位置與資料政策共同決定」尚未對台灣電信商做實測 RTT，**不代表已完成區域決策** | `docs/04-uat/voice-native-sip-gcp-readiness-20261130.md` 第 73 行 | 文件日期 2026-11-30 |
| PBX 錄音／checkpoint／接線程式 | `apps/voice-media-worker/src/server.ts:274-287` 已組合 PBX recording source；PBX proof/activation/recovery 程式已存在（UV-PBX-004／UV-REC-002 等 2026-12-03~05 合併）；但新 `handoff_wait` 佇列語意與舊 PBX reservation 的 owner/dialogState guard 互相衝突（`voice-handoff.service.ts:1887-1913` 要求 `dialogState=handoff_pending`，新排隊狀態被 409 拒絕），且 worker 接管後未採用新 lease/session，仍用舊 coordinator token（對應下游任務 `VCS-HANDOFF-001`／`VCS-PBX-001`） | `voice-llm-redesign-completion-audit-20261208.md` F07（引用 `pbx-handoff-worker.ts:102-203`、`voice-handoff.service.ts:1137-1173,1887-1913`） | 文件日期 2026-12-08 |
| voice-media-worker 是否有獨立部署（故無法承接真電話） | 見 §1：`deploy-dev.yml` 與現有 GitHub 變數都沒有 voice-media-worker 的 Cloud Run 服務；即使 carrier handoff／GCE 資源到位，目前 shared dev 也沒有可接聽真電話的已部署服務 | 本文件 §1 | 2026-12-08T05:45Z |
| 真人客服值班 Queue／席位數 | **unknown**：未在 `docs/` 或 `apps/` 找到任何正式值班隊列 ID、席位數或當值人員排班的現行設定；唯一曾盤點此項的文件（2026-09-06）記錄「缺實體真人客服隊列識別與當值人員排班映射」，為歷史對照，非現況 | 全文 grep `docs/`／`apps/` 之「值班」「queue」「seat」無匹配現行設定；`docs/04-uat/unattended-voice-external-readiness.md` §6 | 文件日期 2026-09-06；本次 grep 2026-12-08 |

**結論：** SIP/PBX 現況是「程式骨架與既有 PBX 底層能力存在，但無電信商書面回覆、無已知 GCE 語音資源、無獨立部署、無真人席位配置」。下游 `VCS-TELEPHONY-001`、`VCS-PBX-001` 皆無法以本案現有資源開始真電話驗收。

---

## 4. Geo 資料現況

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| Geocoding 供應商金鑰 | `GOOGLE_MAPS_GEOCODING_API_KEY`（GitHub secret，建立於 2026-09-30）、`GOOGLE_MAPS_ROUTES_API_KEY`、`GOOGLE_MAPS_BROWSER_KEY` 均存在；`DEV_MAP_PROVIDER_ALLOWED_ORIGINS`／`DRTS_LIVE_MAP_*` 變數指向 `maps.googleapis.com`／`routes.googleapis.com` | `gh secret list`、`gh variable list` | 2026-12-08T05:07:12Z |
| 模糊位置／交叉口／地標解析程式 | Geo search/refine/select、typed clue delta、candidate reference、CAS 及 fresh resolve 均已落碼並可互動；但 `buildSearchQueryFromClues`（`apps/api/src/modules/geo/voice-location.service.ts:123-143`）只取 locality/roads/landmark/entrance，相對位置／移動限制未進入位置運算；`select`（同檔 608-651）對一般計程車預設座標為 operationally_validated/eligible，`unresolved_constraints` 最終為空（`voice-location.service.ts:700-715）——即「路口便當店旁邊」可能只核對到店家座標，「不是門口、是對面公車站後面」的相對關係未被保留驗證（對應下游任務 `VCS-GEO-001`／`VCS-LANGGEOQA-001`） | `voice-llm-redesign-completion-audit-20261208.md` F13 | 文件日期 2026-12-08 |
| 服務區邊界（Geofence）正式設定 | **unknown**：未發現現行正式地理圍欄多邊形（GeoJSON／DB 邊界）設定證據；歷史盤點（2026-09-06）記錄「本機工作區無地理邊界定義檔；線上地理資料庫標記為未驗證」，為歷史對照 | `docs/04-uat/unattended-voice-external-readiness.md` §6 | 文件日期 2026-09-06 |

**結論：** Geocoding API 金鑰與解析程式已存在並可用，但「模糊相對位置→可信上車點」的語意仍有缺口，且正式服務區圍欄設定現況未知。

---

## 5. 產品範圍：退款政策／PSP full-partial 能力

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| PSP 身分 | **ECPay（綠界）**。`STAGING_PSP_PROVIDER=ecpay`（`STAGING_PSP_MERCHANT_ID=3002607`，`STAGING_PSP_SANDBOX=true`）；dev 環境的 `PSP_PROVIDER` 由 `deploy-dev.yml` 動態注入，一般情境為 `PSP_PROVIDER=ecpay`，PSP rehearsal 情境另強制 `PSP_PROVIDER=fake`（不影響正式營運判讀） | `gh variable list`（`STAGING_PSP_*`，無對應 `DEV_PSP_*` 常駐變數）；`.github/workflows/deploy-dev.yml:1380,1382` | 2026-12-08T05:07Z；程式檢視 05:44Z |
| 既有（非語音）退款能力 | `payment-refund.service.ts` 的 `refund()`（第 17–147 行）僅接受 `reason` 欄位，明文「Only a reason is accepted for a full ride refund.」（第 45 行）——**既有管理端路徑只支援全額退款**，不接受部分金額參數 | `apps/api/src/modules/passenger-app/payment/payment-refund.service.ts:17-147` | 本次程式檢視 2026-12-08T05:34Z |
| 語音退款（full/partial）判定邏輯 | `evaluateVoiceRefundEligibility`（第 154–243 行）已區分 `eligible_auto`／`review_required`／`ineligible`：requested 金額等於原始金額且在 `policyAutoMaxMinor` 門檻內才可能 `eligible_auto`；**只要 requested 金額小於原始金額（即 partial）就直接回 `review_required`**，程式註解明寫「Partial refund requires explicit PSP partial contract (not supported by full-refund path)」（第 206 行）——即**現行 ECPay 整合不支援部分退款自動執行，僅支援全額自動退款（在門檻內）；partial 一律須轉人工送審** | `apps/api/src/modules/passenger-app/payment/payment-refund.service.ts:150-243`（含第 152、206、211 行引註） | 本次程式檢視 2026-12-08T05:34Z |
| 語音退款執行與授權邊界 | `executeVoicePolicyRefund`（第 250 行起）重用原 PSP/journal/readback，不授予 `platform_admin`；但 ChatGPT 稽核 F11 指出：`prepare` 在沒有 grant 時仍會造出 `call-bound:<session>`、`execute` 只檢查傳入的 grant 字串非空並使用傳入額度，**未查 grant 是否存在、到期、撤銷或 order scope，也未重讀權威 policy 上限**——即「合法身分＋政策」尚未在送審/執行時重驗 | `voice-llm-redesign-completion-audit-20261208.md` F11（引用同檔 1246-1258、payment-refund.service.ts 250-323） | 文件日期 2026-12-08 |
| 語音退款任務（`VCS-REFUND-001`）板上狀態 | `status: backlog`，`write_scopes` 含上述兩個 service/repository 檔與尚未新增的 `voice-refund-tools.ts`／`refund.test.ts`；即「程式已有部分能力，但任務本身尚未啟動、尚未經 review／acceptance」 | `ai-status.sh show VCS-REFUND-001` | 2026-12-08T05:34:49Z |

**結論：** PSP＝ECPay，**只確定支援全額自動退款（在政策門檻內）；部分退款目前一律轉人工送審，不是自動化能力**；且自動退款路徑本身的 grant/policy 重驗仍有缺口（F11），送審／執行證據尚未取得真實 PSP 驗收。下游 `VCS-JOURNEYQA-001` 不可把「案件送審」或「全額退款」的通過直接當作「部分退款」通過。

---

## 6. 產品範圍：市話可用驗證

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| 設計層級的驗證方法 | `voice-domain-tool-ports.ts:63` 定義 `method: "sms_otp" | "voice_otp" | "callback_otp" | "agent_assisted"`，明確保留非 SMS 的驗證路徑；任務規格（`VCS-AUTH-001`）完成判準明文「保留既有...可用非 SMS 方法；**不假造市話收到 SMS**」 | `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts:63`；`docs/03-runbooks/target-voice-customer-service-execution-tasks.md` 第 188 行 | 本次程式檢視 2026-12-08T05:46Z |
| 實際功能狀態 | **未功能化**：ChatGPT 稽核 F04 指出 `begin`（`voice-domain-tool-ports.ts:472-499`）只產生 code 並寫入 instance-scoped Map，**沒有呼叫已注入的 `PassengerOtpService`**；`complete` 讀取同一 Map，跨 HTTP request／instance 會因 controller 每次建立新 ports 而讀不到前一請求的 challenge；`contact_ref` 分支仍使用 masked destination，不能當實際撥號資料 | `voice-llm-redesign-completion-audit-20261208.md` F04（引用 ports:123-158,472-556） | 文件日期 2026-12-08 |
| dev 環境現行開關 | `DEV_REQUIRE_SMS_VERIFICATION=true`（2026-12-04 設定），此為既有（非語音專用）passenger 驗證開關，與上述 `voice_otp`／`callback_otp` 分支是否已接通無直接對應關係 | `gh variable list` | 2026-12-08T05:07:12Z |
| 市話可否完成驗證（結論） | **unknown／目前否**：`sms_otp`/`voice_otp`/`callback_otp`/`agent_assisted` 四種方法目前都停在「型別定義存在、begin/complete 尚未真正送出任何驗證訊息」的狀態（即 F04 問題），因此現階段**沒有任何一種方法（含市話可用的 voice_otp/callback_otp）已被證實可用**；不能宣稱市話已可驗證，也不能宣稱市話一定不能驗證——缺的是功能接線，不是設計排除 | 本文件彙整 F04 + ports 型別定義 | 2026-12-08T05:46Z |

**結論：** 市話驗證在設計上有保留空間（非 SMS 方法已定義），但現行程式沒有任何驗證方法（含市話適用的）被真正接通；下游 `VCS-AUTH-001`／`VCS-JOURNEYQA-001` 需先補 F04 才能談市話驗證的真實可用性。

---

## 7. 語言評測人員現況

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| `VCS-EVAL-001`（86 案例、分層語料、評測協議）板上狀態 | `status: backlog`，owner `Claude`、reviewer `Claude2`；`write_scopes` 為尚未新增的 `tests/fixtures/voice-customer-service/`、docs/04-uat/voice-customer-service-evaluation-protocol.md（尚不存在，由 VCS-EVAL-001 建立） | `ai-status.sh show VCS-EVAL-001` | 2026-12-08T05:44:06Z |
| `VCS-LANGGEOQA-001`（真人分層驗收）板上狀態 | `status: blocked`，owner `Claude2`、reviewer `Claude`，依賴 `VCS-DBQA-001`／`VCS-INTEGRATION-001`／`VCS-EVAL-001` 均未完成 | `ai-status.sh show VCS-LANGGEOQA-001` | 2026-12-08T05:44:06Z |
| 真人評測者／母語者名單 | **unknown**：repo 內未找到任何具名語言評測人員、母語者審查者或委外評測供應商的名單或合約；現行任務規格僅以角色標籤（`language_geo_acceptance`／`independent_language_geo_acceptance`）表示需要這個能力，不代表已指派真人 | 全文 grep `docs/03-runbooks/target-voice-customer-service-execution-tasks.md`、`docs/04-uat/` 無具名人員或供應商記錄 | 2026-12-08T05:46Z |
| 國台語能力的程式層現況 | 共用 prompt 已要求同句國台語理解，不要求選數字語言；舊 `VoiceLanguageRouter` class 已移除；但缺分層原始音訊、獨立語意標註、選定 provider/profile 下的分層結果（F14，見 §2） | `voice-llm-redesign-completion-audit-20261208.md` F14 | 文件日期 2026-12-08 |

**結論：** 語言評測人員目前完全未到位（無真人名單、無委外合約證據），`VCS-EVAL-001` 本身尚未開工；`VCS-LANGGEOQA-001` 因依賴鏈被 `blocked`，不只是缺人力，連前置的 DBQA／INTEGRATION／EVAL 本身都未完成。

---

## 8. 呼叫／金額成本現況

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| 現行語音設計文件（2026-12-07/08）是否含費率或成本數字 | **沒有**：`target-voice-customer-service-architecture.md`、`target-voice-customer-service-execution-tasks.md` 全文搜尋「成本」「rate card」「費率」，僅在 VCS-READINESS-001／VCS-RELEASE-001 的任務敘述文字中提及「須核對/須驗成本」，架構文件本身明文「不決定真實費率」「不複製一套 voice 專用的費率」 | `docs/02-architecture/target-voice-customer-service-architecture.md` 第 88、90 行；`docs/03-runbooks/target-voice-customer-service-execution-tasks.md` 第 146、581 行 | 2026-12-08T05:44Z |
| 僅存的歷史成本盤點 | 2026-09-06 唯讀盤點（舊 TWM/CTI 框架）記錄：僅有架構設計階段之估算模型假設，**缺供應商簽署之正式報價單、費率卡或採購合約**；該框架本身已部分被取代（見 §0），其成本假設不可套用到現行 OpenAI/Gemini realtime + 獨立 SIP 路線 | `docs/04-uat/unattended-voice-external-readiness.md` §7 | 文件日期 2026-09-06 |
| PSP／簡訊等既有服務的成本 | 未在本次查核範圍內找到語音專屬的通話分鐘費／ASR-TTS 字元費資料；ECPay／簡訊服務的既有商業條款（若有）不在本任務盤點範圍，且與語音通話成本是不同的成本項目 | 本文件彙整判斷 | 2026-12-08 |

**結論：** 呼叫與金額成本現況為 **unknown**，且連「適用的供應商框架」本身都還沒選定（見 §2），現行文件唯一可引用的成本假設已屬過時框架，不能作為現行成本依據。`VCS-RELEASE-001` 等下游任務在成本證據補齊前不可宣稱已完成成本把關。

---

## 9. 現行授權邊界

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| 本 VM／本 session 的部署授權 | 依 `AGENTS.md`（本專案指令）：本 VM 禁止啟動產品開發伺服器、預覽／瀏覽器測試伺服器、Docker Compose 開發基礎設施；supervisor/worker 僅可執行 repository 層級檢查；本次查核全程遵守，未啟動任何伺服器 | `AGENTS.md`（本次 dispatch 指令） | 全程 |
| Shared dev 部署的服務帳號授權模式 | 部署一律透過 Workload Identity Federation（WIF），`workload_identity_provider: ${{ env.DEV_WIF_PROVIDER \|\| env.WIF_PROVIDER }}` / `service_account: ${{ env.DEV_WIF_SERVICE_ACCOUNT \|\| env.WIF_SERVICE_ACCOUNT }}`，未使用任何具名個人憑證或長期金鑰 | `.github/workflows/deploy-dev.yml:516-517,729-730,796-797,1599-1600,2111` 等多處 | 本次檢視 2026-12-08T05:44Z |
| Shared dev 目標是否仍指向已停用專案 | **否**：`DEV_GCP_PROJECT_ID=drts-dev-devcc-20260825`、`DEV_GCP_REGION=us-central1`，均非歷史已停用的 `nodal-alloy-503700-s3`；且 2026-12-08T03:39Z 的實際部署（§1）已證明該專案可正常接受部署與服務路由，並非處於停權狀態 | `gh variable list`；§1 部署證據 | 2026-12-08T05:07Z／05:34Z |
| GCP 專案層級直接核對（IAM／billing／lifecycleState） | **工具限制**：本 session 全部 10 個 `gcloud` 使用者憑證均需互動式重新驗證，非互動環境無法執行 `gcloud projects describe`／`gcloud billing projects describe`；僅有的可用服務帳號（compute default）權限不足。無法在本次查核內直接讀取 project lifecycleState 或 billing account 繫結 | `gcloud auth list`、`gcloud projects describe` 報錯訊息 | 2026-12-08T05:44–05:45Z |
| 本任務（VCS-READINESS-001）自身的 write_scope／acceptance 邊界 | `write_scopes` 僅 `docs/04-uat/voice-customer-service-current-readiness.md`；`required_acceptance: ["readiness_reviewed_artifact"]`；完成本盤點**不解除**任何下游任務（DBQA/INTEGRATION/JOURNEYQA/TELEPHONY/LANGGEOQA/RELEASE）各自的 `required_acceptance` | `ai-status.sh show VCS-READINESS-001` | 2026-12-08T03:08:51Z（任務建立） |

**結論：** 本次查核在既有 VM／session 授權邊界內完成，所有部署路徑均為 WIF、無個人憑證；GCP 專案目標正確且非停權，但 GCP 專案層級的 IAM/billing 細節因 `gcloud` 工具限制無法直接核對，記錄為已知限制而非「已確認」。

---

## 10. 給下游任務的具體外部條件（不設單一全專案 blocker）

下列條件逐一列給各自的下游任務；單一條件缺口只阻擋列出的任務，不當作整個 `VOICE-LLM-REDESIGN-20261207` 的全局 blocker。

| 下游任務 | 具體外部條件（缺一不可，依本文件各節） |
| --- | --- |
| `VCS-DBQA-001` | 需先完成 §1 F01/F02/F06 等程式缺口的修正並凍結新候選 SHA（本文件不重複列 F 編號細節，見 `voice-llm-redesign-completion-audit-20261208.md`）；外部條件：无新增 — 可用既有授權 hosted CI/PG，不需額外外部資源 |
| `VCS-INTEGRATION-001` | 需 §2 provider/profile 的「已選定且已核可帳號」就緒（目前 unknown）；若維持現行程式（F01 未修），即使帳號就緒也無法由正式 main 建立 native session |
| `VCS-JOURNEYQA-001` | 需 §5 退款（全額路徑 grant/policy 重驗，partial 一律人工送審的限制需在驗收情境中如實記錄，不可冒充 partial 自動通過）、§6 市話驗證（F04 未修前任何驗證方式都不可信）就緒；需真實測試電話與資料 namespace（本文件未盤點是否已分配，另記 unknown） |
| `VCS-TELEPHONY-001` | 需 §3 carrier handoff 14 項問卷書面回覆、GCE/SIP trunk 資源確認存在與否、voice-media-worker 獨立部署、真人席位配置全部到位；目前全部 unknown 或未部署，此任務在這些條件到位前無法開始任何真電話驗收 |
| `VCS-LANGGEOQA-001` | 需 §7 真人語言評測者到位（目前完全未指派）、§4 Geo 相對位置缺口（F13）修正、以及其直接依賴的 `VCS-DBQA-001`/`VCS-INTEGRATION-001`/`VCS-EVAL-001` 完成；目前任務本身已是 `blocked` 狀態 |
| `VCS-RELEASE-001` | 需 §8 成本證據（目前完全 unknown）、§9 授權邊界的 GCP IAM/billing 細節（工具限制未核）、以及上述全部下游任務的 86 案例證據彙整；本文件的盤點完成不等於以上任何一項就緒 |

---

## 11. 明確列出的 unknown 項目彙總

- provider/profile：是否已選定正式 provider（OpenAI／Gemini／其他）、是否已有已核可帳號與配額 — unknown（§2）。
- SIP/PBX：carrier handoff 14 項問卷、GCE/SIP trunk 資源是否存在、真人值班 Queue ID 與席位數 — unknown（§3）。
- Geo：正式服務區地理圍欄（Geofence）設定現況 — unknown（§4）。
- 市話驗證：四種驗證方法（sms_otp/voice_otp/callback_otp/agent_assisted）是否已有任一真正接通並驗收 — 現況為否／功能缺口（F04），非設計排除（§6）。
- 語言評測：真人評測者／母語者名單、委外合約 — unknown（§7，目前確認未指派）。
- 成本：通話分鐘費、ASR/TTS 字元費、正式費率卡或採購合約 — unknown（§8）。
- GCP 專案 IAM／billing 細節：因 `gcloud` 工具限制（reauth 失敗）未能直接核對 — 已記錄為工具限制，非「已確認」（§1、§9）。
- `VCS-JOURNEYQA-001`/`VCS-TELEPHONY-001` 等任務是否已分配獨立測試電話與資料 namespace — 本次未盤點，unknown。

以上 unknown 項目的存在，均不代表對應任務已獲得完成判準的豁免；各下游任務仍須依其 `required_acceptance` 自行取得證據。

---

## 12. 2026-12-21 更新：F4 候選凍結與 deploy-dev 缺口（`VOICE-R03-F4-CANDIDATE-REFREEZE-20261211`）

本節由 `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211`（owner Claude）補充，只更新候選、部署與旗標的時間片；§1–§11 其餘內容仍是 2026-12-08 查核當下的紀錄，不回填改寫。

| 項目 | 現況 | 來源 | 查核時間 |
| --- | --- | --- | --- |
| 現行有效候選 | **F4＝`adf35659c0094a012c3c08c027f0d2d5601ea2fe`**，取代第 1 節記錄之 `354260087`／`F3（0fe49a4774）`；母卡十五項相依＋SMS 前提共 16 筆 PR 已全數合併（F02 可信 utterance、F04 歷史訂單、F05/F06/F09 確認交易與資格、F08 回撥對象、F13 一般計程車／Google 入口／ports、自然錄音同意） | [voice-r03-f4-freeze-20261221.md](./evidence/voice-r03-f4-freeze-20261221.md) §1–§2；[voice-customer-service-release-candidate.md](./voice-customer-service-release-candidate.md) 第 2–4b 節 | 2026-12-21 |
| F4 同 SHA hosted CI | trunk `ci-integ.yml` run [50826238630](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50826238630) success；`integration` job 之 R03 真 PostgreSQL 18 檔 327/327 passed、0 failed、0 pending，DBQA V0147 5/5 passed、0 pending | 同上 §5 | 2026-12-21 |
| **Shared dev 實際部署版本（最佳判讀，更新 §1；本輪再訂正，Codex #4289 第二輪複審指出不可由 workflow 整體失敗推論沒有部署、三路徑檔數應為 22 非 19）** | **不是 F4**。最早整體成功的 `Deploy — Dev` run [50708287957](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50708287957)（2026-12-21T01:33:44Z）checkout 為 `06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`，已包含母卡全部 16 筆 R03 修正相依＋SMS 前提的合併 SHA（逐筆 `git merge-base --is-ancestor <merge_sha> 06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d` 16/16 exit 0），本身也是 F4 祖先。F4 相對它在 `apps packages infra` 另有 **192 檔差異**，其中語音三路徑（`apps/api/src/modules/voice-booking`、`apps/voice-media-worker`、`packages/contracts`）子集**訂正為 22 檔**（原記錄誤寫 19 檔）。**之後唯一更新的 run [50778152332](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50778152332)（10:14:48Z，headSha `bdc5955a34c36902631ab49f0a3843e17495b085`）整體 conclusion 雖為 `failure`，但逐 job 核對：`Deploy services` job [156701090130](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50778152332/job/156701090130) 本身 `success`**（10:26 UTC 部署 `drts-dev-api-00384-7t9`／`drts-dev-voice-media-worker-00018-lwg`，皆 100% 流量），唯一失敗的是部署**之後**的 `Candidate SHA quote-expiry acceptance` job（[156705684417](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50778152332/job/156705684417)，與報價過期回收相關，非部署步驟本身）。**不可因整體 run 失敗就推論沒有部署或所有後續語音變更仍全未部署**：`bdc5955a34c3` 相對 F4 的差異已縮小到 **121 檔**（`git diff --exit-code bdc5955a34c3 adf35659c0 -- apps packages infra` → exit 1），語音三路徑子集只剩 **5 檔**（`#4229`／`#4253` 的後續修改）。**結論：shared dev 目前實際運行的是 `bdc5955a34c3`（比 `06dfb32bc7bb` 更接近 F4），但仍非 F4 本身、仍非零差異，這 121 檔（語音子集 5 檔）尚無部署期驗證**；之後沒有更新的 deploy-dev run | 同上 §6；本機 `git merge-base --is-ancestor`／`git diff --exit-code` 逐筆核對 | 2026-12-21 |
| 目前實際運行中的 revision（非 F4，`gcloud run services/revisions describe` 唯讀讀回，僅供對照） | `drts-dev-api` 目前 `latestReadyRevisionName`＝`drts-dev-api-00384-7t9`；`drts-dev-voice-media-worker` 目前 `latestReadyRevisionName`＝`drts-dev-voice-media-worker-00018-lwg`（均來自 run 50778152332 之 `Deploy services` job 156701090130，2026-12-21T10:26 UTC，皆 100% 流量；查核時未被後續部署覆蓋）。先前成功 run 50708287957 部署的 `drts-dev-api-00381-hgx`／`drts-dev-voice-media-worker-00017-cdw`（2026-12-21T03:58Z）已被取代，僅供歷史對照 | 同上 | 2026-12-21 |
| native 旗標／`VOICE_BOOKING_RESULT_DELIVERY`（訂正：已可由 `gcloud run revisions describe` 唯讀讀回實際執行期值，非僅靜態判讀；仍非 F4 本身的值） | `drts-dev-api-00384-7t9` 容器環境變數：`VOICE_BOOKING_RESULT_DELIVERY=twilio`、`DRTS_CANDIDATE_SHA=bdc5955a34c36902631ab49f0a3843e17495b085`。`drts-dev-voice-media-worker-00018-lwg` 容器環境變數：`VOICE_NATIVE_ROUTE_ENABLED=true`、`VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED=true`、`VOICE_NATIVE_PROVIDER=auto`、`VOICE_NATIVE_GEMINI_PROJECT=drts-dev-devcc-20260825`、`VOICE_NATIVE_GEMINI_LOCATION=us-central1`、`VOICE_NATIVE_GEMINI_MODEL_ID=gemini-live-2.5-flash-native-audio`、`VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN=true`；`OPENAI_API_KEY`／`VOICE_NATIVE_REALTIME_API_KEY` 掛載自 secret `drts-dev-voice-openai-api-key`（本卡未核對該 secret 是否存在或有值，不代為確認可連線）。**這些是 `bdc5955a34c3` 的實際執行期值，不是 F4 的值**；在有零差異的 F4 deploy-dev run 之前不可宣稱這就是 F4 的部署配置 | `gcloud run revisions describe drts-dev-api-00384-7t9`／`drts-dev-voice-media-worker-00018-lwg` | 2026-12-21 |
| 對下游任務的影響 | `VCS-INTEGRATION-001`／`VCS-JOURNEYQA-001`／`VCS-TELEPHONY-001`／`VCS-LANGGEOQA-001`／`VCS-RELEASE-001` 可在 F4 程式碼上開始驗收規劃，但若驗收涉及「shared dev 實際運行」（而非 hosted CI 的 integration job），須先有一次與 F4（或之後無 apps/packages/infra 差異之 SHA）零差異的成功 deploy-dev run；本任務不代為部署，已記錄為 blocker（見 freeze 紀錄 §6） | 本節彙整 | 2026-12-21 |

**結論：** F4 已依程式碼與 hosted CI 證據完成凍結，R03 §2 全部確認缺口已合併且 327 案 R03 + 5 案 DBQA 零略過；shared dev 目前實際運行中的版本（checkout `bdc5955a34c3`，取代先前對照用的 `06dfb32bc7bb`）已包含母卡全部 16 筆 R03 修正相依＋SMS 前提，**voice-booking 相關的 R03 修正本身並非尚未在 shared dev 生效**，且比先前對照版本更接近 F4（apps/packages/infra 差異由 192 檔縮小到 121 檔，語音三路徑子集由 22 檔縮小到 5 檔，訂正：先前兩輪文件誤寫該子集為 19 檔）。真正未驗的是 F4 相對這次部署另外新增的這 121 檔（語音子集 5 檔，來自 #4229／#4253 的後續語音介面清理與查詢排序變更）尚無部署期驗證；該次部署所在的 workflow run（50778152332）整體 conclusion 雖為 `failure`，但失敗原因是部署**之後**另一項 quote-expiry 驗收探針，不代表部署步驟本身失敗或「R03 修正全部未部署」。這是第 10 節 `VCS-INTEGRATION-001`／`VCS-JOURNEYQA-001`／`VCS-TELEPHONY-001` 若需要「F4 本身的實際部署環境」驗收時的具體外部條件缺口，不是程式缺口。
