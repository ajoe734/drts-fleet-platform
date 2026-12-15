# 插話後舊播放截止與殘留音訊量測

`VOICE-E2E-RTP-001-DEV-2` 是 `VOICE-E2E-RTP-001`（owner `Claude`、reviewer `Claude2`）下可獨立驗證的開發單。原卡保留原交付範圍與外部驗收；本卡只新增這三個檔案，不代行外部操作，不修改原卡、其候選或任何既有模組（包含 `VOICE-E2E-RTP-001-DEV` 的 `track-analysis.mjs`/`track-analysis.test.mjs`、`tests/e2e/voice-audio/scenario/timeline.mjs` 及 `tests/e2e/voice-audio/sip-ua-spike/` 的音調區段判定與正式媒體試驗入口）。完成後以候選 SHA 記回原卡，續由原卡接實際雙向擷取重驗。

基準：`origin/dev` @ `610d5af78d638c78b8a8c5f5c56624a199d32911`（與本工作樹起點相同；本輪再核對時 `origin/dev` 已前進至 `421322ca86b5726c5ab7f0842be8e167a5e481a6`，相關契約檔案無差異）。

## 退修紀錄

- 第一輪：Codex 獨審候選 `49af17e6e8d6487f341946fbac67f34eb4a96908`（generation `cadca7694fca4d2eafd738853a3ba8b4`，PR #4029）判定 F1（阻斷）＋F2–F6（高）六項缺陷。修復版候選 `c158082d8ae601681c883a74fe81b85e844192bc` 屬**新的** generation `64eea553011b49a2a34f5f301c200a9d`（舊版文件誤稱「同一 generation 的修復版本」，已更正）。
- 第二輪：Codex2 獨審候選 `c158082d8ae601681c883a74fe81b85e844192bc`（generation `64eea553011b49a2a34f5f301c200a9d`）判定 R1（阻斷，缺雙向通話來源核對）＋R2–R5（高，插話起點未綁定本次中斷／殘留觀測、語音與回音證據被忽略、caller 重複未去重、時序精度與溢位未受控）五項缺陷，詳見下方「逐項缺陷與修正」。本版（新 SHA，見倉庫 `git log` 的本次提交）為同一 generation 的修復版本，三個檔案全部修正。

## 範圍與依據

唯讀核對：

- `6d22559886dfcf08a68ac8304a497d5127ee1a5a`（`VOICE-E2E-RTP-001-DEV` #3987，建立 `track-analysis.mjs`）：本模組直接重用其匯出的 `PCMU_TRACK_PROFILE`、`validateTrackProfile`、`unwrapSequenceNumbers`、`analyzeTrackPackets`、`reconstructTrackPcm`、`buildTrackWav`、`describeTrackWav`，不重寫序號/timestamp 回繞展開、不重寫損失／重複／重排統計、不重寫 WAV 分軌還原與解碼後靜音判定（僅用於 callee 播放音軌；caller 語音／回音判定改用下方的外部證據，見 R3）。
- `apps/voice-media-worker/src/server/native-voice-route.ts:223,417–419,491–516`（`VoiceVadEchoGate` 的建構與 `handleBargeIn()` 呼叫點）：實際插話是由「偵測到 `assessment.speechCandidate && !assessment.likelyEcho`」觸發，不是由 assistant 新世代音訊的出現觸發，也不是由位元組字面「非靜音」觸發。`DEFAULT_VAD_RMS_THRESHOLD` 為 `400`。本模組的 `bargeInStartMs` 必須來自 caller 音軌本身、以這組證據判定的第一個合格幀，且該幀不得早於所選舊播放嘗試自己的第一個已觀測幀（見下方 F1、R2、R3）。
- `apps/voice-media-worker/src/media/audio-codec.ts`（`VoiceVadEchoGate.assessPcm16`、`muLawToPcm16`）與 `apps/voice-media-worker/src/media/confirmation-echo-reference.ts`（`ConfirmationEchoReference.recordSent`/`isLikelyEcho`）：本模組不重新實作語音/回音判定邏輯（「不另造 VAD」），`playback-cutoff.test.mjs` 直接在記憶體中匯入並呼叫這兩個正式模組，產生真實的 `speech` 證據夾具餵給 `measurePlaybackCutoff`；`measurePlaybackCutoff` 本身只驗證並消費呼叫端已提供的 `speech` 證據形狀，不解碼 caller payload、不呼叫這兩個模組（見下方 R3）。
- `docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md:105`（C04 barge-in smoke）：「在實際 assistant 播音時插入更正 WAV」同樣確認插話事件源自 caller 音訊，不是 callee 音訊。
- `tests/e2e/voice-audio/scenario/timeline.mjs` 與 `apps/voice-media-worker/src/media/output-fence.ts:266–289` 的播放身分慣例：`playbackIdHash`、`playbackGeneration` 的欄位命名沿用，但實際不變量是「一個 `playbackIdHash` 一旦出現只能對應單一 `playbackGeneration`」，**不是**「一個世代只能對應單一 `playbackIdHash`」——同一世代可因重試被重新呈現在不同的 `playbackIdHash` 下（見下方 F5）。本模組在封包層獨立核對這個較窄的不變量，不呼叫或修改 `timeline.mjs`。
- `tests/e2e/voice-audio/evidence/format.mjs:93–103,474` 的 `nat`（非負安全整數）與 `media.bargeInCutoffMs`：本模組直接呼叫這個正式驗證函式核對每一個非 `null` 的 `bargeInCutoffMs`（見下方 R5），而不只是用自訂的 `Math.max(0, …)` 猜測其形狀；和可為負值的診斷用 `cutoffDelayMs` 分開回傳（見下方 F6）。本卡不修改 `format.mjs`／`validate.mjs`，欄位如何串接由原卡決定。

