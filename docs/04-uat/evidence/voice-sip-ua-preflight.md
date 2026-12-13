# SIP UA 固定 PBX 套件預檢與離線測試收集規格

`VOICE-E2E-SIP-UA-SPIKE-001-DEV`（[#3896](https://github.com/ajoe734/drts-fleet-platform/pull/3896)）只交付本頁。
原卡 `VOICE-E2E-SIP-UA-SPIKE-001` 的程式與媒體驗收留在 [#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850)。
模組程式與離線測試以 [#3850 原模組](https://github.com/ajoe734/drts-fleet-platform/tree/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike)
`087da476a1594412a99c144c5063897f8ea428ee` 為準。

## 離線結論

#3866 兩份套件符合固定版本。#3850 原模組實跑 11 項，全部通過。
文件版的 `dev` 基底沒有模組，本機執行 CI 步驟時依規則略過 SIP 測試。兩者都沒有建立通話。
UA 選型、driver 契約與 hosted 媒體驗收仍待原卡實測。

## 固定套件與拒絕條件

Asterisk 的 `chan_websocket` 在建立雙向媒體時會開啟 timer，需要已註冊的 timing interface。
#3821 的 Asterisk 22.12.0 舊包缺少 timing module。依[套件說明](../../../operations/verification/voice-pbx-release-build/README.md)及
[#3866 建置紀錄](../../../operations/verification/voice-pbx-release-build/EVIDENCE.md#uv-pbx-package-timing-20261213)，
原卡使用的受控檔案是 `codex2-offline/check-fixed-1/drts-pbx.tar.gz`。
第二輪 `check-fixed-2` 用於比對可重現性。以下三項在兩包逐一相符。

| 檔案                                                      |      Bytes | SHA-256                                                            |
| --------------------------------------------------------- | ---------: | ------------------------------------------------------------------ |
| `drts-pbx.tar.gz`                                         | 18,636,049 | `77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7` |
| `opt/drts-pbx/share/drts-build.json`                      |     51,399 | `38b941471bc23900be82f14260be7a832360c8ea822aad417d6a07eb173dbdbb` |
| `opt/drts-pbx/lib/asterisk/modules/res_timing_timerfd.so` |    257,224 | `6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9` |

載入任何程式前先比對原包，再唯讀比對包內兩個成員的原始位元組。缺檔、大小或雜湊不符即停止。可用 `sha256sum` 核對原包，使用 `tar -xOzf "$PBX_PACKAGE" "$member"` 將上表成員分別送至 `wc -c` 與 `sha256sum`，並確認讀取成功。
再依 [`package.py` 的 `pack`](../../../operations/verification/voice-pbx-release-build/package.py) 核對 manifest。

1. `lock` 必須符合 [#3866 合併時的鎖檔](https://github.com/ajoe734/drts-fleet-platform/blob/dce9c63a4f461d7fd38538232772bb1991a515c1/operations/verification/voice-pbx-release-build/inputs.lock.json)。
   `lock.sourceCommit` 指向 #3813 的 `6336b2b94982e5adbe4b02c24221d53a7b130d8c`，沿用雙向錄音補丁。
   根層的 `asteriskVersion`、`pjprojectVersion`、`srtpVersion` 必須分別為 `22.12.0`、`2.17`、`2.6.0`。
   核對 `lock.asterisk`、`lock.pjproject`、`lock.libsrtp` 的 `version`、`url` 與 `sha256`。
2. `requiredTimingModule` 必須為 `res_timing_timerfd.so`。按上表完整路徑查找 `elf[].file`，
   確認 `external: false`，並逐項比對 `bytes`、`sha256`。兩包各 45 個內含 ELF 都已比對。
   `runtimeExecuted: false` 代表只有建置證據。相容的外部程式庫、實際載入與 `timing test` 仍須在授權 runner 核對。
3. 重建時用現行 [`inputs.lock.json`](../../../operations/verification/voice-pbx-release-build/inputs.lock.json)。
   #3832 後的 `dev`（`7edcd587e2b824aec37a3ca291ae3bf6be37bf2c`）將 `sourceFileSha256` 從 2 檔擴至 28 檔，
   新增 `sourceFileMode`（`100644`）與 `sourceBytes`（156,051）。已逐檔比對來源提交。其餘鎖定值相同，包括 `gcc-13` 與 `libgcc-13-dev:amd64` 的 `13.3.0-6ubuntu2~24.04.2`。
   #3866 建置當時的 manifest 沒有這兩個新增欄位。

[`run-hosted.sh`](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh)
會核對候選與核准的 archive SHA-256。
[`verify_capture.py` 的 `inspect_package`](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/verify_capture.py)
只要求 Asterisk 版本正確，且 timerfd 或 pthread 模組檔案存在。即使該函式通過，仍須完成上表三項與來源核對。
#3866 建置紀錄用的是較早的 `eb6ae108877cf0b70ed72279f9d9f3ed05114b4e` 預檢，本次另用 `087da476a` 重驗。

## 原模組的離線重跑

在含上述 #3850 完整模組的 checkout 根目錄逐項執行，分別記錄退出碼。將 `PBX_PACKAGE` 指向待核對的唯讀套件。
套件預檢只讀 archive，不執行 hosted 腳本。#3821 的 `codex-check-5b` 預期因缺 timing module 退出 1，
#3866 兩輪各退出 0，重跑結果均符合預期。

```bash
spike=tests/e2e/voice-audio/sip-ua-spike
timeout 30s python3 -B "$spike/verify_capture.py" . \
  --candidate-sha 087da476a1594412a99c144c5063897f8ea428ee \
  --pbx-package "$PBX_PACKAGE" --preflight-package-only
timeout 30s python3 -B -m unittest discover -s "$spike" -p 'test_*.py' -v
timeout 30s python3 -B -m unittest discover -s "$spike" -p 'test_spike.py' -v
```

Python 3.12.3 以原版檔名規則及共用 CI 步驟各收集相同的 11 項，兩次均為 `OK`、零跳過、退出 0。
[`test_spike.py`](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/test_spike.py)
用合成封包欄位、WAV 與套件 fixture 呼叫原驗證函式。以下數量按測試方法計算，子案例沒有重複計數。

| 測試與函式                                                                                                                                                                                                              | 正例                                                                          | 需拒絕的情境                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `AudioTests`（3），[`audio.py`](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/audio.py) 的 G.711 轉換、`count_tone`、`verify_ingress` | 參考位元組與音調可辨識。no-return 須收到第一段且無第二段。                    | 靜音或錯頻不能算 marker。no-return 完全無輸入或意外出現第二段皆失敗。                                                                 |
| `PackageTests`（1），`inspect_package`                                                                                                                                                                                  | 正確版本且有計時模組檔案。                                                    | 只有版本正確、缺計時模組。                                                                                                            |
| `TraceTests`（7），`validate_trace`、`summarize_run`                                                                                                                                                                    | 合成雙向各 55 包，序號與時間戳回繞，插話期間有持續回程，摘要含六份 WAV 雜湊。 | 缺 BYE 200、Call-ID 或 CSeq 錯誤、錯 codec、序號不連續、時間戳步距錯誤、錯 RTP flow、無回程或靜音、收送未重疊、PBX ingress 缺第二段。 |

## 共用 CI 如何判斷收集結果

[`ci.yml` 的 `Verify SIP audio spike offline`](../../../.github/workflows/ci.yml#L77-L96)
檢查實際 checkout 的 `tests/e2e/voice-audio/sip-ua-spike`。
下表以同一個 workflow 步驟重驗不同檔案組合。

| Checkout                                                                          | 步驟結果                                                                                  | SIP 實跑         |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------- |
| #3850 原模組 `087da476a`                                                          | `test_spike.py` 收集數大於零，報告末行恰為 `OK`，退出 0。                                 | 11 項通過        |
| #3896 前版 `fe7a24afa78ff31b6c1d0335e1dd740b9267e2f8`                             | 模組目錄只有 README，找不到 `test_spike.py`，本機重現 `Missing SIP spike tests`，退出 1。 | 未進入 discovery |
| 本頁位於 `docs/04-uat/evidence/`，基底 `5a490d70af7a6a806a659bff38db4214f9cb4505` | 模組路徑不存在，輸出 `SIP audio spike is absent from this checkout.`，退出 0。            | 略過，未執行     |

只有路徑不存在且沒有符號連結才可略過。路徑存在就必須有測試檔，空集合、匯入失敗、
跳過、預期失敗及測試失敗都會擋下。若後續 checkout 已含模組，保留全部檔案並以該版重驗。

[`check_test_coverage.py`](../../../tools/ci/check_test_coverage.py) 的 `covered_targets` 合併兩份 workflow 的收集路徑，
`collected_files` 用 discovery 核對每個受版本控制的 Python 測試檔至少產生一個案例。
它只計檔案數，無法證明某個 job 執行了多少 SIP 案例。

下列檢查可從文件版根目錄重跑。第一項用 [`test_sip_absent_module_and_discovery_results`](../../../tools/ci/test_voice_audio_pr_checks.py)
及覆蓋檢查的單元測試驗證收集規則。第二項直接執行 workflow 中的離線步驟，第三項核對檔案覆蓋。
本機依序為 9 項通過、模組不存在、124 個檔案可收集，皆退出 0。

```bash
set -eo pipefail
timeout 50s python3 -B -m unittest -v \
  tools.ci.test_voice_audio_pr_checks.VoiceAudioChecks.test_sip_absent_module_and_discovery_results \
  tools.ci.test_check_test_coverage
step=$(python3 -B -c 'from tools.ci.test_voice_audio_pr_checks import step_script
print(step_script("Verify SIP audio spike offline"))')
test -n "$step"
NO_COLOR=1 timeout 30s bash -eo pipefail -c "$step"
timeout 90s python3 -B tools/ci/check_test_coverage.py
git diff --check origin/dev...HEAD
```

### #3850 的歷史 CI

兩次 PR run 的 head 均為 `087da476a1594412a99c144c5063897f8ea428ee`，
base 均為 `8a69dd2e09803427b269dfed8bdcf9de47b3e233`。
兩份 job log 的 checkout 都是測試合併版 `970e7b48f0c854002aeeb3cdb8ce06c43f50a9e4`。

| Run 與 job                                                                                                             | SIP 離線執行                                                                                     | 檔案覆蓋 | Run 終態            |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------- | ------------------- |
| [49044304937 · changes](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49044304937/job/150862248942)      | [`ci-integ.yml`](../../../.github/workflows/ci-integ.yml) 無獨立 SIP 步驟，無法確認 SIP 實跑數。 | 121/121  | `completed/success` |
| [49044305078 · Change scope](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49044305078/job/150857840002) | `Verify SIP audio spike offline` 列出 11 個 `test_spike` 案例，`Ran 11 tests`、`OK`，零跳過。    | 121/121  | `completed/success` |

### #3896 文件修正紀錄

`fe7a24afa` 的 [49115278399](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49115278399)
和 [49115278453](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49115278453) 均已取消。兩個 scope job 都沒有執行步驟，缺檔錯誤只在本機重現。

文件移至 UAT 目錄後，`0b9411e1ee0edbef64b1eb57238e9632682bd584` 的
[Change scope](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49116521852/job/151088739955)
和 [changes](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49116521847/job/151091788603)
都在測試合併版 `b49922e58ed9d2a65b9e70fd8c089a72a01bdb76` 通過檔案覆蓋（124/124）。前者明列模組不存在，略過 SIP 測試。

同一 PR head 的 [Canonical consistency](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49116521852/job/151088739704)
將接回段落引用的 #3850 README 視為本地檔案。`check_cited_paths` 找不到該檔，CI 與本機均退出 1。
下節改用固定提交的三段原文連結後，於 `747da9687362d346ac42e7ed5e2126b7705d02c6` 本機執行
`python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`，零項發現，退出 0。
文件交付仍須核對最終候選的 CI 與獨立審查。

## 接回原卡與未實測項目

已比對 #3850 原 README、專用工作區草稿（SHA-256 `3217c6b1680e6b52c9d1e8f46d1fc1953bcd51db14b618a9df9cc0794597905d`）及 #3896 前版。
待本頁完成獨審、同版 CI 與合併後，原卡依 #3850 的 `087da476a` 接回下列三處，保留原模組的程式、設定與重跑程序。

1. [套件說明](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/README.md?plain=1#L6-L12)記錄 #3821 被拒原因、#3866 三項雜湊與來源版本。
2. [受控 hosted 重跑第 1 步](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/README.md?plain=1#L74-L81)在載入前核對固定包、manifest 與 timerfd ELF，保留載入後的 `timing test`。
3. [離線回歸與驗收](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/README.md?plain=1#L156-L170)補入負例與實際收集結果，區分原模組實跑、文件版略過及檔案覆蓋。

文件版不在測試樹建立目錄，也不調整 CI 或 PBX。

#3850 的設計起點是 [#3847 原稿](https://github.com/ajoe734/drts-fleet-platform/tree/35e4cfa5c33ca24f6a63f38693d06f28a9c3a7ad)。
接回時依現行[架構 §4.2](../../02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、
[執行計畫 §4 A0](../../03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
及 [UAT §2、§5.1](../voice-e2e-audio-simulation-acceptance-20261212.md)。
#3850 的 `summarize_run` 原始欄位是 `evidence_class: sip_pbx_media_spike`。
保留原始證據，新報告將合成對端歸入 `media_only_deterministic`，live D2 通過數為零。

本 VM 僅限離線檢查。下列媒體項目均為 `not_run`，仍待授權隔離 runner、ASTERISK 任務的最小 PJSIP/ARI runtime 與私有 capture 位置。

### `ua_selection_and_contract`

以相同條件比較 SIPp 3.8.0、PJSUA2/PJSIP 2.17、baresip 4.14.0 的全雙工、分段 WAV、回程觸發插話及延遲、抖動、丟包、亂序。
[`caller.py` 的 `Call` 與 `AudioPort`](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/caller.py)
是 PJSUA2 草案。須實測有時限的接通、送音、等待回程、同步擷取、掛斷和清場後才凍結選型與契約。

### `hosted_sip_rtp_trace` 的 baseline

核對固定包實際載入、`core show version`、`module show` 及成功的 `timing test`。
只用隔離 loopback URI `sip:media-spike@127.0.0.1:15060`、合成音訊及該次 PBX，禁止外撥及用 PBX Playback 代替 caller。
核對 INVITE、200、ACK、BYE、200 的方向、Call-ID、CSeq 及 SDP 埠。
Caller 送入 8 kHz 單聲道 PCM16LE WAV，每 20 ms 一包 PCMU（PT 0，160 bytes）。
[`pbx_peer.py` 的 `bridge_call` 與 `collect_media`](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/pbx_peer.py)
經 Stasis、ARI mixing bridge 和 ExternalMedia 收到 450 Hz 後回送 950 Hz。Caller 收到三個 950 Hz 回程音訊框且第一段送完才送 700 Hz，期間持續收音。
ACK 到 BYE 間雙向各單一 SSRC，序號連續、時間戳步距 160，第二段內至少六個回程音調封包重疊。baseline 須退出 0 並寫出 `summary.json`。

### `hosted_sip_rtp_trace` 的 no-return

抑制回程，確認 PBX ingress 有第一段、無第二段。
Caller 必須於 `duplex media: timeout` 退出 1，peer 退出 0，控制組整體退出 0。任意逾時或完全無輸入都不能通過。

### 兩組的受控證據

兩組均須核對 capture 零 kernel drops、channel、bridge 與 ExternalMedia 清場。
分別保存 runner job、版本、受控 SIP trace／PCAP、雙向 RTP 封包數、序號、時間戳、SSRC、丟包與抖動。
baseline 另核對輸入與轉碼雜湊、分軌 WAV 雜湊、時長、靜音、削波與插話時間。
原始錄音、封包及日誌留在私有位置，只交雜湊、受控 URI 與去識別摘要。

### `same_sha_review_ci_dev_merge`

文件與原卡分別保留 Codex2 獨審、同一候選 SHA 的 CI 及各自的 `dev` 合併紀錄。文件交付不抵扣原卡驗收。
