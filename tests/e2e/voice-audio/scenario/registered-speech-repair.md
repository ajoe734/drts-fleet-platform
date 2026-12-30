# F20 電話叫車．已登錄語音的重製與拒收

`DEV-FIX-FA9EAA9F2833D4F4` 接回 `VOICE-E2E-86-RUN-001` 驗收 3 的
`technical_and_business_smoke`、`all_cases_readback`。判斷的是國語來電能否代表原句。
只處理已登錄的 11 段 eSpeak 和 C12，保留 G01 首輪作對照。
[原驗收 §4–5](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md) 的
86 案、真人保留集、正式 smoke、計費授權、同通業務和清場證據仍由原卡及 COMPOSE 負責。
這次沒有外撥、真人、外部模型、付費或部署。沒有更改語料庫、觸發登錄表或正式入口。

## 來源與重現

開發 VM，2026-12-30 UTC，Node 22.23.2、Python 3.12.3。
取自 `origin/dev` 的 `36d34e0b9338b81ab1a496c1c3bf43a2837ed25f`。
[DEV-9](speech-eligibility.md) `cec5ed99a1` 提供固定判準、辨識器與重播，
[DEV-10](execution.md#voice-e2e-86-run-001-dev-10-登錄-g01-錄音與門牌數字規則) `e51f56a186`
登錄 G01 第一輪並固定門牌規則。[DEV-11](audio-triggers.md) `4495faeb28` 的 17 列中，
三案與一個獨立變體借用 B01。[DEV-12](execution.md#voice-e2e-86-run-001-dev-12-以詞典擴充登錄-g09-自駕場次)
`f789f7ced1` 的額外詞典只准 G09 第二輪，這裡未用。[DEV-15](../../../fixtures/voice-audio-e2e/controlled-holdout.md)
`9641dc273b` 的真人同意證據不能轉給合成錄音。本次只讀 `cases_86` 內部測試授權的
`dev_tuning/synthetic_tts`，來源或權利不符即停止。

主工作區 `.local/registered-speech-repair-fa9eaa9f2833d4f4/` 以下簡稱 `E`，限本機受控讀取。
`sources.sha256` 引用 `voice-e2e-continuation-20261230/report/eighteen.json`
（`222ce04213`，14,475 bytes）與 `voice-closeout-20261226/dec29/control-and-speech/b01/result.json`
（`29210c3f6d`，6,367 bytes）。`baseline/` 只連結 DEV-9 的 189 筆、DEV-10 的 207 筆與追加的
3 筆 B01。正式判定器重新計算 399 筆，嚴格模式退出 2，1 段現檔合格、0 段可替換、12 段缺口。
`rejudged.json` 的 SHA-256 為 `0e7ce7ed59b65d4b4d7b1e8069b15ec28ca331bbd9f09895e8033d6b7dc3b11b`，與兩份舊報告一致。
舊紀錄沒有併入本次量測。

## 每個回合怎麼使用

[measurementPlan](registered-speech-repair.mjs) 從 [cases-86](../../../fixtures/voice-customer-service/cases-86.json)
取原文，對照 [來源](../../../fixtures/voice-audio-e2e/sources.mjs) 和 [清單](../../../fixtures/voice-audio-e2e/manifest.json)。
原件人聲與場次留在 `usage.direct`。新合成依同一案已保留的 Kokoro 聲線選擇，C03 兩輪統一用 68，
沒有同案 Kokoro 對照的 G04 採 G01 首輪聽對「叫車」的 93。不同聲線、場次、分支或錄音不能共用分數。
保留原登錄者的場次與聲線對照，依 [seed.mjs](../../../fixtures/voice-audio-e2e/seed.mjs)
以合成版本區分場次，以版本加聲線區分說話者。11 份 eSpeak 現檔屬 `rec_b5bff888…`，
新錄音沿用既有 Kokoro 版本 `rec_81112b8c…`。68 參照 B01、B02、C02 次輪與 C12，
52、3、63 分別參照 B03 次輪、G05 次輪和 L01 第三輪。新試錄不改寫任何舊身分。

| 回合       |  新人聲 | 使用條件及要重測的失誤                                                                                                                                                      |
| ---------- | ------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| utt_b01_01 |      68 | smoke 2 的即時叫車，兩處「示例」、20 號、二期與一位乘客。接通首句或回讀前明確要求整段重述，不能代答其他欄位。smoke 3 沿用同張收據。                                         |
| utt_b02_01 |      68 | smoke 10 預約明晨六點半，20 號、第一航廈和兩件大行李。                                                                                                                      |
| utt_b03_01 |      52 | smoke 10 改明天八點的原訂單，改十點、三人、加輪椅及改上車點。須有該筆存取權，回讀後才可確認。負例 utt_b03_03 仍缺。                                                         |
| utt_c02_01 |      68 | 20 號出發的叫車請求，在 evt_c02_rb_complete 前。不能借 B01 的較長起訖或乘客數。                                                                                             |
| utt_c03_01 |      68 | 回讀 v1 後更正目的地與明天下午三點，舊提案不得提交。                                                                                                                        |
| utt_c03_02 |      68 | v2 重新回讀後才確認。八字內整句核對，「定」不等於「訂」。                                                                                                                   |
| utt_c12_01 |      68 | 原案在 op_c12_01 已受理後要求撤掉，先查同一操作。另由 [bookingMaterials](../compose/booking-caller.mjs) 在 B01 回讀後借作 reject，不能作 confirm 或當成已有訂單的取消授權。 |
| utt_g01_01 | 原件 93 | smoke 5 路口與店家線索，保留已登錄錄音，PCMU 以 f5e959c4 開頭。                                                                                                             |
| utt_g01_02 |      93 | smoke 5 第二句補行政區，不能替代第一句。                                                                                                                                    |
| utt_g04_01 |      93 | smoke 5 大型購物中心，只有中心點時還須追問入口。                                                                                                                            |
| utt_g05_01 |       3 | smoke 5 醫院外的輪椅、不能越過分隔島。急診側線索另在下一輪。                                                                                                                |
| utt_l01_01 |      63 | 八點改九點和輪椅。直送計畫另有一層程序噪音，須與原聲分開記錄。                                                                                                              |
| utt_l01_02 |      63 | 補一段 10 號上車點，在完整回讀及第三輪確認前。                                                                                                                              |

[量測程式](registered-speech-repair-measure.py) 先以現檔重現整組缺口，再用既有
`synthesise`、[WAV 轉碼](../../../fixtures/voice-audio-e2e/wav.mjs) 和 `measure`。
門牌句用原數字 FST 搭配放慢或停頓，其他句子分試減速與停頓，以分開容易連讀的字。
B01、C12 和 C03 第二輪另試兩者合用。配方名的 `+` 只依序組合
[既有合成參數](speech-eligibility-criteria.json)，由 `describeAttempt` 產生命令，未更動共用判準。
組合配方需從本卡入口重判。每個 `criterion_sha256` 與未加配方的正式值相同。

[speech-eligibility.mjs](speech-eligibility.mjs) 的 `judgeRecord` 和 `buildReport`
從每筆原始辨識文字重算。8 kHz PCMU 前後各加 0 至 1000 ms 等長靜音，每 100 ms 一格；
Paraformer、SenseVoice 各至少 8/11。短句整句相同，長句逐字核對必要詞，保留否定、時間、數字及門牌限制。
門牌值讀對但寫成中文數字仍不合格。`literal_counts` 只診斷兩處「示例」、原寫法門牌與「訂」，
不改分數。`closest_new_take` 用正式排序只比較新錄音，可能仍是拒收。
只有 `eligible_new_takes` 能交給統一登錄者複驗。

## 本次量測與接回結論

**12 段逐一拒收，沒有新檔可登錄。** 13 份現檔重聽後有 286 格與舊紀錄相同
（`E/registered-comparison.json`）。除 G01 首輪為 10/11、11/11 外，其餘每份都是 0/11、0/11。
舊試驗會在無法達標時停止，例如 C03 第二輪舊候選 123 份只跑了 Paraformer 492 格，
僅 1 格寫出「訂」，沒有一格整句正確。這次所有原件與新檔都跑完 22 格，共 880 格。

下表列正式排序的每段最佳新錄音。分數依序為 Paraformer、SenseVoice 各 11 格的通過數，
雜湊依序為 WAV 和 PCMU 的 SHA-256 前八碼。其餘試過的參數、各別雜湊與未聽對的必要詞
可在 `E/report.json` 的 `attempts` 按回合查閱。

| 回合   | 試錄數 | 最佳配方          | 分數  | WAV / PCMU          | 該檔拒收依據                                                                  |
| ------ | -----: | ----------------- | ----- | ------------------- | ----------------------------------------------------------------------------- |
| B01_01 |      3 | rules+slow-1.1    | 0 / 0 | d6beebc0 / 6c71540b | 兩端地名都沒聽全，Paraformer 也未認出「叫車」。                               |
| B02_01 |      2 | rules+slow-1.1    | 0 / 0 | 6eede3d8 / 0e8742aa | 明早六點半與兩件大行李均正確，兩個地名均缺。                                  |
| B03_01 |      2 | pause-2           | 0 / 0 | 5d3002ab / e1c66df4 | 時間、人數與「訂單」正確，兩者都缺完整上車點。「加輪椅」分別為 11 格與 0 格。 |
| C02_01 |      2 | rules+pause-2     | 0 / 0 | e6239e9b / 2fb6da44 | 只對「現在」，未辨出完整起訖與「叫車」。                                      |
| C03_01 |      2 | slow-1.1          | 0 / 0 | bd79d565 / 75fce4a4 | 改約時間分別對 2、11 格，改目的地兩者都為 0 格。                              |
| C03_02 |      3 | slow-1.05+pause-1 | 0 / 3 | 663d50a0 / 33acec75 | Paraformer 11 格與 SenseVoice 8 格誤辨「訂」。                                |
| C12_01 |      3 | pause-2           | 0 / 0 | c9d55082 / f3641c58 | 「等等」與「撤掉」正確，22 格都把「訂」寫成「定」。                           |
| G01_02 |      2 | pause-2           | 0 / 0 | 598056b2 / b166cee0 | 「這邊」正確，行政區全稱均缺。                                                |
| G04_01 |      2 | slow-1.1          | 0 / 0 | 72d41e49 / 96e4ed08 | 「叫車」正確，購物中心全稱均缺。                                              |
| G05_01 |      2 | pause-2           | 0 / 0 | adcb7720 / f9473e50 | 缺完整醫院名與「推輪椅」。不能過分隔島的原話只對 2、5 格。                    |
| L01_01 |      2 | pause-2           | 0 / 0 | dd208c53 / 826e0e93 | 改九點分別對 10、11 格，醫院全稱均缺。                                        |
| L01_02 |      2 | rules+pause-2     | 0 / 0 | 6ea03970 / d4424a94 | 22 格聽出 10 的值，均未寫出「10號」。另一減速版 22 格都漏門牌。               |

B01 三配方的 66 格全聽出門牌值，但沒有一格符合「20號」，也沒有一格寫對兩處「示例」。
`trigger_review` 逐檔對照正式 `LISTENING_RULE` 與所有借用者。三個新 PCMU 各得 0、0，
均未登錄，不能填任何一案的 request。C12 三份共 66 格都保留「不要」，62 格成「定」、
4 格成「進」，不能用在任一拒絕分支。原句、地點、數字、否定與門檻均未改寫。

### 量測版本與檔案

- `E/measurement.commit` 為 `a386e1423c9f34287d136d3d18b34e8f921d40c7`。
  `E/measure.log` 記錄首批 13 份現檔和 11 份新錄音，2700 秒限時到期。
  `E/resume.sh` 從該提交載入相同程式，核對程式、既有檔案與計畫後續做餘下 16 份。
  `E/continuation.log` 記錄控制版本 `6d6090e93043b4e2d8942fcc23ea820b4487ab33`。
  前後計畫 SHA-256 同為 `46291c0fc1d9ffb753b2745f53f5f97f88eda599e380d027e0f8c3944fcad87b`。
- C02 停頓版中斷的 WAV 和 PCMU 各自隔離在 `E/interrupted-*`，重新合成的兩檔另有雜湊。
  `E/file-comparison.json` 顯示 27 份的兩種雜湊均未重用 399 筆舊試驗。
  G01_02、G04_01 各有一份與舊批同名的 `slow-1.1.v93.1`，均為重新實測的另一份錄音。
- `E/records.sha256` 索引 40 筆紀錄和 27 對音檔。嚴格重判退出 2。
  `records_sha256` 為 `f6d7757c98e1f73f50fc385c1eead902cf0e11b8704c6cb4e0e8c97ddcf4cdaf`。
  `E/report.json` SHA-256 為 `f87c008dbc13c016a76c840841b4b9b9d0a1881eca304b22a3bbd0af26956ffa`。
- L01 首輪 3 份原聲重播逐格相同。另將 3 份各自和正式噪音 `755b5bbe` 混合，
  另測 66 格，全數拒收。對應的 PCMU 為現檔 `8f3c7a1a`、減速 `6c13a24c`、停頓 `144ac0e3`。
  詳見 `E/replay-l01.log`、`E/mix/` 與 `attempts[].overlay`，移除混音診斷後和
  `E/dry.json` 完全一致。其他回合的原聲重播紀錄見 `E/replay-other.log`。
- 複查 `origin/dev` 的 `e6a6264020bd473aa62bb5c4537b04d2327eb408`，本卡取用的案例、
  語料、scenario、COMPOSE、合成工具與離線工作流程均與量測基底相同。
  交審 SHA 見 `E/candidate.commit`，該 SHA 的離線測試清單、收據和結果見
  `E/offline/{plan,receipt,summary}.json`。這些是開發 VM 的離線結果，未執行正式驗收。

## B01 借用限制

[triggerRows](audio-triggers.mjs) 決定借用者，`loadTriggers({ env: {} }).prepare(id)`
依正式設定選音。以下每列的 request 都指向同一份 `VA-B01/utt_b01_01`，
confirm 都等同通提案的 create_booking 回讀播完。現檔在四列各缺 request，
原因 `clip_not_recognisable`。[executeTriggers](trigger-execution.mjs) 各回
`missing_material`，訂閱與指令皆為零。格式播放不能消除缺件。

| 使用處                       | 確認之後的額外限制                                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| VA-H09                       | operation_accepted 後還要等本案問句，才用 H08 的 requestHandoff。遲到事件及真人接手仍待原案驗收。                    |
| VA-R09                       | smoke 8 在同一操作已受理、結果未播報時掛斷。已提交與 pending 要分辨，重送須回到同一訂單。                            |
| VA-S05                       | 先 operation_accepted 再 grant_expired，等本案問句後才用 B04 的 newCommand。新命令不能沿用過期授權，舊收據仍須收斂。 |
| d2_api_timeout_fault_variant | smoke 9 另案，參照 R04。須先核實同筆交易已提交，再模擬回覆遺失及查回原收據。未改 R04 的 D1 義務。                    |

交 `VOICE-E2E-86-RUN-001` 核對 [trigger-audio/manifest.json](trigger-audio/manifest.json)
的 `corpus_listening`。以下列 PCMU 前八碼，`usage.corpus_listening` 有完整鍵與角色。
只有通過、獨審並由原卡統一登錄後，才可依新 PCMU 和實測兩引擎分數更新 request，
重跑四列並核對每個伴隨角色。禁止把舊鍵或其他角色的分數搬到新檔。

| 來源   | 現鍵     | 核對處                                    | 不可沿用的舊校準鍵 |
| ------ | -------- | ----------------------------------------- | ------------------ |
| B01_01 | 10128cfc | 四列 request，直送及 COMPOSE 共用相同來源 | —                  |
| B01_02 | d4bae49f | 四列 confirm                              | d7a7f3d2           |
| H08_01 | 30f823c4 | H09 requestHandoff，另供 H06、H07、H11    | a5e2920a           |
| B04_01 | 980f3941 | S05 newCommand                            | 5e40134d           |

預算綁定 [sip-budget.mjs](../provider/sip-budget.mjs) 也引用 B01 的兩段雜湊和時長。
交回時須同步核對，不得另造地點或把輔助回答改掛成原始請求。
其餘 50 個未登錄回合（含 B03 第三輪）、R03、R06 專用觸發句均維持原分工。

## 在乾淨工作樹複驗

先確認主機沒有忙於 SIP、根磁碟保留 20 GiB 及暫存空間。
在開發 VM 的工作樹根目錄執行。工具位置可以換，wheel、模型、詞表、數字規則及引擎參數均須吻合。
不在 repo 或 PR 留原始逐格文字、音訊或模型。先檢查既有資料，所有新輸出使用新路徑。

```bash
set -eu
umask 077
df -h /
S=tests/e2e/voice-audio/scenario
L=/home/lupin/workspace/drts-fleet-platform/.local
E="$L/registered-speech-repair-fa9eaa9f2833d4f4"
D=$(mktemp -d "$E/check.XXXXXXXX")
T=/tmp/voice-dev10-tools
measure=(nice -n 12 "$HOME/.cache/drts-voice-001/venv/bin/python" -B
  "$S/registered-speech-repair-measure.py"
  --cli "$T/cli/sherpa-onnx-v2.0.4-linux-x64-shared"
  --wheel "$T/wheel.whl"
  --paraformer "$L/voice-closeout-20261226/coverage/cache/paraformer")
timeout 90s node "$S/registered-speech-repair.mjs" --usage > "$D/usage.json"
timeout 90s node "$S/registered-speech-repair.mjs" --plan | sha256sum --check "$E/plan.sha256"
(cd "$E/records" && sha256sum --quiet --check ../records.sha256)
(cd "$E/mix" && sha256sum --quiet --check ../mix.sha256)
timeout 120s node "$S/speech-eligibility.mjs" --records "$E/baseline" \
  --out "$D/rejudged.json" --require-eligible || test "$?" = 2
cmp "$D/rejudged.json" "$E/rejudged.json"
timeout 180s node "$S/registered-speech-repair.mjs" --records "$E/records" \
  --overlay "$E/mix" --overlay-source "$(cat "$E/mix-audit.commit")" \
  --source "$(cat "$E/measurement.commit")" --out "$D/report.json" --require-eligible || test "$?" = 2
cmp "$D/report.json" "$E/report.json"
timeout -k 15s 9000s "${measure[@]}" --replay "$E/records"
```

`E/records/<attempt_id>.json` 有量測版本、合成命令、原句與判準雜湊、兩套各 11 格文字。
同名 `.wav` 與 `.ulaw` 是新合成的受控原件。原登錄檔直接按 `usage.direct` 在對應提交讀取，
不複製。核對時連拒收檔都必須通過 SHA-256 和 WAV 重轉 PCMU 逐位元組比對。
重播從磁碟重新轉碼、重新辨識並逐格比對。可加 `--turn utt_b01_01` 指定回合。
要另做一批新合成，用以下命令。Kokoro 會隨機變動，每次生成都必須獨立量測，
不能用本批分數。嚴格判定退出 2 代表還有缺口，1 代表執行或證據錯誤。

```bash
timeout -k 15s 10800s "${measure[@]}" --out "$D/new"
timeout 180s node "$S/registered-speech-repair.mjs" --records "$D/new" \
  --source "$(git rev-parse HEAD)" --out "$D/new-report.json" --require-eligible
```

L01 首輪的噪音另由 [ua_caller.py](ua_caller.py) 的 `load_clip` 與 `mix` 處理。
只替代載入時的 PJSUA2 基底類別，沒有建立通話。混音另存、另辨識，不得替原聲加分。

```bash
timeout -k 15s 1800s "${measure[@]}" --replay "$E/records" --turn utt_l01_01 --overlay-out "$D/mix"
timeout 180s node "$S/registered-speech-repair.mjs" --records "$E/records" \
  --overlay "$D/mix" --overlay-source "$(git rev-parse HEAD)" \
  --source "$(cat "$E/measurement.commit")" --out "$D/mixed.json" --require-eligible || test "$?" = 2
```

[單元測試](registered-speech-repair.test.mjs) 使用正式來源與判定器。
辨識文字的邊界測試、`auditOutcome` 的時鐘與資料庫讀回使用合成輸入，不計通話證據。
完整離線入口在 API 相依包建置後執行，保留工作流程指定的 COMPOSE 未完成標記。

```bash
timeout 180s node --test "$S/registered-speech-repair.test.mjs"
timeout 380s pnpm --workspace-concurrency=1 --filter '@drts/api^...' run build
timeout -k 15s 3100s node tests/e2e/voice-audio/ci/run-offline.mjs \
  --candidate "$(git rev-parse HEAD)" --worker-source apps/voice-media-worker \
  --api-source apps/api --schema-source infra/migrations --missing-modules COMPOSE \
  --collect-timeout-seconds 1200 --run-timeout-seconds 1800 --out "$D/offline"
```