## 為何需要雙向擷取，且不能用 SSRC 推定播放歸屬

助理（callee）方向的 RTP 輸出在整通電話中通常只有**同一個 SSRC**；插話造成的播放世代切換是應用層事件，序號與 timestamp 在同一 SSRC 下連續遞增，**RTP 封包本身不帶任何世代欄位**。因此 callee 方向每筆輸入記錄需額外帶一個**顯式、非由封包推定**的 `attribution` 欄位：

```js
attribution: null | { callIdHash, playbackIdHash, playbackGeneration }
```

`null` 表示「此幀確實被觀測到，但擷取管線未能附上播放身分」——這與遺失（從未觀測到）不同，兩者在輸出中分開計數（`unattributedFrameCount` vs. `counts.lostPacketCount`）。本模組不解析、不猜測、不以 `ssrc`、`sequenceNumber` 或 payload 內容反推 `attribution`；呼叫端必須在擷取當下就把身分如實標記在每筆記錄上。

但「插話起點」本身不是播放身分問題，而是**方向**問題：真正的插話是 caller 開始說話，不是 callee 開始播放新世代（兩者通常前後相關，但系統對插話的反應——清除 output fence、啟動新世代——正是由偵測到 caller 的真實、非回音語音起始觸發，見上方 `native-voice-route.ts` 依據）。因此本模組的輸入改為 `analyzeBidirectionalCall` 同形狀的雙向合併擷取：

```js
{ direction: "caller" | "callee", ssrc, callIdHash, payloadType, sequenceNumber, timestamp, arrivalMs, payload, attribution, speech }
```

- 每筆記錄（不分方向）都必須帶頂層 `callIdHash`，並與 `selector.callIdHash` 相符——這是獨立於播放歸屬的雙向通話來源關聯；caller 方向沒有 `attribution` 可供核對通話身分，若不檢查頂層欄位，一筆跨通話的 caller 封包就能在不帶任何播放歸屬的情況下，直接決定錯誤的 `bargeInStartMs`（見下方 R1）。
- `caller` 方向：永遠不帶 `attribution`（caller 本身不是播放），帶則視為結構錯誤（`unexpected_caller_attribution`）；改帶 `speech: { speechCandidate, likelyEcho, echoChecked }`——production 路由對同一幀實際計算出的 `VoiceVadEchoGate` 證據，而非本模組自行解碼判定（見下方 R3）。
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

