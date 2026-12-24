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

Codex 對候選 `b6c1a380c0806f3f590fbbe4ff7c1770b1d29143`（PR #4051）的獨審退修五項
發現，均已在候選 `07b7b4e1b52fd22b4030ef0d558708d50b6cdbf6` 修正。Gemini2 對該修正
候選 `c0164232c8196df505f587633bb9a624672d0c21`（同一 PR #4051）的同版獨審，認定其中
四項（Python 重複實跑判過／非預收錯被吞／subTest 失配、檔案終態殘留預設
completed、分母仍不獨立、Node 巢狀 describe 仍轉出 suite）連續兩輪未消除，依
[AI_COLLABORATION_GUIDE.md §0.7](../../../../AI_COLLABORATION_GUIDE.md) 退回。均已在候選
`56ee87b691706c978028eca97bf2e6f1983f67ad` 以下列方式修正，見下方「本輪四項退修」表
（該表先前誤引一個已被 amend 取代、非 HEAD 祖先的暫存 SHA；已訂正為這個真正提交的
SHA，見下方「第三輪四項退修」表第 4 列）。Gemini2 對候選 `56ee87b691706c978028eca97bf2e6f1983f67ad`
的同版獨審又認定四項缺陷（檔案終態可被 `processOutcomeFor` 升格、Node 同名鍵衝突、
分母 Node 側仍不獨立、巢狀 describe 缺 Node 專屬回歸）連續兩輪或新發現，依同一 §0.7
退回，均已在候選 `20df83234201c006bfea784b16d5d5875936b606` 修正，見「第三輪四項退修」
表。Gemini2 對候選 `9b2f6bc64d232426b8b38c87c930d4fb4cf34e45`（同一 PR #4051）的同版
獨審又認定四項缺陷（檔案終態邊界未收齊、`before()` 取消子案遇同名 sibling `describe`
整列消失、Node 側分母仍不獨立、格式與文件一致性）連續兩輪未消除，依同一 §0.7 退回，
均已在候選 `700f107ebc62338465b9136b1e07fcc116d2aaa3` 修正，見下方「第四輪四項退修」表。本文件同時更新為修正後的
實際 API。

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

`collectNodeTestIdentities(registrations, files, { cwd })` 與
`mapNodeTestResults(events, files, { cwd, processOutcomeFor })` 吃**結構不同**的兩種
輸入，而非同一批證據的兩種讀法。後者吃 `node:test` 的 `run()` 事件陣列（即
`for await (const event of run({ files }))` 收集到的原始物件）。前者吃
README.md:46 所述「攔截這批平面 `node:test` 註冊」這個**執行前**收集階段產生的
`{ file, children }` 登記樹：收集攔截讓每個 `describe` 的回呼本體真的同步執行一次
（藉此取得真實的親代巢狀關係），但從不呼叫任何 `it`／`test` 的案例本體本身，因此
收集階段不曾真的執行過任何一個案例。`children` 每個節點是
`{ type: "suite", name, children }` 或 `{ type: "test", name }`；帶 `status` 欄位的
節點，或任何自己 `type` 剛好等於一個真正 `run()` 事件名稱
（`test:enqueue`／`test:start`／`test:pass`／`test:fail`／`test:summary`）的節點，都是
執行證據混進收集階段，一律拋錯（`execution_event_in_collection`），不會被靜默接受、
略過那個欄位——呼叫端永遠不能把餵給 `mapNodeTestResults` 的同一批證據改個外觀後又餵給
收集。`files` 必須是收集與執行兩次呼叫共用的**同一組**路徑字串（COMPOSE 正式流程下是
repo 相對路徑），`cwd` 是該次 `run()` 實際解析相對路徑所依據的目錄（預設呼叫端自己的
`process.cwd()`）；兩者合起來才能把 Node 回報的絕對 `data.file` 轉回呼叫端原本給的字串，
而不是把絕對路徑當成測試身分直接外洩。任何事件或登記樹節點的 `file` 解析不到 `files`
其中一項都會拒絕（`unknown_file`），不會被靜默吞掉或誤歸檔。實際對 Node 22.23.2 驗證過
的行為：

- 每個註冊的 suite／case 最先都會送出 `test:enqueue`，且只有這個事件帶明確的
  `data.type`（`"suite"` 或 `"test"`）；`test:start`／`test:pass`／`test:fail` 在一個
  **不同**的欄位名 `data.details.type` 下帶著同樣的區分，即使該節點從未有過自己的
  `test:enqueue`（見下一點）也一樣會帶。`mapNodeTestResults` 的案例身分改以終端事件
  自己的 `data.details.type` 為優先，只有終端事件缺席（中斷、從未送出
  `test:pass`／`test:fail`）才退回使用 `test:enqueue` 自己的 `data.type`：兩者共用同一
  個 `(file, nesting, name)` 鍵時（例如一個被父層 `before()` 拋錯取消、從未被真的註冊
  的子案例，剛好跟另一個 sibling suite 底下同名的巢狀 `describe` 共用同一個鍵），若反過
  來優先採用 enqueue 佇列，會把這個真正的案例錯判成佇列裡剛好排到的那個無關 suite 項目
  而整列消失。兩個佇列仍然每次 `test:start` 都各自取出一筆、保持對齊，只是由哪一個佇列
  的值決定型別反過來了。一個案例即使程序在送出終端事件前就當掉（只留下
  `test:enqueue`／`test:start`），這裡仍會替它保留一列，狀態預設 `"failed"`，而不是
  整列消失；`type: "suite"` 的節點永遠不會變成一列案例，不論它自己的終端事件讀起來像
  不像通過。
- 整批檔案本身也會以呼叫端傳給 `run({ files })` 的那個字串為名額外送出一筆
  `type: "test"` 的合成 `test:enqueue`；一個註冊完成後才發生的程序層失敗（檔案頂層
  `throw`、或鉤子以外的未攔截例外）確實會讓這個合成節點也拿到自己的
  `test:start`／`test:fail`（`details.type: "test"`）——早期版本的說明誤稱它從未有
  `test:start`。這裡改用「把 `data.name` 以 `cwd` 解析後是否等於這個事件自己的
  `data.file`」判斷是不是這個合成節點，而不是拿 `data.name` 去跟呼叫端另外傳入的
  `files` 字串做原始比對（兩者可能只差一個 `./` 前綴就對不上，讓這個合成節點被誤判成
  一列真正的案例，`namePath` 直接洩漏出檔案路徑字串本身）。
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
  `passed`。一個已逾時父層之後才嘗試註冊的子測試，Node 會把它拉成與父層同層的
  `nesting`，但仍會各自補上 `test:enqueue`／`test:start`／`test:fail`，因此這裡一樣
  能正確取得一列 `cancelled`。
- 每個檔案自己的 `test:summary` 事件帶 `data.file` 與 `data.success`；一個檔案的程序在
  已回報若干案例通過後才拋出未攔截例外，該檔案自己的 `test:summary` 仍會是
  `success: false`，而案例本身仍各自回報 `test:pass`。整批最後還有一個不帶 `data.file`
  的彙總 `test:summary`：它自己不是任何單一檔案的終態，但它的 `success` 仍必須與目前
  已彙總出的每個逐檔與非葉終態一致——這個彙總讀到 `false`、但目前已知的每個檔案與非葉
  事件都讀成功，是一個真實矛盾，直接拋錯（`contradictory_file_outcome`），不是略過
  不管；這個彙總本身出現超過一次同樣直接拋錯（`duplicate_aggregate_summary`），不靜默
  保留最後一次。同一檔案若回報超過一次自己的 `test:summary`（例如呼叫端誤把同一次執行
  的事件串接了兩次），也直接拋錯（`duplicate_file_summary`），不靜默保留最後一次而蓋掉
  先前的失敗。`describe` 自己的鉤子（例如 `after`）拋錯時，Node 對那個 _suite_ 本身
  送出 `test:fail`（`data.details.type: "suite"`、`failureType: "hookFailed"`），而
  宣告在檔案**頂層**（不在任何 `describe` 內）的鉤子拋錯則送出 `test:fail`、其
  `data.details` 完全沒有 `type` 欄位（`undefined`，不是 `"suite"`）；兩者都用同一個
  `data.details.type !== "test"` 判斷式辨認，而不是只比對 `"suite"`。這類非葉失敗事件
  自己一定帶著 `data.file`；缺席視為不正常的證據，直接拋錯
  （`non_leaf_fail_missing_file`），不靜默略過。實測 Node 22.23.2 無論哪一種鉤子失敗，
  檔案自己的 `test:summary.success` 都可能仍讀到 `true`——這是非葉終端事件與檔案彙總
  之間的真實矛盾，一旦偵測到就直接拋錯（`contradictory_file_outcome`），不相信那個
  `success: true`。`mapNodeTestResults` 的預設 `processOutcomeFor` 讀取這些逐檔
  `test:summary`：有回報且 `success: true` 才算 `"completed"`；`success: false`，
  或該檔案的程序整個崩潰到連自己的 `test:summary` 都沒送出，一律是 `"failed"`，不再
  預設 `"completed"`。呼叫端仍可傳自己的 `processOutcomeFor` 覆寫（例如外部子行程結束
  碼）；不論這次執行證據本身是否已經判定失敗，只要有提供 `processOutcomeFor` 就一定
  會被呼叫，且回傳值一定會先核對落在 `"completed"`／`"failed"`／`"cancelled"` 封閉
  集合內（否則拋 `unknown_process_outcome`），再套用「只能把已判定失敗的降級維持
  失敗、不能把它升回 `"completed"`」這條規則——不是一遇到已判定失敗就直接短路回傳
  `"failed"`、從此不驗證呼叫端到底傳了什麼值進來。
- `namePath` 由 `test:start` 事件依 `nesting` 深度重建祖先鏈，涵蓋 suite 與 case 兩種
  節點（只有最終輸出的那一列會被篩成單純 case）；兩層巢狀 `describe` 包一個 `it` 時，
  原生只有最深層那個案例的終端事件 `data.details.type` 是 `"test"`，兩層 `describe`
  皆為 `"suite"`，因此只會轉出 1 案、`namePath` 長度 3（兩層 suite 名加葉案名），不會把
  祖先 suite 本身也算成額外案例。

