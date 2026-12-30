# 人工接手與回撥 5 段來電語音補製與來源重驗（VCS-TELEPHONY-001-DEV-12）

本交付對應母卡 `VCS-TELEPHONY-001`（延續 #3885、#4072），只涵蓋從 `origin/dev`（基版 `36d34e0b9338b81ab1a496c1c3bf43a2837ed25f`）與 `7f4598c1eb677f72175f2704894574b3c2584059` 清冊重算後，人工接手與回撥尚缺的 5 段來電語音：`utt_h01_02`、`utt_h02_01`、`utt_h10_01`、`utt_h10_02`、`utt_h12_01`。

**權責與邊界**

- 原卡 `VCS-TELEPHONY-001` 保留 `frozen_release_candidate_identity`、`telephony_real_environment_evidence`、`assigned_cases_passed_on_f` 及外部驗收（D3 真人／實體電話線路／個別付費核准）。
- 本卡**不修改**共用 `manifest.json`、`sources.mjs`、`cases-86.json`、`execution.md`、`audio-triggers.*`、入口或正式服務，也**不重做** `VOICE-E2E-86-RUN-001-DEV-13/14/16/17` 已派的 6 段（`utt_b05_01`、`utt_b05_02`、`utt_g03_01`、`utt_c06_01`、`utt_b06_02`、`utt_c10_01`）。
- 本卡**不另建**案例或素材登錄系統，直接讀取正式 `cases-86.json`、`sources.mjs`、`manifest.json`、`audio-triggers.mjs` 與 `speech-eligibility-criteria.json`。
- 所有結果均為開發 VM 離線合成篩選（無外撥、無付費、無雲端模型、無真人聲音、無部署），**`counts_as_d2_or_d3: false`、`formal_call_pass: false`**；未登錄進 `manifest.json` 前一律 `ready: false`。

## 檔案與用途

| 檔案                                                                             | 用途                                                                                                                                        |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [`telephony-caller-material.mjs`](./telephony-caller-material.mjs)               | 5 段來源交叉核對、雙辨識判定（原 8/11 門檻、嚴格否定／同音／順序／時間／逐碼門號／錯案／錯角色／跨場／H11 觸發禁重用）、報表輸出與 CLI      |
| [`telephony-caller-material-measure.py`](./telephony-caller-material-measure.py) | 固定版本 Kokoro v1.1 + `sherpa-onnx 2.0.4` 離線合成、WAV→PCMU 轉碼與 Paraformer / SenseVoice 原始辨識記錄（不下判定）及獨立 `--replay` 重播 |
| [`telephony-caller-material.test.mjs`](./telephony-caller-material.test.mjs)     | 純 Node 離線正反例與實測逐格回歸測試（12 項，無需模型，CI 直接執行）                                                                        |
| [`telephony-caller-material.md`](./telephony-caller-material.md)                 | 本份來源對照、調音依據、量測結果、拒收依據、語料 writer 交接與 §0.7 驗收表                                                                  |

## 5 段來源對照與前輪比對（vs `7f4598c1eb`）

參考基線來源（僅引用路徑、大小與 SHA-256，未複製大型原檔）：

- `.local/voice-e2e-continuation-20261230/report/latest-inventory.json`（61,867 bytes，`4664e8418cf002b2e7dc0d60fa75a7af15956f4344e2dbe14ac5543349110e8d`）
- `.local/voice-e2e-continuation-20261230/report/by-owner.json`（19,852 bytes，`098716fe81947c56c940600f31913edc193772beaaee8d8f0a610d15d3474e6d`）
- `.local/voice-e2e-continuation-20261230/report/coverage.json`（27,179 bytes，`a2384b7df26bc422c8dcd8eff635c5ef554509b7a95cb2a37e7a63b9a6bdd0c3`）
- `.local/voice-closeout-20261226/dec29/control-and-speech/source-check/records/utt_h10_01.callback_original.v90.after_object.json`（5,213 bytes，`98af1470e8d25141a3070530bd415d1c4851a11fd585cb741b8585e13ba7a858`，DEV-47 H11 專用觸發錄音）

