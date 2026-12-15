# 插話後舊播放截止與殘留音訊量測

`VOICE-E2E-RTP-001-DEV-2` 是 `VOICE-E2E-RTP-001`（owner `Claude`、reviewer `Claude2`）下可獨立驗證的開發單。原卡保留原交付範圍與外部驗收；本卡只新增這三個檔案，不代行外部操作，不修改原卡、其候選或任何既有模組（包含 `VOICE-E2E-RTP-001-DEV` 的 `track-analysis.mjs`/`track-analysis.test.mjs`、`tests/e2e/voice-audio/scenario/timeline.mjs` 及 `tests/e2e/voice-audio/sip-ua-spike/` 的音調區段判定與正式媒體試驗入口）。完成後以候選 SHA 記回原卡，續由原卡接實際雙向擷取重驗。

基準：`origin/dev` @ `610d5af78d638c78b8a8c5f5c56624a199d32911`（與本工作樹起點相同）。

## 範圍與依據

唯讀核對：

- `6d22559886dfcf08a68ac8304a497d5127ee1a5a`（`VOICE-E2E-RTP-001-DEV` #3987，建立 `track-analysis.mjs`）：本模組直接重用其匯出的 `PCMU_TRACK_PROFILE`、`PCMU_SILENCE_BYTE`、`validateTrackProfile`、`unwrapSequenceNumbers`、`analyzeTrackPackets`，不重寫序號/timestamp 回繞展開、不重寫損失／重複／重排統計、不重寫 WAV 分軌還原。
- `tests/e2e/voice-audio/scenario/timeline.mjs` 的播放身分慣例：`playbackIdHash`、`playbackGeneration` 的欄位命名與「代次只能遞增、每個代次對應單一播放 ID」不變量（對照 `applyProposalPresented`/`applyConfirmationDecided` 的 `STALE_GENERATION` 檢查精神），本模組採相同欄位名與相同方向的一致性要求，但在封包層獨立核對，不呼叫或修改 `timeline.mjs`。
- `tests/e2e/voice-audio/evidence/format.mjs` 的 `observedShape.media.bargeInCutoffMs`（既有媒體觀測契約已保留此欄位但尚無計算邏輯）：本模組是這類量測的其中一種可重用計算來源，但本卡不修改 `format.mjs`／`validate.mjs`，欄位如何串接由原卡決定。

## 為何不能用 SSRC 推定播放歸屬

助理（callee）方向的 RTP 輸出在整通電話中通常只有**同一個 SSRC**；插話造成的播放世代切換是應用層事件，序號與 timestamp 在同一 SSRC 下連續遞增，**RTP 封包本身不帶任何世代欄位**。因此本模組要求每筆輸入記錄額外帶一個**顯式、非由封包推定**的 `attribution` 欄位：

```js
attribution: null | { callIdHash, playbackIdHash, playbackGeneration }
```

`null` 表示「此幀確實被觀測到，但擷取管線未能附上播放身分」——這與遺失（從未觀測到）不同，兩者在輸出中分開計數（`unattributedFrameCount` vs. `counts.lostPacketCount`）。本模組不解析、不猜測、不以 `ssrc`、`sequenceNumber` 或 payload 內容反推 `attribution`；呼叫端必須在擷取當下就把身分如實標記在每筆記錄上。

## 介面

```js
import { measurePlaybackCutoff, CUTOFF_REASONS } from "./playback-cutoff.mjs";

const result = measurePlaybackCutoff(packets, {
  callIdHash,
  oldPlaybackGeneration, // 被插話中斷的世代
  newPlaybackGeneration, // 應接手的世代，須 > oldPlaybackGeneration
});
```

