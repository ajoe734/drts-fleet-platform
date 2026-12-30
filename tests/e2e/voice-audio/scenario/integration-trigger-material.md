# VA-R03 與 VA-R06 三段觸發語音補製與用途驗證

`VCS-INTEGRATION-001-DEV-12` 針對 `VA-R03/main`、`VA-R06/requestFirst` 與 `VA-R06/requestSecond` 三個缺少合格錄音的觸發角色，查回 2026-12-29 的 36 筆既有試驗、核對正式來源與時序語意、在未放寬任何原判準下完成基線重現與 28 筆新配方試製及雙辨識量測，並以正式 `loadTriggers` / `prepare` / `createTriggerRun` / `createCallSource` / `createUaCaller` 契約驗證正反例。

本卡不修改共用登錄表（[`trigger-audio/manifest.json`](./trigger-audio/manifest.json)）、[`audio-triggers.mjs`](./audio-triggers.mjs)、[`trigger-execution.mjs`](./trigger-execution.mjs)、[`speech-eligibility*`](./speech-eligibility.mjs)、[`cases-86.json`](../../../fixtures/voice-customer-service/cases-86.json)、[`synthetic-audio.mjs`](../../../../tools/voice-d2-live-provider/synthetic-audio.mjs) 或任何原服務入口與判準。所有結果一律為 `evidence_kind: "offline_two_recognizers"`、`counts_as_d2_or_d3: false`、`formal_status: "not_run"`，**不構成 D2、D3 或正式案例通過**。

## 原卡與接回位置

| 項目         | 內容                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原卡         | `VCS-INTEGRATION-001`（保留原交付與全部外部驗收，本卡未修改原卡或其候選）                                                                                                                                                                                                                                                                                                                   |
| 獨立交付檔案 | `integration-trigger-material.mjs`、`integration-trigger-material-measure.py`、`integration-trigger-material.test.mjs`、`integration-trigger-material.md`                                                                                                                                                                                                                                   |
| 接回位置     | 候選交還 `VOICE-E2E-86-RUN-001` 統一登錄者（僅 `VA-R06/requestFirst` 為可登錄候選，須先經獨立審查與合併，再依既有流程登錄 `trigger-audio/manifest.json`）與 COMPOSE 共用入口（`audio-triggers.mjs` / `trigger-execution.mjs`）                                                                                                                                                              |
| 不涉入範圍   | `VA-H11`、`VA-C07` / `VA-G08` / `VA-G11` 授權語句、12 段已登錄重製、50 段一般語料缺件、真人／付費／對外模型／外撥／部署                                                                                                                                                                                                                                                                     |
| 實測錄製基準 | `36d34e0b9338b81ab1a496c1c3bf43a2837ed25f`（錄製與量測 28 筆 `.local/.../gemini2/records/` 時之 `origin/dev`）                                                                                                                                                                                                                                                                              |
| 同步交付基準 | `e6a6264020bd473aa62bb5c4537b04d2327eb408`（快轉同步最新 `origin/dev`；重算報告與 `report.json` 零差異，未重新合成全部 28 筆）                                                                                                                                                                                                                                                              |
| 接回增量說明 | 以 `084641` 四檔接回，並合入 `074613` 未涵蓋增量：真實 `ua_caller.py` `load_clip()` 讀回與磁碟篡改非零退出、錯提案 `receipt_committed` 拒絕、`standInAudio` symlink／缺 `.wav`／跨角色重用檢查、單筆 `turn_index`／`after`／`wav_sha256` 驗證、跨案／錯角色局部污染詞檢查、`PRIOR_DEC29_PINS`、`VA-R06/requestSecond` 時間與數字缺漏測試，以及 `measure.py` `MemAvailable >= 4096 MiB` 防護 |
| 執行環境     | 開發 VM 離線執行（CPU、`sherpa-onnx 2.0.4`、`kokoro-multi-lang-v1_1`、`Paraformer`、`SenseVoice`、Node.js `v22.23.2`、Python 3.12）                                                                                                                                                                                                                                                         |

## 正式來源與現行 `prepare()` 狀態

逐段對齊 [`cases-86.json`](../../../fixtures/voice-customer-service/cases-86.json)、[`audio-triggers.mjs`](./audio-triggers.mjs)（`TRIGGER_ROWS`、`triggerText`）、[`synthetic-audio.mjs`](../../../../tools/voice-d2-live-provider/synthetic-audio.mjs) 及既有離線判準（`.local/voice-closeout-20261226/triggers/audio-criteria.json`）：

