# 離線執行器原生結果轉換

`VOICE-E2E-CI-001-DEV-3` 以已核實的 `origin/dev`
`0993e0e2425438155dd4f3da0543cc8cfb071f1d`（#4027）為起點，實際同步基準與此相符。
先讀 #4002 的 [README](README.md)、[discovery.mjs](discovery.mjs) 及 #4027 的
[hosted-plan.md](hosted-plan.md)。原卡 `VOICE-E2E-CI-001` 保留原交付與外部驗收；本卡
只新增 [offline-results.mjs](offline-results.mjs) 這一組純函式，把 Node
`node:test`、Vitest 與 Python `unittest` 三種離線執行器的原生輸出，轉成
`discoverOfflineFiles`／`buildOfflinePlan`／`verifyOfflineReport` 既有契約所需的
`{file, namePath, testId?}` 與 `{file, namePath, testId?, status}` 列。不新增正式
入口、案例登錄或第二套判定；COMPOSE 仍保留採集觸發、快照信任來源與正式工作流接線。

Codex 對候選 `b6c1a380c0806f3f590fbbe4ff7c1770b1d29143` 的獨審退修五項發現（PR
#4051），均已在候選 `07b7b4e1b52fd22b4030ef0d558708d50b6cdbf6` 以下列方式修正，見
下方「五項退修」表。本文件同時更新為修正後的實際 API。

## 轉換函式

每種來源各兩個函式：`collect*Identities` 只回傳身分（捨棄所有結果，供獨立的收集呼叫
使用），`map*Results` 回傳 `{ tests, files }`（供獨立的執行呼叫使用）。兩者都是純函式：
不啟動服務、不連線、不讀寫檔案以外的副作用，呼叫端負責實際觸發三種執行器並各自保留
收集與執行是兩次獨立呼叫，不得讓計畫沿用被評分那次執行的結果。

```js
import {
  collectNodeTestIdentities,
  mapNodeTestResults,
  collectVitestTestIdentities,
  mapVitestTestResults,
  collectPythonTestIdentities,
  mapPythonTestResults,
  filesFromTests,
  assertRunnerVersion,
} from "./ci/offline-results.mjs";
```

### Node `node:test`

`collectNodeTestIdentities(events, files, { cwd })` 與
`mapNodeTestResults(events, files, { cwd, processOutcomeFor })` 吃 `node:test` 的
`run()` 事件陣列（即 `for await (const event of run({ files }))` 收集到的原始物件）。
`files` 必須是傳給該次 `run({ files })` 的**同一組**路徑字串（COMPOSE 正式流程下是
repo 相對路徑），`cwd` 是該次 `run()` 實際解析相對路徑所依據的目錄（預設呼叫端自己的
`process.cwd()`）；兩者合起來才能把 Node 回報的絕對 `data.file` 轉回呼叫端原本給的字串，
而不是把絕對路徑當成測試身分直接外洩。任何事件的 `data.file` 解析不到 `files` 其中一項
都會拒絕（`unknown_file`），不會被靜默吞掉或誤歸檔。實際對 Node 22.23.2 驗證過的行為：

- 一個 `{ skip: "..." }` 的案例，Node 仍會送出 `test:pass`，只在 `data.skip` 多帶
  一個理由字串，且**理由字串可以是空字串**；只看事件型別、甚至只看 `data.skip` 的
  真值都會把略過誤計為通過。這裡改用 `Object.hasOwn(data, "skip")`／
  `Object.hasOwn(data, "todo")` 判斷旗標是否存在，而不是事件型別或其值，才能正確映成
  `skipped`／`todo`，包含空理由的情況。
- `{ todo: true }` 的案例不論斷言成功或失敗，Node 都可能送出 `test:pass` 或
  `test:fail`；一律映成 `todo`，不給通過也不算失敗。
- 父層逾時：父測試本身映成 `failed`（`failureType: "testTimeoutFailure"`），
  已經在執行中但未完成的子測試映成 `cancelled`
  （`failureType: "cancelledByParent"`），還沒輪到執行就被取消的子測試也映成
  `cancelled`（`failureType: "parentAlreadyFinished"`）。三者互不相同，沒有一個算
  `passed`。
