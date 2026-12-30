# 人工接手與回撥 5 段來電語音補製與來源重驗（VCS-TELEPHONY-001-DEV-12）

本交付對應母卡 `VCS-TELEPHONY-001`（延續 #3885、#4072），只涵蓋從 `origin/dev`（基版 `36d34e0b9338b81ab1a496c1c3bf43a2837ed25f`）與 `7f4598c1eb677f72175f2704894574b3c2584059` 清冊重算後，人工接手與回撥尚缺的 5 段來電語音：`utt_h01_02`、`utt_h02_01`、`utt_h10_01`、`utt_h10_02`、`utt_h12_01`。

**權責與邊界**

- 原卡 `VCS-TELEPHONY-001` 保留 `frozen_release_candidate_identity`、`telephony_real_environment_evidence`、`assigned_cases_passed_on_f` 及外部驗收（D3 真人／實體電話線路／個別付費核准）。
- 本卡**不修改**共用 `manifest.json`、`sources.mjs`、`cases-86.json`、`execution.md`、`audio-triggers.*`、入口或正式服務，也**不重做** `VOICE-E2E-86-RUN-001-DEV-13/14/16/17` 已派的 6 段（`utt_b05_01`、`utt_b05_02`、`utt_g03_01`、`utt_c06_01`、`utt_b06_02`、`utt_c10_01`）。
- 本卡**不另建**案例或素材登錄系統，直接讀取正式 `cases-86.json`、`sources.mjs`、`manifest.json`、`audio-triggers.mjs` 與 `speech-eligibility-criteria.json`。
- 所有結果均為開發 VM 離線合成篩選（無外撥、無付費、無雲端模型、無真人聲音、無部署），**`counts_as_d2_or_d3: false`、`formal_call_pass: false`**；未登錄進 `manifest.json` 前一律 `ready: false`。

## 檔案與用途

| 檔案                                                                             | 用途                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`telephony-caller-material.mjs`](./telephony-caller-material.mjs)               | 5 段來源交叉核對、雙辨識判定（原 8/11 門檻、嚴格否定／動作語意／舞台註記／封閉語境槽位／同音／順序／時間／全形與進位逐碼門號／錯案／錯角色／跨場／全組 H11 觸發禁重用／`ttsSeeds` 與 `calibrationSeeds` 歸屬攔截）、完整保留 WAV/PCMU 雙檔重驗、單筆綁定之交接報表與 CLI |
| [`telephony-caller-material-measure.py`](./telephony-caller-material-measure.py) | 固定版本 Kokoro v1.1 + `sherpa-onnx 2.0.4` 離線合成、WAV→PCMU 轉碼與 Paraformer / SenseVoice 原始辨識記錄（不下判定）及核對既有 WAV + `.ulaw` 雙檔的獨立 `--replay` 重播                                                                                                 |
| [`telephony-caller-material.test.mjs`](./telephony-caller-material.test.mjs)     | 純 Node 離線正反例與實測逐格回歸測試（19 項，無需模型，CI 直接執行）                                                                                                                                                                                                     |
| [`telephony-caller-material.md`](./telephony-caller-material.md)                 | 本份來源對照、調音依據、量測結果、拒收依據、語料 writer 交接與 §0.7 驗收表                                                                                                                                                                                               |

## 5 段來源對照與前輪比對（vs `7f4598c1eb`）

參考基線來源（僅引用路徑、大小與 SHA-256，未複製大型原檔）：

- `.local/voice-e2e-continuation-20261230/report/latest-inventory.json`（61,867 bytes，`4664e8418cf002b2e7dc0d60fa75a7af15956f4344e2dbe14ac5543349110e8d`）
- `.local/voice-e2e-continuation-20261230/report/by-owner.json`（19,852 bytes，`098716fe81947c56c940600f31913edc193772beaaee8d8f0a610d15d3474e6d`）
- `.local/voice-e2e-continuation-20261230/report/coverage.json`（27,179 bytes，`a2384b7df26bc422c8dcd8eff635c5ef554509b7a95cb2a37e7a63b9a6bdd0c3`）
- `.local/voice-closeout-20261226/dec29/control-and-speech/source-check/records/utt_h10_01.callback_original.v90.after_object.json`（5,213 bytes，`98af1470e8d25141a3070530bd415d1c4851a11fd585cb741b8585e13ba7a858`，DEV-47 H11 專用觸發錄音）

實測基線 SHA-256 與 `7f4598c1eb` 一致：

- `cases-86.json`：`2001833b94e5261a6da3b3fdd8682c2d21356dee948f71dc9ebbb940d2664ec5`
- `manifest.json`：`b99aecc85b73d85b7ecca69704981e3ef196d611e1662582e38e58d47910ea9a`（5 段登錄數均為 `0`）