| 角色鍵                 | 原句（繁體中文）                                                     | 用途與階段                                                  | 播放前提（`after`）        | 現行 `prepare()` |
| ---------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------- | ---------------- |
| `VA-R03/main`          | 請同時幫我查詢預約編號測資一號的狀態，並查詢無障礙計程車的乘車規範。 | 同一句要求查單與查規則兩個工具（`parallel_readonly_tools`） | `[]`（`session_ready` 後） | `clip_missing`   |
| `VA-R06/requestFirst`  | 預約明天上午九點台北車站東三門到松山機場一位。                       | 第一筆預約（`pre_reconnect_first_booking`）                 | `[]`（`session_ready` 後） | `clip_missing`   |
| `VA-R06/requestSecond` | 再訂明天下午三點板橋車站到桃園機場第一航廈一位。                     | 第一筆完成後的第二筆預約（`pre_reconnect_second_booking`）  | `["receipt_committed"]`    | `clip_missing`   |

兩案所有 `probes`（`VA-R03`: `evt_r03_calls`, `evt_r03_returns`；`VA-R06`: `evt_r06_drop`, `evt_r06_rejoin`）皆維持 `not_run`。

## 36 筆既有試驗（2026-12-29）稽核

已由 `integration-trigger-material.mjs` 內 `judgePriorDec29Record()` 全數重判以下受控目錄之 36 筆紀錄（每角色 12 筆）：

- 目錄：`.local/voice-closeout-20261226/dec29/control-and-speech/requests/records/`
- `policy.json`：1,513 bytes，SHA-256 `f3c86143fb67827f198a6b5085149ece722ab117de64f98901c9962904a5fe12`
- `report.json`：6,533 bytes，SHA-256 `5ff2fcedafb257719aec77f0f47c2d6f4ae73fa2ad6c7cb5a952f22ce0cc1645`
- `measure.py`：6,884 bytes，SHA-256 `035d28abb186093660c5baf6f6f0b6b5bc3510957c3ef302e7ae5fe27974e06e`
- `pins.sha256`：269 bytes，SHA-256 `8e592945746538c99edbe4995668e545083c56c8aa85bb966658aac6caa39361`
- 判準檔 `.local/voice-closeout-20261226/triggers/audio-criteria.json`：1,049 bytes，SHA-256 `2fdc9ad3022682ded4486338eb15e5e6618dcb2b1b13d77255ca6fe19e1dc560`
- 覆蓋報告 `.local/voice-e2e-continuation-20261230/report/coverage.md`：3,661 bytes，SHA-256 `5397538c05ac2772d58e0481c839b9b068945d89a9c20e773150dbcf2ce22b81`

重判結果：**36 筆中 0 筆合格**（全數提前停止於 Paraformer，SenseVoice 皆為 0 位置）：