- `packets`：與 `analyzeBidirectionalCall` 相同的雙向、依到達時間遞增排序的 PCMU 封包陣列，每筆都帶頂層 `callIdHash`；`callee` 方向每筆多帶上方 `attribution`，`caller` 方向每筆多帶上方 `speech`。
- `selector` 綁定通話、**以及兩個具體的播放嘗試**（不只是世代號碼——見下方 F5）。
- 回傳：

  | 欄位 | 說明 |
  | --- | --- |
  | `precisionMs` | 量測精度下界，固定等於 `profile.packetizationMs`（PCMU 20 ms/幀）。 |
  | `determinable` | `reasons.length === 0`：代表本次量測沒有任何需要聲明的不確定因素（即使結果是「確認洩漏」也可能是 `true`）。 |
  | `reasons` | `CUTOFF_REASONS` 中的零或多個代碼。 |
  | `bargeInStartMs` | **到達時間**：caller 音軌中，第一個滿足「`speech.speechCandidate` 為真且 `speech.likelyEcho` 為假」、**且到達時間不早於所選舊播放嘗試自己第一個已觀測幀**的幀之 `arrivalMs`，**不是** callee 新世代首幀，也不是任意解碼後有聲幀（見下方 R2、R3）。無任何合格幀時為 `null`（`NO_CALLER_BARGE_IN_OBSERVED`）。 |
  | `lastOldFrame` / `firstNewFrame` | `{ sequence, arrivalMs, mediaTimestampTicks, mediaTimeMs, silent }`：分別是舊／新世代（精確比對 `playbackGeneration` **與** `playbackIdHash` 兩者）中**到達時間**最晚／最早的已觀測幀（不是媒體序號極值——見下方 F3）。缺任一方時為 `null`（對應 `NO_OLD_GENERATION_FRAMES` / `NO_NEW_GENERATION_FRAMES`）。 |
  | `residualFrameCount` / `residualAudibleFrameCount` / `residualSilentFrameCount` | 僅在 `bargeInStartMs` 與 `lastOldFrame` 皆非 `null` 時才計算；否則為 `null`。`residualFrameCount` 是 `arrivalMs >= bargeInStartMs` 的舊世代**相異序號**幀數；依**解碼後** PCM 的 RMS 靜音判定（重用 `reconstructTrackPcm`/`buildTrackWav`/`describeTrackWav`，非位元組字面比對）分拆為可聞／靜音兩類。 |
  | `cutoffDelayMs` | `lastOldFrame.arrivalMs + precisionMs - bargeInStartMs`；**可為負值**（代表舊世代早於插話前就已停止），僅在兩個錨點皆存在時才計算。 |
  | `bargeInCutoffMs` | `Math.max(0, cutoffDelayMs)`，並以 `evidence/format.mjs` 的正式 `nat` 驗證過；與 `cutoffDelayMs` 同時計算或同時為 `null`，是 `media.bargeInCutoffMs`（`nat`，非負安全整數）唯一能接受的形狀——`cutoffDelayMs` 本身不符合該型別，兩者分開回傳（見下方 F6、R5）。 |
  | `counts` | `oldFrameCount`、`newFrameCount`、`otherPlaybackFrameCount`（既非所選新舊播放嘗試的其他歸屬幀數，涵蓋連續插話的「跨世代」情境**與**同世代內的重試）、`unattributedFrameCount`、`callerAudibleFrameCount`（`speech.speechCandidate` 為真的**相異**caller幀數，見下方 R4）、`callerLikelyEchoFrameCount`（`speech.likelyEcho` 為真的相異 caller 幀數，診斷用），以及分別轉述自 callee／caller 兩條音軌 `analyzeTrackPackets` 的 `lostPacketCount`／`duplicatePacketCount`／`reorderedPacketCount` 與 `callerLostPacketCount`／`callerDuplicatePacketCount`／`callerReorderedPacketCount`。 |