`files` 同時也是每個檔案狀態的**獨立分母**：`mapNodeTestResults` 回傳的 `files` 一定
恰好對應到呼叫端傳入的這份清單，與哪些檔案真的出現在 `tests` 無關——一個完全沒有命中
任何案例的追蹤檔案（程序在送出任何事件前就崩潰）仍會在 `files` 裡出現一列
`status: "failed"`，而不是整列消失；任何案例引用的檔案若不在這份清單裡，也會被拒絕
（`unexpected_file`），不會被靜默併入別的檔案。這份清單本身若重複同一個檔名兩次，
`files` 輸出也會對應出現兩列（Vitest 的 `testModules` 同理，見下方），而不是被內部的
`Map` 悄悄去重成一列；兩列是否該被判為 `duplicate_file` 留給 `verifyOfflineReport`
對照計畫判定。

`collectNodeTestIdentities(registrations, files, { cwd })` 回傳每個登記樹葉節點的
`{file, namePath}`，不帶 `status`。真實 `test:enqueue` 事件流裡，同一層兩個以上的
sibling suite 彼此之間沒有任何親代參照，且彼此交錯送出（兩個平行 `describe` 要等彼此
都先各自送出自己這一層的 `test:enqueue` 後，才會輪流送出各自子項的 `test:enqueue`，
而不是各自深度優先、一次送完整棵子樹）；只認 `(file, nesting)`「這一層目前看到的最後
一個名字」的單一堆疊，會把後一個 sibling 的子案例錯配成前一個 sibling 自己的子案例。
這不是換一種讀佇列順序就能修補的 bug：要正確還原親代關係，根本需要真實的親代資訊，而
平的 `test:enqueue` 事件流從不提供。登記樹的每個 `describe` 節點改在收集攔截當下，用
真正同步的呼叫巢狀（而不是任何事後從事件流重建的堆疊）記下自己的 `children`，因此兩個
平行 sibling 的子案例天生就分別掛在各自正確的親代底下，不存在上述錯配的可能。
`.test.mjs`／`test_*.py` 的既有 `testRow` schema 不接受多餘欄位，帶了 `status` 或非
`.test.ts` 檔帶 `testId` 都會被 `buildOfflinePlan` 拒絕。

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
- `testModule.state()`（封閉集合 `"passed" | "failed" | "skipped" | "pending" |
"queued"`）是該檔案自己的程序終態，與它底下案例各自的 `result().state` 無關：一個
  檔案的 `afterAll` 丟例外時，底下每個案例仍可能各自回報 `passed`，但
  `testModule.state()` 會是 `"failed"`。`mapVitestTestResults` 先核對這個值落在上述
  封閉集合內，任何不在其中的回傳值（例如未來版本新增的狀態字串）一律拋錯
  （`unknown_module_state`），不會被靜默折成 `"failed"`；確認落在集合內後，預設
  `processOutcomeFor` 只有 `"passed"` 才算 `"completed"`，其餘一律 `"failed"`，不再由
  逐案狀態反推檔案是否完成。

`collectVitestTestIdentities(testModules)` 回傳同一批任務的 `{file, namePath,
testId}`，不帶 `status`；由於只讀 `testCase.options`／`.id`／`.name` 與祖先鏈，呼叫在
`ctx.start()` 之前（案例都還是 `pending`）一樣安全。

兩次呼叫 `ctx.start()`（一次當收集、一次當執行）從來不是真正獨立的收集：第一次呼叫
本身就會完整執行每個案例本體，等同把「收集」偷換成「又跑一次、只是這次的結果被丟
掉」。Vitest 4.1.4 的 `Vitest` 執行個體另外公開 `ctx.collect(filters?, options?)`：
實測對同一份 fixture 呼叫 `await ctx.collect()`，回傳的 `testModules` 每個案例與其
`testModule` 自己都讀 `state(): "pending"`（即使宣告為 `skip`／`todo` 的案例在收集
階段也只是 `options.mode` 帶著 `skip`／`todo`，尚未真正執行任何斷言），這才是貨真
價實、從不執行案例本體的收集呼叫；之後再對同一個（或另一個）`ctx` 呼叫 `ctx.start()`
取得被評分的執行結果。`collectVitestTestIdentities` 對 `ctx.collect()` 回傳的
`testModules` 一樣安全（仍然只讀 `testCase.options`／`.id`／`.name` 與祖先鏈），不需
要先執行過一次才能呼叫。

呼叫端若在同一個 in-process `node --test` 行程中（而非獨立子行程）呼叫
`ctx.start()`，須注意 Vitest 在偵測到任一案例失敗時會把 `process.exitCode` 設成 `1`
當成自己的回報副作用；這會外洩到外層 `node --test` 行程本身的結束碼。本模組的測試已
驗證並示範：每次 `ctx.close()` 之後把 `process.exitCode` 還原成呼叫前的值即可隔離。
這不是本模組要解決的問題（純函式不碰 `process.exitCode`），但值得記在這裡避免下一個
呼叫端重踩。

### Python `unittest`

先用 `TestLoader` 獨立預收 `TestCase.id()`。將 `collectPythonTestIdentities(file, testIds)`
回傳的 `{file, namePath}` 交給 `buildOfflinePlan`。執行後呼叫
`mapPythonTestResults(file, testIds, outcome, processOutcome)`，再將 `{files, tests}`
交給 `verifyOfflineReport`。[收據入口](offline-receipt.mjs) 的 `encodeOfflineReceipt`
逐檔原樣傳入這四個參數。程序終態必填，測試列只取自執行結果。預收清單不參與
父子關係判定，也不會過濾非預期案例。

**直接案例**在預收、實跑和收據中都用 `namePath: [TestCase.id()]`。唯一的元素保留
完整原生字串，包含模組、類別、所有空白及句點。例如 `["pkg.Sample.test_end."]`
與 `["pkg.Sample.test_end"]` 是兩案。動態方法名可以含句點，無法單靠句點判定層級。
空字串或全空白的 ID 仍拒絕。舊版分段列與新版的識別鍵不同，接線時須用同版轉換器
重新預收、建立計畫及產生收據，不能沿用舊摘要。

`setattr` 可註冊 `test_a extra`，也能註冊看起來和子測試
完全相同的 `test_a extra (pair=(1, (2, 3)))`。不可從空白、括號或最長前綴猜測歸屬。
同一 ID 實跑兩次就保留兩列。漏跑由核對端報 `missing_test`，同一案例重跑則報
`duplicate_test`。

| `outcome` 欄位                            | 原生來源與列格式                                                      | 結果                       |
| ----------------------------------------- | --------------------------------------------------------------------- | -------------------------- |
| `successes`                               | 自訂 `TestResult.addSuccess` 逐次附加 `test.id()`                     | `passed`                   |
| `failures`、`errors`                      | 直接 ID 或下述執行事件                                                | `failed`                   |
| `skipped`                                 | 直接 ID 或下述執行事件                                                | `skipped`                  |
| `expectedFailures`、`unexpectedSuccesses` | 各自的直接 ID                                                         | 依序為 `todo`、`failed`    |
| `started`                                 | `startTest(test)` 依呼叫順序記錄的 `test.id()` 陣列，有執行事件時必填 | 只供核對，不能當成通過證據 |

**執行事件**只在 `failures`、`errors`、`skipped` 使用。Python 3.12.3 的完整採集例
見 [python-case-identity.test.mjs](python-case-identity.test.mjs) 的 `Result`。
在 `startTest` 記住各清單的長度，`stopTest` 只處理本次增加的原生物件。

- 本案的直接錯誤或跳過可記成 `{id, run}`。`run` 是本次 `startTest` 在 `started`
  的零起算位置，只用於關聯同一次執行的多筆事件。即使重跑同一個物件，也要分別記錄。
- 遇到 `unittest.case._SubTest`，先核實 `item.test_case is test`，再記成
  `{id: item.id(), parentId: item.test_case.id(), run}`。不可只送子測試的顯示字串。
  轉換端核對 `started[run]` 與原生父 ID，並驗證顯示 ID 以該完整父 ID 和空白開頭。
  訊息、巢狀參數及其括號不參與解析。父關係缺失或矛盾時拒絕該事件。
- 同次執行若同時有子測試跳過及其他失敗，合成一列 `failed`。有 `started` 時，
  所有輸出列的 ID 及重複次數必須與它吻合。`testsRun`、`wasSuccessful()`、成功的
  子測試都不能替代 `addSuccess`。
- 類別或模組的 fixture 可能在開始案例之前或結束之後失敗。將 `errors` 或 `skipped`
  中的 `unittest.suite._ErrorHolder` 送為 `{fixtureId: item.id()}`，整檔強制
  `failed`，不新增案例。若完全沒有案例結果，仍拒絕為 `no_python_results`。

#### VOICE-E2E-CI-001-DEV-12 驗證紀錄

基準為 #4162 的 `3dfcf5836e8b3cb5b4b4bfa48dea51f2bb297e2d`。重現測試版
`7f928a1f3a7c3dd94a771772d9f47ca347e833ef` 僅新增
[python-dotted-identity.test.mjs](python-dotted-identity.test.mjs)，修正及回歸版本為
`50807df4ebeefeb64a7dd8a4ae06304f2346d64a`。Node 22.23.2、Python 3.12.3、
Vitest 4.1.4。工作樹證據位於 `.local/VOICE-E2E-CI-001-DEV-12/`，以程式版 SHA
前九碼分目錄，退出碼見各目錄的 `exit.log`。交審 SHA 另由 handoff 記錄。

```sh
ci=tests/e2e/voice-audio/ci
timeout 30s node --test "$ci/python-dotted-identity.test.mjs"
timeout 60s node --test "$ci"/{python-*-identity,offline-results,offline-receipt,discovery,discovery-paths}.test.mjs
timeout 90s node --test "$ci"/*.test.mjs
```

