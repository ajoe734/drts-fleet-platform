# 正式 Worker 去識別工具事件 -> SIP provider 證據契約

`VOICE-E2E-LIVE-PROVIDER-001-DEV-3` 從 `origin/dev` 的
`666478307e404104f1e4951e532f6a22a9acead2` 開始（已含
`f6e880478` / PR #3893、`7609eaf85` / PR #3949、`823982d2c` / PR #3752）。原卡
`VOICE-E2E-LIVE-PROVIDER-001` 保留原交付與外部（hosted/live）驗收；本卡只做
可離線獨立驗證的開發，不代行外部操作，不改原卡、其候選、其他工作線、正式
Worker 或 COMPOSE 入口。

## 原卡接回位置

[`native-tool-events.ts`](./native-tool-events.ts) 匯出 `projectNativeToolEvidenceEvent`：
把正式、未修改的 `createNativeProviderProjection`
（[`apps/voice-media-worker/src/providers/native-voice/native-provider-observation.ts`](../../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation.ts)）
已經關聯、已經雜湊好的 `NativeProviderObservation` 事件流，映射成
[`evidence/format.mjs`](../evidence/format.mjs) 的 `providerEvent` 契約裡
`kind: "tool_call" | "tool_output"` 的去識別欄位。`hosted-native-websocket.ts`
的 `subscribeNativeProviderObservation`（同一正式 observer 入口，`observeConnection`
已經接到每個 hosted OpenAI/Gemini socket）是原卡接線時應呼叫的函式；本卡不
呼叫它、不建立 socket、不啟動服務：

```ts
import { subscribeNativeProviderObservation } from "../../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket";
import { createNativeToolEvidenceCollector } from "./native-tool-events";

const collector = createNativeToolEvidenceCollector();
const unsubscribe = subscribeNativeProviderObservation((observation) => {
  collector.observe(observation, clock);
});

// ... later, when COMPOSE assembles this run's observed.provider.events:
if (collector.failures.length > 0) {
  // Incomplete evidence: do not emit observed.provider.events as if this
  // were a clean, complete stream. See "缺陷修復與新增驗證（第二輪）" below.
  throw new Error(
    `native-tool-events: ${collector.failures.length} collection failure(s); refusing to emit incomplete provider tool evidence`,
  );
}
for (const event of collector.events) pushIntoObservedProviderEvents(event);
```

`clock` 以函式本身傳入、不在呼叫端先行呼叫——`collector.observe` 只在自己的
`try/catch` 內呼叫一次 `clock()`，這樣即使 clock 本身拋錯也會被攔下，不會逃
出本模組邊界（見下方「缺陷修復與新增驗證（第二輪）」）。它須與該次 run 其
餘 `observed.provider.events` 時間軸同一來源；本模組不讀系統時鐘、不做任何
I/O。`subscribeNativeProviderObservation` 是整個 process 共用的單一訂閱，
可能送出不只一個連線的觀測（`observation.connection_sha256` 可分辨）；
`createNativeToolEvidenceCollector` 可以安全地作為該訂閱唯一共用的
collector，因為它的工具名稱核對是以 `(sessionIdHash, toolCallIdHash)` 為
key，不是只用 `toolCallIdHash`（見下方跨連線回歸）。把這段接到真正 hosted
run 是原卡自己的驗收，不是本卡的。

## 只做兩種 kind 的轉接，不做整條 provider 時間軸

`format.mjs`的`providerEvent.kind`還有`session_created`、`input_delivered`、
`input_committed`、`response_started`、`audio_delta`、`response_completed`、
`disconnected`、`session_closed`八種，屬於呼叫端音訊／session 生命週期的接線，
不是本卡 write_scopes 範圍，也不是 `NativeProviderObservation` 能獨力證明的
事。本模組只處理 `arguments_complete` -> `tool_call`、`tool_result_sent` ->
`tool_output` 兩種映射；其餘 `event_type`（`provider_connected`、
`provider_disconnected`、`response_created`、`response_done`、
`argument_delta`、`response_create`）一律回傳 `null`。

## 保留什麼

- `connection_sha256` -> `sessionIdHash`：原樣沿用，不重算、不新建連線識別。
- `call_id_sha256` -> `toolCallIdHash`：原樣沿用，是 provider 原始 wire
  `call_id`/`toolCall.id` 的 SHA-256（已由 `native-provider-observation.ts`
  自己的 `digest()` 算好），本模組看不到也不會外洩原始字串。