- `CUTOFF_REASONS`：

  | 代碼 | 觸發條件 | 對應的量測後果 |
  | --- | --- | --- |
  | `no_caller_barge_in_observed` | caller 音軌中沒有任何幀同時滿足「真實、非回音語音」**且**「到達時間不早於所選舊播放嘗試自己的第一個已觀測幀」 | `bargeInStartMs`／`residual*`／`cutoffDelayMs`／`bargeInCutoffMs` 皆為 `null` |
  | `no_new_generation_frames_observed` | 選定的新播放嘗試零幀 | `firstNewFrame` 為 `null`；`residual*`／`cutoffDelayMs` 仍可能依 `lastOldFrame` 與 caller 起點計算 |
  | `no_old_generation_frames_observed` | 選定的舊播放嘗試零幀 | `lastOldFrame`／`residual*`／`cutoffDelayMs`／`bargeInCutoffMs` 皆為 `null` |
  | `old_generation_silent_only` / `new_generation_silent_only` | 選定播放嘗試的全部已觀測幀皆解碼為靜音 | 無法證明該播放嘗試真的發出過可聞音訊；其他欄位仍回傳但不得當作「已截止」的證據 |
  | `residual_frames_are_silence_only` | 有殘留幀但全部解碼為靜音 | 數字仍回傳，但不得當作「確認可聞洩漏」的證據 |
  | `unattributed_frames_in_window` | 從 `min(bargeInStartMs, lastOldFrame.arrivalMs)` 到**整個已觀測擷取窗的最後到達時間**之間，存在 `attribution === null` 的已觀測 callee 幀 | 既有數字可能低估真實殘留，需人工或上層複核 |
  | `other_playback_frames_present` | 擷取中出現非所選新舊播放嘗試的其他歸屬（第三世代，或所選世代內的重試） | 不影響新舊播放嘗試的計算，但代表需另外分段量測 |
  | `packet_loss_present` | caller 或 callee 任一方向的 `analyzeTrackPackets` 回報 `lostPacketCount > 0` | 無法排除關鍵幀落在遺失區間的可能性 |
  | `no_callee_observation_after_barge_in` | callee 音軌的最後一個已觀測到達時間，早於 `bargeInStartMs`（插話之後完全沒有任何 callee 觀測） | `cutoffDelayMs`／`bargeInCutoffMs` 兩個錨點都存在、仍照算並回傳（純粹是兩個已觀測錨點的算式），但不得當作「已驗證截止」的證據——插話之後 callee 端實際發生了什麼完全沒有觀測（見下方 R2） |

## 拒絕（丟出例外，而非回傳不確定結果）

以下情境代表輸入本身違反既有契約，直接拒絕而非嘗試量測：

- 空陣列、任一方向零幀、未知的 `direction`、SSRC 混雜、雙向共用同一 SSRC、payload 長度錯誤、timestamp 與序號不一致——全部由重用的 `analyzeTrackPackets` 或本模組的雙向分流/交叉 SSRC 檢查拒絕（沿用 `analyzeBidirectionalCall` 的同名檢查精神）。
- `arrivalMs` 非有限非負**整數**（含 `null`、數字字串、小數）、超出本模組可安全計算的上界（`Number.MAX_SAFE_INTEGER - 1_000_000`），或非遞增（`invalid_arrival_time` / `arrival_times_must_be_non_decreasing`）——整數與安全上界要求是本輪新增（見下方 R5）。
- 任一方向封包缺頂層 `callIdHash`，或其值與 `selector.callIdHash` 不符（`invalid_packet_call_id` / `cross_call_packet`，本輪新增，見下方 R1）。
- `options.profile` 偏離正典 PCMU 8kHz/20ms/160-samples 契約，即使內部一致（例如 PT8＋16kHz＋10ms＋160 samples 仍自洽）也拒絕（`unsupported_profile_override`）——本模組的靜音解碼與精度假設只對正典 PCMU 成立。
- `selector` 欄位缺漏、`newPlaybackGeneration` 未嚴格大於 `oldPlaybackGeneration`，或兩個 `playbackIdHash` 相同（`invalid_selector`）。
- `caller` 方向封包帶有 `attribution`（`unexpected_caller_attribution`）；`speech` 缺欄位或型別錯誤（`invalid_caller_speech_evidence`，本輪新增，見下方 R3）。
- `callee` 方向 `attribution` 存在但缺欄位或型別錯誤（`malformed_attribution`）。
- `attribution.callIdHash` 與 `selector.callIdHash` 不符（`cross_call_attribution_packet`）。
- 同一展開後序號的重複到達，callee 彼此 `attribution` 不一致（`conflicting_attribution_for_duplicate_sequence`），或 caller 彼此 `speech` 不一致（`conflicting_caller_speech_for_duplicate_sequence`，本輪新增，見下方 R4）。
- 同一 `playbackIdHash` 對應超過一個 `playbackGeneration`（`inconsistent_generation_for_playback_id`）。**不再**拒絕「同一 `playbackGeneration` 對應超過一個 `playbackIdHash`」——這是合法的重試情境，改列入 `otherPlaybackFrameCount`（見下方 F5）。