| 驗收情境         | 原始碼與結果                                                                                                                                                                                                                                                     | 證據與範圍                                                                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 動態方法         | `setattr` 註冊三案，`unittest.defaultTestLoader.loadTestsFromTestCase` 取得原生 ID。`collectPythonTestIdentities` → `buildOfflinePlan` 舊版僅接受 `test_a extra`，另外兩案在 `namePath[3]` 報 `empty_value`。`pythonNamePath` 改用單一完整 ID 後三案皆可建計畫。 | `timeout 15s node .local/VOICE-E2E-CI-001-DEV-12/3dfcf5836/probe.mjs`。基準與修正目錄的 `probe.log` 分別退出 1、0。相同新增測試的 `dotted.tap` 從 1 過 5 敗變為 6 過 0 敗，均無略過。 |
| 分母與缺案       | 獨立 Python 程序實跑，經 `mapPythonTestResults` → `verifyOfflineReport` 應跑、實跑、通過各 3。加入 `test_end` 和 `test_rate 1.5` 反序跑為 5/5。分別少跑 `test_end.` 或 `test_rate 1..5` 都為 2/3，`missing.tests` 列出完整缺案。                                 | 修正版 `dotted.tap` 第 1–3 案。檔案路徑與候選欄位為樣本，計畫在實跑前建立。                                                                                                           |
| 重跑、跳過及失敗 | 重跑保留 4 列且重複者不計分。原生 skip、fail 各一輪，均只給其餘 2 案分數。空白 ID 及空白路徑元素仍拒絕。                                                                                                                                                         | 同檔第 4–6 案。未更動 `discovery.mjs` 的通用非空檢查。                                                                                                                                |
| 原生歸屬與收據   | `python-case-identity.test.mjs`、`offline-results.test.mjs` 保留含空白 ID、子測試父案例及 fixture 失敗回歸。`offline-receipt.test.mjs` 以合成執行器輸入走正式編碼與收據核對，混合三種執行器全跑 5/5，漏跑時列出 `pkg.sample.Call.test_rate 1..5`。               | 修正版 `scoped.tap` 89/89，`ci.tap` 152/152，均退出 0，失敗、取消、略過與 todo 各 0。                                                                                                 |
| 接回與待驗       | 母卡 `VOICE-E2E-CI-001` 的 COMPOSE 由上述預收、計畫及 `encodeOfflineReceipt`／`verifyOfflineReceipt` 接回。                                                                                                                                                      | 僅離線單元驗證。Codex2 獨審、同 SHA CI 及合併 dev 由候選流程記錄。母卡 hosted 與外部驗收保留。                                                                                        |

#### VOICE-E2E-CI-001-DEV-11 驗證紀錄

原始基準 `9a8bb30747fac7815b3fc916050d6d2adac74d11` 已含 #4155
（`7e16eeaac65b84868dec99353d71e68c4c916972`）。重現版
`06ebe0902d61fe7270e51aec3c20c47ddf9da5ad` 只加測試，初次修正及新增回歸見
`a0cc838ce17e661b3c51fd7f45bee79939e1b099`。從已推送的
`42bdda44cbd844743b94da7c4950112b11dbc96c` 重現既有探針失敗後，合併
`origin/dev` 的 `8af22fb3666c05851536366e6dca23717ebca70c`，探針修正見
`6fee863f6a25bcc2143aad77256f09a42fb77f9f`。

Node 22.23.2 透過不同的 `python3 -B -c` 程序分開預收及執行 Python 3.12.3 的
真實 `unittest`。測試檔路徑與候選欄位為離線樣本，使用正式轉換、建計畫與核對函式。
從 repo 根目錄執行下列命令。工作樹證據在 `.local/VOICE-E2E-CI-001-DEV-11/`，
各版以 SHA 前九碼分目錄，退出碼見 `exit.log`。

```sh
ci=tests/e2e/voice-audio/ci
timeout 30s node --test "$ci/python-case-identity.test.mjs"
timeout 45s node --test "$ci/offline-results.test.mjs"
timeout 90s node --test "$ci"/*.test.mjs
```

| 觸發情境                   | 正式路徑與結果                                                                                                                                                                                                        | 證據與限制                                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 預收短名只跑長名           | 舊 `pythonSubtestParentId` 把 `test_a extra` 改成 `test_a`，誤報 1/1 通過。`pythonExecutionRows` 保留長名後，短名列入缺案，回報 `missing_test` 和 `unexpected_test`，執行與通過均為 0                                 | `9a8bb3074/before.tap` 第 1 案，退出 1。修正後 `6fee863f6/focused.tap` 第 1 案，退出 0                  |
| 分別實跑、同前綴與反序     | 舊版單跑長名即錯。`collectPythonTestIdentities`、`mapPythonTestResults`、`buildOfflinePlan`、`verifyOfflineReport` 串接後，單跑各 1/1，兩種順序皆 2/2                                                                 | 同上兩份 TAP 第 2 案                                                                                    |
| 原生歸屬與歧義             | 顯示 ID 與直接案例相同仍能歸回含空白父案例。巢狀參數、訊息、跳過與清理失敗按次合併，父 ID、執行序號或開始清單矛盾時拒絕                                                                                               | `6fee863f6/focused.tap` 第 3–5、8 案。交審版第 8 案另驗移除父 ID 後拒絕                                 |
| 重複與 fixture             | 直接案例或帶子測試的父案例重跑均保留兩列且不給分。`tearDownClass` 失敗只降級檔案                                                                                                                                      | 同上第 6–7 案。共 8 過、0 敗、0 略過                                                                    |
| 既有探針的跳過與失敗子測試 | `offline-results.test.mjs` 的 `runPythonProbe` 原只傳 `t.id()`，跳過的父案例缺席，巢狀參數變成方法名。改以 `startTest`、`stopTest` 核實原生父物件，傳入 `started`、`run`、`parentId` 後分別得到 `skipped` 與 `failed` | `42bdda44c/ci.tap` 第 107–108 案失敗，`6fee863f6/probe.tap` 第 33–34 案通過                             |
| 既有探針的 fixture 錯誤    | `_ErrorHolder` 原被算為第 2 案。依型別傳入 `{fixtureId}` 並核對原始事件，只留下 1 案通過，檔案失敗。未知程序終態仍拒絕                                                                                                | `42bdda44c/ci.tap` 第 109 案失敗，`6fee863f6/probe.tap` 第 35–36 案通過。共 41 過、0 敗、0 略過，退出 0 |
| 離線整體回歸               | 舊探針 143 過、3 敗、0 略過。遷移後 146 過、0 敗、0 略過                                                                                                                                                              | `42bdda44c/ci.tap` 退出 1，`6fee863f6/ci.tap` 退出 0。交審 SHA 及同版重跑紀錄見任務 handoff             |

以上介面取代下方舊版退修紀錄中的空白截斷做法。待 Codex2 同版獨審、
CI 及合併 dev 後，由原卡 `VOICE-E2E-CI-001` 從上述收據入口接回分母核對與外部驗收。
本次不改共用 workflow，未執行 hosted 或通話驗收。

### 共用

`fileStatus` 是三種來源共用的終態判定：`processOutcome` 必須是封閉集合
`"completed"`／`"failed"`／`"cancelled"` 其中之一，其他任何值（含 `undefined`、
呼叫端自訂的字串如 `"crashed"`）一律拋 `unknown_process_outcome`，不會被靜默當成
`"failed"`。`groupFiles` 內部也不再用 `Map` 由 `files` 清單建索引：`files` 參數本身
原封不動地逐一映出一列，同一個檔名出現兩次就會有兩列，由 `verifyOfflineReport`
對照計畫去判是否為 `duplicate_file`。

`filesFromTests(tests)` 回傳去重排序後的檔案清單字串陣列。**這只是方便工具，絕不能
拿來當 `buildOfflinePlan` 的 `files`**：把計畫的檔案分母建在同一批 `tests` 身上，等於
讓計畫跟報告永遠自己跟自己一致，無法偵測「樹上明明有這個檔案、但這次完全沒收到任何
案例」的真實缺檔。`files` 必須來自獨立的 `discoverOfflineFiles(trackedFiles)`
（COMPOSE 對候選乾淨 checkout 的完整檔案樹），`buildOfflinePlan` 既有的
`covered.size === files.length` 檢查才真的能拒絕 `file_set_mismatch`（見 README.md
第 29 點、[discovery.mjs](discovery.mjs) 的既有實作；本卡 write_scopes 不含該檔，這裡
不改它）。

`assertRunnerVersion(name, expected, actual)` 在收集與執行不是同一個鎖定版本時丟出
`EvidenceError`（`version_mismatch`），**兩邊都必須是非空字串**：`undefined`／`""`
對 `undefined`／`""` 這種「兩邊都沒填版本」也會被拒絕，不會因為兩個缺失值剛好相等
就放行。呼叫端應在把兩次呼叫的結果交給 `buildOfflinePlan`／`verifyOfflineReport`
之前呼叫它比對鎖定版本與實際量到的版本（例如 `process.version`、
`vitest --version`、`python3 --version` 的輸出），而不是從結果反推版本是否一致。

## 前兩輪退修（Codex，候選 b6c1a380c → 07b7b4e1b）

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

## 本輪四項退修

Gemini2 對修正候選 `c0164232c8196df505f587633bb9a624672d0c21`（同一 PR #4051）的同版
獨審，認定下列四項缺陷連續兩輪（Codex 與 Gemini2）未消除，依
[AI_COLLABORATION_GUIDE.md §0.7](../../../../AI_COLLABORATION_GUIDE.md) 退回；逐項對照
舊版重現與新版 `56ee87b691706c978028eca97bf2e6f1983f67ad` 的修正結果，重現均走正式
`mapPythonTestResults`／`mapNodeTestResults`／`mapVitestTestResults` 與
`discovery.mjs` 的 `buildOfflinePlan`／`verifyOfflineReport`。此表先前誤引一個已被
amend 取代、非 HEAD 祖先的暫存 SHA（`d7c470789...`）；已訂正為這個真正提交、HEAD 的
直接父提交的 SHA。

