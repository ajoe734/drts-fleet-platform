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

`mapNodeTestResults(events, processOutcomeFor)` 吃 `node:test` 的 `run()` 事件陣列
（即 `for await (const event of run({ files }))` 收集到的原始物件）。實際對 Node
22.23.2 驗證過的行為：

- 一個 `{ skip: "..." }` 的案例，Node 仍會送出 `test:pass`，只在 `data.skip` 多帶
  一個理由字串；naive 地只看事件型別會把略過誤計為通過。這裡改讀 `data.skip`／
  `data.todo` 是否存在，而不是事件型別，才能正確映成 `skipped`／`todo`。
- `{ todo: true }` 的案例不論斷言成功或失敗，Node 都可能送出 `test:pass` 或
  `test:fail`；一律映成 `todo`，不給通過也不算失敗。
- 父層逾時：父測試本身映成 `failed`（`failureType: "testTimeoutFailure"`），
  已經在執行中但未完成的子測試映成 `cancelled`
  （`failureType: "cancelledByParent"`），還沒輪到執行就被取消的子測試也映成
  `cancelled`（`failureType: "parentAlreadyFinished"`）。三者互不相同，沒有一個算
  `passed`。
- `namePath` 由 `test:start` 事件依 `nesting` 深度重建祖先鏈；此基線的 `.test.mjs`
  檔全是平面註冊（無巢狀 `describe`），所以目前 `namePath` 恆為單一元素，但函式本身
  不假設這點。

`collectNodeTestIdentities(events)` 回傳同一批事件的 `{file, namePath}`，不帶
`status`；`.test.mjs`／`test_*.py` 的既有 `testRow` schema 不接受多餘欄位，帶了
`status` 或非 `.test.ts` 檔帶 `testId` 都會被 `buildOfflinePlan` 拒絕。

`processOutcomeFor(file)`（預設一律 `"completed"`）讓呼叫端標記「這個檔案的程序沒有
正常結束」；只要不是 `"completed"`，即使每個已回報案例都 `passed`，該檔案的
`files[].status` 仍會是 `failed`，對應「程序失敗不得產生通過判定」。同理，若某檔案
完全沒有命中任何案例（程序在送出任何事件前就崩潰），`files[].status` 也是 `failed`
而不是空陣列預設通過。

### Vitest

`mapVitestTestResults(testCases)` 吃 Vitest 4.1.4 公開的 reporter 任務模型（例如
`ctx.state.getTestModules()` 展開的 `TestCase` 物件，或任何等價的 `TestCase[]`）。
實際驗證過的行為：

- `testCase.id` 是 Vitest 的原生每案 ID，對同一檔同一行的 `it.each` 展開列各自不同，
  即使 `testCase.name`／`fullName`（甚至標題裡的 `%p`）完全相同。對 397 案只剩
  393 組識別的真實收斂案例（`provider/native-tool-events.test.ts` 的五筆 `atMs`
  it.each），光靠檔名與標題無法區分，這裡改用 `testId` 保留每一列。
- `testCase.options.mode`（公開欄位，型別 `"run" | "only" | "skip" | "todo"`）
  用來分辨「宣告為 skip／todo」跟「`result().state` 恰好是 `skipped`」：todo 案例
  的 `result().state` 實際上也回 `"skipped"`，只看 `state` 無法分辨 skip 和 todo；
  這裡先看 `options.mode`，只有 mode 不是 `skip`／`todo` 時才落回 `result().state`
  （涵蓋 `ctx.skip()` 動態略過或因為手足用了 `.only` 而被跳過等其他情形）。
- `testCase.module.relativeModuleId` 已經是專案相對路徑，不需要額外轉換。

`collectVitestTestIdentities(testCases)` 回傳同一批任務的 `{file, namePath,
testId}`，不帶 `status`。

呼叫端若要在同一個 in-process `node --test` 行程中（而非獨立子行程）前後呼叫兩次
`createVitest(...).start()`（一次收集、一次執行），須注意 Vitest 在偵測到任一案例
失敗時會把 `process.exitCode` 設成 `1` 當成自己的回報副作用；這會外洩到外層
`node --test` 行程本身的結束碼。本模組的測試已驗證並示範：每次 `ctx.close()` 之後
把 `process.exitCode` 還原成呼叫前的值即可隔離。這不是本模組要解決的問題（純函式
不碰 `process.exitCode`），但值得記在這裡避免下一個呼叫端重踩。

