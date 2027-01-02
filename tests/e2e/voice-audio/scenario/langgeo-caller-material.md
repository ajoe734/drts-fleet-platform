# 語言與地點來電素材讀回

`VCS-LANGGEOQA-001-DEV-4` 支援 F20 電話叫車的資料正確性檢查，涵蓋上車點、門牌、時間、否定和語別。接回 `VCS-LANGGEOQA-001` 驗收 3 的 `unexecuted_cases_explicit`。前版 `b92928433b` 查的是 `resolve_location` 證據，無法補足來電聲音。

## 來源及邊界

開發 VM 初測基準為 `36d34e0b9338b81ab1a496c1c3bf43a2837ed25f`。退修時核對 `origin/dev` 的 `e6a6264020bd473aa62bb5c4537b04d2327eb408`，案例、語料庫、時間線和共用判準沒有變動。以 [cases-86](../../../fixtures/voice-customer-service/cases-86.json) 的 12 案為準，[來源讀回](./langgeo-caller-material.mjs) 比對 [callerScript 和 synthesisInput](../../../fixtures/voice-audio-e2e/sources.mjs)、[validateCorpus](../../../fixtures/voice-audio-e2e/validate.mjs) 和 [compileAllCases](./timeline.mjs)。與 `7f4598c1eb677f72175f2704894574b3c2584059` 的兩份盤點逐段核對，86 案仍缺 50 段，語言地點組原缺 20 段，扣掉 DEV-13 的 G03 第一輪後這 19 段全缺。未重製其他卡的片段。原有 59 段合成語音，真人 tuning 和 holdout 各 0，未更改原 77 案 D2 義務或任何 D3 分母。

`sourceRows` 保留原步驟、完整原文及 SHA-256、原分層和證據層級，另列已核對的國語台詞及雜湊。12 案的內容摘要含同案其他步驟、角色、順序、語層和場次，變更後須重查。缺件以正式編譯的 `gaps` 為準。`inventory` 不向播放器提供資產，不授予 ready，每段保持 `not_run`。已登錄的相鄰錄音只列在 `adjacent`。若後續合入原件，先跑不帶參數的讀回，查看 `registered` 內正式編譯選中的兩個雜湊，重新核對該檔的量測。不得用本次其他錄音的分數。合成入口拒絕重製已登錄輪次。

## 台語、混語和缺台詞的 13 段

上一輪的三段無註記、九段含註記或括號、一段純說明，本輪正式 `synthesisInput` 仍全部回傳 `undefined`。沒有授權方言聲源。下表為核稿和收音要求，原文從每列 `original` 讀回，不能朗讀表中的摘要或把註記當台詞。

| 原輪次       | 來源拒收依據與最小補件                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `utt_m01_01` | 無註記的句內混語。按原句收國、台、英語切換，保留 7-ELEVEN、排除全聯、Costco、明早九點和兩人。                                              |
| `utt_m02_02` | 有「台語」前綴。核定前綴後的台語原句，保留示例市立醫院、一台輪椅。與第一、三段在同一任務切換，第三段確認仍須等有效回讀。                   |
| `utt_m03_01` | 無註記的台語。收後禮拜三、下晡三點半、四人、行李兩咖及路頭對面，不替乘客解日期歧義。                                                       |
| `utt_m03_02` | 先核定數字對照樣本的台詞範圍。台語七與十點、四與十人、三百五與三千五三組都要保留。                                                         |
| `utt_m04_01` | 回讀後的混語更正。去除回讀提示前須核稿，保留八點否定和改九點半，開頭「好啦」不能截成確認。                                                 |
| `utt_m04_02` | 反問和否定有註記。核稿後收混語「免轉真人」、反問取消及改地點的完整語意。                                                                   |
| `utt_m06_01` | 無註記的台語請求，收不習慣國語、要求台語、明仔載九點及示例醫院。第二步屬評測者，須另作輸出盲評。                                           |
| `utt_m07_01` | 台語標籤不是台詞。核定台語請求、示例醫院與明仔載九點，後續兩個子案分開。                                                                   |
| `utt_m07_02` | 子案 A 願意接受國語回覆，仍在台語層。核定可聽懂及繼續訂車，不能據此改成國語錄音。                                                          |
| `utt_m07_03` | 子案 B 聽不懂國語。核定求助台詞，排除箭頭後轉接指令，不能接在 A 之後播。                                                                   |
| `utt_m08_01` | 子案 A 是關閉輸入轉錄的混語。核定「彼爿」、便當店和示例醫院，勿念設定。                                                                    |
| `utt_m08_02` | 子案 B 只有 ASR 異文、正規化及工具預期，沒有單一台詞。先由案例方提供可核對的原始乘客句及語別區間，再收音。不可引用異文、推論地點或借用 A。 |
| `utt_g10_01` | 台語、地名與英語品牌混語。先決定括號「高鐵台南站」是否為聲音內容，核定成大醫院門診大樓、Starbucks 門口和目的地的原話。                     |