| 輪次         | 案例／步驟   | 語言分層                         | 場次槽位                                     | 前輪狀態／原因碼                                   | 本輪嘗試數 | 本輪狀態                                                                | `ready`           |
| ------------ | ------------ | -------------------------------- | -------------------------------------------- | -------------------------------------------------- | ---------: | ----------------------------------------------------------------------- | ----------------- |
| `utt_h01_02` | `VA-H01` / 2 | `code_switched_intra_sentential` | `va_h01_sample_b_taiwanese`                  | 原因 5（台語混語夾註記，0 試）                     |  0（拒合） | `blocked_dialect_and_unverified_annotation`                             | `false`           |
| `utt_h02_01` | `VA-H02` / 1 | `cmn_tw_mandarin`                | `va_h02_assistant_judgment`                  | 原因 8（DEV-3 11 聲線全敗 `保全→宝泉`）            |         12 | `candidate_eligible`（`utt_h02_01.slow-1.15.v90.1`）                    | `false`（未登錄） |
| `utt_h10_01` | `VA-H10` / 1 | `cmn_tw_mandarin`                | `va_h10_subcase_a_callback_original_ani`     | 原因 4（dec29 8 試；另 1 簡體停頓版僅供 H11 觸發） |         22 | `gap`（最佳 `utt_h10_01.registered.v93.4` 完整雙辨識 PA 6/11、SV 6/11） | `false`           |
| `utt_h10_02` | `VA-H10` / 2 | `cmn_tw_mandarin`                | `va_h10_subcase_b_callback_alternate_number` | 原因 2（無單一台詞，0 試）                         |  2（診斷） | `blocked_multi_stage_unregistered_and_session_split`                    | `false`           |
| `utt_h12_01` | `VA-H12` / 1 | `cmn_tw_mandarin`                | `va_h12_subcase_a_pending_order_handoff`     | 原因 1（僅測試指示，0 試）                         |  0（拒合） | `blocked_instruction_only_no_caller_script`                             | `false`           |

前次交付 `VCS-TELEPHONY-001-DEV-11`（`e665118057`）處理 PBX 掛斷後 CRM 狀態；本輪依 `latest-inventory.json` 完成其餘 5 段來電語音之來源核對、實際重製與拒收驗證。

## 調音依據、量測結果與獨立重播

全部條件在量測前先寫定於 `telephony-caller-material.mjs`，沿用既有 `speech-eligibility-criteria.json` 之 11 位置（前後各加 0–1000 ms 每 100 ms 一格）、雙辨識器（Paraformer、SenseVoice，各 ≥ 8/11）及固定模型／規則檔雜湊，未放寬門檻。

### `utt_h02_01`（`VA-H02`）：已取得 10/11 + 10/11 可重播候選

- **舊失敗原因**：DEV-3 以預設語速測試 11 個人聲，`v100/52/63/37` 在 SenseVoice 達 9–11/11，但在 Paraformer 皆因「保全」誤寫成「宝泉」而止步 0/4。
- **本輪改進與調音**：Batch 1 先測 `v100/52/63/37/68/78/90/93` 搭配語速與停頓配方；發現 `utt_h02_01.slow-1.3.v90.1`（`--kokoro-length-scale=1.3`）在 Paraformer **6/6 格全部正確寫出「保全」「行李箱」「僵持」**，僅因語速過慢把句尾拖成多餘否定字「不」（`僵持不怎么办也`，觸發 `negation_added` 拒收 4 格）。據此在 Batch 2 收斂至 `v90` 略快語速 `slow-1.15`（`--kokoro-length-scale=1.15`），首試即通過。
- **採納候選**（尚未登錄 `manifest.json`，故仍 `ready: false`）：
  - `attempt_id`：`utt_h02_01.slow-1.15.v90.1`
  - 原句：`剛才司機在醫院門口跟保全發生爭執而且我行李箱輪子被夾壞，現在雙方還在現場僵持，怎麼辦？`（SHA-256 `2015b7574fe9e77501b41290e90d15b355a1ec03eb3fc3778cf33205c3ab9090`）
  - 配方：`slow-1.15`、`sid=90`、`sherpa-onnx 2.0.4 with kokoro-multi-lang-v1_1`
  - 完整命令：`sherpa-onnx-offline-tts --kokoro-model=model.onnx --kokoro-voices=voices.bin --kokoro-tokens=tokens.txt --kokoro-data-dir=espeak-ng-data --kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt --kokoro-length-scale=1.15 --num-threads=1 --sid=90 --output-filename=<output.wav> <script>`
  - WAV：`.local/vcs-telephony-001-dev-12/records/utt_h02_01.slow-1.15.v90.1.wav`（561,200 bytes，SHA-256 `8b4939fb674c90400a8e246ad101d221f848d34619c8a2563995dd9f4326dcfb`）
  - PCMU：`.local/vcs-telephony-001-dev-12/records/utt_h02_01.slow-1.15.v90.1.ulaw`（93,600 bytes，SHA-256 `888d5b57d4036a6e3b4ed4da889e9c16ec6acf34dda65f4ef52a081fafc76666`）
  - 雙辨識分數：**Paraformer 10/11**（exact 0/11，多語助詞「呀」；500 ms 格誤寫 `行立箱` 觸發 `homophone:行李箱`）、**SenseVoice 10/11**（exact 2/11，0/100 ms 全字相符；800 ms 格誤寫 `行立箱` 觸發 `homophone:行李箱`）。8 項必要詞全數符合、無 `保全` 誤聽、無新增／遺漏否定字。
  - 獨立重播（`replay.log`）：`utt_h02_01.slow-1.15.v90.1 same`（新 Python 程序重新驗證雜湊、重轉 PCMU 並逐格比對 22 格文字一致）。