- 每個檔案自己的 `test:summary` 事件帶 `data.file` 與 `data.success`；一個檔案的程序在
  已回報若干案例通過後才拋出未攔截例外，該檔案自己的 `test:summary` 仍會是
  `success: false`，而案例本身仍各自回報 `test:pass`。整批最後還有一個不帶 `data.file`
  的彙總 `test:summary`，不是任何單一檔案的終態，予以略過。`mapNodeTestResults` 的預設
  `processOutcomeFor` 讀取這些逐檔 `test:summary`：有回報且 `success: true` 才算
  `"completed"`；`success: false`，或该檔案的程序整個崩潰到連自己的 `test:summary`
  都沒送出，一律是 `"failed"`，不再預設 `"completed"`。呼叫端仍可傳自己的
  `processOutcomeFor` 覆寫（例如外部子行程結束碼），但預設值本身不再假設完成。
- `namePath` 由 `test:start` 事件依 `nesting` 深度重建祖先鏈；此基線的 `.test.mjs`
  檔全是平面註冊（無巢狀 `describe`），所以目前 `namePath` 恆為單一元素，但函式本身
  不假設這點。

`files` 同時也是每個檔案狀態的**獨立分母**：`mapNodeTestResults` 回傳的 `files` 一定
恰好對應到呼叫端傳入的這份清單，與哪些檔案真的出現在 `tests` 無關——一個完全沒有命中
任何案例的追蹤檔案（程序在送出任何事件前就崩潰）仍會在 `files` 裡出現一列
`status: "failed"`，而不是整列消失；任何案例引用的檔案若不在這份清單裡，也會被拒絕
（`unexpected_file`），不會被靜默併入別的檔案。

`collectNodeTestIdentities(events, files, { cwd })` 回傳同一批事件的
`{file, namePath}`，不帶 `status`；`.test.mjs`／`test_*.py` 的既有 `testRow` schema
不接受多餘欄位，帶了 `status` 或非 `.test.ts` 檔帶 `testId` 都會被 `buildOfflinePlan`
拒絕。

### Vitest

`collectVitestTestIdentities(testModules)` 與 `mapVitestTestResults(testModules, {
processOutcomeFor })` 吃 Vitest 4.1.4 公開的 `TestModule[]`（例如
`[...ctx.state.getTestModules()]`），而不是預先攤平好的 `TestCase[]`——本模組自己呼叫
每個模組的 `children.allTests()` 取得葉案，並驗證每一層的 `type` 確實是 `"module"`／
`"test"`，拒絕任何非此型別的節點（例如把 `children.array()` 的 `TestSuite` 項也混進來）
而不是把它當成多出來的案例靜默轉換。實際驗證過的行為：

- `testCase.id` 是 Vitest 的原生每案 ID，對同一檔同一行的 `it.each` 展開列各自不同，
  即使 `testCase.name`／`fullName`（甚至標題裡的 `%p`）完全相同。對 397 案只剩
  393 組識別的真實收斂案例（`provider/native-tool-events.test.ts` 的五筆 `atMs`
  it.each），光靠檔名與標題無法區分，這裡改用 `testId` 保留每一列。
- `testCase.options.mode`（公開欄位，型別 `"run" | "only" | "skip" | "todo"`）
  用來分辨「宣告為 skip／todo」跟「`result().state` 恰好是 `skipped`」：todo 案例
  的 `result().state` 實際上也回 `"skipped"`，只看 `state` 無法分辨 skip 和 todo；
  這裡先看 `options.mode`，只有 mode 不是 `skip`／`todo` 時才落回 `result().state`
  （涵蓋 `ctx.skip()` 動態略過或因為手足用了 `.only` 而被跳過等其他情形）。
- `testCase.module.relativeModuleId` 已經是專案相對路徑，不需要額外轉換。兩層巢狀
  `describe` 包一個 `it` 時，原生只有 1 個 `test` 任務與 2 個 `suite` 任務；
  `vitestNamePath` 只沿 `type === "suite"` 的祖先往上走到 `TestModule`
  （`type === "module"`）為止，所以轉出的仍是恰好 1 案、`namePath` 長度 3（兩層
  suite 名加葉案名），不會把祖先 suite 本身也算成額外案例。
- `testModule.state()`（`"passed" | "failed" | "skipped" | "pending" | "queued"`）
  是該檔案自己的程序終態，與它底下案例各自的 `result().state` 無關：一個檔案的
  `afterAll` 丟例外時，底下每個案例仍可能各自回報 `passed`，但 `testModule.state()`
  會是 `"failed"`。`mapVitestTestResults` 的預設 `processOutcomeFor` 讀這個值，只有
  `"passed"` 才算 `"completed"`，其餘一律 `"failed"`，不再由逐案狀態反推檔案是否完成。

