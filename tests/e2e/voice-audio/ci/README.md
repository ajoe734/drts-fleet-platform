# 語音離線測試清單與逐案核對

`VOICE-E2E-CI-001-DEV` 以 `origin/dev` 的 `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d` 為基線。這三個函式只核對 D1 離線單元測試。正式案例仍由 [CASE-MAP](../case-map/README.md) 維護，[evidence v2](../evidence/README.md) 負責正式 bundle 驗證。即使離線全過，86 案、77 個 D2 義務及 smoke 均不新增驗收信用。

## COMPOSE 接線

由 COMPOSE 在同一候選的乾淨 checkout 取得完整檔案樹和**執行前**的收集結果，將快照保存在執行報告之外。下例的 `trackedFiles` 取自 `git ls-tree -r --name-only -z "$CANDIDATE_SHA" -- tests/e2e/voice-audio tests/fixtures/voice-audio-e2e`，以 NUL 分隔並移除末尾空項。使用完整 PR head SHA。

```js
import {
  discoverOfflineFiles,
  buildOfflinePlan,
  verifyOfflineReport,
} from "./ci/discovery.mjs";

const files = discoverOfflineFiles(trackedFiles);
const snapshot = buildOfflinePlan({
  candidateSha,
  files,
  tests: collectedTests,
  missingModules,
});

// 執行後才提供另一份獨立的 report。任何例外或 offlinePassed !== true 都要擋下。
const result = verifyOfflineReport(snapshot, report);
```

1. `discoverOfflineFiles` 取兩個根目錄下的 `*.test.mjs`、`*.test.ts` 與 `test_*.py`。排除專供 hosted 的 `*.hosted.test.*`。現有 `*.node.test.ts` 只包裝同名 `*.test.mjs`，計原始測試一次，缺原檔即拒絕。保留 [ci.yml](../../../../.github/workflows/ci.yml) 的 Python spike 專項與 isolated PostGIS D1 gate。後者的 `fixture.hosted.test.ts` 不能充當離線結果。
2. `collectedTests` 每列為 `{ file, namePath }`，`file` 是 repo 相對路徑，`namePath` 是逐層 suite 至測試葉名的非空字串陣列。Node 取註冊名稱，Python 取 `TestCase.id()` 的模組、類別與方法。Vitest 還須附 `testId: TestCase.id`，完整展開 `it.each` 並保留原生 ID。不可串接標題、依實跑順序重新編號、只取通過項或從報告回填計畫。每個選定檔案至少一案。空集合、重複、兩邊檔案集合不符、夾帶狀態的預期列都會拋錯。
3. `missingModules` 是 COMPOSE 依交付狀態提供的缺件名稱陣列，沒有缺件才給空陣列。本基線保留 ASTERISK、COMPOSE、FAULT、RTP、SCENARIO。未接入的模組不假造測試、不計為略過，也不豁免已選檔案。計畫排序後以 `manifestSha256` 固定候選、檔案、逐案識別、缺件、`loadCaseMap()` 的完整摘要及其 fixture 雜湊。回傳 `{ plan, planSha256 }`。控制端須獨立保存原始 pin，避免受測端同時替換計畫與報告。
4. `report` 必須含 `candidateSha`、`planSha256`、`status`、`files: [{ file, status }]`、`tests: [{ ...identity, status }]`。逐檔狀態取自實際套件或程序結束結果，保留所有回報列與重複項，缺席項不補值，不從逐案列推算檔案成功。執行器需先將 skip、todo、取消、程序失敗等分別映射為 `skipped`、`todo`、`cancelled`、`failed`，特別注意 Node 的 TAP `ok ... # SKIP`。只有執行、每個檔案及每案全為 `passed` 且一一對應才有 `offlinePassed: true`。未知欄位、格式錯誤、受損快照均拋錯。
5. `expected` 固定取計畫長度。`executed` 只計唯一匹配的 `passed` 與 `failed`，另列 `passed`、`failed`、`skipped`、`cancelled`。`missing` 分列 modules、files、tests，`issues` 回傳拒絕原因。重複項不給分，錯版本或錯雜湊整份不給分。即使逐案全過，漏檔或程序失敗仍拒絕。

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

合併後由原卡 `VOICE-E2E-CI-001` 接回正式選案、預算、授權、隱私、清理與 workflow 提案。[COMPOSE](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md) 保有唯一啟動及接線權。這裡不啟動測試、不登錄另一套案例，也不依賴尚未合併的 SCENARIO 介面。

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
