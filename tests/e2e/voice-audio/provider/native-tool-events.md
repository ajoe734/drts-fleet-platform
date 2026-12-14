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
import { projectNativeToolEvidenceEvent } from "./native-tool-events";

const unsubscribe = subscribeNativeProviderObservation((observation) => {
  const event = projectNativeToolEvidenceEvent(observation, clock());
  if (event) pushIntoObservedProviderEvents(event);
});
```

`clock()` 須與該次 run 其餘 `observed.provider.events` 時間軸同一來源；本模組
不讀系統時鐘、不做任何 I/O。把這段接到真正 hosted run 是原卡自己的驗收，不
是本卡的。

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

## 離線驗證與交接

程式與測試版本 `666478307e404104f1e4951e532f6a22a9acead2`，Node `v22.23.2`。

| Finding／驗收項                                                                                         | 原始碼依據與修改位置                                                                                                                                                                                                                                                                                                                                                                 | 舊版重現 → 修正版結果                                                                                                                                                                      | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 未驗項與具體限制                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 驗收 1：沿用正式 `NativeProviderObservation` 與既有 evidence v2 契約，保留連線識別與 call id 雜湊及順序 | `native-tool-events.ts` `projectNativeToolEvidenceEvent`、`createNativeToolEvidenceConnection`；`native-tool-events.test.ts` `createNativeToolEvidenceConnection (OpenAI...)` 全部案例                                                                                                                                                                                               | 基準無此介面；本模組新增後，`openai` 正例保留 `sessionIdHash`/`toolCallIdHash` 原樣，雙事件同一連線識別                                                                                    | `node node_modules/vitest/vitest.mjs run tests/e2e/voice-audio/provider/native-tool-events.test.ts` exit 0（25/25，0 skip）                                                                                                                                                                                                                                                                                                                                                                       | 真實 hosted 連線、SIP/RTP、正式 Worker 接線由原卡驗收                                                                                                                                      |
| 驗收 2：用正式 `createNativeProviderProjection` 驗證跨連線、重複、歧義、亂序、斷線、缺結果反例          | `native-tool-events.test.ts`：`keeps two connections' identical raw call ids distinguishable only by sessionIdHash`（跨連線）、`preserves a duplicate wire event...`（重複）、`preserves an ambiguous reused call id...`（歧義）、`preserves an out-of-order result...`（亂序）、`stops observing once disconnected...`（斷線）、`preserves a missing-result tool_call...`（缺結果） | 基準對 `native-provider-observation.ts`（含 `createNativeProviderProjection`）零測試覆蓋；本輪六個反例全數以真實投影函式驅動合成 OpenAI/Gemini wire frame 驗證，無一經刪除異常事件製造通過 | 同上命令同次執行，6 項反例全部通過，無 mock 掉 `createNativeProviderProjection` 本身的邏輯                                                                                                                                                                                                                                                                                                                                                                                                        | 僅驗證 `native-provider-observation.ts` 現有行為；真實 provider wire 協定若變動不在本卡覆蓋範圍                                                                                            |
| 驗收 3：工具參數完成與結果送出各自保留實際證明範圍，不宣稱工具已執行                                    | `native-tool-events.ts` 模組 doc「What this module cannot prove by itself」；不輸出 `responseIdHash`／`tool_output` 不帶 `toolName` 的結構性限制                                                                                                                                                                                                                                     | 無對照舊版；本模組從未產生「已執行」語意的欄位，`format.mjs` 的 `tool` shape（API 執行證據）不由本模組推導                                                                                 | 以 `native-tool-events.test.ts` 的 `never emits responseIdHash...`、`maps tool_result_sent to a tool_output event and drops toolName` 兩案例靜態證明欄位缺席；`node node_modules/typescript/bin/tsc`（見下）確認型別不允許私自補欄位                                                                                                                                                                                                                                                              | 實際 API 執行觀測（`tools` shape 的 `requestIdHash`/`status`/`outcome`）仍須原卡獨立接線                                                                                                   |
| 驗收 4：只輸出去識別欄位，禁止原始訊框、參數、逐字稿、音訊或憑證進入證據                                | `native-tool-events.ts` `NativeToolEvidenceEvent` 介面欄位清單（`sessionIdHash`/`kind`/`atMs`/`toolCallIdHash`/`toolName`）                                                                                                                                                                                                                                                          | 無對照舊版；介面型別本身不含任何原始字串／音訊／憑證欄位                                                                                                                                   | `native-tool-events.test.ts` 之 `conformance with tests/e2e/voice-audio/evidence/format.mjs` 案例以正式 `observedShape`（`evidence/format.mjs` 匯出、未複製）直接驗證生成事件符合既有 `providerEvent` 形狀，exit 0                                                                                                                                                                                                                                                                                | 僅驗證形狀層級（`format.mjs`），非 `validate.mjs` 完整時間軸業務規則（本卡未組出完整 session/input 時間軸，見上「只做兩種 kind」）                                                         |
| 驗收 5：限時離線測試、型別與 lint 通過，取得同候選獨審及 CI 後依原流程合併                              | 本次新增三檔：`native-tool-events.ts`、`native-tool-events.test.ts`、`native-tool-events.md`                                                                                                                                                                                                                                                                                         | 基準無此三檔；本輪新增並全數通過下列命令                                                                                                                                                   | `timeout 150s node node_modules/vitest/vitest.mjs run tests/e2e/voice-audio/provider/native-tool-events.test.ts` exit 0（25/25）；`timeout 60s node node_modules/eslint/bin/eslint.js tests/e2e/voice-audio/provider/native-tool-events.ts tests/e2e/voice-audio/provider/native-tool-events.test.ts --max-warnings=0` exit 0；`timeout 60s node node_modules/prettier/bin/prettier.cjs --check ...`（修正後）exit 0；`timeout 180s tsc --noEmit`（scoped tsconfig，見下）exit 0；Node `v22.23.2` | 待同候選交 `Codex` 獨審及 CI；`pnpm typecheck:root` 全倉型別檢查在本機因整倉 `tests/**/*.ts` 載入量 OOM（見下），改以限定本模組兩檔的 scoped tsconfig 驗證，建議 CI 環境資源充足下另行確認 |

