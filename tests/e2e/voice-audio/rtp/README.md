# 雙向 RTP 封包序列分析與 WAV 分軌還原

`VOICE-E2E-RTP-001-DEV` 是 `VOICE-E2E-RTP-001`（owner `Claude`、reviewer `Claude2`）下可獨立驗證的開發單。原卡保留原交付範圍與外部驗收；本卡只新增這三個檔案，不代行外部操作，不修改原卡、其候選或任何既有模組（包含 `tests/e2e/voice-audio/sip-ua-spike/` 的音調區段判定與正式媒體試驗入口）。完成後以候選 SHA 記回原卡，續由原卡接實際媒體來源重驗。

真 Asterisk 的雙向擷取、判讀方式與結果見[隔離 PBX 實測](#voice-e2e-rtp-001-隔離-pbx-實測)。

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
  firstArrivalIndices,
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
- `options.roles` 省略、為 `undefined` 或 `null` 時沿用 `["caller", "callee"]`。自訂時須傳入恰含兩個相異字串的陣列，空字串、純空白及非字串均無效。入口在讀取封包前拋出 `invalid_roles_configuration`，不產生部分 WAV。
- `direction` 必須逐字匹配角色，不轉型、不修剪。未匹配時拋出 `unknown_source_direction:<方向>`。例如 `roles: ["uplink", "downlink"]` 以 `result.tracks.uplink` 和 `result.tracks.downlink` 取回分軌。`result.roles` 保留傳入順序，交換順序後封包歸屬仍由方向決定。每軌都是 `tracks` 自有且可列舉的屬性，包含名稱為 `__proto__` 的角色。
- 固定 PCMU 分軌只接受數值 PT 0、8 kHz、單聲道、20 ms 與 160 samples。可省略 `options.profile` 或明示 `{ profile: { payloadType: 0, packetizationMs: 20, samplesPerPacket: 160 } }`。共用內部驗證 `validateProfileContract` 統一執行所有檢查，不放行任何轉型或非有限值：PT 非 0 或型別錯誤（含字串 `"0"` 及明示 `undefined`）拋出 `unsupported_profile_override`；僅數值 `20` 與 `160` 可通過。拒絕其他分幀設定時，僅由 `matchesPacketizationRatioForErrorClassification` 依基準公式 `(packetizationMs * sampleRateHz) / 1000 === samplesPerPacket` 分類錯誤碼：不符合該公式者（如 `20/"160"`、`"20"/"160"`、`10/160`、`20/0`、`NaN/NaN`、BigInt、`undefined`、`null/160`、`true/160`、`{}/160`、`Object.create(null)/160`）拋出 `inconsistent_packetization_profile`；符合該公式但非契約 `20/160` 者（如 `10/80`、`40/320`、`0/0`、`-0/-0`、`-20/-160`、`5/40`、`0.125/1`、`"20"/160`、`"10"/80`、`null/0`、`false/0`、`""/0`、`true/8`、`Infinity/Infinity`、`-Infinity/-Infinity`）在直接呼叫 `validateTrackProfile`（含 [playback-cutoff.mjs](./playback-cutoff.mjs) 與經其轉交的 [interrupt-cutoff.mjs](./interrupt-cutoff.mjs)）時拋出 `unsupported_profile_override`，在 `track-analysis.mjs` 的 `mergeProfile`（供 `buildTrackWav`、`describeTrackWav`、`analyzeTrackPackets`、`reconstructTrackPcm` 與 `analyzeBidirectionalCall`）則維持拋出 `invalid_payload_sample_count`。上述入口均在計算幀數前拒絕無效設定。每包仍須明示 `payloadType: 0`，不符時拋出 `unexpected_payload_type`。
- 每包 `payload` 必須是恰好 160 bytes 的 `Uint8Array` 或 Node.js `Buffer`，可用較大緩衝區中的 160-byte 視圖。`prepareTrack` 不再重複檢查 `profile.samplesPerPacket`，改由 `validateProfileContract`（經 `validateTrackProfile` 或 `mergeProfile`）統一拒絕，但保留去重前的逐包驗證：型別不符拋出 `invalid_payload_bytes`，原生視圖大小非 160 bytes 拋出 `invalid_payload_sample_count`。任一方向驗證失敗，整次呼叫拋錯，不回傳分軌 WAV。
- 序號（16 位）與 timestamp（32 位）皆以回繞感知（wrap-aware）展開；展開後以「序號差 × 160 樣本」反推期望 timestamp 並逐包核對，任何不一致（外來或毀損封包）直接拒絕（`timestamp_inconsistent_with_sequence_at_arrival_index_*`）。唯一例外是發送端停頓：封包帶 `marker: true`，timestamp 向前跳，且跳幅與到達時間差相差不超過一包（160 samples）。
- 發送端停頓不是遺失。`analysis.senderPauses` 列出每次停頓後首包的展開序號與停頓樣本數，`reconstruction.pausedSampleCount` 是合計。重建時補靜音，但不計入 `filledFrameCount`、遺失率與抖動。停頓後首包若遺失，擷取內就沒有 marker 可證明停頓，整段仍會拒絕。
- `firstArrivalIndices(unwrapSequenceNumbers(track))` 接收單一方向按到達順序展開的序號，回傳 `Map<展開序號, 首次到達的陣列索引>`。鍵依首次到達順序排列。重建、擷取時窗及實收振幅共用這項選樣規則。
- 統計以展開後序號去重計數：`receivedPacketCount` 僅計相異序號、`duplicatePacketCount` 計同序號重複到達、`reorderedPacketCount` 計到達時小於當時已知最大序號的「新」序號、`lostPacketCount = expectedPacketCount - receivedPacketCount`。三者互不誤記（見下方對照）。
- `analyzeTrackPackets(packets).packetLossRate` 與 `analyzeBidirectionalCall(packets).tracks[role].analysis.packetLossRate` 回傳各方向的遺失比例 `lostPacketCount / expectedPacketCount`，保留原始數值，不乘 100 或四捨五入。分母為展開後的 `maxSequence - minSequence + 1`，含首尾，不推估擷取範圍外的遺失。空軌會被拒絕，單包或無遺失時比例為 0。例如收到 `65534, 65535, 1` 時缺少 `0`，比例為 `1 / 4`。補靜音或重複收包不改變比例，若擷取內稍後收到 `0`，比例回到 0。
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

DEV 卡只做離線陣列分析與純函式單測。當時列出的三項未驗內容，現由[隔離 PBX 實測](#voice-e2e-rtp-001-隔離-pbx-實測)補上：

- 真實到達時間與抖動已量測，並與 PBX、UA 自己的統計並列。
- 「來源固定連續發送」的假設不成立。Asterisk 的一般橋在沒有聲音時不送 RTP，分析器已支援這種停頓。
- `run-isolated.sh` 接上了擷取管線。共用入口仍由 `VOICE-E2E-COMPOSE-001` 接線。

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
  interruptSelector, // 僅測插話時提供，欄位見下節
});
```

### 收集端提供的資料

- 使用 [evidence v2](../evidence/README.md) 的私密 run key、`callIdHash` 與 caller 的 `channelIdHash`。SIP、ARI、RTP、media 及 execution 的通話識別必須一致。另核對 RTP 的 namespace、caller channel 及 ARI 的 `externalMediaIdHash`。兩軌都使用 caller channel。
- `packets` 沿用上方分析器的到達順序與欄位，每包另帶 `callIdHash`、`channelIdHash` 和實測 `source`，包括重複包。負載為 160 bytes 的 Uint8Array 或 Buffer。不可從預期角色補寫缺少的來源。
- `media` 須提供 `callIdHash`、`inputs`、`callerCaptureStartedMs`、`assistantCaptureStartedMs`、`firstAssistantAudioMs`、`turnLatenciesMs` 和 `assistantOutput`。兩軌起點是同一 case 時鐘的樣本零點，首音延遲相對 SIP answer。provider 回傳區間採左閉右開，`pcmSha256` 只涵蓋該區間解碼後的 PCM。適用時另傳 `confirmationReadbacks`。缺少觀測就保留失敗或阻塞原因，不補預設時間、回音判定或 provider ID。
- `media.caller` 和 `media.assistant` 各提供 `{ source, wav, trace }`。兩個參照都用 `artifactRef`，由收集端私下保存對應 bytes。輸出用 `observedShape` 核對欄位，只交付 manifest，不含金鑰、原始 SSRC、封包或音訊。

[buildTrackEvidence](./track-evidence.mjs) 只讀取一次通話識別、SIP／ARI 時間、分軌起點及媒體欄位。`snapshotMedia` 逐層複製兩軌 WAV、trace 的 `sha256` 與 `uri`，也保留輸入、確認回讀及 provider 片段的受控參照。核對 trace、計算剩餘時間、驗證 PCM 與輸出 manifest 都使用這些值。收集端之後替換參照或原地改寫欄位，不會改變已驗證的媒體。

### 插話截止的輸入與判決

無插話時省略 `interruptSelector` 和 `media.bargeInCutoffMs`，輸出不含截止欄位。測插話時在 `buildTrackEvidence` 頂層提供下列 selector。收集端可省略截止值讓入口計算。若同時提供 `media.bargeInCutoffMs`，它是待核對的非負整數，含 0 在內都須與實測完全相等。

```js
const interruptSelector = {
  callIdHash: execution.correlation.callIdHash,
  oldPlaybackIdHash,
  oldPlaybackGeneration,
  newPlaybackIdHash,
  newPlaybackGeneration,
  cutoffDeadlineMs,
};
```

[checkCapture](./track-evidence.mjs) 逐包讀取一次所需欄位，核對通話、通道及來源，複製每個 160-byte 視圖。提供 selector 時也保留逐幀語音與播放歸屬的欄位值。分軌、WAV 核對、時間檢查與 [measureInterruptCutoff](./interrupt-cutoff.mjs) 共用這份快照。收集端重用緩衝區或屬性後續讀值改變，都不會改寫已取樣的幀。

[bindInterruptCutoff](./track-evidence.mjs) 按 [播放選擇與逐幀契約](./playback-cutoff.mjs) 逐欄讀取 selector，包含不可列舉或繼承的屬性。新舊播放 ID 必須相異，代次為遞增正整數，期限為從插話起算的 0 至 1,000,000 整數毫秒。選填 `profile` 沿用固定 PCMU 規格，明示 PT 8 會拋出 `unsupported_profile_override`。此路徑要求整數毫秒的 `arrivalMs`，不得對小數取整補證。

- caller 每包帶實測 `speech: { speechCandidate, likelyEcho, echoChecked }`，不帶播放歸屬。callee 帶 `attribution: { callIdHash, playbackIdHash, playbackGeneration }`，無歸屬的觀測須如實標明。封包、歸屬與 selector 均須屬於同一通。
- 只有 `determinable: true` 且 `verdict: "pass"` 才能寫入實測值。量測器依展開序號的首次到達確認截止覆蓋及新代次。重送不能補足觀測。新代次只須在掛斷時或之前收到，不另加 20 ms 播放時間。
- `bindInterruptCutoff` 使用下節的 `remainingAt(bargeInStartMs)`。首音晚於插話時保留到達差的負號。另從掛斷時間扣除 caller 起點及 `callerOnsetOffsetMs` 算出的非回音語音偏移，取兩者中較短的剩餘時間。量測通過已排除丟包和重排，同時到達的不同幀各佔 20 ms，重複包不另計。
- 剩餘時間須容納實測截止、觀測期限及雙向末包的到達差，含重送。恰好等長可接受，任一項超界就拋出 `interrupt_window_exceeds_sip_window`。
- 尾端不足、重排等情況拋出 `interrupt_cutoff_blocked`。可聽殘留超時或新代次開始後仍有舊幀則拋出 `interrupt_cutoff_fail`。兩者的 `EvidenceError` 都保留 `verdict` 與 `reasons`，後者另保留診斷用的 `bargeInCutoffMs`。收集端應保留原判決，兩者都不會取得可寫入 manifest 的媒體。缺 selector、錯誤欄位或跨通話等輸入錯誤也會拋出。

### 合併擷取與通話時間

雙向封包共用一個擷取起點，`arrivalMs` 是自該起點經過的非負有限毫秒數，可含小數。SIP 與 ARI 採 case 時鐘的整數毫秒。[analyzeBidirectionalCall](./track-analysis.mjs) 確認到達順序與雙向音訊後，一般與插話擷取都由 [checkCaptureWindow](./track-evidence.mjs) 在投影兩軌前，依 [observedShape](../evidence/format.mjs) 已檢查的快照核對一次生命週期。

- SIP 須滿足 `inviteMs <= answeredMs < endedMs`，違反時先拋出 `sip: invalid_sip_lifecycle`。
- channel 最早在 INVITE 時開始，最早在 SIP 掛斷時結束。入橋與 ExternalMedia 啟動各自須在 `[channelStartedMs, sip.endedMs)` 內，可同時發生，先後不限。違反時拋出 `ari: invalid_ari_lifecycle`。
- 完整 bundle 的 [validateTransport](../evidence/validate.mjs) 另核對 worker 就緒時間與整次執行的時間上限。該處將 ARI 與 worker 的時序錯誤歸為 `invalid_ari_worker_lifecycle`。

通過後，每個實收事件都有擷取時間 `packet.arrivalMs` 與 case 時間下界 `caseMs`。

| 實收事件                   | case 時間下界                                                         |
| -------------------------- | --------------------------------------------------------------------- |
| 合併首包                   | 依 [SIP 與入橋順序](../scenario/timeline.mjs)，取接聽和入橋的較晚時間 |
| caller 首包                | `callerCaptureStartedMs`                                              |
| assistant 首包，含前導靜音 | `assistantCaptureStartedMs`                                           |
| assistant 首個可聽幀       | `sip.answeredMs + firstAssistantAudioMs`                              |

依[分軌時間契約](../evidence/README.md#rtp-capture-and-segment-timestamps)，兩軌起點是 WAV 樣本零點。擷取首包與最早序號可能不同，不能用 WAV 幀偏移推算封包到達差。缺包只在 WAV 補零。`firstArrivals` 依展開序號保留首次到達，包含重排的較小序號。首音使用量測器相同的 PCMU 解碼與 `describeTrackWav` 判定，跳過前導靜音與重送。

對擷取時刻 `t`，`remainingAt(t)` 取各事件的 `sip.endedMs - caseMs - (t - packet.arrivalMs)` 最小值。以含重送的合併末包代入，結果須非負，才能讓雙向到達序列共同落在通話內。一般擷取超界拋出 `packets: arrival_span_exceeds_sip_window`，插話擷取沿用 `interrupt_window_exceeds_sip_window`。兩者都不產生媒體證據。

擷取時鐘可共同平移。整數跨度直接比較。小數跨度只允許 `t * (Number.EPSILON / 2)` 以內的表示誤差，直接比較超出量，避免加到可用時長時再次捨入。這項檢查只能判斷對時是否可行。每軌樣本區間、首音與 provider 片段仍須通過既有 case 時鐘檢查。

### 分軌投影

| 分析方向 | 實測來源      | 獨立計數    | 輸出            |
| -------- | ------------- | ----------- | --------------- |
| caller   | ua_to_pbx_rtp | rtp.uaToPbx | media.caller    |
| callee   | pbx_to_ua_rtp | rtp.pbxToUa | media.assistant |

`analyzeBidirectionalCall` 依封包重新分析。每方向的 `packets` 是實收相異序號數，`payloadBytes` 每包計 160，重複包與遺失補幀均不計入。另核對 `lostPackets`、四捨五入至微秒的 `jitterUs` 和 `createCorrelationHasher(runKey)("ssrc", String(ssrc))` 算出的 `ssrcHash`。首尾序號取展開後的兩端，依首個到達包的時間戳回推或順推，每包 160 ticks，再分別折回 16 與 32 位。固定 `payloadType` 為 0。時長含補幀，`silencePpm` 按零值 PCM 樣本比例四捨五入，`clippedSamples` 計 μ-law 飽和樣本。

[buildTrackEvidence](./track-evidence.mjs) 在 `projectTrack` 核對 WAV、計數與 trace 後，要求每軌**實收 PCM16LE 樣本**的最大值減最小值至少為 8。每個首次實收序號對應 WAV 中從 `(展開序號 - minSequence) × 160` 開始的 160 個樣本。重排包仍參與計算，重送與缺包補零均無法增加振幅差。實收的 `0xff` 與 `0x7f` 都解碼為零，仍可成為極值。

固定非零訊號在 `media.caller.wav` 或 `media.assistant.wav` 拋出 `silent_caller_wav` 或 `silent_assistant_wav`。個別幀可為固定振幅。全靜音軌仍由分析器先報 `empty_echo`。完整 WAV、逐幀 RMS、首音及插話判定沿用原規則。`silencePpm` 的分子包含實收零樣本及每缺一包的 160 個補零樣本，分母為完整 WAV 樣本數。[儲存端](../evidence/store.mjs) 的 `pcmStats` 只取得完整 PCM，無法單靠 WAV 區分補零與實收零值。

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

## VOICE-E2E-RTP-001-DEV-10 固定分幀契約與零幀長防護

基準 `origin/dev` 為 `395af1e4034a2cdf8cb3c574a22f246fe107143c`（含 `#4128`）。原卡 `VOICE-E2E-RTP-001` 仍保留原交付與外部驗收，接回位置為 [buildTrackEvidence](./track-evidence.mjs) 呼叫 [analyzeBidirectionalCall](./track-analysis.mjs)。本輪只修改 `track-analysis.mjs`、`frame-profile-validation.test.mjs` 與本 README，未改動原卡或其候選。