`collectVitestTestIdentities(testModules)` 回傳同一批任務的 `{file, namePath,
testId}`，不帶 `status`；由於只讀 `testCase.options`／`.id`／`.name` 與祖先鏈，呼叫在
`ctx.start()` 之前（案例都還是 `pending`）一樣安全。

呼叫端若要在同一個 in-process `node --test` 行程中（而非獨立子行程）前後呼叫兩次
`createVitest(...).start()`（一次收集、一次執行），須注意 Vitest 在偵測到任一案例
失敗時會把 `process.exitCode` 設成 `1` 當成自己的回報副作用；這會外洩到外層
`node --test` 行程本身的結束碼。本模組的測試已驗證並示範：每次 `ctx.close()` 之後
把 `process.exitCode` 還原成呼叫前的值即可隔離。這不是本模組要解決的問題（純函式
不碰 `process.exitCode`），但值得記在這裡避免下一個呼叫端重踩。

### Python `unittest`

`collectPythonTestIdentities(file, testIds)` 吃獨立取得的 `testIds`（來自
`TestLoader` 的收集階段，執行前就該拿到）。`mapPythonTestResults(file, testIds,
outcome, processOutcome)` 把同一份 `testIds` 當作要核對的案例清單，但**狀態只能來自
`outcome` 裡實際記錄的事件，絕不能用「不在任何失敗／略過集合裡」反推成通過**。
基底 `unittest.TestResult` 完全沒有 `successes` 屬性，只追蹤
`failures`／`errors`／`skipped`／`expectedFailures`／`unexpectedSuccesses` 和
`testsRun` 計數，所以 `outcome.successes` 必須來自呼叫端自己的 `TestResult` 子類別
覆寫 `addSuccess` 另外收集：

```python
class OfflineResult(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.successes = []
    def addSuccess(self, test):
        super().addSuccess(test)
        self.successes.append(test.id())
```

實際對 Python 3.12.3 用這個子類別驗證過的行為（細節見下方「五項退修」第 1 列）：

- 空 `TestSuite([])`、只跑一部分收集到的案例、同一案例重複跑兩次，三種情況下
  `result.wasSuccessful()` 都是 `True`、`testsRun` 分別是 `0`／`1`／`2`，但只有真的
  有對應 `addSuccess` 記錄的案例才能映成 `passed`；沒被执行過的案例在 `outcome`
  的任何欄位裡都找不到，`mapPythonTestResults` 對這種缺席一律拒絕
  （`unresolved_python_case`），不會因為它也不在 `failures`／`skipped` 等集合裡就
  預設給 `passed`。重複執行的案例則正常保留 `passed`（`successes` 本身是陣列，允許
  重複項）。
- `with self.subTest(i=1): self.skipTest(...)` 讓 `result.skipped` 多出一筆帶
  `" (i=1)"` 後綴的 id，且父案例的 `addSuccess` 不會被呼叫。這裡把帶後綴的 id
  去掉最後一組 `(...)` 折疊回父案例 id，讓父案例正確映成 `skipped`，而不是因為
  父案例自己的 id 完全沒出現在任何集合裡就被忽略、落回預設 `passed`。
- `unexpectedSuccesses`（標了 `expectedFailure` 卻通過）比照 `failures`／`errors`
  映成 `failed`，因為 `unittest` 自己的 `wasSuccessful()` 也會因為它而判定整體失敗。

`namePath` 取 `TestCase.id()` 的**完整**拆解（模組／套件路徑在前，`Class`、`method`
在後），不再只取最後兩段；模組／套件只作為 namePath 的祖先層級，`Class` 與 `method`
本身保持原樣。兩個不同模組若剛好有同名的 `Class.method`，在截斷版本下 namePath 會
相同而只靠 `file` 區分；完整版本下連 namePath 本身也不會混淆（見下方「五項退修」第 5
列）。

`collectPythonTestIdentities(file, testIds)` 回傳同一批 `testIds` 的
`{file, namePath}`，不帶 `status`。

### 共用

