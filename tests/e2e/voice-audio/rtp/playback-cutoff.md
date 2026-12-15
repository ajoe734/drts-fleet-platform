# 插話後舊播放截止與殘留音訊量測

`VOICE-E2E-RTP-001-DEV-2` 是 `VOICE-E2E-RTP-001`（owner `Claude`、reviewer `Claude2`）下可獨立驗證的開發單。原卡保留原交付範圍與外部驗收；本卡只新增這三個檔案，不代行外部操作，不修改原卡、其候選或任何既有模組（包含 `VOICE-E2E-RTP-001-DEV` 的 `track-analysis.mjs`/`track-analysis.test.mjs`、`tests/e2e/voice-audio/scenario/timeline.mjs` 及 `tests/e2e/voice-audio/sip-ua-spike/` 的音調區段判定與正式媒體試驗入口）。完成後以候選 SHA 記回原卡，續由原卡接實際雙向擷取重驗。

基準：`origin/dev` @ `610d5af78d638c78b8a8c5f5c56624a199d32911`（與本工作樹起點相同）。

## 退修紀錄

Codex 首輪獨審對候選 `49af17e6e8d6487f341946fbac67f34eb4a96908`（generation `cadca7694fca4d2eafd738853a3ba8b4`，PR #4029）判定 F1（阻斷）＋F2–F6（高）六項缺陷，詳見下方「逐項缺陷與修正」。本版（新 SHA，見倉庫 `git log` 的本次提交）為同一 generation 的修復版本，三個檔案全部重寫。

## 範圍與依據

唯讀核對：

- `6d22559886dfcf08a68ac8304a497d5127ee1a5a`（`VOICE-E2E-RTP-001-DEV` #3987，建立 `track-analysis.mjs`）：本模組直接重用其匯出的 `PCMU_TRACK_PROFILE`、`validateTrackProfile`、`unwrapSequenceNumbers`、`analyzeTrackPackets`、`reconstructTrackPcm`、`buildTrackWav`、`describeTrackWav`，不重寫序號/timestamp 回繞展開、不重寫損失／重複／重排統計、不重寫 WAV 分軌還原與解碼後靜音判定。
- `apps/voice-media-worker/src/server/native-voice-route.ts:504–516`（`handleBargeIn()` 呼叫點）：實際插話是由「偵測到非回音的 caller 語音起始」觸發，不是由 assistant 新世代音訊的出現觸發。本模組的 `bargeInStartMs` 因此必須來自 caller 音軌本身觀測到的第一個有聲幀，不能用 callee 新世代首幀代替（見下方 F1）。
- `docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md:105`（C04 barge-in smoke）：「在實際 assistant 播音時插入更正 WAV」同樣確認插話事件源自 caller 音訊，不是 callee 音訊。
- `tests/e2e/voice-audio/scenario/timeline.mjs` 與 `apps/voice-media-worker/src/server/output-fence.ts:266–289` 的播放身分慣例：`playbackIdHash`、`playbackGeneration` 的欄位命名沿用，但實際不變量是「一個 `playbackIdHash` 一旦出現只能對應單一 `playbackGeneration`」，**不是**「一個世代只能對應單一 `playbackIdHash`」——同一世代可因重試被重新呈現在不同的 `playbackIdHash` 下（見下方 F5）。本模組在封包層獨立核對這個較窄的不變量，不呼叫或修改 `timeline.mjs`。
- `tests/e2e/voice-audio/evidence/format.mjs:93–103,474` 的 `nat`（非負安全整數）與 `media.bargeInCutoffMs`：本模組額外回傳與該型別相容的非負 `bargeInCutoffMs`，和可為負值的診斷用 `cutoffDelayMs` 分開（見下方 F6）。本卡不修改 `format.mjs`／`validate.mjs`，欄位如何串接由原卡決定。

## 為何需要雙向擷取，且不能用 SSRC 推定播放歸屬

助理（callee）方向的 RTP 輸出在整通電話中通常只有**同一個 SSRC**；插話造成的播放世代切換是應用層事件，序號與 timestamp 在同一 SSRC 下連續遞增，**RTP 封包本身不帶任何世代欄位**。因此 callee 方向每筆輸入記錄需額外帶一個**顯式、非由封包推定**的 `attribution` 欄位：

```js
attribution: null | { callIdHash, playbackIdHash, playbackGeneration }
```

`null` 表示「此幀確實被觀測到，但擷取管線未能附上播放身分」——這與遺失（從未觀測到）不同，兩者在輸出中分開計數（`unattributedFrameCount` vs. `counts.lostPacketCount`）。本模組不解析、不猜測、不以 `ssrc`、`sequenceNumber` 或 payload 內容反推 `attribution`；呼叫端必須在擷取當下就把身分如實標記在每筆記錄上。

