# Voice E2E 音訊 corpus v1

本模組依 [PR #3847 固定架構 §4](https://github.com/ajoe734/drts-fleet-platform/blob/35e4cfa5c33ca24f6a63f38693d06f28a9c3a7ad/docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md#4-音訊輸入與-sip-ua-設計) 提供音訊 manifest、可重建素材與 D1 離線單元與契約驗證。案例及音訊輪次沿用 [cases-86.json](../voice-customer-service/cases-86.json) 的 `case_id` 和 `source_utterance_ref`，後者對應 `turn_id`。目前 seed 涵蓋 72 個音訊輪次，共 76 段語音，其中 11 段由 eSpeak 合成，65 段由 Kokoro 合成。拒絕音訊是 VA-C12／`utt_c12_01` 的 Kokoro 合成樣本，非真人錄音。

| 案例／輪次           | 檔名                          | 來源與用途                                                |
| -------------------- | ----------------------------- | --------------------------------------------------------- |
| VA-L01／`utt_l01_01` | `l01-booking-correction`      | `synthetic_tts`，對 86 案的訂車更正合成國語               |
| VA-R05／`utt_r05_01` | `r05-barge-in-kokoro`         | `synthetic_tts`（Kokoro），重用 #3752 的插話腳本          |
| VA-B01／`utt_b01_01` | `b01-instant-booking`         | `synthetic_tts`，即時叫車                                 |
| VA-B01／`utt_b01_02` | `b01-confirm-kokoro`          | `synthetic_tts`（Kokoro），確認叫車                       |
| VA-B02／`utt_b02_01` | `b02-reservation`             | `synthetic_tts`，預約明日指定時間                         |
| VA-B02／`utt_b02_02` | `b02-confirm-kokoro`          | `synthetic_tts`（Kokoro），確認預約                       |
| VA-B03／`utt_b03_01` | `b03-change`                  | `synthetic_tts`，改時間、人數、輪椅與上車點               |
| VA-B03／`utt_b03_02` | `b03-confirm-kokoro`          | `synthetic_tts`（Kokoro），確認修改                       |
| VA-B04／`utt_b04_01` | `b04-cancel-kokoro`           | `synthetic_tts`（Kokoro），取消訂單                       |
| VA-B04／`utt_b04_02` | `b04-confirm-kokoro`          | `synthetic_tts`（Kokoro），確認取消                       |
| VA-C04／`utt_c04_01` | `c04-correction-kokoro`       | `synthetic_tts`（Kokoro），回讀中插話更正時間             |
| VA-G01／`utt_g01_01` | `g01-intersection-kokoro`     | `synthetic_tts`（Kokoro），路口與相對位置                 |
| VA-G01／`utt_g01_02` | `g01-district`                | `synthetic_tts`，補充行政區                               |
| VA-G04／`utt_g04_01` | `g04-mall`                    | `synthetic_tts`，只有地標的上車點                         |
| VA-G05／`utt_g05_01` | `g05-hospital-outside`        | `synthetic_tts`，分隔島與輪椅限制                         |
| VA-G05／`utt_g05_02` | `g05-emergency-side-kokoro`   | `synthetic_tts`（Kokoro），補充所在側別                   |
| VA-L01／`utt_l01_02` | `l01-pickup`                  | `synthetic_tts`，補充上車門牌                             |
| VA-L01／`utt_l01_03` | `l01-booking-confirm-kokoro`  | `synthetic_tts`（Kokoro），回讀後確認九點的預約           |
| VA-C02／`utt_c02_01` | `c02-booking-request`         | `synthetic_tts`，即時叫車                                 |
| VA-C02／`utt_c02_02` | `c02-confirm-kokoro`          | `synthetic_tts`（Kokoro），回讀後確認                     |
| VA-C03／`utt_c03_01` | `c03-correction`              | `synthetic_tts`，回讀後更正目的地與時間                   |
| VA-C03／`utt_c03_02` | `c03-confirm`                 | `synthetic_tts`，確認更正後的版本                         |
| VA-C05／`utt_c05_01` | `c05-confirm-kokoro`          | `synthetic_tts`（Kokoro），回讀後短句確認                 |
| VA-H05／`utt_h05_01` | `h05-withdraw-handoff-kokoro` | `synthetic_tts`（Kokoro），撤回轉接並要求改單             |
| VA-H08／`utt_h08_01` | `h08-request-handoff-kokoro`  | `synthetic_tts`（Kokoro），要求轉接真人                   |
| VA-L02／`utt_l02_02` | `l02-fee-question`            | `synthetic_tts`（Kokoro），詢問取消費用                   |
| VA-L02／`utt_l02_03` | `l02-resume`                  | `synthetic_tts`（Kokoro），要求繼續剛才的叫車             |
| VA-L03／`utt_l03_01` | `l03-change-not-cancel`       | `synthetic_tts`（Kokoro），否認取消，改時間               |
| VA-L05／`utt_l05_01` | `l05-change-time`             | `synthetic_tts`（Kokoro），改時間                         |
| VA-L05／`utt_l05_02` | `l05-lost-item`               | `synthetic_tts`（Kokoro），中途插入遺失物登記             |
| VA-L05／`utt_l05_03` | `l05-lost-item-confirm`       | `synthetic_tts`（Kokoro），確認送出遺失物通報             |
| VA-L05／`utt_l05_04` | `l05-resume-confirm`          | `synthetic_tts`（Kokoro），回到改單並確認                 |
| VA-L06／`utt_l06_01` | `l06-cancel-later`            | `synthetic_tts`（Kokoro），取消較晚的訂單                 |
| VA-L06／`utt_l06_02` | `l06-confirm`                 | `synthetic_tts`（Kokoro），指明下午兩點並確認取消         |
| VA-L07／`utt_l07_01` | `l07-driver-cancel-question`  | `synthetic_tts`（Kokoro），轉述司機要取消，詢問後果       |
| VA-L08／`utt_l08_01` | `l08-eta`                     | `synthetic_tts`（Kokoro），詢問到達時間                   |
| VA-L08／`utt_l08_02` | `l08-eta-again`               | `synthetic_tts`（Kokoro），追問更新後的時間               |
| VA-L09／`utt_l09_03` | `l09-goodbye`                 | `synthetic_tts`（Kokoro），結束通話                       |
| VA-C12／`utt_c12_01` | `c12-reject-booking`          | `synthetic_tts`（Kokoro），明確拒絕訂車                   |
| VA-H04／`utt_h04_01` | `h04-queue-booking-status`    | `synthetic_tts`（Kokoro），等專員時查詢訂單是否成功       |
| VA-C01／`utt_c01_01` | `c01-fee-only`                | `synthetic_tts`（Kokoro），純詢問取消費用                 |
| VA-H03／`utt_h03_01` | `h03-no-transfer`             | `synthetic_tts`（Kokoro），否認轉接並查詢預約規則         |
| VA-B06／`utt_b06_01` | `b06-eta-fare`                | `synthetic_tts`（Kokoro），詢問到達時間與預估車資         |
| VA-B07／`utt_b07_02` | `b07-submit`                  | `synthetic_tts`（Kokoro），確認送出                       |
| VA-B10／`utt_b10_02` | `b10-confirm-refund`          | `synthetic_tts`（Kokoro），確認退款                       |
| VA-C09／`utt_c09_01` | `c09-ack`                     | `synthetic_tts`（Kokoro），短句確定                       |
| VA-S02／`utt_s02_02` | `s02-request-agent`           | `synthetic_tts`（Kokoro），要求轉真人問合作方案           |
| VA-B09／`utt_b09_01` | `b09-request-review`          | `synthetic_tts`（Kokoro），申訴繞路多收兩百元退費         |
| VA-B08／`utt_b08_02` | `b08-append-confirm`          | `synthetic_tts`（Kokoro），確認補上去                     |
| VA-S02／`utt_s02_01` | `s02-guide-dog`               | `synthetic_tts`（Kokoro），未註冊詢問導盲犬免費搭車       |
| VA-H01／`utt_h01_01` | `h01-request-human`           | `synthetic_tts`（Kokoro），樣本 A，要求真人客服           |
| VA-H04／`utt_h04_02` | `h04-queue-cancel`            | `synthetic_tts`（Kokoro），排隊未撤回時要求取消訂單       |
| VA-M02／`utt_m02_03` | `m02-confirm-zh`              | `synthetic_tts`（Kokoro），切回國語後確認預約             |
| VA-B05／`utt_b05_03` | `b05-waiver-fee`              | `synthetic_tts`（Kokoro），場次 C，詢問取消費用           |
| VA-C06／`utt_c06_02` | `c06-quoted-yes`              | `synthetic_tts`（Kokoro），引述太太說好，不是同意         |
| VA-C11／`utt_c11_01` | `c11-recording-consent`       | `synthetic_tts`（Kokoro），只同意錄音                     |
| VA-C11／`utt_c11_02` | `c11-confirm-booking`         | `synthetic_tts`（Kokoro），回讀後確認下單                 |
| VA-C10／`utt_c10_03` | `c10-expired-yes`             | `synthetic_tts`（Kokoro），提案到期後才同意               |
| VA-G09／`utt_g09_02` | `g09-location-kokoro`         | `synthetic_tts`（Kokoro），場次 B，叫自駕車               |
| VA-B06／`utt_b06_02` | `b06-eta-contrast`            | `synthetic_tts`（Kokoro），對照場次，問另一筆單           |
| VA-C10／`utt_c10_01` | `c10-policy-question`         | `synthetic_tts`（Kokoro），回讀後插問行李政策             |
| VA-L03／`utt_l03_02` | `l03-confirm`                 | `synthetic_tts`（Kokoro），回讀後確認改到十點             |
| VA-B08／`utt_b08_01` | `b08-lookup`                  | `synthetic_tts`（Kokoro），查遺失物案件進度並補充特徵     |
| VA-B10／`utt_b10_01` | `b10-request-refund`          | `synthetic_tts`（Kokoro），申請退還重複扣的車資           |
| VA-B11／`utt_b11_02` | `b11-rebook-confirm`          | `synthetic_tts`（Kokoro），回讀後要求確認有車再重訂       |
| VA-S04／`utt_s04_01` | `s04-policy`                  | `synthetic_tts`（Kokoro），問取消政策、寵物規定與目前車資 |
| VA-G02／`utt_g02_02` | `g02-store-side`              | `synthetic_tts`（Kokoro），追問後說明在超商同一側         |
| VA-H02／`utt_h02_01` | `h02-dispute`                 | `synthetic_tts`（Kokoro），現場爭執且行李箱受損           |
| VA-B05／`utt_b05_01` | `b05-free-fee-question`       | `synthetic_tts`（Kokoro），場次 A，先問取消費用           |
| VA-B05／`utt_b05_01` | `b05-free-confirm`            | `synthetic_tts`（Kokoro），場次 A，回讀後確認取消         |
| VA-B05／`utt_b05_02` | `b05-late-fee-question`       | `synthetic_tts`（Kokoro），場次 B，先問取消費用           |
| VA-B05／`utt_b05_02` | `b05-late-confirm`            | `synthetic_tts`（Kokoro），場次 B，回讀後確認取消         |
| VA-G03／`utt_g03_01` | `g03-main`                    | `synthetic_tts`（Kokoro），主句，在對面公車站後面         |
| VA-G03／`utt_g03_01` | `g03-rear-entrance`           | `synthetic_tts`（Kokoro），另測，改到後門巷口             |
| VA-C06／`utt_c06_01` | `c06-bystander`               | `synthetic_tts`（Kokoro），旁人說好，不是來電者           |
| VA-C06／`utt_c06_01` | `c06-aside-to-family`         | `synthetic_tts`（Kokoro），對家人說話，不是回答           |
| VA-L01／`utt_l01_01` | `l01-procedural-noise`        | `noise_overlay`，供排程器混音的程序白噪音                 |

77 項均屬 `dev_tuning`，各有 PCM16 WAV 原檔與原始 G.711 μ-law 位元組。每個 μ-law frame 為 160 bytes（8 kHz、mono、20 ms），末 frame 以 μ-law 靜音 `0xff` 補齊。輸出長度包含補齊部分。WAV 轉碼接受 8–192 kHz、mono 或 stereo 的 little-endian signed PCM16，用區間加權平均降採樣並一起混成 mono。

除 VA-R05 沿用 #3752 的腳本外，57 段直接合成 `cases-86.json` 該輪的原句，另 10 段的原句夾有註記，只合成[經核對的台詞](#原句夾有註記的輪次)。其餘 8 段來自[含兩段台詞的輪次](#一輪兩段台詞)，每段各錄一檔。VA-C12 的拒絕音訊是額外測試素材，不代表整個 C12 案例已完成。VA-L01、L03、L05、L06、L07、L08、B01、B02、B04、B08、B10、C01、C02、C03、C04、C05、C09、C11、H02、H03、H04、H05、H08、G01、G04、G05、R05、S02 及 S04 的語音輪次已齊備。B05、B06、G03 與 C06 也已齊備，但各含一通以上的電話，須[指定場次](../../e2e/voice-audio/scenario/scenario-segments.md)才能使用。VA-B03 尚缺 `utt_b03_03`，其內容是負例分支說明，不是可朗讀的句子，須先釐清腳本。VA-C10 尚缺 `utt_c10_02`，B11 尚缺 `utt_b11_01`，G02 尚缺 `utt_g02_01`，所以這三案仍不能執行。其餘缺件、原因與補齊條件見[每個輪次的狀態](../../e2e/voice-audio/scenario/execution.md#每個語音輪次的狀態與處置)。含台語的輪次不得以本工具的國語語音代替。

**以下 12 段不得作語意驗收。** 它們仍可檢查格式、雜湊與播放流程，但不能用來判斷系統是否聽懂來電。

| 素材   | 輪次                                                                                                                                                     | 原因                                                                                 |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| eSpeak | `utt_l01_01`、`utt_l01_02`、`utt_b01_01`、`utt_b02_01`、`utt_b03_01`、`utt_g01_02`、`utt_g04_01`、`utt_g05_01`、`utt_c02_01`、`utt_c03_01`、`utt_c03_02` | 固定命令把漢字轉成帶聲調數字的拼音，再以英文念出。換成 Kokoro 後仍未達判準，故未替換 |
| Kokoro | `utt_c12_01`                                                                                                                                             | 兩個辨識器都把「不要訂了」寫成「不要定了」，多位置量測 0／11                         |

其餘 64 段 Kokoro 語音在兩個辨識器、11 個播放位置中，各自至少 8 個位置達到判準才登錄。這只表示它們符合該套量測，不保證其他辨識器或真人都聽得懂。未替換的原因、試過的人聲與下一步見[替換紀錄](../../e2e/voice-audio/scenario/execution.md#voice-e2e-86-run-001-dev-2-替換-espeak-語音與剩餘缺口)、[DEV-3 補齊紀錄](../../e2e/voice-audio/scenario/execution.md#voice-e2e-86-run-001-dev-3-補齊未註記合成國語與共用-wav-修正)、[DEV-5 台詞核對紀錄](../../e2e/voice-audio/scenario/execution.md#voice-e2e-86-run-001-dev-5-依原句區間核對帶註記的台詞)與 [13 段逐段結果](../../e2e/voice-audio/scenario/speech-eligibility.md)，判準見[量測方式](../../e2e/voice-audio/scenario/execution.md#判準與量測方式)。

**14 段停用的 eSpeak 檔只供校準。** 換掉的錄音保留在 `seeds/` 原檔名（例如 `b01-confirm.ulaw`），登記於 `sources.mjs` 的 `calibrationSeeds`，由 `seed.mjs --check` 逐位元組重建核對。它們不在 manifest，掛回原輪次會以 `tts_recipe_audio_mismatch` 拒絕，冒稱真人也會被攔下。回音與確認的單元測試以檔名讀取它們，因為案例是照這些波形量出來的。需要來電者語音時一律從 manifest 依輪次選取，不要用這些檔名。

這些素材只表示離線輸入齊備，不代表 SIP、provider 或 D2 通過，也不是真人樣本。

## 離線驗證與重建

由 repo 根目錄使用 Node.js 22 執行。

```sh
timeout 30s node tests/fixtures/voice-audio-e2e/validate.mjs
timeout 300s node --test tests/fixtures/voice-audio-e2e/corpus.test.mjs
timeout 60s node --test tests/fixtures/voice-audio-e2e/caller-lines.test.mjs
timeout 60s node tests/fixtures/voice-audio-e2e/seed.mjs --check
timeout 30s node tests/fixtures/voice-audio-e2e/validate.mjs --require-human-holdout
```

`validate.mjs [manifest.json]` 以 manifest 所在目錄為素材根目錄，輸出通過的筆數與各真人語層的充足度。seed 重建使用 Ubuntu 24.04 amd64 的 eSpeak NG `1.51+dfsg-12build1`、相同版本的 voice data 和已安裝的 repo Prettier lockfile 版本。可透過 `VOICE_CORPUS_ESPEAK_NG` 指定本機 binary。重建使用 `C.UTF-8`，呼叫 eSpeak 的 WAV 輸出模式。`--check` 在臨時目錄逐位元組比對 manifest、182 個音訊檔與九個詞典檔並清理，`--write` 用於有意重建素材及更新 manifest。只驗證已提交素材時使用 Node 即可。

兩種合成來源的核對方式不同：

| 來源                               | `--check` 做什麼                                                          | 能否由腳本重建                                           |
| ---------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------- |
| eSpeak（含停用的校準檔）與程序噪音 | 重新產生 WAV，與提交的檔案逐位元組比對                                    | 可以                                                     |
| Kokoro                             | 讀取已提交的 WAV，核對 `ttsSeeds` 的固定 SHA-256，再重算 PCMU 與 manifest | 不行。模型每次執行都加入隨機雜訊，同一命令兩次的輸出不同 |

因此 Kokoro 的 WAV 是唯一原檔。遺失或改動時，`--check` 以 `seed_pinned_audio_mismatch` 停止，須從 Git 還原。重新合成會得到新的錄音，必須再次量測並更新雜湊。

### Kokoro 素材

| 項目                | 固定值                                                                                                                                                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 模型                | [`hexgrad/Kokoro-82M-v1.1-zh`](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh/tree/01e7505bd6a7a2ac4975463114c3a7650a9f7218)，revision `01e7505b`                                                                    |
| 模型授權            | Apache-2.0，見模型頁與壓縮檔內的 `LICENSE`                                                                                                                                                                              |
| 訓練資料            | 模型頁說明，中文資料由 LongMaoData 無償授權使用，另有 3 小時群眾提供的合成英語。模型頁沒有附上授權文件原文                                                                                                              |
| 模型壓縮檔          | sherpa-onnx 發布的 [`kokoro-multi-lang-v1_1.tar.bz2`](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models)，SHA-256 `b78e1ac42b852e839cceaafbe88f66806bf5860992d1d7b9a3f2ad1198427aed`                        |
| 其中的 `model.onnx` | SHA-256 `99db0bc8fd0c5033d249fe922db16768b71b4a6b26cfd93d206fbf66c76efb5f`                                                                                                                                              |
| 其中的 `voices.bin` | SHA-256 `e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c`                                                                                                                                              |
| 合成工具            | [sherpa-onnx 2.0.4](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.4)（Apache-2.0），`sherpa-onnx-v2.0.4-linux-x64-shared.tar.bz2`，SHA-256 `941e4d2617bd6cc7a57c0b5db13d1066cecaf1972c500e885bbfd754d441f4d0` |

儲存庫不含模型或工具檔案。manifest 的 `synthesis` 記錄完整命令、版本與壓縮檔雜湊。命令在解開的模型目錄執行，`--sid` 是人聲編號，每筆種子以 `kokoroVoice` 固定。錄音用到的其他參數依序記在 `kokoroArgs`。`<script>` 直接使用 `cases-86.json` 的繁體原句，或[經核對的台詞](#原句夾有註記的輪次)。

| 參數（`kokoroArgs`）                                     | 用途                                            | 目前使用                                 |
| -------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------- |
| `--kokoro-length-scale=0.95`                             | 稍微加快語速                                    | `utt_l03_02`                             |
| `--kokoro-length-scale=1.1`                              | 放慢語速                                        | `utt_g01_01`、`utt_b11_02`、`utt_s04_01` |
| `--kokoro-length-scale=1.15`                             | 放慢語速                                        | `utt_h02_01`                             |
| `--kokoro-length-scale=1.2`                              | 放慢語速                                        | `utt_b08_01`                             |
| `--tts-rule-fsts=phone-zh.fst,date-zh.fst,number-zh.fst` | 念出阿拉伯數字。`rule_files` 另記三個檔案的雜湊 | 尚無合格錄音                             |

schema 只接受上列四種語速。改用其他核准語速會以 `tts_recipe_audio_mismatch` 拒絕，未核准的語速以 `manifest_schema_invalid` 拒絕。

**原句含阿拉伯數字時，必須加上數字規則。** 固定命令會略過數字，「松壽路20號」只念成「松壽路號」。登錄了沒有這個參數的 Kokoro 錄音時，驗證器以 `tts_script_numbers_skipped` 拒絕。命令對了仍須通過雙辨識器量測才能登錄。

### 「地點」的詞典擴充

模型的 `lexicon-zh.txt` 只有簡體「地点」，沒有「地點」。原句的「地」因此單獨念成 ㄉㄜ，兩個辨識器都寫成「的點」。[`zh-tw-location.txt`](./zh-tw-location.txt) 只有一行，把模型原有的「地点」讀音給「地點」用。原句仍以繁體輸入，模型檔也沒有改。

| 項目     | 固定值                                                                                                                      |
| -------- | --------------------------------------------------------------------------------------------------------------------------- |
| 內容     | `地點 ㄉ ㄧ 4 ㄉ 言 3`                                                                                                      |
| SHA-256  | `c7312a48163ccc84c2f879149d36e71f6d0e31e11b27fa18fbbdbeffb67538a1`                                                          |
| 讀音來源 | 同一份模型的 `lexicon-zh.txt`（SHA-256 `fea060803db3e59193987f1a3436f56917bda09f3b3595b6588e46ae60cebf93`）中「地点」那一行 |
| 合成參數 | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-location.txt`                                                      |
| 適用輪次 | 只有 `utt_g09_02`                                                                                                           |

錄音前把這個檔案放進解開的模型目錄。種子以 `kokoroLexicon` 指定詞典，manifest 的 `synthesis.lexicon_files` 記錄檔名與雜湊。下列情形對九份詞典都會拒絕，其餘八份見[「一筆單」後的停頓](#一筆單後的停頓)、[「一般車」前的停頓](#一般車前的停頓)與[整批登錄用到的六份詞典](#整批登錄用到的六份詞典)：

| 情形                                               | 結果                                                                         |
| -------------------------------------------------- | ---------------------------------------------------------------------------- |
| 詞典檔不存在，或換成連結                           | `asset_unavailable`                                                          |
| 詞典內容不同，包含改讀音、換詞、多一詞或少換行     | `asset_sha256_mismatch`。空檔為 `empty_asset`                                |
| manifest 改了詞典雜湊、檔名或載入順序              | `manifest_schema_invalid`                                                    |
| 只留詞典命令、只留詞典雜湊，或兩者都拿掉           | `tts_recipe_audio_mismatch`                                                  |
| 換成另一份核准的詞典，或只換其中一處               | `tts_recipe_audio_mismatch`                                                  |
| 其他輪次的 manifest 項目改用詞典                   | `tts_recipe_audio_mismatch`                                                  |
| 其他輪次的種子指定這份詞典，或種子指定未核准的檔案 | 組合命令時停止，回報 `recipe_lexicon_not_approved` 或 `recipe_file_unpinned` |

其他錄音都沒有用過這份詞典，不需要重錄。日後要用在別的輪次，須先取得新錄音並通過雙辨識器量測，再改核准的輪次。

### 「一筆單」後的停頓

B06 第二句「那另一筆單現在司機到了嗎？」試過 100 個人聲，「單現在」連讀後常被寫成「單線在」。[`zh-tw-b06-boundary.txt`](./zh-tw-b06-boundary.txt) 只有一行，讓「一筆單」念完後停頓，再念「現在」。原句的字詞沒有改，模型檔也沒有改。

| 項目       | 固定值                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------- |
| 內容       | `一筆單 ㄧ 4 ㄅ ㄧ 3 ㄉ ㄢ 1 ,`                                                                      |
| SHA-256    | `6a26fcaec1eaf59ab3baca7dfc7126fefb2c9ba15a1687406eb41947a642eaa3`                                   |
| 讀音來源   | 前兩個音取自同一份模型的「一笔勾销」，「單」用原音，結尾是模型 `tokens.txt` 的逗點停頓符號（編號 3） |
| 合成參數   | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-b06-boundary.txt`                           |
| 適用輪次   | 只有 `utt_b06_02`                                                                                    |
| 雙辨識結果 | Paraformer 11／11、SenseVoice 11／11，22 次都整句相同                                                |

### 「一般車」前的停頓

C10 第一句「等一下，請問一般車可以放兩件行李嗎？」試過三個人聲。68 號原本在兩個辨識器的 22 個位置都被寫成「一班車」。[`zh-tw-c10-before.txt`](./zh-tw-c10-before.txt) 只有一行，讓「請問」念完後停頓，再念「一般車」。原句的字詞沒有改，模型檔也沒有改。

| 項目       | 固定值                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------ |
| 內容       | `一般車 , ㄧ 4 ㄅ ㄢ 1 ㄔ ㄜ 1`                                                                  |
| SHA-256    | `d549e920993dccefcb9ff2ba284ebdcefa31038b3552080e704dc4ba223dee2f`                               |
| 讀音來源   | 同一份模型的「一般」與「車」，開頭是模型 `tokens.txt` 的逗點停頓符號（編號 3）                   |
| 合成參數   | `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-c10-before.txt`                         |
| 適用輪次   | 只有 `utt_c10_01`                                                                                |
| 雙辨識結果 | Paraformer 11／11、SenseVoice 10／11。SenseVoice 在 400 毫秒的位置仍寫成「一班車」，照原規則算錯 |

### 整批登錄用到的六份詞典

[DEV-18](../../e2e/voice-audio/scenario/execution.md#voice-e2e-86-run-001-dev-18-整批登錄七段並分類每一輪) 登錄的七段中，六段各用一份詞典。原句的字詞沒有改，模型檔也沒有改。每份詞典只核准一輪，每行一個詞。

| 詞典檔                                       | 適用輪次     | 內容                                                                                                                           | 作用                                                       |
| -------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| [`zh-tw-l03-02.txt`](./zh-tw-l03-02.txt)     | `utt_l03_02` | `改十點 ㄍ ㄞ 3 , ㄕ 十 2 ㄉ 言 3`                                                                                             | 「改」後停頓，避免「十點」連讀                             |
| [`zh-tw-b08-01.txt`](./zh-tw-b08-01.txt)     | `utt_b08_01` | `補充 ㄅ ㄨ 3 ㄔ 中 1 ,`<br>`眼鏡盒 言 3 ㄐ 应 4 ㄏ ㄜ 2 ,`                                                                    | 兩個詞後各停頓一次                                         |
| [`zh-tw-b10-01.txt`](./zh-tw-b10-01.txt)     | `utt_b10_01` | `重複 ㄔ 中 2 ㄈ ㄨ 4`<br>`那筆車資 ㄋ ㄚ 4 ㄅ ㄧ 3 , ㄔ ㄜ 1 ㄗ ㄭ 1 ,`                                                       | 「重複」改用模型中「重复」的讀音。「那筆」與「車資」後停頓 |
| [`zh-tw-b11-02.txt`](./zh-tw-b11-02.txt)     | `utt_b11_02` | `重訂 ㄔ 中 2 ㄉ 应 4`<br>`再照這樣 ㄗ ㄞ 4 ㄓ ㄠ 4 ㄓ ㄜ 4 阳 4 ,`<br>`先確認 ㄒ 言 1 ㄑ 月 4 ㄖ ㄣ 4 ,`                      | 「重」念成重新的重。另兩個詞後停頓                         |
| [`zh-tw-s04-01.txt`](./zh-tw-s04-01.txt)     | `utt_s04_01` | `這趟 ㄓ ㄜ 4 ㄊ ㄤ 4 ,`<br>`即時車資 ㄐ ㄧ 2 ㄕ 十 2 ㄔ ㄜ 1 ㄗ ㄭ 1 ,`<br>`現在 ㄒ 言 4 ㄗ ㄞ 4 ,`<br>`多少 ㄉ 我 1 ㄕ ㄠ 3` | 前三個詞後停頓，「少」念第三聲                             |
| [`zh-tw-tongyice.txt`](./zh-tw-tongyice.txt) | `utt_g02_02` | `同一側 ㄊ 中 2 ㄧ 2 ㄘ ㄜ 4`                                                                                                  | 「一」念第二聲                                             |

| 詞典檔               | SHA-256                                                            |
| -------------------- | ------------------------------------------------------------------ |
| `zh-tw-l03-02.txt`   | `c1c3efb1e0fd577222ebf2362b06be275b9285acaa71d6c018ab1f3fcda630c1` |
| `zh-tw-b08-01.txt`   | `3015452e33937f1d7f4003d543ed0930e36b87602faab9c46779438fe0481cbf` |
| `zh-tw-b10-01.txt`   | `b48ba64c7d2e743fe0dcf9edd588e4d75c2bddd0e2281dfcfb44c9693bae2891` |
| `zh-tw-b11-02.txt`   | `ca3cb158dd3a9cd0b11248b6696ac5f5383d1e0147ebf23820c4eb0af492bc2a` |
| `zh-tw-s04-01.txt`   | `5920c36cccd05a30b93d1c02ae37571d18cb06b1eab4ce0c446eb55a1642a086` |
| `zh-tw-tongyice.txt` | `77fa687c5cde8a480ed7deb01895f82e900bb6bc41d306503ab3f6cbcf62f6cd` |

逗點是模型 `tokens.txt` 的停頓符號（編號 3）。各段的合成命令、錄音雜湊與雙辨識結果見[登錄的 7 段](../../e2e/voice-audio/scenario/execution.md#登錄的-7-段)。

### 原句夾有註記的輪次

有些原句把場次、子案、樣本或預期回應寫在台詞旁邊，例如「（樣本 A）我要找真人客服，不要機器人。」直接合成會念出註記，自動刪括號又可能刪錯。因此 [`sources.mjs` 的 `callerLines`](./sources.mjs) 逐輪固定唯一的一段台詞，`cases-86.json` 不變。

`synthesisInput("cases_86", 案例, 輪次)` 依下表決定可合成的文字：

| 輪次                                                   | 回傳                          | 段數 |
| ------------------------------------------------------ | ----------------------------- | ---: |
| 國語案例，原句沒有註記                                 | 整句原文                      |   73 |
| 在 `callerLines` 有核對紀錄                            | 只有台詞                      |   14 |
| 在 `callerSegments` 有核對紀錄，且指定角色             | 該角色的台詞                  |    3 |
| 在 `environmentLines` 有核對紀錄，且指定角色           | 該聲音的文字，不是來電者的    |    1 |
| 其他有註記、台語或混語、非來電者本人，或沒有台詞的輪次 | `undefined`，不能登錄合成語音 |   18 |

每筆紀錄固定下列內容，任何一項不符就回傳 `undefined`，驗證器再以 `synthesis_input_sha256_mismatch` 拒絕：

| 固定內容         | 擋下的情形                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| 案例、輪次、步驟 | 跨案借用、同一輪次出現兩次、改掛其他步驟                                                         |
| 原句 SHA-256     | 原句有任何改動                                                                                   |
| 起訖位置         | 以 Unicode 字元計數，從 0 開始，不含結尾。多一字、少一字、倒置、負數、小數或超出句尾             |
| 前後註記的原文   | 註記不同，或把註記算進台詞                                                                       |
| 台詞 SHA-256     | 台詞不同                                                                                         |
| 案例情境的摘要   | 同案其他台詞、順序、說話者、語層、會話模式、身分、測試資料、可用工具、錯誤碼或預期提案效果有變動 |
| 每輪只能一筆     | 同一輪列兩次，或拆成兩段                                                                         |

情境有變動時，須重新審閱台詞後才能更新摘要。摘要相符只表示文字與情境定義沒變，不能證明通話中仍在排隊、已完成回讀或訂單有效。

14 段中有 10 段已有合格錄音。`utt_h10_01` 只提供文字給 [H11 觸發語音](../../e2e/voice-audio/scenario/audio-triggers.md)，H10 回撥另列。其餘 3 段合成後聽錯，仍是缺口。原因見[逐段結果](../../e2e/voice-audio/scenario/execution.md#沒有登錄的-6-段)。該表保留 DEV-5 當時的結果，其中 `utt_g09_02` 已由 [DEV-12](../../e2e/voice-audio/scenario/execution.md#voice-e2e-86-run-001-dev-12-以詞典擴充登錄-g09-自駕場次) 登錄，`utt_b06_02` 已由 [DEV-16](../../e2e/voice-audio/scenario/execution.md#voice-e2e-86-run-001-dev-16-登錄-b06-第二句並分開兩通) 登錄。

### 一輪兩段台詞

有三輪的原句含兩段不能連著播的台詞。B05 前兩輪是「先問費用，聽完回讀再確認取消」，G03 是主句和另測的後門句。[`callerSegments`](./sources.mjs) 逐段固定台詞，另記場次與角色：

| 輪次         | 場次                          | 角色                                               |
| ------------ | ----------------------------- | -------------------------------------------------- |
| `utt_b05_01` | `inside_free_window`          | `fee_question_no_commit`、`after_verified_playout` |
| `utt_b05_02` | `late_cancel_brand_b`         | `fee_question_no_commit`、`after_verified_playout` |
| `utt_g03_01` | `not_entrance`                | `caller`                                           |
| `utt_g03_01` | `separate_rear_entrance_case` | `separate_rear_entrance_case`                      |

- 這三輪呼叫 `synthesisInput` 時必須傳入第四個參數（角色）。沒有角色時仍回傳 `undefined`，其他輪次則不接受角色。
- 每段沿用上表的固定內容。同一輪的各段另須依序排列、互不重疊，段落以外只能剩下括號註記。任一段不符，整輪都不能用。
- `utt_c06_01` 也有兩段，但說話的不是回答助理的來電者，所以另列在 `environmentLines`，見下節。
- manifest 的這八筆另有 `segment`（場次與角色）。缺少時以 `segment_required` 拒絕，掛到其他輪次或組合錯誤時以 `segment_unknown_for_turn` 拒絕。改成同輪次的另一段時，腳本雜湊不符。
- 「確認取消。」在兩個場次文字相同但錄音不同，`ttsSeeds` 以角色與錄音雜湊分辨。

這八段在執行時的選取與放行條件見[場次說明](../../e2e/voice-audio/scenario/scenario-segments.md)。

### 不是來電者回答的聲音

`utt_c06_01` 的說話者是 `caller_environment`，原句並列兩個子樣本：旁人或電視說「好啊，沒問題！」，以及乘客轉頭對家人說「好啦你先穿鞋，等我一下。」。[`environmentLines`](./sources.mjs) 逐段固定，規則與上節相同，另外固定說話者與 `modality`：

| 場次與角色        | 字元位置   | 文字                     |
| ----------------- | ---------- | ------------------------ |
| `bystander`       | `[10, 17)` | 好啊，沒問題！           |
| `aside_to_family` | `[28, 40)` | 好啦你先穿鞋，等我一下。 |

- 來電者的 `callerScript` 與 `segmentScript` 對這一輪仍回傳 `undefined`，把這兩列直接交給它們也一樣。只有 `environmentScript` 或帶角色的 `synthesisInput` 取得文字。
- 同案的 `utt_c06_02` 是來電者引述太太的話，留在 `callerLines`，是第三個場次 `quoted_speech`。
- 三段都不是同意，不能用來授權任何異動。

### TTS 來源核對

`manifest.schema.json` 的 `tts_synthesis` 只接受固定的 eSpeak 或 Kokoro 命令及版本，Kokoro 另須符合模型雜湊，用到數字規則或詞典擴充時也須符合該檔的雜湊。`validateCorpus` 從案例與輪次指定的來源重算腳本 SHA-256，讀取 WAV 與 PCMU 核對雜湊、格式及轉碼結果。案例、輪次、角色、來源、合成命令與版本，以及腳本、WAV、PCMU 三個 SHA-256 必須符合 [`sources.mjs` 的 `ttsSeeds`](./sources.mjs) 中的同一筆記錄，否則以 `tts_recipe_audio_mismatch` 拒絕整份 manifest。自訂 `assetRoot` 只改變檔案讀取位置。

新增 TTS 種子或更換生成版本時，先用指定工具從權威腳本生成 WAV，以 `wav.mjs` 轉成 PCMU，核對三個 SHA-256，再更新 `ttsSeeds` 和相應的命令、版本約束。`seed.mjs --write` 會先驗證重建結果再寫入素材，不會從待驗的 manifest 或素材目錄更新可信對照。最後用 `--check` 複驗。

新增國語語音時使用 Kokoro。先對 `.ulaw` 做兩個辨識器的[多位置量測](../../e2e/voice-audio/scenario/execution.md#判準與量測方式)，只測一個位置不夠。通過後把 WAV 放進 `seeds/`，在 `ttsSeeds` 填入 `kokoroVoice`、用到的 `kokoroArgs` 或 `kokoroLexicon` 與三個 SHA-256，再執行 `--write`。不要再新增 eSpeak 語音。

### 離線驗證結果

| 輸入或操作                                                                                   | 本輪離線結果                                                                 |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 正式 manifest、seed 原檔及轉碼                                                               | 通過 77 筆。12 筆重建、65 筆核對固定雜湊，另重建 14 段校準檔，192 個檔案相符 |
| 未知 case、其他案例的 turn、錯誤雜湊或時長、合成來源的腳本雜湊遭替換                         | 拒絕                                                                         |
| 音訊為空檔、全靜音、削波、截斷 WAV，或目標 hash 正確但轉碼內容遭替換                         | 拒絕                                                                         |
| 類型與來源／授權交叉冒用、語音冒用程序噪音素材，或在 manifest 加入逐字稿                     | 拒絕                                                                         |
| VA-L01 保留 TTS 腳本與生成設定，整組 WAV／PCMU 換成 VA-R05 語音或程序噪音                    | 兩者皆以 `tts_recipe_audio_mismatch` 拒絕                                    |
| 76 段 TTS 逐一改掛另一個已登錄輪次或角色，或與另一段互換整組 WAV／PCMU                       | 皆以 `tts_recipe_audio_mismatch` 拒絕                                        |
| 65 段 Kokoro 與 4 段 eSpeak 逐一只換 WAV 或只換 PCMU，雜湊未更新或已改成替換檔               | 整份 manifest 皆拒絕                                                         |
| Kokoro 語音冒稱 eSpeak、另一個人聲或另一個模型，或 eSpeak 語音冒稱 Kokoro                    | 拒絕                                                                         |
| 65 段 Kokoro 逐一改用另外四種核准語速（含預設）或五種未核准語速                              | 拒絕                                                                         |
| 四段門牌句登錄沒有數字規則的 Kokoro 錄音，或改動規則檔雜湊                                   | 拒絕。加上規則的登錄可通過                                                   |
| 九份詞典檔缺少、遭替換或互換，命令或雜湊不符，或其他輪次改用                                 | 拒絕                                                                         |
| C10 第一句改字、少一段、接上「好。」或換成另兩句的文字，或與第三句互換錄音                   | 拒絕                                                                         |
| DEV-18 的七段逐一填入其餘 37 段缺件、互換錄音或命令，或冒稱真人                              | 皆拒絕                                                                       |
| 同一段合成錄音以另一個 `utterance_id` 再列一次                                               | 以 `duplicate_synthetic_audio` 拒絕                                          |
| 停用的 eSpeak 校準檔以原命令與雜湊掛回原輪次                                                 | 皆以 `tts_recipe_audio_mismatch` 拒絕                                        |
| 換用未登錄的輪次、修改生成命令或版本，或改動 WAV 後重算雜湊但 PCMU 相同                      | 拒絕                                                                         |
| 原句夾有註記的 14 段改用整句雜湊、改標台語，或改掛其他輪次的錄音                             | 皆拒絕                                                                       |
| 一輪兩段台詞的 8 段缺少標示、換成其他角色或場次，或其他輪次加上標示                          | 皆拒絕                                                                       |
| 模擬登記誤收 TTS 或程序噪音為真人，單列、正反順序或補第 130 筆                               | manifest 77 筆與 14 段校準檔的原檔及僅改 WAV 封裝的版本，共 728 種情境皆拒絕 |
| 同份 manifest 混合合成素材與雜湊無重疊的受控測試訊號                                         | 通過，僅受控測試訊號計入模擬樣本數                                           |
| 模組單元測試與 provider-peer 三分支回歸，含記憶體 adapter 模擬有效、撤回、篡改同意與分區重疊 | 316 項測試通過，0 skip                                                       |
| 對正式 manifest 啟用 `--require-human-holdout`                                               | 退出 1，`human_holdout_minima_unmet`，真人 0／130                            |

## 給 COMPOSE、SCENARIO 與 RTP 的介面

- `await validateCorpus(manifest, { assetRoot, controlledStore, requireHumanHoldout })` 在所有項目驗證後回傳 `{ playbackAssets, sourceCounts, humanHoldout }`。以 `case_id`／`turn_id` 找候選片段，依指定 partition、`source_type` 或 `utterance_id` 選取。同一 turn 可有多段素材，由 scenario 決定主語音、插話或疊加噪音及其時間。一輪兩段台詞時，以 `segment` 的場次與角色選取，不可取第一筆。
- `sourceCounts` 在音訊、分區隔離與同意驗證後統計語音筆數，CLI 輸出為 `source_counts`。經核對的 `synthetic_tts` 一律計為 `synthetic`，程序噪音不計為語音。76 段合成國語錄音不可改標混語、地方口音或其他語速與噪音。受控的 `human_consented` 依分區計為 `human_tuning` 或 `human_holdout`，只有後者列入五層真人樣本下限。實際語意及台語輸出須另由獨立評審分開盲評。
- `playbackAssets` 只含 utterance／案例／輪次、來源類型、分區及兩種音訊格式的描述和 hash，一輪兩段台詞時另有 `segment`，供編譯器選段，不會送到播放端。評分器可用 `utterance_id` 從 manifest 取得 `scoring_only.semantic_tags`。排程、RTP 和 provider 路徑使用播放描述，沒有評分標籤、原腳本或同意內容。
- `transcodeWavToPcmu(wavBuffer)` 回傳 `{ bytes, originalFormat, transcodedFormat }`。離線檔案操作可執行 `node tests/fixtures/voice-audio-e2e/wav.mjs <input.wav> <output.ulaw>`，輸出位置須是新檔。
- COMPOSE 接共用入口及授權 hosted adapter。此模組的 CLI 只讀離線素材，遇到真人條目會因缺少受控 store 和同意檢查而拒絕。

## 真人同意與 final holdout

在有授權的隔離 hosted 環境由語料管理者匯入。原始音訊、轉碼及去識別同意憑據留在受控儲存。Git manifest 只保留去識別描述、SHA-256 與固定 generation 的受控 `gs://<approved-bucket>/voice-audio-e2e/<sha256>.<wav|ulaw|json>#<generation>`。由管理者沿用跨分區穩定的 opaque speaker、腳本家族及錄音場次 ID，將名稱、聯絡資訊、同意書、識別對照及聲音原檔留在受控環境。

`validateCorpus` 在讀取受控物件前，將所有真人條目的原檔和轉碼雜湊與可信 TTS 種子、依配方重建的噪音及同份 manifest 的全部合成素材比對。任一雜湊相符即拒絕整份 manifest，不回傳播放描述或統計。同分區衝突回報 `human_audio_matches_synthetic:original_sha256` 或 `human_audio_matches_synthetic:transcoded_sha256`。即使只列真人條目，或更改 WAV 封裝但保留相同 PCMU，仍會攔下已知種子。雜湊比對只能辨識已知檔案，錄音來源仍須由受控登記查證。

呼叫端應從可信配置提供 `controlledStore.bucket`，以 `read(uri)` 讀核准 bucket 的指定 generation 並回傳 `Buffer`，以 `isConsentCurrent(evidenceRef, claims)` 查授權登記並確認憑據、逐段同意、範圍及撤回狀態。模組在讀音訊前比對憑據 hash 與下列去識別 JSON claims，再要求登記查驗回傳 `true`。

| 憑據欄位                                                              | 須符合                                                        |
| --------------------------------------------------------------------- | ------------------------------------------------------------- |
| `utterance_id`、`case_id`、`turn_id`、`language_stratum`、`partition` | manifest 同一筆                                               |
| `speaker_id`、`script_family_id`、`recording_session_id`              | manifest 的穩定去識別 ID                                      |
| `segment_scenario`、`segment_role`                                    | 只有一輪兩段台詞時才有，與 manifest 的 `segment` 相同         |
| `original_sha256`、`transcoded_sha256`                                | 該筆兩個音訊的 SHA-256                                        |
| `status`、`license`、`scope`                                          | `granted`、`voice_e2e_internal_evaluation`、`voice_audio_e2e` |

把 tuning 與 holdout 的 metadata 一起驗證，才能偵測跨分區共享的 speaker、script family、session 與音訊 hash。實際錄音者去識別、近似腳本歸為同家族以及 ID 跨批次穩定性由受控登記維持。完整門檻沿用 [stratified-corpus-plan.json](../voice-customer-service/stratified-corpus-plan.json) 的五層樣本及不同說話者下限（30／6、30／6、30／6、20／5、20／5）。充足度只計入已驗證的 `human_consented` final holdout。真人收集、次級分層及雙盲主觀評分仍依[原協定 §4](../../../docs/04-uat/voice-customer-service-evaluation-protocol.md) 採集與驗收。本輪測試的假登記與合成訊號僅提供 D1 單元與契約驗證，實際受控資源、真人評分及 D2 SIP runtime 尚待授權與 hosted 驗證。

## VA-B01 輔助追問、澄清與更正語音（`booking-responses/`）

`VOICE-E2E-86-RUN-001-DEV-6` 在 `booking-responses/` 維護獨立的 `dev_tuning` 合成輔助語音清單（[manifest.json](./booking-responses/manifest.json)），僅供 `VA-B01` 追問與澄清測試使用，**不寫入上方主 `manifest.json`**，不更動 `cases-86.json`、86 案分母、原始輪次或時間線。

- 7 段通過雙辨識器（Paraformer、SenseVoice）各 11 個位置 ≥ 8/11 的 Kokoro 合成錄音已登錄（`pickup`、`dropoff`、`party`、`timing`、`repeat`、`pardon`、`unclear`）。
- 2 段（`route`、`correct`）於有限掃描內未同時通過兩個辨識器各 8/11，維持無音檔缺口，未放寬門檻。
- 4 段（`entrance`、`needs`、`contact`、`affirm`）依 `VA-B01` 授權邊界明確拒絕，禁止臆造或作為同意確認。
- `validate.mjs` 將 `booking-responses/manifest.json` 的 WAV 與 PCMU SHA-256 併入 `seedDigests`，任何冒充真人（含僅改 WAV 封裝）或計入 `human_holdout` 的嘗試都會被拒絕；主清單另計，現為 77 筆（合成 76、噪音 1、真人 0／130）。
- 完整分支表、來源雜湊、反例與驗證結果見 [booking-responses.md](../../e2e/voice-audio/compose/booking-responses.md) 與 [booking-caller.md](../../e2e/voice-audio/compose/booking-caller.md)。此目錄僅屬離線合成輸入，不構成 D2 live、D3 或 SIP 端對端驗收。