| #   | 觸發情境                                                  | 原始碼依據與修改位置                                                                                  | 舊版 `c0164232c` 重現                                                                                                                                                                                                                                                                                                                                                                                                                                          | 新版 `56ee87b691706c978028eca97bf2e6f1983f67ad` 結果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 命令、退出碼與證據                                                                                                                                                                                                                                                                             |
| --- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Python 重複實跑判過／非預收錯被吞／subTest 失配           | `pythonSubtestParentId`／`pythonExecutionRows`／`mapPythonTestResults`（offline-results.mjs）         | 真 `python3 -B -c`：`TestSuite([test_a, test_a])` 得 `successes=[id,id]`，舊版對 `testIds.map` 去重後只回 1 列 `passed`（違驗收 README.md:31 的「保留所有回報列與重複項」）；`tearDownClass` 拋錯得 `errors=["tearDownClass (__main__.X)"]`，舊版只遍歷 `testIds` 且預設 `processOutcome="completed"`，該錯誤被整個忽略；`subTest(pair=(1, 2))`／`subTest(msg="m (x)", pair=(1, 2))` 的後綴含嵌套括號，`/^(.+) \([^()]*\)$/` 失配，拋 `unresolved_python_case` | `tests` 直接由 `outcome` 各分類逐筆轉出，不經 `testIds` 過濾或去重：`aTwice` 正確得 2 列 `passed`（供 `verifyOfflineReport` 判出 `duplicate_test`）；`pythonSubtestParentId` 改用「第一個空白前」取代正規表示式，`setUpClass`／`tearDownClass`／`setUpModule`／`tearDownModule` 的 `_ErrorHolder` id 被識別為固定方法失敗，強制整份 `files` 為 `failed`（即使其中真正案例讀到 `passed`）；嵌套括號與 `[msg]` 皆正確折疊回父案例                                                                                                                                                                                                                                                                                         | `timeout 90s node --test offline-results.test.mjs` 內嵌 `python3 -B -c`，退出 0，見 `.local/VOICE-E2E-CI-001-DEV-3/56ee87b69/offline-results.tap` 第 19、20、21 案                                                                                                                             |
| 2   | 檔案終態殘留預設 completed、重複檔去重、未拒未知/矛盾終態 | `fileStatus`／`groupFiles`／`nodeFileOutcomes`／`mapVitestTestResults`（offline-results.mjs）         | `mapPythonTestResults` 的 `processOutcome` 第 4 參數仍預設 `"completed"`；`groupFiles` 用 `new Map(files.map(...))` 對重複檔名去重，`files=[f,f]` 只回 1 列；Node `describe` 的 `after()` 拋錯送出 `test:fail(details.type:"suite", failureType:"hookFailed")`，實測 Node 22.23.2 該檔自己的 `test:summary.success` 仍 `true`，舊版未核對，靜默報 `"completed"`；Vitest `testModule.state()` 若回傳未知字串，舊版三元運算靜默折成 `"failed"`，未拋錯           | 移除 Python 的預設值，未顯式提供即因 `fileStatus` 的封閉集合檢查拋 `unknown_process_outcome`；`groupFiles` 改為原封不動映出 `files` 清單的每一項，不經 `Map` 去重；`nodeFileOutcomes` 新增 suite 層 `test:fail` 偵測，與看似成功的 `test:summary` 矛盾時拋 `contradictory_file_outcome`，同檔重複 `test:summary` 拋 `duplicate_file_summary`；`mapVitestTestResults` 先核對 `state()` 落在封閉集合內，否則拋 `unknown_module_state`                                                                                                                                                                                                                                                                                     | 同上，第 9、10、11、12 案                                                                                                                                                                                                                                                                      |
| 3   | 分母仍不獨立                                              | `offline-results.test.mjs` 的 Node／Vitest 測試本身（非 production 邏輯缺陷，而是測試未示範正確用法） | 舊版 Vitest 測試連跑兩次 `ctx.start()`（第一次「收集」其實已完整執行案例本體）充當收集與執行；it.each 測試用 `filesFromTests(identities)` 當計畫 `files`，使分母永遠等於 `tests` 本身，無法偵測漏檔                                                                                                                                                                                                                                                            | 改用 Vitest 4.1.4 公開的 `ctx.collect()`：驗證回傳的 `testModules` 全數讀 `state(): "pending"`，確認從未執行任何案例本體；之後才獨立呼叫 `ctx.start()` 取得被評分的執行結果。it.each 測試與新增的 Node／Vitest 端到端測試改用 `discoverOfflineFiles(trackedFiles)` 當計畫 `files`，對只命中一部分追蹤檔案的真實執行正確拋 `file_set_mismatch`                                                                                                                                                                                                                                                                                                                                                                           | 同上，第 13、14、18、26 案。**訂正（第三輪）**：此列當時只處理 Vitest 測試本身用法，`offline-results.mjs` 自己的 `collectNodeTestIdentities` 仍透過 `nodeTestRows` 從 `test:start`／執行結果反推身分，Node 側分母本身並未真正獨立；該製作碼缺陷由第三輪第 3 列修正，見下方「第三輪四項退修」表 |
| 4   | Node 巢狀 describe 仍轉出 suite 成為多餘案例              | `nodeTestRows`（offline-results.mjs，重寫為 `nodeEnqueuedTypeQueues`＋`nodeTerminalStatusQueues`）    | 真跑 `describe("outer",()=>describe("inner",()=>it("leaf",()=>{})))`：原生 `leaf` 的 `test:pass.details.type` 為 `"test"`，`inner`／`outer` 為 `"suite"`，但舊版 `nodeTestRows` 只要是 `test:pass`／`test:fail` 事件就推進 `rows`，不論其 `details.type`，於是轉出 3 列而非 1 列                                                                                                                                                                               | 改讀 `test:enqueue` 事件自己的 `data.type`（唯一帶這個欄位的事件，且在任何案例本體執行前就送出）：只有 `type === "test"` 的節點才會成為一列案例，`"suite"` 一律略過；對葉案快照跑 `verifyOfflineReport` 正確得 `offlinePassed:true`，不再出現 `unexpected_test`。**訂正（第三輪）**：此列當時誤引「同上，第 16 案」為驗證依據——第 16 案在當時 26 案版本其實是 **Vitest** 的兩層巢狀 `describe` 測試，並非任何 Node 專屬回歸；這次修正本身（讀 `test:enqueue` 自己的 `data.type`）對簡單兩層巢狀是對的，但從未有真正跑過真實 Node `describe` 巢狀並核對 `verifyOfflineReport` 的回歸，也遺漏了一個不經其修正邏輯也會出錯的同名鍵衝突（suite 與同名 sibling test 共用同一 statusQueues 鍵），兩者均由第三輪第 2、4 列補上 | 同上；真正的 Node 巢狀 describe 回歸與同名鍵衝突見下方「第三輪四項退修」表第 2、4 列與第 13、15 案                                                                                                                                                                                             |

## 第三輪四項退修

Gemini2 對候選 `56ee87b691706c978028eca97bf2e6f1983f67ad`（同一 PR #4051）的同版獨審，
認定下列四項缺陷連續兩輪未消除或屬新發現，依
[AI_COLLABORATION_GUIDE.md §0.7](../../../../AI_COLLABORATION_GUIDE.md) 退回；逐項對照
舊版重現與新版 `20df83234201c006bfea784b16d5d5875936b606` 的修正結果，重現均走正式
`mapPythonTestResults`／`mapNodeTestResults`／`mapVitestTestResults` 與 `discovery.mjs`
的 `buildOfflinePlan`／`verifyOfflineReport`。