### 本機環境修復記錄（與本卡程式碼無關，純屬執行前置條件）

本機共享 `node_modules`（`drts-fleet-platform/node_modules` 及
`packages/contracts/node_modules`）在本輪開始時，其中 ~30 個頂層套件連結
（`vitest`、`typescript`、`eslint`、`prettier`、`@eslint/js`、`zod` 等）皆指向
一個已不存在的其他 worker 工作樹
（`.artifacts/worktrees/auto/claude-ops-revenue-filtered-export-contract-20261211-dev-3`），
導致任何 `vitest`/`eslint`/`tsc`/`prettier` 呼叫在修復前全部失敗（`MODULE_NOT_FOUND`）。
已核實每個失效連結在本機 `.pnpm` store 都有相同版本的既有內容
（例如 `vitest@4.1.4...`、`zod@4.6.7`），因此只在**本卡隔離工作樹自己的**
`node_modules`（以及其內 `packages/contracts/node_modules`，同屬本工作樹路
徑）新建本地陰影連結指到正確的本機 `.pnpm` 內容，未改動共享 canonical root
的任何連結或檔案、未執行 `pnpm install`、未新增或變更任何套件版本。此修復
與本卡程式碼無關，純為讓本卡能在本機跑完限時離線檢查；若其他 worker 的
`node_modules` 仍指向同一個已刪除的工作樹，仍需在各自工作樹比照處理，或由
Supervisor 在 canonical root 層級統一修復。

### scoped tsconfig 說明

`pnpm typecheck:root`（`tsc -p tsconfig.json --noEmit`）會載入
`tsconfig.json` 的 `include: ["tests/**/*.ts", ...]`，即整個倉庫所有
`tests/**/*.ts`，在本機執行時於型別檢查階段耗盡 JS heap
（`FATAL ERROR: Reached heap limit Allocation failed`），與本卡新增的兩個檔
案無關，是既有整倉規模問題。為了仍能驗證本卡兩個新檔案本身型別正確，另外
用一個繼承 `tsconfig.json`、僅把 `include` 限定成這兩個檔案路徑的臨時
scoped tsconfig（未提交，僅本機執行用），確認 exit 0、零錯誤。原卡／CI 環
境資源足夠時，仍應以 `pnpm typecheck:root` 的整倉結果為準。