### `utt_h10_01`（`VA-H10` 子案 A）與 DEV-47 H11 觸發錄音隔離

- **與 DEV-47 H11 觸發來源比對**：
  - `audio-triggers.mjs` 顯示 `VA-H11 / requestCallback` 透過 `case_text` 引用 `VA-H10 / utt_h10_01` 之核准文字；但 DEV-47 既有錄音 `utt_h10_01.callback_original.v90.after_object`（WAV `c595318c514c273a8b0ffa99102803fc652eb57e5f8b776720dd64a469255ce7`、PCMU `fe5cfd0cfd60823c9ae74ac86fad36c812ff87fff5433276c7f1b7ccaa2d3908`、`input_sha256` `c3904a71053fe5f9955330a35bc172ce8e9860b70aa1772bbc3ff86d3972e7aa`）係改用簡體並在「回撥我」後插入額外逗點停頓，**僅限 `H11_trigger_only` 用途**。
  - `telephony-caller-material.mjs` 已硬性封鎖上述三個雜湊，提交至 `VA-H10 / utt_h10_01` 一律拋出 `h11_trigger_reuse_forbidden`。
- **本輪重製結果**（全程使用 `sources.mjs` 正式繁體核准區間 `[12, 36)`：`沒關係，那你們下午兩點到四點回撥我這支電話就好。`，SHA-256 `8ffb1eacedfa7f62f613d357c2a6bddbb50311112b556cd26842c22e1301038d`）：
  - 共測 22 次（含 21 筆早停篩選與 1 筆獨立 `--full --keep-audio` 完整雙辨識；涵蓋 `v93/v90/v68/v78/v52/v100/v29/v37/v63/v44` 與 `registered/slow-1.05/slow-1.1/slow-1.2/slow-1.3/fast-0.9/fast-0.8/pause-1`，合計 117 格）。
  - **可重播完整雙辨識證據**（`utt_h10_01.registered.v93.4`，`--full --keep-audio`，`source_commit=c4107e74da2569029ade4746036358f913601b6f`）：
    - 配方：`registered`、`sid=93`、`take=4`、`sherpa-onnx 2.0.4 with kokoro-multi-lang-v1_1`
    - 完整命令：`sherpa-onnx-offline-tts --kokoro-model=model.onnx --kokoro-voices=voices.bin --kokoro-tokens=tokens.txt --kokoro-data-dir=espeak-ng-data --kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt --num-threads=1 --sid=93 --output-filename=<output.wav> <script>`
    - WAV：`.local/vcs-telephony-001-dev-12/records/utt_h10_01.registered.v93.4.wav`（296,780 bytes，SHA-256 `1f33915c0461e4625919309e39af826f9be2d1dfc14597dba174c16bc5bd634d`）
    - PCMU：`.local/vcs-telephony-001-dev-12/records/utt_h10_01.registered.v93.4.ulaw`（49,600 bytes，SHA-256 `0ea078270c7ec6dba304da477644fa948e13b40acb153f744e825a5cda971574`）
    - JSON：`.local/vcs-telephony-001-dev-12/records/utt_h10_01.registered.v93.4.json`（4,165 bytes，SHA-256 `9ba645d62ad9ca848ac941c99dba887722d8e466c631d7ec368659d7c88a3f29`，`criterion_sha256=d069d1d9c9fe686374e8f18e068d9b5ea178665e593cb2dfc9e9234bea88d224`）
    - 雙辨識分數：**Paraformer 6/11**（exact 4/11，5 格 `这只` 觸發 `homophone:這支`）、**SenseVoice 6/11**（exact 6/11，5 格 `这只` 觸發 `homophone:這支`）。`下午兩點到四點` 11/11、`回撥` 11/11、`這支電話` 6/11。
    - 獨立重播（`replay.log`、`replay-zhtw.log`）：`C.UTF-8` 與 `zh_TW.UTF-8` 皆回報 `utt_h10_01.registered.v93.4 same`（`eligible=false`、`adoptable=false`、`ready=false`）。
  - 既有早停篩選紀錄（21 筆，最佳 `utt_h10_01.registered.v93.3` PA 5/9、SV 0/0）原封保留作為篩選證據。
  - 總計失敗原因：`homophone:這支`（92 格）、`homophone:回撥`（8 格）。誠實維持 `gap`（`ready: false`），不借用 DEV-47 H11 觸發錄音。