## 逐項缺陷與修正

### 第一輪（Codex，候選 `49af17e6e`→`c158082d8`）

| Finding | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、結果 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| F1［阻斷］單軌把 callee 新世代首幀當插話起點 | 舊 `playback-cutoff.mjs:97–122,210–231` 只吃單一 callee 軌；新版整個函式改吃雙向擷取（`direction` 分流 + `analyzeTrackPackets` 分軌重用），`bargeInStartMs` 改為 caller 音軌第一個解碼後有聲幀的 `arrivalMs` | 舊：callee SSRC 2222 五幀（四舊一新）、caller SSRC 1111 四幀（ff,31,31,31）餵入僅 callee 版本會被 `mixed_ssrc_in_track` 拒絕，單餵 callee 得 `determinable=true、起點80、殘留0、延遲0`；新：同一組雙向封包餵入新版得 `起點20、殘留3幀(20/40/60)、延遲60ms` | `node --test`，第一個測試案例逐欄位斷言 | 本輪之後，R2/R3 進一步收斂「有聲」的判定（見下方第二輪） |
| F2［高］未歸屬視窗只查兩個錨點之間 | 舊 `:240–261`；`windowEndMs` 改為整個已觀測擷取窗的最後到達時間 | 舊：`[舊@0,新@20,null@40]` 得 `unattributedFrameCount=1` 卻 `true`、零殘留；新：`determinable=false`、`reasons=[unattributed_frames_in_window]` | `node --test`，"an unattributed packet after the known anchors…" 案例 | — |
| F3［高］以媒體序號極值選端點 | 舊 `:204–215,228–253`；`lastOldFrame`/`firstNewFrame` 改為 `arrivalMs` 極值 | 舊：`[0,2,3,1]` 向量用 `p2@20` 算延遲得 `0`；新：正確選到 `p1@60`，延遲 **40ms**（`60+20-40`；第一輪文件曾誤記為 60ms，已更正，見 `playback-cutoff.test.mjs:326–343`） | `node --test`，兩個 "reorder: arrival-time (not media-sequence) extremes…" 案例 | — |
| F4［高］靜音判定只認位元組 `0xff` | 舊 `:83–89,236–238`；改用 `reconstructTrackPcm`/`buildTrackWav`/`describeTrackWav` 對單幀解碼後 RMS 判定（`isAudibleFrame`，現僅用於 callee），新增 `old_generation_silent_only`/`new_generation_silent_only` | 舊：`0x7f` 幀被判為可聞；新：解碼後判為靜音 | `node --test`，"decoded (not byte-literal) silence…" 與 "a generation whose every frame decodes silent…" 案例 | 本模組對每幀單獨呼叫一次 WAV 解碼管線，效能上只適合測試規模的陣列；正式高流量擷取如需此判定，應由原卡評估批次化 |
| F5 timeline 每代唯一播放 ID 的誤稱 | 舊 `:144–165,178–185` 的 `inconsistent_playback_id_for_generation` 檢查；`selector` 新增 `oldPlaybackIdHash`/`newPlaybackIdHash`，不符的歸屬計入 `otherPlaybackFrameCount` 而非拋例外 | 舊：`[1/A,1/B,2/C]` 向量丟例外；新：同一世代兩個播放 ID 被接受，`reasons=[other_playback_frames_present]`（不是例外） | `node --test`，"a retried playback attempt within the selected old generation…" 案例 | — |
| F6 時序與 PCMU 邊界未受控 | 新增 `requireValidArrivalTimes`；`mergeProfile` 新增正典比對；新增 `bargeInCutoffMs = Math.max(0, cutoffDelayMs)` | 舊：`arrivalMs=[0,null]` 得 `true`；字串得 `990`；PT8/16kHz 組合仍 `true`；`[0,100]` 得 `-80` 但無 `nat` 相容欄位；新：前三者拋例外，第四者 `cutoffDelayMs=-80` 保留，新增 `bargeInCutoffMs=0` | `node --test`，三案例 | 本輪新增的 `bargeInCutoffMs` 當時只用 `Math.max` 自行猜測形狀，第二輪 R5 改為對正式 `nat` 驗證（見下方） |

### 第二輪（Codex2，候選 `c158082d8` 本身）