- 事件順序：`projectNativeToolEvidenceEvent` 是純粹逐筆映射，
  `createNativeToolEvidenceConnection` 只依到達順序 push；重複、重用或歧義的
  wire `call_id`（包含真實投影自己判定「無法安全歸屬」而 `calls.set(id,
null)` 的情形）一律不去重、不重排、不刪除。下游若把這段輸出接進完整
  `observed.provider.events` 時間軸交給 `validate.mjs` 的 `validateProvider`
  驗，兩筆共用同一個 `sessionIdHash`/`toolCallIdHash` 的 `tool_call` 會正確判
  為 `duplicate_or_unprompted_provider_tool`，不是靜默通過——在這裡先過濾掉
  其中一筆、讓計數「看起來乾淨」，正是本卡驗收要求必須保留的異常。

## 刻意捨棄什麼，以及為什麼

- **不輸出 `responseIdHash`。** `format.mjs` 的 `providerEvent` shape 允許任
  何 kind 帶這個欄位，但 `validate.mjs` 的 `validateProvider` 只允許
  `response_started`/`audio_delta`/`response_completed` 帶（`Boolean(responseIdHash)
=== responseEvent`）；若在 `tool_call` 上也填，會讓原本合法的紀錄被判定失
  敗。OpenAI 的 `provider_turn_sha256`（某次工具呼叫源自哪個 response turn）
  在這個事件顆粒度上**沒有對應欄位**——只留在 Worker 自己記憶體內的投影，不
  進本模組的證據輸出。本模組不會為它發明替代欄位。
- **`tool_output` 一律不帶 `toolName`。** Gemini 的 outbound wire frame 會把
  tool name 直接放在 `toolResponse` item 上，所以 `NativeProviderObservation`
  自己的 `tool_result_sent` 可以合法帶一個；但 `validateProvider` 要求
  `Boolean(toolName) === (kind === "tool_call")`。本模組用結構本身保證這點，
  不分 provider 特判。

## 本模組本身無法證明的事

一筆 `tool_call` 證據只證明 provider 的 wire 協定宣告「某次呼叫的參數已完
成」；一筆 `tool_output` 只證明「針對同一個 `toolCallIdHash` 送出了某個結果
frame」。兩者都不是「該工具真的執行了」的證據。`format.mjs` 另一組 `tool`
shape（`source: "formal_api"`、`requestIdHash`、`status`、`outcome`……）才是
實際執行的證據，而且必須來自獨立觀測的 dispatcher／API 層——不能從本模組
的輸出推出來。`validate.mjs` 的 `validateBusiness` 才是把兩邊接起來的地方
（`missing_same_turn_provider_api_link`）；在那組獨立 API 證據存在並接上之
前，單靠本模組這串 `tool_call`/`tool_output` 事件，不能讀成「工具已執行」
或任何一項 VA-R01 類案例的通過證據。

## 第二組身分來源，目前相等但沒有靜態保證

`native-provider-observation.ts` 的 `tool()` 守門只要求是
`VOICE_AGENT_TOOL_NAMES`（`@drts/contracts`）成員即可；`format.mjs` 的
`toolName` 驗證則只接受出現在
`tests/fixtures/voice-customer-service/cases-86.json` 的 `expected_tools`
聯集裡的名字。截至本卡基準提交，兩個集合相等（各 19 個，見
`native-tool-events.test.ts` 最後一個 `describe`），但沒有任何靜態機制把兩
者綁在一起：若未來在 contracts schema 新增一個工具卻沒有同步加進任何
86 案 fixture 的 `expected_tools`，正式 wire 投影（因而
`projectNativeToolEvidenceEvent`）仍會接受它，但 `format.mjs` 的 `toolName`
會在下游跑 `observedShape` 驗證時拒絕它。本模組不嘗試調和這兩個清單——那需
要放寬或收斂其中一個本卡不擁有的真實來源，已在測試裡留一個「相等」的
canary 斷言，若未來失敗即表示此處筆記需要更新。

## 缺陷修復與新增驗證（第二輪）

Codex 對候選 `27f659e21e2a2a5dcd16df1ca6790e533678b725`（本節稱「舊候選」）
的獨立審查提出兩項退修，均在本輪修正，證據與新回歸如下。

### R1：收集失敗被靜默吞掉，無錯誤標記