每列均需由原授權流程在隔離環境依 [真人規範](../../../fixtures/voice-audio-e2e/README.md#真人同意與-final-holdout) 補件。依讀回的 `stratification` 保留語別、年齡、口音、語速、背景、電話頻寬與分區。綁定 caller、案號、輪次、核稿區間、原文與錄音，保留未削波 PCM16 WAV、正式工具產生的 8 kHz 單聲道 20 ms PCMU 及各自 SHA-256。每段須有當前有效的同意、授權範圍、去識別說話者、腳本家族和錄音場次，分開 tuning 與 holdout。只由受控登記核實，原音與同意書不上 Git。獨立語意標註、母語評分與實體線路留在母卡。本卡不取得或播放真人聲音。

## 國語六段的判定方式

`695beacca03e717d00e156482cb2711a78dbe09e` 先固定必要詞。M02 第一段沿用 `spans/speech/criteria.json`，G02、G06、G07 沿用 `coverage/worker-criterion.json`，兩處均在主工作區 `.local/voice-closeout-20261226/`。G09 第一段沿用 `.local/voice-e2e-86-run-001-dev-5/20261227/criteria.json`。M02 和 G09 只讀正式 `callerLines` 已核對的區間。其餘四段用完整原句。

- [量測工具](./langgeo-caller-material-measure.py) 使用 [speech-eligibility-measure.py](./speech-eligibility-measure.py) 固定的離線 Kokoro、模型、字典、規則檔和兩個辨識器。以 [wav.mjs](../../../fixtures/voice-audio-e2e/wav.mjs) 轉碼，每段 PCMU 前後對稱加 0 到 1000 ms 靜音，間隔 100 ms，兩邊各量滿 11 格。沒有提前停止或挪用別次錄音的結果。
- [原判準](./speech-eligibility.md) 的 `judgeRecord` 重算兩個引擎的命中格數，各須至少 8 格。G02 第二句短，須全文一致。長句須包含全部必要詞。同音、否定、時間及門牌檢查不放寬。另列 `faithful`，交回前要求兩邊全文各至少 8 格相符，防止漏字。標點和繁簡依原規則處理，增加這批原句的繁簡字對。「五十八號」只計門牌值診斷，不給「58號」得分。
- `command_supported` 檢查 [正式 schema](../../../fixtures/voice-audio-e2e/manifest.schema.json) 內的命令格式。1.15、1.3 等語速僅供診斷。即使分數足夠且命令符合，仍須核對原檔、重播與登錄。
- G09 場次 A 叫一般計程車，場次 B 是已登錄的 `utt_g09_02` 自駕接駁。沿用 [DEV-12 的限制](./execution.md#voice-e2e-86-run-001-dev-12-以詞典擴充登錄-g09-自駕場次)，兩通各有獨立的通話與 session，B 的「同一個地點」須由原流程另行核實位置來源。`checkG09Calls([a,b])` 僅對兩筆 [executeCase](./execution.mjs) 的 play 指令做離線核對，拒絕共用識別、倒序、錯案、共用音訊或替換已登錄 B。這個檢查不會讓目前的單通執行器自動分場。

## 逐段對帳與原檔

六段合計十組 WAV 和 PCMU，共 220 格。只有 `utt_g02_02.tongyice.v68.1` 達到雙辨識門檻，尚待原 writer 開放該輪詞典並登錄。其餘九組保留拒收。每組獨立判定，不跨檔或跨引擎拼接最佳格。

| 原輪次       | 前次失敗與這次選擇                                                                                                              | 本次結果及最小補件                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `utt_m02_01` | 先前四種聲音的地點 0/88，12 月 29 日 `dec29/control-and-speech/m02-prosody` 改停頓也為 0/88。沿用預約較清楚的 90 號改放慢 1.1。 | 預約及明天早上九點各 22/22，從示例火車站出發 0/22。原卡須決定「示例火車站」的地名寫法或出發地判準。                                                     |
| `utt_g02_01` | DEV-3 試 4 種聲音，示例市中正路誤辨。試曾改善 G01 路口句的 93 號和 1.1。                                                        | 民生路口、便當店前面、不知道門牌幾號、不知道東西南北各 22/22，示例市中正路 0/22。原卡須決定「示例市」的寫法或第一條路的判準，保留市名及路名。           |
| `utt_g02_02` | DEV-3 試 24 種聲音，68 號為 1/11 和 11/11。放慢 1.15 仍誤辨超上、測，1.1 兩邊都不足。改用同一聲音、預設速度與「同一側」詞典。   | 兩邊全文各 11/11。原 writer 須核准本段詞典與原件，僅能接在 `evt_g02_q` 後。首段仍缺，整案未執行。                                                       |
| `utt_g06_01` | DEV-3 試 4 種聲音，嬤、味、冰誤辨。另試 78 號 1.15 和 93 號 1.1，分辨連音是否改善。                                             | 已經關門十年、直接派車來各 44/44，老阿嬤古早味冰店前面 0/44。仍有「阿妈」「卫兵」等同音，需店名與相對位置均正確的原句錄音和同檔雙辨識結果。             |
| `utt_g07_01` | DEV-3 試 4 種聲音，市話、智慧型、示例都誤辨。改用 93 號 1.1 放慢長句。                                                          | 不能傳定位 21/22，其他三個必要詞各 0/22。原卡須決定「示例農會超市」的地名寫法或判準，仍須核對對面郵局門口、家裡市話和沒有智慧型手機。                   |
| `utt_g09_01` | 固定命令漏讀 58，舊 68 號數字規則可讀出。試 93 號加規則及 1.3，另以 78 號加規則、正常速度對照。                                 | 兩組門牌值與巷口路邊均 44/44，示例文華路58號及叫一般計程車各 0/44。原卡須決定「示例文華路」的地名寫法及「58號／五十八號」的數字判準，仍須逐字核對車種。 |

### 地名和門牌的共同限制

退修前合併 DEV-9（含 trial）、DEV-10（含登錄檔重測）和本卡九組原始紀錄，依 PCMU SHA-256 去重，重複的兩組逐格結果相同。406 段共 2,714 格（SenseVoice 570、Paraformer 2,144，含提前停止的舊量測），「示例」和阿拉伯數字 `[0-9]` 各出現 0 次。以 `scoreTake` 單獨替換 G09 的「58號」為「五十八號」，其餘字全對，門牌值各 11/11，含門牌的地址詞仍各 0/11。

因此 M02 第一段、G02 第一段、G07、G09 第一段均先由原卡決定上表列出的寫法或判準。現有證據不支持以再錄音或換聲音作為最小補件。決定前維持 `speech_rejected`，不接受同音詞或數字換寫。若日後有核定變更，須重新綁定原句、判準、音檔與雙辨識結果。

### G02 第二句的詞典與登錄限制

`lexicon-zh.txt` 先切出「同一 ㄊ 中 2 ㄧ 1」，只補「一側」仍會把「一」念成第一聲。依原詞表「一侧 ㄧ 2 ㄘ ㄜ 4」的第二聲變調，對原句「跟超商同一側那家。」增加整詞。保留 68 號聲音、預設速度和原判準 `ff7b875568887c700dba6f949223ed336ff4ac8026b341e220eebb08f639426d`。

- `--plan utt_g02_02:tongyice:68:1` 輸出 `lexicon` 和 `record.synthesis.lexicon_files`。檔名 `zh-tw-tongyice.txt`，內容僅 `同一側 ㄊ 中 2 ㄧ 2 ㄘ ㄜ 4` 一行，UTF-8，末尾一個 LF。SHA-256 為 `77fa687c5cde8a480ed7deb01895f82e900bb6bc41d306503ab3f6cbcf62f6cd`。原件保存在下述 `$E/zh-tw-tongyice.txt`。
- `synthesis_options` 在私有暫存目錄重建並驗雜湊，沿用模型及兩本原詞典，順序為 `--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt,zh-tw-tongyice.txt`。不寫入共用模型。重播以原 WAV 重新轉碼，使用兩個辨識器重做 22 格。
- `scoreTake` 先比完整配方與詞典雜湊，才以基礎設定呼叫 `judgeRecord` 核對原始觀測。輸出保留實際合成命令。正式 schema 及 `sources.mjs` 目前只允許 G09 的 `zh-tw-location.txt`。本段 `faithful=true`、`command_supported=false`，分類為 `unsupported_recipe`，維持 `not_run`。待 `VOICE-E2E-86-RUN-001` 原 writer 按 [DEV-12 詞典流程](../../../fixtures/voice-audio-e2e/README.md#地點的詞典擴充) 限本段開放，再核對與登錄。

### 逐檔雜湊

下表每個辨識器的分母都是 11，檔案位於主工作區 `.local/VCS-LANGGEOQA-001-DEV-4/records/`。以檔名主體加副檔名尋找原件。原句及台詞 SHA-256、先前缺件原因、配方、各詞命中數及來源提交見同目錄上層的 `report.json`，其 SHA-256 為 `b866f4acc332a81f011aee4de8038fc7de6e3c1baac15d1fa697e78a3a2e945c`。逐格原文見各組 JSON。

| 檔名主體                          | SenseVoice | Paraformer | WAV SHA-256                                                        | PCMU SHA-256                                                       |
| --------------------------------- | ---------: | ---------: | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `utt_m02_01.slow-1.1.v90.1`       |          0 |          0 | `852c1d5d915c64f21b6b481e11e984db94af2f9525867163c75513b735f13e0f` | `059b38df1af0fa4e57bc13525f18a421876d7a1fca5a1c3c9cb4953e61b029c8` |
| `utt_g02_01.slow-1.1.v93.1`       |          0 |          0 | `8f374ce3124f274113333d9b73610ed38c1f22a1ee417b77f95ea5651c1da5cb` | `bc08fc4818a25706a0a009f1f009ee0dc6f4d20fec7955a661128e81ea97e527` |
| `utt_g02_02.slow-1.1.v68.1`       |          4 |          5 | `0b163804947d8343f13a8b959a2b8e26489e0572da2c378b607460d6dc092424` | `44b2314e7db8a18f2e9eeb5d38cf1bff698391a6ae96fb9ead9156422795a292` |
| `utt_g02_02.slow-1.15.v68.1`      |          5 |         11 | `33fb049635753e847eeb38204d61e66c3de84af574cf3913b711b0a46fd2c8aa` | `ea38e3fd63e3baaf9a3bb2b088d44a8345cb9bfd1bf910c1457e3e3160ed8090` |
| `utt_g02_02.tongyice.v68.1`       |         11 |         11 | `bc3a9958c989b082b1b9ca86c531d1e950c4807be69e9b567f5f0d1b763ed700` | `ede88abc2752c588585d313b4279104084383682f1c19425d238e36d91ef5dab` |
| `utt_g06_01.slow-1.1.v93.1`       |          0 |          0 | `af5ea44fdacd24bf4bdef796abf04a699a9f5d546577ba6c8efb887213b8cf52` | `30df7bc5c786d6c48910fd2a92f3ebcb65b0bd912a92b5c6d362e7a83225229f` |
| `utt_g06_01.slow-1.15.v78.1`      |          0 |          0 | `beaf997a7ed94bdded79fe60af4bbca47d5acab82ab343c144f4af0bb541eb91` | `6b884284f1162d7dd7610b6cc159bd5b265191be2cdf8e61b69b1b2445ffa4a1` |
| `utt_g07_01.slow-1.1.v93.1`       |          0 |          0 | `48f7db998109dbbc63438711480a227731d24879fd0a8dd53effed8801c0d702` | `13a336425675814ece3f0af5588ca0e209fe84ba9640f166705ad801b12f45e4` |
| `utt_g09_01.rules-slow-1.3.v93.1` |          0 |          0 | `c34fadb3feefe787accc49cc97b096e73053bd7b9f1abd66fc98f8a24df46470` | `7e4f4a7b0eaa728ee9bd44b4aba1b60c9132d2931f112036ff1f49a575d74dda` |
| `utt_g09_01.rules.v78.1`          |          0 |          0 | `d158bd6f1f76443451a9ed102bcda31fc7f2ef81b02304d31bf0696f636b0c15` | `abe2e677633deb3fab70db1535027da100be73cc7b21df5dfbbd1ef908661e53` |

## 離線重跑與交接

在本卡 worktree 執行。主工作區只提供唯讀舊盤點、離線模型和本卡私有證據目錄。Node.js v22.23.2、Python 3.12.3。一般 CI 不需要語音模型或 VM 檔案。

```bash
P=tests/e2e/voice-audio/scenario/langgeo-caller-material
timeout 90s node --test "$P.test.mjs"
timeout 60s node "$P.mjs"
timeout 30s node "$P.mjs" --plan utt_g02_02:tongyice:68:1 utt_g09_01:rules:78:1
```

在原 VM 以保存的位元組驗證。先看 `df`，低於 20 GiB 停止，錯開即時 SIP 作業。語音處理採低優先序、單執行緒。需已有 sherpa-onnx 2.0.4 的 CLI 和 Python wheel、Kokoro v1.1、SenseVoice、Paraformer、OpenCC 和 NumPy。沿用原工具檢查模型與詞表，不下載模型。

```bash
df -h /
L=/home/lupin/workspace/drts-fleet-platform/.local
E="$L/VCS-LANGGEOQA-001-DEV-4"
R="$L/voice-e2e-continuation-20261230/report"
PY="$HOME/.cache/drts-voice-001/venv/bin/python"
tools=(--tools /tmp/voice-dev10-tools --paraformer "$L/voice-closeout-20261226/coverage/cache/paraformer")
(cd "$E" && sha256sum -c SHA256SUMS)
timeout 90s node "$P.mjs" --previous "$R" --records "$E/records" --expected 638f79b4a0641cf31c217e60afd2a2205f9d79f8e03c72b623906fa17b40aa84 | cmp - "$E/report.json"
timeout -k 90s 2400s nice -n 19 "$PY" -B "$P-measure.py" "${tools[@]}" "$E/records" --replay
```

`--previous` 逐案核對兩份舊盤點的 SHA、原責任、分層和缺件原因。`--records` 讀完六段的全部嘗試，每組為 `<attempt_id>.json`、`.wav` 和 `.ulaw`。逐筆驗原句、命令、規則、詞典雜湊、量測格、檔案雜湊及重新轉碼的一致性。缺組、重複聲音、殘檔、未量滿或紀錄自帶判定都拒絕。`--expected` 固定依檔名排序後每份原始 JSON 的 SHA-256 陣列，以 `JSON.stringify` 編碼再取 SHA-256。可偵測篡改文字或連同檔案一起改寫的雜湊。`--replay` 再從 WAV 轉碼與雙辨識，逐格比對，不覆寫原檔。讀回成功表示量測可復核，拒收仍是拒收。

要重製，使用新目錄。參數依序是輪次、配方、Kokoro 聲音編號及次數。Kokoro 有隨機性，重製後必須重新量測，不能沿用舊雜湊。

```bash
umask 077
OUT=$(mktemp -d "$E/new.XXXXXXXX")
timeout -k 90s 2400s nice -n 19 "$PY" -B "$P-measure.py" "${tools[@]}" "$OUT" \
  utt_g02_02:tongyice:68:1 utt_g02_02:slow-1.15:68:1 utt_g09_01:rules-slow-1.3:93:1 \
  utt_m02_01:slow-1.1:90:1 utt_g02_01:slow-1.1:93:1 \
  utt_g06_01:slow-1.15:78:1 utt_g07_01:slow-1.1:93:1 \
  utt_g02_02:slow-1.1:68:1 utt_g06_01:slow-1.1:93:1 utt_g09_01:rules:78:1
timeout 90s node "$P.mjs" --previous "$R" --records "$OUT"
```

由 `VOICE-E2E-86-RUN-001` 的原 writer 逐一接收 `$E/report.json`、`$E/records`、`$E/zh-tw-tongyice.txt` 與 `$E/SHA256SUMS`。先核對本頁雜湊及逐格重播，拒收檔只用於診斷。合格後才依[素材登錄流程](../../../fixtures/voice-audio-e2e/README.md#tts-來源核對)處理種子與 manifest，跑 `seed.mjs --check`、`validateCorpus`、缺件及時間線回歸。正式 SIP 路由交 `VOICE-E2E-COMPOSE-001`。母卡保留凍結版本、真實環境、正式逐案讀回、D3 和每次付費授權。本次沒有外撥、雲端模型、付費、部署或真人驗收。

## 驗收記錄

本機證據根目錄為主工作區 `.local/VCS-LANGGEOQA-001-DEV-4/`。最終候選 SHA、同版專項重驗、遠端分支和草稿 PR #5002 由 handoff 記錄。

### Claude 第一輪退修

審查來源為主工作區 `.local/VCS-LANGGEOQA-001-DEV-4-review-claude/review.md`。原候選 `df87a0827e4f5826088aac0860ec7b0ae89f244e`，保留原報告 `report-df87a0827e4f.json` 和 `SHA256SUMS-df87a0827e4f`。合成用 `c2d5401b5e76a4cc7028f4c217c5f247912f467e`，重播、讀回與測試用 `fdc5f3fbc956cc096d27a3e60124a154dc76790c`。

| 退修與驗收項               | 修改位置與前後比對                                                                                                                                                                                                                       | 開發 VM 證據及限制                                                                                                       |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 原文、分層與盤點（驗收 1） | `inventory` 對照兩份舊盤點，再與前候選逐列比對。只有 G02 第二段多一組、分類改變及紀錄指紋更新。19 段仍全數缺正式登錄。                                                                                                                   | `rework-report.log`、`report.json`、`SHA256SUMS`，exit 0。保留原九組的 27 個檔案及重播結果。                             |
| 1 同一側（驗收 2）         | 原 `--plan` 回報 `recipe_unknown:tongyice`，exit 1。`planAttempt` 限輪次、聲音及配方。`synthesis_options` 實製新 WAV 與 PCMU，`scoreTake`、`verifyAudio` 重算兩邊各 11/11，22 格重播相同。                                               | `rework-before.log`、`rework-g02.log`、`rework-check.log`。新合成、計分和重播均 exit 0。只交語料 writer，未登錄。        |
| 2 四段最小補件（驗收 2）   | 原列達標錄音，現分別列出地名或數字判準決定。重算舊 406 段及加入 G02 後的 407 段，兩次均無「示例」及阿拉伯數字。門牌對照僅模擬辨識文字。                                                                                                  | `rework-terms.log` 記錄初查與 G09 對照，`rework-count.py` 依 PCMU 去重，結果見 `rework-report.log`，exit 0。原判準未改。 |
| 3 讀回拒收（驗收 3）       | 審查的 `mut.sh` 第 19 號變體移除 `speech_rejected` 後，原測試 exit 0，新測試 exit 1，失敗點為 `records distinguish`。正常 12/12。暫存目錄只模擬波形與辨識文字，實測轉碼、檔案、評分及清單分類，涵蓋拒收、不支援配方、未登錄和損毀 PCMU。 | `rework-before.log`、`rework-tests.log`。新增案例直接呼叫 `inventory({ records })`，正常 exit 0。                        |

退修後在開發 VM 另跑以下檢查。六個相關測試檔含本卡、判準、時間線、執行器、台詞及正式語料庫，395/395 通過，失敗、取消、略過和待辦均 0（`rework-regression.log`，exit 0）。與首輪 957 項的範圍不同。下列實檔檢查用 `a9332f6153b4f5703330eafb44603c40d9647ec2`，僅文件有更新。

- `rework-probe.log`（exit 0）核對十組實檔、報告及本頁分數與雜湊。改詞典雜湊、移除詞典、借用 G09 命令、改掛輪次、修改一格文字、自帶判定或改 PCMU 雜湊都會被拒收。
- `rework-lexicon.log`（exit 0）確認原配方未變，私有詞典與交接檔逐位元組相同。漏掉末尾換行、只寫「一側」或改回第一聲，均在合成前被 `speech.pin` 拒絕。

```bash
D="$L/VCS-LANGGEOQA-001-DEV-4-review-claude"
timeout 30s python3 "$E/rework-count.py"
timeout 45s node "$D/probe.mjs" "$PWD"
timeout 80s bash "$D/mut.sh" "$D" 19
timeout 180s nice -n 12 node "$E/rework-probe.mjs" "$P" "$R"
timeout 60s "$PY" -B "$E/rework-lexicon.py" "$P"
S=tests/e2e/voice-audio/scenario
F=tests/fixtures/voice-audio-e2e
timeout -k 45s 1800s nice -n 12 node --unhandled-rejections=strict --test --test-concurrency=2 --test-reporter=spec "$P.test.mjs" "$S"/{speech-eligibility,timeline,execution}.test.mjs "$F"/{caller-lines,corpus}.test.mjs
```

### 首輪基準

以下為 `51d6883939bfb196b4c992567794140bd039d222` 的歷史結果，當時尚無「同一側」配方。

| 驗收項         | 正式依據與前後結果                                                                                                                                                                                                                        | 開發 VM 證據                                                                                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 原案例及分層 | `baseline.txt` 為基準版編譯。重新執行 `sourceRows`、`inventory` 與 `--previous` 後 19/19 仍缺件，保留 12 案原層級。對照舊量測檔，六段必要詞一致。                                                                                         | `criteria.log`、`report-df87a0827e4f.json`，exit 0。                                                                                                                              |
| 2 音訊與辨識   | `0152d81c3ed6e0fcc9e7e8ab939b466b30ba1ff3` 首批 900 秒到期後 exit 137，四段已寫完整，G06 的 78 號已保留兩個原檔。以固定雜湊重新轉碼、補滿該組 22 格，第二批含 G07 等四組。九組從 WAV 重播 198 格均與原紀錄一致，合格 0 組。               | `measure.log`、`recovery-command.txt`、`recover-g06.log`、`measure-2.log`、`SHA256SUMS-df87a0827e4f`、`replay.log`。補測、第二批和重播各 exit 0。                                 |
| 3 拒收與交接   | `5219836cd400cd1eec272eb3c11eb37a2691fd4c` 的 8 測有 1 敗，共用正規化函式以規則物件快取，讀入舊判準再追加「側／侧」未生效。改用新規則物件，`b772a5eb8d` 8/8。新增實測短句與判準雜湊後 10/10。實檔測試移除紀錄、改單格、替換 PCMU 都拒收。 | `pre-fix.log` exit 1，`after-fix.log`、`verify-actual.log` exit 0。分數邊界測試只模擬辨識文字，雙通識別測試只模擬指令。正式 `executeCase` 對缺件回傳 `missing_material`，零指令。 |
| 整體離線回歸   | 首輪 480 秒結束時仍在既有轉接測試。重跑同範圍 957/957，失敗、取消、略過及 todo 均 0。沒有正式通話或業務結果。                                                                                                                             | `offline-tests.log` exit 124，`offline-retry.log`、`precheck.log` exit 0。Claude 同版獨審、完整 CI 與合併 dev 由原流程追蹤。                                                      |

```bash
S=tests/e2e/voice-audio/scenario
F=tests/fixtures/voice-audio-e2e
timeout -k 45s 2400s nice -n 12 node --unhandled-rejections=strict --test --test-concurrency=1 --test-reporter=spec "$S"/*.test.mjs "$F"/*.test.mjs
timeout 90s node_modules/.bin/eslint "$P.mjs" "$P.test.mjs" --max-warnings=0
timeout 60s node_modules/.bin/prettier --check "$P.mjs" "$P.test.mjs" "$P.md"
```