| #   | 觸發情境                                                                                                             | 原始碼依據與修改位置                                                                                                                     | 舊版 `56ee87b69` 重現                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 新版 `20df83234` 結果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 命令、退出碼與證據                                                                                                                                    |
| --- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 檔案終態仍可被頂層鉤子失敗或 `processOutcomeFor` 升格為通過                                                          | `nodeFileOutcomes`／`mapNodeTestResults`／`mapVitestTestResults`／`mapPythonTestResults`（offline-results.mjs）                          | 真跑 `test("ok",()=>{}); after(()=>{throw new Error("boom")});`：Node 22.23.2 對這個**檔案頂層**（非 `describe` 內）的鉤子失敗送出 `test:fail`，但其 `details` 完全沒有 `type` 欄位（`undefined`，不是 `"suite"`）；舊版 `nodeFileOutcomes` 只認 `details.type==="suite"`，這類失敗被完全忽略，逐檔 `test:summary.success` 仍 `true`，`mapNodeTestResults` 回 `files:[{status:"passed"}]`。另外，`mapNodeTestResults`／`mapVitestTestResults` 傳入 `processOutcomeFor:()=>"completed"` 時，會把本已判定失敗的檔案／模組靜默升格為 `"completed"`；Vitest 一側 `moduleStateFor` 又用 `new Map(relativeModuleId)` 儲存，同名重複模組 `[failed,passed]` 的後者會覆寫前者。Python `mapPythonTestResults` 第 555 行 `fixtureFailed ? "failed" : processOutcome` 在 `fixtureFailed` 為真時繞過 `PROCESS_OUTCOMES` 檢查，傳入 `undefined`／`"bogus"` 不拋錯 | `nodeFileOutcomes` 的非葉失敗偵測改為 `details.type !== "test"`（涵蓋 `"suite"` 與 `undefined` 兩種），與逐檔 `test:summary` 矛盾一律拋 `contradictory_file_outcome`；`mapNodeTestResults`／`mapVitestTestResults` 的 `outcomeFor` 改為「本次執行證據已判定失敗時直接回傳 `"failed"`，`processOutcomeFor` 只能再往下降級，不能把它升回 `"completed"`」；Vitest 的模組終態改用與 `testModules`／`files` 同序的陣列索引取代以 `relativeModuleId` 為鍵的 `Map`，同名不同實例各自保留自己的狀態；`mapPythonTestResults` 一開始就驗證 `processOutcome` 本身落在 `PROCESS_OUTCOMES`，不論 `fixtureFailed` 與否 | `timeout 90s node --test offline-results.test.mjs`，退出 0，見 `.local/VOICE-E2E-CI-001-DEV-3/20df83234/offline-results.tap` 第 11、12、18、19、29 案 |
| 2   | `nodeTestRows` 的 enqueue／terminal 佇列以 `(file, nesting, name)` 為鍵共用，同名 suite 與 sibling test 互相污染終態 | `nodeEnqueuedTypeQueues`／`nodeTerminalStatusQueues`／`nodeTestRows`（offline-results.mjs）                                              | 真跑 `describe("foo",()=>{it("inside",()=>{})}); test("foo",()=>{throw new Error("fail")});`：`describe("foo")` 與 `test("foo")` 共用鍵 `(file,0,"foo")`；舊版 `nodeTestRows` 遇到類型非 `"test"`（suite）的佔用時只 `continue`、沒有同步把它在 `statusQueues` 裡的那一筆終態一併取出，導致下一個同鍵的 `test("foo")`（真的失敗）錯誤吃到 `describe("foo")` 自己（通過）的終態，回 `{namePath:["foo"],status:"passed"}`                                                                                                                                                                                                                                                                                                                                                                                                                             | `nodeTestRows` 現在對每個 `test:start` 無論其類型為何，都同步從 `typeQueues`／`statusQueues` 各取出一筆（保持兩個佇列按發生順序對齊），只有在真正類型為 `"test"` 時才推入一列案例；`test("foo")` 正確得 `failed`，`describe("foo")` 內的 `it("inside")` 正確得 `passed`，兩者互不污染                                                                                                                                                                                                                                                                                                                    | 同上，第 13 案                                                                                                                                        |
| 3   | 分母仍不獨立——Node 側 `collectNodeTestIdentities` 仍共用 `nodeTestRows` 這個執行讀取引擎                             | `collectNodeTestIdentities`（offline-results.mjs，改為獨立的 `test:enqueue`-only 實作）、`offline-results.test.mjs` 第 1、3、13 案呼叫處 | 舊版 `collectNodeTestIdentities` 直接呼叫 `nodeTestRows`（從 `test:start`／`test:pass`／`test:fail` 反推狀態，只是回傳前丟棄 `status`），structurally 與 `mapNodeTestResults` 共用同一套執行證據讀取邏輯；`offline-results.test.mjs` 把單次 `runNodeFixture` 的同一個 `events` 同時送進 `collectNodeTestIdentities` 與 `mapNodeTestResults`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `collectNodeTestIdentities` 改為純粹只讀 `test:enqueue`（README.md:46 所述「攔截這批平面 `node:test` 註冊」的收集階段憑證），對任何 `test:start`／`test:pass`／`test:fail`／`test:summary` 事件混入其 `events` 參數直接拋 `execution_event_in_collection`；整批檔案自己的合成 `test:enqueue`（`data.name` 恰為解析後的檔案字串本身）被排除。`offline-results.test.mjs` 新增 `registrationEventsOnly()` 輔助，三處呼叫改餵這個純註冊子集給收集，另外的 `mapNodeTestResults` 呼叫改餵完整 `events`，兩者輸入結構上互斥                                                                                     | 同上，第 1、3、13、15 案                                                                                                                              |
| 4   | 缺 Node 專屬巢狀 `describe` 端到端回歸，且前輪表格誤引「第 16 案」與一個已被 amend 取代的非祖先 SHA                  | `offline-results.test.mjs`（新增測試）、`offline-results.md`（第二輪表格與引用本身）                                                     | 前輪（`c0164232c`→`56ee87b69`）只新增了讀 `test:enqueue.data.type` 的修正本身，從未新增一個真正跑過真實 Node `describe` 巢狀並核對 `verifyOfflineReport` 的回歸測試，表格卻聲稱「同上，第 16 案」為驗證依據——第 16 案在當時 26 案版本其實是 **Vitest** 的兩層巢狀 `describe` 測試。另外，前輪 md 把自己（當時實際提交的 `56ee87b691706c978028eca97bf2e6f1983f67ad`）誤記成一個稍早已被 `git commit --amend` 取代、從未成為 HEAD 祖先的暫存 SHA `d7c4707899d3fa7e0299ea49d1003ba9d5365aa4`                                                                                                                                                                                                                                                                                                                                                           | 新增一個 Node 專屬測試：真的對 `describe("outer",()=>describe("inner",()=>it("leaf",()=>{}))))` 跑 `collectNodeTestIdentities`／`mapNodeTestResults`／`buildOfflinePlan`／`verifyOfflineReport` 全鏈，且直接在 `tests/e2e/voice-audio/ci/__offline_fixture__/` 底下的真實 repo 相對路徑上執行（不經 `asRepoFile`／`remapRows` 的 tmpdir 字串代換），得 1 案 `namePath:["outer","inner","leaf"]`、`offlinePassed:true`；本文件上方「本輪四項退修」表與本段的 SHA／案號引用均已訂正                                                                                                                        | 同上，第 15 案                                                                                                                                        |

## 第四輪四項退修

Gemini2 對候選 `9b2f6bc64d232426b8b38c87c930d4fb4cf34e45`（同一 PR #4051）的同版獨審，
認定下列四項缺陷連續兩輪未消除或屬新發現，依
[AI_COLLABORATION_GUIDE.md §0.7](../../../../AI_COLLABORATION_GUIDE.md) 退回；逐項對照
舊版重現與新版 `700f107ebc62338465b9136b1e07fcc116d2aaa3` 的修正結果，重現均走正式
`mapPythonTestResults`／`mapNodeTestResults`／`mapVitestTestResults` 與 `discovery.mjs`
的 `buildOfflinePlan`／`verifyOfflineReport`。

| #   | 觸發情境                                                                                                                                                                                                                                                | 原始碼依據與修改位置                                                                                                                                                | 舊版 `9b2f6bc64d23` 重現                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 新版 `700f107ebc62338465b9136b1e07fcc116d2aaa3` 結果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 命令、退出碼與證據                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 檔案終態邊界未收齊：無 `data.file` 的彙總 `test:summary` 讀到矛盾值被略過；`processOutcomeFor` 已判定失敗時被短路、從未呼叫／驗證                                                                                                                       | `nodeFileOutcomes`／`mapNodeTestResults`／`mapVitestTestResults`（offline-results.mjs）                                                                             | (a) 真跑一個單純通過的檔案，竄改真實事件裡那個無 `data.file` 的彙總 `test:summary` 為 `success:false`（其餘不動）：舊版 L289（`if (typeof data?.file !== "string") continue;`）直接略過，仍回 `files:[{status:"passed"}]`；對非葉 `test:fail` 缺 `data.file` 也同樣靜默 `continue`。(b) 已判定失敗（`test:summary.success:false`）的檔案傳入 `processOutcomeFor:()=>"bogus"` 或 `()=>undefined`：舊版 `outcomeFor` 在 `intrinsic==="failed"` 時直接 `return "failed"`，從未呼叫／驗證 `processOutcomeFor` 的回傳值，不拋 `unknown_process_outcome`                                                                                                                                                                                                                                | `nodeFileOutcomes` 新增對這個彙總事件自己 `success` 的核對：讀到非 `true`、但目前已知每個逐檔與非葉事件都讀成功時拋 `contradictory_file_outcome`；這個彙總或任一非葉 `test:fail` 缺 `data.file` 均拋錯（`duplicate_aggregate_summary` 的重複保護同時補上）。Node／Vitest 的 `outcomeFor` 改為：有提供 `processOutcomeFor` 就一定呼叫，且回傳值一定先核對落在 `PROCESS_OUTCOMES`（否則拋 `unknown_process_outcome`），再套用「本次證據已判定失敗時只能維持失敗、不能被升格」                                                                                                                                                                                                                         | `timeout 90s node --test offline-results.test.mjs`，退出 0，見 `.local/VOICE-E2E-CI-001-DEV-3/700f107eb/offline-results.tap` 第 11、12、13、16、26 案 |
| 2   | `nodeTestRows` 遇到 `before()` 取消、從未註冊的子案例與一個無關 sibling 同名巢狀 `describe` 共用同一個鍵時，整列消失                                                                                                                                    | `nodeTestRows`（offline-results.mjs）                                                                                                                               | 真跑 `describe("s1",()=>{before(()=>{throw...}); it("leaf",()=>{})}); describe("s2",()=>{describe("leaf",()=>{it("x",()=>{})})});`：`s1>leaf` 從未送出 `test:enqueue`，只送出 `test:start`／`test:fail(details.type:"test",failureType:"cancelledByParent")`；`s2` 的巢狀 `describe("leaf",...)` 送出 `test:enqueue(type:"suite")`。兩者共用鍵 `(file,1,"leaf")`，舊版 `const type = enqueuedType ?? terminal?.type;` 讓 `s1>leaf` 的 `test:start` 優先吃到 enqueue 佇列裡屬於 `s2` 的 `"suite"`，`type!=="test"` 被整列跳過，`mapped.tests` 只剩 `["s2","leaf","x"]`                                                                                                                                                                                                             | `nodeTestRows` 改為 `const type = terminal?.type ?? enqueuedType;`（終端事件自己的 `details.type` 優先，只有終端事件缺席才退回 enqueue 的 `type`）；兩個佇列仍同步各取一筆保持對齊。`s1>leaf` 正確得自己一列 `cancelled`，`s2>leaf>x` 另得一列 `passed`                                                                                                                                                                                                                                                                                                                                                                                                                                             | 同上，第 19 案                                                                                                                                        |
| 3   | 分母仍不獨立——Node 側 `collectNodeTestIdentities` 以 `(file, nesting)` 單一堆疊重建祖先鏈，與真實 `test:enqueue` 的廣度優先、無親代參照順序結構性錯配；且 `offline-results.test.mjs` 第 1、3、15 案仍對單次 `runNodeFixture` 的真實執行結果切片充當收集 | `collectNodeTestIdentities`（offline-results.mjs，改為接收登記樹）、`offline-results.test.mjs`（新增 `collectNodeRegistrationTree` 獨立預收集程序，三處呼叫改用它） | (a) 真跑 `describe("suiteA",()=>it("a1",...)); describe("suiteB",()=>it("b1",...));`：原生 `test:enqueue` 順序為 `suiteA`(n0)、`suiteB`(n0)、`a1`(n1)、`b1`(n1)（廣度優先且無父參照）；舊版單一堆疊在處理 `a1`／`b1` 的 `test:enqueue` 前，`stack[0]` 已被 `suiteB` 覆寫，兩案都錯回 `namePath:["suiteB",...]`，與 `mapNodeTestResults` 的 `["suiteA","a1"]`／`["suiteB","b1"]` 衝突，`verifyOfflineReport` 判 `missing_test`＋`unexpected_test`。(b) `files` 含 `"./probe.test.mjs"` 時，合成檔節點的 `data.name===file` 原始字串比對失配（Node 實際回報的 `data.name` 可能沒有 `./` 前綴），洩漏假案例 `["probe.test.mjs"]`。(c) `offline-results.test.mjs` 第 1、3、15 案仍單次 `runNodeFixture` 真實執行後切片 `registrationEventsOnly(events)`，從未不執行案例本體獨立預收集 | 整個 `collectNodeTestIdentities(registrations, files, { cwd })` 改接收 `{ file, children }` 登記樹（`children` 為 `{type:"suite"\|"test", name, children?}` 的同步巢狀結構），不再從任何 `test:enqueue` 事件流重建祖先鏈，廣度優先順序與有無父參照從此與正確性無關；帶 `status` 或 `type` 剛好是真正 `run()` 事件名稱的節點一律拋 `execution_event_in_collection`。`offline-results.test.mjs` 新增 `collectNodeRegistrationTree`：一套獨立、從未從 `node:test`／任何事件流衍生的登記 API，`describe` 真的同步執行回呼取得真實巢狀，`it`／`test` 從不呼叫案例回呼本身；三處既有呼叫與新增的平行 `describe` 回歸改用它建身分，另跑真實 `runNodeFixture`／`runNodeFixtureAtRepoPaths` 核對執行結果一致 | 同上，第 1、3、20、21 案                                                                                                                              |
| 4   | 格式與文件一致性：`offline-results.md` 殘留過時敘述且 `prettier --check` 失敗                                                                                                                                                                           | `offline-results.md`                                                                                                                                                | `pnpm exec prettier --check tests/e2e/voice-audio/ci/offline-results.md` 失敗（exit 1）；md 仍宣稱「只有 `test:enqueue` 帶 `type`、`start`／`pass`／`fail` 皆不帶」（實際後三者在 `data.details.type` 下帶同樣區分）、「合成檔從無 `test:start`」（頂層 `throw` 確實會給它一組）、「略過無 `data.file` 彙總」（未驗其 `success` 是否矛盾）、「`processOutcomeFor` 覆寫」（未反映一定會先驗證再降級的規則）                                                                                                                                                                                                                                                                                                                                                                        | 重寫 Node 小節涵蓋 §1–§3 的修正後行為與邊界，訂正上述四處過時敘述；同步修正 `nodeTestRows` 另一個真實但先前未點名的邊界——檔案自己的合成節點在程序層失敗後拿到 `test:start`／`test:fail` 時，不得洩漏成第二列案例（`isSyntheticFileNode`，以 `resolve(cwd, data.name) === data.file` 判斷，而非與呼叫端 `files` 字串原始比對）；重跑 offline-results（41 案）／discovery（17 案）／case-map+evidence（150 案）零略過，`node --check`／`eslint --max-warnings=0`／`git diff --check`／含 `.md` 的 `pnpm exec prettier --check "$ci"` 均退出 0                                                                                                                                                         | 見下方「離線驗證」表與 `exit-codes.log`／`prettier.log`                                                                                               |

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