但「插話起點」本身不是播放身分問題，而是**方向**問題：真正的插話是 caller 開始說話，不是 callee 開始播放新世代（兩者通常前後相關，但系統對插話的反應——清除 output fence、啟動新世代——正是由偵測到 caller 的真實語音起始觸發，見上方 `native-voice-route.ts` 依據）。因此本模組的輸入改為 `analyzeBidirectionalCall` 同形狀的雙向合併擷取：

```js
{ direction: "caller" | "callee", ssrc, payloadType, sequenceNumber, timestamp, arrivalMs, payload, attribution }
```

- `caller` 方向：永遠不帶 `attribution`（caller 本身不是播放），帶則視為結構錯誤（`unexpected_caller_attribution`）。
- `callee` 方向：沿用上述 `attribution` 慣例。

## 介面

```js
import { measurePlaybackCutoff, CUTOFF_REASONS } from "./playback-cutoff.mjs";

const result = measurePlaybackCutoff(packets, {
  callIdHash,
  oldPlaybackGeneration,   // 被插話中斷的世代
  oldPlaybackIdHash,       // 被中斷的「這一次特定播放嘗試」的 ID
  newPlaybackGeneration,   // 應接手的世代，須 > oldPlaybackGeneration
  newPlaybackIdHash,       // 接手的「這一次特定播放嘗試」的 ID，須 != oldPlaybackIdHash
});
```

- `packets`：與 `analyzeBidirectionalCall` 相同的雙向、依到達時間遞增排序的 PCMU 封包陣列（`direction`、`ssrc`、`payloadType`、`sequenceNumber`、`timestamp`、`arrivalMs`、`payload`），`callee` 方向每筆多帶上方 `attribution`。
- `selector` 綁定通話、**以及兩個具體的播放嘗試**（不只是世代號碼——見下方 F5）。
- 回傳：

  | 欄位 | 說明 |
  | --- | --- |
  | `precisionMs` | 量測精度下界，固定等於 `profile.packetizationMs`（PCMU 20 ms/幀）。 |
  | `determinable` | `reasons.length === 0`：代表本次量測沒有任何需要聲明的不確定因素（即使結果是「確認洩漏」也可能是 `true`）。 |
  | `reasons` | `CUTOFF_REASONS` 中的零或多個代碼。 |
  | `bargeInStartMs` | **到達時間**：caller 音軌中觀測到的第一個有聲（解碼後，非位元組字面）幀的 `arrivalMs`，**不是** callee 新世代首幀。無任何 caller 有聲幀時為 `null`（`NO_CALLER_BARGE_IN_OBSERVED`）。 |
  | `lastOldFrame` / `firstNewFrame` | `{ sequence, arrivalMs, mediaTimestampTicks, mediaTimeMs, silent }`：分別是舊／新世代（精確比對 `playbackGeneration` **與** `playbackIdHash` 兩者）中**到達時間**最晚／最早的已觀測幀（不是媒體序號極值——見下方 F3）。缺任一方時為 `null`（對應 `NO_OLD_GENERATION_FRAMES` / `NO_NEW_GENERATION_FRAMES`）。 |
  | `residualFrameCount` / `residualAudibleFrameCount` / `residualSilentFrameCount` | 僅在 `bargeInStartMs` 與 `lastOldFrame` 皆非 `null` 時才計算；否則為 `null`。`residualFrameCount` 是 `arrivalMs >= bargeInStartMs` 的舊世代**相異序號**幀數；依**解碼後** PCM 的 RMS 靜音判定（重用 `reconstructTrackPcm`/`buildTrackWav`/`describeTrackWav`，非位元組字面比對）分拆為可聞／靜音兩類。 |
  | `cutoffDelayMs` | `lastOldFrame.arrivalMs + precisionMs - bargeInStartMs`；**可為負值**（代表舊世代早於插話前就已停止），僅在兩個錨點皆存在時才計算。 |
  | `bargeInCutoffMs` | `Math.max(0, cutoffDelayMs)`；與 `cutoffDelayMs` 同時計算或同時為 `null`，是 `evidence/format.mjs` 的 `media.bargeInCutoffMs`（`nat`，非負安全整數）唯一能接受的形狀——`cutoffDelayMs` 本身不符合該型別，兩者分開回傳（見下方 F6）。 |
  | `counts` | `oldFrameCount`、`newFrameCount`、`otherPlaybackFrameCount`（既非所選新舊播放嘗試的其他歸屬幀數，涵蓋連續插話的「跨世代」情境**與**同世代內的重試）、`unattributedFrameCount`、`callerAudibleFrameCount`，以及分別轉述自 callee／caller 兩條音軌 `analyzeTrackPackets` 的 `lostPacketCount`／`duplicatePacketCount`／`reorderedPacketCount` 與 `callerLostPacketCount`／`callerDuplicatePacketCount`／`callerReorderedPacketCount`。 |