`filesFromTests(tests)` 回傳去重排序後的檔案清單字串陣列。**這只是方便工具，絕不能
拿來當 `buildOfflinePlan` 的 `files`**：把計畫的檔案分母建在同一批 `tests` 身上，等於
讓計畫跟報告永遠自己跟自己一致，無法偵測「樹上明明有這個檔案、但這次完全沒收到任何
案例」的真實缺檔。`files` 必須來自獨立的 `discoverOfflineFiles(trackedFiles)`
（COMPOSE 對候選乾淨 checkout 的完整檔案樹），`buildOfflinePlan` 既有的
`covered.size === files.length` 檢查才真的能拒絕 `file_set_mismatch`（見下方「五項
退修」第 4 列與 README.md 第 29 點、[discovery.mjs](discovery.mjs) 的既有實作；本卡
write_scopes 不含該檔，這裡不改它）。

`assertRunnerVersion(name, expected, actual)` 在收集與執行不是同一個鎖定版本時丟出
`EvidenceError`（`version_mismatch`），**兩邊都必須是非空字串**：`undefined`／`""`
對 `undefined`／`""` 這種「兩邊都沒填版本」也會被拒絕，不會因為兩個缺失值剛好相等
就放行。呼叫端應在把兩次呼叫的結果交給 `buildOfflinePlan`／`verifyOfflineReport`
之前呼叫它比對鎖定版本與實際量到的版本（例如 `process.version`、
`vitest --version`、`python3 --version` 的輸出），而不是從結果反推版本是否一致。

## 五項退修

Codex 對候選 `b6c1a380c0806f3f590fbbe4ff7c1770b1d29143`（PR #4051）的獨審退修，逐項
對照舊版重現與新版 `07b7b4e1b52fd22b4030ef0d558708d50b6cdbf6` 的修正結果；重現均走正式
`mapPythonTestResults`／`mapNodeTestResults`／`mapVitestTestResults` 與
`discovery.mjs` 的 `buildOfflinePlan`／`verifyOfflineReport`。

