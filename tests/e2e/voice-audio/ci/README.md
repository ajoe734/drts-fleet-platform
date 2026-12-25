# 語音離線測試清單與逐案核對

`VOICE-E2E-CI-001-DEV` 以 `origin/dev` 的 `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d` 為基線。這三個函式只核對 D1 離線單元測試。正式案例仍由 [CASE-MAP](../case-map/README.md) 維護，[evidence v2](../evidence/README.md) 負責正式 bundle 驗證。即使離線全過，86 案、77 個 D2 義務及 smoke 均不新增驗收信用。

## COMPOSE 接線

離線階段只有一個入口 [run-offline.mjs](run-offline.mjs)。COMPOSE 在候選的乾淨 checkout 執行它，以退出碼擋關，不再自行拼接收集、建計畫或核對步驟。[工作流提案](hosted-workflow.yml.example)的 `offline` 工作就是這樣呼叫，正式接線仍歸 COMPOSE。

```sh
pnpm install --frozen-lockfile
pnpm --filter '@drts/api^...' run build   # faults/ 會載入 API 相依套件的 dist

node tests/e2e/voice-audio/ci/run-offline.mjs \
  --candidate "$CANDIDATE_SHA" \
  --worker-source apps/voice-media-worker \
  --api-source apps/api \
  --schema-source infra/migrations \
  --missing-modules COMPOSE,FAULT \
  --out "$RUNNER_TEMP/voice-audio-offline"
```