- `CUTOFF_REASONS`：

  | 代碼 | 觸發條件 | 對應的量測後果 |
  | --- | --- | --- |
  | `no_caller_barge_in_observed` | caller 音軌中沒有任何解碼後有聲的幀 | `bargeInStartMs`／`residual*`／`cutoffDelayMs`／`bargeInCutoffMs` 皆為 `null` |
  | `no_new_generation_frames_observed` | 選定的新播放嘗試零幀 | `firstNewFrame` 為 `null`；`residual*`／`cutoffDelayMs` 仍可能依 `lastOldFrame` 與 caller 起點計算 |
  | `no_old_generation_frames_observed` | 選定的舊播放嘗試零幀 | `lastOldFrame`／`residual*`／`cutoffDelayMs`／`bargeInCutoffMs` 皆為 `null` |
  | `old_generation_silent_only` / `new_generation_silent_only` | 選定播放嘗試的全部已觀測幀皆解碼為靜音 | 無法證明該播放嘗試真的發出過可聞音訊；其他欄位仍回傳但不得當作「已截止」的證據 |
  | `residual_frames_are_silence_only` | 有殘留幀但全部解碼為靜音 | 數字仍回傳，但不得當作「確認可聞洩漏」的證據 |
  | `unattributed_frames_in_window` | 從 `min(bargeInStartMs, lastOldFrame.arrivalMs)` 到**整個已觀測擷取窗的最後到達時間**之間，存在 `attribution === null` 的已觀測 callee 幀 | 既有數字可能低估真實殘留，需人工或上層複核 |
  | `other_playback_frames_present` | 擷取中出現非所選新舊播放嘗試的其他歸屬（第三世代，或所選世代內的重試） | 不影響新舊播放嘗試的計算，但代表需另外分段量測 |
  | `packet_loss_present` | caller 或 callee 任一方向的 `analyzeTrackPackets` 回報 `lostPacketCount > 0` | 無法排除關鍵幀落在遺失區間的可能性 |

## 拒絕（丟出例外，而非回傳不確定結果）

以下情境代表輸入本身違反既有契約，直接拒絕而非嘗試量測：

- 空陣列、任一方向零幀、未知的 `direction`、SSRC 混雜、雙向共用同一 SSRC、payload 長度錯誤、timestamp 與序號不一致——全部由重用的 `analyzeTrackPackets` 或本模組的雙向分流/交叉 SSRC 檢查拒絕（沿用 `analyzeBidirectionalCall` 的同名檢查精神）。
- `arrivalMs` 非有限非負數值（含 `null`、數字字串）或非遞增（`invalid_arrival_time` / `arrival_times_must_be_non_decreasing`）。
- `options.profile` 偏離正典 PCMU 8kHz/20ms/160-samples 契約，即使內部一致（例如 PT8＋16kHz＋10ms＋160 samples 仍自洽）也拒絕（`unsupported_profile_override`）——本模組的靜音解碼與精度假設只對正典 PCMU 成立。
- `selector` 欄位缺漏、`newPlaybackGeneration` 未嚴格大於 `oldPlaybackGeneration`，或兩個 `playbackIdHash` 相同（`invalid_selector`）。
- `caller` 方向封包帶有 `attribution`（`unexpected_caller_attribution`）。
- `callee` 方向 `attribution` 存在但缺欄位或型別錯誤（`malformed_attribution`）。
- `attribution.callIdHash` 與 `selector.callIdHash` 不符（`cross_call_attribution_packet`）。
- 同一展開後序號的重複到達彼此 `attribution` 不一致（`conflicting_attribution_for_duplicate_sequence`）。
- 同一 `playbackIdHash` 對應超過一個 `playbackGeneration`（`inconsistent_generation_for_playback_id`）。**不再**拒絕「同一 `playbackGeneration` 對應超過一個 `playbackIdHash`」——這是合法的重試情境，改列入 `otherPlaybackFrameCount`（見下方 F5）。

## 逐項缺陷與修正