**舊候選的問題**：`native-provider-observation.ts` 自己的 inbound-frame
handler 把每次 `observe()` 呼叫包在一個只為處理錯誤 JSON 而設的
`try { ... } catch { ... }`（見該檔該行自己的註解）；`hosted-native-
websocket.ts` 的 `observeConnection` 又在更外層把 observer 的例外隔離開，
確保一個訂閱者不會擋到其他訂閱者。舊候選的 `createNativeToolEvidenceConnection`
把 `projectNativeToolEvidenceEvent(observation, clock())` 直接放在傳給
`createNativeProviderProjection` 的 callback 裡、沒有自己的 `try/catch`——
一旦 `clock()` 回傳無效 `atMs`（或 `clock()` 本身拋錯），那個例外會往上逃
到上述兩層其中之一，被當成「這幀 JSON 解析失敗」一樣默默吃掉，呼叫端看到
的 `events` 不會留下任何痕跡。

**最小重現**（取自 Codex 審查）：`createNativeToolEvidenceConnection("gemini_vertex",
clock)`，依序 `open`、兩次相同的 `toolCall.functionCalls=[{id:"wire",
name:"get_booking",args:{}}]`（重複 wire 事件，不是兩次不同呼叫）、同
id/name 的 `toolResponse.functionResponses` 結果、`close`——正好 5 次
observe，`clock` 依序回 `[0, 11, -1, 14, 15]`。真實投影函式忠實送出兩次
`arguments_complete`，但舊候選只拿到 `[tool_call, tool_output]` 兩筆事件，
`events.length` 看起來「乾淨」，沒有任何標記顯示有一筆被吃掉。對應回歸：
`createNativeToolEvidenceConnection (Gemini, real correlation engine) >
records a collection failure instead of silently losing a duplicate
arguments_complete when the run clock returns an invalid atMs`。另補一版
`clock` 本身在第三次呼叫直接拋錯（而非回傳無效值）的等價回歸：同一
`describe` 下 `... when the run clock itself throws`。

**修正**：新增 `createNativeToolEvidenceCollector`（`createNativeToolEvidenceConnection`
現在是它的薄包裝），把 `projectNativeToolEvidenceEvent(observation, clock(),
...)` 整個包進自己的 `try/catch`，發生在進入
`native-provider-observation.ts`／`hosted-native-websocket.ts` 的吞例外邏
輯之前；失敗不再被丟棄，而是推進新的 `failures: readonly
NativeToolEvidenceCollectionFailure[]`（完整保留已去識別的 `observation`
及 `error`，供追查）。關鍵細節：`clock` 以函式本身傳入
`collector.observe(observation, clock)`，`clock()` 的呼叫本身也在
`try` 裡面執行——若在呼叫端先 `clock()` 再傳值進去，那次呼叫仍會留在
`try` 外面，等於沒修。呼叫端（COMPOSE）必須在使用 `events` 前檢查
`failures.length === 0`，否則就是把不完整的證據當完整證據用；本卡把這個
要求寫進模組 doc 的「Collection failures」一節與本檔前面的 Usage 範例。

### R2：Gemini 回送名無條件丟棄，偵測不到已觀測的衝突

**舊候選的問題**：`native-tool-events.ts` 的 `tool_result_sent` 分支無條
件丟掉 `observation.tool_name`，從不檢視它。但該欄位在 Gemini 路徑上帶的
是 outbound `toolResponse` wire frame 自己攜帶的工具名（見
`native-provider-observation.ts` 的 `sent(item.id, item.name)`，其
`...(name ? { tool_name: name } : {})` 會覆蓋掉原始 binding 的名字）。若
同一連線、同一 id 先以某個工具名完成 `arguments_complete`、結果卻帶著另
一個工具名送回，舊候選無從分辨，也不會留下任何痕跡。

**最小重現**：`geminiConnection`，`toolCall("wire", "resolve_location")`
後 `toolResultSent("wire", "search_service_knowledge")`（同連線同 id，回
送名與原始請求名矛盾，兩者皆為 `VOICE_AGENT_TOOL_NAMES` 合法成員）。對應
回歸：`createNativeToolEvidenceConnection (Gemini, real correlation
engine) > records a collection failure instead of writing a conflicting
wire tool name onto tool_output`。

