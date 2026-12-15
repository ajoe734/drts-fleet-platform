# 雙向 RTP 封包序列分析與 WAV 分軌還原

`VOICE-E2E-RTP-001-DEV` 是 `VOICE-E2E-RTP-001`（owner `Claude`、reviewer `Claude2`）下可獨立驗證的開發單。原卡保留原交付範圍與外部驗收；本卡只新增這三個檔案，不代行外部操作，不修改原卡、其候選或任何既有模組（包含 `tests/e2e/voice-audio/sip-ua-spike/` 的音調區段判定與正式媒體試驗入口）。完成後以候選 SHA 記回原卡，續由原卡接實際媒體來源重驗。

## 範圍與依據

依 `#3885` 唯讀核對：

- `tests/fixtures/voice-audio-e2e/wav.mjs`（WAV→PCMU 轉碼，RIFF 解析與削波檢查慣例）。
- `tests/e2e/voice-audio/sip-to-llm-sim/sip-rtp-ua.mjs`（RTP 封包編解碼欄位：`sequenceNumber`、`timestamp`、`ssrc`、`payloadType`、`payload`）與同目錄 `audio-synth.mjs`（μ-law↔PCM16、`encodeWavPcm16`/`decodeWavPcm16`，本模組直接重用，未重寫）。
- `tests/e2e/voice-audio/sip-ua-spike/verify_capture.py` 的 `rtp_stream`/`validate_trace`（既有 SPIKE 分析）：該函式是「乾淨基準」驗證器，任何遺失、重排或重複即直接拒絕整段擷取。本模組的差異正是把這類情況從「直接拒絕」改成「可計算的統計結果」（參見下方驗收對照），且不觸碰 SPIKE 的音調區段判定（`audio.py` 的 `has_tone`/`count_tone`）或建立第二條實際通話路徑。

輸入是**單一已排序（依到達時間遞增）的合併封包陣列**，模擬一次擷取中雙向交錯到達的紀錄；每筆紀錄明確帶 `direction`、`ssrc`、`payloadType`、`sequenceNumber`、`timestamp`、`arrivalMs`、`payload`（PCMU 20 ms/160 bytes）。純函式運算，不開 socket、不綁 UA、不啟動 PBX 或服務。

## 介面

```js
import {
  PCMU_TRACK_PROFILE,
  validateTrackProfile,
  unwrapSequenceNumbers,
  analyzeTrackPackets,
  reconstructTrackPcm,
  buildTrackWav,
  describeTrackWav,
  analyzeBidirectionalCall,
} from "./track-analysis.mjs";

const result = analyzeBidirectionalCall(packets, { roles: ["caller", "callee"] });
// result.tracks.caller / result.tracks.callee: { analysis, reconstruction, wavBytes, description }
```

- `analyzeTrackPackets`／`reconstructTrackPcm` 作用於**單一方向、單一 SSRC**的封包陣列（到達順序 = 輸入陣列順序）；`analyzeBidirectionalCall` 是合併擷取的入口，依 `direction` 分流後各自呼叫前兩者，並加上跨方向檢查。
- 序號（16 位）與 timestamp（32 位）皆以回繞感知（wrap-aware）展開；展開後以「序號差 × 160 樣本」反推期望 timestamp 並逐包核對，任何不一致（外來或毀損封包）直接拒絕（`timestamp_inconsistent_with_sequence_at_arrival_index_*`）。
- 統計以展開後序號去重計數：`receivedPacketCount` 僅計相異序號、`duplicatePacketCount` 計同序號重複到達、`reorderedPacketCount` 計到達時小於當時已知最大序號的「新」序號、`lostPacketCount = expectedPacketCount - receivedPacketCount`。三者互不誤記（見下方對照）。
- `jitterMs` 採 RFC 3550 §6.4.1 平滑估計，僅在相異序號的到達序列上累加，重複到達略過不參與估計。
- `reconstructTrackPcm` 以展開後序號的最小/最大值建立定長時間軸，缺口填 PCMU 靜音位元組 `0xff`；回傳的 `receivedFrameCount`／`filledFrameCount` 明確分離「實收」與「補值」，補值永不計入 `receivedFrameCount`，呼叫端不得把補值當實收。
- `buildTrackWav`／`describeTrackWav` 重用 `audio-synth.mjs` 的 `ulawToPcm16Le`/`encodeWavPcm16`/`decodeWavPcm16`，往返不落地檔案；`describeTrackWav` 僅由解析出的 WAV PCM 重新推導時長、每 20 ms 分幀靜音、μ-law 飽和碼削波（`isMulawClipByte`／解碼後量值 `±32124`）與內容 SHA-256，可供任何人以同一組 bytes 重跑驗證。
- `analyzeBidirectionalCall` 拒絕：未知方向標籤（`unknown_source_direction`）、任一方向封包為空（`empty_track`）、同方向混 SSRC（`mixed_ssrc_in_track`）、兩方向共用同一 SSRC（`cross_direction_ssrc_reuse`，對應「PBX Playback 冒充 caller」的結構性證據——回程把 caller 自己的 SSRC 複用在返程上）、重建後整軌皆為靜音（`empty_echo`，對應「空回音」）、宣告取樣率非 8 kHz（`unsupported_sample_rate_for_pcmu_payload_type`，經 `validateTrackProfile`）。