| Finding | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、結果 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| R1［阻斷］只核對 callee attribution 的通話身分，caller 無任何通話來源核對 | 舊版 `validateCalleeAttribution` 只檢查 `attribution.callIdHash`；caller 完全沒有通話身分欄位可核對。新增每筆封包（不分方向）必須帶頂層 `callIdHash`，於 `requireValidPacketEnvelope` 中與 `selector.callIdHash` 核對（`cross_call_packet`） | 舊：把 caller 封包的（假想的）通話身分換成別的通話，仍被當作同一通話處理；新：任何方向的 `callIdHash` 與 `selector.callIdHash` 不符即直接拋例外 | `node --test`，"rejects a caller packet whose top-level callIdHash names a different call…" 案例 | 真實擷取管線是否確實能在每一筆記錄（不只 callee attribution）上附上可靠的通話身分，待原卡用實際擷取驗證 |
| R2［高］插話起點未綁定「本次插話」，也未檢查插話後是否有任何後續觀測 | 舊版把 caller 音軌中第一個有聲幀直接當插話起點，不論它是否早於所選舊播放嘗試自己第一個已觀測幀；也沒有檢查插話之後 callee 端是否還有任何觀測。新增 `firstOldFrameArrivalMs` 下界（caller 候選幀必須不早於所選舊世代第一個已觀測幀）；新增 `no_callee_observation_after_barge_in`（插話後 callee 完全無觀測時標記不確定） | 舊：插話前的一次孤立發聲（早於舊播放開始）會被誤判為起點；插話之後擷取窗已結束（callee 端沒有任何後續幀）仍宣稱 `determinable=true`；新：前者改為尋找插話後、舊播放開始後的下一次真實發聲，後者改為 `determinable=false` 並標記新 reason | `node --test`，"barge-in speech observed only before…"、"a later barge-in, once the old generation has actually started…"、"cutoffDelayMs can be negative…"（原有案例、本輪改為非 `determinable`）、"zero new-generation frames…"（原有案例、本輪新增第二個 reason） | — |
| R3［高］把解碼後非靜音直接當插話，忽略 production 的 VAD 門檻與回音判定 | 舊版 `isAudibleFrame`（位元組解碼後 RMS 門檻極低）用於 caller 判定，會把產線 VAD 判為「非語音」或「回音」的幀誤判為插話。caller 改為必須攜帶外部提供的 `speech: { speechCandidate, likelyEcho, echoChecked }`（直接重用 `VoiceVadEchoGate.assessPcm16`/`ConfirmationEchoReference.isLikelyEcho` 計算的真實證據，見 `playback-cutoff.test.mjs` 開頭的生產模組匯入），判定條件改為 `speechCandidate && !likelyEcho`（與 `native-voice-route.ts:504` 一致） | 舊：`0xfe`（真實 RMS 8，低於門檻 400）被解碼判為有聲，誤判插話；caller 幀與剛送出的 callee 音訊波形相同（真實 `ConfirmationEchoReference` 判定 `likelyEcho=true`）也被誤判插話；新：兩案皆 `determinable=false`、`no_caller_barge_in_observed` | `node --test`，"a caller frame whose RMS stays under the production VAD's speech threshold…"、"a caller frame that matches recently-sent old-generation audio is flagged as echo…" 案例 | 本模組不重新實作 VAD/回音判定，`speech` 證據的正確性仍取決於上層擷取管線是否真的接上這兩個 production 類別；本卡的測試只在記憶體中直接呼叫它們產生夾具，不涉及任何服務或網路 |
| R4［高］caller 的重複到達未去重，造成矛盾證據被忽略、相異幀數被重複計入 | 舊版對 callee 的重複到達有展開序號去重與矛盾檢查，但 caller 完全沒有：直接對原始封包陣列逐一判定並計數。新增與 callee 對稱的 caller 去重（`callerFirstArrivalIndexBySeq`），矛盾的 `speech` 證據拋 `conflicting_caller_speech_for_duplicate_sequence`，一致的只計入一次 | 舊：同一序號兩次到達，一次靜音一次有聲，矛盾被忽略（取決於陣列順序，結果不穩定）；兩次到達皆有聲的相異幀只有一個，`callerAudibleFrameCount` 卻算成 2；新：矛盾拋例外；一致的重複只計入一次 | `node --test`，"rejects a duplicate caller arrival whose speech evidence contradicts…"、"a duplicate caller arrival with consistent speech evidence is counted once…" 案例 | — |
| R5［高］`arrivalMs` 未要求整數、未設安全上界，`bargeInCutoffMs` 只用自訂 `Math.max` 猜測、未經正式 `nat` 驗證 | 舊版 `requireValidArrivalTimes` 只檢查有限非負，不檢查整數與上界；`bargeInCutoffMs` 直接回傳 `Math.max(0, cutoffDelayMs)` 不做二次驗證。改名 `requireValidPacketEnvelope`，新增 `Number.isInteger` 與 `arrivalMs <= Number.MAX_SAFE_INTEGER - 1_000_000` 檢查；回傳前以 `evidence/format.mjs` 的 `nat(bargeInCutoffMs, "media.bargeInCutoffMs")` 驗證 | 舊：`caller@20.5`（小數毫秒）得 `bargeInCutoffMs=39.5`，不是安全整數；`arrivalMs` 接近 `Number.MAX_SAFE_INTEGER` 時，`+20`／`-x` 算式可能已經靜默失去精度；新：兩者皆在輸入驗證階段直接拋 `invalid_arrival_time`，不讓不精確的值進入任何算式 | `node --test`，"rejects a non-integer (fractional millisecond) arrivalMs"、"rejects an arrivalMs so close to Number.MAX_SAFE_INTEGER…" 案例 | 上界 `Number.MAX_SAFE_INTEGER - 1_000_000` 是本模組自訂的保守安全邊界（留給 `+packetizationMs` 與兩個錨點相減的算式足夠餘裕），不是任何外部契約規定的值 |