- `packets`：與 `analyzeTrackPackets`/`reconstructTrackPcm` 相同的單方向、單 SSRC、依到達時間遞增排序的 PCMU 封包陣列（`direction`、`ssrc`、`payloadType`、`sequenceNumber`、`timestamp`、`arrivalMs`、`payload`），每筆多帶上述 `attribution`。
- 回傳：

  | 欄位 | 說明 |
  | --- | --- |
  | `precisionMs` | 量測精度下界，固定等於 `profile.packetizationMs`（PCMU 20 ms/幀）；逐幀判定不可能細於這個粒度。 |
  | `determinable` | `reasons.length === 0`：代表本次量測沒有任何需要聲明的不確定因素（即使結果是「確認洩漏」也可能是 `true`——`determinable` 回答的是「證據是否完整」，不是「結果是否乾淨」）。 |
  | `reasons` | `CUTOFF_REASONS` 中的零或多個代碼，逐項列出無法判定或需要保留的理由。 |
  | `bargeInStartMs` | **到達時間**：觀測到的新世代第一幀 `arrivalMs`；完全由輸入的 `attribution`＋`arrivalMs` 算出，不是外部事件。無任何新世代封包時為 `null`（`NO_NEW_GENERATION_FRAMES`）。 |
  | `lastOldFrame` | `{ sequence, arrivalMs, mediaTimestampTicks, mediaTimeMs, silent }`：舊世代中展開後序號最大（= 媒體時間最晚）的已觀測幀。無任何舊世代封包時為 `null`（`NO_OLD_GENERATION_FRAMES`）。 |
  | `firstNewFrame` | 與 `lastOldFrame` 同形狀，對應新世代中展開後序號最小的已觀測幀。 |
  | `residualFrameCount` / `residualAudibleFrameCount` / `residualSilentFrameCount` | 僅在 `bargeInStartMs` 與 `lastOldFrame` 皆非 `null` 時才計算；否則為 `null`（缺少起點或終點都不得宣稱「無殘留」）。`residualFrameCount` 是 `arrivalMs >= bargeInStartMs` 的舊世代**相異序號**幀數；依內容是否全為 `PCMU_SILENCE_BYTE` 分拆為可聞／靜音兩類。 |
  | `cutoffDelayMs` | `lastOldFrame.arrivalMs + precisionMs - bargeInStartMs`；可為負值（代表舊世代早於插話前就已停止），同樣僅在兩個錨點皆存在時才計算。 |
  | `counts` | `oldFrameCount`、`newFrameCount`、`otherGenerationFrameCount`（既非所選新舊世代的其他世代幀數，涵蓋連續插話的「跨世代」情境）、`unattributedFrameCount`、以及直接轉述自 `analyzeTrackPackets` 的 `lostPacketCount`／`duplicatePacketCount`／`reorderedPacketCount`。 |

- `CUTOFF_REASONS`：

  | 代碼 | 觸發條件 | 對應的量測後果 |
  | --- | --- | --- |
  | `no_new_generation_frames_observed` | 新世代零幀 | `bargeInStartMs`／`residual*`／`cutoffDelayMs` 皆為 `null` |
  | `no_old_generation_frames_observed` | 舊世代零幀 | `lastOldFrame`／`residual*`／`cutoffDelayMs` 皆為 `null` |
  | `residual_frames_are_silence_only` | 有殘留幀但全部是 `PCMU_SILENCE_BYTE` | 數字仍回傳，但不得當作「確認可聞洩漏」的證據 |
  | `unattributed_frames_in_window` | `[bargeInStartMs, lastOldFrame.arrivalMs]` 區間內存在 `attribution === null` 的已觀測幀 | 既有數字可能低估真實殘留，需人工或上層複核 |
  | `other_generation_frames_present` | 擷取中出現非所選新舊世代的第三個世代 | 不影響新舊世代的計算，但代表連續插話需另外分段量測 |
  | `packet_loss_present` | `analyzeTrackPackets` 回報 `lostPacketCount > 0` | 無法排除關鍵幀落在遺失區間的可能性 |

## 拒絕（丟出例外，而非回傳不確定結果）

以下情境代表輸入本身違反既有契約，直接拒絕而非嘗試量測（沿用 `track-analysis.mjs` 的風格：結構性錯誤丟例外，量測不確定性才用回傳值表達）：