## 與 SPIKE 既有分析的差異對照

| 情境 | `verify_capture.rtp_stream`（既有，乾淨基準） | 本模組 |
| --- | --- | --- |
| 遺失 | `require` 直接拒絕整段擷取 | `lostPacketCount` 可計算，重建軌道於缺口填靜音並單獨計入 `filledFrameCount` |
| 重複 | 視為序號不連續而拒絕 | `duplicatePacketCount` 單獨計數，重建只取首次到達內容，不重複寫入 |
| 重排 | 視為序號不連續而拒絕 | `reorderedPacketCount` 單獨計數，重建依展開後序號寫入正確偏移，不受到達順序影響 |
| 16/32 位回繞 | 未處理回繞情境（固定短測試向量） | `unwrapSequenceNumbers` 與 timestamp 展開皆回繞感知，覆蓋序號與 timestamp 兩種回繞 |
| 抖動 | 累加但不對外回傳 | `jitterMs` 對外回傳，依相同平滑公式可由固定向量手算覆核 |

## 離線驗證

```bash
timeout 30s node --test tests/e2e/voice-audio/rtp/track-analysis.test.mjs
```

本機（Node.js `v22.23.2`）實測 29 項全數通過（`node --test`，退出 0）。正例涵蓋：PCMU 單聲道 20 ms/160 samples 乾淨基準（含逐樣本內容雜湊以 `ulawSampleToLinear16` 獨立覆核）、16 位序號回繞、32 位 timestamp 回繞、重複、重排、遺失、重複＋重排＋遺失同時出現的單一向量、抖動（以手算 RFC 3550 公式覆核兩個案例，含重複到達不干擾抖動估計）、雙向重疊序號/timestamp 空間的來源隔離、μ-law 飽和碼削波偵測。反例涵蓋：混 SSRC、payload 長度錯誤、非 PCMU payload type、到達時間非遞增、timestamp 與序號不一致、序號/timestamp/SSRC 超界、空軌、宣告取樣率錯誤、未知方向標籤、缺一方向、同方向混 SSRC、跨方向共用 SSRC（PBX Playback 冒充 caller）、空回音、角色設定錯誤、空擷取、WAV 無法解析。

`eslint` 在本工作樹因既有 `node_modules`（`packages/eslint-config/base.mjs` 缺 `@eslint/js`）未完整安裝而無法執行（canonical root 同樣缺失，屬預先存在、與本次變更無關的環境問題）；改以 `node --check` 對兩個新檔案做語法靜態檢查，皆通過。`git diff --check` 對本次新增內容無空白字元錯誤。

## 未驗項與接回位置

本卡僅做離線陣列分析與純函式單測，未啟動 UA、PBX、服務或容器，不含任何即時媒體來源。以下仍待原卡 `VOICE-E2E-RTP-001` 選定實際媒體來源（例如 SPIKE 的 PJSUA2/Asterisk 擷取）後，將真實封包餵入本模組重驗：

- 真實網路下的到達時間與抖動分布（本模組之抖動估計邏輯已可計算，但數值特性待真實擷取覆核）。
- 真實 PBX/SIP UA 產生的封包是否滿足本模組對 timestamp-序號一致性的假設（本模組假設來源為固定 160 samples/包的 CBR PCMU，無靜音抑制；若來源有舒適噪音或可變封包大小需原卡另行評估）。
- 與既有 `sip-rtp-ua.mjs`／`sip-ua-spike` 擷取管線的實際接線（本模組只接受陣列輸入，不含任何 I/O，接線方式由原卡決定）。
