# D2 預檢的受控讀回與記憶體傳遞

`VOICE-E2E-CI-001-DEV-28` 處理 F20 的授權與計費安全。起點為 `origin/dev` 的 `2dff6029656906f347b1b182418409f889e2d6b8`。依 [#3885 驗收矩陣](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md) 和 [#4072 C16](../../../../docs/03-runbooks/project-supervisor-continuation-20261216.md#c16)，本卡只驗離線契約。86 案與 77 項 D2 義務均未改動。

[preflightD2Control](d2-control.mjs) 讀取獨立來源，先經 [DEV-27](d2-ledger.md) 查全歷史，再把同批材料交給 [preflightD2Dispatch](d2-approval.mjs)。成功只回傳該函式的 `{ok: true, json}`。摘要內的 `liveAuthorized` 永遠是 `false`，`livePasses` 永遠是 0。失敗只有固定代碼與零授權、零通過。程式沒有 CLI、預設網路、檔案輸出、簽發、核准或預留操作。

## 呼叫與信任來源

```js
import { preflightD2Control } from "./ci/d2-control.mjs";

const result = await preflightD2Control(workflow, {
  readPlan,
  readGrant,
  readDeployment,
  readRates,
  readArtifacts,
  get,
  readRecords,
  readPins,
  readReceipt,
});
if (!result.ok) throw new Error(result.reason);
```

主控端只執行已審查且乾淨的受保護 main。由該版本載入政策、CASE-MAP、PBX 鎖檔、程式與所有讀取函式。候選置於另一個乾淨 checkout，只量測 HEAD 與工作樹；不得從中載入程式、相依套件、讀取函式、回執或費率。在同一個 `voice-audio-d2` 併發群組下，由可信執行身分選定唯讀來源。檢查輸入格式和雜湊無法證明存放區的存取權限，來源隔離、回執真偽和撤銷查詢必須由受保護的讀取端保證。

`workflow` 只傳以下欄位。只有 `CANDIDATE_SHA` 與 `PROFILE` 來自 dispatch，兩者只供比對。其餘為 Actions 的 `GITHUB_REPOSITORY`、`GITHUB_EVENT_NAME`、`GITHUB_REF`、`GITHUB_REF_PROTECTED`、`GITHUB_SHA`、`GITHUB_RUN_ID`、`GITHUB_RUN_ATTEMPT`，實測 `CHECKOUT_SHA` 與僅供 GitHub 讀回的 `GH_TOKEN`。不傳整份環境或 `D2_CONTROL`。本次只接受首次執行，GitHub 歷史中當次 run 的 `head_sha` 也要對上主控版本。

下列讀取函式都不接收候選或 dispatch 參數。每份回應另含 `readAt`，填實際開始讀取時的 UTC 毫秒時間字串。`run` 為整數 `{runId, attempt}`。測試可注入同格式的 `clock()`。

| 來源                                      | 必要欄位與核對方式                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `readPlan()`                              | 從獨立鎖定的執行計畫讀 `run, controllerSha, candidateSha, provider`。其中 `provider` 是 [原請求](../provider/README.md) 的 `{run, output}`。案例、身分、合成資料範圍、完整 scope 與時窗須和既有回執逐項一致。                                                                                                                                                                                    |
| `readGrant()`                             | 從既有授權索引讀 `run, candidateSha, runNamespaceHash, costCeilingUsdMicros, approverVerified, revoked, executionAuthorization, approval`。核准者權限須已驗明，撤銷查詢須明確為 false。`approval` 含原卡 `taskId`、獨立取得的 `approverIdHash`、`authorizationSha256`。受控引用 `executionAuthorization` 的摘要須相同。不得用剛讀回的回執自算可信值。                                            |
| `readDeployment()`                        | 從部署量測讀 `run, projectIdHash, runnerIdHash, runtimePrincipalHash, resources, build, capabilities`。`resources` 逐項提供 [PINNED_FIELDS](../compose/resource-pins.mjs) 的 19 個獨立讀值，含 PBX 套件與 manifest、元件、資料和設定。依 [checkBuild](../asterisk/readiness.mjs) 提供同 namespace 的 `build`，包括套件驗證的實際退出碼。七項 [capabilities](d2-approval.md) 必須實測並逐項關閉。 |
| `readRates()`                             | 從受控費率來源讀 `provider, model, protocol, region, pricing`。`pricing` 含 `sha256, validFrom, validUntil`。沿用 [provider 定價](../provider/preflight.mjs) 與 [hosted 時窗](hosted-plan.mjs)，費率和授權都須涵蓋完整 900 秒。                                                                                                                                                                  |
| `readArtifacts()`                         | 從獨立材料庫完整讀回 `totalCount, rows`。每列 `{reference, bytes}` 為受控引用與 Uint8Array 或 Buffer。包含原始 `manifestBytes(receipt)`、原始 PBX `drts-build.json` 和各 `output` 的 trace。所有 URI 唯一，逐筆核對原位元組。                                                                                                                                                                    |
| `get, readRecords, readPins, readReceipt` | 沿用 [DEV-27 的注入介面](d2-ledger.md#主控端呼叫)。獨立讀取完整歷史、長期帳本與分權保存的摘要及收據。必須由主控端提供唯讀 GitHub transport，遵守 GET、逾時、禁止重新導向及不使用快取。                                                                                                                                                                                                           |

回執的 `taskId` 仍為 `VOICE-E2E-LIVE-PROVIDER-001`，另由核准索引綁定 `VOICE-E2E-CI-001` 與本次 run。PBX 另核對 [來源鎖檔](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json)、版本、必要模組目錄與 ELF 清單。套件與 ELF 的實物驗證由[套件驗證器](../asterisk/isolated/verify_pbx.py) 負責。沒有公開摘要時由來源明列 `output: []`。有摘要時，本介面只收與該列移除 `trace` 後的 `manifestBytes` 完全相同的去識別投影，拒收任意二進位、錄音、逐字稿與自由文字。

## 核准等候與容量

1. 等候使用者本人核准時只保留獨立鎖定的版本與授權索引。受保護工作獲放行後，才重新讀取各來源、GitHub 全部歷史與每次 attempt、收據與費率。開始時間、每份讀回及可用的 HTTP Date 到最終檢查均不得超過五分鐘。過期或時鐘倒退即停止，必須重新取證，不能只刷新時間戳。
2. DEV-27 只回傳判斷結果。控制端以私有快照留住那次驗過的紀錄、pins 和收據，從 pins 投影 `spend.runs`，加上當次執行。缺結算證據保留全額。單次上限 US$5，累計 US$20，當次以核准上限計。
3. 依 [手動預檢](d2-approval.md#手動預檢) 在記憶體組裝 `{provider, control}`。兩個 Map 轉為標準 base64 配對清單，檢查解碼內容、欄位與序列化結果。直接呼叫正式 dispatch，讓它重新取得本人核准歷史、環境設定與時間，核對 policy 摘要、已花、當次上限和餘額。不得列印或保存原文、例外、GitHub 回應或傳入的憑證。
4. **目前傳遞限制**。本版對齊單一環境 secret 的使用方式，採 48 KiB 的完整 UTF-8 JSON 上限，含 base64、所有紀錄與收據。超限整份拒絕。現行固定 PBX manifest 單檔 57,222 bytes，已超過此值。合成正例只驗證契約。正式接線須由原工作流程負責方解決容量和讀取時機，例如在受保護 job 核准後於程序內讀取原件並為該通道另核定容量。不可截短、重編原件、改寫授權摘要或在等候前放入會過期的快照。本卡未修改 workflow 或設定 secret。

## 可重跑的離線驗收

[測試](d2-control.test.mjs) 只模擬工作流程輸入、儲存、時鐘與 GitHub HTTP 回應。攔截實際 fetch、socket 和 console。所有通過都只計離線檢查。

| 驗收或觸發情境                             | 原始碼與對照結果                                                                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同候選與獨立資料                           | 基準的 `preflightD2Dispatch` 看不到外部部署映像漂移。第一案重跑原函式仍接受，`checkBindings` 會在讀 GitHub 前拒絕。                                                                   |
| PBX 清單、控制版本與讀回                   | 中途版本 `bdd591abdf786fe952ee1b31bb3d7a1f362df851` 接受缺模組的目錄、不同 main 的一致 run/job 與第二次核准的舊 HTTP Date。`checkPbx`、`githubReader`、`readbacks` 修正後三案均拒絕。 |
| 授權、計費與隱私                           | `materials`、`checkedLedger`、`stage` 與兩次正式預檢覆蓋兩個已定價模型、缺件、撤銷、跨次、逾期、漏列、超額、資料過大及敏感位元組。                                                    |
| `same_sha_independent_review_ci_dev_merge` | 交接時鎖定候選。獨立審查、完整 CI 與 dev 合併由原流程另行收證。                                                                                                                       |

```sh
d=tests/e2e/voice-audio/ci
timeout 45s node --test "$d/d2-control.test.mjs"
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$d"/d2-control*.mjs
timeout 40s node_modules/.bin/prettier --check "$d"/d2-control*
```

開發 VM 的版本、候選 SHA、指令、各結果計數與去識別雜湊留在 `.local/VOICE-E2E-CI-001-DEV-28/`。全量離線驗證使用[既有入口](README.md#compose-接線)。未驗 hosted 環境、真實儲存或本人核准，未付費、部署、寫入預留、外撥或執行 D2 live、D3。