**修正**：`createNativeToolEvidenceCollector` 為每個
`(sessionIdHash, toolCallIdHash)` pair 記住目前唯一已知的工具名（兩個不
同名字出現過就記成 `null`，呼應 `native-provider-observation.ts` 自己
`calls.set(id, null)` 的「不再可安全歸屬」語意），在呼叫
`projectNativeToolEvidenceEvent` 前把它當 `expectedToolName` 傳入。
`projectNativeToolEvidenceEvent` 現在在 `tool_result_sent` 分支多一個檢
查：若觀測自帶的 `tool_name` 與 `expectedToolName` 矛盾，丟出新匯出的
`NativeToolEvidenceConflictError`，而不是沿用舊行為靜默吐出一個
`tool_output`。該例外一樣被收集器自己的 `try/catch` 接住，進
`failures`，保留原始（已去識別）觀測──不刪除異常、不把衝突名寫進 v2
`tool_output`、不另開第二份 ledger；`failures` 是兩種收集失敗共用的唯一
落點。正常情況（回送名與請求名相符，或尚無可比對的既有名字）不受影響，
新增與既有的「相符」案例（`projects a tool call/result turn and drops
the wire-carried tool name from the result`，已補上 `failures` 長度斷
言）、「矛盾」案例、以及「同 id 跨連線不互相污染」的
`createNativeToolEvidenceCollector: tool-name cross-check is scoped per
connection` 回歸，均以真實 `createNativeProviderProjection`／合成觀測驗
證，三類情境互不覆蓋。

## 缺陷修復與新增驗證（第三輪）

Codex 對候選 `95740756502ed13f09c7fdbddb8574463f44d55f`（本節稱「第二輪候
選」，即上一節「第二輪」修正後、15:08:15Z handoff 交審的那個 commit）的
第二次獨立審查於 15:15:30Z reopen，提出兩項退修，未核准進 `main`/`dev`
候選鏈；均在本輪修正，證據與新回歸如下。

### R1（驗收 1、2，連兩輪仍有 clock 拋錯使重複觀測靜默遺失）

**第二輪候選的問題**：上一輪的修正把
`projectNativeToolEvidenceEvent(observation, clock(), ...)` 整個包進
`createNativeToolEvidenceCollector` 自己的 `try/catch`，確實把這次呼叫攔
在 `native-provider-observation.ts`／`hosted-native-websocket.ts` 的吞例
外邏輯之前——但那個 `catch` 自己執行
`error instanceof Error ? error : new Error(String(error))` 時，若
`clock` 拋出的值本身無法轉成字串（例如 `Object.create(null)`：沒有
`Symbol.toPrimitive`／`valueOf`／`toString`），`String(error)` 這一步會再
拋出一個全新、不相關的 `TypeError`。這個新例外發生在 `catch` 區塊內部，
逃出的正是 `createNativeToolEvidenceCollector` 自己那層 `try/catch` 的保
護範圍，之後才被上述兩層外層邏輯當成「這幀 JSON 解析失敗」默默吞掉，結
果與第一輪修正前完全相同：`failures.push` 從未執行，`failures.length`
仍是 0。

**最小重現**（取自 Codex 第二輪審查，沿用 `native-tool-events.test.ts`
原有的 `geminiConnection` 工具）：`let n = 0`，
`clock = () => { if (++n === 3) throw Object.create(null); return n; }`，
依序 `open`、兩次相同的 `toolCall("wire", "get_booking")`（重複 wire 事
件）、同 id/name 的 `toolResultSent`、`close`——5 次 observe，第 3 次
（第二次 `arguments_complete`）拋錯。對應新回歸：
`createNativeToolEvidenceConnection (Gemini, real correlation engine) >
records a collection failure instead of crashing past its own boundary
when the run clock throws a value String() itself cannot convert`。

**修正**：把原本單一的 `try/catch` 拆成兩個獨立、按呼叫順序嵌套的
`try/catch`——第一層只包 `atMs = clock()` 這一次呼叫本身：任何拋出（不論
型別、不論是否能轉字串）一律直接記成固定理由 `"run_clock_threw"`，完全
不讀取、不轉型（不再呼叫 `String(error)` 或任何等價操作）、不保留拋出
值本身；第二層只包
`projectNativeToolEvidenceEvent(observation, atMs, expectedToolName)`，
依拋出的型別（`instanceof NativeToolEvidenceConflictError` 記成
`"tool_name_conflict"`；否則記成 `"invalid_run_clock_timestamp"`，對應
`checkAtMs` 的 `RangeError`）分類，同樣只讀取「是哪一種已知的、本模組自
己定義的例外型別」這個事實本身，不讀取訊息或任何自訂欄位。兩種分類與既
有的三個第二輪回歸（`invalid atMs` 版、`clock 拋錯` 版、R2 的名稱衝突
版）全部改讀新的 `failures[i].reason` 而非 `.error`，行為語意不變，只是
分類來源從「讀取拋出值」改成「哪一層 try 先接住」與「哪一種已知型別」。