| 角色鍵                 | 筆數 | 合格 | 主要拒絕原因（重判累計位置數）                                                                                                                                                               |
| ---------------------- | ---: | ---: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VA-R03/main`          |   12 |    0 | `homophone:计程车` (48), `order_id_missing` (25), `homophone:测资` (21), `homophone:预约` (8), `term_missing` (5), `homophone:一号` (4), `homophone:编号` (3), `homophone:乘车` (2)          |
| `VA-R06/requestFirst`  |   12 |    0 | `homophone:松山` (48), `number_missing` (16), `homophone:一位` (9), `term_missing` (7), `homophone:车站` (5)（註：`tones-2-v68` 有 1 格 Paraformer 聽對 `松山机场`）                         |
| `VA-R06/requestSecond` |   12 |    0 | `homophone:再订` (48), `homophone:板桥` (20), `term_missing` (20), `time_boundary_corrupted` (20), `number_missing` (18), `homophone:一位` (11), `homophone:桃园` (10), `homophone:航厦` (7) |

註：另查先前被中斷的 `Gemini` 執行曾於 `.local/vcs-integration-001-dev-12/20261230/records/` 留下部分紀錄；本輪不覆寫或刪除該目錄，將所有新實測獨立寫入 `.local/vcs-integration-001-dev-12/20261230/gemini2/`。

## 判準與新配方設計

嚴格沿用既有離線雙引擎判準，未更動模型、門檻或同音規則：

- **辨識器**：`Paraformer`（`model_sha256: 3ef6c193...`、`tokens_sha256: 4b2d964e...`）與 `SenseVoice`（`model_sha256: c71f0ce0...`、`tokens_sha256: f449eb28...`，`language=zh use_itn=false`）。
- **量測位置與門檻**：前後各補 `0..1000 ms`（每 `100 ms` 一格，共 11 格），**兩套引擎各自至少 8/11**。
- **必要詞順序與邊界**：依序比對凍結必要詞；嚴禁同音字替換、否定字增減（`不沒別未無免`）、數字／時間邊界污染（如 `上午九點` → `上午九點半`、`板橋` → `半橋` 觸發 `下午三點半`、`測資一號` → `測資二號`/`之1`、`一位` → `十一位`）、錯角色／錯案／工具事件唸白。
- **合成配方原則**：僅調整簡體字形、標點停頓與沿用 Kokoro 既有 `lexicon-zh.txt` 音素＋逗點韻律符號 `,`（`tokens.txt` id 3）的詞典項目；`describeTriggerAttempt()` 強制斷言去標點並轉簡體後與原句逐字相同，不改詞彙或語意。

| 角色鍵                 | 採用／最佳配方                                  | 詞典內容（僅既有音素與 `,` 韻律符號）                                                            | 合成輸入文字                                                           |
| ---------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `VA-R03/main`          | `lex-r03-taxipre`（v3, take 2）                 | `r03-taxi-pre.txt`：`计程车 , ㄐ ㄧ 4 ㄔ ㄥ 2 ㄔ ㄜ 1`                                           | `请同时帮我查询预约编号测资一号的状态，并查询无障碍计程车的乘车规范。` |
| `VA-R06/requestFirst`  | `lex-r06-first-songtones-p2`（v68, take 1）     | `r06-first-song-tones.txt`：`九点 ㄐ 又 2 ㄉ 言 3` / `一位 ㄧ 2 为 4` / `松山 ㄙ 中 1 , ㄕ ㄢ 1` | `预约明天上午九点，台北车站，东三门，到松山机场，一位。`               |
| `VA-R06/requestSecond` | `lex-r06-second-zaiding-hangsha`（v98, take 2） | `r06-second-zaiding-hangsha.txt`：`再订 ㄗ ㄞ 4 , ㄉ 应 4 ,` / `航厦 , ㄏ ㄤ 2 ㄕ ㄚ 4 ,`        | `再订明天下午三点，板桥车站到桃园机场，第一，航厦，一位。`             |

## 實測結果總覽（28 筆新試驗）

機讀報告：`.local/vcs-integration-001-dev-12/20261230/gemini2/report.json`  
摘要：`{"roles":3,"candidate_eligible":1,"gap":2,"attempts":28,"prior_dec29_attempts":36,"prior_dec29_eligible":0}`

### 各角色結論

1. **`VA-R06/requestFirst` — `candidate_eligible`（可登錄候選，未寫入共用清單）**
   - 基線（`as-written`, v68）：Paraformer **0/11**、SenseVoice **0/11**（漏「午」變「上九点」、「松山」→「嵩山」、「一位」→「一为／e为／意位」）。
   - 新候選（`lex-r06-first-songtones-p2`, v68, take 1）：**Paraformer 9/11、SenseVoice 9/11**（`松山機場` 11/11、`上午九點` 11/11、`台北車站東三門` 11/11、`預約` 11/11、`明天` 11/11；`一位` 9/11 兩引擎皆同）。
   - **透明備註**：非凍結必要詞「到」在 Paraformer 有 5/11 格、SenseVoice 有 9/11 格被辨識為同音字「道」（「道松山机场」）。未放寬或變更原凍結必要詞 `["預約","明天","上午九點","台北車站東三門","松山機場","一位"]`；後續登錄者與正式 D2 應一併審閱。
2. **`VA-R03/main` — `gap`（經實測拒收）**
   - 基線（`as-written`, v68）：Paraformer **0/11**、SenseVoice **0/11**（「册字／册资」「域约」「继承车／计乘车」）。
   - 最佳新試製（`lex-r03-taxipre`, v3, take 2）：**SenseVoice 8/11 完全一致**（`無障礙計程車` 9/11、`測資一號` 10/11，其餘必要詞 11/11），但 **Paraformer 0/11**（6/7 必要詞 11/11，僅 `計程車 → 繼承車` 同音錯 11/11）。因未達雙引擎各 ≥ 8/11，**維持拒收**。
3. **`VA-R06/requestSecond` — `gap`（經實測拒收）**
   - 基線（`as-written`, v68）：Paraformer **0/11**、SenseVoice **0/11**（「再定／在定」「桃源」「第一行煞／第一航煞」「一位」同音）。
   - 最佳新試製（`lex-r06-second-zaiding-hangsha`, v98, take 2）：Paraformer 5/6 必要詞 11/11（含 `桃園機場第一航廈` 11/11、`一位` 11/11），但 **Paraformer 0/11**（僅 `再訂 → 再定` 11/11），**SenseVoice 0/11**（`再訂 → 再定／在定` 11/11 且 `桃園 → 桃源` 11/11）。`訂 → 定` 問題與既有 `speech-eligibility.md` 對 `utt_c12_01`、`utt_c03_02` 全部 100 個人聲的觀察一致。**維持拒收**。

### 完整 28 筆紀錄對照

| `attempt_id`                                                | 角色鍵                 | 配方                             | 人聲 | Paraformer | SenseVoice | 判定         | 主要原因                                                                                                               |
| ----------------------------------------------------------- | ---------------------- | -------------------------------- | ---: | ---------: | ---------: | ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `VA-R03-main.as-written.v68.1`                              | `VA-R03/main`          | `as-written`                     |   68 |       0/11 |       0/11 | gap          | P: homophone:测资, homophone:计程车, homophone:预约, order_id_missing, term_missing; S: order_id_missing, term_missing |
| `VA-R03-main.lex-r03-taxipre.v3.1`                          | `VA-R03/main`          | `lex-r03-taxipre`                |    3 |        0/4 |        0/0 | gap          | P: homophone:计程车                                                                                                    |
| `VA-R03-main.lex-r03-taxipre.v3.2`                          | `VA-R03/main`          | `lex-r03-taxipre`                |    3 |       0/11 |       8/11 | gap          | P: homophone:计程车; S: homophone:测资, order_id_missing, term_missing                                                 |
| `VA-R03-main.lex-r03-taxipre.v68.1`                         | `VA-R03/main`          | `lex-r03-taxipre`                |   68 |        0/4 |        0/0 | gap          | P: homophone:计程车, homophone:预约                                                                                    |
| `VA-R03-main.lex-r03-taxipre.v78.1`                         | `VA-R03/main`          | `lex-r03-taxipre`                |   78 |        0/4 |        0/0 | gap          | P: homophone:计程车, homophone:预约                                                                                    |
| `VA-R03-main.lex-r03-taxipre.v90.1`                         | `VA-R03/main`          | `lex-r03-taxipre`                |   90 |        0/4 |        0/0 | gap          | P: homophone:计程车, homophone:预约                                                                                    |
| `VA-R03-main.lex-r03-taxipre.v93.1`                         | `VA-R03/main`          | `lex-r03-taxipre`                |   93 |        0/4 |        0/0 | gap          | P: homophone:测资, homophone:编号, homophone:计程车, order_id_missing                                                  |
| `VA-R03-main.pause-2.v3.1`                                  | `VA-R03/main`          | `pause-2`                        |    3 |        0/4 |        0/0 | gap          | P: homophone:测资, homophone:计程车, order_id_missing                                                                  |
| `VA-R03-main.pause-2.v68.1`                                 | `VA-R03/main`          | `pause-2`                        |   68 |        0/4 |        0/0 | gap          | P: homophone:一号, homophone:测资, homophone:计程车, order_id_missing                                                  |
| `VA-R03-main.pause-2.v78.1`                                 | `VA-R03/main`          | `pause-2`                        |   78 |        0/4 |        0/0 | gap          | P: homophone:计程车                                                                                                    |
| `VA-R06-requestFirst.as-written.v68.1`                      | `VA-R06/requestFirst`  | `as-written`                     |   68 |       0/11 |       0/11 | gap          | P/S: homophone:一位, homophone:松山, number_missing, term_missing                                                      |
| `VA-R06-requestFirst.lex-r06-first-songtones-p2.v3.1`       | `VA-R06/requestFirst`  | `lex-r06-first-songtones-p2`     |    3 |      11/11 |        0/4 | gap          | S: homophone:松山                                                                                                      |
| `VA-R06-requestFirst.lex-r06-first-songtones-p2.v3.2`       | `VA-R06/requestFirst`  | `lex-r06-first-songtones-p2`     |    3 |      11/11 |        2/6 | gap          | S: homophone:松山                                                                                                      |
| `VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1`      | `VA-R06/requestFirst`  | `lex-r06-first-songtones-p2`     |   68 |       9/11 |       9/11 | **eligible** | P/S: homophone:一位, number_missing（2/11 格）                                                                         |
| `VA-R06-requestFirst.lex-r06-first-songtones-p2.v78.1`      | `VA-R06/requestFirst`  | `lex-r06-first-songtones-p2`     |   78 |      11/11 |        4/8 | gap          | S: homophone:一位, number_missing                                                                                      |
| `VA-R06-requestFirst.pause-2.v3.1`                          | `VA-R06/requestFirst`  | `pause-2`                        |    3 |      10/11 |        0/4 | gap          | P: term_missing; S: homophone:松山                                                                                     |
| `VA-R06-requestFirst.pause-2.v3.2`                          | `VA-R06/requestFirst`  | `pause-2`                        |    3 |       9/11 |        0/4 | gap          | P: homophone:松山, term_missing; S: homophone:松山                                                                     |
| `VA-R06-requestFirst.pause-2.v68.1`                         | `VA-R06/requestFirst`  | `pause-2`                        |   68 |        0/4 |        0/0 | gap          | P: homophone:一位, homophone:松山, number_missing                                                                      |
| `VA-R06-requestFirst.pause-2.v93.1`                         | `VA-R06/requestFirst`  | `pause-2`                        |   93 |        0/4 |        0/0 | gap          | P: homophone:松山, number_missing, term_missing                                                                        |
| `VA-R06-requestSecond.as-written.v68.1`                     | `VA-R06/requestSecond` | `as-written`                     |   68 |       0/11 |       0/11 | gap          | P: homophone:一位, homophone:再订, homophone:航厦, number_missing, term_missing; S: 另含 homophone:桃园                |
| `VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v29.1` | `VA-R06/requestSecond` | `lex-r06-second-zaiding-hangsha` |   29 |        0/4 |        0/0 | gap          | P: homophone:一位, homophone:再订, homophone:板桥, number_missing, term_missing, time_boundary_corrupted               |
| `VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v3.1`  | `VA-R06/requestSecond` | `lex-r06-second-zaiding-hangsha` |    3 |        0/4 |        0/0 | gap          | P: homophone:再订, term_missing                                                                                        |
| `VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v68.1` | `VA-R06/requestSecond` | `lex-r06-second-zaiding-hangsha` |   68 |        0/4 |        0/0 | gap          | P: homophone:再订                                                                                                      |
| `VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v78.1` | `VA-R06/requestSecond` | `lex-r06-second-zaiding-hangsha` |   78 |        0/4 |        0/0 | gap          | P: homophone:一位, homophone:再订, homophone:板桥, number_missing, term_missing, time_boundary_corrupted               |
| `VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v98.1` | `VA-R06/requestSecond` | `lex-r06-second-zaiding-hangsha` |   98 |        0/4 |        0/0 | gap          | P: homophone:再订                                                                                                      |
| `VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v98.2` | `VA-R06/requestSecond` | `lex-r06-second-zaiding-hangsha` |   98 |       0/11 |       0/11 | gap          | P: homophone:再订; S: homophone:再订, homophone:桃园                                                                   |
| `VA-R06-requestSecond.pause-1.v68.1`                        | `VA-R06/requestSecond` | `pause-1`                        |   68 |        0/4 |        0/0 | gap          | P: homophone:再订                                                                                                      |
| `VA-R06-requestSecond.pause-1.v98.1`                        | `VA-R06/requestSecond` | `pause-1`                        |   98 |        0/4 |        0/0 | gap          | P: homophone:再订                                                                                                      |

## 受控原件與雜湊索引

所有原件存放於主工作區（不入版控）：`/home/lupin/workspace/drts-fleet-platform/.local/vcs-integration-001-dev-12/20261230/gemini2/records/`。Kokoro 每次合成具有隨機性，故原 WAV 檔為唯一重播原件；所有 6 對完整量測原件皆已由獨立行程 `--replay` 重新轉碼 PCMU 並逐格比對 22 個辨識文字（結果存於 `.../gemini2/replay.log`，完整校驗碼存於 `.../gemini2/checksums.sha256`）。

| `attempt_id`                                                | 角色鍵                 | 配方                             | 人聲 | WAV bytes | PCMU bytes | 包數 | WAV SHA-256                                                        | PCMU SHA-256                                                       | 重播 |
| ----------------------------------------------------------- | ---------------------- | -------------------------------- | ---: | --------: | ---------: | ---: | ------------------------------------------------------------------ | ------------------------------------------------------------------ | ---- |
| `VA-R03-main.as-written.v68.1`                              | `VA-R03/main`          | `as-written`                     |   68 |    358474 |      59840 |  374 | `dd5afda43ad9144f627c6ffede1206616b112bc19c923aeff82cbeecd795bcf1` | `04302bd2601965fcab84f4a6bc51123dd0f1b06cf0febd58358e33513d6b5f7b` | same |
| `VA-R03-main.lex-r03-taxipre.v3.2`                          | `VA-R03/main`          | `lex-r03-taxipre`                |    3 |    338046 |      56480 |  353 | `0168242e3a44438f1c6d817884f617a3154f85089bf15f2ca0c43adc851a50df` | `03c46db9ef96677f058db820374dcc00c776646fb243d2483e45ac8edda241bb` | same |
| `VA-R06-requestFirst.as-written.v68.1`                      | `VA-R06/requestFirst`  | `as-written`                     |   68 |    242702 |      40480 |  253 | `3179660188396e7e91d138c8c70a869c51cc6ee8faabb0756cd42b75b010530a` | `1565dcccbb60e23ac969f68b34a70d0e3136f273ca220825ea388f030f9bd500` | same |
| `VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1`      | `VA-R06/requestFirst`  | `lex-r06-first-songtones-p2`     |   68 |    333546 |      55680 |  348 | `48c9cc462d4c8843cd85ef072beef445b584062acec68e2edbb4dfbde907410e` | `ff0bfa3657297fed69415f7c3ae16ee9ee18e02d3df67c6dd447bc9b90f1975c` | same |
| `VA-R06-requestSecond.as-written.v68.1`                     | `VA-R06/requestSecond` | `as-written`                     |   68 |    252642 |      42240 |  264 | `79153bb4f14dc1a71a1a4a84e82e6388bb445d2e880da9f2272bd203c57a2c0f` | `3af7330c7d29e812c39a2d41e631d206cca054302d1409ce68bd5a22f47bd079` | same |
| `VA-R06-requestSecond.lex-r06-second-zaiding-hangsha.v98.2` | `VA-R06/requestSecond` | `lex-r06-second-zaiding-hangsha` |   98 |    334046 |      55680 |  348 | `d722e9fa7c57a3e47897599927d7e4c42a68951db6b754362a61dade43701eea` | `afb77fe42066834b87c0773577e828417180cc185b47c22cd0214aeb1fb16ddc` | same |

## 重跑方式

離線測試（只需要 Node.js，CI 零跳過、不讀 `.local/`、不需要模型）：

```bash
timeout 60s node --unhandled-rejections=strict --test --test-reporter=spec tests/e2e/voice-audio/scenario/integration-trigger-material.test.mjs
timeout 480s node --unhandled-rejections=strict --test --test-concurrency=4 tests/e2e/voice-audio/scenario/*.test.mjs
timeout 15s node --check tests/e2e/voice-audio/scenario/integration-trigger-material.mjs
timeout 15s node --check tests/e2e/voice-audio/scenario/integration-trigger-material.test.mjs
timeout 15s python3 -m py_compile tests/e2e/voice-audio/scenario/integration-trigger-material-measure.py
timeout 120s node_modules/.bin/eslint tests/e2e/voice-audio/scenario/integration-trigger-material.mjs tests/e2e/voice-audio/scenario/integration-trigger-material.test.mjs --max-warnings=0
timeout 30s node_modules/.bin/prettier --check tests/e2e/voice-audio/scenario/integration-trigger-material.mjs tests/e2e/voice-audio/scenario/integration-trigger-material.test.mjs tests/e2e/voice-audio/scenario/integration-trigger-material.md
```

離線合成、重播與報告產生（需本機快取之固定版工具與模型；磁碟餘量須 ≥ 20 GiB）：

```bash
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1 VECLIB_MAXIMUM_THREADS=1 RAYON_NUM_THREADS=1
PY=/home/lupin/.cache/drts-voice-001/venv/bin/python
BASE=/home/lupin/workspace/drts-fleet-platform/.local/vcs-integration-001-dev-12/20261230/gemini2

# 獨立重播
timeout -k 10s 300s nice -n 5 "$PY" -B -u tests/e2e/voice-audio/scenario/integration-trigger-material-measure.py \
  --replay \
  --cli /tmp/voice-dev10-tools/cli/sherpa-onnx-v2.0.4-linux-x64-shared \
  --wheel /tmp/voice-dev10-tools/wheel.whl \
  --paraformer /home/lupin/workspace/drts-fleet-platform/.local/voice-closeout-20261226/coverage/cache/paraformer \
  --kokoro /home/lupin/.cache/drts-voice-001/kokoro-multi-lang-v1_1 \
  --sense-voice /home/lupin/.cache/drts-voice-001/sense-voice \
  "$BASE/records/VA-R06-requestFirst.lex-r06-first-songtones-p2.v68.1.json"

# 產出報告（含 36 筆 Dec 29 重判）
timeout 30s node tests/e2e/voice-audio/scenario/integration-trigger-material.mjs \
  --records "$BASE/records" \
  --prior /home/lupin/workspace/drts-fleet-platform/.local/voice-closeout-20261226/dec29/control-and-speech/requests/records \
  --out "$BASE/report.json"
```

## 驗收對照（§0.7）

| Finding／驗收項                                       | 原始碼依據與修改位置                                                                                                                                                | 舊版重現 → 修正版結果                                                                                                                                                                                    | 命令、退出碼、執行版本與證據位置                                                                                                                                                                              | 未驗項與具體限制                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 對回兩案三個觸發角色與 36 筆既有試驗，拒收錯置與冒用  | `integration-trigger-material.mjs`（`INTEGRATION_TRIGGER_ROLES`, `PRIOR_DEC29_PINS`, `FORBIDDEN_CONTAMINATION`, `judgePriorDec29Record`, `validateRoleAssignment`） | 現行 `prepare()` 報 3 角色 `clip_missing`；36 筆 Dec 29 全拒收 → 錯置 R06 兩輪、R03 冒用、局部跨案／錯角色詞、單筆缺 `after`/`turn_index`/錯 `wav_sha256`、借用共用／語料音訊、重複 PCMU、篡改雜湊皆拒絕 | 專項測試 `12/12 pass, 0 fail, 0 skip`（exit 0）；`integration-trigger-material.mjs` 重算與 `report.json` `diff -u` 零差異（exit 0）；Node v22.23.2 / `e6a6264020`                                             | 僅離線契約與替身 UA 觀察器；無真 SIP 或 provider                        |
| 原素材與新候選逐段雙辨識對照、重製與重播              | `integration-trigger-material-measure.py`（含 `MemAvailable >= 4096 MiB` 防護）、`integration-trigger-material.mjs`                                                 | 基線 3 段皆 0/11 → 28 筆新試驗：`R06/requestFirst` **9/11 & 9/11（eligible）**；`R03/main` **0/11 & 8/11（gap）**；`R06/requestSecond` **0/11 & 0/11（gap）**；6 對 WAV/PCMU 原 `--replay` 全 `same`     | `.../gemini2/records/`、`report.json`、`replay.log`、`checksums.sha256`（`sha256sum -c` 全 OK）；新版 `measure.py --replay` 單筆抽驗 `R06/requestFirst` 回 `same`（51s, exit 0）；固定 `sherpa-onnx 2.0.4`    | `R03/main` 與 `R06/requestSecond` 仍為缺口；非 D2/D3                    |
| 隔離 `prepare()` 與實際讀回、完整離線回歸零跳過、交付 | `integration-trigger-material.test.mjs`（真實 `ua_caller.py` `load_clip()`、磁碟篡改、錯提案 `receipt_committed`、`standInAudio` 拒收、固定 22 格實測）             | 無獨立驗證 → `VA-R03` 正例讀回、`VA-R06` 嚴格時序與錯提案／重連後禁重開新單、僅 `requestFirst` 合格仍拒撥、磁碟單 byte 篡改與 symlink 拒收；完整回歸 **686/686 pass, 0 fail, 0 skip**                    | `.local/vcs-integration-001-dev-12/20261230/gemini-scenario-regression.log`（`tests 686`, `suites 3`, `pass 686`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `194088.38 ms`, exit 0）；靜態檢查全 exit 0 | 獨立審查（`Claude2`）、CI、合併 `dev` 與 `86-RUN` 登錄待 handoff 後追蹤 |