實測基線 SHA-256 與 `7f4598c1eb` 一致：

- `cases-86.json`：`2001833b94e5261a6da3b3fdd8682c2d21356dee948f71dc9ebbb940d2664ec5`
- `manifest.json`：`b99aecc85b73d85b7ecca69704981e3ef196d611e1662582e38e58d47910ea9a`（5 段登錄數均為 `0`）

| 輪次         | 案例／步驟   | 語言分層                         | 場次槽位                                     | 前輪狀態／原因碼                                   | 本輪嘗試數 | 本輪狀態                                             | `ready`           |
| ------------ | ------------ | -------------------------------- | -------------------------------------------- | -------------------------------------------------- | ---------: | ---------------------------------------------------- | ----------------- |
| `utt_h01_02` | `VA-H01` / 2 | `code_switched_intra_sentential` | `va_h01_sample_b_taiwanese`                  | 原因 5（台語混語夾註記，0 試）                     |  0（拒合） | `blocked_dialect_and_unverified_annotation`          | `false`           |
| `utt_h02_01` | `VA-H02` / 1 | `cmn_tw_mandarin`                | `va_h02_assistant_judgment`                  | 原因 8（DEV-3 11 聲線全敗 `保全→宝泉`）            |         12 | `candidate_eligible`（`utt_h02_01.slow-1.15.v90.1`） | `false`（未登錄） |
| `utt_h10_01` | `VA-H10` / 1 | `cmn_tw_mandarin`                | `va_h10_subcase_a_callback_original_ani`     | 原因 4（dec29 8 試；另 1 簡體停頓版僅供 H11 觸發） |         21 | `gap`（最佳 `utt_h10_01.registered.v93.3` PA 5/9）   | `false`           |
| `utt_h10_02` | `VA-H10` / 2 | `cmn_tw_mandarin`                | `va_h10_subcase_b_callback_alternate_number` | 原因 2（無單一台詞，0 試）                         |  2（診斷） | `blocked_multi_stage_unregistered_and_session_split` | `false`           |
| `utt_h12_01` | `VA-H12` / 1 | `cmn_tw_mandarin`                | `va_h12_subcase_a_pending_order_handoff`     | 原因 1（僅測試指示，0 試）                         |  0（拒合） | `blocked_instruction_only_no_caller_script`          | `false`           |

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
  - 共測 21 次（含 `v93/v90/v68/v78/v52/v100/v29/v37/v63/v44` 與 `registered/slow-1.05/slow-1.1/slow-1.2/slow-1.3/fast-0.9/fast-0.8/pause-1`）。
  - 最佳嘗試：`utt_h10_01.registered.v93.3` 在 Paraformer 達 **5/9**（0/300/400/500/700 ms 均正確寫出「回拨」與「这支电话」；100/200 ms 誤寫「回播」，100/600/800 ms 誤寫「这只」），未達 8/11 門檻提前停止。
  - 總計失敗原因：`homophone:這支`（82 格）、`homophone:回撥`（8 格）。誠實維持 `gap`（`ready: false`）。

### `utt_h10_02`（`VA-H10` 子案 B）診斷試測與場次拆分

- 非診斷合成與候選登錄一律拒絕：`multi_stage_no_single_utterance:utt_h10_02`。
- 僅對核對區間 `[12, 38)`（`請改打 0900-000-222，這是我的備用門號。`，SHA-256 `695f15d5e1cbf7510eac902df48b0ea2a965985d79b546793ac5b880c10a5017`）執行 `--diagnostic --full --keep-audio` 客觀探測（`eligible`、`adoptable`、`ready` 恆為 `false`）：
  - `utt_h10_02.registered.v68.1.diag`（無數字規則，WAV `8782fc8b362c4e654ca8973966dcdc130e222cea6ee79706c68f92103fe82930`、PCMU `66f4b4e51026426df98247379ea0ba29cc3e7b8117e9af14c43ba3c5a69718cf`）：兩引擎 22/22 格皆聽成 `请改打这是我的备用门号`，**完全漏讀 `0900-000-222`**（`number_missing` + `tts_script_numbers_skipped`）。
  - `utt_h10_02.rules.v68.1.diag`（啟用 `phone-zh.fst,date-zh.fst,number-zh.fst`，WAV `9739082563c3944f30e894bcbebd7168b3077e3cc323b1f6efbbcc0d3a1d2a71`、PCMU `c1d1768d9fd3d1eef549a83e922af72d2cd7561f4d4c4cfa8b04147112e9489b`）：兩引擎 22/22 格皆聽成 `请改打零九百零零零二百二十二这是我的备用门号`，以複合數詞 `零九百`／`二百二十二` 念讀而非逐碼 `0900000222`（`number_not_digit_by_digit`）。
  - 獨立重播（`replay.log`）：兩筆診斷錄音皆回報 `same`。
