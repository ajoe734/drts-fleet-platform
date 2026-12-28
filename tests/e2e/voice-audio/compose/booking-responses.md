# VA-B01 輔助追問、澄清與更正語音清單

`VOICE-E2E-86-RUN-001-DEV-6` 為 `VA-B01` 補上有來源的合成輔助回覆語音，並維持無依據時的停止條件。基準為 `origin/dev` 的 `a77cb054864a0a0a73c7e069e61ad5427e639041`。

本模組只涵蓋 `dev_tuning` 離線合成輔助語音，**不修改** [cases-86.json](../../../fixtures/voice-customer-service/cases-86.json)（SHA-256 `2001833b…`）、主語料 [manifest.json](../../../fixtures/voice-audio-e2e/manifest.json)（59 筆：58 筆 `synthetic_tts`、1 筆 `noise_overlay`、真人 `0/130`）、86 案分母、時間線、原始輪次或真人保留集。所有結果皆非 D2 live、非 D3、非 SIP 端對端通過。

## 來源與邊界

- 唯一允許使用的業務事實來自 `VA-B01` 原始案例（`utt_b01_01`、`evt_b01_rb`、`utt_b01_02`、`session_setup`）與 [isolated-wiring.mjs](./isolated-wiring.mjs) 的兩個合成站點（`示例市信義區松壽路20號`、`示例市南港區園區街3號`）。
- 語境雜湊 `B01_CONTEXT_SHA256`：`83154deeb64f580f8d9b6375b2e51f1c70c5ccf76fe2df01cc3f955c18e05683`。
- 清單路徑：[booking-responses/manifest.json](../../../fixtures/voice-audio-e2e/booking-responses/manifest.json)，目錄版本 `2026-12-27.b01-responses.v1`。
- 禁止挪用中壢、`VA-R06`、預約或其他案例語音；禁止臆造入口、行李、輪椅、兒童座椅、寵物、聯絡人或電話。
- `validate.mjs` 已將所有已登錄輔助音檔的 WAV 與 PCMU SHA-256 加入 `seedDigests`，冒充真人（含僅改 WAV 封裝）會被 `human_audio_matches_synthetic` 拒絕。
- 所有輔助語音的 `forbids_confirmation` 皆為 `true`；任何追問、澄清、更正或 `affirm` 都不得觸發訂單確認。

### 原始輪次與 UA 播放

`bookingMaterials` 以 `validateCorpus` 的原始素材編譯時間線，再把核准的輔助音檔加入 UA 的 `playbackAssets`。UA 按轉碼雜湊取檔。輔助音檔在這份清單用 `source_turn_id` 標明依據，只有原語料使用時間線索引鍵 `turn_id`。清單原檔、分支資料與播放證據仍保留核准的 `turn_id` 和適用事件。缺少首句或覆誦後確認時，即使有 `pardon` 或 `unclear`，原案仍會停止。

## 16 分支完整狀態（3 原案例 + 7 已登錄輔助 + 2 未達門檻缺口 + 4 明確拒絕）

| 分支       | 起源 (`origin`)          | 原案關係                  | 允許階段                        | 狀態 / 結果                                     |
| ---------- | ------------------------ | ------------------------- | ------------------------------- | ----------------------------------------------- |
| `request`  | `original_case_turn`     | `utt_b01_01`              | `first`, `pre_readback`         | 可用（僅明確要求完整重述時可重播，受次數上限）  |
| `confirm`  | `original_case_turn`     | `evt_b01_rb → utt_b01_02` | `post_readback`                 | 可用（須另通過完整覆誦與 armed slot 核對）      |
| `reject`   | `original_case_turn`     | `evt_b01_rb → utt_c12_01` | `post_readback`                 | 可用（DEV-31 技術反例，不改 `VA-C12`）          |
| `pickup`   | `b01_auxiliary_response` | `utt_b01_01`              | `pre_readback`                  | **已登錄**（Kokoro v100，P 11/11、S 8/11）      |
| `dropoff`  | `b01_auxiliary_response` | `utt_b01_01`              | `pre_readback`                  | **已登錄**（Kokoro v68，P 10/11、S 11/11）      |
| `party`    | `b01_auxiliary_response` | `utt_b01_01`              | `pre_readback`                  | **已登錄**（Kokoro v68，P 11/11、S 11/11 全文） |
| `timing`   | `b01_auxiliary_response` | `utt_b01_01`              | `pre_readback`                  | **已登錄**（Kokoro v29，P 11/11、S 11/11 全文） |
| `repeat`   | `b01_auxiliary_response` | `utt_b01_01`              | `pre_readback`                  | **已登錄**（Kokoro v68，P 11/11、S 11/11）      |
| `pardon`   | `b01_auxiliary_response` | `utt_b01_01`              | `pre_readback`                  | **已登錄**（Kokoro v68，P 11/11、S 11/11）      |
| `unclear`  | `b01_auxiliary_response` | `evt_b01_rb → utt_b01_02` | `post_readback`                 | **已登錄**（Kokoro v68，P 11/11、S 11/11）      |
| `route`    | `b01_auxiliary_response` | `utt_b01_01`              | `pre_readback`                  | `missing_branch_audio`（未通過雙 ASR 門檻）     |
| `correct`  | `b01_auxiliary_response` | `evt_b01_rb → utt_b01_02` | `pre_readback`, `post_readback` | `missing_branch_audio`（未通過雙 ASR 門檻）     |
| `entrance` | `unsupported_branch`     | `utt_b01_01`              | `pre_readback`                  | `missing_branch_audio`（無依據，禁止臆造）      |
| `needs`    | `unsupported_branch`     | `utt_b01_01`              | `pre_readback`                  | `missing_branch_audio`（無依據，禁止臆造）      |
| `contact`  | `unsupported_branch`     | `utt_b01_01`              | `pre_readback`                  | `missing_branch_audio`（無依據，禁止臆造）      |
| `affirm`   | `unsupported_branch`     | `utt_b01_01`              | `pre_readback`                  | `missing_branch_audio`（禁止誤觸訂單確認）      |