| Finding | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、結果 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| F1［阻斷］單軌把 callee 新世代首幀當插話起點 | 舊 `playback-cutoff.mjs:97–122,210–231` 只吃單一 callee 軌；新版整個函式改吃雙向擷取（`direction` 分流 + `analyzeTrackPackets` 分軌重用），`bargeInStartMs` 改為 caller 音軌第一個解碼後有聲幀的 `arrivalMs`。依據 `native-voice-route.ts:504–516`、`docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md:105` | 舊：callee SSRC 2222 五幀（四舊一新）、caller SSRC 1111 四幀（ff,31,31,31）餵入僅 callee 版本會被 `mixed_ssrc_in_track` 拒絕，單餵 callee 得 `determinable=true、起點80、殘留0、延遲0`；新：同一組雙向封包餵入新版得 `起點20、殘留3幀(20/40/60)、延遲60ms`，與審查文字給出的預期完全一致 | `node --test tests/e2e/voice-audio/rtp/playback-cutoff.test.mjs`，第一個測試案例（見檔案開頭）逐欄位斷言 | 真實擷取管線是否真能同時提供 caller 與 callee 兩條逐幀資料，待原卡用實際雙向擷取驗證 |
| F2［高］未歸屬視窗只查兩個錨點之間 | 舊 `:240–261`；新版 `windowEndMs` 改為 `Math.max(...frames.map(arrivalMs))`（整個已觀測擷取窗的最後到達時間），`windowStartMs` 不變 | 舊：`[舊@0,新@20,null@40]` 得 `unattributedFrameCount=1` 卻 `true`、零殘留；新：同序列得 `determinable=false`、`reasons=[unattributed_frames_in_window]` | `node --test`，"an unattributed packet after the known anchors…" 案例 | — |
| F3［高］以媒體序號極值選端點 | 舊 `:204–215,228–253`；新版 `lastOldFrame`/`firstNewFrame` 改為 `arrivalMs` 極值（`reduce` 比較條件由 `sequence` 改 `arrivalMs`） | 舊：`[0,2,3,1]` 向量用 `p2@20` 算延遲得 `0`；新：正確選到 `p1@60`，延遲 `60ms`。反向 `[0,3,1,2]` 向量舊版漏算 `p3@20` 這個更早到達的新世代幀；新版 `firstNewFrame.arrivalMs=20` | `node --test`，兩個 "reorder: arrival-time (not media-sequence) extremes…" 案例 | — |
| F4［高］靜音判定只認位元組 `0xff` | 舊 `:83–89,236–238`；新版刪除 `isSilentPayload`，改用 `reconstructTrackPcm`/`buildTrackWav`/`describeTrackWav` 對單幀解碼後 RMS 判定（`isAudibleFrame`），並新增 `old_generation_silent_only`/`new_generation_silent_only` | 舊：`0x7f` 幀被判為可聞；新：解碼後判為靜音。舊：新舊各一幀全 `0xff` 仍 `true`；新：兩個新增 reason 同時觸發，`determinable=false` | `node --test`，"decoded (not byte-literal) silence…" 與 "a generation whose every frame decodes silent…" 案例 | 本模組對每幀單獨呼叫一次 WAV 解碼管線，效能上只適合測試規模的陣列；正式高流量擷取如需此判定，應由原卡評估批次化 |
| F5 timeline 每代唯一播放 ID 的誤稱 | 舊 `:144–165,178–185` 的 `inconsistent_playback_id_for_generation` 檢查；新版移除該檢查，`selector` 新增 `oldPlaybackIdHash`/`newPlaybackIdHash`，比對改為「世代＋播放 ID」二元組，不符的歸屬計入 `otherPlaybackFrameCount` 而非拋例外 | 舊：`[1/A,1/B,2/C]` 向量丟 `inconsistent_playback_id_for_generation`；新：同一世代兩個播放 ID 被接受，`otherPlaybackFrameCount` 正確計入重試幀，`reasons=[other_playback_frames_present]`（不是例外） | `node --test`，"a retried playback attempt within the selected old generation…" 案例 | — |
| F6 時序與 PCMU 邊界未受控 | 新增 `requireValidArrivalTimes`（型別＋非負＋遞增一次性檢查全部封包）；`mergeProfile` 新增正典比對（`unsupported_profile_override`）；新增 `bargeInCutoffMs = Math.max(0, cutoffDelayMs)`，兩者分開回傳 | 舊：`arrivalMs=[0,null]` 得 `determinable=true`；`["10","30"]` 字串得 `990`；PT8/16kHz/10ms/160 組合仍 `true`；`[0,100]` 得 `cutoffDelayMs=-80` 但無與 `nat` 相容的欄位。新：前三者全部拋例外（`invalid_arrival_time`／`unsupported_profile_override`）；第四者 `cutoffDelayMs=-80` 保留（診斷用），新增 `bargeInCutoffMs=0` 供 `media.bargeInCutoffMs`（`nat`）使用 | `node --test`，"rejects invalid arrival times…"、"rejects a profile override…"、"cutoffDelayMs can be negative…" 三案例；`node --input-type=module -e` 對照見下 | 舊版 test.mjs:59 的註解誤稱該案例結果為 `-20ms`（實際算式為 `0`）；本次重寫已移除該誤導註解並以獨立案例驗證負值行為 |