- 必拆場次：`va_h10_subcase_a_callback_original_ani`、`va_h10_subcase_b_handoff_wait`、`va_h10_subcase_b_callback_alternate_request`、`va_h10_subcase_b_callback_contact_verification`。

## 拒收依據、缺件與最小補件

| 輪次         | 拒收碼／狀態                            | 客觀試驗證據                                                                | 缺少項目                                                                                                                                  | 最小補件                                                                                                   |
| ------------ | --------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `utt_h01_02` | `mandarin_tts_prohibited_for_taiwanese` | `--describe` 與 `measure.py` 皆退出 1 拒合（`refusal-checks.log`）          | 核准台語乾淨區間 `[9, 23)`（`共我轉真人啦，我欲揣專員講。`）、授權真人台語（`nan-TW`）WAV/PCMU 與台語驗證、與樣本 A `utt_h01_01` 分場標記 | 在 `sources.mjs` 登錄 `[9,23)` 並與 `utt_h01_01` 分場，另補授權真人台語錄音與驗證紀錄；不得以國語 TTS 代替 |
| `utt_h02_01` | `candidate_eligible`（未登錄）          | `utt_h02_01.slow-1.15.v90.1` 雙引擎各 10/11，重播 `same`                    | 尚未由原語料 writer 寫入 `manifest.json`                                                                                                  | 交 `VOICE-E2E-86-RUN-001` 依下表 SHA-256 與命令登錄 `manifest.json` 並更新 `execution.md`                  |
| `utt_h10_01` | `gap`                                   | 本輪 21 試（`v93.3` 最佳 PA 5/9），DEV-47 觸發檔已硬性拒收                  | 尚未取得符合繁體原句（`8ffb1eac...`）且雙辨識各 ≥8/11 之錄音                                                                              | 由 `VOICE-E2E-86-RUN-001` 續掃 `v93` 取樣或改採授權真人國語錄音；禁止挪用 DEV-47 H11 觸發檔                |
| `utt_h10_02` | `multi_stage_no_single_utterance`       | 非診斷退出 1；診斷 `registered` 漏號、`rules` 念成 `零九百零零零二百二十二` | A/B 與 `handoff_wait`／口述／`callback_contact` 驗證分場、`[12,38)` 核准區間、逐碼讀號配方或真人錄音、無外撥隔離驗證                      | 先拆場次並在 `sources.mjs` 登錄 `[12,38)` 與逐碼讀號配方／真人錄音，補受控隔離驗證（禁外撥）               |
| `utt_h12_01` | `reading_instruction_prohibited`        | `--describe` 與 `measure.py` 皆退出 1 拒合（`refusal-checks.log`）          | 子案 A 正式乘客台詞（現文僅測試指示）、A/B 場次拆分、同通 `original_pending_action_ref` 執行期事件                                        | 在 `cases-86.json` 與 `sources.mjs` 定出子案 A 唯一台詞，拆分 A/B，於執行期綁定事件後再補錄音；禁朗讀指示  |

## 交接給 `VOICE-E2E-86-RUN-001` 原語料 writer 清單

機器報表位於 `.local/vcs-telephony-001-dev-12/report.json`（`--require-ready` 退出 `2`），檔案清單與雜湊見 `.local/vcs-telephony-001-dev-12/sha256sums.txt`（總大小 `1.3M`）。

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