### R3（驗收 4，新增失敗路徑：收集失敗本身不能帶原文）

**第二輪候選的問題**：`NativeToolEvidenceCollectionFailure.error: Error`
這個欄位，在收集失敗時會把呼叫端（`clock`）丟出的 `Error` 物件原封不動
保留下來（R1 修好之後也一樣，只是不再自己二次拋錯）。若那個 `Error` 帶
有呼叫端自行附加的額外欄位——例如上游某處除錯用、意外夾帶的逐字稿片
段——會被整個存進 `failures`。這個風險不能只靠 `JSON.stringify` 來驗證：
`Error` 建構子本身把 `message`（以及 V8 的 `stack`）定義成不可列舉
（non-enumerable），所以就算 `failures[i].error` 真的保留了原始 `Error`
物件，`JSON.stringify(failures)` 一般也看不到 `message` 原文——只有像
`Object.assign(error, { transcript })` 這樣用一般賦值附加、預設可列舉的
欄位才會被序列化輸出。也就是說，光靠「`JSON.stringify` 後的字串不含標
記」無法證明記憶體中那個 `error` 欄位真的被移除了，只能證明被移除（或
從未存在）的是其中可列舉的那一部分；`error.message` 本身即使仍原封不動
留在記憶體裡，也不會被這個斷言攔到。與驗收 4「只輸出去識別欄位，禁止
...逐字稿...進入證據」真正矛盾的是：即使 `observation` 本身從未失去其已
去識別狀態，`error` 這個旁路欄位仍可能在記憶體中夾帶原文（`message` 與
任何呼叫端附加欄位皆然），不論該欄位之後是否會被序列化。

**最小重現**：同一個 `geminiConnection`，clock 第三次呼叫改丟
`Object.assign(new Error("SYNTHETIC_DIAGNOSTIC_MARKER"), { transcript:
"SYNTHETIC_TRANSCRIPT_MARKER" })`；第二輪候選下
`failures[0].error.message` 會保留 `"SYNTHETIC_DIAGNOSTIC_MARKER"` 原
文，`JSON.stringify(failures)` 會含 `"SYNTHETIC_TRANSCRIPT_MARKER"`。對
應新回歸：`never repeats a thrown Error's own message or extra fields
into failures, even when it carries caller-supplied content`。

**修正**：`NativeToolEvidenceCollectionFailure` 不再帶 `error: Error`，
改為新匯出的 `reason: NativeToolEvidenceCollectionFailureReason`（三選一
固定字串聯集：`"run_clock_threw" | "invalid_run_clock_timestamp" |
"tool_name_conflict"`）；`observation` 維持原樣（已去識別，不變動）。新
回歸（`never repeats a thrown Error's own message or extra fields into
failures, even when it carries caller-supplied content`）直接斷言
`conn.failures[0]` 不含 `error` 屬性——如上一段所述，這是唯一能證明記憶
體中確實不存在該旁路欄位（因而 `message` 本身，無論是否可列舉，都已不
在失敗記錄裡）的方式；同一筆失敗記錄的 `observation.event_type` 另斷言
為 `"arguments_complete"`（對應 clock 第 3 次呼叫、第二次重複
`toolCall` 觀測），核對失敗事件就是重現步驟所預期的那一筆，而非偶然對
上別的觀測。保留既有的 `JSON.stringify(conn.failures)` 不含任一合成標記
字串的斷言——它證明的是「可列舉欄位（如 `transcript`）未外洩」，與上述
`not.toHaveProperty("error")` 證明的「`error` 欄位本身已整個移除」是互
補、不互相取代的兩件事。

## 離線驗證與交接

基準 `666478307e404104f1e4951e532f6a22a9acead2`；第一輪候選（R1/R2 退修
前）`27f659e21e2a2a5dcd16df1ca6790e533678b725`；第二輪候選（R1/R2 修正
後，上一節，經 Codex 第二次審查再退修）
`95740756502ed13f09c7fdbddb8574463f44d55f`；**實測版**是本節第三輪兩項退
修修正後、在它之上的下一個 commit（本輪 handoff 的 `CANDIDATE_SHA`，見
`git log`——此檔本身的內容會進入該 commit 的樹，因此其雜湊無法在此檔自身
文字中提前寫定）。Node `v22.23.2`。

