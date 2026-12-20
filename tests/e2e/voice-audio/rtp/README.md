# 雙向 RTP 封包序列分析與 WAV 分軌還原

`VOICE-E2E-RTP-001-DEV` 是 `VOICE-E2E-RTP-001`（owner `Claude`、reviewer `Claude2`）下可獨立驗證的開發單。原卡保留原交付範圍與外部驗收；本卡只新增這三個檔案，不代行外部操作，不修改原卡、其候選或任何既有模組（包含 `tests/e2e/voice-audio/sip-ua-spike/` 的音調區段判定與正式媒體試驗入口）。完成後以候選 SHA 記回原卡，續由原卡接實際媒體來源重驗。

## 範圍與依據

依 `#3885` 唯讀核對：

- `tests/fixtures/voice-audio-e2e/wav.mjs`（WAV→PCMU 轉碼，RIFF 解析與削波檢查慣例）。
- `tests/e2e/voice-audio/sip-to-llm-sim/sip-rtp-ua.mjs`（RTP 封包編解碼欄位：`sequenceNumber`、`timestamp`、`ssrc`、`payloadType`、`payload`）與同目錄 `audio-synth.mjs`（μ-law↔PCM16、`encodeWavPcm16`/`decodeWavPcm16`，本模組直接重用，未重寫）。
- `tests/e2e/voice-audio/sip-ua-spike/verify_capture.py` 的 `rtp_stream`/`validate_trace`（既有 SPIKE 分析）：該函式是「乾淨基準」驗證器，任何遺失、重排或重複即直接拒絕整段擷取。本模組的差異正是把這類情況從「直接拒絕」改成「可計算的統計結果」（參見下方驗收對照），且不觸碰 SPIKE 的音調區段判定（`audio.py` 的 `has_tone`/`count_tone`）或建立第二條實際通話路徑。

輸入是**依到達時間排序（允許同時到達）的單一合併封包陣列**，模擬一次擷取中雙向交錯到達的紀錄；每筆紀錄明確帶 `direction`、`ssrc`、`payloadType`、`sequenceNumber`、`timestamp`、`arrivalMs`、`payload`（PCMU 20 ms/160 bytes）。純函式運算，不開 socket、不綁 UA、不啟動 PBX 或服務。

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