### `utt_h10_02`（`VA-H10` 子案 B）診斷試測與場次拆分

- 非診斷合成與候選登錄一律拒絕：`multi_stage_no_single_utterance:utt_h10_02`。
- 僅對核對區間 `[12, 38)`（`請改打 0900-000-222，這是我的備用門號。`，SHA-256 `695f15d5e1cbf7510eac902df48b0ea2a965985d79b546793ac5b880c10a5017`）執行 `--diagnostic --full --keep-audio` 客觀探測（`eligible`、`adoptable`、`ready` 恆為 `false`）：
  - `utt_h10_02.registered.v68.1.diag`（無數字規則，WAV `8782fc8b362c4e654ca8973966dcdc130e222cea6ee79706c68f92103fe82930`、PCMU `66f4b4e51026426df98247379ea0ba29cc3e7b8117e9af14c43ba3c5a69718cf`）：兩引擎 22/22 格皆聽成 `请改打这是我的备用门号`，**完全漏讀 `0900-000-222`**（`number_missing` + `tts_script_numbers_skipped`）。
  - `utt_h10_02.rules.v68.1.diag`（啟用 `phone-zh.fst,date-zh.fst,number-zh.fst`，WAV `9739082563c3944f30e894bcbebd7168b3077e3cc323b1f6efbbcc0d3a1d2a71`、PCMU `c1d1768d9fd3d1eef549a83e922af72d2cd7561f4d4c4cfa8b04147112e9489b`）：兩引擎 22/22 格皆聽成 `请改打零九百零零零二百二十二这是我的备用门号`，以複合數詞 `零九百`／`二百二十二` 念讀而非逐碼 `0900000222`（`number_not_digit_by_digit`）。
  - 獨立重播（`replay.log`）：兩筆診斷錄音皆回報 `same`。
- 必拆場次：`va_h10_subcase_a_callback_original_ani`、`va_h10_subcase_b_handoff_wait`、`va_h10_subcase_b_callback_alternate_request`、`va_h10_subcase_b_callback_contact_verification`。

## 拒收依據、缺件與最小補件

| 輪次         | 拒收碼／狀態                            | 客觀試驗證據                                                                                                          | 缺少項目                                                                                                                                  | 最小補件                                                                                                   |
| ------------ | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `utt_h01_02` | `mandarin_tts_prohibited_for_taiwanese` | `--describe` 與 `measure.py` 皆退出 1 拒合（`refusal-checks.log`）                                                    | 核准台語乾淨區間 `[9, 23)`（`共我轉真人啦，我欲揣專員講。`）、授權真人台語（`nan-TW`）WAV/PCMU 與台語驗證、與樣本 A `utt_h01_01` 分場標記 | 在 `sources.mjs` 登錄 `[9,23)` 並與 `utt_h01_01` 分場，另補授權真人台語錄音與驗證紀錄；不得以國語 TTS 代替 |
| `utt_h02_01` | `candidate_eligible`（未登錄）          | `utt_h02_01.slow-1.15.v90.1` 雙引擎各 10/11，重播 `same`                                                              | 尚未由原語料 writer 寫入 `manifest.json`                                                                                                  | 交 `VOICE-E2E-86-RUN-001` 依下表 SHA-256 與命令登錄 `manifest.json` 並更新 `execution.md`                  |
| `utt_h10_01` | `gap`                                   | 本輪 22 試（`v93.4` 完整雙辨識 PA 6/11、SV 6/11，重播 `same`；21 筆早停最佳 `v93.3` PA 5/9），DEV-47 觸發檔已硬性拒收 | 尚未取得符合繁體原句（`8ffb1eac...`）且雙辨識各 ≥8/11 之錄音                                                                              | 由 `VOICE-E2E-86-RUN-001` 續掃 `v93` 取樣或改採授權真人國語錄音；禁止挪用 DEV-47 H11 觸發檔                |
| `utt_h10_02` | `multi_stage_no_single_utterance`       | 非診斷退出 1；診斷 `registered` 漏號、`rules` 念成 `零九百零零零二百二十二`                                           | A/B 與 `handoff_wait`／口述／`callback_contact` 驗證分場、`[12,38)` 核准區間、逐碼讀號配方或真人錄音、無外撥隔離驗證                      | 先拆場次並在 `sources.mjs` 登錄 `[12,38)` 與逐碼讀號配方／真人錄音，補受控隔離驗證（禁外撥）               |
| `utt_h12_01` | `reading_instruction_prohibited`        | `--describe` 與 `measure.py` 皆退出 1 拒合（`refusal-checks.log`）                                                    | 子案 A 正式乘客台詞（現文僅測試指示）、A/B 場次拆分、同通 `original_pending_action_ref` 執行期事件                                        | 在 `cases-86.json` 與 `sources.mjs` 定出子案 A 唯一台詞，拆分 A/B，於執行期綁定事件後再補錄音；禁朗讀指示  |