### 呼叫端盤點

- [track-evidence.mjs](./track-evidence.mjs)：透過 `analyzeBidirectionalCall` 使用預設 `PCMU_TRACK_PROFILE`（20 ms / 160 samples）。
- [playback-cutoff.mjs](./playback-cutoff.mjs)：`measurePlaybackCutoff` 在第 383 行（早於驗證 `selector` 與封包）呼叫 `mergeProfile`（第 67–78 行）→ `validateTrackProfile({ ...PCMU_TRACK_PROFILE, ...options?.profile })` → `validateProfileContract`；非 0 PT 覆寫與所有符合基準比率公式的非 20/160 覆寫（`10/80`、`40/320`、`0/0`、`-0/-0`、`-20/-160`、`5/40`、`0.125/1`、`"20"/160`、`"10"/80`、`null/0`、`false/0`、`""/0`、`true/8`、`Infinity/Infinity`、`-Infinity/-Infinity`）皆拋出 `unsupported_profile_override`（對齊 `playback-cutoff.mjs:71-78` 與 `playback-cutoff.md:118`）；不符合基準比率公式者（如 `10/160`、`20/"160"`、`NaN/NaN`、`20/0`、`20n/160`）則拋出 `inconsistent_packetization_profile`。另在 `isAudibleFrame` 以 `reconstructTrackPcm`／`buildTrackWav`／`describeTrackWav` 判定單幀靜音。
- [interrupt-cutoff.mjs](./interrupt-cutoff.mjs)：第 204–206 行將 `selector.profile` 轉交 `measurePlaybackCutoff(packets, selector, { profile: selector.profile })`，經 `playback-cutoff.mjs:383 → 67–78 → validateTrackProfile → validateProfileContract` 共用完全相同的 profile 覆寫錯誤契約（驗證同樣早於 `selector`／封包檢查）；`isAudiblePacket` 則以固定 `PCMU_TRACK_PROFILE` 呼叫 `reconstructTrackPcm`／`buildTrackWav`／`describeTrackWav`。
- [media-receipt.mjs](../ci/media-receipt.mjs)：以預設 `PCMU_TRACK_PROFILE` 呼叫 `analyzeTrackPackets` 與 `analyzeBidirectionalCall`。另確認 `origin/dev` 既有不相容：該檔從 `JSON.parse` 傳入純陣列 `payload`，在 `#4116`（DEV-8）後與本修正前皆拋出 `invalid_payload_bytes`，使 `media-receipt.test.mjs` 呈 4 pass / 10 fail；屬基準既有問題且不在本卡 `write_scopes`，本卡未修改該檔。

### 基準重現與修正版驗證

使用固定 160 bytes 的 `0xff` 合成資料在基準 `395af1e4034a2cdf8cb3c574a22f246fe107143c` 重現（Node.js `v22.23.2`）：

- `20/160`：`buildTrackWav` 建立 364 bytes WAV，`describeTrackWav` 回傳 `totalFrameCount: 1`、`silentFrameCount: 1`、`durationMs: 20`、PCM SHA-256 `7b6436b0c98f62380866d9432c2af0ee08ce16a171bda6951aecd95ee1307d61`。
- `10/80`：`buildTrackWav` 建立 364 bytes WAV，`describeTrackWav` 回傳 `totalFrameCount: 2`、`silentFrameCount: 2`（同一 PCM SHA-256）。
- `40/320`：`buildTrackWav` 建立 364 bytes WAV，`describeTrackWav` 回傳 `totalFrameCount: 1`、`silentFrameCount: 1`（同一 PCM SHA-256）。
- `0/0`：`buildTrackWav` 建立 364 bytes WAV；`describeTrackWav` 在 `timeout: 2000, killSignal: "SIGKILL"` 的獨立子程序逾時被殺（`ETIMEDOUT`／`SIGKILL`）。
- `-0/-0`：`describeTrackWav` 在隔離子程序內未拋錯，因 `160 / -0 === -Infinity` 而略過迴圈並直接回傳（退出碼 2）。

僅新增回歸測試的 anchor commit 為 `3b758c48ac174a7285c233a095cbe0e5ab2f67c3`，實作修正 commit 為 `f414fc86f0536d4627ec6f7ba2bea069aa891807`，首輪交審候選為 `e367434e4e28b4019bc664f0235ae1828ba38bd9`。

#### Codex2 R1 退修與修正（候選 `e367434e` → `32de1875`）

- 退修原因（驗收第 4 項）：`e367434e` 中 `validateTrackProfile` 對比例相符的非契約分幀覆寫直接拋出 `invalid_payload_sample_count`，使 `playback-cutoff.mjs:67` 與經其轉交的 `interrupt-cutoff.mjs:204-206` 無法再拋出既有 `unsupported_profile_override`；且既有 `playback-cutoff.test.mjs:1101` 與 `interrupt-cutoff.test.mjs:535` 同時把 PT 改為 8，未覆蓋僅改分幀的情境。
- 當時修正與遺留：`4de266760` 抽出 `validateProfileContract(profile, nonCanonicalFramingError)`，使數值 `10/80`、`40/320`、`0/0`、`-20/-160` 截止恢復 `unsupported_profile_override`，但因在比率分類前先加入 `Number.isFinite` 檢查，導致 `"20"/160` 及其他符合基準比率的轉型／非有限組合提前拋出 `inconsistent_packetization_profile`，經 R2 退修並於下節完整修正。
- R1 anchor commit：`037d6485733df5a84b9738f38b80bb6ed25b54b1`（`e367434e` 上 6 pass / 2 fail，退出 1）；R1 fix commit：`4de266760736735e98b83063b50ee52121defd41`；R1→R2 交審候選：`32de187509987cc1f3f1387c033de4f4b85b6919`（PR #4138）。

#### Codex R2 退修與修正（候選 `32de1875` → 新候選）

- 退修原因（驗收第 4 項）：R1 已指出的字串 `"20"/160` 截止錯誤分類在相鄰兩候選（R1 `e367434e`、R2 `32de1875`）仍未消除；除 `"20"/160` 外，`"10"/80`、`null/0`、`false/0`、`""/0`、`Infinity/Infinity`（以及 `-Infinity/-Infinity`、`true/8`）在兩截止入口亦從基準 `unsupported_profile_override` 變成 `inconsistent_packetization_profile`，後五組在合法 160B 封包的 `analyzeTrackPackets` 亦從基準 `invalid_payload_sample_count` 變成 `inconsistent_packetization_profile`。
- 實際呼叫路徑：`interrupt-cutoff.mjs:204–206` → `playback-cutoff.mjs:383` → `67–78` → `validateTrackProfile` → `validateProfileContract`（驗 profile 早於驗 selector／封包）；分軌五入口（`analyzeTrackPackets`、`reconstructTrackPcm`、`analyzeBidirectionalCall`、`buildTrackWav`、`describeTrackWav`）→ `mergeProfile` → `validateProfileContract`。
- 修正邊界：於 [track-analysis.mjs](./track-analysis.mjs) 將嚴格放行路徑與拒絕錯誤分類分離。放行條件僅接受嚴格數值 `20` 與 `160`（不可用轉型放行）；拒絕後才由 `matchesPacketizationRatioForErrorClassification`（拒絕 `typeof samplesPerPacket !== "number"`、BigInt／Symbol 並以 `try/catch` 保護）依基準公式分類錯誤碼。`playback-cutoff.mjs` 與 `interrupt-cutoff.mjs` 未修改；逐包長度驗證、單次欄位讀取與零幀隔離子程序測試皆保留。
- R2 anchor commit：`bf3b9dc98fac44f298d5b9e0e4f20302f6780ad3`（在 R2 `32de1875` 上執行 Codex 最小重現命令兩行皆印 `inconsistent_packetization_profile`；執行 `frame-profile-validation.test.mjs` 實測 4 pass / 4 fail，退出 1，逐入口鎖定基準錯誤碼並區分 `20/"160"`、`10/160`、`NaN/NaN`）。
- R2 fix commit：`12adda7701b2f48cd9d20b2b325627ed8414da74`（Codex 最小重現命令退出 0 並印兩行 `unsupported_profile_override`；記憶體載入基準 `395af1e4034a2cdf8cb3c574a22f246fe107143c` 對照 25 組案例兩截止與 `analyzeTrackPackets` 完全一致，`"20"/160` 截止符合基準 `unsupported_profile_override` 且 `analyzeTrackPackets` 嚴格拒絕為 `invalid_payload_sample_count`，BigInt 與 `Object.create(null)` 穩定拋出 `inconsistent_packetization_profile`；`frame-profile-validation.test.mjs` 8/8 pass，0 fail / 0 skip / 0 cancel）。

| 驗收項 / Finding                                                                            | 原始碼依據與修改位置                                                                                                                                                                                                  | 舊版重現 → 修正版結果                                                                                                                                                                                                  | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                      | 未驗項與具體限制                                                                                        |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 固定 PCMU 只接受數值 20 ms / 160 samples                                                    | [track-analysis.mjs](./track-analysis.mjs) 的 `validateProfileContract`、`matchesPacketizationRatioForErrorClassification`、`validateTrackProfile`、`mergeProfile`；移除 `prepareTrack` 重複檢查並保留逐包視圖檢查    | 基準接受 `10/80`（2 幀）、`40/320`（1 幀）、`0/0`、`-0/-0` 及 `"20"/160` → 修正版僅接受數值 `20/160`，其餘全部於共用驗證拒絕                                                                                           | Node.js `v22.23.2`；首輪 anchor `3b758c48a`：2 pass / 5 fail（退出 1）；R2 fix `12adda770`：8/8 pass、0 fail、0 skip、0 cancel（退出 0）                                                                                                              | 僅離線合成測試；真 SIP／UA／PBX 媒體留給原卡                                                            |
| 共用驗證與 WAV 建立／描述入口在算幀前拒絕零值、負值、非有限值、錯誤型別及比例相符非契約設定 | `validateProfileContract` 先以嚴格 `===` 僅放行數值 `20`/`160`，拒絕後才依基準比率分類 `inconsistent_packetization_profile` 與 `nonCanonicalFramingError`；欄位只讀一次（含合法與拒絕 getter 案例）                   | 基準對 `describeTrackWav(Buffer.from("not a wav"), { profile: 10/80 })` 拋 `invalid_wav_header`，對錯誤型別／非有限值未拒絕 → 修正版全部入口皆在解析／算幀前拋錯                                                       | [frame-profile-validation.test.mjs](./frame-profile-validation.test.mjs)；`node --test` 8/8 pass（退出 0）                                                                                                                                            | 無                                                                                                      |
| 預設與明示合法設定的雙向 WAV 雜湊及統計一致                                                 | `analyzeBidirectionalCall`、`buildTrackWav`、`describeTrackWav`                                                                                                                                                       | 基準與修正版一致：0xff 控制組 364 bytes WAV（PCM SHA-256 `7b6436b0...`）；雙向固定向量 caller 完整 WAV SHA-256 `e24d6f39...`，統計完全相同                                                                             | [frame-profile-validation.test.mjs](./frame-profile-validation.test.mjs)；`node --test` 8/8 pass（退出 0）                                                                                                                                            | 真實網路抖動與擷取留給原卡                                                                              |
| 既有 PT、負載、到達時間及播放截止測試通過並保留既有錯誤契約（含 Codex2 R1 與 Codex R2）     | `validateTrackProfile`（`interrupt-cutoff.mjs:204–206` → `playback-cutoff.mjs:383` → `67–78`）拋 `unsupported_profile_override`；分軌 `mergeProfile` 維持 `invalid_payload_sample_count`；非比率組拋 `inconsistent_*` | R1 `e367434e` 數值 `10/80` 等拋 `invalid_payload_sample_count`；R2 `32de1875` 上 `"20"/160`、`"10"/80`、`null/0`、`false/0`、`""/0`、`Infinity/Infinity` 拋 `inconsistent_*` → R2 fix `12adda770` 全數恢復基準錯誤碼   | Codex R2 probe 退出 0（兩行 `unsupported_profile_override`）；基準記憶體對照 25/25 一致；`frame-profile` 8/8、`rtp/*.test.mjs` 244/244（0 fail/0 skip/0 cancel）、Vitest 6/6、ESLint、Prettier、`check_test_coverage.py` 128/128、diff check 全退出 0 | `ci/media-receipt.test.mjs` 在 `origin/dev` 即因純陣列 `payload` 失敗（4 pass / 10 fail），不在本卡範圍 |
| 零幀長限時隔離回歸且無略過                                                                  | [frame-profile-validation.test.mjs](./frame-profile-validation.test.mjs) 的 `runIsolatedDescribeWav`（`spawnSync`, `timeout: 2000`, `killSignal: "SIGKILL"`）                                                         | 基準 `0/0` 逾時被殺（`ETIMEDOUT`／`SIGKILL`）、`-0/-0` 靜默回傳退出 2 → 修正版 `0/0`、`-0/-0`、`null/0`、`false/0`、`""/0` 拋 `invalid_payload_sample_count`，`20/0` 拋 `inconsistent_packetization_profile`，皆退出 0 | `timeout 30s node --test --test-reporter=spec tests/e2e/voice-audio/rtp/frame-profile-validation.test.mjs` 8/8 pass、0 skip（退出 0）                                                                                                                 | 無                                                                                                      |
| 同一候選經獨立審查及 CI 後合併 dev                                                          | 候選流程追蹤                                                                                                                                                                                                          | R2 本機驗證完成，待單次推送與 handoff                                                                                                                                                                                  | 詳見本節上方與 PR #4138                                                                                                                                                                                                                               | `Codex` 同 SHA 獨審、完整 hosted CI 與 dev 合併待完成                                                   |