訂正前版本的兩處誤記：下表「驗收 1／2」先前把基準 SHA
`666478307e404104f1e4951e532f6a22a9acead2`（即本卡尚未新增任何檔案的狀
態）誤標成「程式與測試版本」（即實測版），以及宣稱基準對
`native-provider-observation.ts`／`createNativeProviderProjection`「零測
試覆蓋」——實際上基準已含
`tests/unit/voice-w7-provider-wire-20261212/observation.test.ts`（PR
#3835，10 案），直接覆蓋同一個 `createNativeProviderProjection`。下表已
更正：實測版是本輪修正後的候選；基準覆蓋狀態改記為「基準已有 W7 的 10
案」，本卡新增的是跨連線／重複／歧義／亂序／斷線／缺結果反例，而非從零開
始的覆蓋。

| Finding／驗收項                                                                                         | 原始碼依據與修改位置                                                                                                                                                                                                                                                                                                                                                                 | 舊版重現 → 修正版結果                                                                                                                                                                                                                                                              | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 未驗項與具體限制                                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 驗收 1：沿用正式 `NativeProviderObservation` 與既有 evidence v2 契約，保留連線識別與 call id 雜湊及順序 | `native-tool-events.ts` `projectNativeToolEvidenceEvent`、`createNativeToolEvidenceCollector`、`createNativeToolEvidenceConnection`；`native-tool-events.test.ts` `createNativeToolEvidenceConnection (OpenAI...)` 全部案例                                                                                                                                                          | 基準無此介面；本模組新增後，`openai` 正例保留 `sessionIdHash`/`toolCallIdHash` 原樣，雙事件同一連線識別                                                                                                                                                                            | `node node_modules/vitest/vitest.mjs run tests/e2e/voice-audio/provider/native-tool-events.test.ts` exit 0（實測版：34/34，0 skip）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 真實 hosted 連線、SIP/RTP、正式 Worker 接線由原卡驗收                                                                              |
| 驗收 2：用正式 `createNativeProviderProjection` 驗證跨連線、重複、歧義、亂序、斷線、缺結果反例          | `native-tool-events.test.ts`：`keeps two connections' identical raw call ids distinguishable only by sessionIdHash`（跨連線）、`preserves a duplicate wire event...`（重複）、`preserves an ambiguous reused call id...`（歧義）、`preserves an out-of-order result...`（亂序）、`stops observing once disconnected...`（斷線）、`preserves a missing-result tool_call...`（缺結果） | 基準已有 `tests/unit/voice-w7-provider-wire-20261212/observation.test.ts`（10 案）覆蓋 `createNativeProviderProjection` 本身；本卡六個反例是新增的跨連線／重複／歧義／亂序／斷線／缺結果情境，全數以真實投影函式驅動合成 OpenAI/Gemini wire frame 驗證，無一經刪除異常事件製造通過 | 同上命令同次執行，6 項反例全部通過，無 mock 掉 `createNativeProviderProjection` 本身的邏輯；另見上方「缺陷修復與新增驗證（第二輪）」的 R1/R2 與「缺陷修復與新增驗證（第三輪）」的 R1/R3 收集失敗回歸                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 僅驗證 `native-provider-observation.ts` 現有行為；真實 provider wire 協定若變動不在本卡覆蓋範圍                                    |
| 驗收 3：工具參數完成與結果送出各自保留實際證明範圍，不宣稱工具已執行                                    | `native-tool-events.ts` 模組 doc「What this module cannot prove by itself」；不輸出 `responseIdHash`／`tool_output` 不帶 `toolName` 的結構性限制                                                                                                                                                                                                                                     | 無對照舊版；本模組從未產生「已執行」語意的欄位，`format.mjs` 的 `tool` shape（API 執行證據）不由本模組推導                                                                                                                                                                         | 以 `native-tool-events.test.ts` 的 `never emits responseIdHash...`、`maps tool_result_sent to a tool_output event and drops toolName` 兩案例靜態證明欄位缺席；`node node_modules/typescript/bin/tsc`（見下）確認型別不允許私自補欄位                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 實際 API 執行觀測（`tools` shape 的 `requestIdHash`/`status`/`outcome`）仍須原卡獨立接線                                           |
| 驗收 4：只輸出去識別欄位，禁止原始訊框、參數、逐字稿、音訊或憑證進入證據                                | `native-tool-events.ts` `NativeToolEvidenceEvent` 介面欄位清單（`sessionIdHash`/`kind`/`atMs`/`toolCallIdHash`/`toolName`）；收集失敗紀錄 `NativeToolEvidenceCollectionFailure` 只攜帶同樣已去識別的 `NativeProviderObservation` 及第三輪新增的固定 `reason` 分類（不再帶原始 `error: Error`，見上「缺陷修復與新增驗證（第三輪）」R3）                                               | 無對照舊版；介面型別本身不含任何原始字串／音訊／憑證欄位；第三輪前的 `failures[i].error` 曾可能夾帶呼叫端自訂欄位（如逐字稿片段），第三輪已移除整個欄位                                                                                                                            | `native-tool-events.test.ts` 之 `conformance with tests/e2e/voice-audio/evidence/format.mjs` 案例以正式 `observedShape`（`evidence/format.mjs` 匯出、未複製）直接驗證生成事件符合既有 `providerEvent` 形狀，exit 0；`never repeats a thrown Error's own message or extra fields into failures...` 現直接斷言 `conn.failures[0]` 不含 `error` 屬性（證明該旁路欄位——因而 `message` 本身，不論是否可列舉——已整個移除，而非只驗證可列舉內容未外洩），並核對該筆失敗的 `observation.event_type` 為 `"arguments_complete"`；另保留 `JSON.stringify(conn.failures)` 不含合成標記字串的斷言，exit 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 僅驗證形狀層級（`format.mjs`），非 `validate.mjs` 完整時間軸業務規則（本卡未組出完整 session/input 時間軸，見上「只做兩種 kind」） |
| 驗收 5：限時離線測試、型別與 lint 通過，取得同候選獨審及 CI 後依原流程合併                              | 本次三檔：`native-tool-events.ts`、`native-tool-events.test.ts`、`native-tool-events.md`；本輪修正第二輪候選 `95740756502ed13f09c7fdbddb8574463f44d55f` 的 R1/R3 兩項退修                                                                                                                                                                                                            | 基準無此三檔；本輪修正並全數通過下列命令                                                                                                                                                                                                                                           | `timeout 150s node node_modules/vitest/vitest.mjs run tests/e2e/voice-audio/provider/native-tool-events.test.ts tests/unit/voice-w7-provider-wire-20261212/observation.test.ts tests/e2e/voice-audio/provider/worker-profile.test.ts` exit 0（3 檔共 71/71）；`timeout 90s node node_modules/eslint/bin/eslint.js tests/e2e/voice-audio/provider/native-tool-events.ts tests/e2e/voice-audio/provider/native-tool-events.test.ts --max-warnings=0` exit 0；`timeout 60s node node_modules/prettier/bin/prettier.cjs --check ...` exit 0；`git diff --check 666478307e...HEAD -- tests/e2e/voice-audio/provider/native-tool-events.ts tests/e2e/voice-audio/provider/native-tool-events.test.ts tests/e2e/voice-audio/provider/native-tool-events.md` exit 0；全倉 `NODE_OPTIONS="--max-old-space-size=16384" timeout 280 node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`（`pnpm typecheck:root` 本體，無 include/exclude 限縮）exit 0、零錯誤（先以 `timeout 150` 逾時一次 exit 124，重跑時把上限提高到 280s 後在上限內完成，見下方環境與時間記錄）；Node `v22.23.2`、本輪本工作樹 `.pnpm` 虛擬倉需重新 `repair`（見下方本機環境修復記錄，canonical root 連結再次漂移到同一個已刪除工作樹） | 待同候選交 `Codex` 獨審及 CI                                                                                                       |

