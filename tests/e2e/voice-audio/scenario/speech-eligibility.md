# 13 段語音能否代表原句

`VOICE-E2E-86-RUN-001-DEV-9` 重驗 [#4815](https://github.com/ajoe734/drts-fleet-platform/pull/4815) 留下的 13 段：12 段 eSpeak 與 C12 的拒絕句。目的是分清哪些錄音聽得出原句，可以拿來測系統是否聽懂來電。

結果只談離線語音輸入。它不算 D2 或 D3，也不算任何案例通過。通話接通或 C12 走完拒絕分支，都不能當作語音合格。

## 檔案

| 檔案                                                                 | 用途                                                             |
| -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [`speech-eligibility-criteria.json`](./speech-eligibility-criteria.json) | 每段的必要詞、門檻、量測位置、辨識器雜湊與合成配方               |
| [`speech-eligibility-measure.py`](./speech-eligibility-measure.py)   | 合成並記錄兩個辨識器寫出的文字。不下判定                         |
| [`speech-eligibility.mjs`](./speech-eligibility.mjs)                 | 依文字判定，輸出 13 段的可採用清單。紀錄不能自帶判定             |
| [`speech-eligibility.test.mjs`](./speech-eligibility.test.mjs)       | 判定規則的正反例。只需要 Node，CI 會執行，不需要模型             |

## 規則

必要詞、11 個位置（前後各加 0 至 1000 毫秒靜音，每 100 毫秒一格）與門檻沿用[原判準](./execution.md#判準與量測方式)，在量測前先提交（`1facd60cc6`），之後沒有修改。

- 八個字以內的句子，須整句相同。
- 較長的句子，須逐字寫對全部必要詞。
- SenseVoice 與 Paraformer 各自至少 8 個位置符合。
- 同音字算錯，例如「示例」寫成「市立」、「訂」寫成「定」、「叫車」寫成「轎車」。

判定程式另外拒絕三種情形。它們也在量測前寫定，只會更嚴：

| 情形                     | 例子                           |
| ------------------------ | ------------------------------ |
| 多出否定字               | 「要叫車」寫成「不要叫車」     |
| 必要詞接在更長的數字裡   | 「一位乘客」寫成「十一位乘客」 |
| 時間後面多出半點或分鐘   | 「改九點」寫成「改九點半」     |

報告以 `refused_only_by_stricter_checks` 列出只因這三項而被拒的錄音，方便複核。

門牌以原句的寫法為準。辨識器寫「二十號」時，仍不符合「20號」。報告的 `numeral_diagnostic` 會另列「若把兩種寫法視為相同」的格數，這個數字不影響判定。

## 錄音與分數的綁定

每筆紀錄含原句、判準、WAV 與 PCMU 的 SHA-256，以及完整合成命令、模型與規則檔雜湊。下列情形會停止並回報錯誤：

- 13 段中有任何一段沒有紀錄，或同一段錄音有兩筆結果。
- 位置缺少、重複或順序不對。未量滿的紀錄，必須已確定達不到 8 格。
- 原句、必要詞、門檻或辨識器與紀錄不同。
- 合格錄音的檔案不在，或與紀錄的雜湊、轉碼結果不符。

分數只屬於那一個 PCMU。素材庫換上新錄音後，舊分數不會沿用，該段會標成 `measured: false`，直到新錄音量測完成。素材庫增加其他輪次不影響這份清單。只新增配方時，既有紀錄仍有效。

## 重跑

量測需要固定版本的模型與工具，雜湊不符就停止。完整清單在 `speech-eligibility-criteria.json` 與量測程式開頭。Kokoro 與合成工具的來源、授權見[素材說明](../../../fixtures/voice-audio-e2e/README.md#kokoro-素材)。執行前先確認磁碟至少剩 20 GiB，程式也會檢查。

```sh
measure="python3 tests/e2e/voice-audio/scenario/speech-eligibility-measure.py \
  --cli <sherpa-onnx 2.0.4 目錄> --wheel <sherpa-onnx 2.0.4 wheel> --paraformer <模型目錄>"

# 素材庫現有錄音，量滿兩個辨識器各 11 格
$measure --out <紀錄目錄> utt_c12_01:clip
# 新錄音，格式為 輪次:配方:人聲:次數
$measure --out <紀錄目錄> utt_g01_01:pause-1:78:1
# 以保留的錄音重播，逐格比對文字
$measure --replay <紀錄目錄>/utt_g01_01.pause-1.v78.1.json

# 判定並輸出清單。加上 --require-eligible 時，仍有缺口會以 2 退出
node tests/e2e/voice-audio/scenario/speech-eligibility.mjs --records <紀錄目錄> --out <報告.json>
```

Python 需要 3.12、NumPy 與 `opencc-python-reimplemented`。新錄音累計 4 格不符就停止，加上 `--full` 會量滿。Kokoro 每次輸出略有不同，所以合格的 WAV 是唯一原檔，不能靠命令重建出同一個檔案。