const result = analyzeBidirectionalCall(packets, {
  roles: ["caller", "callee"],
});
// result.tracks.caller / result.tracks.callee: { analysis, reconstruction, wavBytes, description }
```

- `analyzeTrackPackets`／`reconstructTrackPcm` 作用於**單一方向、單一 SSRC**的封包陣列（到達順序 = 輸入陣列順序）；`analyzeBidirectionalCall` 是合併擷取的入口，依 `direction` 分流後各自呼叫前兩者，並加上跨方向檢查。
- 固定 PCMU 分軌只接受數值 PT 0。可省略 `options.profile.payloadType` 或明示 `{ profile: { payloadType: 0 } }`。`mergeProfile` 合併預設值後，與直接傳完整設定給 `validateTrackProfile` 一樣，非零值或型別錯誤（含字串 `"0"` 及明示 `undefined`）均拋出 `unsupported_profile_override`。`buildTrackWav` 和 `describeTrackWav` 也經過此檢查。每包仍須明示 `payloadType: 0`，不符時拋出 `unexpected_payload_type`。
- 每包 `payload` 必須是恰好 160 bytes 的 `Uint8Array` 或 Node.js `Buffer`，可用較大緩衝區中的 160-byte 視圖。首包及重複包均在去重前驗證。型別不符拋出 `invalid_payload_bytes`，視圖大小或 `profile.samplesPerPacket` 不符拋出 `invalid_payload_sample_count`。任一方向驗證失敗，整次呼叫拋錯，不回傳分軌 WAV。
- 序號（16 位）與 timestamp（32 位）皆以回繞感知（wrap-aware）展開；展開後以「序號差 × 160 樣本」反推期望 timestamp 並逐包核對，任何不一致（外來或毀損封包）直接拒絕（`timestamp_inconsistent_with_sequence_at_arrival_index_*`）。
- 統計以展開後序號去重計數：`receivedPacketCount` 僅計相異序號、`duplicatePacketCount` 計同序號重複到達、`reorderedPacketCount` 計到達時小於當時已知最大序號的「新」序號、`lostPacketCount = expectedPacketCount - receivedPacketCount`。三者互不誤記（見下方對照）。
- `jitterMs` 採 RFC 3550 §6.4.1 平滑估計，僅在相異序號的到達序列上累加，重複到達略過不參與估計。
- `reconstructTrackPcm` 以展開後序號的最小/最大值建立定長時間軸，缺口填 PCMU 靜音位元組 `0xff`；回傳的 `receivedFrameCount`／`filledFrameCount` 明確分離「實收」與「補值」，補值永不計入 `receivedFrameCount`，呼叫端不得把補值當實收。
- `buildTrackWav`／`describeTrackWav` 重用 `audio-synth.mjs` 的 `ulawToPcm16Le`/`encodeWavPcm16`/`decodeWavPcm16`，往返不落地檔案；`describeTrackWav` 僅由解析出的 WAV PCM 重新推導時長、每 20 ms 分幀靜音、μ-law 飽和碼削波（`isMulawClipByte`／解碼後量值 `±32124`）與內容 SHA-256，可供任何人以同一組 bytes 重跑驗證。
- `analyzeBidirectionalCall` 拒絕：未知方向標籤（`unknown_source_direction`）、任一方向封包為空（`empty_track`）、同方向混 SSRC（`mixed_ssrc_in_track`）、兩方向共用同一 SSRC（`cross_direction_ssrc_reuse`，對應「PBX Playback 冒充 caller」的結構性證據——回程把 caller 自己的 SSRC 複用在返程上）、重建後整軌皆為靜音（`empty_echo`，對應「空回音」）、宣告取樣率非 8 kHz（`unsupported_sample_rate_for_pcmu_payload_type`，經 `validateTrackProfile`）。

## 與 SPIKE 既有分析的差異對照

| 情境         | `verify_capture.rtp_stream`（既有，乾淨基準） | 本模組                                                                             |
| ------------ | --------------------------------------------- | ---------------------------------------------------------------------------------- |
| 遺失         | `require` 直接拒絕整段擷取                    | `lostPacketCount` 可計算，重建軌道於缺口填靜音並單獨計入 `filledFrameCount`        |
| 重複         | 視為序號不連續而拒絕                          | `duplicatePacketCount` 單獨計數，重建只取首次到達內容，不重複寫入                  |
| 重排         | 視為序號不連續而拒絕                          | `reorderedPacketCount` 單獨計數，重建依展開後序號寫入正確偏移，不受到達順序影響    |
| 16/32 位回繞 | 未處理回繞情境（固定短測試向量）              | `unwrapSequenceNumbers` 與 timestamp 展開皆回繞感知，覆蓋序號與 timestamp 兩種回繞 |
| 抖動         | 累加但不對外回傳                              | `jitterMs` 對外回傳，依相同平滑公式可由固定向量手算覆核                            |

## 離線驗證

```bash
timeout 30s node --test tests/e2e/voice-audio/rtp/track-analysis.test.mjs
```

本機（Node.js `v22.23.2`）實測 29 項全數通過（`node --test`，退出 0）。正例涵蓋：PCMU 單聲道 20 ms/160 samples 乾淨基準（含逐樣本內容雜湊以 `ulawSampleToLinear16` 獨立覆核）、16 位序號回繞、32 位 timestamp 回繞、重複、重排、遺失、重複＋重排＋遺失同時出現的單一向量、抖動（以手算 RFC 3550 公式覆核兩個案例，含重複到達不干擾抖動估計）、雙向重疊序號/timestamp 空間的來源隔離、μ-law 飽和碼削波偵測。反例涵蓋：混 SSRC、payload 長度錯誤、非 PCMU payload type、到達時間倒退、timestamp 與序號不一致、序號/timestamp/SSRC 超界、空軌、宣告取樣率錯誤、未知方向標籤、缺一方向、同方向混 SSRC、跨方向共用 SSRC（PBX Playback 冒充 caller）、空回音、角色設定錯誤、空擷取、WAV 無法解析。

`eslint` 在本工作樹因既有 `node_modules`（`packages/eslint-config/base.mjs` 缺 `@eslint/js`）未完整安裝而無法執行（canonical root 同樣缺失，屬預先存在、與本次變更無關的環境問題）；改以 `node --check` 對兩個新檔案做語法靜態檢查，皆通過。`git diff --check` 對本次新增內容無空白字元錯誤。

## 未驗項與接回位置

本卡僅做離線陣列分析與純函式單測，未啟動 UA、PBX、服務或容器，不含任何即時媒體來源。以下仍待原卡 `VOICE-E2E-RTP-001` 選定實際媒體來源（例如 SPIKE 的 PJSUA2/Asterisk 擷取）後，將真實封包餵入本模組重驗：

- 真實網路下的到達時間與抖動分布（本模組之抖動估計邏輯已可計算，但數值特性待真實擷取覆核）。
- 真實 PBX/SIP UA 產生的封包是否滿足本模組對 timestamp-序號一致性的假設（本模組假設來源為固定 160 samples/包的 CBR PCMU，無靜音抑制；若來源有舒適噪音或可變封包大小需原卡另行評估）。
- 與既有 `sip-rtp-ua.mjs`／`sip-ua-spike` 擷取管線的實際接線（本模組只接受陣列輸入，不含任何 I/O，接線方式由原卡決定）。

## VOICE-E2E-RTP-001-DEV-6 分軌轉媒體證據

母卡 `VOICE-E2E-RTP-001` 在 UA 收完雙向封包、取得 SIP／ARI 觀測與 [Asterisk 生命週期](../asterisk/lifecycle.mjs) 的 `probeRtpCounters` 結果後，於產生 case manifest 前呼叫下列唯一轉換入口。轉換只在記憶體內核對資料。受控儲存、實際收發、provider 對時與 hosted 驗收仍由母卡及其收集端執行。

```js
import { buildTrackEvidence } from "./track-evidence.mjs";