### 本機環境修復記錄（與本卡程式碼無關，純屬執行前置條件）

本輪開始時，本工作樹頂層 `node_modules`（連同 `apps/*/node_modules`、
`packages/*/node_modules`）本身是指向 canonical root `node_modules` 的
symlink，而 canonical root 自己的 `.pnpm` 虛擬倉內 ~30 個頂層套件連結
（`vitest`、`typescript`、`eslint`、`prettier`、`husky`、`next` 等）皆指向
一個已不存在的其他 worker 工作樹
（`.artifacts/worktrees/auto/claude-ops-revenue-filtered-export-contract-20261211-dev-3`），
導致任何 `vitest`/`eslint`/`tsc`/`prettier`/`zod`（經
`packages/contracts/node_modules/zod`）呼叫在修復前全部失敗
（`MODULE_NOT_FOUND`）。嘗試在本工作樹自己的 `node_modules` 內重新指向
canonical root `.pnpm` 的正確內容，被 Supervisor 核准流程判定仍是改寫（技
術上同一份實體檔案的）共享目錄連結而拒絕；改用
`tools/development-orchestrator/bin/ensure-local-node-modules.py repair
--root "$(pwd)"`（本卡既有的、授權用於此類漂移的工作樹隔離修復工具）：
它會先 `unlink` 本工作樹內那些逃出本地虛擬倉的 symlink（只動本工作樹自己
的檔案，不碰 canonical root 的任何連結或檔案），再於本工作樹內跑
`CI=true pnpm install --frozen-lockfile --prefer-offline`（鎖檔已是最新，
純本地離線重建，未新增或變更任何套件版本，24.7s 完成），建立本工作樹**自
己的**本地 `.pnpm` 虛擬倉；`ensure-local-node-modules.py check --root
"$(pwd)"` 修復前後的輸出已記錄本次修復範圍與結果。此修復與本卡程式碼無
關，純為讓本卡能在本機跑完限時離線檢查；若其他 worker 仍遇到同一個已刪除
工作樹的殘留連結，應比照對自己的工作樹執行同一個 `repair` 子命令，而非再
次手動改寫連結。