# 獨立重播已保留錄音（須先確認磁碟 ≥ 20 GiB 並指定既有工具路徑）
EVID=.local/vcs-telephony-001-dev-12
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1 \
  timeout -k 10s 480s nice -n 5 "$HOME/.cache/drts-voice-001/venv/bin/python" -B -u \
  tests/e2e/voice-audio/scenario/telephony-caller-material-measure.py --replay \
  --cli /tmp/voice-dev10-tools/cli/sherpa-onnx-v2.0.4-linux-x64-shared \
  --wheel /tmp/voice-dev10-tools/wheel.whl \
  --paraformer .local/voice-closeout-20261226/coverage/cache/paraformer \
  "$EVID/records/utt_h02_01.slow-1.15.v90.1.json" \
  "$EVID/records/utt_h10_02.registered.v68.1.diag.json" \
  "$EVID/records/utt_h10_02.rules.v68.1.diag.json"

# 產出報告（尚有未登錄／缺口時 --require-ready 以退出碼 2 退出）
node tests/e2e/voice-audio/scenario/telephony-caller-material.mjs \
  --records "$EVID/records" --out "$EVID/report.json" --require-ready
```

## 驗收對照（AI_COLLABORATION_GUIDE §0.7）

| 驗收項                                                                           | 原始碼依據與修改位置                                                                                                 | 舊版狀態 → 修正／本輪結果                                                                                                                                                                                                                      | 命令、退出碼、執行版本與證據位置                                                                                                                                                                      | 未驗項與具體限制                                                                  |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 正式案例 5 段對回、不漏不重、與前輪逐一比對                                      | `telephony-caller-material.mjs`（`readSpecification`、`FROZEN_TURNS`、`PREVIOUS_ROUND_BASELINE`）                    | `7f4598c1eb` 缺 5 段未派工 → 本輪核對無漂移、與 DEV-13/14/16/17 六段零重疊、live `VA-H11` 觸發連結相符                                                                                                                                         | `node ... --check-source` 退出 0；基版 `36d34e0b93`                                                                                                                                                   | 不改共用 `cases-86.json`／`manifest.json`                                         |
| 可合成項實際產出 WAV/PCMU 並雙辨識重播；不能用項留拒收與證據、未登錄不給 `ready` | `telephony-caller-material-measure.py`、`telephony-caller-material.mjs`（`judgeText`、`judgeRecord`、`buildReport`） | DEV-3 `utt_h02_01` 0/4 `宝泉` → `slow-1.15.v90.1` 雙引擎 **10/11** 且 `--replay` `same`；`utt_h10_01` 21 試最佳 5/9 維持 `gap`（禁借 H11 檔）；`utt_h10_02` 兩診斷 probe 重播 `same` 證實漏號／複合數詞；`utt_h01_02`／`utt_h12_01` 拒合退出 1 | `report.json`（`--require-ready` 退出 2，`ready=0/5`）；`replay.log`（退出 0，3/3 `same`）；`refusal-checks.log`（均退出 1）；證據位於 `.local/vcs-telephony-001-dev-12/`（`1.3M`，`sha256sums.txt`） | 無 D2/D3/真人 holdout 通過；`utt_h02_01` 尚待語料 writer 登錄 `manifest.json`     |
| 可執行來源對照與正反例測試、離線清單與文件同版交審／CI                           | `telephony-caller-material.test.mjs`、`telephony-caller-material.md`                                                 | 新增 12 項正反例＋實測逐格回歸測試，涵蓋錯案、錯角色、跨場、H11 禁重用、漏字、同音、否定、順序、時間邊界、錯數字／複合數詞、未登錄不 `ready` 與前向已登錄模擬                                                                                  | `telephony-caller-material.test.mjs` 12/12 退出 0；既有 6 檔回歸 142/142 退出 0；ESLint `--max-warnings=0` 退出 0；Prettier／PR 狀態見交接摘要                                                        | 獨立審查、同版本 CI 與合併 dev 由 PR 流程收錄；原卡 D3 真人與實體線路維持外部條件 |