## 離線驗證

```bash
timeout 30s node --test --test-reporter=spec tests/e2e/voice-audio/rtp/playback-cutoff.test.mjs
timeout 30s node --test --test-reporter=spec tests/e2e/voice-audio/rtp/track-analysis.test.mjs
```

本機（Node.js `v22.23.2`）實測：`playback-cutoff.test.mjs` 32 項全數通過（`node --test`，退出 0，零略過）；重跑 `track-analysis.test.mjs`（29 項，退出 0，零略過）確認未造成回歸。

正例涵蓋：F1 的雙向插話起點主案例（起點20／殘留3幀／延遲60ms）、插話前舊世代已乾淨結束（`cutoffDelayMs=0`）、負的 `cutoffDelayMs`＋非負 `bargeInCutoffMs`、重排（兩個方向，分別暴露 `lastOldFrame`／`firstNewFrame` 選取錯誤）、重複到達不重複計入殘留、callee 與 caller 兩條音軌的 16 位序號回繞、同世代重試不拋例外。

反例／不確定情境涵蓋：殘留幀僅為靜音（含位元組字面 `0xff` 與解碼後近靜音 `0x7f` 兩種）、未歸屬封包落在到達窗尾端（F2 修正重點）、新世代零幀（仍回報基於 caller 的殘留，`determinable=false`）、舊世代零幀、caller 全程靜音（`no_caller_barge_in_observed`）、新舊世代各自全靜音、第三世代同時出現、callee 與 caller 兩個方向的封包遺失、跨通話封包、重複到達歸屬衝突、世代對應多個播放 ID 矛盾（仍拒絕）、缺欄位的 `attribution`、caller 攜帶非法 `attribution`、空擷取、缺任一方向、未知 `direction`、雙向共用 SSRC、非法 `arrivalMs`（`null`／字串／負值）、非正典 profile 覆寫、`selector` 不合法（世代未遞增、缺 `callIdHash` 或任一 `playbackIdHash`）。可重跑指令與結果皆如上；未使用 skip。

```bash
node --check tests/e2e/voice-audio/rtp/playback-cutoff.mjs
node --check tests/e2e/voice-audio/rtp/playback-cutoff.test.mjs
```

均通過（exit 0）。`eslint` 在本工作樹因既有 `node_modules`（`packages/eslint-config/base.mjs` 缺 `@eslint/js`）未完整安裝而無法執行（canonical root 同樣缺失，屬預先存在、與本次變更無關的環境問題，與 `VOICE-E2E-RTP-001-DEV` 記錄的狀況相同）；已改以 `node --check` 做語法靜態檢查。

## 未驗項與接回位置

本卡僅做離線陣列分析與純函式單測，未啟動 UA、PBX、服務或容器，不含任何即時媒體來源，`attribution` 全部來自合成記憶體資料。以下仍待原卡 `VOICE-E2E-RTP-001` 選定實際媒體來源與實際插話觸發路徑後，將真實封包與真實播放身分餵入本模組重驗：

- 真實擷取管線是否真的能在每一幀 callee RTP 旁附上可靠的 `playbackIdHash`／`playbackGeneration`，以及是否能同時提供對齊的 caller 音軌供 `bargeInStartMs` 判定（本模組假設該身分與雙向對齊由上層系統可靠提供；若真實管線無法做到，原卡需另行設計取得方式，本模組不代行）。
- `unattributed_frames_in_window` 與 `old_generation_silent_only`/`new_generation_silent_only` 在真實遺失／抖動／VAD 誤判分布下出現的頻率與影響範圍（本模組的判定邏輯已可計算，但數值特性待真實擷取覆核）。
- 逐幀呼叫 WAV 解碼管線的效能特性，在真實流量規模下是否需要批次化（見上方 F4 列）。
- 與既有 `tests/e2e/voice-audio/evidence/format.mjs` 的 `media.bargeInCutoffMs` 欄位或其他驗收管線的實際接線（本模組只接受陣列與 selector 輸入、回傳純資料物件，不含任何 I/O，接線方式由原卡決定；COMPOSE 接線與原卡獨審維持不變）。
