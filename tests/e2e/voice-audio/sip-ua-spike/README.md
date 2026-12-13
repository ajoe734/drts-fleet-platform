# SIP UA media spike

本頁接回 `VOICE-E2E-SIP-UA-SPIKE-001`（[#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850)）的同路徑 README。
`VOICE-E2E-SIP-UA-SPIKE-001-DEV` 只更新套件預檢與離線收集證據。下列程式與重跑指令
對應[原模組](https://github.com/ajoe734/drts-fleet-platform/tree/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike)
`087da476a1594412a99c144c5063897f8ea428ee`。原卡仍待隔離環境實測，UA 選型與契約尚未凍結。

規格使用 [PR #3847 的 35e4cfa5](https://github.com/ajoe734/drts-fleet-platform/tree/35e4cfa5c33ca24f6a63f38693d06f28a9c3a7ad) 內的架構 §4.2–4.3、執行計畫
§2–5 和 UAT §2、§5。實作基底是 `origin/dev` 的 `3ce3495f405a21e89160dc170a35d8edabd4b5b4`。

## 固定 PBX 套件預檢

沿用 #3813 的 Asterisk 22.12.0 與雙向錄音補丁。#3821 的舊包缺少 timing module。
依[套件說明](../../../../operations/verification/voice-pbx-release-build/README.md)及
[#3866 建置紀錄](../../../../operations/verification/voice-pbx-release-build/EVIDENCE.md#uv-pbx-package-timing-20261213)，改用
`codex2-offline/check-fixed-1/drts-pbx.tar.gz`。兩輪離線建置的下列檔案逐一相符。
在載入任何程式前，核對原包及包內兩個檔案的大小與 SHA-256，任一不符即停止。

- `drts-pbx.tar.gz`（18,636,049 bytes）`77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7`
- `opt/drts-pbx/share/drts-build.json`（51,399 bytes）`38b941471bc23900be82f14260be7a832360c8ea822aad417d6a07eb173dbdbb`
- `opt/drts-pbx/lib/asterisk/modules/res_timing_timerfd.so`（257,224 bytes）`6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9`

[`package.py` 的 `pack`](../../../../operations/verification/voice-pbx-release-build/package.py) 把建置時的
`lock` 寫入 manifest。兩份都與 #3866 合併版 `dce9c63a4f461d7fd38538232772bb1991a515c1` 一致。
確認 `lock.sourceCommit` 為 `6336b2b94982e5adbe4b02c24221d53a7b130d8c`，
`asteriskVersion`、`pjprojectVersion`、`srtpVersion` 依序為 `22.12.0`、`2.17`、`2.6.0`。
[#3832](https://github.com/ajoe734/drts-fleet-platform/pull/3832) 後的
[`inputs.lock.json`](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json)
（`dev` 的 `7edcd587e2b824aec37a3ca291ae3bf6be37bf2c`）保留相同來源及版本，
將 `sourceFileSha256` 從 2 個檔案擴至 28 個，並新增 `sourceFileMode`、`sourceBytes`。
這些新增欄位不在舊 manifest 內，重建時仍須依現行 lock 完整核對。

確認 `requiredTimingModule` 等於 `res_timing_timerfd.so`。在 `elf` 陣列中以
`file` 找到上述模組路徑，核對 `external: false` 及 `bytes`、`sha256` 與包內 ELF 一致。
`run-hosted.sh` 比對核准的 archive 雜湊，`verify_capture.py` 的 `inspect_package`
只檢查 Asterisk 版本及 timerfd 或 pthread 檔案存在。這兩項檢查無法取代上述逐項比對。
兩份 manifest 均為 `runtimeExecuted: false`。載入模組和 `timing test` 仍待 hosted 實測。

[Asterisk 22.12.0 的 WebSocket channel driver](https://github.com/asterisk/asterisk/blob/22.12.0/channels/chan_websocket.c#L1689-L1695)
在配置雙向媒體時開啟 timer。[Timing core](https://github.com/asterisk/asterisk/blob/22.12.0/main/timing.c#L115-L143)
從載入的 timing interface 開啟 timer。

#3752 的 live provider harness 依目前 `dev` 的 `ari-loopback-leg.mjs` 使用 PBX
協定模擬，本試驗需要真正啟動同一固定版 Asterisk。

## UA 比較與待實測決策

本 VM 的 PATH／dpkg 未找到 SIPp、PJSUA/PJSIP UA 或 baresip。PBX lock 內的
pjproject 2.17 是 Asterisk 連結的依賴。以下版本是重跑建議，能力來自上游
文件及原始碼查核，三個 UA 的 runtime 結果均為 `not_run`。

| UA 與固定版本                                                               | 全雙工、WAV 和分段                                                                                          | 動態插話與故障                                                                                        | 同一 hosted fixture 的重跑方式                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [SIPp 3.8.0](https://github.com/SIPp/sipp/releases/tag/v3.8.0)              | XML 控制 INVITE／BYE，支援 RTP streaming、PCAP replay、echo、雙向 RTP check。用外部 PCAP 擷取重建兩軌 WAV。 | 可排定多段 RTP 動作。接收音訊觸發下一段需要外部觀測或擴充，待同通實測。                               | 固定啟用 PCAP 的 build。先以 `sipp -v` 記版本，使用自訂 UAC XML（單通 `-m 1`、`-trace_msg`）和本 fixture 的 SIP URI／埠；以相同的 PCMU、capture filter 與兩軌檢查重跑。 [SIPp 媒體文件](https://sipp.readthedocs.io/en/latest/media.html)                                  |
| [PJSUA2 / PJSIP 2.17](https://github.com/pjsip/pjproject/releases/tag/2.17) | `AudioMediaPort` 的 PCM 帧 callback 和雙方向 conference connections 可連接同一通話的收、送音軌。            | 根據回程音訊事件排入下一段 WAV，持續接收。baseline 要求順序、時間戳與重疊均吻合；故障由隔離網路施加。 | 使用與 PBX lock 同版來源編譯獨立 Python binding，執行下方 baseline 與 no-return。 [PJSUA2 2.17 媒體 API](https://docs.pjsip.org/en/2.17/api/generated/pjsip/group/group__PJSUA2__MED.html)                                                                                 |
| [baresip 4.14.0](https://github.com/baresip/baresip/releases/tag/v4.14.0)   | 模組 `g711`、`aufile`、`sndfile` 可作音源與 TX/RX dump。                                                    | `/ausrc` 支援切換音源，`ctrl_tcp` 可接控制事件；同通不中斷的切源、音軌對齊及控制延遲待實測。          | 使用獨立 `baresip -f PRIVATE_CONFIG_DIR` 和 loopback account，停用註冊。設定 `aufile`、`sndfile`、`snd_path`、`g711`；以 `/dial sip:media-spike@127.0.0.1:15060`、`/ausrc aufile,PATH`、`/hangup` 試切段。 [baresip 模組](https://github.com/baresip/baresip/wiki/Modules) |

三者皆可在 runner 已核准的私有 network namespace 透過 [netem](https://man7.org/linux/man-pages/man8/tc-netem.8.html)
對測試 RTP UDP flow 施加 delay、jitter、loss 或 reorder。SIP signaling 需要保留，
施加擾動後讀相同 PCAP 的 sequence/timestamp 和結果，完畢移除該次 qdisc。
本模組的 verifier 驗的是 clean baseline，遇到遺失或亂序會拒絕。

暫以 **PJSUA2** 實作媒體 driver 草案。其原生收送 callback 可在收到真正的回程
PCM 後排入第二段 WAV。SIPp 可用於 signaling/load，baresip 保留作替代媒體 UA。
等 hosted baseline、no-return 和同條件比較證據齊備後再凍結選型與契約。

## Driver 契約草案

- 建立單一 UDP SIP dialog。只使用隔離 URI `sip:media-spike@127.0.0.1:15060`。
  等 INVITE final 200、ACK、audio active 後送 PCM。完成時由 caller 發 BYE 並核對 200。
- `caller.py` 在 null clock 上以 8 kHz、mono、PCM16LE、20 ms callback
  掛接通話。SIP leg 採 RTP/AVP PCMU，payload type 0，160 samples／160 bytes 每包。
  第一個合成 WAV（450 Hz）之後先送靜音。接收到三個 950 Hz 回程 frame
  後才排入第二個 WAV（700 Hz），接收端在送音同時持續擷取。
- Scenario/RTP 後續適配的動作是 connect、等待 confirmed/audio active、排入
  單段或多段 PCM、等待 RX audio、保持雙向 capture、發送 hangup 和等待
  teardown。每個 wait 有時限，回報已達的階段與失敗。此最小 probe 的兩段素材
  和目標固定，RTP/SCENARIO/COMPOSE 的共享介面由後續任務接線。
- `pbx_peer.py` 以 Asterisk ARI 的 Stasis、mixing bridge、chan_websocket
  ExternalMedia 作合成對端。它在 PBX bridge 實際讀到 caller 450 Hz 後才回送獨立
  的 950 Hz 音訊，並同步檢查接下來的 700 Hz。
  [Asterisk chan_websocket](https://docs.asterisk.org/Configuration/Channel-Drivers/WebSocket/)
- `verify_capture.py` 對齊 UA Call-ID hash、SIP 方向和 CSeq、SDP RTP 埠、
  ACK–BYE 視窗及兩個 RTP 五元組。要求方向各自單一 SSRC、無 sequence 缺口、
  160 timestamp step，並檢查第二段 caller WAV 與回程有至少六個 tone packets
  重疊。它從 wire 重建兩軌 WAV，查 PBX ingress 與 UA RX callback WAV 的 marker，
  輸出封包數、到達 jitter 估計及 WAV、PCAP、PBX package／manifest SHA-256。

分級為 `sip_pbx_media_spike`。回程音訊由合成測試對端產生，不計入 live D2。
必須由 caller 經 RTP 送入 WAV，禁止用 PBX Playback 代替。Live provider、DB、
業務工具、真人與 PSTN 另由相應驗收項處理。

## 受控 hosted 重跑

在已核准的隔離 runner 內使用獨立 network namespace、loopback、空的 run 目錄
和合成 URI。唯一路徑是該次 PBX。先核對無外網／產品網段路由、沒有 trunk、
沒有其他 SIP 傳輸、capture 受控、raw 檔案以 runner 存取規則保留。
工作 VM 僅可執行下一節的離線檢查。

1. 使用核准的固定版 archive 及其 SHA-256 以 read-only 原件解包到 runner 的
   私有 staging。根據 `opt/drts-pbx/share/drts-build.json` 核對 daemon、各 module
   的 digest 和相容的 library closure。完成上方固定套件預檢，再以同一份套件的
   binary 與 module 路徑配置 `asterisk.conf`，config／run／log／spool／DB 目錄指向
   該次私有目錄。只在該 staging 的 module 目錄 autoload。執行後保存
   `core show version`、`module show`、成功的 `timing test` 及套件、manifest、
   timing module 的 digest 供比對。
2. 設定以下測試內容，並以該 runner 的既定操作啟動／停止固定版 PBX。以
   專用短期 ARI credential 置入 mode 0600 的 `ari.conf`，並交給測試程序環境
   `VOICE_SPIKE_ARI_PASSWORD`。以下區塊按檔名分別配置。

```ini
; pjsip.conf
[spike-transport]
type=transport
protocol=udp
bind=127.0.0.1:15060

[spike-endpoint]
type=endpoint
transport=spike-transport
context=sip-ua-spike
disallow=all
allow=ulaw
direct_media=no
media_encryption=no

[spike-identify]
type=identify
endpoint=spike-endpoint
match=127.0.0.1/32

; extensions.conf
[sip-ua-spike]
exten => media-spike,1,Stasis(media-spike,caller)
 same => n,Hangup()

; rtp.conf
[general]
rtpstart=16010
rtpend=16019

; http.conf
[general]
enabled=yes
bindaddr=127.0.0.1
bindport=18088

; ari.conf (supply the dedicated password in the private config)
[general]
enabled=yes
[media-spike]
type=user
read_only=no
```

3. 讓 runner 提供 Python 3.12、SWIG-built PJSUA2 binding 2.17、
   [websockets 15.0.1](https://websockets.readthedocs.io/en/15.0.1/reference/asyncio/client.html)
   及 tcpdump/tshark。沿用
   [`inputs.lock.json`](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json)
   的 pjproject archive SHA-256。2.17 Python binding 的建置入口是從該來源
   `./configure CFLAGS=-fPIC CXXFLAGS=-fPIC --disable-sound --disable-video`，
   `make dep`、`make`，再在 `pjsip-apps/src/swig/python` 執行 `make wheel`；
   在 runner 專用 Python 環境安裝產出的 wheel。保留實際 archive、wheel 及
   工具版本。runner capture 權限僅限私有 namespace 的 loopback。
4. 從乾淨的候選 checkout 執行。runner 提供完整
   `VOICE_SPIKE_CANDIDATE_SHA`、核准的 `VOICE_SPIKE_PBX_PACKAGE_SHA256`、
   `VOICE_SPIKE_ARI_PASSWORD`、`PBX_PACKAGE` 與既有受控目錄 `SPIKE_EVIDENCE`。

```bash
spike=tests/e2e/voice-audio/sip-ua-spike
timeout -k 5s 60s "$spike/run-hosted.sh" baseline "$SPIKE_EVIDENCE/baseline" "$PBX_PACKAGE"
timeout -k 5s 60s "$spike/run-hosted.sh" no-return "$SPIKE_EVIDENCE/no-return" "$PBX_PACKAGE"
```

5. baseline 要退出 0 並寫 `summary.json`。no-return 控制組要求 caller 在
   duplex wait 逾時，且 peer 成功擷取第一段 caller WAV、第二段音訊未出現、
   channel 與 bridge 清理完成。核對兩次跑完的 PBX 清理，保存 runner job、
   套件識別、實際工具版本和 capture drops 結果。保留 raw PCAP、WAV 和 runner
   logs 在私有 evidence 位置，只提交 SHA-256、受控 URI 與去識別摘要。

## 離線回歸與驗收

在含 #3850 完整模組的 checkout 根目錄執行。以下兩個 discovery 指令分別使用原版
與共用 CI 的檔名規則。在上述 `087da476a` 的原始碼上用 Python 3.12.3 重跑，
兩次各收集 11 項，均為 `OK`、零跳過、退出 0。這些案例使用合成封包欄位與 WAV，
未建立 SIP 通話，無實際 RTP 或雙向錄音可供驗收。

```bash
timeout 30s python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_*.py' -v
timeout 30s python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v
bash -n tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh
git diff --check
```

### 共用 CI 收集條件

[`ci.yml` 的 `Verify SIP audio spike offline`](../../../../.github/workflows/ci.yml#L77-L96)
只在模組路徑完全不存在時略過。目錄存在就必須有 `test_spike.py`，實際收集數須大於零，
報告末行須恰為 `OK`。空集合、匯入失敗、跳過、預期失敗及測試失敗都會擋下。
[`test_sip_absent_module_and_discovery_results`](../../../../tools/ci/test_voice_audio_pr_checks.py)
涵蓋這些分支。[`check_test_coverage.py`](../../../../tools/ci/check_test_coverage.py)
透過 `covered_targets`、`collected_files` 核對兩份 workflow 是否能從每個受版本控制的
Python 測試檔收集到案例。這個檔案數不能當作 SIP 測試數。

下列兩次 #3850 PR 執行的 head 均為上方 `087da476a`，兩個 job 實際 checkout
同一個測試合併版 `970e7b48f0c854002aeeb3cdb8ce06c43f50a9e4`
（base `8a69dd2e09803427b269dfed8bdcf9de47b3e233`）。這些紀錄只適用於原分支。

| Run 與 job                                                                                                             | SIP 離線執行                                                                                  | 覆蓋檢查       | Run 終態            |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------- | ------------------- |
| [49044304937 · changes](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49044304937/job/150862248942)      | [ci-integ.yml](../../../../.github/workflows/ci-integ.yml) 無獨立 SIP 步驟，未驗 SIP 執行數。 | 121/121 個檔案 | `completed/success` |
| [49044305078 · Change scope](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49044305078/job/150857840002) | `Ran 11 tests`，`OK`，零跳過。                                                                | 121/121 個檔案 | `completed/success` |

`dev` 的 `0507bedda1b3e77cf6dc67336a71b087a8b34fad` 尚無 #3850 模組。
在此版只加本頁，原 CI 離線步驟會報 `Missing SIP spike tests` 並退出 1。
同一步驟使用 #3850 的 `test_spike.py`、`audio.py`、`verify_capture.py` 則通過 11 項。
整合時保留 #3850 的實作與測試，僅將本頁相對於原 README 的差異接回同一路徑。

### 原卡驗收狀態

| 驗收鍵                                 | 原始碼與觸發情境                                                                           | 目前結果                                                                                                                                                                       | 未驗項                                                                                              |
| -------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `ua_selection_and_contract`            | `caller.py` 的 `AudioPort` 和 `Call`，以及固定版上游 UA 盤點。                             | `test_spike.py` 檢查合成 WAV、PCMU 與事件順序。版本／API 靜態查核完成。                                                                                                        | 三個 UA 的 hosted 重跑、PJSUA2 實際插話、最終選型和契約凍結。                                       |
| `hosted_sip_rtp_trace`                 | `pbx_peer.py` 的 `bridge_call`，`verify_capture.py` 的 `validate_trace`／`summarize_run`。 | 離線正例驗合成雙向序列、序號回繞、重疊及六個 WAV hashes。負例拒絕漏 BYE 200、錯 Call-ID／CSeq／codec、缺包、錯時間戳或 RTP flow、無回程／靜音、無重疊及 PBX ingress 缺第二段。 | `not_run`，待授權隔離 runner、私有 capture 位置及實測的 SIP trace、雙向封包數、WAV 雜湊與清場證據。 |
| `same_sha_review_ci_dev_merge`         | 上述兩次 #3850 job 與共用收集條件。                                                        | 原分支的離線收集已有證據。單獨加入 README 會觸發缺檔檢查。                                                                                                                     | 文件與原卡各自仍需 Codex2 獨審、同一候選 SHA 的 CI 和 dev 合併紀錄。                                |
| 固定 PBX package 缺 timing interface   | `verify_capture.py --preflight-package-only` 呼叫 `inspect_package`。                      | #3821 版本正確但缺模組，退出 1。#3866 兩份原包各退出 0，上方三項雜湊逐一吻合。                                                                                                 | 在授權 runner 核對相容 library、實際載入與 `timing test`。                                          |
| no-return 控制組也會遇到完全無 ingress | `verify_ingress` 分別檢查第一段 WAV 及第二段 marker。                                      | 控制組接受第一段、無第二段。無第一段或意外第二段均失敗。                                                                                                                       | 在 runner 重跑控制組並核對受控 capture。                                                            |