execution.observed.media = buildTrackEvidence({
  runKey,
  runNamespaceHash: scope.runNamespaceHash,
  correlation: execution.correlation,
  sip: execution.observed.sip,
  ari: execution.observed.ari,
  rtp, // probeRtpCounters 的獨立觀測
  packets,
  media, // 其餘實測欄位及兩軌的受控參照
});
```

### 收集端提供的資料

- 使用 [evidence v2](../evidence/README.md) 的私密 run key、`callIdHash` 與 caller 的 `channelIdHash`。SIP、ARI、RTP、media 及 execution 的通話識別必須一致。另核對 RTP 的 namespace、caller channel 及 ARI 的 `externalMediaIdHash`。兩軌都使用 caller channel。
- `packets` 沿用上方分析器的到達順序與欄位，每包另帶 `callIdHash`、`channelIdHash` 和實測 `source`，包括重複包。負載為 160 bytes 的 Uint8Array 或 Buffer。不可從預期角色補寫缺少的來源。
- `media` 須提供 `callIdHash`、`inputs`、`callerCaptureStartedMs`、`assistantCaptureStartedMs`、`firstAssistantAudioMs`、`turnLatenciesMs` 和 `assistantOutput`。兩軌起點是同一 case 時鐘的樣本零點，首音延遲相對 SIP answer。provider 回傳區間採左閉右開，`pcmSha256` 只涵蓋該區間解碼後的 PCM。適用時另傳 `confirmationReadbacks` 和 `bargeInCutoffMs`。缺少觀測就保留失敗或阻塞原因，不補預設時間、回音判定或 provider ID。
- `media.caller` 和 `media.assistant` 各提供 `{ source, wav, trace }`。兩個參照都用 `artifactRef`，由收集端私下保存對應 bytes。輸出用 `observedShape` 核對欄位，只交付 manifest，不含金鑰、原始 SSRC、封包或音訊。

| 分析方向 | 實測來源      | 獨立計數    | 輸出            |
| -------- | ------------- | ----------- | --------------- |
| caller   | ua_to_pbx_rtp | rtp.uaToPbx | media.caller    |
| callee   | pbx_to_ua_rtp | rtp.pbxToUa | media.assistant |

`analyzeBidirectionalCall` 依封包重新分析。每方向的 `packets` 是實收相異序號數，`payloadBytes` 每包計 160，重複包與遺失補幀均不計入。另核對 `lostPackets`、四捨五入至微秒的 `jitterUs` 和 `createCorrelationHasher(runKey)("ssrc", String(ssrc))` 算出的 `ssrcHash`。首尾序號取展開後的兩端，依首個到達包的時間戳回推或順推，每包 160 ticks，再分別折回 16 與 32 位。固定 `payloadType` 為 0。時長含補幀，`silencePpm` 按零值 PCM 樣本比例四捨五入，`clippedSamples` 計 μ-law 飽和樣本。

`wav.sha256` 涵蓋完整 RIFF WAV，分析器的 `description.sha256` 僅涵蓋 PCM。為防止不同擷取的受控參照互換，本入口約定每軌 `trace` 指向以下 `manifestBytes` 產物。這份索引綁定生命週期原始 trace 與分軌 WAV，沒有變更共用 manifest。請保留原始受控 trace 供獨立核閱。

```js
const traceBytes = manifestBytes({
  runNamespaceHash,
  callIdHash,
  channelIdHash,
  externalMediaIdHash,
  rtpTraceSha256: rtp.trace.sha256,
  source,
  captureStartedMs,
  packets,
  payloadBytes,
  lostPackets,
  jitterUs,
  ssrcHash,
  firstSequence,
  lastSequence,
  firstTimestamp,
  lastTimestamp,
  wavSha256: wav.sha256,
});
const trace = artifactRef(digestBytes(traceBytes));
```

上例索引的 `packets` 是單軌計數。轉換成功後，以回傳的 caller trace 建立 `providerInputDeliveryProjection`，再依既有流程封存 case、取得獨立審查回執，帶原 pins 呼叫 `validateBundle` 和 `verifyBundleArtifacts`。後者透過受控 resolver 讀回物件並重驗 WAV、音量與 PCM 片段。實際來源真實性與非回音仍需授權 collector 和獨立審查。

### 離線驗收與重現

基準 `origin/dev` 為 `2ef6630d6036fcf5d6318ef57a92b0bcb43c2b2d`，包含 `30513a0957548e7130f76e4e045e53b2d51667f5`。Node.js v22.23.2 在 `27dc0599195757ffc64c559720a358de2d59e72b` 執行下列檢查，退出碼皆為 0。案例與固定向量見 [track-evidence.test.mjs](./track-evidence.test.mjs)。

```sh
d=tests/e2e/voice-audio
timeout 30s node --test --test-reporter=spec "$d"/rtp/track-evidence.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/rtp/*.test.mjs "$d"/evidence/evidence.test.mjs "$d"/asterisk/lifecycle.test.mjs
timeout 30s node_modules/.bin/eslint "$d"/rtp/track-evidence{,.test}.mjs --max-warnings=0
timeout 60s python3 -B tools/ci/check_test_coverage.py
```

| 驗收／觸發情境           | 依據與重現結果                                                                                                                                                                                                                           | 尚待驗證                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 分析輸出直接交付         | `58a53802e` 的 `raw analysis` 案例重現 `observedShape` 拒絕原始 tracks，PCM 與 WAV 雜湊相異。改用 `buildTrackEvidence` 後，正式 bundle 及 artifact 驗證皆通過，合成樣本只計 1 筆 media-only、0 筆 live。                                 | 實際 provider 對時與授權物件讀回。                                                       |
| 回繞、重排、重複和遺失   | `both media records` 核對兩軌所有欄位及固定 WAV 雜湊。caller 序號 65535 到 2，實收 3 包 480 bytes，遺失補 1 幀，共 80 ms。162 個零值樣本占 253125 ppm，削波 2。assistant 60 ms、2083 ppm、削波 1。                                       | 真實 UA／PBX 網路量測。                                                                  |
| 混用來源或竄改計數與雜湊 | `93079f464` 上整軌 timestamp 加 160 仍通過，加入 `shifted RTP` 回歸時退出 1。修正 `projectTrack` 綁定序號、timestamp 範圍與計數後，時間或序號平移都被拒絕。跨通話、錯向、缺軌、共用 SSRC、複製 WAV、全靜音、錯計數及錯誤參照也逐項拒絕。 | 受控 trace 的現場來源審查。                                                              |
| 同版交審                 | 新增 51/51，含上述案例的相關離線回歸 341/341，失敗、跳過及取消均為 0。SIP、ARI、provider、儲存及審查回執均使用合成資料。                                                                                                                 | 由候選流程追蹤 Gemini 同 SHA 審查、完整 CI 與 dev 合併。母卡保留真實收發和 hosted 驗收。 |

## VOICE-E2E-RTP-001-DEV-7 到達時間與抖動

原卡 `VOICE-E2E-RTP-001` 收到雙向封包後，仍由上節的 `buildTrackEvidence` 在產生 manifest 前呼叫 `analyzeBidirectionalCall`。合併擷取在分流前檢查跨方向的到達順序。單向分析與 PCM 還原均經 `prepareTrack`，在去重前逐包呼叫同一個 `checkedArrivalTicks`，包含單包、首包與重複包。

`arrivalMs` 是相對擷取起點的毫秒數。依 [checkCapture](./track-evidence.mjs) 與 [requireValidPacketEnvelope](./playback-cutoff.mjs) 的非負下限，首包不得早於 0，後續不得倒退。播放截止量測另需整數毫秒，分軌分析則保留小數和相同時間。缺值、非有限數值、非 number 或負起點觸發 `invalid_arrival_time`，倒退沿用 `arrival_times_must_be_non_decreasing`。不轉型、不取整、不補預設值。換算 RTP ticks 溢位時拋出 `arrival_ticks_overflow`。分析器僅用已驗證的 ticks 更新抖動，若平滑值或換回的毫秒數不再有限，拋出 `non_finite_jitter`。

### 離線回歸證據

Node.js v22.23.2，基準 `origin/dev` 為 `b0a7274c0fc26f6d77a22c1bc8c93ea877451354`。僅加 [重現測試](./arrival-validation.test.mjs) 的 `0f3bd64bbbf7d6bfa0f0218d2b9f6597e585a924` 在第一條測試命令有 13 項失敗、2 項通過，退出 1。修正版本 `2ba92dec32e9046c263ca1d041987e2166e4cf7d` 下列檢查均退出 0。固定向量使用 PT0、SSRC 1111、160 bytes 的 `0x3c`，序號從 1000 起，timestamp 從 500000 起每包加 160。雙向對照的另一軌使用 SSRC 2222。

```sh
d=tests/e2e/voice-audio/rtp
timeout 30s node --test --test-reporter=spec "$d"/arrival-validation.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/track-analysis.test.mjs "$d"/track-evidence.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 30s node_modules/.bin/eslint "$d"/arrival-validation.test.mjs "$d"/track-analysis.mjs "$d"/track-analysis.test.mjs --max-warnings=0
timeout 60s python3 -B tools/ci/check_test_coverage.py
```

| 驗收情境   | 舊版觀測與修正後結果                                                                                                                                                                                                 |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 單包與首包 | 單包缺欄位時舊版回傳 0 ms，PCM 計入 1 幀。新版明確拒絕，並覆蓋首包、重複包的空值、非數字與非有限值。                                                                                                                 |
| 時序與溢位 | 舊版 `[0, Infinity]` 與 `[0, Number.MAX_VALUE]` 都回傳無限大，`["100", "20"]` 回傳 6.25 ms，三例皆還原 2 幀。新版分析與還原都拒絕。負起點 `[-0.25, 19.75]` 由接受改為拒絕。                                          |
| 合併與分軌 | 跨方向倒退仍拒絕。`[0.25, 0.25, 20.75]` 在單向與雙向皆得到 1.203125 ms 抖動，還原實收 3 幀。                                                                                                                         |
| 計數與證據 | [分軌分析](./track-analysis.test.mjs) 與 [證據轉換](./track-evidence.test.mjs) 在基準和修正後均通過 80/80，含 51 項證據測試。新增斷言確認兩種回繞的抖動皆為 0，重排、重複、遺失各 1 包的向量抖動為 4.6923828125 ms。 |
| 模組回歸   | Node 共 203/203（含上述 80 項與新增 15 項），Vitest 6/6，失敗及跳過均為 0。                                                                                                                                          |

本輪僅以記憶體合成封包驗證。Gemini 同一候選 SHA 獨審、完整 CI 和 dev 合併由候選流程記錄。實際收發、UA／PBX 與 hosted 驗收留給原卡，合成資料不列入外部驗收。

## VOICE-E2E-RTP-001-DEV-8 負載驗證

基準 `origin/dev` 為 `269294244f29ecf286a392d0f88ef1f335ea9160`，包含 #4106（`b480fdab9`）和 #4096（`0dbcf0602`）。原卡 `VOICE-E2E-RTP-001` 仍在產生 manifest 前，經 [buildTrackEvidence](./track-evidence.mjs) 的 `checkCapture` 核對來源後接入 `analyzeBidirectionalCall`。[decodeRtpPacket](../sip-to-llm-sim/sip-rtp-ua.mjs) 提供 `Uint8Array`，[播放截止量測](./playback-cutoff.mjs) 也要求 160 bytes。單向分析與還原現在由 [prepareTrack](./track-analysis.mjs) 逐包核對型別與原生視圖大小。`reconstructTrackPcm` 直接複製已驗證的首次到達視圖，沒有再次讀取封包屬性或轉換陣列。

### 離線重現與驗收

[固定向量](./payload-validation.test.mjs) 的 caller 和 callee 各一包，SSRC 分別為 1111、2222，PT 0，序號、timestamp、arrivalMs 均為 1。callee 使用 `Buffer.alloc(160, 60)`。caller 控制組為 `new Uint8Array(160).fill(42)`，其 `description.sha256`（PCM）為 `bbfe4ba4b10762a6205dcd596274cfddad8ae49a4d20a0e6dc4d89366ebf4eb3`，完整 `wavBytes` 的 SHA-256 為 `e24d6f39c6fba055913a24c5ef84215fb87844315beaaef5c402345cace68808`。

Node.js v22.23.2 下，僅加入測試的 `7fb1c6d7b1771acdd7ad843c8c230351194989d5` 執行第一條測試命令有 22 項失敗、6 項通過，退出 1。修正版本 `ba7b9ea7ae11cb0516090b718de5e55bb08e7b29` 下列檢查均退出 0，測試無失敗、取消或跳過。

```bash
d=tests/e2e/voice-audio/rtp
timeout 30s node --test --test-reporter=spec "$d"/payload-validation.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/track-evidence.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 30s node_modules/.bin/eslint "$d"/{track-analysis,payload-validation.test}.mjs --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "$d"/{track-analysis,payload-validation.test}.mjs "$d"/README.md
timeout 60s python3 -B tools/ci/check_test_coverage.py
```

| 觸發情境                     | 舊版觀測與修正後結果                                                                                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 首包或重複包夾帶非位元組資料 | 舊版將 `new Uint16Array(160).fill(298)` 和 `Array(160).fill(-214)` 轉成與控制組相同的音訊，`{ length: 160 }` 產生 160 個削波樣本。非法重複包會被略過。新版三個入口全部拒絕。 |
| 錯誤長度                     | 159 和 161 bytes 仍拒絕。原可藉 10 ms profile 傳入 80 bytes，或以長度屬性遮蔽 1 byte 視圖，現在均拒絕。                                                                      |
| 合法分軌                     | 兩種位元組視圖的 PCM 與 WAV 雜湊不變。序號與時間戳回繞的向量實收 4 包，重排、重複、遺失各 1 包，補 1 幀，抖動均為 4.6923828125 ms。                                          |
| 分軌證據與插話               | 基準 Node 203/203，修正後 231/231，含新增 28 項與既有 [track-evidence](./track-evidence.test.mjs) 51 項。插話量測 Vitest 前後均 6/6。                                        |

Gemini 同一候選獨審、完整 CI 與 dev 合併由候選流程記錄。本輪只用記憶體合成封包。真實 UA／PBX 收發與 hosted 驗收留給原卡。

## VOICE-E2E-RTP-001-DEV-9 固定 PCMU 的 payload type

基準 `origin/dev` 為 `75f31766c868da3186b0d9938ecf23f633dd1675`，包含 `b5b66125f50d15933336d0d75172b365500e4e26`。原卡 `VOICE-E2E-RTP-001` 仍在產生 manifest 前由 [buildTrackEvidence](./track-evidence.mjs) 呼叫 [analyzeBidirectionalCall](./track-analysis.mjs)。[媒體回執](../ci/media-receipt.mjs) 也使用預設 PT。[播放截止量測](./playback-cutoff.mjs) 與[插話量測](./interrupt-cutoff.mjs) 沿用 `unsupported_profile_override`。

[回歸向量](./profile-validation.test.mjs) 的 caller／callee 各一包，SSRC 為 1／2，arrivalMs 為 0／1，序號與 timestamp 均為 1，每包 160 bytes 全填 42。依次把兩包和 profile 的 PT 同設為 0、8、128，對 `tracks.caller.wavBytes` 整份 WAV 計算 SHA-256。舊版只在 PT 0 時檢查取樣率，逐包比對同值後一律走 μ-law 解碼，三次均得到 `e24d6f39c6fba055913a24c5ef84215fb87844315beaaef5c402345cace68808`。

| 驗收情境                             | 修正後的正式入口與結果                                                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| 封包與宣告同為 PT 8 或 128           | `validateTrackProfile` 先限定 PT 0，再核對 8 kHz。雙向入口拒絕兩組資料，均未產生 WAV。                                       |
| 其他非零值、超界值、非整數與非法型別 | 直接驗證、單向分析、PCM 還原、雙向分析及 WAV 建立與解析均拒絕。有效宣告下，`prepareTrack` 仍逐包拒絕 PT 不符，含重複包。     |
| 預設與明示 PT 0                      | 雙向完整結果相同，兩軌 WAV 均保留上列雜湊。每軌實收 1 包，遺失、重複、重排、補幀與抖動均為 0。既有 80-byte override 仍拒絕。 |

Node.js v22.23.2 在僅新增測試的 `3ec5e75eacef0ab3e41223efa0cb92a7c7aa496a` 執行第一條命令，2 項通過、3 項因未拋錯失敗，退出 1。修正版本 `278fa6103e334578a342ca730509313bdbd006a7` 下列命令均退出 0。新增測試 5/5，負載、到達時間與分軌 72/72，RTP 全部 Node 測試 236/236，Vitest 6/6，無跳過或取消。

```bash
d=tests/e2e/voice-audio/rtp
timeout 30s node --test --test-reporter=spec "$d"/profile-validation.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/{arrival-validation,payload-validation,track-analysis}.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 30s node_modules/.bin/eslint "$d"/{track-analysis,profile-validation.test}.mjs --max-warnings=0
timeout 60s python3 -B tools/ci/check_test_coverage.py
```

同一候選 SHA 的 Gemini 獨審、完整 CI 與 dev 合併由候選流程記錄。此向量只驗證離線分軌，未啟動 UA、PBX、服務或 E2E，不計入原卡 C05 真實鏈路驗收。