### Python `unittest`

`mapPythonTestResults(file, outcome, processOutcome)` 吃一個序列化後的
`unittest.TestResult` 摘要 `{ testIds, failures, errors, skipped, expectedFailures,
unexpectedSuccesses }`（鍵名對應 `TestResult` 的原生屬性，值是 `TestCase.id()`
字串陣列）。實際對 Python 3.12.3 驗證過的行為：基底 `unittest.TestResult` 完全沒有
`successes` 屬性，只追蹤 `failures`／`errors`／`skipped`／`expectedFailures`／
`unexpectedSuccesses` 和 `testsRun` 計數。因此一個案例是否 `passed`，只能用
**獨立取得的 `testIds`**（來自 `TestLoader` 的收集階段）扣掉上述五個集合後，用
排除法推得，絕不能假設「沒出現在任一集合裡」等於「它跑了而且通過」——如果
`testIds` 本身就缺了這一案，它也會在排除法下被錯誤地判定為通過，所以 `testIds`
必須來自和執行階段分開的收集呼叫，而不是從 `outcome` 自己反推。`unexpectedSuccesses`
（標了 `expectedFailure` 卻通過）比照 `failures`／`errors` 映成 `failed`，因為
`unittest` 自己的 `wasSuccessful()` 也會因為它而判定整體失敗。

`namePath` 取 `TestCase.id()` 最後兩段（`Class`、`method`），捨棄模組／套件路徑
前綴，因為 `file` 參數已經單獨帶著完整路徑；只剩一段時原樣使用。

`collectPythonTestIdentities(file, testIds)` 回傳同一批 `testIds` 的
`{file, namePath}`，不帶 `status`。

### 共用

`filesFromTests(tests)` 回傳去重排序後的檔案清單字串陣列，給 `buildOfflinePlan` 的
`files` 欄位用；純粹是三種來源共用的小工具，不內嵌在各自的 collect 函式裡，避免每種
來源各自重算一次。

`assertRunnerVersion(name, expected, actual)` 在收集與執行不是同一個鎖定版本時丟出
`EvidenceError`（`version_mismatch`），對應「版本錯置不得產生通過判定」；呼叫端應在
把兩次呼叫的結果交給 `buildOfflinePlan`／`verifyOfflineReport` 之前呼叫它比對鎖定版本
與實際量到的版本（例如 `process.version`、`vitest --version`、`python3 --version`
的輸出），而不是從結果反推版本是否一致。

## 離線驗證

在 repo 根目錄可獨立重跑。測試直接呼叫 Node `node:test` 的 `run()`、Vitest
`vitest/node` 的 `createVitest`，以及用序列化 fixture 比對實際驗證過的 Python
`unittest.TestResult` 形狀；`fetch`／`Socket.connect` 攔截計數均為 0，證明過程沒有
對外連線。

```sh
ci=tests/e2e/voice-audio/ci
timeout 90s node --test "$ci/offline-results.test.mjs"
timeout 20s node --test "$ci/discovery.test.mjs"
timeout 12s node --check "$ci/offline-results.mjs"
timeout 12s node --check "$ci/offline-results.test.mjs"
timeout 20s pnpm exec prettier --check "$ci/offline-results.mjs" "$ci/offline-results.test.mjs"
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$ci/offline-results.mjs" "$ci/offline-results.test.mjs"
```

程式與測試版 `3c86fa570226930be86792180c547ab96b0a46da`，完整候選另以同版 handoff
核對。下列證據相對於工作樹的 `.local/VOICE-E2E-CI-001-DEV-3/3c86fa570/`。