| #   | 觸發情境                  | 原始碼依據與修改位置                                                                                                                                                  | 舊版 `b6c1a380c` 重現                                                                                                                                                                                                                                                                                                                                | 新版 `07b7b4e1b` 結果                                                                                                                                                                                                                                                                                                                                                                                                                   | 命令、退出碼與證據                                                                                                                                         |
| --- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Python 漏跑仍計通過       | `pythonCaseStatuses`／`mapPythonTestResults`（offline-results.mjs 現行行號約 280–335）                                                                                | 用真 `python3 -B -c` 跑 `unittest`：`TestSuite([])`（空）、只跑 `test_a`、`test_a` 跑兩次，三種情況 `wasSuccessful()` 皆 `True`、`testsRun` 為 `0`／`1`／`2`，舊版排除法對兩個預收 ID 都算 `passed`；另 `with self.subTest(i=1): self.skipTest(...)` 的後綴 id 被忽略，父案例也落回 `passed`                                                         | `testIds` 與 `outcome`（含自訂 `addSuccess` 收集的 `successes`）分離；空集合與只跑 `test_a` 兩種情況下，未被任何集合記錄的 `test_b` 一律拋 `EvidenceError("unresolved_python_case")`；`test_a` 跑兩次正常保留 `passed`；subTest 後綴折疊回父案例得 `skipped`                                                                                                                                                                            | `timeout 90s node --test offline-results.test.mjs` 內嵌 `python3 -B -c`，退出 0，見 `.local/VOICE-E2E-CI-001-DEV-3/07b7b4e1b/offline-results.tap` 第 13 案 |
| 2   | Node 空理由略過誤計       | `nodeCaseStatus`（offline-results.mjs）                                                                                                                               | 真子行程 `run({files:[...]})` 對 `t.skip("")`／`{todo:""}` 兩案，原生 `test:pass` 的 `data.skip`／`data.todo` 均為空字串；舊版 `if (data.skip)`／`if (data.todo)` 對空字串判為假，落回 `passed`                                                                                                                                                      | 改用 `Object.hasOwn(data, "skip")`／`Object.hasOwn(data, "todo")` 判斷旗標存在與否；兩案分別正確映成 `skipped`／`todo`，僅 `plain-pass` 計 `passed`                                                                                                                                                                                                                                                                                     | 同上，第 2 案，見 `offline-results.tap`                                                                                                                    |
| 3   | 檔案終態由案例推算        | `nodeFileOutcomes`／`mapNodeTestResults`、Vitest 的 `testModule.state()` 讀取（offline-results.mjs），違反 README.md:31                                               | Node：真跑一個註冊後拋例外的檔案，`test:summary` 的 `data.success` 為 `false`，但其案例仍回報 `test:pass`；舊版 `processOutcomeFor` 預設恆為 `"completed"`，從不讀 `test:summary`，於是仍報檔案 `passed`。Vitest：真跑 `afterAll` 拋例外的檔案，兩案皆 `passed` 但 `testModule.state()` 為 `"failed"`；舊版同樣預設 `"completed"`，仍報檔案 `passed` | Node 預設 `processOutcomeFor` 改讀逐檔 `test:summary`：缺席或 `success:false` 一律 `"failed"`；上例正確得檔案 `status:"failed"`。Vitest 預設改讀 `testModule.state()`：非 `"passed"` 一律 `"failed"`；上例正確得檔案 `status:"failed"`                                                                                                                                                                                                  | 同上，第 7、10 案                                                                                                                                          |
| 4   | 分母不獨立                | `groupFiles`（offline-results.mjs）、`filesFromTests` 的使用方式                                                                                                      | 舊版 `groupFiles` 只從 `tests` 裡出現過的 `file` 反推檔案清單；一個完全沒命中任何案例的追蹤檔案不會出現在 `files` 裡。另把 `filesFromTests(identities)` 當 `buildOfflinePlan` 的 `files`，使計畫分母永遠等於這批 `tests` 本身，無法偵測樹上存在但完全沒收到案例的檔案                                                                                | `groupFiles` 改吃獨立傳入的 `files` 清單，未命中任何案例的追蹤檔案仍得到一列 `status:"failed"`；案例引用清單外的檔案則拋 `unexpected_file`。README 改示範 `discoverOfflineFiles(trackedFiles)` 作為 `buildOfflinePlan` 的 `files` 來源；新增測試證明用 `filesFromTests` 建分母無法擋下漏檔，但 `discoverOfflineFiles(trackedFiles)` 正確拋 `file_set_mismatch`                                                                          | 同上，第 6、7、18 案                                                                                                                                       |
| 5   | 原生識別不符 README.md:29 | `resolveKnownFile`／`nodeTestRows`（Node 絕對路徑）、`vitestLeafRows`（Vitest type 邊界）、`pythonNamePath`（Python 模組截斷）、`assertRunnerVersion`（缺失版本相等） | Node：傳 repo 相對路徑給 `run({files})`，原生 `data.file` 仍是絕對路徑；舊版直接拿 `data.file` 當身分，與呼叫端給的相對路徑不符。Python：`a.Sample.test_a`、`b.Sample.test_a` 的 `namePath` 舊版都截成 `["Sample","test_a"]`，只靠 `file` 區分。`assertRunnerVersion(name, undefined, undefined)`／`("", "")` 舊版因兩邊相等而放行                   | Node 新增 `files`／`cwd` 參數，把絕對 `data.file` 解回呼叫端原本給的相對字串，解析不到就拋 `unknown_file`。Vitest 改以 `testModule.children.allTests()` 自行遍歷並驗證每層 `type`，兩層 `describe` 包一個 `it` 正確只轉出 1 案、`namePath` 長度 3。Python `namePath` 改為完整拆解（含模組／套件前綴），兩模組同名 `Class.method` 端到端建計畫與核對報告均不相互覆蓋。`assertRunnerVersion` 改要求兩邊皆非空字串才比對，缺失版本一律拒絕 | 同上，第 8、9、11、12、15、17 案                                                                                                                           |

## 離線驗證

在 repo 根目錄可獨立重跑。測試直接呼叫 Node `node:test` 的 `run()`、Vitest
`vitest/node` 的 `createVitest`，以及用序列化 fixture 比對實際驗證過的 Python
`unittest.TestResult` 形狀；`fetch`／`Socket.connect` 攔截計數均為 0，證明過程沒有
對外連線。

```sh
ci=tests/e2e/voice-audio/ci
timeout 90s node --test "$ci/offline-results.test.mjs"
timeout 20s node --test "$ci/discovery.test.mjs"
timeout 90s node --test tests/e2e/voice-audio/case-map/case-map.test.mjs tests/e2e/voice-audio/evidence/evidence.test.mjs
timeout 12s node --check "$ci/offline-results.mjs"
timeout 12s node --check "$ci/offline-results.test.mjs"
timeout 20s pnpm exec prettier --check "$ci/offline-results.mjs" "$ci/offline-results.test.mjs"
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$ci/offline-results.mjs" "$ci/offline-results.test.mjs"
timeout 20s git diff --check
```