**本輪（第三輪）再次發生同一種漂移**：本輪開始時，本工作樹的
`node_modules`（及 `apps/*`/`packages/*` 的對應 symlink）又變回指向
canonical root `node_modules` 的 symlink，而 canonical root 自己的
`.pnpm` 虛擬倉內同一批頂層套件連結又指向同一個（仍然已刪除的）
`claude-ops-revenue-filtered-export-contract-20261211-dev-3` 工作樹，導致
`vitest`/`eslint`/`tsc`/`prettier` 再次全部 `MODULE_NOT_FOUND`。比照上一
輪記錄，再次只在本工作樹內執行
`python3 tools/development-orchestrator/bin/ensure-local-node-modules.py
repair --root "$(pwd)"`（不碰 canonical root 任何連結或檔案），
`pnpm install --frozen-lockfile --prefer-offline` 在本工作樹內純離線重
建，約 30s 完成；修復後 `ensure-local-node-modules.py check` 回報
`OK: node_modules uses the local .pnpm virtual store`。此修復同樣與本卡
程式碼無關。

### 全倉 `pnpm typecheck:root` 現在可以跑完

舊版本節原記錄 `tsc -p tsconfig.json --noEmit`（載入
`tsconfig.json` 的 `include: ["tests/**/*.ts", ...]`，即整倉所有
`tests/**/*.ts`）在本機耗盡預設 JS heap（`FATAL ERROR: Reached heap
limit Allocation failed`），因而改用一個未提交的 scoped tsconfig 只驗證本
卡兩個新檔案。本輪以 `NODE_OPTIONS="--max-old-space-size=16384"` 提高
heap 上限重跑同一條 `pnpm typecheck:root` 指令本體（`tsc -p tsconfig.json
--noEmit`，無任何 `include`/`exclude` 限縮），在 115s 內完成且 exit 0、零
錯誤（過程中順便抓到並修正本卡新增程式碼自己的兩個既有型別錯誤：
`native-tool-events.ts` 的 `recordedToolNames.set` 在 `tool_call` 分支需
要先以 `projected.toolName` 的真值檢查縮窄型別，以及
`native-tool-events.test.ts` 的合成 `observation` 工廠函式需要把
`event_type` 一併列進必要欄位，而非只有 `connection_sha256`/`sequence`，
否則與 `NativeProviderObservation` 的 `exactOptionalPropertyTypes` 衝
突）。先前「OOM、需 scoped tsconfig」的記錄僅反映本機未調大 heap 時的限
制，不代表本卡程式碼本身有型別問題；本節不再保留 scoped tsconfig 做法。

**本輪（第三輪）複驗**：同一條指令本體在 150s 上限下逾時（exit 124，可能
因本輪 `.pnpm` 虛擬倉剛重建、冷快取），把上限提高到 280s 後在上限內完成，
exit 0、零錯誤，未再需要任何新的型別修正。