程式與測試版 `700f107ebc62338465b9136b1e07fcc116d2aaa3`（HEAD 的直接父提交為
`9b2f6bc64d232426b8b38c87c930d4fb4cf34e45`），完整候選另以同版 handoff 核對。下列證據
相對於工作樹的 `.local/VOICE-E2E-CI-001-DEV-3/700f107eb/`。總計 offline-results
41、discovery 17、case-map+evidence 150，合計 208 過、0 敗、0 略過，退出碼均為 0
（見 `exit-codes.log`）。

| 觸發情境／驗收                                                                                                                                                     | 依據與核對結果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 命令、退出碼與證據                                                                                         | 未驗範圍                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Node 略過仍有 `test:pass` 事件（空理由與帶理由）                                                                                                                   | 真子行程跑含 `passes`／`skips`／`fails` 與 `skip-empty`／`todo-empty`／`plain-pass` 的兩個 Node 檔；`skips`、`skip-empty`、`todo-empty` 均確認原生 `test:pass` 帶對應旗標（含空字串），轉換後分別為 `skipped`／`skipped`／`todo`，僅各檔的 `passes`／`plain-pass` 計 `passed`；`collectNodeTestIdentities` 餵完整 `events` 遭拒（`execution_event_in_collection`），改餵獨立預收集程序 `collectNodeRegistrationTree` 產生的 `{file, children}` 登記樹才得到正確身分                                                        | `offline-results.tap` 第 1、2 案，退出 0                                                                   | COMPOSE 真正的收集／執行觸發機制與行程隔離                                                             |
| Node 同名案例不相互覆蓋                                                                                                                                            | 同一檔兩個完全同名的案例，`collectNodeTestIdentities([registration], ...)`（`registration` 來自獨立預收集，而非任何 `run()` 事件）回傳兩列而非合併成一列；`buildOfflinePlan` 對這種沒有原生 testId 可分辨的真實衝突仍正確拒絕（`EvidenceError`）                                                                                                                                                                                                                                                                           | 第 3 案                                                                                                    | Node 檔本身一律平面註冊；巢狀 `describe` 的祖先鏈重建見第 17、19、20、21 案                            |
| Node 父逾時：失敗與取消分流                                                                                                                                        | 真的用 50ms 逾時的父案例包兩個子案例，父案例映 `failed`（`testTimeoutFailure`），已執行中的子案例映 `cancelled`（`cancelledByParent`），未輪到的子案例也映 `cancelled`（`parentAlreadyFinished`）——後者被 Node 拉成與父層同層的 `nesting`，仍各自補上 `test:enqueue`／`test:start`，無一算 passed                                                                                                                                                                                                                          | 第 4 案                                                                                                    | 未驗其他逾時／訊號路徑組合                                                                             |
| 程序失敗（含真實 `test:summary:false`）或空命中不得通過                                                                                                            | 真跑一個註冊後拋例外的檔案，`test:summary.success:false` 但案例回報 `passed`，預設 `processOutcomeFor` 正確判該檔 `failed`，且確認這個檔案頂層 `throw` 真的讓檔案自己的合成節點拿到一組 `test:start`，但不會因此洩漏成第二列案例（`tests.length===1`）；另驗一個追蹤檔案完全沒命中任何案例時仍得到獨立一列 `failed`，不因 `tests` 沒提到它就消失                                                                                                                                                                           | 第 5、6、7 案                                                                                              | 不含真正讓行程崩潰到連 `test:summary` 都送不出的情境，只驗旗標本身與單一 crash-after-registration 路徑 |
| 事件引用清單外的檔案被拒絕                                                                                                                                         | 餵入與 `files` 不符的檔案識別時，`mapNodeTestResults` 拋 `EvidenceError("unknown_file")`，不會被靜默分組                                                                                                                                                                                                                                                                                                                                                                                                                   | 第 8 案                                                                                                    | —                                                                                                      |
| `describe` 的 `after()` 拋錯使 suite 失敗，但檔案自己的 `test:summary.success` 仍可能讀到 `true`                                                                   | 真跑 Node 22.23.2：`outer` suite 的 `test:fail` 帶 `details.type:"suite"`、`failureType:"hookFailed"`，同檔 `test:summary.success` 確認仍為 `true`；`mapNodeTestResults` 偵測到這組矛盾後拋 `EvidenceError("contradictory_file_outcome")`，不信任那個 `success:true`                                                                                                                                                                                                                                                       | 第 9 案                                                                                                    | 其他會造成同類矛盾的 hook／訊號組合                                                                    |
| 同一檔案重複的 `test:summary` 事件被拒絕，而非悄悄保留最後一筆                                                                                                     | 把真實單檔事件陣列與自身串接（模擬同檔案事件被重複餵入），`mapNodeTestResults` 拋 `EvidenceError("duplicate_file_summary")`                                                                                                                                                                                                                                                                                                                                                                                                | 第 10 案                                                                                                   | 真正造成這種重複的 COMPOSE 側成因（例如重試未去重）                                                    |
| 整批最後彙總 `test:summary`（無 `data.file`）讀到 `success:false`，但目前已知每個檔案與非葉事件皆讀成功時被拒絕                                                    | 真跑一個單純通過的檔案，取得真實事件後只竄改這個彙總事件自己的 `success` 為 `false`（其餘全部真實不動，且確認竄改前它本來真的讀 `true`）；`mapNodeTestResults` 偵測到矛盾後拋 `EvidenceError("contradictory_file_outcome")`，而非把它當非逐檔事件直接 `continue` 略過，仍回 `files:[{status:"passed"}]`                                                                                                                                                                                                                    | 第 11 案                                                                                                   | 真正會讓這個彙總單獨讀到 `false`、其餘逐檔與非葉證據都讀成功的 COMPOSE 側成因                          |
| 整批最後彙總 `test:summary` 出現超過一次時被拒絕                                                                                                                   | 真跑一個單純通過的檔案，把這個彙總事件自己額外重複附加到事件陣列尾端一次；`mapNodeTestResults` 拋 `EvidenceError("duplicate_aggregate_summary")`，不靜默保留最後一次                                                                                                                                                                                                                                                                                                                                                       | 第 12 案                                                                                                   | —                                                                                                      |
| 非葉 `test:fail`（suite 鉤子失敗）事件缺失自己的 `data.file` 時被拒絕                                                                                              | 真跑一個 `describe` 內 `after()` 拋錯的檔案，確認這組 suite 層 `test:fail` 真的帶 `data.file`，取得真實事件後移除它自己的 `data.file` 欄位（其餘全部真實不動）；`mapNodeTestResults` 拋 `EvidenceError("non_leaf_fail_missing_file")`，不再靜默 `continue`                                                                                                                                                                                                                                                                 | 第 13 案                                                                                                   | 真正會讓這類事件天生缺 `data.file` 的 Node 版本或情境                                                  |
| 檔案自己**頂層**（非 `describe` 內）的鉤子失敗（`details.type` 為 `undefined`）與逐檔 `test:summary.success:true` 矛盾時被拒絕                                     | 真跑 Node 22.23.2：`test("ok",()=>{}); after(()=>{throw ...});` 的 `test:fail` 確認 `details.type` 是 `undefined`（不是 `"suite"`），逐檔 `test:summary.success` 確認仍為 `true`；`mapNodeTestResults` 拋 `EvidenceError("contradictory_file_outcome")`                                                                                                                                                                                                                                                                    | 第 14 案                                                                                                   | 其他會造成同類矛盾的鉤子／訊號組合                                                                     |
| `processOutcomeFor` 只能把本次執行證據已判定失敗的檔案再往下降級，不能升回 `completed`                                                                             | 真跑一個註冊後拋例外、`test:summary.success:false` 的檔案，即使傳入 `processOutcomeFor:()=>"completed"`，仍正確回 `files[0].status==="failed"`                                                                                                                                                                                                                                                                                                                                                                             | 第 15 案                                                                                                   | —                                                                                                      |
| `processOutcomeFor` 回傳值不在封閉集合內（或缺失）時被拒絕，即使本次執行證據已判定失敗也一樣會先驗證、不會被短路略過                                               | 對同一個 `test:summary.success:false` 的檔案，分別傳入 `processOutcomeFor:()=>"bogus"` 與 `()=>undefined`，兩者均正確拋 `EvidenceError("unknown_process_outcome")`，而非被「本次證據已判定失敗」短路直接回傳 `"failed"` 而略過驗證                                                                                                                                                                                                                                                                                         | 第 16 案                                                                                                   | —                                                                                                      |
| `describe("foo")` 與 sibling `test("foo")` 共用的 `(file, nesting, name)` 鍵不互相污染終態                                                                         | 真跑 `describe("foo",()=>{it("inside",()=>{})}); test("foo",()=>{throw ...});`：失敗的頂層 `test("foo")` 不再吃到通過的 `describe("foo")` 自己的終態，兩者分別得 `failed`／`passed`，且只轉出 2 列案例（suite 本身不是案例）                                                                                                                                                                                                                                                                                               | 第 17 案                                                                                                   | —                                                                                                      |
| 被拋出的 `before()` 鉤子取消的子案例，即使從未被真的 `test:enqueue` 註冊，仍正確映成 `cancelled` 而非讓映射器崩潰                                                  | 真跑 `describe("s",()=>{before(()=>{throw ...}); it("leaf",()=>{})});`：確認真實 Node 22.23.2 對 `leaf` 只送出 `test:start`／`test:fail(details.type:"test",failureType:"cancelledByParent")`，從未送出對應的 `test:enqueue`；`nodeTestRows` 正確退回使用終端事件自己的 `details.type` 判定它是一列案例（而非拋 `unregistered_test_start` 崩潰），得 `cancelled`                                                                                                                                                           | 第 18 案                                                                                                   | —                                                                                                      |
| 被拋出的 `before()` 鉤子取消、從未被註冊的子案例，與一個無關 sibling suite 底下同名巢狀 `describe` 共用同一個 `(file, nesting, name)` 鍵時，不會因鍵衝突而整列消失 | 真跑 `describe("s1",()=>{before(()=>{throw...}); it("leaf",()=>{})}); describe("s2",()=>{describe("leaf",()=>{it("x",()=>{})})});`：確認 `s1>leaf` 從未送出 `test:enqueue`，`s2` 的巢狀 `describe("leaf",...)` 則送出 `type:"suite"` 的 `test:enqueue`，兩者共用同一個鍵；`nodeTestRows` 改為終端事件自己的 `details.type` 優先於 enqueue 佇列，`s1>leaf` 正確得自己一列 `cancelled`，`s2>leaf>x` 另得一列 `passed`，只轉出 2 列                                                                                           | 第 19 案                                                                                                   | —                                                                                                      |
| 兩層巢狀 Node `describe` 端到端只轉出 1 個葉案，且不經 `remapRows` 的真實 repo 相對路徑                                                                            | 真跑 `describe("outer",()=>describe("inner",()=>it("leaf",()=>{})))`，直接在 `tests/e2e/voice-audio/ci/__offline_fixture__/` 下建立真實檔案（不經 `asRepoFile`／`remapRows` 的 tmpdir 字串代換）；`collectNodeTestIdentities`／`mapNodeTestResults` 均只轉出 1 案 `namePath:["outer","inner","leaf"]`，`buildOfflinePlan`／`verifyOfflineReport` 端到端得 `offlinePassed:true`、`issues:[]`                                                                                                                                | 第 20 案                                                                                                   | —                                                                                                      |
| 兩個平行 sibling `describe` 底下各自的子案例，不因真實 Node `test:enqueue` 的廣度優先、無親代參照順序而被誤配到對方名下                                            | 真跑 `describe("suiteA",()=>it("a1",...)); describe("suiteB",()=>it("b1",...));`：確認原生 `test:enqueue` 順序是 `suiteA`(n0)、`suiteB`(n0)、`a1`(n1)、`b1`(n1)（兩個 nesting-0 sibling 先各自送出自己這層，才輪流送出子項，而非各自深度優先送完整棵子樹）；另用一套獨立的登記攔截（真正同步呼叫巢狀、零案例本體執行，案例回呼若被誤呼叫會丟錯讓這次收集呼叫本身失敗）取得的身分，與真實 `mapNodeTestResults` 執行結果一致，均為 `["suiteA","a1"]`、`["suiteB","b1"]`，`verifyOfflineReport` 端到端得 `offlinePassed:true` | 第 21 案                                                                                                   | —                                                                                                      |
| `groupFiles`／`mapVitestTestResults` 對重複檔名不去重                                                                                                              | 合成兩個 `relativeModuleId` 相同的 `testModule`，`mapVitestTestResults` 正確回傳兩列 `tests`、兩列 `files`，而非被內部 `Map` 合併成一列                                                                                                                                                                                                                                                                                                                                                                                    | 第 22 案                                                                                                   | 真實 Vitest 是否會回報同一模組兩次；這裡只驗防呆邊界本身                                               |
| Vitest `testModule.state()` 的未知回傳值被拒絕                                                                                                                     | 合成一個 `state()` 回傳 `"weird_unknown_state"` 的假 `testModule`，`mapVitestTestResults` 拋 `EvidenceError("unknown_module_state")`，不會被靜默折成 `failed`                                                                                                                                                                                                                                                                                                                                                              | 第 23 案                                                                                                   | 真實 Vitest 4.1.4 是否會回傳封閉集合以外的值；這裡只驗防呆邊界本身                                     |
| 同一 `relativeModuleId` 的兩個 `TestModule` 實例各自保留自己的 `state()`，不被名稱鍵的 `Map` 覆寫                                                                  | 合成兩個都叫 `dup.test.ts` 的假模組，一個 `state()` 回 `failed`、一個回 `passed`，兩者底下的案例都個別讀 `passed`；`mapVitestTestResults` 正確得兩列 `files`，一列 `failed`、一列 `passed`，而非被名稱鍵 `Map` 的後者覆寫前者而兩列皆 `passed`                                                                                                                                                                                                                                                                             | 第 24 案                                                                                                   | 真實 Vitest 是否會在同一次執行內回報同名但不同實例的模組；這裡只驗防呆邊界本身                         |
| Vitest 的 `processOutcomeFor` 只能降級，不能把本次 `state()` 已判定失敗的模組升回 `completed`                                                                      | 合成一個 `state()` 恆為 `"failed"` 的假模組，即使傳入 `processOutcomeFor:()=>"completed"`，仍正確回 `files[0].status==="failed"`                                                                                                                                                                                                                                                                                                                                                                                           | 第 25 案                                                                                                   | —                                                                                                      |
| Vitest 的 `processOutcomeFor` 回傳值不在封閉集合內（或缺失）時被拒絕，即使 `state()` 已判定失敗也一樣會先驗證、不會被短路略過                                      | 對同一個 `state()` 恆為 `"failed"` 的假模組，分別傳入 `processOutcomeFor:()=>"bogus"` 與 `()=>undefined`，兩者均正確拋 `EvidenceError("unknown_process_outcome")`                                                                                                                                                                                                                                                                                                                                                          | 第 26 案                                                                                                   | —                                                                                                      |
| Node 漏檔端到端遭拒                                                                                                                                                | 真跑 `run()` 只命中兩個獨立追蹤檔案中的一個；對照 `discoverOfflineFiles(trackedFiles)`（兩檔）建計畫，正確拋 `EvidenceError("file_set_mismatch")`                                                                                                                                                                                                                                                                                                                                                                          | 第 27 案                                                                                                   | —                                                                                                      |
| Vitest 原生 testId 區分同名 it.each；收集改用 `ctx.collect()`                                                                                                      | 真的對含兩筆同標題 `it.each`、一個 `skip`、一個 `todo`、一個 `fails` 的檔先 `ctx.collect()`（驗證回傳的 `testModules` 全數讀 `state():"pending"`，從未執行任何案例本體），計畫 `files` 改用 `discoverOfflineFiles(trackedFiles)`；再獨立 `ctx.start()` 取得執行結果，`testId` 相異但 `namePath` 相同的兩列各自算一次 `passed`，`todo` 靠 `options.mode` 跟 `skip` 區分                                                                                                                                                     | 第 28 案；另驗到 Vitest 在失敗時設定 `process.exitCode=1` 會外洩到外層 `node --test`，本測試已還原避免誤判 | Vitest 4.1.4 之外的版本行為；真正的收集/執行雙觸發機制由呼叫端負責                                     |
| Vitest 檔案終態不由案例推算                                                                                                                                        | 真跑 `afterAll` 拋例外的檔案，兩案皆 `passed`，`testModule.state()` 為 `failed`，`mapVitestTestResults` 正確報該檔 `failed`                                                                                                                                                                                                                                                                                                                                                                                                | 第 29 案                                                                                                   | 其他會讓 `testModule.state()` 落在 `skipped`／`pending`／`queued` 的路徑                               |
| Vitest 兩層巢狀 describe 不膨脹案例數                                                                                                                              | 真跑 `describe` 外包 `describe` 包一個 `it`；`mapVitestTestResults` 正確只轉出 1 案，`namePath` 長度 3（兩層 suite 名加葉案名）                                                                                                                                                                                                                                                                                                                                                                                            | 第 30 案                                                                                                   | —                                                                                                      |
| Vitest 身分轉換拒絕非法節點型別                                                                                                                                    | 合成一個 `type:"module"` 但子項帶 `type:"suite"` 的物件，以及單獨餵入 `type:"suite"` 物件，均拋 `EvidenceError`                                                                                                                                                                                                                                                                                                                                                                                                            | 第 31 案                                                                                                   | 真實 Vitest 絕不會把 suite 混進 `allTests()`；這裡只驗防呆邊界本身                                     |
| Vitest 漏檔端到端遭拒                                                                                                                                              | 真跑 `ctx.collect()`，`include` 列出兩個檔案但其中一個從不存在於磁碟上，Vitest 自己的收集只回報存在的那一個；對照 `discoverOfflineFiles(trackedFiles)`（兩檔）建計畫，正確拋 `EvidenceError("file_set_mismatch")`                                                                                                                                                                                                                                                                                                          | 第 32 案                                                                                                   | —                                                                                                      |
| Python 重複實跑保留、未跑 id 缺席交由 `missing_test` 偵測                                                                                                          | 真 `python3 -B -c` 跑自訂 `addSuccess` 收集的 `TestResult`：空集合仍拋 `EvidenceError("no_python_results")`；只跑一部分收集到的 id 時，未跑的 id 單純不出現在 `tests` 裡（不拋錯），改由 `buildOfflinePlan`／`verifyOfflineReport` 對照獨立收集到的 `testIds` 判出 `missing_test`；同一 id 真的重複實跑兩次則保留兩列 `passed`，由 `verifyOfflineReport` 判出 `duplicate_test`；`subTest` 內 `skipTest` 的後綴 id 正確折疊回父案例得 `skipped`                                                                             | 第 33 案                                                                                                   | 未實際起長駐 Python 子行程做完整檔案探索；本測試驗證的是真實 `TestResult` 事件形狀與折疊規則           |
| subTest 的 `(params)` 本身含嵌套括號，或同時帶 `[msg]` 與嵌套括號                                                                                                  | 真 `python3 -B -c` 跑 `subTest(pair=(1, 2))` 與 `subTest(msg="m (x)", pair=(1, 2))`：確認原生後綴分別為 `" (pair=(1, 2))"`、`" [m (x)] (pair=(1, 2))"`；`pythonSubtestParentId` 改用「第一個空白前」取代正規表示式，兩者皆正確折疊回各自的父案例 id，得 `failed`                                                                                                                                                                                                                                                           | 第 34 案                                                                                                   | 未實際起長駐 Python 子行程；僅驗真實 id 字串形狀與折疊規則                                             |
| `_ErrorHolder`（`tearDownClass` 等）不是真案例，而是強制整檔失敗                                                                                                   | 真 `python3 -B -c` 跑 `tearDownClass` 拋例外：確認 `errors` 內的 id 確實是 `"tearDownClass (__main__.X)"`；`mapPythonTestResults` 判出這不是真案例，真正的 `test_ok` 仍讀 `passed`，但整份 `files` 強制為 `failed`                                                                                                                                                                                                                                                                                                         | 第 35 案                                                                                                   | —                                                                                                      |
| 未知或缺失的 `processOutcome` 即使在 `fixtureFailed` 即將把檔案強制判為 `failed` 時仍被拒絕                                                                        | 對同一個真實 `tearDownClass` 拋例外的結果，分別傳入 `processOutcome` 為 `undefined` 與 `"bogus"`，兩者均正確拋 `EvidenceError("unknown_process_outcome")`，而非被 `fixtureFailed` 的 `"failed"` 字面值蓋過去而略過驗證                                                                                                                                                                                                                                                                                                     | 第 36 案                                                                                                   | —                                                                                                      |
| Python `unittest.TestResult` 無 `successes`，用顯式收集而非排除法判定                                                                                              | 以 `addSuccess`／`failures`／`errors`／`skipped`／`expectedFailures`／`unexpectedSuccesses` 的真實欄位形狀合成結果，核對 `unexpectedSuccess` 映 `failed`、`expectedFailure` 映 `todo`，其餘顯式記錄得 `passed`；`namePath` 保留完整模組前綴                                                                                                                                                                                                                                                                                | 第 37 案                                                                                                   | 未實際起 Python 子行程；欄位形狀已對 3.12.3 真機驗證（第 33、34、35 案）                               |
| 兩模組同名 Class/method 不互相覆蓋                                                                                                                                 | 兩個不同檔案各自獨立的 `outcome`（避免共用同一個物件而讓彼此的 id 互相滲入），`Sample.test_case` 保留完整 `namePath`（含模組前綴），端到端建計畫與核對報告均 `offlinePassed:true`、`issues:[]`、無 `missing`／`unexpected`                                                                                                                                                                                                                                                                                                 | 第 38 案                                                                                                   | —                                                                                                      |
| 程序未完成不得通過                                                                                                                                                 | Python 案例集合乾淨齊備，但 `processOutcome` 非 `"completed"` 時檔案仍 `failed`                                                                                                                                                                                                                                                                                                                                                                                                                                            | 第 39 案                                                                                                   | —                                                                                                      |
| 版本錯置與缺失版本                                                                                                                                                 | `assertRunnerVersion` 對錯版本與兩邊皆缺失（`undefined`／`""`）均拋 `EvidenceError`                                                                                                                                                                                                                                                                                                                                                                                                                                        | 第 40 案                                                                                                   | 未接任何真正的版本探測指令                                                                             |
| 分母獨立性：`filesFromTests` 不能當計畫分母                                                                                                                        | 同一批 `identities` 下，`filesFromTests` 建出的分母對漏檔無感（能成功建計畫），改用 `discoverOfflineFiles(trackedFiles)` 正確拋 `file_set_mismatch`                                                                                                                                                                                                                                                                                                                                                                        | 第 41 案                                                                                                   | —                                                                                                      |
| 既有 discovery／case-map／evidence 回歸零略過                                                                                                                      | 本模組改動後，#4002 的 `discovery.test.mjs`（17 案）與既有 case-map／evidence v2（150 案）原樣重跑，全過、0 略過                                                                                                                                                                                                                                                                                                                                                                                                           | `discovery.tap`、`case-map-evidence.tap`，退出 0                                                           | 未改 `discovery.mjs`、`case-map.mjs`、`evidence/format.mjs` 本身                                       |
| 格式與語法                                                                                                                                                         | `node --check`、`prettier --check`、`eslint --max-warnings=0`、`git diff --check` 均退出 0                                                                                                                                                                                                                                                                                                                                                                                                                                 | `exit-codes.log`、`prettier.log`、`eslint.log`、`diff-check.log`                                           | —                                                                                                      |
| 接回與同版獨審                                                                                                                                                     | 此基線只修改本模組、測試與本說明；未改 `discovery.mjs`、COMPOSE 或正式 workflow                                                                                                                                                                                                                                                                                                                                                                                                                                            | 候選 SHA、PR 與重驗結果見原任務 handoff                                                                    | Gemini2 獨審、必要 CI 與 dev 合併由既有流程追蹤；正式 SCENARIO 全量證據回原卡 `VOICE-E2E-CI-001` 補齊  |