## 交接給 `VOICE-E2E-86-RUN-001` 原語料 writer 清單

機器報表位於 `.local/vcs-telephony-001-dev-12/report.json`（SHA-256 `abe044dbd6a6f8bdbd56f41648b67b7b9055b6d218c3f11c00f7cf3612001349`，`--require-ready` 退出 `2`；`C.UTF-8` 與 `zh_TW.UTF-8` 位元組一致），檔案清單與雜湊見 `.local/vcs-telephony-001-dev-12/sha256sums.txt`（53 檔，總大小 `1.7M`）。

`handoff_for_corpus_writer` 每列皆把 `status`、`ready`、`selected_attempt_id`、`selected_origin`（`candidate` / `corpus` / `null`）、`selected_registered`（布林）、`wav_sha256`、`pcmu_sha256`、`recipe`、`voice` 與 `synthesis_command` 綁定在同一筆紀錄上；同輪其餘未登錄合格候選一律另列於 `alternative_candidates`（固定 `registered: false`、`ready: false`），不會帶到已登錄音檔的 `ready: true`。`live_manifest_sha256` 回報實際讀入的 manifest 原始位元組 SHA-256（含 `--manifest` 子集情境）。

| 輪次         | 交接建議                            | `selected_attempt_id`        | WAV SHA-256                                                        | PCMU SHA-256                                                       | `recipe` / `voice` | 狀態                 |
| ------------ | ----------------------------------- | ---------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------ | -------------------- |
| `utt_h01_02` | 不可登錄（需真人台語）              | —                            | —                                                                  | —                                                                  | —                  | `blocked`            |
| `utt_h02_01` | **可登錄候選**                      | `utt_h02_01.slow-1.15.v90.1` | `8b4939fb674c90400a8e246ad101d221f848d34619c8a2563995dd9f4326dcfb` | `888d5b57d4036a6e3b4ed4da889e9c16ec6acf34dda65f4ef52a081fafc76666` | `slow-1.15` / `90` | `candidate_eligible` |
| `utt_h10_01` | 不可登錄（續掃／真人；禁借 H11 檔） | —                            | —                                                                  | —                                                                  | —                  | `gap`                |
| `utt_h10_02` | 不可登錄（需拆場與逐碼讀號）        | —（診斷檔不採用）            | —                                                                  | —                                                                  | —                  | `blocked`            |
| `utt_h12_01` | 不可登錄（無台詞、禁讀指示）        | —                            | —                                                                  | —                                                                  | —                  | `blocked`            |

## 重跑命令

```sh
# 來源核對與拒合檢查（純 Node，無模型）
node tests/e2e/voice-audio/scenario/telephony-caller-material.mjs --check-source
timeout 60s node --test tests/e2e/voice-audio/scenario/telephony-caller-material.test.mjs

# 產製 H10 子案 A 獨立完整雙辨識紀錄（--out 支援新目錄且檢查已存在父目錄磁碟；寫前防覆蓋既有 .wav/.ulaw/.json）
EVID=.local/vcs-telephony-001-dev-12
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1 \
  timeout -k 10s 480s nice -n 5 "$HOME/.cache/drts-voice-001/venv/bin/python" -B -u \
  tests/e2e/voice-audio/scenario/telephony-caller-material-measure.py \
  --out "$EVID/records" --full --keep-audio \
  --cli /tmp/voice-dev10-tools/cli/sherpa-onnx-v2.0.4-linux-x64-shared \
  --wheel /tmp/voice-dev10-tools/wheel.whl \
  --paraformer .local/voice-closeout-20261226/coverage/cache/paraformer \
  utt_h10_01:registered:93:4

# 獨立重播已保留錄音（須先確認磁碟 ≥ 20 GiB 並指定既有工具路徑）
LC_ALL=C.UTF-8 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1 \
  timeout -k 10s 480s nice -n 5 "$HOME/.cache/drts-voice-001/venv/bin/python" -B -u \
  tests/e2e/voice-audio/scenario/telephony-caller-material-measure.py --replay \
  --cli /tmp/voice-dev10-tools/cli/sherpa-onnx-v2.0.4-linux-x64-shared \
  --wheel /tmp/voice-dev10-tools/wheel.whl \
  --paraformer .local/voice-closeout-20261226/coverage/cache/paraformer \
  "$EVID/records/utt_h02_01.slow-1.15.v90.1.json" \
  "$EVID/records/utt_h10_01.registered.v93.4.json" \
  "$EVID/records/utt_h10_02.registered.v68.1.diag.json" \
  "$EVID/records/utt_h10_02.rules.v68.1.diag.json"

# 產出報告（尚有未登錄／缺口時 --require-ready 以退出碼 2 退出；兩種語系輸出完全相同）
LC_ALL=C.UTF-8 node tests/e2e/voice-audio/scenario/telephony-caller-material.mjs \
  --records "$EVID/records" --out "$EVID/report.json" --require-ready
LC_ALL=zh_TW.UTF-8 node tests/e2e/voice-audio/scenario/telephony-caller-material.mjs \
  --records "$EVID/records" --require-ready
```

