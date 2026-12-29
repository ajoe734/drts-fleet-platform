# Hosted 語音驗證提案與離線預檢

`VOICE-E2E-CI-001-DEV-2` 從 2026-12-15 fetch 後的 `origin/dev` `610d5af78d638c78b8a8c5f5c56624a199d32911` 開始。依 [架構 §8–9](../../../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md) 及[驗收矩陣 §2–4](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md) 分開報告。原卡 `VOICE-E2E-CI-001` 保留正式 SCENARIO、全量 no-skip 及外部驗收。只有 COMPOSE 可接共用入口與實際 workflow。

## 基線與可用 ref

**2026-12-26 重查**（`VOICE-E2E-COMPOSE-001-DEV-28`）。GitHub Actions 已登錄 [voice-audio-e2e.yml](../../../../.github/workflows/voice-audio-e2e.yml)，狀態為 `active`。基準 `origin/dev` 的 `1524bb18b553e9dd117feca695e88d60ceef8109` 已有[離線工作](#已接線的離線工作)。受保護的預設分支 `main` 在 `90dee3b4fe9bb95b72b8e1be9429b745d5bb35f3` 還沒有這個檔案，須等已審工作流程推廣至 main 才能從該版本手動觸發。

GitHub 環境 `voice-audio-d2` 已建立，唯一必要審核者為 `ajoe734`（id `169176954`）。每次仍需本人核准該次執行，並提供與 provider 回執相符的[控制端證據](d2-approval.md#手動預檢)。環境存在、工作流程啟用或測試通過都不能取代具名回執。

**2026-12-25 紀錄**（`VOICE-E2E-CI-001`）

- 預設分支仍是 `main`，位於 `9a39214850edec8d63216aba708de79bab31feea`，main 與 dev 都受保護。
- main 的 `ci.yml` 已有 `voice-audio-d1`，觸發條件與 dev 相同，草稿 PR 也會執行。
- `voice-d2-live-provider-probe.yml` 與 `voice-sip-llm-sim.yml` 已在 main，也已登錄並啟用。它們仍是各自卡片的入口，不能當作本提案的授權或結果。

**2026-12-15 基線**（後續狀態見上方重查）

- `eb593b7c5d3272c31c563809f3cb30466c13679c` (#4002) 是基線祖先，至基線的 `ci/` 無差異。沿用 [discovery](README.md) 的獨立收集與逐案比對。[COMPOSE](../compose/smoke-plan.mjs) 的 `buildSmokePlan(loadCaseMap())` 只投影十步，維持 `not_run`，第 3 步沿用第 2 步收據，R04 仍只支援 D1。不能把已定價的 R03 預檢推算成 smoke 或 77 案 D2 通過。
- 以 `gh repo view --json defaultBranchRef`、`gh workflow list --all` 及兩個 ref 的 `git ls-tree` 核對。預設分支 `main` 位於 `35cf3d43d0b3e3965809ad8219b7f0f5639702e5`，已登錄 [ci.yml](../../../../.github/workflows/ci.yml)。此版 main 沒有 dev 的 `voice-audio-d1` job。dev 上該 job 僅在 PR 且 `scope.outputs.voice_audio_api_db` 為 true 時執行，檢查 PR head tree 是否有 api-db。
- dev 的 [舊 probe](../../../../.github/workflows/voice-d2-live-provider-probe.yml) 只有手動觸發，[SIP 模擬](../../../../.github/workflows/voice-sip-llm-sim.yml) 有路徑限定 PR 與手動觸發。兩者在上述 main 與 workflow 清單均缺席，不能假定指定 dev 就可 dispatch，亦不可借用其授權或結果。本提案在兩個 ref 均無已啟用入口。
- COMPOSE 接入前重查預設分支、Actions 登錄及啟用狀態，確認預設分支與指定受保護 ref 都含已審 workflow、相符事件及 inputs。另查完整候選 SHA 可取回、與獨立鎖定的來源相符，乾淨 checkout 後核對 `git rev-parse HEAD`。任何缺件、漂移或取不到來源都停止，不退回分支尖端、PR merge ref 或舊 probe。

## 修改前探針

在上述基線以 Node v22.23.2、`timeout 15s node --input-type=module` 直接呼叫 [preflightProvider](../provider/preflight.mjs) 及 [verifyArtifactBytes](../evidence/store.mjs)，退出 0。使用合成 VA-R03 請求，只模擬控制端資料與記憶體 bytes。無批准得到 `invalid_authorization`，只換 run SHA 得到 `authorization_scope_mismatch`，73,690 微美元估算上限少 1 得到 `budget_exhausted`，竄改 PBX manifest 得到 `artifact_digest_mismatch`。單換 checkout 或將費率有效期限設為 now 時，原 provider 的兩個輸入均未改變，仍回傳 `ok: true, liveAuthorized: false`。這兩者須由 CI 另核對，費用與核准判定仍歸 provider。機器摘要在本工作樹 `.local/VOICE-E2E-CI-001-DEV-2/baseline.log`。

## 提案與接回順序

正式工作流程分開執行 `offline` 和 `d2`。PR 只取事件的 `pull_request.head.sha`，不接受 dispatch 覆寫。[hosted-workflow.yml.example](hosted-workflow.yml.example) 只剩未接線的 `postgis` 和 `media`，仍使用 `permissions: {}` 並以 `exit 1` 停止。

| Profile                      | 來源與時限                                   | COMPOSE 接回點與結果                                                                                                                                                                                                                                                                                                |
| ---------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `D1_contract_unit`           | 向 dev/main 的 PR 與合併進 dev，15 分        | **已接線**。隔離且無外連的合成音訊／RTP、adapter、schema 負例。以同一候選完整檔案樹做 `discoverOfflineFiles`，從獨立預收集結果 `buildOfflinePlan`，實跑後 `verifyOfflineReport`。空集合、漏案、重複、失敗、取消、略過或 `offlinePassed !== true` 均拒絕。另列 `missing.modules`，不得從報告回填計畫或推算完整覆蓋。 |
| `D1_real_db`                 | PR 獨立 gate，20 分                          | 以 [ci.yml 的 voice-audio-d1](../../../../.github/workflows/ci.yml) 為準，消費同一 PR head、run 及 attempt 的 [fixture.hosted.test.ts](../api-db/fixture.hosted.test.ts) 隔離 PostGIS 收據。缺件、版本不符或 skip 均不給分。提案不另開 DB。                                                                         |
| `media_only_deterministic`   | 手動明選，10 分                              | 只讀合成軌跡，分開做返回音訊正例及停用返回負例。沿用新版診斷名稱，歷史 evidence 標籤不重寫。沒有 provider、真人或電話，live 為 0。                                                                                                                                                                                  |
| `D2_sip_audio_live_provider` | 手動明選，受保護環境 `voice-audio-d2`，30 分 | **已接核准與預算預檢**。通話與正式 SCENARIO 仍由 COMPOSE 原卡整合。D3 人聲、真席位、外撥、PSTN、D4 pilot / cutover 均排除，不使用正式資料、真 PSP 或 SMS。                                                                                                                                                          |

### 已接線的離線工作

`VOICE-E2E-COMPOSE-001-DEV-26` 新增 [voice-audio-e2e.yml](../../../../.github/workflows/voice-audio-e2e.yml)，檢查名稱是 **Voice audio offline list**。這個 `offline` 工作的唯一入口是 [run-offline.mjs](run-offline.mjs)，權限只有 `contents: read`，沒有密鑰、雲端登入、服務、上傳或手動觸發。

| 事件               | 檢查的版本                                 | 新提交時                               |
| ------------------ | ------------------------------------------ | -------------------------------------- |
| 向 dev、main 的 PR | `pull_request.head.sha`，草稿也執行        | 取消同一 PR 的舊執行                   |
| 合併進 dev 的 push | `github.sha`，即合併後的版本，跑同一份清單 | 每個版本自成一組，不會被下一次合併取消 |

- **為什麼要 push**：提案原本不用 push。2026-12-25 的 dev `4e0fce4b9` 上，缺件名單檢查失敗：#4587 的名單仍列 FAULT，#4619 交付了 FAULT，兩個 PR 各自都通過，先後合併才互相矛盾。只查 PR head 看不到這種失敗。
- **為什麼選版是步驟而不是另一個工作**：GitHub 把「因前一個工作失敗而略過」的工作顯示為通過。放在同一個工作內，選版失敗就是檢查失敗。
- **哪些情況會失敗**：入口只在每一案都通過時以 0 退出。[hosted-plan.test.mjs](hosted-plan.test.mjs) 取出工作流程裡的指令，在小型樣本上實跑真正的入口：全過退出 0，有一案略過、失敗、漏跑，或 `MISSING_MODULES` 為空值，都退出 1。

**路徑條件的依據。** 在乾淨 checkout 把所有受版控檔案的存取時間設舊，跑完整份清單（`f5f32ca0269b`，4,791 案全過），再列出被讀取的檔案，共 664 個：

| 路徑                                                                                                                         | 讀到的檔案 | 用途                                                      |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------: | --------------------------------------------------------- |
| `tests/e2e/voice-audio/**`、`tests/fixtures/voice-audio-e2e/**`                                                              |        333 | 選案的兩個根目錄                                          |
| `apps/api/src/**`、`apps/api/package.json`、`apps/api/tsconfig.json`                                                         |        230 | 測試載入的 API 模組，橫跨 39 個模組目錄，因此列整個 `src` |
| `apps/voice-media-worker/**`                                                                                                 |         39 | 語音 worker                                               |
| `packages/contracts/**`、`packages/control-plane-auth/**`、`packages/tsconfig/**`                                            |         39 | API 相依套件，工作流程會先建置                            |
| `tools/voice-d2-live-provider/**`                                                                                            |          7 | 計費與離線契約                                            |
| `tests/fixtures/voice-customer-service/**`、`docs/03-runbooks/target-voice-customer-service-task-manifest.json`              |          4 | 案例對照的來源資料                                        |
| `infra/gcp/voice-pbx/lib/**`、`operations/verification/voice-pbx-release-build/**`                                           |          2 | PBX 常數與鎖檔                                            |
| `vitest.config.ts`、它匯入的 `fleet-source-resolver.ts`、`tsconfig.json`、`tsconfig.base.json`、`package.json`、`.gitignore` |          6 | 執行器設定，以及入口的工作樹檢查                          |

另外四個讀到的檔案是其他 app 的 `.gitignore`，由 `git status` 讀取，不影響結果，沒有列入。再加上工作流程本身，以及安裝步驟讀取的 `pnpm-lock.yaml`、`pnpm-workspace.yaml`、`patches/**`、`.npmrc`。`infra/migrations` 只量測版本，沒有測試讀取內容，因此不列。

`hosted-plan.test.mjs` 從入口選出的檔案開始，追蹤原始碼裡的相對路徑與 `@drts/*` 套件，任何一個不在路徑條件內就失敗。日後的測試若載入新位置的模組，須同時補上路徑。套件內部的檔案、設定檔與 Python 讀取的檔案不在這個檢查內，依上表核對。

**限制**：

- 沒碰到這些路徑的 PR 不會產生這個檢查。若把它設為合併必要檢查，那些 PR 會一直停在等待。是否列為必要檢查屬於儲存庫設定，本卡沒有改。
- GitHub 的路徑條件只看差異的前 300 個檔案。超過 300 個檔案的變更可能不觸發，需要另外跑一次入口。
- **舊分支要先合併 dev 再推送。** PR 事件的工作流程檔取自 PR 與 dev 的合併版，清單卻在 PR head 執行。分支不含本卡時，只要改動碰到路徑條件，下次推送就會用新的工作流程跑舊的內容。重跑結果不變，因為 PR head 沒有變。下表是 2026-12-25 在各分支 head 量到的結果：

  | 分支 head 的內容                        | 結果                                                         | 量測對象                                                                  |
  | --------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------- |
  | 已含 #4619，缺件名單仍列 FAULT          | 失敗：`FAULT: required files exist but still listed missing` | #4636（`4d19aa595e12`）、#4638（`5f7b0e41d2fa`）                          |
  | 早於 #4367，還沒有 `ci/run-offline.mjs` | 失敗：找不到入口檔                                           | #4276（`9b00bddb363a`）                                                   |
  | 有入口，不含 #4619                      | 缺件名單檢查通過。完整清單沒有量測                           | #4594（`ef148b272978`）、#4526（`82a67feabc66`）、#4054（`b56eada438f2`） |

  GitHub bus 把失敗的工作流程算成候選失敗。遇到前兩種失敗，合併已含本卡的 dev 後重新推送，不要當成該 PR 的缺陷退修。

- 這只完成 `dedicated_ci_wiring` 的離線部分。該驗收鍵、PostGIS 收據、媒體、D2 與任何通話驗收都仍屬原卡 `VOICE-E2E-COMPOSE-001`。

### 手動 D2 預檢

`workflow_dispatch` 只收 `candidate_sha` 和 `profile`。選擇 `D2_sip_audio_live_provider` 時，`d2` 工作使用環境與併發群組 `voice-audio-d2`，不取消進行中的工作。PR 和 push 的取消規則只作用於 `offline`。

1. 只接受受保護的 `refs/heads/main`、首次執行和完整非零的 40 位小寫十六進位 SHA。控制程式固定為該次 main 的 `github.sha`，候選另行 checkout。兩邊都核對 HEAD 和乾淨工作樹，含未追蹤檔、忽略檔和 Git 索引旗標。只執行控制程式。
2. 工作的內建權限維持 `contents: read`、`actions: read`。只在 [run.mjs](../run.mjs) 的 `--d2-preflight` 步驟提供[獨立唯讀來源設定](d2-sources.md)。先核對當次 main 版本、本人核准與只限 main 的環境規則，再由 [preflightD2Control](d2-control.md) 核對鎖定計畫、有效授權、部署、費率、原始材料和完整帳本。對帳後重查撤銷狀態、核准與分支規則，沿用單次 US$5 與累計 US$20 上限。缺件或檢查失敗即退出，不上傳。
3. 預檢成功只上傳白名單投影並掃描過的 `d2-preflight.json`，依 SHA、run 和 attempt 分隔，保留 7 天。沒有啟動資源、預留款項或呼叫 provider。真正執行的清理與 [bundle 摘要](upload-summary.md) 仍歸 COMPOSE 原卡。

### 離線函式

[preflightHostedPlan](hosted-plan.mjs) 是同步比對。它不讀環境變數、不連線、不產生回執、不上傳。匯入時讀既有 CASE-MAP、fixture 與 COMPOSE 投影。輸入為解碼後的普通資料，只有 `artifacts` 使用記憶體 Map。不得把 dispatch 的欄位展開成控制端參數。

```js
import { preflightHostedPlan } from "./ci/hosted-plan.mjs";

// PR 離線例。兩個控制端值分別來自鎖定紀錄和實際 checkout。
const unit = preflightHostedPlan(
  { profile: "D1_contract_unit", candidateSha: prHead },
  { event: "pull_request", candidateSha: lockedSha, checkoutSha },
);

// 合成 D2 計畫的離線比對。所有控制端資料須獨立取得。
const result = preflightHostedPlan(
  {
    profile: "D2_sip_audio_live_provider",
    candidateSha: requestedSha,
    provider: { run, output: [] },
  },
  {
    event: "workflow_dispatch",
    candidateSha: lockedSha,
    checkoutSha,
    provider: { now, receipt, executionAuthorization },
    pricing: { sha256, validFrom, validUntil },
    artifacts,
  },
);
if (!result.ok) throw new Error(result.reason);
```

- 兩邊 SHA 和實際 HEAD 都必須是同一非零小寫 40 hex。非 live 兩邊均不收 provider、費率或 artifacts。D2 的 [provider 契約](../provider/README.md) 原樣傳給 `preflightProvider`，包含原卡 `VOICE-E2E-LIVE-PROVIDER-001` 的受控批准、完整 run、可信 UTC 時鐘及受限摘要。核准綁定相同 SHA、案例順序、專案、runner、執行身分、資料、環境、模型、窗口、費率與費用上限。要求 `scope.profile` 與 `scope.evidenceClass` 同為 LIVE，逐案具備 CASE-MAP 的 D2 義務。交疊 D3 不因此消除。
- `control.pricing` 只有原費率摘要與控制端查核的適用期間，沒有單價或批准位元。摘要須與 provider 已核實的 `run.scope.pricingSha256` 相符。可信時間與兩個窗口用 [evidence timestamp](../evidence/format.mjs) 的 UTC 毫秒格式，均需滿足 `validFrom <= now < validUntil` 且 `now + taskTimeoutSeconds <= validUntil`。無當期依據就停止，不從費率版本日期推算。估算、模型／區域／協定、TTS、重連和硬上限全沿用 [既有計算器](../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs) 經 provider 的判定。
- `control.artifacts` 僅含 `executionAuthorization`、`run.scope.pbxModuleManifest` 與各 `output[].trace` 引用的相異 URI，鍵為 `voice-evidence://controlled/sha256/<sha256>`，值為預先取得的 Buffer 或 Uint8Array。批准檔案須為原始 `manifestBytes(receipt)`。用 `verifyArtifactBytes` 逐一核對，不接受外部 URL、缺檔、多檔或摘要不符。這一步只驗輸入完整性，沒有判定內容真實性或可公開性。
- 拒絕只回固定 `reason`、`ok: false` 與零授權、零通過。成功回傳 profile、SHA、evidence 版本與 `smokePlanSha256`，D2 另有 `sessions`、`reservedUsdMicros`、`envelope` 和相異物件數。**所有結果皆為 `liveAuthorized: false`、`livePasses: 0`**。估算不扣款，smoke 摘要不可代替執行計畫 pin。

### 真正啟動前的控制端責任

1. 先確認已審控制程式、動作版本與候選可用。PR 及候選程式不能接觸控制端權限、secrets 或可寫 token。僅在獨立環境審核者批准後檢查授權來源、身分、撤銷、剩餘額度、合成素材來源與案例所需的各項權限。環境未設定保護或不能驗證時停止。不得從請求、舊八案或測試 fixture 自簽批准。
2. 用實際部署計畫再次核對候選、元件 digest、區域、隔離 namespace、Worker 設定與計價條件。執行上述函式及 [checkPreflightAndWorkerProfile](../provider/worker-profile.ts)，排隊後重讀時鐘、審批及費率。僅限已涵蓋全部付費項目的資源，依原上限與可用餘額原子預留整次最壞費用，每次至多 USD 5。無法限額、存在未定價項目或缺收據即停止。取得真實預留後才把 `executionAuthorization`、`budgetReservation` 放入最終 scope，依 [evidence v2](../evidence/README.md) 在控制端獨立凍結 `scopeSha256`、`planSha256` 和完整案例順序。
3. 上述條件全部成立前，只允許唯讀比對。禁止核發執行憑證、建置／推送映像、建立 Job、啟動服務、DB seed、SIP／TTS／provider、付費、外部上傳或其他產品副作用。啟動時只給該 run 最小權限。全域 D2 併發 1、禁止取消前一 run、1 task、重試 0。按 `EXECUTION_ENVELOPE` 強制 900 秒、最多 8 sessions、每 session 60 秒、每案 caller 20 秒及 provider 輸出 30 秒。另依核准速率節流，逾時、撤銷或額度不足立即停，禁止重送與自動切換 provider。

### 失敗、取消及證據

1. 成功、失敗、取消、逾時皆安排 `always()`。沒有已取得的 run 資源就不做外部操作。否則先停止派工和收費，關閉 provider、SIP、ARI、RTP、ExternalMedia、channel 與 bridge，停止 Worker／Job。由獨立控制端依租約回收被強制中斷的 job。重入時核對 run/attempt 與所有權，禁止清空共享環境。
2. 先保全受控的失敗階段、雙向 WAV、收據、用量與讀回，關閉 API 和 DB 連線。依 [API-DB](../api-db/README.md) 的 `withVoiceAudioDatabase` 核對名稱與 OID 後回收本次隔離 DB（含 offers、outbox、seeds），清理暫存錄音並撤銷臨時權限。核對殘留、對帳、釋放未用預留，保存清理收據。無法確認清理或費用時封鎖後續執行並交 owner，不能覆蓋原始錯誤或報成功。
3. 按原 pins 執行 `validateBundle` 和 `verifyBundleArtifacts(bundle, pins, resolveArtifact)`，逐一驗證受控物件、WAV、獨審回執及摘要。先在私有暫存檢查，再按保留規則發布受控物件和 manifest，讀回重驗。所有失敗、blocked、not_run 都留在原分母。結構通過不給 live 信用，還需授權 collector、業務語意及同版獨審。驗證失敗僅留受控診斷。
4. 預先遮蔽敏感值，禁止 shell tracing 和原始錯誤回顯。識別碼用 `createCorrelationHasher` 的每 run 私密 HMAC。對實際輸出執行欄位白名單及 `scanObjectForDeniedPatterns`，失敗禁止上傳。GitHub 僅允許去識別摘要、hash 與受控引用，按 SHA/run/attempt 分隔，最多留 7 天。禁止金鑰、OTP、個資、地址、逐字稿、原音、原始封包及未過濾日誌。

## 驗證與交接

在 repo 根目錄用 Bash 重跑。Node v22.23.2、Python 3.12.3。控制端回執、時間、費率有效期及受控存放區用合成輸入，測試覆蓋真正的預檢、計費、證據驗證與 smoke 投影。測試中的 fetch 與 Socket.connect 攔截計數均為 0。

```bash
voice=tests/e2e/voice-audio
timeout 60s node --test "$voice/ci/hosted-plan.test.mjs"
timeout 30s node --test "$voice/ci/discovery.test.mjs"
timeout 90s node --test "$voice"/{case-map/case-map,compose/smoke-plan,provider/preflight,evidence/evidence}.test.mjs tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 60s python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py
timeout 15s node --check "$voice/ci/hosted-plan.mjs"
timeout 15s node --check "$voice/ci/hosted-plan.test.mjs"
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$voice"/ci/hosted*.mjs
timeout 40s node_modules/.bin/prettier --check "$voice"/ci/hosted-plan.{mjs,test.mjs,md}
timeout 25s node_modules/.bin/prettier --parser yaml --check "$voice/ci/hosted-workflow.yml.example" .github/workflows/voice-audio-e2e.yml
```

程式及測試版 `6b5ec2f606a1ab9c74f00c9f29e4aebfab58e9eb`，含範例版 `b160c1128c2e71810b6d8a1289e34e8279854f2c`。以下證據相對於工作樹的 `.local/VOICE-E2E-CI-001-DEV-2/`。交審 SHA 及同版複驗目錄另見本卡 handoff。

| 觸發情境／驗收          | 依據與修改位置                                               | 基線 → 本版                                                                                                                  | 限時命令結果與證據                                                                                                                                                                   | 未驗範圍                                                                                |
| ----------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| 四類驗證、候選與事件    | 範例 `select`（現為正式檔的選版步驟）、`preflightHostedPlan` | 基線無此入口。獨立 pin、checkout、run 或回執任一漂移都拒絕。PR 不接受 live，手動排除 D3/D4                                   | `timeout 15s python3 -` 用 PyYAML 6.0.1 解析範例，只取 `jobs.select.steps[0].run` 在空白環境注入事件以 Bash 執行。4 正例退出 0、12 負例退出 1，探針退出 0。見 `b160c1128/checks.log` | 未 dispatch，未建立環境                                                                 |
| 核准、期間與費用        | `preflightProvider`、`pricingWindow`、`EXECUTION_ENVELOPE`   | 維持缺批准、錯 scope、超額及未計價拒絕。補拒過期費率及兩窗口少 1 ms。兩模型與等額邊界通過                                    | `baseline.log` → 上述 hosted 測試退出 0，10 過、0 敗、0 略過，見 `6b5ec2f60/hosted.tap`                                                                                              | 未查即時牌價或預留真額度                                                                |
| 遮蔽、artifact 與清理   | `verifyInputs`、`verifyArtifactBytes`、範例 `always()`       | 從單一 bytes 比對接到核准、PBX 與 trace 全集合。錯內容、錯 URI、漏件、多件、敏感或跨案例輸出都拒絕。清理順序核對 API-DB 契約 | 同上 hosted 正反例及相關五套 Node 回歸退出 0，後者 190 過、0 敗、0 略過，見 `6b5ec2f60/related.tap`                                                                                  | 未上傳或執行 runtime 清理                                                               |
| discovery 與同 SHA 審查 | #4002 `verifyOfflineReport`、既有 PR gates                   | 新檔可由既有 discovery 收集。此輪驗證限定模組，沒有新增 live 信用                                                            | discovery 17 過、CI 守門單元 4 過，各 0 敗、0 略過、退出 0。見 `6b5ec2f60/summary.log`。語法、lint、格式、相對連結與 diff 檢查退出 0，見 `b160c1128/checks.log`                      | Claude2 同 SHA 獨審、CI 與 dev 合併待既有流程。未做全量 SCENARIO、真 DB、SIP 或付費驗收 |