Gemini2 對候選 `f45c24b840ab622f6695ed00f0c2539c1b1c1a48`（PR #4051，分支
`claude2/voice-e2e-ci-001-dev-3`）同版獨審通過後，CI 僅 `dependency-security` 失敗
（semver ReDoS `GHSA-rfgr-cjwv-66j6`，advisory 1253088／1253089）；經交叉比對同時間
`dev` trunk 本身的 push 觸發同一 gate 亦失敗，確認屬 trunk 層級缺口，非本模組三檔改動
所致，且修復（升級 `semver`）不在本卡 `write_scopes` 內。待上游 `CI-DEPENDENCY-SEMVER-20261216`
合併 `dev`（提交 `4630a8978c83f788547eede5b52b23f4473b594b`，PR #4058）後，owner 改交
`claude` 身分在分支 `claude/voice-e2e-ci-001-dev-3` 上重新同步：將該分支快轉至新
`dev` tip，再原樣取用已核准候選的 `offline-results.mjs`／`offline-results.test.mjs`／
`offline-results.md` 三檔內容（與候選 `f45c24b84` 逐檔 diff 相同，無任何功能性修改），
重跑全部回歸取得與核准時相同的 offline-results 41、discovery 17、case-map+evidence
150，合計 208 過、0 敗、0 略過，`node --check`／`eslint --max-warnings=0`／
`prettier --check`（含本 `.md`）／`git diff --check` 均退出 0。此新 SHA 僅為 dev tip
同步，三檔內容未變，待 Gemini2 對新 SHA 重新核准。

合併後由原卡 `VOICE-E2E-CI-001` 接回正式選案、採集觸發、快照信任來源與 workflow 接線。
[COMPOSE](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
保有唯一啟動及接線權。這裡不啟動服務、瀏覽器、SIP、資料庫或外部服務，也不登錄另一套
案例或判定邏輯。