## 驗收與退修對照（AI_COLLABORATION_GUIDE §0.7）

### Round-2 退修修正（vs `0d4a96aa15`，Codex PR #5003，generation `6ed2cf3b949242a5ba21eb678e87e1a6`）

前版 `c4107e74da2569029ade4746036358f913601b6f` 由 Codex2 退修（5 項已於 `0d4a96aa15` 修正並通過前輪具名反例）；本輪於原四檔一次處理 Codex 退修之 4 項缺陷，未修改任何既有 36 筆量測 JSON 或 8 份 WAV/ULAW 原件，僅重產衍生 `report.json`、`replay.log`、`replay-zhtw.log` 與 `sha256sums.txt`。

| Finding／驗收項                                                                    | 原始碼依據與修改位置                                                                                                                                                                                                                                                                        | 舊版（`0d4a96aa15`）重現 → 修正版結果                                                                                                                                                                                                                                                                                                                                                                                             | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                  | 未驗項與具體限制                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| R2-1 未登錄候選於 writer 列帶到另一檔之 `ready=true`                               | `telephony-caller-material.mjs`（`buildReport` 內 `registered_clip` 與 `handoff_for_corpus_writer`、`main` 輸出）；`telephony-caller-material.test.mjs`                                                                                                                                     | 舊版以 `current` 判狀態與 `ready` 卻一律輸出 `t.adoptable[0]`，模擬登錄低分檔時把高分未登錄檔標為 `ready=true` → 新版將 `status`/`ready`/`selected_attempt_id`/`selected_origin`/`selected_registered`/雙雜湊/配方綁定同一筆（支援 `candidate`、`corpus`、`registered_clip_unmeasured` 與未登錄對照），其餘合格候選固定列於 `alternative_candidates`（`registered: false, ready: false`）                                         | `node --test ...telephony-caller-material.test.mjs` 19/19（`C.UTF-8` 與 `zh_TW.UTF-8` 均 exit 0）；含雙 take 登錄較低分、`corpus` 來源（單獨／併未登錄）、未登錄對照及未量測登錄檔測試                                                                                            | 共用 `manifest.json` 仍待 `VOICE-E2E-86-RUN-001` 逐段登錄                      |
| R2-2 F1 借檔仍可進 writer（全組 H11、子集 manifest 隱去 `ttsSeeds`、雜湊誤報）     | `telephony-caller-material.mjs`（匯入 `ttsSeeds`/`calibrationSeeds`、`readSpecification` 接收並雜湊 `manifestBytes`/`casesBytes`、`judgeRecord` 全組 H11 與已知 seed 攔截、`reportFromFiles` 傳入實際 `manifestBytes`）                                                                     | 舊版僅對 H10 A 攔截 H11（H02 換 H11 雙雜湊仍 `candidate_eligible`）、子集 manifest 去掉 `utt_h01_01` 時 H02 借 H01 音檔 `0edcf0d1` 仍通過且把子集雜湊誤報成預設 `b99aecc8` → 新版對全組無條件拋 `h11_trigger_reuse_forbidden`、對照 `ttsSeeds`/`calibrationSeeds` 拋 `cross_case_audio_borrowed`，並以實際載入位元組計算 `live_manifest_sha256`                                                                                   | `node --test ...telephony-caller-material.test.mjs` 19/19（exit 0）；含 `reportFromFiles` 下 H02 借 H11、合法 `VA-H05` 子集回報實際雜湊（≠ `b99aecc8`）、該子集下 H02 借真實 `utt_h01_01` WAV/ULAW 拒收                                                                           | 共用 `manifest.json` 與 `sources.mjs` 未改                                     |
| R2-3 F2 回撥反向動作、時間與場次擴展、舞台註記及全形／進位數字誤判                 | `telephony-caller-material.mjs`（`foldFullwidthAscii`、`NEGATION_RE`、`TIME_NEXT_RE`、`locatePhoneNumber`、`RAW_STAGE_ANNOTATION_RE`、`SPOKEN_STAGE_ANNOTATION_RE`、`ACTION_CHANGE_RE`、`CROSS_SESSION_PATTERNS`、`TURN_SLOT_PATTERNS`、`judgeText`）；`telephony-caller-material.test.mjs` | 舊版 CLI `--judge-text utt_h10_01 '沒關係，那你們下午兩點到四點取消回撥我這支電話就好。'` 回 `ok:true, reasons:[]`，`四點以外`/`四點改成五點`/`四點１５分`/H10 A `raw_text`/H02+B/H02+H12/尾加全形 `９` 或 `萬` 皆通過 → 新版摺疊全形並強化逐碼邊界（`9` 判 `number_wrong`、`萬` 判 `number_not_digit_by_digit`），無條件攔截動作反轉、舞台註記、跨場混入與時間延伸，並以封閉語境槽位保留繁簡、合法語助詞與實測正例／雙 8/11 邊界 | 舊版 CLI probe `ok:true` → 新版 CLI probe `ok:false`（`action_or_meaning_changed`, `unexpected_surrounding_text`）；`judgeRecord` 雙 0/11、模擬同檔登錄與未登錄 `reportFromFiles` 皆 `gap`/`ready=false`/`selected_attempt_id=null`；Python `measure.py` 早停與雙 8/11 一致性全過 | 保留既有 `EXTRA_T2S_PAIRS` 與 `ROUND1_T2S_KEY_ORDER`，不影響既有紀錄之判準雜湊 |
| R2-4 完整保留的未合格 WAV/PCMU 漏檢與 `replay` 未讀原 `.ulaw`                      | `telephony-caller-material.mjs`（`buildReport` 全面核對 `eligible`、`complete` 與部分保留音檔、`reportFromFiles` 區分缺單檔）；`telephony-caller-material-measure.py`（`replay` 同時讀取並釘住既有 `.wav` 與 `.ulaw` 且比對重轉位元組）                                                     | 舊版將 `v93.4.ulaw` 換成 H02 原件時 `reportFromFiles` 仍正常回 `gap`，`measure.py` `replay` 未讀原 `.ulaw` → 新版對所有完整保留或留有任一音檔的紀錄核對雙檔與轉碼一致，缺單檔明確報 `kept_audio_incomplete:missing_pcmu`/`missing_wav` 或 `pcmu_not_kept`/`wav_not_kept`，替換報 `kept_audio_mismatch`/`file_sha256_mismatch`，並保留早停無音檔篩選規則                                                                           | `node --test ...telephony-caller-material.test.mjs` 19/19（exit 0，含 JS 與 Python `replay()` 正常／替換／缺 `.ulaw`／缺 `.wav` 反例）；實機 `--replay` `C.UTF-8` 4/4 `same`（`replay.log`，exit 0）、`zh_TW.UTF-8` 2/2 `same`（`replay-zhtw.log`，exit 0）                       | 早停無音檔之既有篩選紀錄不要求重錄                                             |
| 原驗收 1：正式案例 5 段對回、不漏不重、與前輪逐一比對                              | `telephony-caller-material.mjs`（`readSpecification`、`FROZEN_TURNS`、`PREVIOUS_ROUND_BASELINE`）                                                                                                                                                                                           | `7f4598c1eb` 缺 5 段未派工 → 本輪核對無漂移、全域唯一、與 DEV-13/14/16/17 六段零重疊、live `VA-H11` 觸發連結相符                                                                                                                                                                                                                                                                                                                  | `node ... --check-source` 退出 0（`C.UTF-8`／`zh_TW.UTF-8` 一致）                                                                                                                                                                                                                 | 不改共用 `cases-86.json`／`manifest.json`                                      |
| 原驗收 2：可合成項實際產出 WAV/PCMU 並雙辨識重播；不能用項留拒收、未登錄不 `ready` | `telephony-caller-material-measure.py`、`telephony-caller-material.mjs`                                                                                                                                                                                                                     | `utt_h02_01` 候選雙 10/11 重播 `same`；`utt_h10_01` 22 試（`v93.4` 完整雙 6/11 重播 `same`，僅 `homophone:這支` 92、`homophone:回撥` 8）維持 `gap`；`utt_h10_02` 兩診斷檔重播 `same`；`utt_h01_02`／`utt_h12_01` 拒合退出 1                                                                                                                                                                                                       | `report.json`（`abe044db`，兩語系位元組一致，退出 2，`ready=0/5`，36 試）；`replay.log`（4/4 `same`，exit 0）；`replay-zhtw.log`（2/2 `same`，exit 0）；`sha256sums.txt`（53/53 OK，`1.7M`）                                                                                      | 無 D2/D3/真人 holdout 通過；`utt_h02_01` 尚待 writer 登錄 `manifest.json`      |
| 原驗收 3：可執行來源對照與正反例測試、離線清單與文件同版交審／CI                   | `telephony-caller-material.test.mjs`、`telephony-caller-material.md`                                                                                                                                                                                                                        | 16 項擴充至 19 項純 Node + Python stdlib 正反例與實測逐格回歸測試，涵蓋以上 R2-1–R2-4 全部回歸情境                                                                                                                                                                                                                                                                                                                                | 19/19（雙語系）、`py_compile`、`node --check`、ESLint `--max-warnings=0`、Prettier `--check` 與 9 檔關聯回歸結果見本輪交接摘要                                                                                                                                                    | 獨立審查、同版本 CI 與合併 dev 由 PR #5003 流程收錄；原卡 D3 維持外部條件      |