程式與測試版 `07b7b4e1b52fd22b4030ef0d558708d50b6cdbf6`，完整候選另以同版 handoff
核對。下列證據相對於工作樹的 `.local/VOICE-E2E-CI-001-DEV-3/07b7b4e1b/`。總計
offline-results 18、discovery 17、case-map+evidence 150，合計 185 過、0 敗、0 略過，
退出碼均為 0（見 `exit-codes.log`）。

| 觸發情境／驗收                                                        | 依據與核對結果                                                                                                                                                                                                                                                                | 命令、退出碼與證據                                                                                        | 未驗範圍                                                                                               |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Node 略過仍有 `test:pass` 事件（空理由與帶理由）                      | 真子行程跑含 `passes`／`skips`／`fails` 與 `skip-empty`／`todo-empty`／`plain-pass` 的兩個 Node 檔；`skips`、`skip-empty`、`todo-empty` 均確認原生 `test:pass` 帶對應旗標（含空字串），轉換後分別為 `skipped`／`skipped`／`todo`，僅各檔的 `passes`／`plain-pass` 計 `passed` | `offline-results.tap` 第 1、2 案，退出 0                                                                  | COMPOSE 真正的收集／執行觸發機制與行程隔離                                                             |
| Node 同名案例不相互覆蓋                                               | 同一檔兩個完全同名的案例，`collectNodeTestIdentities` 回傳兩列而非合併成一列；`buildOfflinePlan` 對這種沒有原生 testId 可分辨的真實衝突仍正確拒絕（`EvidenceError`）                                                                                                          | 第 3 案                                                                                                   | Node 檔本身一律平面註冊，未覆蓋巢狀 `describe` 的祖先鏈重建（Node 側；Vitest 側見下）                  |
| Node 父逾時：失敗與取消分流                                           | 真的用 50ms 逾時的父案例包兩個子案例，父案例映 `failed`（`testTimeoutFailure`），已執行中的子案例映 `cancelled`（`cancelledByParent`），未輪到的子案例也映 `cancelled`（`parentAlreadyFinished`），無一算 passed                                                              | 第 4 案                                                                                                   | 未驗其他逾時／訊號路徑組合                                                                             |
| 程序失敗（含真實 `test:summary:false`）或空命中不得通過               | 真跑一個註冊後拋例外的檔案，`test:summary.success:false` 但案例回報 `passed`，預設 `processOutcomeFor` 正確判該檔 `failed`；另驗一個追蹤檔案完全沒命中任何案例時仍得到獨立一列 `failed`，不因 `tests` 沒提到它就消失                                                          | 第 5、6、7 案                                                                                             | 不含真正讓行程崩潰到連 `test:summary` 都送不出的情境，只驗旗標本身與單一 crash-after-registration 路徑 |
| 事件引用清單外的檔案被拒絕                                            | 餵入與 `files` 不符的檔案識別時，`mapNodeTestResults` 拋 `EvidenceError("unknown_file")`，不會被靜默分組                                                                                                                                                                      | 第 8 案                                                                                                   | —                                                                                                      |
| Vitest 原生 testId 區分同名 it.each                                   | 真的對含兩筆同標題 `it.each`、一個 `skip`、一個 `todo`、一個 `fails` 的檔跑兩次獨立 `createVitest`；`testId` 相異但 `namePath` 相同的兩列各自算一次 `passed`，`todo` 靠 `options.mode` 跟 `skip` 區分                                                                         | 第 9 案；另驗到 Vitest 在失敗時設定 `process.exitCode=1` 會外洩到外層 `node --test`，本測試已還原避免誤判 | Vitest 4.1.4 之外的版本行為；真正的收集/執行雙觸發機制由呼叫端負責                                     |
| Vitest 檔案終態不由案例推算                                           | 真跑 `afterAll` 拋例外的檔案，兩案皆 `passed`，`testModule.state()` 為 `failed`，`mapVitestTestResults` 正確報該檔 `failed`                                                                                                                                                   | 第 10 案                                                                                                  | 其他會讓 `testModule.state()` 落在 `skipped`／`pending`／`queued` 的路徑                               |
| Vitest 兩層巢狀 describe 不膨脹案例數                                 | 真跑 `describe` 外包 `describe` 包一個 `it`；`mapVitestTestResults` 正確只轉出 1 案，`namePath` 長度 3（兩層 suite 名加葉案名）                                                                                                                                               | 第 11 案                                                                                                  | —                                                                                                      |
| Vitest 身分轉換拒絕非法節點型別                                       | 合成一個 `type:"module"` 但子項帶 `type:"suite"` 的物件，以及單獨餵入 `type:"suite"` 物件，均拋 `EvidenceError`                                                                                                                                                               | 第 12 案                                                                                                  | 真實 Vitest 絕不會把 suite 混進 `allTests()`；這裡只驗防呆邊界本身                                     |
| Python 漏跑／重複跑／subTest 略過                                     | 真 `python3 -B -c` 跑自訂 `addSuccess` 收集的 `TestResult`：空集合與只跑一案均拋 `unresolved_python_case`；同案跑兩次正常得 `passed`；`subTest` 內 `skipTest` 的後綴 id 正確折疊回父案例得 `skipped`                                                                          | 第 13 案                                                                                                  | 未實際起長駐 Python 子行程做完整檔案探索；本測試驗證的是真實 `TestResult` 事件形狀與折疊規則           |
| Python `unittest.TestResult` 無 `successes`，用顯式收集而非排除法判定 | 以 `addSuccess`／`failures`／`errors`／`skipped`／`expectedFailures`／`unexpectedSuccesses` 的真實欄位形狀合成結果，核對 `unexpectedSuccess` 映 `failed`、`expectedFailure` 映 `todo`，其餘顯式記錄得 `passed`；`namePath` 保留完整模組前綴                                   | 第 14 案                                                                                                  | 未實際起 Python 子行程；欄位形狀已對 3.12.3 真機驗證（第 13 案）                                       |
| 兩模組同名 Class/method 不互相覆蓋                                    | 兩個不同檔案各自的 `Sample.test_case` 保留完整 `namePath`（含模組前綴），端到端建計畫與核對報告均 `offlinePassed:true`、`issues:[]`、無 `missing`／`unexpected`                                                                                                               | 第 15 案                                                                                                  | —                                                                                                      |
| 程序未完成不得通過                                                    | Python 案例集合乾淨齊備，但 `processOutcome` 非 `"completed"` 時檔案仍 `failed`                                                                                                                                                                                               | 第 16 案                                                                                                  | —                                                                                                      |
| 版本錯置與缺失版本                                                    | `assertRunnerVersion` 對錯版本與兩邊皆缺失（`undefined`／`""`）均拋 `EvidenceError`                                                                                                                                                                                           | 第 17 案                                                                                                  | 未接任何真正的版本探測指令                                                                             |
| 分母獨立性：`filesFromTests` 不能當計畫分母                           | 同一批 `identities` 下，`filesFromTests` 建出的分母對漏檔無感（能成功建計畫），改用 `discoverOfflineFiles(trackedFiles)` 正確拋 `file_set_mismatch`                                                                                                                           | 第 18 案                                                                                                  | —                                                                                                      |
| 既有 discovery／case-map／evidence 回歸零略過                         | 本模組改動後，#4002 的 `discovery.test.mjs`（17 案）與既有 case-map／evidence v2（150 案）原樣重跑，全過、0 略過                                                                                                                                                              | `discovery.tap`、`case-map-evidence.tap`，退出 0                                                          | 未改 `discovery.mjs`、`case-map.mjs`、`evidence/format.mjs` 本身                                       |
| 格式與語法                                                            | `node --check`、`prettier --check`、`eslint --max-warnings=0`、`git diff --check` 均退出 0                                                                                                                                                                                    | `exit-codes.log`、`prettier.log`、`eslint.log`、`diff-check.log`                                          | —                                                                                                      |
| 接回與同版獨審                                                        | 此基線只修改本模組、測試與本說明；未改 `discovery.mjs`、COMPOSE 或正式 workflow                                                                                                                                                                                               | 候選 SHA、PR 與重驗結果見原任務 handoff                                                                   | Claude 獨審、必要 CI 與 dev 合併由既有流程追蹤；正式 SCENARIO 全量證據回原卡 `VOICE-E2E-CI-001` 補齊   |

合併後由原卡 `VOICE-E2E-CI-001` 接回正式選案、採集觸發、快照信任來源與 workflow 接線。
[COMPOSE](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
保有唯一啟動及接線權。這裡不啟動服務、瀏覽器、SIP、資料庫或外部服務，也不登錄另一套
案例或判定邏輯。