| 參數                                                 | 用途                                                                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `--candidate`                                        | 完整的 PR head SHA，40 位小寫十六進位，不能全為零                                                            |
| `--worker-source`、`--api-source`、`--schema-source` | 各元件的原始碼目錄，可以在不同 checkout。入口各自量測 HEAD，缺一個就停止，不以候選值代填                     |
| `--missing-modules`                                  | [尚未交付的模組](#缺件模組)，以逗號分隔。沒有缺件時明寫 `none`，空值會被拒絕，避免未設定的變數被當成沒有缺件 |
| `--out`                                              | 空目錄或尚未建立的目錄，須在 checkout 之外或已被 Git 忽略                                                    |
| `--repo`                                             | 候選 checkout，預設為目前目錄                                                                                |
| `--collect-timeout-seconds`、`--run-timeout-seconds` | 收集與實跑兩個階段各自的總時限，預設 300 與 600 秒。兩者相加須小於工作本身的時限，逾時後才來得及寫出摘要     |

### 三種收據的同候選核對

離線、PostGIS 與媒體收據來自不同的執行。三個核對函式各自只比對自己的 `control`，所以不同 commit 的收據可以各自通過。COMPOSE 要用 [verifyCandidateReceipts](candidate-receipts.mjs) 合併判定，不可自行把三個通過相加。

```js
import { verifyCandidateReceipts } from "./ci/candidate-receipts.mjs";

const result = verifyCandidateReceipts(lockedSha, {
  offline: { control: offlineControl, bytes: receiptBytes },
  postgis: { control: postgisControl, source: postgisSource },
  media: { control: mediaControl, receipts: observations },
});
if (result.allPassed !== true) throw new Error("candidate_receipts_failed");
```

- `lockedSha` 由控制端獨立鎖定。各欄的參數與 [offline-receipt.md](offline-receipt.md)、[postgis-receipt.md](postgis-receipt.md)、[media-receipt.md](media-receipt.md) 相同，checkout、worker、API、schema 四個版本由原函式核對。
- 每欄回傳 `passed` 與原函式的 `result`，分項計數、run 與 attempt 都留在 `result`。沒通過時 `reason` 是 `not_found`（沒有提供）、`candidate_mismatch`（別的候選）、`not_passed`（核對過但沒通過）或固定的錯誤代碼。
- 三欄都通過才有 `allPassed: true`。`liveAuthorized` 固定為 false，`livePasses` 固定為 0。

### 缺件模組

以 `origin/dev` 的 `cbb92f555a65f07bce0c8317a2749751cd727dda` 核對，已含 `8566ad88113329af5df5178856253648d5209f6d`（VOICE-E2E-SCENARIO-001-DEV-14）、`7890ac50ea3e16cbefe51a5f48e9d1cd7e14359d`（VOICE-E2E-COMPOSE-001-DEV-25）與 `98a67f25d168abbb0681285075bbd30f017a7218`（VOICE-E2E-FAULT-001-DEV-15）。原卡須交付的執行程式還沒全部進 dev，就列為缺件。五個模組的離線測試都已在清單內，每一案都必須通過。缺件名稱只記錄覆蓋缺口，不豁免任何檔案或案例。`hosted-plan.test.mjs` 直接讀上方命令範例、本表、[工作流提案](hosted-workflow.yml.example)的 `MISSING_MODULES` 及實際檔案清單，任一不一致即失敗。

| 模組     | 缺件 | dev 上的依據                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 尚缺                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ASTERISK | 否   | [#4409](https://github.com/ajoe734/drts-fleet-platform/pull/4409) 已合併為 `7cee5ce5fc81bc3aaabd400e916ddab3374328b9`，[asterisk/isolated/](../asterisk/isolated/run-isolated.sh) 有 `run.mjs`、`run-isolated.sh`、`build-pbx.sh`、`ua.py`、`verify_pbx.py` 等隔離實撥程式，現用 45 模組套件                                                                                                                                                                                                                            | 無                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| COMPOSE  | 是   | [run.mjs](../run.mjs) 已接 [compose/](../compose/README.md) 的階段期限、清理與資源釘選。三個階段工廠 [api-db-stage.mjs](../compose/api-db-stage.mjs)、[asterisk-stage.mjs](../compose/asterisk-stage.mjs)、[worker-stage.mjs](../compose/worker-stage.mjs) 目前只有測試呼叫。[resource-readback.mjs](../compose/resource-readback.mjs)（`7890ac50e`，DEV-25）依各階段讀得到的欄位逐欄比對                                                                                                                               | 1. `run.mjs` 的 `wiring.stageFactories` 為空、`driveCall` 未設，合法請求都以 `missing_stage` 拒絕。2. 沒有 `provider` 階段工廠與通話驅動。3. 19 個釘選欄位中，10 個沒有來源，`audioProfile` 只讀得到編碼，`dataSha256` 缺查詢，讀取函式都還沒寫，見[交回項目](../compose/resource-readback.md#handback-to-voice-e2e-compose-001)。4. `.github/workflows/` 沒有 `voice-audio-e2e.yml`，現有工作流都不執行 `run.mjs`。均屬 `VOICE-E2E-COMPOSE-001`，本卡不接 |
| FAULT    | 是   | [fault-scenario-source.mjs](../faults/fault-scenario-source.mjs)（`b5cc62bb2`，DEV-11）、[fault-postgres-store.mjs](../faults/fault-postgres-store.mjs)（`01f0253de`，DEV-12）、[fault-boundaries.mjs](../faults/fault-boundaries.mjs)（`970bc77e7`，DEV-13）、[fault-rtp-controls.mjs](../faults/fault-rtp-controls.mjs)（`5b8257724`，DEV-14）、[fault-api-controls.mjs](../faults/fault-api-controls.mjs) 與 [fault-worker-controls.mjs](../faults/fault-worker-controls.mjs)（`98a67f25d`，DEV-15）。離線測試 16 檔 | 1. 沒有入口呼叫 `createFaultBoundaries` 或 `executeFault`。2. 三種 RTP 故障、`api_timeout` 與 `worker_restart` 的控制函式都要 COMPOSE 提供通話端的接點。3. `provider_disconnect` 沒有從外部關閉指定連線的入口，`echo` 沒有音檔。4. 沒有 `connection()` 的獨立觀測與 API-DB 獨立讀回。見[真實邊界轉接](../faults/README.md#真實邊界轉接)。由 `VOICE-E2E-FAULT-001` 補齊，在 `VOICE-E2E-COMPOSE-001` 的唯一入口接線                                          |
| RTP      | 否   | 原卡 [#4400](https://github.com/ajoe734/drts-fleet-platform/pull/4400) 已合併為 `57af68074d760608d5ccbd6fa09bc41a2a646aa4`，含隔離實撥 [run-isolated.sh](../rtp/run-isolated.sh) 與判讀                                                                                                                                                                                                                                                                                                                                 | 程式無缺件，但目前沒有套件能讓這支腳本實撥，見[媒體收據的套件缺口](#媒體收據的套件缺口)                                                                                                                                                                                                                                                                                                                                                                    |
| SCENARIO | 否   | 執行程式 [call-source.mjs](../scenario/call-source.mjs) 已由 [#4396](https://github.com/ajoe734/drts-fleet-platform/pull/4396)、[#4422](https://github.com/ajoe734/drts-fleet-platform/pull/4422)、`1c974efd5`（DEV-13）與 `8566ad881`（DEV-14）合併。原卡已於 2026-12-25 驗收，隔離實撥取得正式 `pbx-media-ack`                                                                                                                                                                                                        | 執行程式無缺件。真 provider 通話與其餘條件見[真實通話尚缺條件](../scenario/call-source.md#真實通話尚缺條件)                                                                                                                                                                                                                                                                                                                                                |

模組交付後，由接線者依同一標準移除名稱。

### 執行步驟

入口依序執行以下步驟，任一步失敗即以非零退出：

1. **核對來源**：checkout 的 HEAD 須等於候選，工作樹須乾淨，三個元件版本須與候選一致。被標為 `skip-worktree` 或 `assume-unchanged` 的檔案 `git status` 不會回報，也一併拒絕，稀疏 checkout 因此不能使用。
2. **選案**：以 `git ls-tree` 讀取候選的完整檔案清單，交給 `discoverOfflineFiles`。
3. **收集**：[offline-collector.mjs](offline-collector.mjs) 為每份 Node 檔、每份 Python 檔及 Vitest 各開一個程序，只登錄案例，不執行案例本體。Node 檔仍是該程序的主程式，與 `node --test` 相同。
4. **固定計畫**：`buildOfflinePlan` 的摘要先寫入 `plan.json` 與 `pins.json` 並印出，之後才開始實跑。
5. **實跑**：另開新程序，依序執行 Python、Vitest、Node。Node 同時執行 4 個檔案，每檔各有自己的程序。Node 依檔案順序交出結果，逾時時排在停住檔案後面的案例會列為未發現。子程序只繼承 `PATH`、`TMPDIR`、語系與時區，`HOME` 換成空目錄，因此拿不到供應商憑證。`TMPDIR` 路徑最長 17 個字元，超過時 `sip-ua-spike` 的一個案例會因 baresip 路徑上限失敗，未設定時使用 `/tmp`。入口本身不封鎖對外連線，隔離網路仍由執行環境負責。
6. **收據**：重新量測來源後，由 `encodeOfflineReceipt` 產生收據，再以 `verifyOfflineReceipt` 對照固定的計畫核對。

只有 `offlinePassed` 為 true 時退出碼才是 0。輸出目錄保留以下內容，失敗時也會寫出 `summary.json`：

| 檔案                        | 內容                                                                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `summary.json`              | 應跑、實跑、通過、失敗、略過、todo、取消與未發現，各執行器的命令、退出碼、版本，收據摘要。未完成時另列失敗的階段與原因 |
| `plan.json`、`pins.json`    | 實跑前固定的計畫、完整檔案清單、逐案識別與來源版本                                                                     |
| `receipt.json`              | 收據原件                                                                                                               |
| `collection/`、`execution/` | 各程序的原始輸出與日誌                                                                                                 |

檔案若在案例本體內用 `t.test()` 動態新增子測試，收集階段看不到，實跑時會以 `unexpected_test` 擋下，請改用 `describe` 與 `it`。整個 `describe` 被略過時，Node 不會回報其中的案例，它們會列為未發現。入口要求三種執行器各至少有一份檔案，因為收據契約不接受缺少的執行器。

以下是入口所用函式的契約：

1. `discoverOfflineFiles` 取兩個根目錄下的 `*.test.mjs`、`*.test.ts` 與 `test_*.py`。排除專供 hosted 的 `*.hosted.test.*`。現有 `*.node.test.ts` 只包裝同名 `*.test.mjs`，計原始測試一次，缺原檔即拒絕。保留 [ci.yml](../../../../.github/workflows/ci.yml) 的 Python spike 專項與 isolated PostGIS D1 gate。後者的 `fixture.hosted.test.ts` 不能充當離線結果。
2. `collectedTests` 每列為 `{ file, namePath }`，`file` 是 repo 相對路徑，`namePath` 至少含一個非空字串。Node 和 Vitest 逐層保留 suite 至測試葉名。[Python](offline-results.md#python-unittest) 在計畫及報告中只接受單元素 `[TestCase.id()]`，完整保留空白和句點，例如 `["pkg.Sample.test_rate 1..5"]`。Vitest 還須附 `testId: TestCase.id`，完整展開 `it.each` 並保留原生 ID。不可串接標題、依實跑順序重新編號、只取通過項或從報告回填計畫。每個選定檔案至少一案。空集合、重複、兩邊檔案集合不符、夾帶狀態的預期列都會拋錯。
3. `missingModules` 是呼叫端依交付狀態提供的缺件名稱陣列，沒有缺件才給空陣列，現況見[缺件模組](#缺件模組)。未接入的模組不假造測試、不計為略過，也不豁免已選檔案。計畫排序後以 `manifestSha256` 固定候選、檔案、逐案識別、缺件、`loadCaseMap()` 的完整摘要及其 fixture 雜湊。回傳 `{ plan, planSha256 }`。控制端須獨立保存原始 pin，避免受測端同時替換計畫與報告。
4. `report` 必須含 `candidateSha`、`planSha256`、`status`、`files: [{ file, status }]`、`tests: [{ ...identity, status }]`。逐檔狀態取自實際套件或程序結束結果，保留所有回報列與重複項，缺席項不補值，不從逐案列推算檔案成功。執行器需先將 skip、todo、取消、程序失敗等分別映射為 `skipped`、`todo`、`cancelled`、`failed`，特別注意 Node 的 TAP `ok ... # SKIP`。只有執行、每個檔案及每案全為 `passed` 且一一對應才有 `offlinePassed: true`。未知欄位、格式錯誤、受損快照均拋錯。
5. `expected` 固定取計畫長度。`executed` 只計唯一匹配的 `passed` 與 `failed`，另列 `passed`、`failed`、`skipped`、`todo`、`cancelled`。`missing` 分列 modules、files、tests，`issues` 回傳拒絕原因。重複項不給分，錯版本或錯雜湊整份不給分。即使逐案全過，漏檔或程序失敗仍拒絕。

## 離線驗證

在 repo 根目錄可獨立重跑本模組。測試以縮小的收集與報告樣本注入邊界，直接呼叫上述函式與正式 CASE-MAP、evidence v2。

```sh
ci=tests/e2e/voice-audio/ci
timeout 20s node --test "$ci/discovery.test.mjs"
timeout 12s node --check "$ci/discovery.mjs"
timeout 12s node --check "$ci/discovery.test.mjs"
timeout 20s pnpm exec prettier --check "$ci"
```

下表的程式與測試版本為 `c099c630a768a47f3c7174c5676a38de579d0b76`，完整候選另以同版 handoff 核對。工作樹機器證據在 `.local/VOICE-E2E-CI-001-DEV/<短 SHA>/`。核對時先獨立收集，再執行單元測試。Node 22.23.2 收集階段只攔截這批平面 `node:test` 註冊取得名稱，執行階段在新程序用原生 `run()`，逐檔核對事件與摘要。Vitest 4.1.4 分開用 `collect()` 與 `start()`，Python 3.12.3 分開用 unittest discovery 與 TestResult。工作樹套件連結失效，Vitest 只在檢查程序內解析到本機 pnpm 已安裝的相同版本，未修改共用依賴。收集本身不計為通過。

| 驗收或觸發條件                                                     | 依據與核對結果                                                                                                                                                                   | 命令、退出碼與證據                                                                        | 未驗範圍                                        |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 真實同名參數案                                                     | [五筆 atMs](../provider/native-tool-events.test.ts#L238) 在 `30a73cf87` 僅靠檔名與標題，397 案只有 393 組識別，`buildOfflinePlan` 拒絕。 `13765f024` 加上原生 ID 後 397 組可區分 | 限時 Vitest 收集 80s、Node 核對 12s，退出 0，`30a73cf87/collect{,-id}-vitest.json`        | 不改上游參數或標題                              |
| 清單與完整正例                                                     | 15 檔，Node 311、Vitest 397、Python 29。應跑、實跑、通過各 737，失敗、取消、略過各 0。計畫 SHA-256 `2c5e4fe1192227fbb2b6d0e985205ddb5693dac495d14a4de2a25044cc8f2f50`            | Node 70s、Vitest 80s、Python 35s、核對 15s，退出 0，`c099c630a/{plan,run-*,verdict}.json` | 離線結果，未跑 hosted PG 或通話                 |
| 漏檔、刪案、同數量重複替代、略過、取消、失敗、多案、錯 SHA、錯雜湊 | 對實跑結果逐項變更，`verifyOfflineReport` 九項均拒絕，分母保持 737。另驗空集合、縮小後重算摘要、檔案失敗及不合規欄位                                                             | `verdict.json` 的 mutations，以上 Node 單元 17/17、語法與格式檢查退出 0                   | 只核對規範化報告，採集與信任來源由 COMPOSE 控制 |
| 接回與同版獨審                                                     | 此基線沒有既有 ci/discovery 入口。僅新增本模組、測試與說明，未改共用 CI                                                                                                          | 候選 SHA、PR 與重驗結果見原任務 handoff                                                   | Claude 獨審、必要 CI 與 dev 合併由既有流程追蹤  |

合併後由原卡 `VOICE-E2E-CI-001` 接回正式選案、預算、授權、隱私、清理與 workflow 提案。[COMPOSE](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md) 保有唯一啟動及接線權。這裡不啟動測試、不登錄另一套案例，也不依賴 SCENARIO 介面。

## VOICE-E2E-CI-001-DEV-9 選案修復

`discoverOfflineFiles` 只接受 `tests/e2e/voice-audio/` 和 `tests/fixtures/voice-audio-e2e/` 下的 Git 相對路徑。`isSuitePath` 按 `/` 分段，排除空段、`.`、`..`、反斜線和控制字元，保留目錄內的點與原始 Unicode 拼寫。只用最後一段比對上列三種測試檔名，星號部分至少一字元。不得先正規化路徑或由執行結果推算追蹤清單。

基準為 fetch 後的 `origin/dev` `0fe08f8d163cbd29e35088bdf921edfbff545d9e`，程式及測試版為 `836405cbfbf1d7a150e8b14f6dbbd0c7032f7b4b`。以下命令從 repo 根目錄執行。機器證據位於本次工作樹的 `.local/VOICE-E2E-CI-001-DEV-9/`，各版結果存於短 SHA 目錄。

```sh
ci=tests/e2e/voice-audio/ci
timeout 20s node --test "$ci/discovery.test.mjs" "$ci/discovery-paths.test.mjs" "$ci/offline-receipt.test.mjs"
timeout 90s node --test "$ci"/*.test.mjs
```

| 驗收項           | 來源與結果                                                                                                                                                                                                                                                                               | 驗證及限制                                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 漏選導致錯誤通過 | 在第一個根目錄提供 `ci/a.test.mjs`、`ci.v2/b.test.ts`、`ci/語音.test.mjs`、`ci/test_語音.py`，每個選中檔案預收一案。舊版只選中第一檔，只報第一案時 `verifyOfflineReport` 與 `verifyOfflineReceipt` 都判通過。修正後應跑 4、實跑 1，兩者均拒絕，列出其餘 3 檔和 3 案，收據 `notFound=3`。 | 同一 `timeout 15s node "$ev/probe.mjs"`（`ev` 為上述證據目錄）兩次退出 0，見 `baseline.json`、`836405cbf/probe.json`。舊版跑新增路徑測試退出 1，見 `baseline.tap`。 |
| 正逆序與身分     | [discovery-paths.test.mjs](discovery-paths.test.mjs) 在兩根目錄分別驗證相同排序與計畫摘要。完整報告及收據均 4/4，缺漏時保留原生 Vitest `testId`。只預收第一案時 `buildOfflinePlan` 拋出 `file_set_mismatch`。                                                                            | 模擬追蹤路徑、收集輸入與報告列，實際計算收據位元組摘要、重建計畫與核對逐案結果。                                                                                    |
| 排除與拒絕       | 同名 wrapper 只計同目錄原檔。重複來源、重複 wrapper、缺原檔均拋錯。hosted、其他根目錄與非法分段不入選。[discovery.test.mjs](discovery.test.mjs) 驗證即使補齊對應案例也無法夾帶入計畫。                                                                                                   | Node 22.23.2，上列兩組回歸分別 34/34、131/131，均退出 0，失敗、取消、略過、todo 各 0。見 `836405cbf/{scoped.tap,ci.tap,verification.log}`。                         |
| Git 檔案分母     | 依接線命令讀取 148 個追蹤檔，核對索引與該 SHA 清單一致。獨立用 `git ls-files -z` 的 `:(glob)<root>/**/<檔名模式>` 取得 57 檔，扣除 `config.node.test.ts`、`no-return-evidence.node.test.ts`、`fixture.hosted.test.ts`。正逆序逐檔一致，共 54 檔（Node 46、Vitest 7、Python 1）。         | `timeout 15s node "$ev/tracked.mjs"` 退出 0，見 `836405cbf/tracked.json`。54 是選案檔數，本輪只實跑上列離線回歸。                                                   |

最終候選及重跑證據見本卡 handoff。由 Codex2 獨審同一 SHA，必要 CI 通過並合併 dev 後，母卡 `VOICE-E2E-CI-001` 從上方 COMPOSE 接線與[收據核對](offline-receipt.md)接回完整選案。本輪未修改 workflow、啟動服務或執行外部驗收。

## VOICE-E2E-CI-001-DEV-10 與檔案同名的 Node 案例

基準為 fetch 後的 `origin/dev` `06faeeb1eaf9b9e20e68071e187fb63518f9d6e3`（#4145，含 #4062 的 `40363312fc5182219dd0f9587f8ef85056750f8b`）。以下修正取代 [#4062 的合成節點判斷說明](offline-results.md)。程式與[回歸測試](node-path-identity.test.mjs)版本為 `7cc56ab704c396760c0ad3cfc227842bdc8b15b4`。機器證據在本工作樹的 `.local/VOICE-E2E-CI-001-DEV-10/`。

Node 22.23.2 的預設子程序會先在第 1 行第 1 欄以檔案路徑排入合成節點。真實宣告也能有完全相同的位置及名稱。[offline-results.mjs](offline-results.mjs) 的 `nodeCaseEvents` 逐檔追蹤首次入列、子案、逐檔摘要與程序結束。保留摘要前的真實案例及 suite，排除合成節點的入列及摘要後的同位置回報。若沒有逐檔摘要，另查程序退出碼、訊號或空檔唯一的完成、開始與通過事件。建立型別與狀態佇列、還原祖先鏈三者共用同一份篩選結果。`nodeFileOutcomes` 仍讀完整原始事件。

`run({ files, isolation: "none" })` 只有整批摘要。當唯一一案恰在第 1 行第 1 欄、與檔案同名且通過時，其事件與預設空檔程序無法可靠區分。此時應同步傳入 `mapNodeTestResults(events, files, { cwd, isolation: "none" })`，省略模式時對此歧義按空檔處理。沒有逐檔摘要時，已記錄的失敗案例可解釋整批失敗，仍逐檔判定失敗。即使提供 `processOutcomeFor: () => "completed"` 也不能補發通過。

```sh
ci=tests/e2e/voice-audio/ci
ev=.local/VOICE-E2E-CI-001-DEV-10
timeout 15s node "$ev/probe.mjs" none
timeout 15s node "$ev/probe.mjs" default
timeout 30s node --test "$ci/node-path-identity.test.mjs"
timeout 90s node --test "$ci"/{offline-results,discovery,discovery-paths,offline-receipt,node-path-identity}.test.mjs
timeout 90s node --test "$ci"/*.test.mjs
```

| 觸發情境               | 原生事件、舊版與修正結果                                                                                                                                                                                                                                                         | 證據與限制                                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 同名略過，無隔離       | 臨時 `probe.test.mjs` 註冊 `ordinary` 和 `test.skip('./tests/e2e/voice-audio/ci/probe.test.mjs')`。兩筆 `test:pass`，第二筆 `skip=true`，只有整批成功摘要。舊版只留第一案，修正後原名各得 `passed`、`skipped`，檔案前後均失敗。                                                  | `baseline-none.json`、`7cc56ab70/none.json`，probe 均退出 0。                                                                      |
| 同名略過，預設子程序   | 同樣兩筆終態，另有合成入列、完成、逐檔及整批成功摘要。舊版只留第一案且將檔案判為通過。修正後保留兩案，檔案因略過而失敗。                                                                                                                                                         | `baseline-default.json`、`7cc56ab70/default.json`，probe 均退出 0。                                                                |
| 獨立預收與缺漏         | 測試以同一份宣告攔截註冊，只執行 suite 回呼。先用 `collectNodeTestIdentities`、`buildOfflinePlan` 建計畫，另起程序實跑並交 `mapNodeTestResults`、`verifyOfflineReport`。應跑 2、實跑 1、通過 1。略過時 skipped 1、缺 0，另跑只有 ordinary 的檔案則 skipped 0、缺 1。兩者都拒絕。 | 新測試第 1 案。模擬追蹤清單與登記攔截，執行事件來自原生 `run()`。                                                                  |
| 同名通過、失敗與 suite | 舊版漏案且遺失 suite 名稱。修正後相對與絕對標題在預設子程序均通過。絕對路徑同名的 suite 子案通過、頂層案例失敗，逐案核對無缺漏。移除頂層終態後仍只得到子案通過、同名案例失敗。                                                                                                   | 第 2 至 5 案，僅中斷測試移除原生終態以驗證入列型別。                                                                               |
| 頂層 throw、空檔與崩潰 | 同名同位置的通過與程序失敗原先一起消失。修正後只保留真實通過，檔案失敗。空檔、註冊前 throw 與 `process.exit(2)` 前後均拒絕為 `no_node_cases`。                                                                                                                                   | 第 6、7 案。未啟動產品服務。                                                                                                       |
| 限時回歸與交接         | 將同一組 7 案搭配基準映射，1 過 6 敗、退出 1。修正後 7/7、指定回歸 82/82、ci 目錄 138/138，失敗、取消、略過及 todo 各 0，均退出 0。                                                                                                                                              | `baseline-seven.tap`、`focused.tap`、`7cc56ab70/{scoped.tap,ci.tap,verification.log}`。Node 22.23.2、Vitest 4.1.4、Python 3.12.3。 |

最終 SHA 及重跑結果見本卡 handoff。Gemini 同版獨審、完整 CI 與 dev 合併由候選流程追蹤。母卡 `VOICE-E2E-CI-001` 由 [COMPOSE 接線](#compose-接線)與 [encodeOfflineReceipt](offline-receipt.mjs) 的 Node 映射入口接回。未改母卡、COMPOSE 或 workflow，未執行外部驗收。

## VOICE-E2E-CI-001-DEV-13 Python 案例只計一次

[discovery.mjs](discovery.mjs) 的 `testRow` 在檢查非空字串後，對 `.py` 列要求 `namePath` 恰有一個元素。舊計畫及收據中的分段 ID 一律拒絕，不串接或兼讀。請從同一候選重新預收完整 ID、建計畫並獨立實跑。[discovery-paths.test.mjs](discovery-paths.test.mjs) 兩個根目錄的 Unicode 正例已改用 `collectPythonTestIdentities`。搜尋建計畫、報告與收據的呼叫端，未發現其他依賴分段 Python ID 的正例。既有空白分段負例仍回報 `empty_value`。

基準為 fetch 後的 `origin/dev` `27962809e25cf22300558ff4b7ed1e0c1c89a0e7`，包含 #4170（`00eae9f421acc3d9d5a87436233d00b97b20a61b`）。程式與[邊界測試](python-identity-boundary.test.mjs)版為 `4d45aadcbc63830d0d35c12312b57102d857cdb2`。工作樹證據在下列 `ev` 路徑，修正版按 SHA 前九碼分目錄，命令與退出碼見 `exit.log`。

```sh
ci=tests/e2e/voice-audio/ci
ev=.local/VOICE-E2E-CI-001-DEV-13
timeout 15s node "$ev/probe.mjs"
timeout 30s node --test "$ci/python-identity-boundary.test.mjs"
timeout 60s node --test "$ci"/{python-*,node-path-identity,offline-results,offline-receipt,discovery,discovery-paths}.test.mjs
timeout 90s node --test "$ci"/*.test.mjs
```

| 驗收項           | 原始碼與結果                                                                                                                                                                                                                                   | 證據與限制                                                                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同案兩種表示     | `test_x.py` 同時預收並回報 `["pkg.Sample.test_a"]` 與 `["pkg","Sample","test_a"]`。基準的 `verifyOfflineReport` 和 `verifyOfflineReceipt` 均判 2/2 通過。修正後 `buildOfflinePlan` 在 `selection.tests[1].namePath` 拋出 `invalid_list_size`。 | 探針前後退出 0，見 `baseline.json`、`4d45aadcb/probe.json`。檔案與結果列為樣本。                                                                                            |
| 舊格式與混用     | 依舊排序重算計畫摘要，或只改合法計畫的報告，均用 `manifestBytes` 產生標準收據並從實際位元組算摘要。兩個核對入口分別拒絕選案列或報告列。                                                                                                        | `timeout 30s node --test "$ev/baseline-boundary.test.mjs"` 只調整匯入路徑以使用基準原始碼，3 過 4 敗、退出 1，見 `baseline-sorted.tap`。修正版 `boundary.tap` 7/7、退出 0。 |
| 重複、缺席、略過 | 重複預收拋出 `duplicate_identity`。獨立提供重複、缺席或略過的實跑列，即使檔案及整批均報成功，報告和收據皆保留分母 1，實跑及通過各 0。單次完整回報得 1 分。                                                                                     | 同一邊界測試另驗空陣列、空白 ID、Node 與 Vitest 多層標題及同名不同 Vitest ID。                                                                                              |
| 既有回歸         | Node 22.23.2、Vitest 4.1.4、Python 3.12.3。實際 unittest 子程序分別收集與執行，保留空白、連續與尾端句點及子測試父案歸屬。此次未遇 EPERM。                                                                                                      | `scoped.tap` 103/103、`ci.tap` 159/159，均退出 0，失敗、取消、略過、todo 各 0。                                                                                             |

最終候選及同版重跑結果見本卡 handoff。Codex2 獨審、必要 CI 及 dev 合併由候選流程追蹤。母卡 `VOICE-E2E-CI-001` 從 [COMPOSE 接線](#compose-接線) 與 [verifyOfflineReceipt](offline-receipt.mjs) 接回。未啟動服務、修改 workflow 或執行母卡外部驗收，不計入 D2。

## VOICE-E2E-CI-001-DEV-14 同檔 Vitest 原生 ID 重複

[discovery.mjs](discovery.mjs) 的 `buildOfflinePlan` 和 `reconcile` 共用 `vitestKey`。同一檔案的 `testId` 只能出現一次。預收重複會拋錯，實跑重複則回報 `duplicate_test`，該 ID 的所有列都不計分。是否缺案仍以 `testKey` 核對檔名、完整 `namePath` 和 ID。改名列會留下 `unexpected_test`，若原案也有回報就不列為缺案。[收據](offline-receipt.mjs) 的 `observed` 保留每筆原始結果。

本輪從 `65c7f71423349c0529b14c843e54ba6ed1b90e9c` 執行 `git fetch origin` 及 `git merge --ff-only origin/dev`，基準為 `cc65d9ce6be134159b83718cfbc42700289e25aa`。`git merge-base --is-ancestor 9257d9f46fd77009bd569622f3ae65538aed47e3 origin/dev` 退出 0，包含 #4175。程式與[邊界測試](vitest-identity-boundary.test.mjs)版為 `fc6f305a3b811e0f194c7c52dfb0194432352eef`。本工作樹的 `ev` 保存基準證據、各版短 SHA 目錄及 `exit.log`。

```sh
ci=tests/e2e/voice-audio/ci
ev=.local/VOICE-E2E-CI-001-DEV-14
timeout 15s node "$ev/probe.mjs"
timeout 30s node --import "./$ev/baseline-loader.mjs" --test "$ci/vitest-identity-boundary.test.mjs"
timeout 30s node --test "$ci/vitest-identity-boundary.test.mjs"
timeout 60s node --test "$ci"/{vitest-identity-boundary,python-*,node-path-identity,offline-results,offline-receipt,discovery,discovery-paths}.test.mjs
timeout 90s node --test "$ci"/*.test.mjs
```

| 驗收項             | 重現與結果                                                                                                                                                                | 證據及限制                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 改名後仍得分       | 一檔預收 A 的 `["one"]`，回報原名 passed 及 `["two"]` skipped。`verifyOfflineReport` 前後都拒絕，應跑 1，實跑與通過從各 1 降為各 0，保留 `test_not_passed` 和意外列診斷。 | 探針前後退出 0，見 `baseline.json`、`fc6f305a3/probe.json`。                                                                                              |
| 順序、狀態及第三筆 | 正逆序加入 passed、skipped 或 failed 的改名列，或先報兩個新標題再報原名，該 ID 均不計分。`verifyOfflineReceipt` 與報告的結果一致。                                        | 只模擬預收與報告輸入，使用實際收據位元組及摘要。第二條命令只載入基準的 discovery，2 過 5 敗、退出 1，見 `baseline-final.tap`。修正後 `boundary.tap` 7/7。 |
| 完整標題及獨立案例 | 單獨漏掉 suite、合併分段或改葉名皆缺原案。同名不同 ID、跨檔同 ID 合計 3/3，再加入一筆改名重複列仍保留另兩案。                                                             | 邊界測試檢查缺案、各狀態計數、診斷及收據原列。                                                                                                            |
| 既有身分與整體回歸 | Node 22.23.2 巢狀與同名案例、Vitest 4.1.4 參數案、Python 3.12.3 單元素 ID 及舊分段拒絕均通過。                                                                            | `scoped.tap` 110/110、`ci.tap` 166/166。修正版三組測試均退出 0，失敗、取消、略過和 todo 各 0。                                                            |

最終 SHA 及重跑證據見本卡 handoff。Codex2 同版獨審及必要 CI 通過並合併 dev 後，母卡 `VOICE-E2E-CI-001` 從 [COMPOSE 接線](#compose-接線) 的 `verifyOfflineReport` 與 [verifyOfflineReceipt](offline-receipt.md) 接回 D1。本輪未啟動服務、修改 workflow 或代行母卡外部驗收。

## VOICE-E2E-CI-001-DEV-15 離線報告與收據補齊 todo 分項

[discovery.mjs](discovery.mjs) 的 `verifyOfflineReport` 已在正式 `totals` 計分迴圈補上 `todo: 0` 與 `if (status === "todo") totals.todo++`，移除已知 `todo` 被忽略的缺口。[offline-receipt.mjs](offline-receipt.mjs) 既有 `...result` 展開直接沿用同一份結果，不建立第二套計數器。`executed` 仍只計唯一匹配的 `passed` 與 `failed`，`row.status !== "passed"` 仍標記 `test_not_passed`，未知狀態維持拒絕且不折入 `todo` 或 `skipped`。既有完整物件斷言與邊界測試已同步更新：[discovery.test.mjs](discovery.test.mjs)、[vitest-identity-boundary.test.mjs](vitest-identity-boundary.test.mjs)、[offline-receipt.test.mjs](offline-receipt.test.mjs)，並新增跨執行器回歸 [todo-accounting.test.mjs](todo-accounting.test.mjs)。

基準為 fetch 後的 `origin/dev` `a16316f1ea3149898feb359a96a7edc73d48cd65`，`git merge-base --is-ancestor 1777c627fd81330fd0e86a192110528c3b4a27fd origin/dev` 退出 0，確認包含 #4180。程式與測試 anchor 版為 `386369677f1f2cb30d21d4d4778c01af4996157e`。本工作樹機器證據在下列 `ev` 目錄，修正版按 SHA 前九碼分目錄，命令退出碼見 `exit.log`。

```sh
ci=tests/e2e/voice-audio/ci
ev=.local/VOICE-E2E-CI-001-DEV-15
timeout 15s node "$ev/probe.mjs"
timeout 12s node --check "$ci/discovery.mjs" "$ci/discovery.test.mjs" "$ci/vitest-identity-boundary.test.mjs" "$ci/offline-receipt.test.mjs" "$ci/todo-accounting.test.mjs"
timeout 30s node --test "$ci/todo-accounting.test.mjs"
timeout 60s node --test "$ci"/{todo-accounting,discovery,discovery-paths,vitest-identity-boundary,offline-receipt,offline-results,node-path-identity,python-*}.test.mjs
timeout 90s node --test "$ci"/*.test.mjs
timeout 20s pnpm exec prettier --check "$ci"
```

| 驗收項 / 觸發情境                      | 原始碼依據與修改位置                                                                                                                                            | 舊版重現 → 修正版結果                                                                                                                                                                                                                                                                                                                                                                  | 命令、退出碼、版本與證據位置                                                                                                          | 未驗項與具體限制                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 單案 `todo` 分項缺失與不計分語意       | `discovery.mjs` `verifyOfflineReport`；`discovery.test.mjs`、`offline-receipt.test.mjs` 完整斷言與 `node todo` 狀態斷言                                         | 基準 `baseline.json` 兩個入口 `reportHasTodoKey=false`、`receiptHasTodoKey=false`；修正後均為 `expected=1`、`todo=1`、`executed=0`、`passed=0`、`skipped=0`、`notFound=0`、`offlinePassed=false`                                                                                                                                                                                       | `probe.mjs` 前後均退出 0，`baseline.json`、`386369677/probe.json`；`todo-accounting.test.mjs` 基準 0 過 8 敗退出 1、修正後 8/8 退出 0 | 只驗證規範化與映射邊界，未啟動真實服務           |
| 三種執行器既有映射一致性               | `offline-results.mjs`（未改）之 Node `data.todo`、Vitest `options.mode === "todo"`、Python `expectedFailures` → `encodeOfflineReceipt` / `verifyOfflineReceipt` | 基準三者皆缺 `todo` 鍵；修正後單獨與合併（`todo=3`、`expected=3`、`executed=0`、`passed=0`、`skipped=0`、`notFound=0`、`offlinePassed=false`）在報告與收據一致，並保留原生 `testId` 與單元素 Python ID                                                                                                                                                                                 | `386369677/probe.json`、`386369677/todo-accounting.tap`（第 2、3 案），退出 0                                                         | 本輪使用正式收集/映射函式的邊界樣本，未跑 hosted |
| 混合結果、未知狀態與 no-skip 語意      | `todo-accounting.test.mjs` 第 4、5 案；`discovery.test.mjs` 狀態迴圈；`offline-receipt.test.mjs`                                                                | 9 案混合（Node pass/skip/todo、Vitest pass/todo/pending、Python fail/expectedFailure/缺席，`missingModules: ["SCENARIO"]`）逐案核對 `expected=9`、`executed=3`、`passed=2`、`failed=1`、`skipped=1`、`todo=3`、`cancelled=1`、`notFound=1` 並保留 8 筆 `observed.tests` 與缺案診斷；未知狀態 `TODO`/`skip`/`expected_failure`/`not_run`/`unknown` 維持拒絕且不折入 `todo` 或 `skipped` | `386369677/todo-accounting.tap`、`386369677/ci.tap`，退出 0                                                                           | —                                                |
| 重複身分、改名重複、錯誤候選與錯誤計畫 | `discovery.mjs` `reconcile` 與 `matchesPlan`；`vitest-identity-boundary.test.mjs` 補 `todo`；`todo-accounting.test.mjs` 第 6–8 案                               | 三執行器精確重複及 Vitest 同檔同 ID 改名重複（含三筆出現）涉及 `todo` 時，該 ID 歸零不計任何分類分數，另案獨立保留；錯 `candidateSha` 與錯 `planSha256` 整份 `executed/passed/failed/skipped/todo/cancelled` 皆為 0、`notFound=3` 並保留原始 `observed` 列                                                                                                                             | `386369677/todo-accounting.tap`、`386369677/scoped.tap`，退出 0                                                                       | —                                                |
| 限時離線回歸與格式檢查                 | 本任務 6 個 `write_scopes` 檔案；未改 `offline-receipt.mjs`、`offline-receipt.md` 或共用 workflow                                                               | 基準 `todo-accounting.test.mjs` 0/8 退出 1；修正後 `todo-accounting` 8/8、指定回歸 119/119、`ci/*.test.mjs` 175/175（皆 fail/cancelled/skipped/todo=0）、語法與 prettier 檢查全過                                                                                                                                                                                                      | Node v22.23.2、Python 3.12.3；`386369677/{todo-accounting,scoped,ci}.tap`、`exit.log`（均退出 0）                                     | 完整 PR CI、Codex2 同 SHA 獨審與 dev 合併待完成  |

最終候選 SHA 及同版重跑證據見本卡 handoff。Codex2 同版獨審及必要 CI 通過並合併 dev 後，母卡 `VOICE-E2E-CI-001` 從 [COMPOSE 接線](#compose-接線) 的 `verifyOfflineReport` 與 [verifyOfflineReceipt](offline-receipt.md) 接回 D1。本輪未啟動服務、未執行 hosted、未修改共用 workflow 或母卡。

## VOICE-E2E-CI-001-DEV-16 離線候選 SHA

[buildOfflinePlan](discovery.mjs) 先以 `commitSha` 檢查格式，再拒絕全零候選。`verifyOfflineReport` 會用快照重建計畫，因此兩個入口遇到全零計畫都會在計分前拋出 `EvidenceError`（`selection.candidateSha: zero_candidate_sha`）。若計畫有效，只有報告的 SHA 不同（含全零），則保留 `candidate_mismatch` 與原分母，整份報告不給分。格式及非零檢查無法證明實際 checkout，仍須由 [verifyOfflineReceipt](offline-receipt.mjs) 核對控制端候選、checkout、執行器版本及收據原始位元組。

執行 `git fetch origin` 及 `git merge --ff-only origin/dev` 後，基準為 `811dca6ecd37533557144553f301d3d7683f1998`，程式與[測試](offline-candidate-sha.test.mjs)版為 `af5d60124b4d04b0fd041a58459df408553b5770`。以 `discovery.test.mjs` 的一案模擬預收和報告輸入，整批、檔案及案例均報 `passed`。計畫、摘要與核對均呼叫正式函式。Node v22.23.2 的結果存於本工作樹下的 `ev`，各修正版依 SHA 前九碼分目錄，命令與退出碼見 `exit.log`。

```sh
ci=tests/e2e/voice-audio/ci
ev=.local/VOICE-E2E-CI-001-DEV-16
timeout 15s node "$ev/probe.mjs"
timeout 20s node --test "$ci/offline-candidate-sha.test.mjs"
timeout 60s node --test "$ci"/{discovery,offline-receipt,todo-accounting}.test.mjs
timeout 90s node --test "$ci"/*.test.mjs
timeout 12s node --check "$ci/discovery.mjs"
timeout 12s node --check "$ci/offline-candidate-sha.test.mjs"
timeout 20s pnpm exec prettier --check "$ci"
```

| 驗收項                        | 基準與修正結果                                                                                                                   | 證據與限制                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 全零候選建計畫                | 原可取得計畫及摘要，修正後 `buildOfflinePlan` 拋出 `zero_candidate_sha`。                                                        | `baseline.json`、`af5d60124/probe.json`，探針均退出 0。                                                |
| 重算摘要的全零快照            | 另從有效計畫改寫候選，使用 `manifestSha256` 重算並同步報告。原本 `offlinePassed=true` 且通過 1/1，修正後重建計畫時拋出相同錯誤。 | 前兩案原先均未拋錯，`baseline.tap` 共 2 過 2 敗，退出 1。修正後 `af5d60124/boundary.tap` 4/4，退出 0。 |
| 有效候選與錯版報告            | 39 個零接 `a` 通過 1/1。保持計畫摘要，報告改為 40 個 `b` 或全零，均列缺檔及缺案，應跑 1、實跑及通過均 0。                        | 同一測試第 3、4 案前後均通過。固定 SHA 為測試輸入。                                                    |
| 收據來源、todo 計數與整體回歸 | 指定回歸 38/38，ci 目錄 179/179，失敗、取消、略過、todo 各 0。兩檔語法及目錄格式檢查通過。                                       | `af5d60124/{scoped.tap,ci.tap,*.log}`，均退出 0。                                                      |

最終候選與重跑證據見本卡 handoff。Gemini 同版獨審、完整 CI 及 dev 合併由候選流程追蹤。母卡 `VOICE-E2E-CI-001` 從 [COMPOSE 接線](#compose-接線) 的計畫與報告驗證及[收據核對](offline-receipt.md)接回 D1。未改共用 workflow 或母卡候選，未啟動服務或代行外部驗收。

## VOICE-E2E-CI-001-DEV-21 離線回歸的單一入口

原卡 `VOICE-E2E-CI-001` 保留相依、交付及外部驗收，本卡未改原卡或其候選。基準為 `origin/dev` 的 `3f6b4bbde3c75512a4de0c85ac0751efa02c8271`。當時 `discoverOfflineFiles` 與 `encodeOfflineReceipt` 的呼叫端只有 `ci/` 內的測試與文件，沒有同類入口。用法見 [COMPOSE 接線](#compose-接線)。

```sh
ci=tests/e2e/voice-audio/ci
timeout 120s node --test "$ci/run-offline.test.mjs"
timeout 60s node --test "$ci/hosted-plan.test.mjs"
timeout 400s node --test "$ci"/*.test.mjs
timeout 45s pnpm exec eslint --max-warnings=0 "$ci"/{run-offline,offline-collector,run-offline.test,hosted-plan.test}.mjs
timeout 40s pnpm exec prettier --check "$ci"
timeout 25s pnpm exec prettier --parser yaml --check "$ci/hosted-workflow.yml.example"
```

候選 `299fe396f5a51eded8b2cd2012419381a580a2cc` 在本 VM 的獨立乾淨 checkout 完整實跑，已先以鎖定檔安裝並建置 API 的相依套件。Node 22.23.2、Vitest 4.1.4、Python 3.12.3，退出碼 0，全程約 6 分鐘。

| 檔案 | 應跑  | 實跑  | 通過  | 失敗 | 略過 | todo | 取消 | 未發現 |
| ---- | ----- | ----- | ----- | ---- | ---- | ---- | ---- | ------ |
| 108  | 3,644 | 3,644 | 3,644 | 0    | 0    | 0    | 0    | 0      |

應跑案例為 Node 3,144、Vitest 403、Python 97。計畫摘要 `5db2758c59b4f507e9ce76eb1b7135216fd1443ae8be870a1b095dc0859845ca`，收據摘要 `8ea834d6d6af5ea757641cc6bcf471ebec9d33f9f854b6df662792f1b0f37569`。該次傳入的缺件是當時的五個模組，現況見[缺件模組](#缺件模組)。之後的提交在摘要加列計畫外案例的名稱、讓收集階段指出 Vitest 漏掉的檔名並補上漏檔負例、合併 `origin/dev` 的 `bc170a1471af90278e127ab177b41f68952c4ab1`，並補上本節。合併後清單增為 109 檔、3,959 案，增加的都是 Node 案例。最終候選另跑一次完整清單，結果見本卡 handoff，證據在工作樹 `.local/VOICE-E2E-CI-001-DEV-21/<短 SHA>/`。

| 驗收項           | 依據與修改位置                                                                           | 驗證結果                                                                                                                                                                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 單一命令完成全程 | `runOffline`，沿用 discovery、offline-results、offline-receipt 的既有函式                | 小型樣本三種執行器 10/10 通過，退出 0，收據與計畫摘要一致                                                                                                                                                                                                     |
| 收集與實跑分開   | `collectOfflineTests`、`executeOfflineTests`                                             | 樣本的案例本體各只執行一次，計畫檔早於第一個執行器。第二次載入時少登錄或改名的案例仍列為未發現，分母不變                                                                                                                                                      |
| 各類負例         | [run-offline.test.mjs](run-offline.test.mjs)                                             | 空集合、無案例的檔案、收集時漏檔、實跑時漏檔、無法載入或提早退出的檔案、漏案、略過、todo、失敗、取消、收集逾時、實跑逾時、測試程序中途退出、執行器異常退出、命令被取消，共 15 個情境均退出 1 並留下 `summary.json` 與日誌。略過、todo、失敗三種執行器各有一例 |
| 來源不符即拒絕   | `measureRevision`、`measureSources`                                                      | 已修改、未追蹤、被 `skip-worktree` 隱藏的檔案，候選不符或格式不符，元件目錄不存在、未受版控、有修改或停在前一版，以及實跑改動原始碼，全部拒絕。除最後一項外都在收集前就停止。缺參數由 `parseRequest` 拒絕                                                     |
| 工作流提案       | [hosted-workflow.yml.example](hosted-workflow.yml.example)、[測試](hosted-plan.test.mjs) | 以 `bash -e` 執行 `offline` 的指令，參數可被入口解析且退出碼原樣傳回。`postgis`、`media`、`d2` 的每一步仍只有 `exit 1`                                                                                                                                        |

完整清單第一次跑到最後時（`6603ca157c1d048f838ce186a6ee45547f1c311c`，3,642 案）有 14 案略過、1 案失敗，入口以退出碼 1 擋下。兩者都是入口的執行條件與模組文件不同，不是模組缺陷，已在入口修正：

- [asterisk/runtime.test.mjs](../asterisk/runtime.test.mjs) 的回收案例需要 `--expose-gc`。這是 [asterisk](../asterisk/README.md) 與 [compose](../compose/README.md) 文件所列命令的一部分，現由 `executeNode` 帶入。
- [sip-ua-spike/test_spike.py](../sip-ua-spike/test_spike.py) 檢查 baresip 127 位元組的路徑上限。入口原本把 `TMPDIR` 換到較深的目錄，現改為沿用呼叫端的設定。

收集另有兩個既有檔案的特性須保留：[rtp/capture-window-validation.test.mjs](../rtp/capture-window-validation.test.mjs) 只在自己是主程式時登錄案例，[rtp/playback-cutoff.test.mjs](../rtp/playback-cutoff.test.mjs) 缺少 `--experimental-transform-types` 時會重新啟動自己並真的執行案例。因此收集器以 `--import` 預載登錄器，並直接帶上該旗標。

未驗範圍：未執行 hosted 工作流，未啟動 SIP、PBX、資料庫或付費服務，結果不計入 D2。納入 SCENARIO 後的完整重跑見 [DEV-22](#voice-e2e-ci-001-dev-22-納入情境測試的完整離線回歸)，正式 workflow 接線由 COMPOSE 負責。Claude2 同版獨審、必要 CI 與 dev 合併由候選流程追蹤。

## VOICE-E2E-CI-001-DEV-22 納入情境測試的完整離線回歸

原卡 `VOICE-E2E-CI-001` 保留相依、交付及外部驗收，本卡未改原卡或其候選。基準為 fetch 後的 `origin/dev` `1dee64222ec22f4bd20dff490223db727e297e99`，以 `git merge-base --is-ancestor` 確認包含 `2b9a67c094c4ba13cd6568bb14adf892f280917f`（SCENARIO）與 `5b5f1109a0211bfc105d89c4706d4a7ab5d313c2`（DEV-21）。完整清單在基準上一次全過，因此本卡只更新本文，沒有修改入口、收集器或測試。

在本 VM 重跑時，乾淨 checkout 須以鎖定的 worktree 建立。supervisor 的維護工作會移除閒置且未鎖定的 worktree。本輪第一次未鎖定，安裝途中 checkout 就被移除，鎖定後未再發生。用完請解鎖並移除。

```sh
sha=$(git rev-parse HEAD)
git worktree add --lock --detach /tmp/voice-offline "$sha" && cd /tmp/voice-offline
pnpm install --frozen-lockfile
pnpm --filter '@drts/api^...' run build
timeout 960s node tests/e2e/voice-audio/ci/run-offline.mjs \
  --candidate "$sha" \
  --worker-source apps/voice-media-worker \
  --api-source apps/api \
  --schema-source infra/migrations \
  --missing-modules ASTERISK,COMPOSE,FAULT \
  --out "$evidence/run"   # checkout 以外的新目錄
```

基準的結果如下，Node 22.23.2、Vitest 4.1.4、Python 3.12.3，退出碼 0，全程 5 分 32 秒。

| 檔案 | 應跑  | 實跑  | 通過  | 失敗 | 略過 | todo | 取消 | 未發現 |
| ---- | ----- | ----- | ----- | ---- | ---- | ---- | ---- | ------ |
| 114  | 4,155 | 4,155 | 4,155 | 0    | 0    | 0    | 0    | 0      |

應跑案例為 Node 3,638、Vitest 403、Python 114，其中 `scenario/` 11 檔 363 案。計畫摘要 `e654199dab8f185592ed207811545d6a5bec12a8547af2ad92344942316fb590`，收據摘要 `4b0fb2d4e0827c7d3583848326d9fc50c60bcd426d9c1944935803d5cfe44b7d`。提交本文會改變 SHA，因此最終候選另跑一次完整清單，數字與收據摘要見本卡 handoff。證據在主 repo 的 `.local/VOICE-E2E-CI-001-DEV-22/<短 SHA>/`。

| 驗收項               | 核對方式                                                                                                             | 基準結果                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 選案分母             | `denominator.mjs` 只用 `git ls-files` 的 glob 取得 121 檔，扣除 6 個 `*.node.test.ts` 包裝與 1 個 `*.hosted.test.ts` | 114 檔，與 `discoverOfflineFiles` 及 `plan.json` 逐檔相同                                                                              |
| 五項 SHA 與收據      | `recheck.mjs` 讀取 `receipt.json` 原始位元組，再交 `verifyOfflineReceipt` 核對                                       | checkout、worker、api、schema 在 pins、收據、摘要三處都等於候選，`offlinePassed` 為 true                                               |
| 漏一檔               | 從收據移除 `scenario/call-source.test.mjs`，重新編碼並計算摘要                                                       | 拒絕，`missing_file`、`missing_test`，應跑維持 4,155，未發現 32                                                                        |
| 略過一案             | 將一案改為 `skipped`，重新編碼並計算摘要                                                                             | 拒絕，`test_not_passed`，略過 1、通過 4,154                                                                                            |
| 更換候選 SHA         | 依序為收據只換候選、收據五項全換、控制端只換候選、控制端五項全換，另以前一個 commit 執行入口                         | 依序為整份 0 分、`checkout_mismatch`、`candidate_mismatch`、`digest_mismatch`。入口在收集前以 `checkoutSha: candidate_mismatch` 退出 1 |
| 沿用舊摘要的改動收據 | 改動位元組但保留原摘要                                                                                               | 拋出 `artifact_digest_mismatch`                                                                                                        |
| 既有 ci 測試         | `node --test tests/e2e/voice-audio/ci/*.test.mjs`                                                                    | 260/260，失敗、取消、略過、todo 各 0                                                                                                   |
| 引用路徑             | `python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`                             | 首個候選 `d544a0108` 有 2 件：缺件表把 COMPOSE 尚未交付的兩個檔案寫成完整路徑，被視為引用不存在的檔案。改為既有目錄加檔名後 0 件       |

未驗範圍：只做限時離線檢查，未啟動 SIP、PBX、資料庫、服務、瀏覽器或 Docker，未執行 hosted 或付費呼叫，也未改 workflow。結果不計入 D2、真通話或 86 案通過數。合併後接回原卡 `VOICE-E2E-CI-001` 的 `offline_no_skip`。hosted 核准、預算與隱私仍由原卡等待具名回執。

## VOICE-E2E-CI-001-DEV-24 以最新 dev 核對語音離線缺件名單

原卡 `VOICE-E2E-CI-001` 保留原交付與外部驗收，本卡未改原卡或其候選，不代行外部操作。基準為 fetch 後的 `origin/dev` `79e61b748706568d598eb2fedae52027b999a404`，`git merge-base --is-ancestor` 確認包含 `23d2086ec24f8a146c053698a55af7f5ddabd4d9`（VOICE-E2E-CI-001-DEV-23）、`b6099bd16994ad03574ced200eb0832e48697bf6`（VOICE-E2E-COMPOSE-001-DEV-23）、`970bc77e73183c6284a512f171100bbebb366b3f`（VOICE-E2E-FAULT-001-DEV-13）與 `7cee5ce5fc81bc3aaabd400e916ddab3374328b9`（VOICE-E2E-ASTERISK-001）。

修改前在基準執行 `tests/e2e/voice-audio/ci/hosted-plan.test.mjs`：退出碼 1，23 案、22 過、1 敗（敗在 `FAULT: required files exist but still listed missing`），原始輸出存於主 repo `.local/VOICE-E2E-CI-001-DEV-24/baseline-79e61b748-hosted-plan.txt`（sha256 `373ca52bdbfad4665965a6d8c197b5a42f4ba9ccd64d7b9babda3fa4f7e9f343`）。前一位 owner 的退回候選 `82a67feab`（基準 `b19350095`，輸出 sha256 `f28254fd00e805f9663733489d297212b7e030641bb93b2e556ac7772d0efddd`）亦保留於同目錄，未覆寫。

| 模組     | 缺件 | dev 上的檔案依據                                                                                                                                                                                                                                           |
| -------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ASTERISK | 否   | `tests/e2e/voice-audio/asterisk/isolated/run.mjs`、`run-isolated.sh`、`build-pbx.sh`、`ua.py`、`verify_pbx.py`（#4409，`7cee5ce5f`）                                                                                                                       |
| COMPOSE  | 是   | `tests/e2e/voice-audio/run.mjs` 存在；`b6099bd16`（#4519，DEV-23）已交付 `compose/api-db-stage.mjs` 與 `compose/asterisk-stage.mjs`，但尚未接進 `run.mjs` 的 `stageFactories`（仍為空、`driveCall` 未設）；`.github/workflows/` 沒有 `voice-audio-e2e.yml` |
| FAULT    | 是   | `faults/fault-scenario-source.mjs`（DEV-11）、`faults/fault-postgres-store.mjs`（DEV-12，不計 `createOfflineFaultStore`）、`faults/fault-boundaries.mjs`（`970bc77e7`，DEV-13）；工廠在 dev 上測試外無呼叫端，仍缺多數控制函式與 API-DB 獨立觀測           |
| RTP      | 否   | `tests/e2e/voice-audio/rtp/run-isolated.sh`（#4400，`57af68074`）                                                                                                                                                                                          |
| SCENARIO | 否   | `tests/e2e/voice-audio/scenario/call-source.mjs`（#4396、#4422 及 DEV-13 `1c974efd5`）                                                                                                                                                                     |

缺件名單維持 `COMPOSE,FAULT`，README 命令範例、缺件表與 `hosted-workflow.yml.example` 的 `MISSING_MODULES` 三處完全一致。依 `Claude2` 對 `82a67feab` 的退修意見，修嚴 `hosted-plan.test.mjs`：

- `actualInputs` 的 `faultCallers` 排除工廠本體 `faults/fault-boundaries.mjs`，`wiresFault` 加認 `createFaultBoundaries` 匯入，待非測試程式接線時才算 FAULT 交付。
- 移除 `if (sample && sample !== proposal)` 的 `sample &&` 條件，範例缺席時亦回報 `(missing)` 並失敗。
- 補齊 3 項回歸測試：`createFaultBoundaries` 匯入計為交付、README 缺件表與提案不同失敗、README 命令範例與提案不同或缺席失敗；修正後 `hosted-plan.test.mjs` 為 26/26（失敗、取消、略過、todo 各 0）。

### 反例實測（`38725ad27`，鎖定乾淨 worktree）

原始輸出存於主 repo `.local/VOICE-E2E-CI-001-DEV-24/counterexamples-38725ad27.txt`（sha256 `a77c7c4175ae64b5a4697c4beb0fea9cb5624582eb281238c033955d8c0593f8`）：

| 反例               | 變更                                            | 退出碼 | 通過／失敗 | 失敗摘要                                                                                                                                                                                 |
| ------------------ | ----------------------------------------------- | ------ | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sample-only`      | 僅改 README 第 18 行範例為 `COMPOSE`            | 1      | 25／1      | 第 13 案：`README sample COMPOSE differs from workflow COMPOSE,FAULT`                                                                                                                    |
| `sample-absent`    | 刪除 README 第 18 行範例                        | 1      | 25／1      | 第 13 案：`README sample ASTERISK,COMPOSE,FAULT differs from workflow COMPOSE,FAULT`（改命中 DEV-22 歷史範例）；單一範例缺席由第 26 案驗證回報 `(missing)` 失敗                          |
| `table-only`       | 僅改 README 缺件表 FAULT 列為 `否`              | 1      | 25／1      | 第 13 案：`workflow COMPOSE,FAULT differs from README table COMPOSE`                                                                                                                     |
| `workflow-only`    | 僅改 `hosted-workflow.yml.example` 為 `COMPOSE` | 1      | 25／1      | 第 13 案：`workflow COMPOSE differs from README table COMPOSE,FAULT`、`README sample COMPOSE,FAULT differs from workflow COMPOSE`、`FAULT: required files absent but not listed missing` |
| `sample-guard-off` | 將 `if (sample !== proposal)` 改為 `if (false)` | 1      | 25／1      | 第 26 案：`a README sample that differs from the proposal, or is absent, fails`                                                                                                          |

完整離線清單於鎖定乾淨 worktree 以 `--missing-modules COMPOSE,FAULT` 對最終候選實跑；檔案數、應跑／實跑／通過數、失敗／略過／todo／取消／未發現、計畫摘要與收據摘要記於最終候選 handoff 與 `.local/VOICE-E2E-CI-001-DEV-24/<短 SHA>/`。

未驗範圍：只做離線檢查，未啟動 SIP、PBX、資料庫、服務、瀏覽器或 Docker，未執行 hosted 或付費呼叫，未接正式 workflow，結果不計入 D2 或 86 案。合併後將完整 SHA、收據摘要與名單交回 `VOICE-E2E-CI-001`。

## VOICE-E2E-CI-001-DEV-25 納入 COMPOSE DEV-24 與 FAULT DEV-14 後重核缺件名單

原卡 `VOICE-E2E-CI-001` 保留原交付與外部驗收，本卡未改原卡或其候選。接續 `VOICE-E2E-CI-001-DEV-24`（`d4875ae9a84f9ee6dcdbd380a9b432cf6b1a372c`）。基準為 fetch 後的 `origin/dev` `5b825772457af952966444ccd6e8f0d0adc8b8a8`，`git merge-base --is-ancestor` 確認包含該提交本身（FAULT DEV-14）與 `7698e9ef8695ad68fe9c096a09bc6996d08bbf68`（COMPOSE DEV-24）。

**結論：缺件名單維持 `COMPOSE,FAULT`。** 兩張子卡交付了新模組，但 dev 上只有測試呼叫它們。逐項依據與尚缺內容見[缺件模組](#缺件模組)。命令範例、缺件表與 [hosted-workflow.yml.example](hosted-workflow.yml.example) 的 `MISSING_MODULES` 三處相同，名單不變。該檔只把 `--run-timeout-seconds` 由 420 改為 600，理由見[退修](#dev-25-退修)。

上一節保留為歷史紀錄，下列內容已被取代：

| DEV-24 的記載                              | 現況                                                             |
| ------------------------------------------ | ---------------------------------------------------------------- |
| 核對基準 `79e61b748`                       | `5b8257724`                                                      |
| 修改前基準 23 案、1 案失敗                 | 本卡基準 26 案全過，因為 DEV-24 的修正已合併                     |
| COMPOSE 只有 `api_db` 與 `asterisk` 兩階段 | 加上 `worker` 階段。仍缺 `provider` 階段、通話驅動、接線與工作流 |
| FAULT 的三種 RTP 控制函式未交付            | 已交付函式，仍缺埠號查詢、命令執行方式與入口接線。其他缺項不變   |
| SCENARIO 只列執行程式                      | 補上四項已合併的產品修正，以及尚缺的套件釘選值與正式席位實撥     |

| 核對項                      | 方式                                                                                   | 結果                                                                                                                                                                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 修改前基準                  | `node --test tests/e2e/voice-audio/ci/hosted-plan.test.mjs`，Node 22.23.2              | 退出碼 0，26 案通過 26，失敗、取消、略過、todo 各 0，沒有失敗案名                                                                                                                                                                |
| COMPOSE 接線                | 讀 `run.mjs` 的 `wiring`，搜尋三個階段工廠的呼叫端，搜尋工作流中的 `run.mjs`           | `stageFactories: {}`、`driveCall: undefined`。工廠只有 `compose/` 的測試呼叫。沒有任何工作流提到 `run.mjs` 或 `run-offline.mjs`，`voice-sip-llm-sim.yml` 只執行 `sip-to-llm-sim/`                                                |
| FAULT 接線                  | 搜尋 `createRtpFaultControls`、`createFaultBoundaries`、`executeFault` 的呼叫端        | `faults/` 內的定義與測試之外沒有呼叫端。`api-db/fixture.hosted.test.ts` 也是測試                                                                                                                                                 |
| DEV-14 新檔是否誤判為已接線 | 以 `hosted-plan.test.mjs` 原文的 `wiresFault` 逐檔判定 `voice-audio/` 的 83 個非測試檔 | 只命中原本就排除的 `faults/fault-boundaries.mjs`。`fault-rtp-controls.mjs` 不命中：它把故障名稱對應到設定物件而非函式，只匯入 `FaultExecutionCancelled`。因此判定規則與測試都不需修改，匯入 `createFaultBoundaries` 的正例仍通過 |

原始輸出在主 repo 的 `.local/voice-e2e-ci-001-dev-25/`：

| 檔案                           | sha256                                                             |
| ------------------------------ | ------------------------------------------------------------------ |
| `baseline-hosted-plan.raw.txt` | `ba1b17001df1f79fb3e4a05a4d8348abbc27fc445934ce8b8f815ed9162611fc` |
| `fault-rule-probe.json`        | `743937ad6d04cf46db96fe91db7810ffb2a475dbaf8b1d8f25a65cd870d26528` |
| `scenario-package-gates.txt`   | `66e9e5ebdb6684364c41bb69e20e86e07ccfe87c28e5b4fe941fae80cb5ba8a1` |

完整離線清單在鎖定的乾淨 worktree，以 `--missing-modules COMPOSE,FAULT` 對最終候選執行。提交本文會改變 SHA，因此候選 SHA、各項案例數、計畫與收據摘要記在本卡 handoff，證據在同目錄的 `<短 SHA>/`。

未驗範圍：只做限時離線測試與檔案檢查，未啟動 SIP、PBX、資料庫、服務、瀏覽器或付費供應端，也未建立 workflow。結果不計入 D2 或 86 案。合併後把完整 SHA、案例數與收據摘要交回 `VOICE-E2E-CI-001`。原卡仍等 `VOICE-E2E-SCENARIO-001` 完成，hosted 核准、預算與隱私另需具名回執，不能以本次離線結果代替。

### DEV-25 退修

Claude2 退回候選 `cefa78597397548476d3049d8ec00d039d49aef2`，必修一項、選做一項，兩項都已修改。

| 項目                                                        | 重現                                                                                                                                                                                                                                                                              | 修改                                                                                               |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 必修：SCENARIO 列誤寫 44 模組套件「可沿用」，漏了預檢釘選值 | 依 `scenario/run-isolated.sh` 的順序，對兩個套件各跑預檢與設定產生。44 模組套件（`892cda83…`）在預檢以 `PBX package archive size mismatch` 退出 1。41 模組套件（`77a9f65f…`）通過預檢，在 `apply-config.mjs` 以 `Unexpected autoload module set` 退出 1。目前兩個套件都到不了撥號 | 刪除「可沿用」，把釘選值列入尚缺，並分開寫 ASTERISK 的四個案例與另一次撥接診斷                     |
| 選做：工作流提案的實跑時限不足                              | 候選 `cefa78597` 的三個執行器共 523 秒（Python 56、Vitest 20、Node 447），超過提案的 420 秒                                                                                                                                                                                       | 改為 600 秒，與入口預設相同。加上收集的 180 秒共 780 秒，低於工作的 15 分鐘，安裝與建置只剩 120 秒 |

## VOICE-E2E-CI-001 原卡收尾

缺口在 `origin/dev` 的 `cbb92f555a65f07bce0c8317a2749751cd727dda` 上找出，分支已再合併 `af8964306cc6fb45abfbc12aaa0beb2f32d4f486`，其間語音測試目錄沒有變動。三張依賴卡 EVIDENCE、SCENARIO、API-DB 都已完成。五項版本的缺漏、空值與跨版檢查沿用 DEV-18 至 DEV-20，沒有重做。較早各節是歷史紀錄，與本節不同時以本節為準。

### 本卡找到的缺口

| 缺口                           | 重現                                                                                                                                                                                                                      | 修改                                                                                                                                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 不同候選的收據可以拼成一組通過 | `56cebb4ac` 的完整離線收據（4469/4469）與 `8c0401c9b` 的 hosted PostGIS 收據各自通過。離線判決沒有候選欄位，`ci/` 也沒有函式比對兩者                                                                                      | 新增 [verifyCandidateReceipts](candidate-receipts.mjs)。同一組資料改為任一候選都不通過，另一份收據列為 `candidate_mismatch`。[回歸測試](diagnostic-component-revisions.test.mjs)逐欄換成單獨能通過的別版收據，三欄都拒絕 |
| 缺件表停在 DEV-14              | COMPOSE DEV-25、FAULT DEV-15、SCENARIO DEV-14 與原卡驗收都晚於舊表                                                                                                                                                        | 更新[缺件模組](#缺件模組)。名單維持 `COMPOSE,FAULT`                                                                                                                                                                      |
| 可用 ref 的紀錄過期            | 12/15 記載 main 沒有 `voice-audio-d1` 與兩個語音工作流，現在都有                                                                                                                                                          | 更新 [hosted-plan.md](hosted-plan.md#基線與可用-ref)                                                                                                                                                                     |
| 完整清單在 dev 不通過          | 候選 `20d0b8f4a` 的 4,557 案全數通過，另多出 149 個計畫外案例，入口以 `unexpected_test` 拒絕。全部來自 [resource-readback.test.mjs](../compose/resource-readback.test.mjs)（COMPOSE DEV-25）在案例本體內呼叫的 `t.test()` | 該檔改用 `describe` 與 `it`，斷言不變，收集與實跑由 25 對 174 變成 170 對 170。入口的檢查沒有放寬                                                                                                                        |
| 完整清單跑不進 600 秒          | 同一次實跑共 672 秒（Python 59、Vitest 32、Node 581），超過入口與工作流提案的時限。`run()` 預設一次只跑一個檔案                                                                                                           | Node 階段同時執行 4 個檔案，時限不變。[回歸測試](run-offline.test.mjs)要求四個檔案互相等到對方，同時 1 檔或 3 檔都會失敗                                                                                                 |
| 高負載時本模組兩案誤判失敗     | 開發 VM 負載 46 時，一案只給子程序 600 毫秒、另一案只給三個執行器 4 秒，時限在檔案開始執行前就到，沒有事件可核對                                                                                                          | [node-terminal-accounting.test.mjs](node-terminal-accounting.test.mjs) 與 [run-offline.test.mjs](run-offline.test.mjs) 先確認檔案已執行到停住的位置，否則換更長的時限重跑。斷言不變，時限故意設得太短時仍會重試並通過    |

### 用真實資料核對三個函式

過去這三個函式中，PostGIS 與媒體只用合成資料測過。

| 收據    | 真實來源                                                                                                                                             | 結果                                                                                      |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| PostGIS | `ci.yml` 在 GitHub 執行的兩份上傳：run `51647958031`（`56cebb4ac`）與 `51683159502`（`8c0401c9b`），PostgreSQL 16.4、PostGIS 3.4.3、149 筆 migration | 兩份都通過。換候選、整份改標成別的候選、換 attempt 都拒絕                                 |
| 媒體    | 開發 VM 隔離容器內的實際 PBX 通話，候選 `670ce2eaee25ae720fc2a1479876405e05413323`，雙向 132 包與停用返回各一通                                      | 成對通過。重建的兩個 WAV 與該次執行的 Python 重建逐位元組相同。對調方向、只給一半都不通過 |

這兩項只證明函式讀得懂真實格式並核對內容。來源沒有量測 worker、API、schema 版本，核對時由探針填入，因此不算任何候選的驗收。

### 媒體收據的套件缺口

目前 dev 沒有任何 PBX 套件能產生新候選的媒體收據。模組清單在 #4419、#4462、#4549 由 41 增為 45，下列三處仍釘選 41 模組套件：[rtp/run-isolated.sh](../rtp/run-isolated.sh)、[sip-ua-spike/](../sip-ua-spike/verify_capture.py) 的 `verify_capture.py` 與 `run-hosted.sh`、[no-return-evidence.mjs](../sip-ua-preflight/no-return-evidence.mjs)。

| 套件                | SPIKE 預檢                      | RTP 釘選值 | [apply-config.mjs](../sip-ua-preflight/apply-config.mjs) | 現行鎖檔 |
| ------------------- | ------------------------------- | ---------- | -------------------------------------------------------- | -------- |
| 41 模組 `77a9f65f…` | 通過                            | 相符       | 退出 1，`Unexpected autoload module set`                 | 拒絕     |
| 45 模組 `778615da…` | 退出 1，`archive size mismatch` | 不符       | 通過                                                     | 通過     |

SCENARIO 有過同樣的問題，DEV-14 改用 [verify_pbx.py](../asterisk/isolated/verify_pbx.py) 後解決。這三處都不在本卡的寫入範圍，交 Supervisor 安排原負責人處理。修好前，`verifyCandidateReceipts` 的 `media` 維持 `not_found`。

### 驗收對照

| 驗收項                                            | 狀態                                   | 依據                                                                                                                                                      |
| ------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `offline_no_skip`                                 | 對最終候選跑完整清單，數字記在 handoff | `run-offline.mjs` 的 `summary.json`                                                                                                                       |
| `hosted_approval_budget_privacy` 的設計與拒絕檢查 | 完成                                   | [hosted-plan.md](hosted-plan.md)、`hosted-plan.test.mjs`、`upload-summary.test.mjs`                                                                       |
| `hosted_approval_budget_privacy` 的具名回執       | **沒有回執**                           | GitHub 環境 `voice-audio-d2` 不存在，因此沒有核准人。需要有權限的人建立環境、指定核准人，並核准費用上限。自動檢查已先確認環境清單，且缺核准時預檢一律拒絕 |
| `same_sha_review_ci_dev_merge`                    | 由候選流程記錄                         | Claude2 獨審、CI、dev 合併                                                                                                                                |

原始輸出在主 repo 的 `.local/voice-e2e-ci-001/`。沒有啟動 SIP、PBX、資料庫、服務或付費呼叫，也沒有建立 workflow。結果不計入 D2 或 86 案。