```bash
d=tests/e2e/voice-audio/rtp
timeout 30s node --test --test-reporter=spec "$d"/frame-profile-validation.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 30s node_modules/.bin/eslint "$d"/{track-analysis,frame-profile-validation.test}.mjs --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "$d"/{track-analysis,frame-profile-validation.test}.mjs "$d"/README.md
timeout 60s python3 -B tools/ci/check_test_coverage.py
```

本輪未啟動任何服務、開發伺服器、容器或 E2E 瀏覽器測試；離線合成證據不得計入原卡 `VOICE-E2E-RTP-001` 的真實 SIP／C05 驗收。

## VOICE-E2E-RTP-001-DEV-12 分軌遺失率

`analyzeTrackPackets` 沿用 `prepareTrack` 的 `firstArrivalIndexBySeq.size` 計算實收數。雙向入口按方向分開分析，WAV 重建不參與遺失率計算。`track-evidence.mjs`、`playback-cutoff.mjs` 與 `../ci/media-receipt.mjs` 仍讀取原有計數，媒體收據格式不變。

### 離線重現與驗收

使用 Node.js `v22.23.2`。基準為 `1a431b516468e8340c2732307011b8ef2925116b`，只加回歸測試的版本為 `4aa233a4bf3858e97cbf56e2d9bf2aee4928a367`，實作版本為 `f8deccd7af97cefc7f7e47e9efc840ef4e8902e4`。以下測試只用合成封包與離線檔案，沒有略過或取消的案例。

| 驗收項               | 依據與重現結果                                                                                                                                                                                                                                                       | 驗證與限制                                                                            |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 單包、缺口與延遲補到 | `loss-rate-validation.test.mjs` 從兩個正式入口重現欄位為 `undefined`，4 項失敗（退出 1）。修正後單包為 0，跨回繞缺口為 1/4，重排加重複仍為 1/4，補到後為 0。                                                                                                         | 新增測試 4/4 通過（退出 0）。                                                         |
| 雙向與多次回繞       | caller 與 callee 各實收 3 包，分別遺失 1/4、2/5，補 1、2 幀靜音。`long-track-validation.test.mjs` 覆蓋 65,537 與 150,000 包無遺失，以及跨兩次回繞時重複、重排各一次且遺失 1/150,000。`track-analysis.test.mjs` 同時檢查混合情境下的 4.6923828125 ms 抖動。           | 三檔合計 41/41 通過，媒體收據 14/14、播放截止量測 6/6 通過（各退出 0）。              |
| 完整回傳物件         | 基準三檔 41/41 通過（退出 0）。`a08f721d891f568486f9994035d04492ca8755e8` 三檔 38/41、RTP 全套 253/256（各退出 1）。`frame-profile-validation.test.mjs:192`、`profile-validation.test.mjs:35` 與 `payload-validation.test.mjs:129` 的預期物件缺少 `packetLossRate`。 | 在原 `deepEqual` 依序補 0、0、1/5 後，三檔 41/41、RTP 全套 256/256 通過（各退出 0）。 |

修正後在 `6b97fb31fe6b43f550bebc07b9f3c176c6bd4ac5` 重跑上表各組。前兩組及三個精確物件驗證檔均包含在 RTP 全套內，媒體收據與 Vitest 另跑。七個 JavaScript 檔的語法與 ESLint、含本文件的八檔格式及差異空白檢查均退出 0。工具版本為 Vitest `4.1.4`、ESLint `9.39.4`、Prettier `3.8.2`。

```bash
d=tests/e2e/voice-audio/rtp
timeout 30s node --test --test-reporter=spec "$d"/loss-rate-validation.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/{frame-profile,profile,payload}-validation.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/{loss-rate-validation,track-analysis,long-track-validation}.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/../ci/media-receipt.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
base=1a431b516468e8340c2732307011b8ef2925116b
mapfile -t files < <(git diff --name-only "$base" -- "$d" | grep -E '\.mjs$')
timeout 30s bash -ec 'for f in "$@"; do node --check "$f"; done' _ "${files[@]}"
timeout 60s node_modules/.bin/eslint --max-warnings=0 "${files[@]}"
timeout 60s node_modules/.bin/prettier --check "${files[@]}" "$d/README.md"
timeout 15s git diff --check "$base"
```

待 Codex2 獨審新候選並核對同版 CI 與 dev 合併結果。原卡 `VOICE-E2E-RTP-001` 仍需以授權 hosted UA 的雙向擷取呼叫 `analyzeBidirectionalCall`，核對同一通話的來源與回程音訊。共用入口由 `VOICE-E2E-COMPOSE-001` 接線，以上離線結果不涵蓋 C05 真實通話驗收。

## VOICE-E2E-RTP-001-DEV-13 雙向 PCMU 封包至分軌 WAV

[packet-codec-roundtrip.test.mjs](./packet-codec-roundtrip.test.mjs) 從兩段 PCM16LE 開始，依序呼叫 [audio-synth.mjs](../sip-to-llm-sim/audio-synth.mjs) 的 `pcm16LeToUlaw`、`packetizeUlaw20ms` 及 [sip-rtp-ua.mjs](../sip-to-llm-sim/sip-rtp-ua.mjs) 的 `encodeRtpPacket`、`decodeRtpPacket`。測試的 `receive` 確認解碼成功後只附加 `{ ...decoded, direction, arrivalMs }`。兩方向依到達時間合併，直接交給 [track-analysis.mjs](./track-analysis.mjs) 的 `analyzeBidirectionalCall`。分軌使用實際解碼的 SSRC、PT、序號、時間戳及負載。marker 在封包層核對。

### 固定向量與驗收結果

基準為本輪抓取的 `origin/dev` `65c7f71423349c0529b14c843e54ba6ed1b90e9c`，已核對包含 #4173（`2cfaac2810efc291f53abed8eab557a0a87083f4`）。既有遺失率測試 4/4 通過。首個雙向案例見 `2eab2dd78a62f8344873c8123cd814d151f7ed7f`，完整測試見 `0b207e26a07189913f22a82a61795b51e4a6495a`。本次補上跨模組回歸，未發現需修改的編解碼器缺陷。

每幀將一個指定樣本與零交替 80 次。caller 的 `1000, 2000, 3000, 4000` 分別對應 μ-law `ce bf b7 af`，解碼為 `988, 1980, 3004, 4092`。callee 的 `-500, -1500, -2500, -3500` 對應 `5c 46 3b 33`，解碼為 `-492, -1500, -2492, -3516`。零對應 `ff`。固定值以 Python 3.12.3 的 `audioop.lin2ulaw`、`audioop.ulaw2lin` 獨立核對，完整 WAV 的 SHA-256 由 `wave` 寫入單聲道 8 kHz、16 位元資料後核對。測試執行時只需 Node.js。

| 情境           | 正式入口與核對結果                                                                                                                                                                                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 雙向乾淨擷取   | 各 4 包，每包 12 bytes 標頭加 160 samples（20 ms）。逐包比對原始 bytes 和解碼欄位，PT 0、首包 marker、兩個不同 SSRC、序號 `65534, 65535, 0, 1`、時間戳 `ffffff00, ffffffa0, 00000040, 000000e0` 均吻合。                                                                    |
| 缺口與重複     | caller 缺序號 0，重複的 65535 帶不同音訊，保留首次內容。callee 缺 65535 和 0。兩軌分別實收 3、2 包，遺失率 1/4、2/4，原位補 1、2 幀靜音。                                                                                                                                   |
| 延遲補到       | 補到後兩軌各實收 4 包，遺失率與補值均歸零。caller、callee 各重複 1 包，重排分別為 1、2 包。三種擷取均以 `decodeWavPcm16` 核對每軌 640 個樣本、80 ms、PCM 與完整 WAV 的 SHA-256。補到後兩軌雜湊各自回復至乾淨值。                                                            |
| 錯誤封包與回程 | 11 bytes 標頭由 `decodeRtpPacket` 回傳 `null`。PT 8 和 159 bytes 負載可解碼，進入 `analyzeBidirectionalCall` 後分別拋出 `unexpected_payload_type`、`invalid_payload_sample_count`。同一回程混用 SSRC 或全為靜音分別拋出 `mixed_ssrc_in_track:callee`、`empty_echo:callee`。 |

Node.js `v22.23.2` 實跑新增 6/6、既有 256/256，合跑 262/262。另以 Vitest `4.1.4` 跑播放截止量測 6/6。各組均為 0 失敗、0 略過，以下命令均退出 0。

```bash
d=tests/e2e/voice-audio/rtp
f="$d/packet-codec-roundtrip.test.mjs"
timeout 30s node --test --test-reporter=spec "$f"
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 30s node --check "$f"
timeout 60s node_modules/.bin/eslint --max-warnings=0 "$f"
timeout 60s node_modules/.bin/prettier --check "$f" "$d/README.md"
timeout 15s git diff --check 65c7f71423349c0529b14c843e54ba6ed1b90e9c
```

待 Codex2 獨審同一候選、必要 CI 通過並合併 dev 後，將本測試路徑與合併 SHA 交回 `VOICE-E2E-RTP-001`。母卡在 `receive` 所示的接點使用授權環境的真實封包、來源方向及到達時間，再交給 `analyzeBidirectionalCall`。本次只做記憶體內的離線驗證，未啟動 UA、PBX、服務、瀏覽器或容器，不計入 hosted、Asterisk 或 C05 驗收。

## VOICE-E2E-RTP-001-DEV-14 自訂角色分軌隔離

初次實作的 `origin/dev` 基準為 `3accb446bfee18e5678f9ad5cdc938701cab4cd9`，已確認包含 `d8f40f28d26017c4bcc049be876678a79edaec6a`。實作與[角色回歸](./role-isolation.test.mjs)見 `67adc691eda2c8cbf2c77247fcfe41248d671336`。

原卡 `VOICE-E2E-RTP-001` 在 [buildTrackEvidence](./track-evidence.mjs) 經 `checkCapture` 核對來源後，將合併封包交給 [analyzeBidirectionalCall](./track-analysis.mjs)。[verifyReturn](../ci/media-receipt.mjs) 與 [verifyBidirectionalRtpCapture](../faults/fault-media-evidence.mjs) 也使用預設角色。三處均未傳入自訂角色。角色只在雙向分析入口驗證一次，分流與輸出共用同一對已驗證的字串。

### 離線驗收

兩包皆為 PT 0，序號與 timestamp 均為 0。SSRC 1 在 0 ms 到達，160 bytes 全為 `0x01`。SSRC 2 在 1 ms 到達，160 bytes 全為 `0x02`。

| 情境                                             | 基準結果與原因                                            | 修正後的驗證                                                                                                                                              |
| ------------------------------------------------ | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `roles` 與封包方向同步使用 `[1, "1"]` 或逆序     | `Map` 分成兩桶，物件鍵卻都變成 `"1"`，兩次皆只剩 SSRC 2。 | 兩種順序均拋出 `invalid_roles_configuration`。另以讀取就失敗的 payload getter 核對拒絕發生於讀取音訊前。                                                  |
| `__proto__` 與 `constructor`                     | 直接賦值只列舉出 `constructor`。                          | `Object.fromEntries` 建立兩個自有鍵，交換角色順序後仍可列舉兩軌。                                                                                         |
| 預設方向、`uplink/downlink`、`1/01` 和上述特殊鍵 | 以基準預設雙軌的完整 WAV SHA-256 為固定向量。             | 各收一包、一幀，零遺失、零補幀。依 SSRC 分別核對全部 160 個 PCM 樣本為 -31100、-30076，並核對 PCM 和完整 WAV 的 SHA-256。交換自訂角色順序時保持封包不變。 |

Node.js `v22.23.2` 執行第一條命令，基準加測試時 4 通過、4 失敗（退出 1），修正後 8/8 通過（退出 0）。第二條涵蓋 RTP 分軌、封包編解碼、軌道證據、媒體收據與故障媒體證據，319/319 通過（退出 0）。各次均無略過或取消。

```bash
d=tests/e2e/voice-audio/rtp
timeout 30s node --test --test-reporter=spec "$d"/role-isolation.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs "$d"/../{ci/media-receipt,faults/fault-media-evidence}.test.mjs
```

### PR #4185 的測試修正

Codex2 審過的 `8e365109e568bef62067f1553b326a08a9138a31` 在 [CI lint](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50665250058/job/156337501604) 失敗。ESLint 無法從 `payload` getter 的 `assert.fail()` 判定執行一定會中止。`9dd1a6d9adf8d358bba5829761554ce5ed4b7d80` 改成顯式 `throw`，保留原本對 `invalid_roles_configuration` 的精確比對。提前讀取音訊仍會讓測試失敗。分軌實作未變。