- 空陣列、SSRC 混雜、payload 長度錯誤、timestamp 與序號不一致等——全部由重用的 `analyzeTrackPackets` 拒絕。
- `selector` 欄位缺漏或 `newPlaybackGeneration` 未嚴格大於 `oldPlaybackGeneration`（`invalid_selector`）。
- `attribution` 存在但缺欄位或型別錯誤（`malformed_attribution`）。
- `attribution.callIdHash` 與 `selector.callIdHash` 不符（`cross_call_attribution_packet`，對應「跨通話」反例）。
- 同一展開後序號的重複到達彼此 `attribution` 不一致（`conflicting_attribution_for_duplicate_sequence`）。
- 同一 `playbackIdHash` 對應超過一個 `playbackGeneration`，或同一 `playbackGeneration` 對應超過一個 `playbackIdHash`（`inconsistent_generation_for_playback_id` / `inconsistent_playback_id_for_generation`）。

## 離線驗證

```bash
timeout 30s node --test tests/e2e/voice-audio/rtp/playback-cutoff.test.mjs
```

本機（Node.js `v22.23.2`）實測 21 項全數通過（`node --test`，退出 0），且重跑 `tests/e2e/voice-audio/rtp/track-analysis.test.mjs`（29 項）確認未造成回歸。正例涵蓋：插話前舊世代已乾淨結束（含負的 `cutoffDelayMs`）、插話後仍收到舊世代可聞音訊（最小反例 a）、重排造成舊世代幀到達延後而被正確計入殘留、重複到達不重複計入殘留、16 位序號回繞橫跨世代邊界。反例／不確定情境涵蓋：殘留幀僅為靜音（最小反例 b 之一，`residual_frames_are_silence_only`）、量測窗內存在缺歸屬封包（最小反例 b 之二，`unattributed_frames_in_window`）、新世代零封包、舊世代零封包、靜音與缺歸屬同時發生且兩世代皆零封包、第三世代同時出現（跨世代）、世代邊界附近遺失封包（`packet_loss_present`）、跨通話封包、重複到達歸屬衝突、世代與播放 ID 互相矛盾（兩個方向）、缺欄位的 `attribution`、空擷取、`selector` 不合法（世代未遞增、缺 `callIdHash`）。可重跑指令與結果皆如上；未使用 skip。

`eslint` 在本工作樹因既有 `node_modules`（`packages/eslint-config/base.mjs` 缺 `@eslint/js`）未完整安裝而無法執行（canonical root 同樣缺失，屬預先存在、與本次變更無關的環境問題，與 `VOICE-E2E-RTP-001-DEV` 記錄的狀況相同）；改以 `node --check` 對 `playback-cutoff.mjs` 與 `playback-cutoff.test.mjs` 做語法靜態檢查，皆通過。

## 未驗項與接回位置

本卡僅做離線陣列分析與純函式單測，未啟動 UA、PBX、服務或容器，不含任何即時媒體來源，`attribution` 全部來自合成記憶體資料。以下仍待原卡 `VOICE-E2E-RTP-001` 選定實際媒體來源與實際插話觸發路徑後，將真實封包與真實播放身分餵入本模組重驗：

- 真實擷取管線是否真的能在每一幀 RTP 旁附上可靠的 `playbackIdHash`／`playbackGeneration`（本模組假設該身分由上層系統可靠提供；若真實管線無法做到逐幀附帶身分，原卡需另行設計取得方式，本模組不代行）。
- `unattributed_frames_in_window` 在真實遺失／抖動分布下出現的頻率與影響範圍（本模組的判定邏輯已可計算，但數值特性待真實擷取覆核）。
- 與既有 `tests/e2e/voice-audio/evidence/format.mjs` 的 `media.bargeInCutoffMs` 欄位或其他驗收管線的實際接線（本模組只接受陣列與 selector 輸入、回傳純資料物件，不含任何 I/O，接線方式由原卡決定；COMPOSE 接線與原卡獨審維持不變）。
