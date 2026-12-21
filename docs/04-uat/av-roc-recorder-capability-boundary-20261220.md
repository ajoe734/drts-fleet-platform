# AV、ROC 與車載 Recorder 的驗收邊界

任務 `AV-ROC-RECORDER-SIM-REAL-BOUNDARY-20261220` 對應 [C15 / P10（PR #4072 指定版本）](https://github.com/ajoe734/drts-fleet-platform/blob/ba38f088d0754113bc508a45f8beb064e0925537/docs/03-runbooks/project-supervisor-continuation-20261220.md#c15)。這是 Phase 2 獨立能力，不阻擋 Phase 1 人駕派遣或計程車語音閉環。

**目前可驗證模擬流程。實車驗收尚未執行。** ROC 可讀到新鮮的模擬遙測、健康的模擬錄影機及已封存的範例檔案。這些結果都不能簽為實車通過。

## 如何判讀讀回

| 來源與條件     | ROC 能證明的內容                                                                | 驗收處置                                                                             |
| -------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `simulation`   | API 回傳 `refresh.source = sandbox`、讀取失敗使用範例，或讀到車輛詳情內建的檔案 | 僅驗證介面、流程、狀態與拒絕行為。任一輸入為模擬，頁面與衍生證據、報表列均限於模擬。 |
| `unverified`   | 僅有 `live`、`cache` 或 `static` 傳送資訊，沒有可核實的裝置證據                 | 來源待查，不能認列實車，也不逕稱已知模擬。                                           |
| `real_vehicle` | 需要下列同車、同裝置、同事件及同版的外部證據                                    | 現有 ROC 讀回一律拒絕此主張。不得手改標籤、拼接其他版本紀錄或以通過 CI 抵用。        |

`apps/roc-console-web/lib/roc-evidence-boundary.ts` 的 `supportsRocEvidenceClaim` 只接受符合條件的模擬主張。`lib/roc-page-data.ts` 透過 `rocPageReadback` 保留主請求的 `refresh`，只在至少一次讀取失敗時設 `usingFallback`。每頁由 `rocEvidenceScope` 合併該頁實際讀取的來源。證據與報表各列沿用該頁的 `evidenceScope`，即使清單為空仍能判讀頁面。車輛詳情含內建範例檔案時，該頁與檔案均限模擬。`components/roc-screen-primitives.tsx` 的 `RocRefreshBanner` 在新鮮讀回時也顯示中英文限制，另保留過期及範例提示。

`RocEvidenceSource` 描述資訊角色。Tesla 事件、安全員報告、ROC 處置分別保留，缺少原廠事件時顯示 `not_exposed_by_provider`。缺少 ROC 回應時不推定錄影機有拍攝。`device_recorded`、`sealed`、`ready`、`healthy` 及 `ActionReceipt.auditId` 均無法單獨證明實車來源。

## 保留的介面與責任

- **Phase 1 接點**依 [服務契約 §9](../../phase1_service_contracts_v1.md) 保留 `vehicle.automation_mode`、`order.service_bucket=av_pilot`、`av.eligibility.checked`、`av.mission.created`、`av.takeover.created`、`av.recovery.required`。本次未改事件、共用 DTO、資料表、派遣或計費。
- **AV** 的 [Phase 2 契約](../../packages/contracts/src/phase2-tesla-fsd-sandbox.ts) 區分 `Phase2SourceMetadata`、供應商能力、遙測、監理事件及命令收據。`apps/api/src/modules/tesla-integration` 保留 OAuth、車輛探索與綁定、虛擬金鑰、遙測設定與投影、命令白名單和收據。`TeslaIntegrationService.configureTelemetry` 對 `public_mock` 和 `fleet_api` 都會呼叫 `buildMockPublicSample`。保留 `TeslaRemoteCommandPort`、`tesla-telemetry` 的 `TeslaVehicleStatePort` 與 `TeslaPublicTelemetryAdapter`、`tesla-regulatory-events` 的 `TeslaRegulatoryEventProvider`。公開遙測不能代替監理事件。
- **ROC** 的 [RocOperationsController](../../apps/api/src/modules/roc-operations/roc-operations.controller.ts) 限 `system`、`ops`。六個 GET 位於 `/api/roc/` 下的 `overview`、`vehicles`、`trips`、`takeovers`、`alerts`、`provider-health`，皆標示 `sandbox`。前端沿用 `ops_user`、控制平面代理與後端 `availableActions`。當警示或用來比對的車輛、接管案件來自範例時，`resolveAlerts` 不提供寫入操作。正式資料的證據頁只轉送 `POST /api/roc/alerts/:alertId/start-evidence-freeze`，保留理由、後端收據及錯誤。ROC 不提供遠端駕駛。調查、原件、法律保全及監理提交由平台管理端負責，沿用 [ROC 畫面權責](../05-ui/roc-console-takeover-alerts-incidents-evidence-reports-screen-requirements-20260626.md) 與 `CrossAppResourceLink`。
- **Recorder** 的 [VehicleEvidenceController](../../apps/api/src/modules/vehicle-evidence/vehicle-evidence.controller.ts) 限 `platform`、`ops`，依操作檢查合規、預覽及調查權限。`/api/vehicle-evidence` 保留註冊、健康、停止新派單訊號、片段索引、書籤及上傳重試。內部 `EvidenceRecorderAdapter` 保留 `captureWindow` 和 `verifyChecksum`。`VehicleEvidenceService` 使用記憶體索引，`mock_recorder` 可產生 `onboard_recorder` 來源及 `mock-recorder-v1` 清單。模擬校驗值來自識別碼，模擬驗證固定成功。非模擬廠商缺 adapter 時拒絕註冊並回傳 `RECORDER_ADAPTER_REQUIRED`。必要錄影機不健康時保留 `RECORDER_UNHEALTHY` 與 `SandboxDispatchGateService` 阻擋條件。
- [V0037](../../infra/migrations/V0037__phase2_av_sandbox_evidence_skeleton.sql) 預留 `av_sandbox`、`av_evidence.evidence_manifests` 和 `evidence_manifest_items`。清單識別碼為 UUID，來源、時間、簽章參照、SHA-256 及保管狀態有各自欄位。現有模擬清單不證明原件已落庫或可取回。

## 實車接回與拒收條件

1. 在核准環境記錄部署 SHA、測試時窗、沙盒核准區域與路線、合格安全員、ROC 值班人員及車輛綁定。由授權供應商取得同車的真實車況、事件識別碼、記錄與接收時間、版本及可驗證的來源憑證。分開保存安全員報告與 ROC 處置，以接管關聯碼對照時間差及爭議。
2. 在服務端接入實機 adapter，核對車輛、錄影機、裝置、韌體與時鐘。實測鏡頭、加密、儲存、末段、上傳佇列及故障停派。取回同一事件時窗的原件，從實際內容重算校驗值，核對清單、保管歷程、保留期限、凍結與授權稽核。
3. 由權威後端驗證上述綁定並提供可追溯的實車來源契約，再擴充 ROC 判定及正反例。按同一版本、車輛、裝置與事件獨立複核。遇模擬混入、缺件、校驗不符、時間或歸屬衝突時拒收並保留差異。只提供畫面截圖、健康狀態或自填 `real_vehicle` 不得放行。

## 離線重跑與交付證據

基線 `5113ad7b7`。在 `7fbd1fae6` 只調整 ROC 本地匯入路徑以避開根目錄 Vitest 的 tenant 別名，並加入四個重現案例。程式與測試版 `bc6f7d096` 使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4。以下從 repo 根目錄用 Bash 執行。

```bash
T=tests/unit/av-roc-recorder-boundary-20261220
timeout 75s pnpm exec vitest run "$T"
timeout 150s pnpm --filter @drts/api exec vitest run --maxWorkers=2 tests/unit/{roc-operations.controller,roc-operations.service,tesla-integration.service,vehicle-evidence.controller,vehicle-evidence.service,sandbox-dispatch-gate.service}.test.ts
timeout 120s pnpm --filter @drts/roc-console-web typecheck
timeout 120s pnpm --filter @drts/roc-console-web lint
timeout 90s pnpm exec eslint "$T" --max-warnings=0
timeout 60s python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD
```

| 觸發條件或驗收項                            | 正式依據與重現結果                                                                                           | 驗證及限制                                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| 新鮮沙盒、封存範例、缺 ROC 回應、報表 ready | `roc-readback.test.tsx` 呼叫頁面載入與伺服器渲染。舊版四例失敗（退出 1），`b40e73d88` 四例通過（退出 0）     | 保留來源及狀態，正確標示範圍。未執行瀏覽器測試。                                                         |
| 部分或全部讀取失敗、範例與 API 同車號       | `b40e73d88` 加入範例寫入回歸後，兩例失敗（退出 1），仍提供凍結等操作。`afb19e9e4` 修正後 13 例通過（退出 0） | `bc6f7d096` 增驗 `submitRocWriteAction` 與收據，兩檔共 14 例通過（退出 0）。只替換網路讀寫，無外部操作。 |
| AV、ROC、Recorder 契約與實車拒收            | `av-recorder.test.ts` 直接執行服務、模擬 adapter 和六個控制器讀取，涵蓋兩種遙測模式、健康轉故障與缺 adapter  | 已含於上述 14 例。另跑 API 六檔 20 例、ROC 型別與兩項 lint 均退出 0。未驗 PG、供應商、硬體或部署。       |
| `same_sha_independent_review_ci_dev_merge`  | 首輪候選 `585cc1ec3f6629636a58de22a585213268d5f673` 由 Codex2 獨審，因下列 P2 退回                           | 首輪文件誤列 Gemini，實際審查者為 Codex2。草稿檢查、離線結果及合併均不抵實車驗收。                       |

### PR #4232 退修與重驗

Codex2 在首輪候選以正式頁面渲染檢查八組來源、兩頁、兩種語系，32 次中有 10 次漏標模擬。當時證據與報表列已合併來源，頁面判定和橫幅只看主請求，仍拒絕實車主張。現行六個 GET 均回傳 `sandbox`。下述混合情境使用 [UiRefreshMetadata](../../packages/contracts/src/ui-runtime.ts) 允許的來源，模擬 API 讀取和伺服器語系，執行正式載入函式、`EvidencePage`、`ReportsPage` 及 `RocRefreshBanner`。

沿用上述工具版本與 `T`。在首輪程式上加入測試並改用 ROC 相對匯入，避開根目錄 Vitest 的 tenant 別名，得到 `25fb57a47`。以同一命令比對該版與 `2d574c31b`。

```bash
timeout 75s pnpm exec vitest run "$T/roc-readback.test.tsx" -t "renders both locales"
```

| 觸發情境或驗收項                                                        | 修改位置及舊版結果                                                                                                                      | 修正後結果與限制                                                                                                                                           |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P2，接管、車輛、警示依序為 `live/live/sandbox` 或 `cache/sandbox/cache` | `roc-readback.test.tsx` 五組中兩組失敗（退出 1）。前者兩頁、後者僅證據頁在中英文都錯標未核實，`supportsRocEvidenceClaim` 拒絕模擬主張。 | `rocPageReadback` 合併各頁輸入，所有橫幅接收該頁範圍。五組全過（退出 0，另 11 例未選）。報表未讀車輛，後者維持未核實。成功時原刷新資訊不變，無範例警告。   |
| 全沙盒、全未核實、警示讀取失敗、空清單與其他入口                        | 前三組對照在舊版均通過。補驗總覽、車輛清單與詳情、接管、事件、交班的次要警示來源，以及車輛有無內建檔案。                                | `c6b468bf5` 執行上方完整離線命令，邊界兩檔 21/21、API 六檔 20/20、ROC 型別與兩項 lint 均退出 0。保留正常凍結請求、收據、拒絕與範例禁寫。所有讀回拒認實車。 |
| `same_sha_independent_review_ci_dev_merge`                              | 新候選完整 SHA 見本次任務 handoff 與 [PR #4232](https://github.com/ajoe734/drts-fleet-platform/pull/4232)。                             | 待 Codex2 同版獨審、完整 CI 與 dev 合併，依候選流程記錄。未執行瀏覽器、PG、部署、外部供應商或實車驗收。                                                    |

### PR #4232 第二輪退修，根目錄型別檢查

Codex2 在候選 `db8ff79a6829936b015aec2e31b258979cb4c2b3` 確認混合來源 P2 已排除，另發現以下 P1。依 [CI 的 typecheck job](../../.github/workflows/ci-integ.yml#L1163-L1180)，`pnpm run typecheck` 先跑 `typecheck:root`。根目錄 `tsconfig.json` 納入 `tests/**/*.ts`，ROC 的型別檢查未涵蓋此測試。修正版 `b338abf9767e8f01fa39a67d218c7de8a041e85c` 只改 [av-recorder.test.ts](../../tests/unit/av-roc-recorder-boundary-20261220/av-recorder.test.ts)，保留 `noUncheckedIndexedAccess` 與正式服務。

| 觸發條件                                   | 舊候選重現                                                              | 修正與重驗                                                                                                                                                                 |
| ------------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1，建立車籍服務                           | 第 25 行空參數呼叫 `RegulatoryRegistryService`，TS2554                  | 使用 API 套件的 `EventEmitter2` 建立 `OpsDispatchEventsService`，傳入稽核與司機資料服務。兩種模式均走 `bindVehicle → requireKnownVehicle → listVehicles` 核對車籍。        |
| P1，取用探索結果                           | 第 32 行直接讀取首筆 VIN，TS2532。`discoverVehicles` 會依啟用帳戶過濾。 | 綁定前檢查首筆車輛。正常測試 3/3（退出 0）。另以 Vitest 在記憶體只把 OAuth 帳戶改為無車的 `biz-no-vehicle`，兩個遙測案例都在取 VIN 前明確報錯，另 1 例通過（預期退出 1）。 |
| 根設定單檔診斷                             | TypeScript 5.9.3 只回報上述兩項（退出 1）                               | 相同命令零診斷（退出 0）。                                                                                                                                                 |
| 完整根型別                                 | 原工作樹共 90 項（退出 2）                                              | 原環境剩 88 項（退出 2）。從舊輸出移除本測試兩條診斷後與新版逐行比較，完全相同（`diff` 退出 0）。                                                                          |
| 前輪 P2 與實車拒收                         | Codex2 的邊界、API、整合及渲染檢查均退出 0                              | 修正後邊界 21/21、API 六檔 20/20、記憶體整合 2/2，均退出 0。保留兩種遙測、範例禁寫、凍結請求、收據與實車拒收。                                                             |
| `same_sha_independent_review_ci_dev_merge` | 此輪退回的 SHA 未獲核准                                                 | 新候選完整 SHA 以 handoff 與 PR head 為準。待 Codex2 同版獨審、完整 CI 與 dev 合併。未執行瀏覽器、PG、部署、供應商或實車驗收。                                             |

沿用上方版本和 `T`，以下從 repo 根目錄執行。完整根型別在舊版限時 180 秒，修正版限時 300 秒。

```bash
timeout 65s node -e '
  const t = require("typescript")
  const file = "tests/unit/av-roc-recorder-boundary-20261220/av-recorder.test.ts"
  const config = t.readConfigFile("tsconfig.json", t.sys.readFile).config
  const { options } = t.parseJsonConfigFileContent(config, t.sys, process.cwd())
  const program = t.createProgram([file], options)
  const errors = program.getSemanticDiagnostics(program.getSourceFile(file))
  console.log(errors.map(e => [e.code, e.messageText]))
  process.exitCode = errors.length ? 1 : 0
'
timeout 300s env NODE_OPTIONS=--max-old-space-size=8192 pnpm exec tsc -p tsconfig.json --noEmit --incremental false --pretty false
timeout 75s pnpm exec vitest run "$T/av-recorder.test.ts"
timeout 90s pnpm --filter @drts/api exec vitest run --maxWorkers=2 tests/integration/{int-evd-001-vehicle-evidence-gate,e2e-p2-004-takeover-correlation}.test.ts
timeout 120s pnpm --filter @drts/roc-console-web exec tsc --noEmit --incremental false
timeout 90s node tools/ci/check-cross-app-imports.mjs
```

原工作樹缺少部分應用已宣告的 workspace 依賴連結。只在此工作樹的 `apps/node_modules/@drts/` 暫時將 `tenant-auth`、`passenger-client`、`ui-web` 連到 `packages/` 下的同名目錄，重跑 `timeout 300s env NODE_OPTIONS=--max-old-space-size=8192 pnpm run typecheck:root`，零診斷（退出 0）。檢查後已移除暫時連結。未改套件、鎖檔或型別設定，未跑全工作區 Turbo 型別檢查。

本機診斷與命令結果位於此工作樹的 `.local/av-roc-20261221-types/`，含 `exits`、`root-*.log`、`no-vehicle.mjs` 與 `ssr.cjs`。新舊版均用 tsx 4.21.0 和 React DOM 19.3.0 的 `renderToStaticMarkup`，只替換 API 讀取與伺服器語系。接管、車輛、警示各取 `live`、`cache`、`static`、`sandbox` 或失敗，兩頁中英文 500/500，另 12 頁全沙盒與全失敗中英文 48/48（各退出 0）。核對主刷新資訊、範例提示、頁面與列的來源，以及拒絕實車主張。

```bash
E=.local/av-roc-20261221-types
timeout 75s node "$E/no-vehicle.mjs"
timeout 45s env TSX_TSCONFIG_PATH=apps/roc-console-web/tsconfig.json TSX_DISABLE_CACHE=1 node -r tsx/cjs "$E/ssr.cjs"
timeout 90s pnpm exec prettier --check $(git diff --name-only origin/dev...HEAD)
timeout 60s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
timeout 60s python3 tools/ci/git/check_staged_generated_files.py --range origin/dev HEAD
timeout 60s git diff --check origin/dev...HEAD
```

ROC tsc、ROC 與測試 ESLint、跨 app 匯入、Prettier、canonical consistency（零 finding）、commit trailers、generated files 與 diff 檢查均退出 0。