- ESLint `v9.39.4` 執行 `timeout 25s pnpm exec eslint "$d/role-isolation.test.mjs" --max-warnings=0`，舊候選在 33:9 重現 `getter-return`（退出 1），修正後通過（退出 0）。
- 本機重跑 CI 的 `timeout 300s pnpm run lint`，根目錄檢查與 27 個套件任務全部通過（退出 0，未使用快取）。
- Node.js `v22.23.2` 以 `git show` 和 `node:module` 的 `registerHooks` 在記憶體載入上述基準的 `track-analysis.mjs`，新版角色測試仍有 4 項失敗（退出 1）。改用修正版重跑上述兩條測試命令，分別通過 8/8 和 319/319（均退出 0，無略過或取消）。

### Codex2 退修的提交標題

PR [#4185](https://github.com/ajoe734/drts-fleet-platform/pull/4185) 的 `e909c386d0075270a9315b7414d74d7d9af8e029` 在 [Commit trailers](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50666322676/job/156340188388) 失敗。三個 trailers 齊全，但 `tools/ci/git/check_commit_trailers.py` 的 `SUBJECT_RE` 不接受 `test(...)`。由於 `commits_in_range` 逐筆檢查非合併提交，在原分支追加提交仍會失敗。

保留原分支與 PR，從父提交 `9dd1a6d9adf8d358bba5829761554ce5ed4b7d80` 建立 `codex/voice-e2e-rtp-001-dev-14-trailer-repair`，以任務編號開頭的標題重新提交同一份文件。修正版 `2bd2c122e15810b7c7d34dc47bb609bfe290c7d1` 保留原提交內文，與退回版本的 Git tree 相同。後續只更新本節紀錄。

- Python `3.12.3` 執行 `timeout 20s python3 -B tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD`，原分支僅末筆失敗（退出 1），父提交範圍 3 筆及修正版範圍 4 筆均通過（退出 0）。`git diff --exit-code e909c386d007 2bd2c122e158` 退出 0。
- 本輪抓取的 `origin/dev` 為 `a16316f1ea3149898feb359a96a7edc73d48cd65`，包含上述前置提交 `d8f40f28d260`。三個任務檔案相對初始基準無變更。Node.js `v22.23.2` 載入此版分析器，兩種順序仍只剩 SSRC 2，角色測試 4 通過、4 失敗（退出 1）。修正版均在讀取任何封包欄位前拒絕。重跑上述限時命令，8/8 與 319/319 通過（退出 0，無略過或取消）。

含本節的最終 SHA、整段提交檢查與替代 PR 見本卡 handoff。待 Codex2 獨審新候選、同版完整 CI 通過並合併 dev 後，將合併 SHA 與本節交回原卡。未啟動 UA、PBX 或服務。原卡的 hosted 雙向擷取與 C05 驗收仍須在授權環境執行。

## VOICE-E2E-RTP-001-DEV-15 合併擷取時間回歸

基準 `origin/dev` 為 `cdee4b77680e34f31e515b769f2db696a02b5526`。先用 [track-evidence.test.mjs](./track-evidence.test.mjs) 的 `fixture().input` 呼叫 `buildTrackEvidence`，再只把 callee 全部 `arrivalMs` 加 1000。舊版兩次都回傳相同媒體，`manifestSha256` 均為 `6088e27c89a0303acd602fed49db6ea8b37fc5775cc066cc3d4f57f3b7771bf2`。兩軌 WAV 只有 80 與 60 ms，通過逐軌檢查仍可能跨越通話邊界。

[回歸測試](./capture-window-validation.test.mjs) 固定原七包、計數、WAV 與 trace 參照，直接呼叫正式入口。實作及測試版本為 `7309ef0443a859c2aa306416b65fe8f42292152c`。

| 觸發情境                  | 基準與修正結果                                                                                                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 900 ms 通話，40 至 162 ms | 122 ms 兩版皆保留完整雜湊。回繞、重排、重複與遺失向量不變，雙向抖動仍為 1656 與 125 µs。                                                                              |
| 40 至 1162 ms             | 舊版接受 1122 ms。新版在驗證第一軌 WAV 前即拒絕，另以錯置 WAV 參照確認檢查順序。                                                                                      |
| 邊界與擷取起點            | 899.875 和 900 ms 通過，900.125 ms 從接受改為拒絕。全體加 10000.25 ms 不改變判定。任一方向的末尾重複包把跨度延長到 900.25 ms 也拒絕。                                 |
| SIP 時間                  | INVITE 在 5 ms，首包在擷取 0 ms，895 ms 跨度可落入 895 ms 通話。縮短通話 1 ms 後從接受改為拒絕。INVITE 可與接聽同時，晚於接聽則從接受改為拒絕。接聽與結束同時也拒絕。 |

Node.js v22.23.2 在基準只加入相同測試時，第一條測試命令 1 通過、7 失敗、0 略過，退出 1。修正後各命令退出 0。新增測試 8/8，RTP Node 全套 278/278（含新增 8 項），Vitest 4.1.4 共 6/6，另驗既有 FAULT 呼叫端 35/35，均 0 失敗、0 略過。

```sh
d=tests/e2e/voice-audio/rtp
timeout 30s node --test --test-reporter=spec "$d"/capture-window-validation.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 45s node --test --test-reporter=spec "$d"/../faults/fault-media-evidence.test.mjs
timeout 30s node_modules/.bin/eslint "$d"/track-evidence.mjs "$d"/capture-window-validation.test.mjs --max-warnings=0
timeout 60s python3 -B tools/ci/check_test_coverage.py
```

### Codex2 退修 F1（PR #4194）

退修候選 `01157b9de7be427acd7c42d7d0ce9a931682ea33`，修正與測試 `7e59097c88e6915fb9b3940ae55fa305ac7c459a`。本輪抓取的 `origin/dev` 為 `a376c4b9b40fdb4235229ee20cda5a43796ec604`，與上輪基準相比未變更 voice-audio。沿用原分支歷史。

用 Node.js v22.23.2 在 `$d` 執行審查提供的最小重現。舊候選最後一例退出 1，修正後退出 0。

```sh
{ sed '/^test(/,$d' capture-window-validation.test.mjs; echo 'unchanged(fixture(778)); unchanged(fixture(778,100.25)); outsideCall(fixture(778.001,100.4)); unchanged(fixture(778,100.4));'; } | timeout 30s node --input-type=module -
```

| 驗收項       | 正式入口重現與修正結果                                                                                                                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1 共同平移  | 原七包先將 callee 延後 778 ms，再將全體加 100.4 或 100.9 ms。舊版 `checkCaptureWindow` 算出 `900.0000000000001` ms，兩例均誤拒。修正後兩例均保留上列媒體雜湊。另驗 24.07、88.015、3214.1 ms 平移，五種平移下 900 ms 均通過、900.001 ms 均拒絕。 |
| F1 拒絕邊界  | 首包 140.4 ms，末包 1040.4 ms 時，超出量約 `1.137e-13` ms，落在表示誤差上限 `1.1551e-13` ms 內。末包改為下一個可表示值 `1040.4000000000003` ms 即拒絕。                                                                                         |
| 原向量與投影 | 重跑 `track-evidence.test.mjs` 的 `fixture().input`，122 ms 保留原雜湊，1122 ms 拒絕。重排、回繞、遺失、抖動及 WAV 核對均通過。晚到重複包、SIP 順序與投影前拒絕回歸通過。                                                                       |
| 離線驗證     | 上方第一條測試命令在舊實作加本輪測試後 10 通過、4 失敗、0 略過，退出 1。修後按上方命令重跑，視窗 14/14、RTP Node 284/284（含視窗）、Vitest 4.1.4 共 6/6、FAULT 35/35，各 0 失敗、0 略過，連同 ESLint 和測試收集檢查均退出 0。                   |

本輪只用離線合成資料。最終候選 SHA 見本卡交接紀錄。待 Codex2 同版獨審、完整 CI 與 dev 合併後，將合併 SHA 和本節交回 `VOICE-E2E-RTP-001`。原卡仍須在授權環境以正式 UA 同通擷取與 SIP 事件，於產生 manifest 前呼叫 `buildTrackEvidence`，取得實測對時及外部驗收證據。

## VOICE-E2E-RTP-001-DEV-16 同通插話截止回歸

基準 `origin/dev` 為 `d98b219f79f7190e1d426adaf892c895b52208bc`，實作與測試為 `cd868f73736d29b20f308b6046ea0e7bc684216c`。在 [分軌測試](./track-evidence.test.mjs) 的 `fixture().input` 只加 `media.bargeInCutoffMs`，基準的 `buildTrackEvidence` 對 900 ms 通話原樣回傳 0 及 9999。新增 [同通回歸](./interrupt-evidence-binding.test.mjs) 使用合成語音判斷、播放標記和通話事件，以正式分軌器建立 WAV 和 trace，直接呼叫正式入口與量測器。

| 觸發情境               | 基準與修正結果                                                                                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 缺少選擇條件與數值不符 | 基準接受無 selector 的 0 和 9999。新版兩例均拋出 `missing_interrupt_selector`。實測 20 ms 時，宣告 0、19 或 9999 均拒絕。                                                                                               |
| 同通與播放歸屬         | 基準沒檢查 selector 與巢狀歸屬。新版拒絕跨通話、錯播放 ID、錯代次、無效期限或 profile。先前的 pass 不能代替缺少的語音或播放觀測。                                                                                       |
| 判決與觀測完整性       | 基準照收診斷數字。新版在 40 ms 插話、80 ms 末包時，期限 60 ms 可通過，61 ms 缺尾端則阻塞，晚到重複包也不能補足。重排阻塞。期限 19 ms 且可聽殘留 20 ms，或期限內出現舊代次回流，均保留 fail。靜音尾幀保留量測器的 pass。 |
| 通話邊界               | 基準接受從首包起算到 901 ms 的播放尾端或觀測期限。首版僅檢查這段跨度，漏掉 caller 樣本時間的限制。修正見下方 F1。                                                                                                       |
| 相容性                 | 無插話維持既有媒體與 bundle 驗證。實測 0 合法。擷取整體平移 10000 ms，輸出相同，沒有 selector、原始封包或判決欄位。                                                                                                     |

首版測試（`cd868f73736d29b20f308b6046ea0e7bc684216c`）在儲存庫根目錄用 Node.js v22.23.2 跑下列對照。第一條以記憶體載入基準實作，兩個測試檔共 53 通過、14 失敗、0 略過，退出 1。修正後兩檔 67/67、RTP 全套 300/300（含前述兩檔）、Vitest 4.1.4 截止 6/6、FAULT 呼叫端 35/35，均 0 失敗、0 略過，連同 ESLint、Prettier 與測試收集檢查均退出 0。

```sh
d=tests/e2e/voice-audio/rtp
timeout 30s node --input-type=module - <<'JS'
import { registerHooks } from "node:module";
import { execFileSync } from "node:child_process";
const path = "tests/e2e/voice-audio/rtp/";
const base = "d98b219f79f7190e1d426adaf892c895b52208bc";
const source = execFileSync("git", ["show", base + ":" + path + "track-evidence.mjs"], { encoding: "utf8" });
registerHooks({
  load(url, ctx, next) {
    if (url.endsWith("/rtp/track-evidence.mjs")) return { source, format: "module", shortCircuit: true };
    return next(url, ctx);
  },
});
await import("./" + path + "track-evidence.test.mjs");
await import("./" + path + "interrupt-evidence-binding.test.mjs");
JS
timeout 30s node --test --test-reporter=spec "$d"/{track-evidence,interrupt-evidence-binding}.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 45s node --test --test-reporter=spec "$d"/../faults/fault-media-evidence.test.mjs
timeout 30s node_modules/.bin/eslint "$d"/{track-evidence,track-evidence.test,interrupt-evidence-binding.test}.mjs --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "$d"/{track-evidence,track-evidence.test,interrupt-evidence-binding.test}.mjs "$d"/README.md
timeout 60s python3 -B tools/ci/check_test_coverage.py
```

### Codex2 退修 F1（PR [#4200](https://github.com/ajoe734/drts-fleet-platform/pull/4200)）

退修候選 `63b007db232c2f0930e960086f71bbf056f8e513`，修正與測試 `30f41785cb5016a73f5077d69304d37ce30c6a34`。本輪抓取的 `origin/dev` 為 `b9361466376580297e5e80920020bd2d21bd0420`，相對原基準未改動 voice-audio。沿用上方命令，第一條的 `base` 改為退修候選 SHA。兩版使用相同合成封包，分軌起點與受控 trace 同步設定。

| 情境                              | 正式入口的對照結果                                                                                                                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1 截止與期限（驗收 1、2）        | 首包到插話相隔 40 ms，caller 從 60 ms 開始，900 ms 掛斷。量測器判定 850 ms 通過，舊版原樣輸出。新版 `bindInterruptCutoff` 取 860 和 840 ms 的較小值，拒絕 850 ms。                                                          |
| 兩個下界各自生效                  | 截止或期限為 861 ms，caller 起點 60 ms 時，舊版在 901 ms 掛斷仍放行。新版拒絕 901 和 920 ms，接受 921 ms。將起點及 trace 改為 30 ms 單驗首包跨度，900 ms 拒絕，901 ms 通過。                                                |
| 宣告與自動推導                    | 900 ms 掛斷，分別測靜音尾幀截止 40、期限 20 ms 及截止 20、期限 40 ms。caller 從 860 ms 開始恰好通過，861 與 880 ms 均拒絕。全體封包加 10000 ms 結果相同。                                                                   |
| 同時到達與重複                    | caller 從 840 ms 開始，靜音幀及其重複包和語音幀同時到達。語音起點為 860 ms，期限 40 ms，900 ms 掛斷通過，899 ms 由接受改為拒絕。                                                                                            |
| 同通、判決與相容性（驗收 2 至 4） | 原有選擇條件、跨通話、宣告不符、零截止、無插話、重排、缺尾端與 fail／blocked 診斷均通過。                                                                                                                                   |
| 離線驗證（驗收 5）                | Node.js v22.23.2 兩檔舊版 67 通過、6 失敗（退出 1），新版 73/73。RTP Node 306/306（含兩檔）、Vitest 4.1.4 共 6/6、FAULT 35/35，均無略過或取消。新版各命令含 ESLint 9.39.4、Prettier 3.8.2、Python 3.12.3 測試收集均退出 0。 |

#### F1 第二輪追蹤（Codex2，驗收 1、2）

退修候選 `dd3eabd09738e9ba979f927ff4d2c40d11274287` 已擋下前輪 850 ms 原例，但用 INVITE 到首包的時間下界換算插話位置時，漏掉較晚的分軌起點和首音。上表 caller 起點 30 ms 時接受 901 ms 的舊正例也屬誤收。本輪先補紅測（`e7ed61cedb95d1d10f15afe2dff72fad02ef58ba`），修正與完整測試為 `1d19c8c394a33456627103aaa0d052c942b1be0b`。抓取的 `origin/dev` 為 `44b8658d0e20488ae534fe1949aab732c11dd68a`，相對原基準未改動 RTP、evidence 或 scenario。

最小重現見 [checkHangupBoundary](./interrupt-evidence-binding.test.mjs) 的三種尾幀案例。兩軌起點均為 20 ms，caller 靜音首包與 assistant 可聽首包都在擷取 0 ms，插話在 40 ms，assistant 到達序列為 `[0, 20, 40, 91, 95]`。舊版只得到 40 ms 的插話下界。[量測器](./interrupt-cutoff.mjs) 從插話起算期限，[播放截止](./playback-cutoff.mjs) 算到舊幀到達後 20 ms。首音在接聽 10 ms 後再過 10 ms，因此插話最早在 case 60 ms，還須保留 71 ms。

| 情境                        | 正式入口的對照結果                                                                                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 截止與觀測期限              | 靜音舊幀截止 71、期限 20 ms，或新代次截止 20、期限 71 ms，或可聽舊幀兩者皆 71 ms。量測均為 pass。舊版接受 120、130 ms 掛斷，新版拒絕，131 ms 等長放行。                                                             |
| 前輪界線                    | 截止或期限 861 ms，caller 起點為 30 或 60 ms。首音 20 加到達差 40，故兩組都拒絕 900、901、920 ms，接受 921 ms。                                                                                                     |
| 各軌與入橋                  | caller 起點 30 加到達差 40，比靜音前綴 20 ms 更長，期限 71 ms 須到 141 ms。assistant 首包靜音時，起點 20 加到達差 40 仍要求 131 ms。入橋 12 加到達差 40 及期限 81 要求 133 ms。三者提早 1 ms 掛斷均由接受改為拒絕。 |
| 首音與前導靜音              | 跳過靜音及相同序號的重送後，首音 50 加到達差 20，或首音 80 加到達差 −10，均要求 141 ms。舊版接受 140 ms，新版拒絕，141 ms 放行。                                                                                    |
| 判決與相容性（驗收 2 至 4） | 上列邊界均覆蓋相符宣告和自動推導，擷取平移 10000 ms 結果相同。另重跑同通、代次、宣告不符、無插話、零值、同時到達、重排、缺尾端與 fail／blocked 診斷。                                                               |

沿用本節上方限時命令，將第一條的 `base` 改為本輪退修候選 SHA。Node.js v22.23.2 以相同兩檔對照，舊版 71 通過、10 失敗，均為未拋出預期的超界錯誤（退出 1）。修正版兩檔 81/81、RTP 全套 314/314（含兩檔）、Vitest 4.1.4 截止 6/6、FAULT 呼叫端 35/35，均 0 失敗、0 略過、0 取消。新版命令含 ESLint 9.39.4、Prettier 3.8.2 和 Python 3.12.3 測試收集（129 檔）均退出 0。離線紀錄在工作樹 `.local/VOICE-E2E-RTP-001-DEV-16/f1-round2/` 的 `probe-*.log`、`old-replay.log`、`focused.log`、`rtp.log`、`vitest.log`、`faults.log` 和 `collection.log`。驗收 5 的同版獨審、CI 與合併仍待流程收錄。

### Codex2 退修 F2（PR [#4200](https://github.com/ajoe734/drts-fleet-platform/pull/4200)）

退修候選 `a6411a7b27ef8e6e9e511c237882265dee62b653`，紅測 `a42973f394b2d138748ffcadb7b81f88b458b4a7`，修正與測試 `02f78332947168075c5735f40b8a76d211f39408`。本輪抓取的 `origin/dev` 仍為 `44b8658d0e20488ae534fe1949aab732c11dd68a`。

[measureInterruptCutoff](./interrupt-cutoff.mjs) 以去重後的末幀到達加 20 ms 判定尾端覆蓋，[measurePlaybackCutoff](./playback-cutoff.mjs) 以實收幀確認新播放。兩者都沒有 SIP 時窗。舊版 [bindInterruptCutoff](./track-evidence.mjs) 只核對截止與期限。新版用同一個 `remainingMs` 另查末幀到達差，涵蓋所有較早的 callee 首次到達。

[回歸案例](./interrupt-evidence-binding.test.mjs) 在擷取 0 ms 收到首音，對應 case 20 ms。插話在擷取 40 ms，最早為 case 60 ms。觀測期限 60 ms 恰好到掛斷 120 ms。各例均由合成封包重建 WAV、計數和 trace。

| 情境                        | 舊版與修正版的正式入口結果                                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 尾端覆蓋（驗收 1、2）       | 代次 `[1,1,1,2]` 在 `[0,20,40,60]` ms 到達，只覆蓋到 80 ms，未達擷取期限 100 ms，兩版均 blocked。再加入 101 ms 的新幀，量測 pass，舊版輸出 20 ms。末幀最早在 case 121 ms 到達，新版拒絕。                                            |
| 唯一新代次（驗收 1、2、4）  | 只有 0、20 ms 兩個舊幀時，缺新代次及插話後觀測，兩版均 blocked。唯一新幀在 101 ms 到達時，舊版輸出 0，新版拒絕。在 80 或 100 ms 到達時兩組均保留合法的 20 或 0 ms，101 ms 重送不改判決。                                             |
| 等長、平移及較晚的語音起點  | 末幀 101 或 881 ms 時，兩組舊版均接受 120 或 900 ms 掛斷，新版拒絕，121 或 901 ms 等長放行。caller 起點 60 ms 加靜音前綴 20 ms，再等 61 ms 收到末幀，140 ms 由接受改為拒絕，141 ms 放行。均測相符宣告、自動推導及擷取平移 10000 ms。 |
| 判決與相容性（驗收 2 至 4） | 重跑 F1、同通與代次、宣告不符、缺 selector、零值、無插話、重排及 fail／blocked 診斷。量測器的原判決和無插話路徑未變更。                                                                                                              |

沿用本節上方限時命令，第一條的 `base` 改為 F2 退修候選 SHA。Node.js v22.23.2 兩檔舊版 83 通過、5 失敗（均未拋出預期的超界錯誤，退出 1），修正後 88/88。RTP Node 全套 321/321（含兩檔）、Vitest 4.1.4 截止 6/6、FAULT 呼叫端 35/35，均 0 失敗、0 略過、0 取消。修正後各命令含 ESLint 9.39.4、Prettier 3.8.2 和 Python 3.12.3 測試收集（129 檔）均退出 0。工作樹 `.local/VOICE-E2E-RTP-001-DEV-16/f2/` 保留 `probe-old.log`、`probe-new.log`、`red.log`、`old-replay.log`、`focused.log`、`rtp.log`、`vitest.log`、`faults.log` 和 `checks.log`。

驗收 5 的最終候選 SHA 與 PR 見本卡 handoff，待 Codex2 同版獨審、完整 CI 和 dev 合併。原卡 `VOICE-E2E-RTP-001` 在授權環境取得真實 UA 雙向擷取後，於寫入 `execution.observed.media` 前按上節呼叫 `buildTrackEvidence`，另驗實際對時、播放歸屬及真實媒體。本輪未操作外部媒體環境，未變更原卡、FAULT 或 COMPOSE。

### Codex2 退修 F3、F4（PR [#4200](https://github.com/ajoe734/drts-fleet-platform/pull/4200)）

退修候選 `a92218c66a98f2cfe6e1f86939f34ef00cb0bb05`，本輪抓取的 `origin/dev` 為 `50912bda97541f451a49bec29c14b91244ee6ebb`。[同通回歸](./interrupt-evidence-binding.test.mjs) 直接呼叫正式入口和量測器。F3 測試 `3e9a2a3fd30283c99d6287d62c9e463a9703e512`，修正 `d2a5e7c70bf7fe57d106527e7435ce69a8a6c990`。F4 測試 `fd14a61549606f0515989d2e4cb9ee8d7c7c5ad5`，修正 `4e7c557e9f8bcb6605aa22cee323bb9265544d4d`。

| 情境                        | 正式路徑、舊版重現與修正結果                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F3 可聽殘留（驗收 1 至 3）  | 插話 40 ms，期限 20 ms，舊幀 60 ms 到達並播放至 80 ms。固定可聽資料的量測為 fail。若 `payload` 前五讀可聽、後續靜音，舊版讀八次，仍輸出 40 ms、原可聽 WAV 雜湊及 `silencePpm=0`。在讀 selector 時改寫原始 Buffer 也誤收。新版 `checkCapture` 只讀一次並複製位元組，兩例在宣告及推導時都拋 `interrupt_cutoff_fail`，保留 `residual_audible_playback_after_cutoff_deadline` 與診斷值 40 ms。 |
| F3 正向對照（驗收 2、4）    | 真靜音尾幀用 Buffer 和 Uint8Array 的非零偏移視圖均通過，截止 40 ms、`silencePpm=200000`、WAV 引用相符。到達時間、語音與播放代次在首次讀取後變動，分軌、判決與時窗仍共用首次觀測。                                                                                                                                                                                                          |
| F4 選擇條件（驗收 2）       | 自有不可列舉的 `profile` 和 class getter 明示 PT 8，量測器拒絕，舊版展開 selector 後卻輸出 20 ms。新版 `bindInterruptCutoff` 以 `snapshotFields` 保留七個選擇欄位，宣告和推導均與量測器同樣拒絕。省略 profile 或 PT 0 均通過。繼承的期限首次讀取 19 ms、隨後 60 ms，只採 19 ms 判為 fail。                                                                                                 |
| 不可列舉的宣告（驗收 1、3） | 舊版展開 media 會遺失宣告。新版 `buildTrackEvidence` 保留宣告，0、20、9999 ms 缺 selector 均拒絕，實測 20 ms 時只接受 20。                                                                                                                                                                                                                                                                 |
| 既有邊界（驗收 1 至 4）     | 重跑 F1、F2，含 850 ms 拒絕、130 拒絕與 131 放行、末幀 101／881 ms 對應 120／900 拒絕與 121／901 放行。保留跨通話拒絕、重送、平移、無插話、合法零、重排與缺尾 blocked。                                                                                                                                                                                                                    |

沿用本節上方限時命令，第一條的 `base` 改為本輪退修候選 SHA。Node.js v22.23.2 兩檔舊版 89 通過、9 失敗（退出 1），新版 98/98。RTP Node 全套 331/331（含兩檔）、Vitest 4.1.4 截止 6/6、FAULT 呼叫端 35/35，均 0 失敗、0 略過、0 取消。新版各命令含 ESLint 9.39.4、Prettier 3.8.2 和 Python 3.12.3 測試收集（129 檔）均退出 0。工作樹 `.local/VOICE-E2E-RTP-001-DEV-16/f3-f4/` 保留 `probe-*.log`、`claim-old.log`、`f3-*.log`、`f4-*.log`、`old-replay.log`、`focused.log`、`rtp.log`、`vitest.log`、`faults.log` 及 `results.log`。

驗收 5 的候選 SHA 見本卡 handoff，待 Codex2 同版獨審、完整 CI 及 dev 合併。合併後交回 `VOICE-E2E-RTP-001` 在寫入 `execution.observed.media` 前接入。真實 UA 雙向擷取、播放歸屬與外部驗收仍屬原卡，本輪僅用離線合成資料。

#### F3 第二輪追蹤與時窗（Codex2，PR [#4200](https://github.com/ajoe734/drts-fleet-platform/pull/4200)）

退修候選 `daed8d035722014778b64e1cc3145c1869e33581` 的封包已共用快照，但 `projectTrack` 核對後會重讀參照，`bindInterruptCutoff` 也會讀到不同的樣本零點或掛斷時間。本輪 `origin/dev` 為 `50912bda97541f451a49bec29c14b91244ee6ebb`。沿用 [同通回歸](./interrupt-evidence-binding.test.mjs) 的合成封包與正式量測器，先提交紅測 `6d2aad5a39a2be02a49de54c61a5fe4c030798c5`，再以 `64311f13ee6cb3e65ab25ed4fd52f20fae4cbc04` 修正參照及時窗，`ff599da8a0afce544be6ab336f541d95f0c4b2dc` 保留繼承的截止宣告並補驗 schema。

| 情境                       | 舊版重現與修正結果                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F3 參照替換（驗收 1 至 3） | 兩份錄音均為 40 ms 截止、`silencePpm=200000`。靜音在索引 3 時量測 pass，在索引 1 時因可聽殘留 fail。舊版從第 4 次讀 WAV、第 3 次讀 trace 起換成失敗錄音，或在 selector 的 `profile` getter 內原地覆寫兩個參照，均輸出失敗錄音 `b44f9f6d…`。新版 `snapshotRecord` 複製實際欄位，宣告及推導都只輸出原錄音 `9115eb52…` 與對應 trace。失敗錄音仍拋 `interrupt_cutoff_fail`，保留 40 ms 診斷。 |
| 時窗變動（驗收 1、2）      | caller 起點 880 ms、掛斷 900 ms，只剩 20 ms。舊版在 trace 驗證後重讀起點為 860，或在計算時讀到掛斷 920，均接受 40 ms。新版 `buildTrackEvidence` 讓兩軌、通話時窗與截止判決共用同一次觀測。兩例和固定值對照均拋 `interrupt_window_exceeds_sip_window`，起點 860 的固定值仍通過。                                                                                                           |
| 相容性（驗收 1 至 4）      | 有無插話均核對兩軌及巢狀參照、通話識別、SIP、ARI、RTP 和媒體欄位無重讀。[分軌測試](./track-evidence.test.mjs) 保留未知欄位與非普通物件拒絕。中間版拒絕繼承截止值的收集物件，修正後接受相符的 20，拒絕不符的 0。本輪 dev 的 900 ms 無 selector 案例接受 0、9999，新版均拒絕。F1、F2、原 F3、F4、真靜音、合法零、跨通話、重排及缺尾回歸均通過。                                             |

沿用 DEV-16 上方限時命令，第一條的 `base` 換成退修候選 SHA。Node.js v22.23.2 兩檔舊版 101 通過、10 失敗、0 略過（退出 1），修正後 111/111。RTP Node 全套 344/344（含兩檔）、Vitest 4.1.4 截止 6/6、FAULT 呼叫端 35/35，均 0 失敗、0 略過、0 取消。新版測試、ESLint 9.39.4、Prettier 3.8.2 及 Python 3.12.3 測試收集（129 檔）均退出 0。工作樹 `.local/VOICE-E2E-RTP-001-DEV-16/f3-round2/` 留存 `review.txt`、`probe-*.log`、`dev-baseline.log`、`red.log`、`compat-before.log`、`narrow-final.log`、`old-replay.log`、`focused.log`、`rtp.log`、`vitest.log`、`faults.log` 和 `results.log`。

驗收 5 以本卡 handoff 的完整 SHA 為準，待 Codex2 同版獨審、完整 CI 和 dev 合併。合併後由 `VOICE-E2E-RTP-001` 在產生 `execution.observed.media` 前接入。真實雙向媒體、播放歸屬及外部驗收仍由原卡執行。

## VOICE-E2E-RTP-001-DEV-17 擷取起點與掛斷邊界

本輪抓取的 `origin/dev` 為 `53ca3e65e750f692fc242bda6f3d39be7058a30c`。沿用 [#4194](https://github.com/ajoe734/drts-fleet-platform/pull/4194) 的共同平移、浮點誤差與重送規則，把 [#4200](https://github.com/ajoe734/drts-fleet-platform/pull/4200) 的通話事件下界套用到每次擷取。DEV-15 的 895、899.875、900 ms 正例與 DEV-16 F2 的掛斷後重送正例只記錄當時結果，現行判準見[合併擷取與通話時間](#合併擷取與通話時間)。

[七封包測資](./capture-window-validation.test.mjs) 的 caller 序號 0 在擷取 40 ms 先到，65535 在 44 ms 才到。展開後 65535 是 WAV 樣本零點，序號 0 在 WAV 的偏移是 20 ms。首包只能以 case 樣本零點 20 ms 為下界，不能再加這段重排偏移，也不能改用 44 ms 起算。序號 1 缺失只在 WAV 補靜音。掛斷為 900 ms，故首包到末包最多相隔 880 ms。

| 驗收情境                                                   | 正式入口與基準對照                                                                                                                          | 修正後結果                                                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 1、4 [原邊界](./capture-origin-boundary.test.mjs)          | `buildTrackEvidence(fixture(delay))` 的 delay 為 758、759、778 ms 時，末包為 920、921、940 ms。三者在基準都產生同一媒體。                   | 880 ms 保留兩軌 WAV 引用與 `manifestSha256=6088e27c89a0303acd602fed49db6ea8b37fc5775cc066cc3d4f57f3b7771bf2`。881、900 ms 均拒絕輸出。 |
| 2、3 共同時鐘與跨方向延遲                                  | `checkCaptureWindow` 先前只查 INVITE 跨度。首包為 assistant 時，caller 延後 800 ms。另測 assistant 在擷取 100 ms 首到、case 起點為 120 ms。 | 前者最早 900 ms 掛斷。後者 caller 重送最晚在擷取 880 ms 到達。另驗零起點、共同小數平移、下一個可表示浮點值、接聽與入橋各自限制首包。   |
| 2 至 4 [首音與截止](./interrupt-evidence-binding.test.mjs) | 普通擷取曾漏查 caller 較晚起點、assistant 靜音首包、去重後首音。重排例先到靜音 2，再到可聽 0，缺 1。                                        | 有無插話的三組邊界分別為 140、130、140 ms。重排例保留首音，60 加到達差 110 要求 170 ms。各例提前 1 ms 均拒絕。                         |
| 3、4 兩方向重送                                            | 舊版 `bindInterruptCutoff` 只限制最後一個 callee 首次到達。首音 20、掛斷 120 時仍接受擷取 101 ms 重送。caller 靜音前綴後的重送也可越界。    | 100 ms 重送通過，101 ms 須等到 121 ms 掛斷。caller 起點 840 加前綴 20 及重送到達差 41，須到 901 ms。量測器仍只採首次到達證明截止覆蓋。 |

邊界紅測 `8ac055d50423068a9d693c80eafc450775d8e969`，實作及完整測試 `5385a93389967ee730ca4289cbaa0c3347d63041`。驗收 5 使用 Node.js v22.23.2，以相同四檔載入基準正式入口，113 通過、24 失敗（均漏拒絕，退出 1）。修正後四檔 137/137、RTP 全套 356/356（含四檔）、Vitest 4.1.4 截止 6/6、兩個 FAULT 呼叫端 60/60，均無失敗、略過或取消。新版命令含 ESLint 9.39.4、Prettier 3.8.2 及 Python 3.12.3 測試收集均退出 0。工作樹 `.local/VOICE-E2E-RTP-001-DEV-17/` 保留 `probe.log`、`old-replay.log`、`focused.log`、`rtp.log`、`vitest.log`、`faults.log`、`lint.log`、`collection.log` 及 `checks.log`。

在 repo 根目錄以 Bash 重跑。第一條測試只替換正式入口的載入來源，預期退出 1。

```bash
d=tests/e2e/voice-audio/rtp
hook=$(base64 -w0 <<'JS'
import { registerHooks } from 'node:module';
import { execFileSync } from 'node:child_process';
const file = 'tests/e2e/voice-audio/rtp/track-evidence.mjs';
const source = execFileSync('git', ['show', '53ca3e65e750f692fc242bda6f3d39be7058a30c:' + file], {encoding:'utf8'});
registerHooks({load(url, ctx, next) {
  if (url.endsWith('/' + file)) return {source, format:'module', shortCircuit:true};
  return next(url, ctx);
}});
JS
)
timeout 30s node --import "data:text/javascript;base64,$hook" --test --test-reporter=spec "$d"/{capture-window-validation,capture-origin-boundary,interrupt-evidence-binding,track-evidence}.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/{capture-window-validation,capture-origin-boundary,interrupt-evidence-binding,track-evidence}.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 60s node --test --test-reporter=spec "$d"/../faults/{fault-media-evidence,fault-conversation-media}.test.mjs
files=("$d"/{track-evidence,capture-window-validation.test,capture-origin-boundary.test,interrupt-evidence-binding.test}.mjs)
timeout 30s node_modules/.bin/eslint "${files[@]}" --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "${files[@]}" "$d"/README.md
timeout 60s python3 -B tools/ci/check_test_coverage.py
```

候選完整 SHA 與 PR 見本卡 handoff。待 Codex2 同版獨審、完整 CI 及 dev 合併。原卡 `VOICE-E2E-RTP-001` 在產生 `execution.observed.media` 前以同通雙向實收封包接回 `buildTrackEvidence`。本輪只驗離線合成封包，未啟動服務。實際時鐘對齊、UA、Asterisk、hosted 與外部驗收仍由原卡處理。

## VOICE-E2E-RTP-001-DEV-18 分軌與 bundle 的生命週期對照

初始基準 `80f3b0794c3f794e2dee5c0f1650676cb9d50629` 已含 DEV-17（#4212）。新增[邊界測試](./ari-lifecycle-validation.test.mjs) 版本 `f4301f3bbd25e68a488137c17b47878682a72e42`，實作版本 `8d80a602a21fff4215071efc699e13b10ac1513c`。從 `5fa78584a7d66faaa856aa5c86fb90ef47d116b3` 合併 `origin/dev` 的 `f9595c652b596f07038f9b508ab29362677fe6e9` 後重驗。固定 SIP 掛斷 900 ms，channel 開始 5 ms、入橋 12 ms、ExternalMedia 啟動 11 ms、channel 結束 910 ms，每次只改表中欄位。

| 驗收與觸發情境                                                                     | 基準投影       | 修正後與正式 bundle 對照                                                                                                                                                               |
| ---------------------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1、4 channel 結束 899 或 ExternalMedia 啟動 900                                    | 仍輸出媒體     | 兩者均拒絕。入橋 900 也先報 ARI 時序錯誤，基準誤報擷取跨度超界。                                                                                                                       |
| 2、4 INVITE 6 或 10，或 channel 開始 14、12、13（13 時將 ExternalMedia 也設為 13） | 五例均輸出媒體 | 兩者均拒絕，涵蓋 channel 只晚於其中一個事件的情況。                                                                                                                                    |
| 3、4 channel 結束 900、ExternalMedia 啟動 899、五個起始事件同在 10                 | 三例均通過     | 每例均為一次 media-only pass。回繞、重排、重送及缺包的完整媒體 SHA-256 維持 `6088e27c89a0303acd602fed49db6ea8b37fc5775cc066cc3d4f57f3b7771bf2`。                                       |
| 3 插話                                                                             | 預設截止 20 ms | [插話測資](./interrupt-evidence-binding.test.mjs) 另測 7 個反例與 3 個正例，合法截止仍為 20 ms，媒體 SHA-256 維持 `cf77169b44ae682183b76451118e40216f44cfcf9c4daa92610a2a1d718b6c08`。 |

在儲存庫根目錄以 Node.js v22.23.2 執行。下列對照沿用 [fixture 與 deterministicBundle](./track-evidence.test.mjs)。先用合法時間取得媒體，兩個入口再共用同一份 SIP／ARI 物件。更新合成 case 與 review 的摘要，使 `validateBundle` 可獨立走到 `validateTransport`。11 組對照和原檔 55 項測試均通過，退出 0。

```bash
d=tests/e2e/voice-audio/rtp
(
  cd "$d" || exit 1
  cat track-evidence.test.mjs - <<'JS' | timeout 30s node --input-type=module -
for (const [ari, inviteMs = 0, valid = false] of [
  [{ channelEndedMs: 899 }], [{ externalMediaStartedMs: 900 }],
  [{ channelStartedMs: 14 }], [{ channelStartedMs: 12 }],
  [{ channelStartedMs: 13, externalMediaStartedMs: 13 }],
  [{}, 6], [{}, 10], [{ bridgeJoinedMs: 900 }],
  [{ channelEndedMs: 900 }, 0, true], [{ externalMediaStartedMs: 899 }, 0, true],
  [{ channelStartedMs: 10, bridgeJoinedMs: 10, externalMediaStartedMs: 10 }, 10, true],
]) {
  const sample = fixture();
  const { input } = sample;
  const { bundle, pins } = deterministicBundle(sample);
  Object.assign(input.ari, ari);
  input.sip.inviteMs = inviteMs;
  const row = bundle.run.cases[0];
  row.caseSha256 = row.review.reviewedCaseSha256 = manifestSha256(bundle.cases[0]);
  const validate = () => validateBundle(bundle, pins);
  const project = () => buildTrackEvidence(input);
  if (valid) {
    assert.equal(validate().mediaOnlyPasses, 1);
    assert.deepEqual(project(), bundle.cases[0].execution.observed.media);
  } else {
    assert.throws(validate, { code: "invalid_ari_worker_lifecycle" });
    assert.throws(project, { path: "ari", code: "invalid_ari_lifecycle" });
  }
}
JS
)
timeout 30s node --test --test-reporter=spec --test-name-pattern='requires invite <= answer|a passing (playout|deadline) must fit' "$d"/{capture-window-validation,interrupt-evidence-binding}.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/ari-lifecycle-validation.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 60s node --test --test-reporter=spec "$d"/../faults/{fault-media-evidence,fault-conversation-media}.test.mjs
files=("$d"/{track-evidence,ari-lifecycle-validation.test,capture-window-validation.test,interrupt-evidence-binding.test}.mjs)
timeout 30s node_modules/.bin/eslint "${files[@]}" --max-warnings=0
timeout 30s node_modules/.bin/prettier --check "${files[@]}" "$d"/README.md
timeout 60s python3 -B tools/ci/check_test_coverage.py
git diff --check origin/dev
```

沿用 DEV-17 的載入方式，將 `git show` 版本換成 `f9595c652b596f07038f9b508ab29362677fe6e9`，以基準 `track-evidence.mjs` 跑新增測試，5 通過、8 失敗（退出 1）。[checkCaptureWindow](./track-evidence.mjs) 改為一次檢查 SIP 與 ARI 快照後，新增測試 13/13。首次 RTP 全套 366 通過、3 失敗（退出 1）。合併後的 `e5f24624c07d8d88149713ce0759439d18089406` 以第二條命令重現同三例 `invalid_ari_lifecycle`（0 通過、3 失敗，退出 1）。

| 驗收 3 既有正例                                              | 原因與修正位置                                                                  | 修正後的邊界斷言                                                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [INVITE 與接聽相等](./capture-window-validation.test.mjs)    | INVITE 移至 10 ms，channel 仍在 5 ms 開始。只將該例的 channel 起點對齊 INVITE。 | `unchanged` 確認媒體雜湊相同。INVITE 晚於接聽或接聽等於掛斷仍報 `invalid_sip_lifecycle`。                   |
| [playout 與 deadline](./interrupt-evidence-binding.test.mjs) | 掛斷延至 921 ms，channel 仍在 910 ms 結束。只將這組的 channel 終點設為 921 ms。 | `checkHangupBoundary` 在 921 ms 保留原截止值，920、901、900 ms 均報 `interrupt_window_exceeds_sip_window`。 |

測資修正版 `a0910fe1f493e5061dfa1e2131b7a7a843c0b42b` 重跑三例 3/3，RTP Node 全套 369/369（含三例及新增 13 項），Vitest 4.1.4 共 6/6，FAULT 60/60。11 組 bundle 及 10 組插話對照各自通過，隨附原檔測試分別為 55/55、62/62，已計入 RTP 全套。修正版各命令均退出 0，失敗、略過及取消均為 0。測試收集檢查涵蓋 129 檔。

本輪工作樹 `.local/VOICE-E2E-RTP-001-DEV-18/fixture-sync/` 內的 `old-replay.log`、`old-bundle.log` 記錄基準，`before.log`、`after.log` 記錄三例，`bundle-check.log`、`interrupt-probe.log` 記錄兩組對照，`focused.log`、`rtp.log`、`vitest.log`、`faults.log` 和 `results.log` 記錄離線回歸與檢查。

驗收 5 的候選 SHA 與 PR 見本卡 handoff，待 Codex2 同 SHA 獨審、完整 CI 與 dev 合併。原卡 `VOICE-E2E-RTP-001` 於產生 `execution.observed.media` 前以同通雙向實收封包、SIP／ARI 觀測及計數接回 `buildTrackEvidence`。以上皆為離線合成測試，實際 UA、PBX、hosted 與外部驗收由原卡處理。

## VOICE-E2E-RTP-001-DEV-19 全軌振幅範圍

從 `e80b7f808a43f3f6cf74bb0ff207b1159718556b` 同步至 `1057366f3faa280cf7c67522ae32a72aa7f96716`，兩版語音檔案相同。[新回歸測試](./flatline-evidence-validation.test.mjs) 的 `withWaveform` 沿用[七包測資](./capture-window-validation.test.mjs)，以正式編解碼器重建變動方向的 WAV，更新受控 WAV、分軌 trace 和受影響的 assistant 首 20 ms 片段摘要。caller 改用連續三包，避免補零引入振幅差。

| 驗收與觸發情境                | 基準加測試 `c3e862acdef9a796455e02d32d549a87ba961279`                                                                                                                                                                                | 修正 `eca28c94853d3fa7becc8a485af0002b5cc234d7`                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1、2 單向全填 `0x30`          | `buildTrackEvidence` 兩向均輸出媒體，兩例均為 `Missing expected exception`。以 [deterministicBundle](./track-evidence.test.mjs) 保存相同 WAV 和 trace，`validateBundle` 通過，`verifyBundleArtifacts` 分別拒絕 caller 和 assistant。 | `projectTrack` 在原有零樣本掃描中計算極值，拒絕碼與儲存端相同。                                                                                                         |
| 2、3 靜音、跨幀邊界與交替波形 | 交替 `0xff/0x7f` 先報 `empty_echo`。末幀由 PCM 8 升至 16 時通過。`0x30/0xb0` 交替波形在投影與儲存端都通過。                                                                                                                          | 兩向結果及交替波形的媒體摘要不變。原七包每向各實收三包、480 bytes，caller 缺一包，完整媒體摘要維持 `6088e27c89a0303acd602fed49db6ea8b37fc5775cc066cc3d4f57f3b7771bf2`。 |
| 3 插話回歸                    | [插話測資](./interrupt-evidence-binding.test.mjs) 原有 62/62 通過。                                                                                                                                                                  | caller 全填 `0x20`，callee 有聲幀全填 `0x3c`，55 例在量測前被拒。                                                                                                       |

`d1d42e2267d4050395252c09ccca04dece08af1a` 的插話測試僅 7/62 通過，完整 RTP 為 323/378，兩者均退出 1。55 例失敗全在同一插話測資。`bc5eb460a582d0cb0071527bef174b4d42b26507` 將 caller 有聲幀改為 `0x20/0xa0` 交替，callee 有聲幀改為 `0x3c/0xbc` 交替。兩者都只翻轉符號，保留原本的 RMS、`silentIndex`、前導靜音、摘要計算、量測與斷言。

在儲存庫根目錄以 Node.js v22.23.2 執行，記錄位於工作樹 `.local/VOICE-E2E-RTP-001-DEV-19/`。舊版對照以 `node --import` 載入指定提交的單一檔案，未改動工作樹內的實作。

- `baseline.mjs` 載入 `c3e862acd` 的 `track-evidence.mjs`。直流回歸 7/9（退出 1），原插話測資 62/62（退出 0），見 `flatline-evidence-validation-base.log` 和 `interrupt-evidence-binding-base.log`。以 `timeout 30s node --import "$ev/baseline.mjs" "$ev/store-probe.mjs"` 驗證四組儲存對照（退出 0，`ev=.local/VOICE-E2E-RTP-001-DEV-19`），各摘要與拒絕碼見 `store.log`。
- 插話失敗見 `interrupt-d1d42e226.log`。以 `old-interrupt.mjs` 載入 `d1d42e226` 的插話測資重現完整回歸，見 `rtp-d1d42e226.log`。
- 驗收 3、4 在 `bc5eb460a` 重跑直流回歸 9/9、插話 62/62、完整 RTP 378/378（含前兩組）、Vitest 6/6、FAULT 60/60，均退出 0。結果依序見 `flatline.log`、`interrupt.log`、`rtp.log`、`vitest.log`、`faults.log`。以上新舊測試均無略過，退出碼見 `results.log`。

```bash
d=tests/e2e/voice-audio/rtp
timeout 30s node --test --test-reporter=spec "$d"/flatline-evidence-validation.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/interrupt-evidence-binding.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 60s node --test --test-reporter=spec "$d"/../faults/{fault-media-evidence,fault-conversation-media}.test.mjs
```

驗收 4 的最終候選 SHA 與 PR 見本卡 handoff，待 Codex2 同版獨審、完整 CI 與 dev 合併。合併後將結果交回 `VOICE-E2E-RTP-001`，由原卡以實收雙向封包在產生 `execution.observed.media` 前接回 `buildTrackEvidence`。本輪僅使用離線合成資料，原卡保留 hosted 與外部驗收。

## VOICE-E2E-RTP-001-DEV-20 缺包時的實收振幅

起始工作樹 `17f421cb1d96b44bfbdc2f8b8b4a3a331e507bc5` 快轉至 `origin/dev` 的 `f4da54d68bc03f6c40bdb304e40630bab3b3796e`。該基準的 `tests/e2e/voice-audio` 與 #4257 的 `b26fa726ad0300725f56c6adad696adb193e18c3` 相同。先在 [track-evidence.test.mjs](./track-evidence.test.mjs) 的 `fixture` 取得 `capture()` 後執行下列變更，再讓原函式重建 WAV 和 trace，呼叫 `buildTrackEvidence(fixture().input)`。

```js
for (const p of packets) if (p.direction === "caller") p.payload.fill(0x30);
```

[回歸測試](./loss-flatline-evidence.test.mjs) 沿用 [七包 fixture](./capture-window-validation.test.mjs)，以正式重建函式更新變動方向的 WAV、trace 及受影響的 assistant 首 20 ms 摘要。測試提交 `de66cd7ae39ce8fbf0178f0a68cd367e1f8f65ad`，實作提交 `bb9576702225f4c110108216b2206014dfe5e8d6`。

| 驗收與觸發情境                                                   | #4257 與基準                                                         | 修正結果                                                                                                                                               |
| ---------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1、2 固定 caller，序號 0、65535、0、2 於 40、44、46、100 ms 到達 | 誤收，實收 3 包，重排、重送、遺失各 1 包。80 ms，`silencePpm=250000` | 同一 WAV 與 trace 由 `projectTrack` 拒絕，錯誤碼 `silent_caller_wav`。測試鎖定兩個完整摘要。                                                           |
| 2 assistant 缺序號 1 且固定，或任一方向只有重送從 PCM 8 變成 16  | 三例都誤收                                                           | 依 `firstArrivalIndices` 選樣，各報對應方向的 `silent_*_wav`。                                                                                         |
| 3 兩方向實收 PCM 8、8、16，第三幀缺包                            | 振幅差 8，通過                                                       | 仍通過。完整 WAV 摘要 `3fb630c60691b102504d74b1e3f1e7e225709877506bbb8b2b5d99085c0f0b7e`，3 包、480 bytes、遺失 1 包、80 ms、靜音 250000 ppm、削波 0。 |
| 3 首次收到整幀零而重送有聲，或回繞前最後一個樣本為零             | 兩向均通過                                                           | 實收零仍提供振幅差 8，含補零分別為 500000 與 251563 ppm。原七包媒體摘要及插話判定回歸通過。                                                            |

在儲存庫根目錄以 Node.js v22.23.2、Vitest 4.1.4 執行。工作樹證據目錄為 `.local/VOICE-E2E-RTP-001-DEV-20/`。初始重現見 `baseline.log`，另用 `node --import` 載入 #4257 的兩個實作檔重驗，見 `load-old.mjs`、`old-probe.log`（退出 0）。下列首條測試在基準及 #4257 都是 6 通過、4 失敗、0 略過，四例均為 `Missing expected exception`，退出 1，見 `red.log`、`old-tests.log`。

```bash
d=tests/e2e/voice-audio/rtp
timeout 30s node --test --test-reporter=spec "$d"/loss-flatline-evidence.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/interrupt-evidence-binding.test.mjs
timeout 90s node --test --test-reporter=spec "$d"/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d"/interrupt-cutoff-measurement.test.ts
timeout 60s node --test --test-reporter=spec "$d"/../faults/{fault-media-evidence,fault-conversation-media}.test.mjs
timeout 30s node --test --test-reporter=spec "$d"/../ci/media-receipt.test.mjs
```

驗收 4 的修正版依序通過 10、62、388（既有 378 加新增 10，含前兩組）、6、60、14 項，各組失敗、取消與略過均為 0，退出 0。見 `focused.log`、`interrupt.log`、`rtp.log`、`vitest.log`、`faults.log`、`receipt.log` 與 `results.log`。

### PR #4274 同步上游修正後的複驗

Gemini 已獨審通過 `4836be7ea7f24e922cf7bdb1b51daa922e7048a0`。[CI 單元分片 1/4](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50751597818/job/156623642874) 使用基準 `f4da54d68bc03f6c40bdb304e40630bab3b3796e`，6649 通過、25 失敗、61 略過，退出 1。25 項失敗都在 `tests/unit/voice-w7-rebook-pg-20261212/replacement-fault-observation.test.ts`。舊 fixture 缺少 `verifyStep` 用 `latestRequest` 核對的重訂事件，命令在收據故障注入前返回，`rejectReceiptWrite` 報錯。

| 驗收 4 複驗項目                                                                                                                      | 同步前重現                                                                           | 合併 dev 的 #4268（`bdc5955a34c36902631ab49f0a3843e17495b085`）後                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| W7 重訂單檔，`timeout 60s node_modules/.bin/vitest run tests/unit/voice-w7-rebook-pg-20261212/replacement-fault-observation.test.ts` | 14 通過、25 失敗、0 略過，退出 1。失敗名稱逐項符合 CI                                | 45 通過、0 失敗、0 略過，退出 0，含原 25 項。沿用 #4268 的事件和確認配對，未另改 W7                                                       |
| 上列六組離線命令                                                                                                                     | #4257 反例複驗仍誤收，`silencePpm=250000`，新增案例在舊版仍為 6 通過、4 失敗、0 略過 | 同步提交 `6baad8cf91e940b5a3162025805a0c9f814f648b` 保留 RTP 實作與測試。依序通過 10、62、388、6、60、14 項，各組失敗及略過均為 0，退出 0 |

本輪證據在 `.local/VOICE-E2E-RTP-001-DEV-20/resync-4268/` 的 `ci-50751597818-job-156623642874.log`、`w7-before.json`、`w7-after.json`、`old-probe.log`、`old-tests.log`、`checks.sh`、各組日誌與 `results.log`。W7 單元測試使用模擬連線池，未驗實際 PostgreSQL。

最終候選 SHA 見本卡 handoff，待 Gemini 重新獨審、同版完整 CI 與 dev 合併。合併後由 `VOICE-E2E-RTP-001` 在產生 `execution.observed.media` 前接回 `buildTrackEvidence`。本卡只驗離線合成資料，真實同連線收發、回程音訊及外部驗收由原卡核對。

## VOICE-E2E-RTP-001 隔離 PBX 實測

本節用釘選的 Asterisk 22.12.0 與選定的 PJSUA2 2.17 撥真實通話，再以上面的分析器判讀擷取檔。對端是固定腳本，不是模型，所以不計入 live D2 通過數。

### 執行

```bash
tests/e2e/voice-audio/rtp/run-isolated.sh 新的私有證據目錄 drts-pbx.tar.gz [情境...]
node tests/e2e/voice-audio/rtp/judge-saved.mjs 證據目錄   # 不需 PBX，重判已存的檔案
timeout 60s node --test tests/e2e/voice-audio/rtp/pbx-evaluate.test.mjs
```

- 執行前必須先 commit。容器從該 commit 取出原始碼，並在建立證據目錄前以 [verify_pbx.py](../asterisk/isolated/verify_pbx.py) 核對現行 45 模組 PBX 套件，檢查結果寫入證據目錄的 `pbx-package.json`。
- 九個情境分在三個容器同時執行，約 1 分鐘。容器只有 loopback（`--network none`）、唯讀、非 root。只有建立映像時會連網。
- 證據目錄含合成語音、SIP Call-ID 與完整封包，只留在 `.local/`。`report.json` 只有雜湊與統計。ARI 密碼每次隨機產生，結束時檢查它沒有進入證據。

| 檔案                                           | 用途                                                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [scripted_caller.py](./scripted_caller.py)     | 沿用 SPIKE 的 UA 設定，按腳本逐幀送出 WAV、靜音或等待回音，記錄送出時間、收到的音訊與 RTCP 統計 |
| [pbx-peer.mjs](./pbx-peer.mjs)                 | 在 PBX 另一端代替 worker：同樣的 ExternalMedia 指令、VAD、回音比對與插話後 `FLUSH_MEDIA`        |
| [production-voice.mjs](./production-voice.mjs) | 直接載入 worker 的 TypeScript 原始碼，不複製一份                                                |
| [pbx-scenarios.mjs](./pbx-scenarios.mjs)       | 情境、網路損傷規則與預期結果                                                                    |
| [pbx-capture.mjs](./pbx-capture.mjs)           | 從 PCAP 取出唯一一通 SIP 對話與雙向 RTP                                                         |
| [pbx-evaluate.mjs](./pbx-evaluate.mjs)         | 判讀一通電話，純函式                                                                            |
| [judge-saved.mjs](./judge-saved.mjs)           | 讀檔判讀並核對預期，執行器與離線重判共用                                                        |

### 判讀依據

每通電話有四份各自產生的紀錄：PCAP、UA、PBX 的 ARI 統計、對端。互相矛盾就拋錯，不給結論。

- **同一連線**：SIP Call-ID 在 PCAP、UA 與 ARI 三處相同。兩個 SSRC 與 PBX 回報的 `remote_ssrc`、`local_ssrc` 相同。
- **封包計數**：PBX 的 `rxcount` 須等於擷取到的 caller 封包數。UA 的收包數須落在讀取前後的擷取數之間。PBX 計數只採用前後 0.5 ms 都沒有封包的那次讀取。
- **轉碼**：每個 caller 封包解碼後，逐樣本等於語料 PCM。
- **caller 來源**：worker 端聽到的每個非靜音幀都須來自 UA 的 RTP，否則為 `not_ua_rtp`。
- **回程**：播放的每一幀內容都不同，因此能由 RTP 內容認出播放 ID、代次與幀序。UA 收到的音訊再逐樣本比對一次。
  - `heard`：PBX 有發音，UA 也聽到。
  - `no_return`：播放標記與 PCAP 都證明 PBX 有發音，UA 收到 0 包。
  - `upstream_silent`：上游沒有發音，不能當作無回音的證據。
- **截止**：只在 `ua_rtp` 且 `heard` 時量測，從插話首包到最後一個舊播放封包播完。量測器只收整數毫秒，因此所有到達時間一律向下取到同一個 1 ms 時鐘，再用原始微秒值核對結論。兩者不一致就拋出 `cutoff_verdict_depends_on_rounding`。
- **期限 200 ms** 是第一次量測前定下的測試界限，不是服務標準。[評估協議](../../../../docs/04-uat/voice-customer-service-evaluation-protocol.md)尚未訂出該數值。

### 情境

| 情境              | 橋            | 操作                                          | 預期                           |
| ----------------- | ------------- | --------------------------------------------- | ------------------------------ |
| `barge-in`        | 一般          | 播放中先放低於 VAD 門檻的噪音，再插話         | 噪音不觸發，截止通過           |
| `barge-in-paired` | `drts_paired` | 同上，並產生完整的 `buildTrackEvidence`       | 截止通過                       |
| `no-flush`        | 一般          | 插話後不送 `FLUSH_MEDIA`                      | 截止 `fail`                    |
| `delay-jitter`    | 一般          | 雙向 RTP 延遲 40 ± 8 ms                       | 量到該延遲，截止通過           |
| `loss`            | `drts_paired` | 雙向丟棄序號 ≡ 5（mod 16）的封包              | 遺失數逐包相符，截止 `blocked` |
| `reorder`         | `drts_paired` | 序號 ≡ 9（mod 16）的封包延後 50 ms            | 重排數相符，截止 `blocked`     |
| `no-return`       | 一般          | 擷取之後才丟棄送往 UA 的 RTP                  | `no_return`，不量截止          |
| `upstream-silent` | 一般          | 對端不發音                                    | `upstream_silent`，不量截止    |
| `pbx-playback`    | 一般          | UA 只送靜音，由 PBX 播放 caller 錄音給 worker | `not_ua_rtp`，不量截止         |

取樣率錯誤由 `scripted_caller.py` 在撥號前拒絕（22,050 Hz 語料）。單元測試另含 25 項正反例，包括換用別通紀錄、SSRC 不符、計數不符、內容遭改寫、擷取截斷與非 loopback 封包。這些合成封包只用來證明判讀規則，不算真 Asterisk 證據。

### 結果

在開發 VM 的隔離容器，以提交 `6615b771f` 連跑三輪，每輪九個情境都符合預期。下表是第三輪。

| 情境              | caller 來源  | 回程              | caller 收／失／重排／抖動 ms | assistant 收／失／重排／抖動 ms | 截止            |
| ----------------- | ------------ | ----------------- | ---------------------------- | ------------------------------- | --------------- |
| `barge-in`        | `ua_rtp`     | `heard`           | 457／0／0／0.52              | 122／0／0／0.09                 | `pass`，98 ms   |
| `barge-in-paired` | `ua_rtp`     | `heard`           | 457／0／0／0.47              | 473／0／0／0.07                 | `pass`，127 ms  |
| `no-flush`        | `ua_rtp`     | `heard`           | 457／0／0／0.49              | 260／0／0／0.05                 | `fail`，2813 ms |
| `delay-jitter`    | `ua_rtp`     | `heard`           | 461／0／0／4.70              | 126／0／0／5.16                 | `pass`，148 ms  |
| `loss`            | `ua_rtp`     | `heard`           | 430／28／0／0.52             | 443／30／0／0.60                | `blocked`       |
| `reorder`         | `ua_rtp`     | `heard`           | 459／0／28／5.41             | 474／0／29／6.05                | `blocked`       |
| `no-return`       | `ua_rtp`     | `no_return`       | 582／0／0／0.69              | 247／0／0／0.12                 | —               |
| `upstream-silent` | `ua_rtp`     | `upstream_silent` | —                            | —                               | —               |
| `pbx-playback`    | `not_ua_rtp` | `heard`           | —                            | —                               | —               |

- `loss` 的遺失率是 caller 6.11%、assistant 6.34%。有分軌的情境削波樣本都是 0。
- 三輪的截止時間：`barge-in` 98–137 ms、`barge-in-paired` 127–157 ms、`delay-jitter` 148–183 ms、`no-flush` 2813–2834 ms。
- `delay-jitter` 離 200 ms 期限最近。截止時間大半是回音比對，因此機器更忙時可能超過期限而判為 `fail`。
- 三輪 `SHA256SUMS` 的雜湊依序是 `417bc57e4fae8633d27f796ced2e54e9334c23cbf82d750ef16cc8e10d87d9c1`、`86a2b7cb101c7a7ad03f3ca77e502cc4b7c9224c3bec021da623c03262dd77cc`、`6ab7b096e5d83104e6a63951c9c82f1d69bc65ba25912c9554aada0afbad35a6`。原始檔在 `.local/voice-e2e-rtp-001/run-14` 至 `run-16`。
- 離線測試：本目錄 21 個 `.test.mjs` 共 425 項通過、0 失敗、0 略過，另有 Vitest 6 項通過。`tests/e2e/voice-audio` 與 `tests/unit/voice-audio-report` 合計 112 檔，3616 項通過、0 失敗、14 項略過，略過的都在 `asterisk/runtime.test.mjs`。

### 缺口與處理

| 項目                                                   | 重現                                                                                                                                                  | 處理                                                                                                                        |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 分析器拒絕真 Asterisk 的回程                           | 一般橋停送後 timestamp 跳過實際經過時間，舊版拋出 `timestamp_inconsistent_with_sequence_*`                                                            | [sender-pause.test.mjs](./sender-pause.test.mjs) 在舊版 12 項中 5 項失敗，修正後全過                                        |
| 截止量測把混音橋自己的靜音當成歸屬不明                 | `drts_paired` 會連續補靜音                                                                                                                            | 新增 `bridgeSilence` 歸屬，帶可聽內容者拒絕，見 [playback-cutoff.md](./playback-cutoff.md)                                  |
| 證據格式無法表示停頓                                   | [validate.mjs](../evidence/validate.mjs) 以封包數推算末包 timestamp 與時長                                                                            | `buildTrackEvidence` 明確拒絕（`sender_pause_outside_evidence_contract`）。一般橋的通話要進 bundle，須由該格式的 owner 擴充 |
| **產品缺陷**：worker 無法解析釘選 PBX 的 `MEDIA_START` | 22.12.0 多了 `channel_id`、`passthrough`、`unbuffered`。把實際問候傳入 `parseMediaStartFrame` 得到 `null`，`stasis-call-controller.ts` 便拒絕該媒體腿 | 已由 `8ae09aa83ddc2dcd81b2d3c6c86f70c801607e63`（#4418）與 `31eb75c8c51fddfe6682a3b5770beeacc2a108be`（#4457）修正，worker 能解析 22.12.0 的問候。測試對端改用 worker 的 `parseMediaStartFrame`，其餘指令沿用 worker                        |
| 觀察：回音比對耗時                                     | 參考音 4 秒時，單幀比對在本 VM 約需 40–130 ms，是截止時間的主要部分。worker 只在確認回讀期間執行這項比對                                              | 不判定為缺陷，因為尚無標準。已回報 Supervisor                                                                               |
| Asterisk 的 `rxploss` 落後                             | 只隨 RTCP 更新，`loss` 情境掛斷前讀到的值小於實際遺失數                                                                                               | 遺失數改用送出數減收到數，並以同一段封包的 PCAP 缺號核對                                                                    |

### 限制

- 執行環境是開發 VM 上的隔離容器，不是 GitHub hosted runner，也不是 shared dev 或正式 PBX。
- 對端沒有模型，也不經過 worker 的 `StasisCallController`。結果證明媒體路徑與量測方法，不證明正式 worker 能接通電話。
- `buildTrackEvidence` 的抖動取自 PCAP。PBX 與 UA 用不同時鐘各自平滑，只並列於 `report.json`。

## VOICE-COMPOSE-GAP4-RTP-PARALLEL-JITTER-20261226

承接 `VOICE-E2E-COMPOSE-001-DEV-29`（`561dc8985e`）紀錄之缺口④。本輪於開發 VM 以基準 `84ef2d6ccd399791c782f130ac2fe0d296a95958` 與釘選 45 模組 PBX 套件（`.local/dev-fix-b212534fdbda69c5/pbx-45-1/check-1/drts-pbx.tar.gz`，`source_commit=d510477491d437356e8e8e7acea1af24`）重現三 PBX 並行隔離實測失敗，定位並修正根因。**未放寬 `CUTOFF_DEADLINE_MS = 200` 門檻、未移除或序列化 `run-isolated.sh` 的三 PBX 並行群組，亦未停用 `VoiceVadEchoGate` / `ConfirmationEchoReference` 或 `answer_resembles_caller` 檢查。**

### 根因與修正

1. **預先寫入 200 幀未來播放音訊（`pbx-peer.mjs`）**：`#play("old", OLD_FRAMES)` 在 Asterisk 播放第 0 幀前即同步寫入全部 200 幀（4.0 s）進 `this.#gate`，觸發 `ConfirmationEchoReference` 長讀回分支（`#scanLongReadback`），單幀比對耗時 74–187 ms（並行競爭下 219–399 ms）且耗盡預算（`echoChecked: false`）。修正為依 `MEDIA_MARK_PROCESSED` 推動之因果視窗 `echoWindowRange`（保留前一段已完成 10 幀 + 當前播放 10 幀，共 `ECHO_WINDOW_FRAMES = 20` 幀 / 400 ms，涵蓋 `delay-jitter` 最壞 RTT + bridge + 聲學殘響），並於插話成立時清除 `#activePlayback` 防止遲到 mark 重填參考音。
2. **冷 V8 JIT 與重複暖機（`pbx-peer.mjs`）**：原 `listen()` 每通都以單幀寬頻噪音對 200 幀暖機，未編譯短視窗與人聲諧波路徑；三並行容器的 `barge-in`、`barge-in-paired`、`delay-jitter` 同時為行程第 0 通而集體撞上冷 JIT。修正為每行程只執行一次的 4 輪多參考音共振峰／噪音／回音 `Buffer` 暖機（`warmUpSpeechGate`），並將 `WAIT_MS` 對齊 `run-pbx.mjs` / `scripted_caller.py` 的 `20_000` ms。
3. **`assessCaller` 未在插話後重置參考音（`pbx-evaluate.mjs`）**：`assessCaller` 未比照 `PbxPeer` 在首個非回音插話起點後重置舊播放參考音，導致 `judgeCall` 對剩餘約 110 幀重複執行 `isLikelyEcho`（單通 10.8–17.9 s，三通合計 40.1 s 佔滿 CPU 餓死並行容器）。修正後比照 `PbxPeer` 狀態機，僅於確認非回音 onset 後重置舊參考音，新播放開始時重新啟用；`judgeCall` 耗時降至 `barge-in` 0.74 s、`delay-jitter` 0.45 s、`barge-in-paired` 5.69 s（其餘為保留之 `answer_resembles_caller` 檢查）。
4. **並行排程與 1 ms 擷取偏移（`pbx-peer.mjs`、`pbx-evaluate.mjs`）**：
   - `collectStatistics` 在初始 ARI 讀取較慢時繼續取樣（最多 24 次、直到取得至少 6 次且含 3 次 `< 10 ms` 的快速讀取）。
   - `pbx-capture.mjs` 允許最多 1 ms 的跨 CPU 擷取偏移；`originMs` 改取 `Math.floor(Math.min(call.answeredUs, firstPacketUs) / 1000)`，避免跨毫秒邊界出現負 `arrivalMs` 觸發 `invalid_arrival_time`。
   - `compareCounters` 對 UA 收包下界採用 `UA_READ_GUARD_US = 5_000` us（允許迴路排程競爭下 5 ms 內的在途封包尚未被 PJSUA2 讀取），PBX `READ_GUARD_US` 與 UA 上界仍維持 `500` us。

### 驗證結果（§0.7 對照）

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 三 PBX 並行 `cutoff > 200 ms` 逾限 | `pbx-peer.mjs`（`echoWindowRange`、`warmUpSpeechGate`、`#loadEchoWindow`）、`pbx-evaluate.mjs`（`assessCaller`） | 基準 `84ef2d6ccd` 兩輪皆 6/9：`repro-1` `barge-in` 251.47/262.69 ms、`barge-in-paired` 327.24 ms（`interrupt_cutoff_fail`）、`delay-jitter` 399.08/460.65 ms；`repro-2` `barge-in` 218.96/225.98 ms、`barge-in-paired` 233.67 ms（`interrupt_cutoff_fail`）、`delay-jitter` 285.07/325.30 ms → 修正 `b2fe82c8c5`：`fix-v2-par-1` 9/9（60.70／35.76／185.03 ms）、`fix-v2-par-2` 9/9（31.45／58.47／158.71 ms）、`fix-v2-par-4` 9/9（36.98／84.26／85.93 ms）、`fix-v2-seq-1` 9/9（16.77／71.10／72.87 ms） | `run-isolated.sh`（退出 0）；`.local/voice-compose-gap4-repro-{1,2}`（`SHA256SUMS` 前 16 碼 `5f12d1a78b5292b7`、`02c2f9457dbbdaba`）、`fix-v2-par-{1,2,4}`（`7628e8425f0f2bd7`、`0dd5168d487f0b42`、`f571147fdb5dc4ca`）、`fix-v2-seq-1`（`1a30abe14c9ba5fc`）；`judge-saved.mjs` 對 `par-4` 9/9 通過（退出 0）；`docker ps -a --filter ancestor=drts-voice-rtp:local` 為空 | `fix-v2-par-3`（`21d2edbb5533225d`）`barge-in` 27.37 ms、`barge-in-paired` 120.04 ms 通過，`delay-jitter` 決策 61.42 ms／截止 127 ms，因核心 `netem delay 40ms 8ms` 隨機抖動導致 `callee seq 55731` 早 `seq 55730` 1.56 ms 到達而正確判 `blocked`（`reordered_packets_present`），屬網路模擬隨機特性，未修改 `pbx-scenarios.mjs` |
| 並行擷取偏移與 UA 在途封包計數 | `pbx-evaluate.mjs`（`originMs`、`UA_READ_GUARD_US`）、`pbx-peer.mjs`（`collectStatistics`） | 中繼 `019e727930` `fix-par-2` 7/9：`loss` 因 `packet 0` 早於 `answeredUs` 446 us 報 `invalid_arrival_time`，`barge-in-paired` 因 `seq 27410` 早於 `before_us` 849 us 報 `ua_receive_counter_mismatch` → 修正後三並行與序列皆無此錯 | 新增回歸見 `pbx-peer-barge-in.test.mjs`、`pbx-evaluate.test.mjs`；`node --test tests/e2e/voice-audio/rtp/*.test.mjs` 437/437（0 fail / 0 skip，退出 0）、Vitest `interrupt-cutoff-measurement.test.ts` 6/6（退出 0）、ESLint `--max-warnings=0` 與 Prettier（退出 0） | 開發 VM 隔離容器實測，非 hosted CI / shared dev / 正式 PBX |
| `same_sha_independent_review_ci_dev_merge` | 本 PR 分支 `gemini2/voice-compose-gap4-rtp-parallel-jitter-20261226` | 交 Codex 同 SHA 獨審、完整 CI 並合併 `dev` | 候選 SHA 與最後一次並行實測見 PR 與 handoff | 待 Codex 獨審、CI 與 `dev` 合併 |