## 離線驗證

```bash
timeout 30s node --experimental-transform-types --test --test-reporter=spec tests/e2e/voice-audio/rtp/playback-cutoff.test.mjs
timeout 30s node --test --test-reporter=spec tests/e2e/voice-audio/rtp/track-analysis.test.mjs
```

**`playback-cutoff.test.mjs` 必須加上 `--experimental-transform-types`**：測試檔在記憶體中直接匯入兩個正式 production TypeScript 模組（`apps/voice-media-worker/src/media/audio-codec.ts`、`confirmation-echo-reference.ts`）以產生真實的 caller `speech` 證據夾具（見上方 R3），不加這個旗標會因 `VoiceVadEchoGate` 建構子的參數屬性語法（TS parameter property）直接拋 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`（已實測確認）。`confirmation-echo-reference.ts` 內部以 `tsc` 模組解析慣例匯入 `"./audio-codec"`（無副檔名），Node 原生 ESM 解析器無法處理；測試檔用 `node:module` 的 `register()` 掛載一個僅內嵌在測試檔自身（`data:` URL，未落地任何新檔案）、只重寫這一個 specifier 的最小 loader 來補上副檔名，不改動 `apps/voice-media-worker` 任何檔案，也不啟動任何服務或網路。

本機（Node.js `v22.23.2`）實測：`playback-cutoff.test.mjs` 41 項全數通過（`node --test`，退出 0，零略過，含本輪旗標與 production 模組匯入噪音之外的 `ExperimentalWarning`／`MODULE_TYPELESS_PACKAGE_JSON` 警告不影響結果）；重跑 `track-analysis.test.mjs`（29 項，退出 0，零略過，不需要上述旗標）確認未造成回歸。

正例涵蓋：F1 的雙向插話起點主案例（起點20／殘留3幀／延遲60ms）、插話前舊世代已乾淨結束（`cutoffDelayMs=0`）、負的 `cutoffDelayMs`＋非負 `bargeInCutoffMs`（本輪起同時標記 `no_callee_observation_after_barge_in`）、重排（兩個方向，分別暴露 `lastOldFrame`／`firstNewFrame` 選取錯誤，延遲正確值為 40ms／60ms）、重複到達不重複計入殘留（callee 與 caller 兩側皆有，見 R4）、callee 與 caller 兩條音軌的 16 位序號回繞、同世代重試不拋例外、插話前的孤立發聲不算數但插話後（舊播放已開始）的真實發聲正確算作起點（60ms／殘留2幀／延遲40ms，見 R2）。

反例／不確定情境涵蓋：殘留幀僅為靜音（含位元組字面 `0xff` 與解碼後近靜音 `0x7f` 兩種）、未歸屬封包落在到達窗尾端（F2 修正重點）、新世代零幀（同時標記 `no_callee_observation_after_barge_in`）、舊世代零幀、caller 全程靜音（`no_caller_barge_in_observed`）、新舊世代各自全靜音、第三世代同時出現、callee 與 caller 兩個方向的封包遺失、跨通話封包（callee attribution 與本輪新增的頂層 `callIdHash` 兩種）、重複到達歸屬衝突（callee attribution 與本輪新增的 caller `speech` 兩種）、世代對應多個播放 ID 矛盾（`inconsistent_generation_for_playback_id`，即**同一 `playbackIdHash`** 對應超過一個 `playbackGeneration` 時仍拒絕——不是「一個世代對應多個播放 ID」，那是合法重試，見上方 F5）、缺欄位的 `attribution`／`speech`、caller 攜帶非法 `attribution`、空擷取、缺任一方向、未知 `direction`、雙向共用 SSRC、非法 `arrivalMs`（`null`／字串／負值／本輪新增的小數與接近 `Number.MAX_SAFE_INTEGER`）、非正典 profile 覆寫、`selector` 不合法（世代未遞增、缺 `callIdHash` 或任一 `playbackIdHash`）、插話前孤立發聲不足以成立（R2）、低於 VAD 門檻的近靜音與已證回音皆不足以成立（R3）。可重跑指令與結果皆如上；未使用 skip。

```bash
node --check tests/e2e/voice-audio/rtp/playback-cutoff.mjs
node --check tests/e2e/voice-audio/rtp/playback-cutoff.test.mjs
```

均通過（exit 0）。`eslint` 在本工作樹因既有 `node_modules`（`packages/eslint-config/base.mjs` 缺 `@eslint/js`）未完整安裝而無法執行（canonical root 同樣缺失，屬預先存在、與本次變更無關的環境問題，與 `VOICE-E2E-RTP-001-DEV` 記錄的狀況相同）；已改以 `node --check` 做語法靜態檢查。

## 未驗項與接回位置

本卡僅做離線陣列分析與純函式單測，未啟動 UA、PBX、服務或容器，不含任何即時媒體來源，`attribution` 全部來自合成記憶體資料；`speech` 證據雖然呼叫了兩個真實 production 模組，輸入仍是測試自建的合成 PCMU payload，不是任何真實語音或真實擷取。以下仍待原卡 `VOICE-E2E-RTP-001` 選定實際媒體來源與實際插話觸發路徑後，將真實封包、真實播放身分與真實 VAD/回音證據餵入本模組重驗：

- 真實擷取管線是否真的能在每一幀 callee RTP 旁附上可靠的 `playbackIdHash`／`playbackGeneration`、在每一幀 caller RTP 旁附上可靠的頂層 `callIdHash` 與真實的 `VoiceVadEchoGate`/`ConfirmationEchoReference` 證據，以及是否能同時提供對齊的雙向音軌供 `bargeInStartMs` 判定（本模組假設該身分、通話來源與語音/回音證據皆由上層系統可靠提供；若真實管線無法做到，原卡需另行設計取得方式，本模組不代行）。
- `unattributed_frames_in_window`、`old_generation_silent_only`/`new_generation_silent_only` 與本輪新增的 `no_callee_observation_after_barge_in` 在真實遺失／抖動／VAD 誤判分布下出現的頻率與影響範圍（本模組的判定邏輯已可計算，但數值特性待真實擷取覆核）。
- 逐幀呼叫 WAV 解碼管線（callee 側）的效能特性，在真實流量規模下是否需要批次化（見上方 F4 列）。
- 與既有 `tests/e2e/voice-audio/evidence/format.mjs` 的 `media.bargeInCutoffMs` 欄位或其他驗收管線的實際接線（本模組只接受陣列與 selector 輸入、回傳純資料物件，不含任何 I/O，接線方式由原卡決定；COMPOSE 接線與原卡獨審維持不變）。
- 測試檔案透過 `node:module` 的 `register()` 補上的 TS 模組解析 patch，只對這一個已知的 `"./audio-codec"` specifier 生效，且只在測試進程內有效；若未來 `confirmation-echo-reference.ts` 新增其他無副檔名的相對匯入，測試檔需要同步更新該 patch（本卡不修改 `apps/voice-media-worker` 原始碼本身）。