| 觸發情境／驗收                                            | 依據與核對結果                                                                                                                                                                                                  | 命令、退出碼與證據                                                                                     | 未驗範圍                                                                                             |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Node 略過仍有 `test:pass` 事件                            | 用新子行程真的跑一個含 `passes`／`skips`／`fails` 的 Node 檔，確認 `skips` 真的收到 `test:pass` 且 `data.skip` 有值；轉換後 `status` 為 `skipped`，餵進 `verifyOfflineReport` 得 `offlinePassed: false`         | `node --test` 退出 0，8/8 過、0 略過，見 `offline-results.tap`                                         | COMPOSE 真正的收集／執行觸發機制與行程隔離                                                           |
| Node 同名案例不相互覆蓋                                   | 同一檔兩個完全同名的案例，`collectNodeTestIdentities` 回傳兩列而非合併成一列；`buildOfflinePlan` 對這種沒有原生 testId 可分辨的真實衝突仍正確拒絕（`EvidenceError`）                                            | 同上                                                                                                   | Node 檔本身一律平面註冊，未覆蓋巢狀 `describe` 的祖先鏈重建                                          |
| Node 父逾時：失敗與取消分流                               | 真的用 50ms 逾時的父案例包兩個子案例，父案例映 `failed`（`testTimeoutFailure`），已執行中的子案例映 `cancelled`（`cancelledByParent`），未輪到的子案例也映 `cancelled`（`parentAlreadyFinished`），無一算passed | 同上                                                                                                   | 未驗其他逾時／訊號路徑組合                                                                           |
| 程序失敗或空命中不得通過                                  | 全部案例真的 `passed`，但 `processOutcomeFor` 回報非 `"completed"` 時，`files[].status` 仍為 `failed`                                                                                                           | 同上                                                                                                   | 不含真正讓行程崩潰的情境，只驗旗標本身的效果                                                         |
| Vitest 原生 testId 區分同名 it.each                       | 真的對含兩筆同標題 `it.each`、一個 `skip`、一個 `todo`、一個 `fails` 的檔跑兩次獨立 `createVitest`；`testId` 相異但 `namePath` 相同的兩列各自算一次 `passed`，`todo` 靠 `options.mode` 跟 `skip` 區分           | 同上；另驗到 Vitest 在失敗時設定 `process.exitCode=1` 會外洩到外層 `node --test`，本測試已還原避免誤判 | Vitest 4.1.4 之外的版本行為；真正的收集/執行雙觸發機制由呼叫端負責                                   |
| Python `unittest.TestResult` 無 `successes`，用排除法判定 | 以驗證過的真實欄位（`failures`／`errors`／`skipped`／`expectedFailures`／`unexpectedSuccesses`）合成結果，核對 `unexpectedSuccess` 映 `failed`、`expectedFailure` 映 `todo`，其餘排除法得 `passed`              | 同上                                                                                                   | 未實際起 Python 子行程；欄位形狀已對 3.12.3 真機驗證，見本文件                                       |
| 版本錯置                                                  | `assertRunnerVersion` 在收集／執行量到的版本不同時丟 `EvidenceError`                                                                                                                                            | 同上                                                                                                   | 未接任何真正的版本探測指令                                                                           |
| 既有 discovery 回歸零略過                                 | 本模組新增後，#4002 的 `discovery.test.mjs` 原樣重跑，17 案全過，0 略過；另與 case-map／evidence v2 既有 175 案一起回歸全過                                                                                     | `discovery.tap`；合併回歸見本卡 handoff                                                                | 未改 `discovery.mjs` 本身                                                                            |
| 格式與語法                                                | `node --check`、`prettier --check`、`eslint --max-warnings=0` 均退出 0                                                                                                                                          | 見 `exit-codes.log`、`prettier.log`、`eslint.log`                                                      | —                                                                                                    |
| 接回與同版獨審                                            | 此基線沒有既有 offline-results 入口，只新增本模組、測試與本說明；未改 `discovery.mjs`、COMPOSE 或正式 workflow                                                                                                  | 候選 SHA、PR 與重驗結果見原任務 handoff                                                                | Claude 獨審、必要 CI 與 dev 合併由既有流程追蹤；正式 SCENARIO 全量證據回原卡 `VOICE-E2E-CI-001` 補齊 |

合併後由原卡 `VOICE-E2E-CI-001` 接回正式選案、採集觸發、快照信任來源與 workflow 接線。
[COMPOSE](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
保有唯一啟動及接線權。這裡不啟動服務、瀏覽器、SIP、資料庫或外部服務，也不登錄另一套
案例或判定邏輯。