基線（`.local/voice-closeout-20261226/a1-rate/results.json`，#4807）16 分支中 13 個缺件；本卡合併後 10 個可用（3 原案例 + 7 核准輔助）、6 個維持 `missing_branch_audio`（2 個雙 ASR 未達標 + 4 個明確拒絕）。

## 合成與雙 ASR 2×11 獨立複測結果

合成工具為 sherpa-onnx `2.0.4` 與 `kokoro-multi-lang-v1_1`（壓縮檔 SHA-256 `b78e1ac4…`，`model.onnx` `99db0bc8…`），以 [wav.mjs](../../../fixtures/voice-audio-e2e/wav.mjs) 轉為 `pcmu_8khz_mono_20ms`（160 bytes/packet），再對 `.ulaw` 兩端各加 0–1000 ms（每 100 ms 一格，共 11 格）靜音進行 Paraformer 與 SenseVoice 離線量測。

- 預註冊判準：`criteria.json`（SHA-256 `082c93922e202abf36896bb437610259939b58502330e5d66be3990e67f7c74d`，保留原檔不動）與 `criteria-v2.json`（SHA-256 `889ad4bf2df533966fb589d8cbb6da0db4fa7ce029bd0741b8e959185c7cf1e2`，僅改寫 `route`、`correct` 措辭，門檻完全未放寬）。`loadBookingResponses` 已釘選 `BOOKING_RESPONSE_CRITERIA_SHA256`（逐段核對 `listening.criteria_sha256`）與 `BOOKING_RESPONSE_CRITERIA_V2_SHA256`（核對清單最上層 `criteria_v2_sha256`），並拒絕與主語料 `playbackAssets` 重複的 `utterance_id`。
- 8 字以內短句（`party`、`timing`）要求全文完全相同；較長句要求全部預定必要詞逐字相符，且不接受同音字或多出否定字（`不没别未无免`）。

| 分支      | 核准繁體文字                               | 模式 / 人聲    | 長度 (ms) | WAV SHA-256 | PCMU SHA-256 | Paraformer | SenseVoice |
| --------- | ------------------------------------------ | -------------- | --------: | ----------- | ------------ | ---------: | ---------: |
| `pickup`  | 上車在信義區松壽路二十號。                 | as_written/100 |      3000 | `df0c05d4`  | `9c4937ed`   | 11/11 (11) |   8/11 (8) |
| `dropoff` | 我要去南港軟體園區二期。                   | as_written/68  |      2780 | `32f72c27`  | `f15f60ea`   | 10/11 (10) | 11/11 (11) |
| `party`   | 只有一位乘客。                             | as_written/68  |      1760 | `d8c07a7d`  | `6003f030`   | 11/11 (11) | 11/11 (11) |
| `timing`  | 現在馬上出發。                             | as_written/29  |      2080 | `dbd32e29`  | `01189b2e`   | 11/11 (11) | 11/11 (11) |
| `repeat`  | 請先完整說一次這次的行程資料給我聽。       | as_written/68  |      4060 | `14f2bb20`  | `ecd051a3`   | 11/11 (11) | 11/11 (11) |
| `pardon`  | 不好意思，我剛剛沒聽清楚，麻煩您再說一次。 | as_written/68  |      4860 | `2d453fdc`  | `7d65ec82`   | 11/11 (11) | 11/11 (11) |
| `unclear` | 我還沒確認，請先不要送出，麻煩再說一次。   | as_written/68  |      5320 | `89c11a12`  | `014888e4`   | 11/11 (11) | 11/11 (11) |

括號內為整句完全一致格數。獨立重測程式 `remeasure.py` 直接讀取已提交 `.ulaw`，確認轉碼逐位元組相符且 7 段分數與上表完全一致（`.local/voice-e2e-86-run-001-dev-6/remeasure.json`）。

### 未達標維持缺口（未放寬門檻）

- `route`：v1 原句（50 個 `simplified`、26 個 `as_written` 人聲）與 v2 改寫句（13 次有限掃描）最佳皆達 Paraformer 11/11（v100、v37），但 SenseVoice 為 0/4（將「南港」聽為同音「南崗」）。
- `correct`：v1 原句（8 個 `as_written` 人聲將「不對」聽為「部隊」且「二期一位」連讀誤聽）與 v2 改寫句（7 次有限掃描）最佳達 Paraformer 11/11（v100），但 SenseVoice 為 0/4（將「南港」聽為同音「南崗」）。

兩者皆不寫入 `booking-responses/manifest.json`，`bookingMaterials` 維持回傳 `missing_branch_audio` 與具體 `gap_detail`。

## 驗證指令

```sh
timeout 120 node --unhandled-rejections=strict --test \
  tests/e2e/voice-audio/compose/booking-responses.test.mjs \
  tests/e2e/voice-audio/compose/booking-caller.test.mjs
```

完整證據與去識別紀錄存放於主工作區 `.local/voice-e2e-86-run-001-dev-6/`。