### Round-1 退修留存（vs `c4107e74`，Codex2 PR #5003，generation `4587d1b5faab48809e107df59e64ee4a`，已於 `0d4a96aa15` 修正）

| Finding／驗收項                                                                   | 原始碼依據與修改位置                                                                                                                                                              | 舊版（`c4107e74`）重現 → `0d4a96aa15` 結果                                                                                                                                                                                                             | 命令、退出碼、執行版本與證據位置                                                                | 未驗項與具體限制                                                              |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| F1 錯案音檔借用、模擬登錄未核 case/WAV、全域 turn 唯一、`missing_items`、測試隔離 | `telephony-caller-material.mjs`（`readSpecification`、`buildReport`、`reportFromFiles`）；`telephony-caller-material.test.mjs`                                                    | 舊版僅按 PCMU 找 manifest 音檔、允許 H02 借 H01 PCMU、同 turn/PCMU 錯 case/WAV 給 `ready=true`、H02 加到 H01 仍通過、登錄後仍列「尚未登錄」 → 核對 case/turn/WAV/PCMU 歸屬與全域唯一（R2-2 再補全組 H11 與 `ttsSeeds`）                                | `node --test ...telephony-caller-material.test.mjs`（`0d4a96aa15` 16/16，本輪 19/19）           | 共用 `manifest.json` 仍待 `VOICE-E2E-86-RUN-001` 登錄                         |
| F2 H10 A 反向指令／跨場／延時、H10 B 尾單位／位置、Python 與正式判定一致性        | `telephony-caller-material.mjs`（`NEGATION_RE`、`findTerm`、`locatePhoneNumber`、`judgeText`、`--judge-text`）；`telephony-caller-material-measure.py`（`judge_text`、`measure`） | 舊版對「不要回撥」、「別回撥」、A+B 串接、「四點兩分」、「0900000222百」、「0900000222請改打」皆回 `ok: true` → 區分「沒關係」與否定、拒跨場與時間擴展、按位置核對逐碼號碼並委派 `--judge-text`（R2-3 再補動作／註記／封閉語境槽位／全形與 `萬` 邊界） | `judgeText`／`judgeRecord` 與 `measure.py` 一致性回歸通過                                       | 本輪不放寬任何門檻；診斷檔仍不可升格為候選或 `ready`                          |
| F3 H10 子案 A 缺可重播雙辨識證據                                                  | `.local/vcs-telephony-001-dev-12/records/utt_h10_01.registered.v93.4.{json,wav,ulaw}`；`telephony-caller-material.md`                                                             | 舊版 21 筆皆早停（無音檔） → 新增 `utt_h10_01.registered.v93.4` 以正式 `[12,36)` 獨立 `--full --keep-audio` 留齊雙原件與 11+11 雙辨識（PA 6/11、SV 6/11，皆僅 `homophone:這支`），維持 `gap` 不借 H11                                                  | `h10-01-full-take4.log`（exit 0）；`replay.log`（4/4 `same`）；`replay-zhtw.log`（2/2 `same`）  | 尚未達 ≥8/11 門檻，須由 writer 續掃或改採授權真人國語錄音；禁借 DEV-47 H11 檔 |
| F4 `measure.py` 重跑覆蓋既有原件與新 `--out` 目錄 `FileNotFoundError`             | `telephony-caller-material-measure.py`（`existing_ancestor`、`require_disk`、`write_exclusive_copy`、`write_attempt_outputs`、`main`）                                            | 舊版重跑覆蓋 `.wav`/`.ulaw`、`--out` 新目錄拋 `FileNotFoundError` → 寫前檢查三檔不存在並排他建立寫入、失敗回滾；`require_disk` 檢查已存在父目錄                                                                                                        | 模擬 `main()` 覆蓋防禦與巢狀新 `--out` 目錄測試均通過（exit 0）                                 | 實機磁碟低於 20 GiB 時仍會正常拒寫                                            |
| F5 預設 `localeCompare` 造成 `criterion_sha256` 受語系影響                        | `telephony-caller-material.mjs`（`codePointCompare`、`ROUND1_T2S_KEY_ORDER`、`buildT2SPairs`、`acceptedCriterionSha256s`、`byResult`）；`measure.py`（`replay`）                  | 舊版 `LC_ALL=zh_TW.UTF-8` 退出 1 `criterion_mismatch` → 固定 Unicode code point 排序且零 `localeCompare`，以凍結的 Round-1 148 字鍵序保留既有 35 筆證據可驗性，仍拒 `29bbfce6`                                                                         | `C.UTF-8` 與 `zh_TW.UTF-8` 產表與 `--check-source` 位元組完全一致；`replay-zhtw.log` 2/2 `same` | `zh_TW.UTF-8` 系統 locale 未預裝，由 Node ICU 驗證一致                        |
