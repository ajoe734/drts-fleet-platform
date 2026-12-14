# SIP UA media spike

本模組原由 `VOICE-E2E-SIP-UA-SPIKE-001`（[#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850)，`origin/codex/voice-e2e-sip-ua-spike-001` @ `087da476a1594412a99c144c5063897f8ea428ee`）交付，規格使用 [PR #3847 的 35e4cfa5](https://github.com/ajoe734/drts-fleet-platform/tree/35e4cfa5c33ca24f6a63f38693d06f28a9c3a7ad) 內的架構 §4.2–4.3、執行計畫 §2–5 和 UAT §2、§5。
`VOICE-E2E-SIP-UA-SPIKE-001-DEV-4` 以專用工作區草稿（SHA-256 `3217c6b1680e6b52c9d1e8f46d1fc1953bcd51db14b618a9df9cc0794597905d`）與 `docs/04-uat/evidence/voice-sip-ua-preflight.md` 為準，保留原卡與 [#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850) 分支歷史，將七檔完整模組接回 `dev` 候選，並落地固定 PBX 套件預檢與離線負例。`VOICE-E2E-SIP-UA-SPIKE-001-DEV-5` 以包含 `9a6cd06880da7dddfb2ba5689400dd4b17a3e670` 的 `dev` 為基準，新增 `comparison_inputs.py` 並擴充 `test_spike.py` 與本頁，將 SIPp 與 baresip 同條件比較所需的隔離設定、合成音訊與離線重跑解析補齊；原卡 `VOICE-E2E-SIP-UA-SPIKE-001` 與 [#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850) 保留不變。`VOICE-E2E-SIP-UA-SPIKE-001-DEV-6` 以包含 `f4d59f777d8d` 的 `dev` 為基準，新增 `comparison_results.py` 補齊 SIPp 與 baresip 的雙向媒體「比較收據」（post-run 證據驗證），並擴充 `verify_capture.py`、`test_spike.py` 與本頁；`comparison_inputs.py`（DEV-5 既有離線輸入產生器/驗證器）維持不變，不在本輪寫入範圍。相關 UAT 與前序文件、配置預檢、no-return 離線檢查見 `docs/04-uat/evidence/voice-sip-ua-preflight.md` 與 `tests/e2e/voice-audio/sip-ua-preflight/README.md`（DEV / DEV-2 / DEV-3）。

使用 #3813 的 Asterisk 22.12.0 與雙向錄音補丁，以及
[#3821 的 release package、來源 lock 和 module manifest](../../../../operations/verification/voice-pbx-release-build/README.md)。
#3821 舊包（`codex-check-5b/drts-pbx.tar.gz`，18,532,088 bytes，SHA-256 `662c63b8675dad27c4eb462ab34a42bfe07247d30e83673aa9afc5d734472b22`）內的 `opt/drts-pbx/share/drts-build.json` 不含 `requiredTimingModule` 鍵，且包內與 `elf` 清單皆無 timing module ELF；按下方正式預檢命令實跑時，首個拒絕點在 archive 大小核對（`verify_capture.py:139`，`18,532,088 ≠ 18,636,049`，退出 1 並回報 `PBX package archive size mismatch`，尚未讀取 manifest）；`test_spike.py` 另以合成負例驗證 `requiredTimingModule: null`（`old_none_declaration`、`test_pkg_version_alone_cannot_supply_duplex_timing`）與缺鍵（`omitted_required_timing`）等 manifest 層拒絕路徑（`verify_capture.py:171`）。改用 [#3866 的受控套件](../../../../operations/verification/voice-pbx-release-build/EVIDENCE.md)
（dev 合併版 `dce9c63a4f461d7fd38538232772bb1991a515c1`，來源鎖定 `6336b2b94982e5adbe4b02c24221d53a7b130d8c`，Asterisk `22.12.0` / pjproject `2.17` / libsrtp `2.6.0`）。
以下大小與 SHA-256 來自兩輪離線建置紀錄（`check-fixed-1` 與 `check-fixed-2`），並鎖定於 `verify_capture.py` 的 `PINNED_PBX_PACKAGE` 與 `run-hosted.sh`。執行前逐一比對，任一不符即停止：

- `drts-pbx.tar.gz`（18,636,049 bytes）`77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7`
- `opt/drts-pbx/share/drts-build.json`（51,399 bytes）`38b941471bc23900be82f14260be7a832360c8ea822aad417d6a07eb173dbdbb`
- `opt/drts-pbx/lib/asterisk/modules/res_timing_timerfd.so`（257,224 bytes）`6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9`

`check-fixed-1` 與 `check-fixed-2` 均通過離線預檢。載入 `res_timing_timerfd.so`、`timing test`、雙向媒體與 no-return 實測仍待授權隔離 runner 執行。

[Asterisk 22.12.0 的 WebSocket channel driver](https://github.com/asterisk/asterisk/blob/22.12.0/channels/chan_websocket.c#L1689-L1695)
在配置雙向媒體時開啟 timer。[Timing core](https://github.com/asterisk/asterisk/blob/22.12.0/main/timing.c#L115-L143)
從載入的 timing interface 開啟 timer。

#3752 的 live provider harness 依目前 `dev` 的 `ari-loopback-leg.mjs` 使用 PBX
協定模擬，本試驗需要真正啟動同一固定版 Asterisk。

## UA 比較與待實測決策

本 VM 的 PATH／dpkg 未找到 SIPp、PJSUA/PJSIP UA 或 baresip。PBX lock 內的
pjproject 2.17 是 Asterisk 連結的依賴。以下版本是重跑建議，能力來自上游
文件及原始碼查核，三個 UA 的 runtime 結果均為 `not_run`。

| UA 與固定版本 | 全雙工、WAV 和分段 | 動態插話與故障 | 同一 hosted fixture 的重跑方式 |
| --- | --- | --- | --- |
| [SIPp 3.8.0](https://github.com/SIPp/sipp/releases/tag/v3.8.0) | XML 控制 INVITE／BYE，支援 RTP streaming、PCAP replay、echo、雙向 RTP check。用外部 PCAP 擷取重建兩軌 WAV。 | 可排定連續兩段 600 ms RTP 動作與 200 ms BYE 前等待（`<pause>` 屬定時播放，不得算作回程觸發插話）。動態插話與故障能力均未實測（`not_run`）。 | 固定啟用 PCAP 的 build。先以 `sipp -v` 記版本，使用 `comparison_inputs.py generate` 離線重建的 `sipp/uac-media-spike.xml`、`.ulaw` 兩段音訊與 `comparison-manifest.json` 內建單通命令（`-m 1 -l 1 -t u1 -ci 127.0.0.1 -cp 15062`）；以相同的 PCMU、loopback capture filter 與兩軌檢查重跑。 [SIPp 媒體文件](https://sipp.readthedocs.io/en/latest/media.html) |
| [PJSUA2 / PJSIP 2.17](https://github.com/pjsip/pjproject/releases/tag/2.17) | `AudioMediaPort` 的 PCM 帧 callback 和雙方向 conference connections 可連接同一通話的收、送音軌。 | 根據回程音訊事件排入下一段 WAV，持續接收；動態插話與故障均待 hosted 實測（`not_run`）。 | 正式試驗入口。使用與 PBX lock 同版來源編譯獨立 Python binding，執行下方 `run-hosted.sh` baseline 與 no-return。 [PJSUA2 2.17 媒體 API](https://docs.pjsip.org/en/2.17/api/generated/pjsip/group/group__PJSUA2__MED.html) |
| [baresip 4.14.0](https://github.com/baresip/baresip/releases/tag/v4.14.0) | 模組 `g711`、`aufile`、`sndfile` 可作音源與 TX/RX dump，並由 `module_app account.so`/`menu.so` 載入帳號與互動命令。 | `/ausrc` 支援切換音源（固定延遲切換屬定時播放，不得算作回程觸發插話），`ctrl_tcp`／同通切源與故障能力均未實測（`not_run`）。 | 使用 `comparison_inputs.py generate` 離線重建的私有設定目錄 `baresip/`（`baresip -f "$COMPARE_DIR/baresip"`，搭配 `--baresip-module-path` 指向 runner 的 4.14.0 動態模組目錄，預設 `/usr/local/lib/baresip/modules`；固定 `net_interface 127.0.0.1`、`sip_listen 127.0.0.1:15061`、`sip_transports udp`、`sip_trans_def udp`、`regint=0`、`call_max_calls 1`、`PCMU/8000/1`，並假設僅啟用 `lo` 的隔離 network namespace）；依 `control-sequence.txt` 的 `/dial`、`/ausrc aufile,PATH`、`/hangup`、`/quit` 順序與相同 `lo` capture filter 重跑。 [baresip 模組](https://github.com/baresip/baresip/wiki/Modules) |

三者皆可在 runner 已核准的私有 network namespace 透過 [netem](https://man7.org/linux/man-pages/man8/tc-netem.8.html)
對測試 RTP UDP flow 施加 delay、jitter、loss 或 reorder。SIP signaling 需要保留，
施加擾動後讀相同 PCAP 的 sequence/timestamp 和結果，完畢移除該次 qdisc。
本模組的 verifier 驗的是 clean baseline，遇到遺失或亂序會拒絕。

### 同條件比較輸入的可重跑離線產生方式（DEV-5）

`comparison_inputs.py` 重用 `audio.py` 的 `make_inputs`（450 Hz 與 700 Hz 兩段 8 kHz mono PCM16LE WAV，各 30 frames / 600 ms）與 `pcm_to_ulaw`，在指定的新私有目錄建立可重跑的離線比較輸入，取代人工手寫 XML 與私有設定；不啟動 UA、PBX、socket 或網路，也不作為替代通話入口：

```bash
COMPARE_DIR=/tmp/sip-ua-compare-inputs
python3 -B tests/e2e/voice-audio/sip-ua-spike/comparison_inputs.py generate "$COMPARE_DIR" \
  --baresip-module-path /usr/local/lib/baresip/modules
python3 -B tests/e2e/voice-audio/sip-ua-spike/comparison_inputs.py validate "$COMPARE_DIR"
```

- **輸出結構、路徑上限與隔離權限**：`generate` 建立 `0700` 目錄與 `0600` 檔案，包含 `audio/caller-first.wav`、`audio/caller-interrupt.wav`、`sipp/caller-first.ulaw`、`sipp/caller-interrupt.ulaw`、`sipp/uac-media-spike.xml`、`baresip/{config,accounts,contacts,control-sequence.txt,capture/}` 與 `comparison-manifest.json`。所有輸出路徑與 `module_path` 嚴格限制於 `[A-Za-z0-9/._+-]`（無空白、無 `..`、無 `[` `]` `&` 等 SIPp 訊息展開／XML／baresip 字元），並於 `Path()` 正規化前逐字檢查絕對規範路徑（禁止尾斜線 `/`、`//` 與 `.` 區段）、`src_dev`/`play_dev`/menu `/ausrc` 原始 byte 數 128-byte 緩衝區上限（含結尾 NUL 上限 127 bytes）及固定目標；`COMPARE_DIR` 須使用合法短路徑（例如 `/tmp/sip-ua-compare-inputs`），不合法或超長路徑會在建目錄前即被拒絕而不留半成品；驗證端亦同步拒絕不合法路徑、既有目標目錄／檔案／符號連結、非空 `baresip/capture/`、既有 `sipp/sipp-messages.log`、依 baresip `conf_parse` 僅以首 byte `#` 跳過註解而拒絕前導空白 `#` 額外帳號及缺前置 `;` 的帳號參數、或非隔離設定（非 `127.0.0.1`、非 `15060`/`15061`/`15062`、`max_calls != 1`、`regint != 0`、非 PCMU PT 0 / 20 ms、非允許的 `fixture_profile`／`reconstructed_wavs`／`limitations.timed_playback_not_return_trigger` 固定禁止文案／XML 結構、缺少 `<send>` CDATA／同通標頭／`[peer_tag_param]`／`Content-Length`／SDP `v=0` 與既有 `.ulaw` 逐位元一致檢查，以及 `<setdest>` 等禁止動作）一律拒絕，不覆寫既有檔案。
- **UA 模組、傳輸與分段排程**：baresip 設定明定 `net_interface 127.0.0.1`（明確 loopback IP，避開 baresip `net_ifaddr_filter`/`sa_is_loopback` 排除 `lo` 名稱導致 `/dial` `EINVAL`）、`sip_listen 127.0.0.1:15061`、`sip_transports udp`、`sip_trans_def udp`、`module_path`（須為絕對目錄路徑；hosted runner 須於該路徑備妥 baresip 4.14.0 動態模組或靜態建置）、`module`（`stdio.so`、`g711.so`、`aufile.so`、`sndfile.so`）與 `module_app`（`account.so`、`menu.so`）。因 baresip v4.14.0 `src/stream.c:374–379` 將 RTP/RTCP `16000-16001` 監聽於所有介面，runner 必須於「僅啟用 `lo`」的隔離 network namespace 執行。SIPp 命令強制 `-ci 127.0.0.1 -cp 15062` 綁定 loopback 控制 socket，XML 排程強制每個 `<send>` 使用單一 `<![CDATA[...]]>` 與完整同通 INVITE/ACK/BYE 標頭及規範順序 SDP，並與 `pcm_to_ulaw(read_wav(...))` 逐位元組一致；第一段 `<pause milliseconds="600"/>` 對齊 600 ms 片長維持離線模型 20 ms 連續 RTP timestamp（真實 SIPp wall-clock 仍待 hosted 實測），第二段 `<pause milliseconds="800"/>` 涵蓋 600 ms 片長與 200 ms BYE 前等待（允許 160–1400 ms drain 區間）。
- **回程擷取與清理規格**：SIPp 與 baresip 皆對齊 `run-hosted.sh` 的 `lo` capture filter（`ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port 15060 or port 15061 or portrange 16000-16019)`）以重建 `caller-rtp.wav` 與 `return-rtp.wav`，baresip 另設私有 `snd_path` 與 `aufile` `capture/ua-return.wav`；每次重跑後須停止 capture 並確認 0 kernel drops、結束 UA 程序並確認無殘留 UDP socket（含 SIPp 控制 socket `127.0.0.1:15062` 與 baresip loopback／wildcard `0.0.0.0`/`::` RTP/RTCP `16000-16001`）、核對 PBX ARI channel/bridge/ExternalMedia 清場、移除 per-run `tc-netem` qdisc，並依 runner 規則保留或清除私有目錄。
- **能力邊界與禁止事項**：本產生器僅提供離線設定與解析檢查（`runtime_status: not_run`）。正式試驗入口仍為 PJSUA2 2.17 的 `caller.py`、`run-hosted.sh`、`pbx_peer.py` 與 `verify_capture.py`，既有共用 `COMPOSE` 接線界線維持不變。SIPp `<pause>` 與 baresip 固定時間 `/ausrc` 僅屬定時播放，**嚴禁把定時播放當成回程音訊觸發的動態插話**；三個 UA 的動態插話與 `netem` 故障能力仍皆為未實測（`not_run`）。

### SIPp／baresip 比較收據驗證（DEV-6）

`comparison_inputs.py`（DEV-5）只產生與驗證 hosted 重跑前的離線設定／音訊輸入（`runtime_status: not_run`），本身不解析任何實際跑完的擷取證據。`comparison_results.py`（DEV-6）補上同一比較流程的「跑完之後」那一段：驗證 hosted runner 針對 SIPp 與 baresip 各自擷取的 SIP/RTP 封包與一份 UA-agnostic 的 post-run 能力回報（`run report`），並輸出單一 `comparison-results.json` 收據。它不啟動 UA、PBX、socket、capture 或通話，只接受已存在的封包紀錄與 JSON 回報：

- **重用正式解析路徑、不複製第二套解析器**：`comparison_results.py` 直接呼叫 `verify_capture.py` 既有的 `validate_trace`（內部沿用 `dialog`、`rtp_stream`、`marker_times`）驗證同通 SIP Call-ID／CSeq、雙向 RTP 五元組（SSRC、sequence、20 ms timestamp step）與回程重疊的 WAV marker；新增的 `verify_capture.write_reconstructed_tracks` 從原本 `summarize_run` 內聯的兩次 `write_wav` 抽成共用函式，`summarize_run`（PJSUA2 官方入口）與 `comparison_results.summarize_ua_capture`（SIPp／baresip）共用同一份 `caller-rtp.wav`／`return-rtp.wav` 重建與雜湊路徑，不另外維護一份重複邏輯。
- **不假設 PJSUA2 專屬回呼欄位**：PJSUA2 的 `summarize_run` 讀 `ua.json`／`peer.json`（`ua_version`、`interrupt_after_rx_frames`、`answer_ms`/`media_ms`/`bye_ms`、PBX correlation hash）——SIPp 與 baresip 並無對應的 Python callback 可產生這類欄位。`comparison_results.py` 的 `validate_run_report`／`summarize_ua_capture` 只讀取 UA-agnostic 的 5 個欄位（`version`、`return_triggered_interruption`、`scheduled_playback_only`、`dynamic_barge_in_status`、`fault_injection_status`），完全不觸碰、不要求 PJSUA2 專屬欄位；PJSUA2 入口 `verify_capture.summarize_run` 的既有嚴格回程觸發判定（`validate_trace` 的 `first[0] < returned[0] < interrupt[0]` 排序與重疊 marker 數）維持不變，未被放寬。
- **版本與能力宣告雙重核對**：`_load_manifest` 載入既有 `comparison-manifest.json` 後，先核對其 `sipp.version`/`baresip.version` 與 `comparison_inputs.py` 的 `SIPP_VERSION`/`BARESIP_VERSION` 一致，並再次核對 manifest 自身的 `return_triggered_interruption=false`／`scheduled_playback_only=true`／`dynamic_barge_in_status`／`fault_injection_status=not_run` 未被竄改；`validate_run_report` 接著要求 post-run `run report` 逐欄位等於該 manifest 區段，且硬性核對 `return_triggered_interruption` 必須是 `False`、`scheduled_playback_only` 必須是 `True`、兩個能力欄位必須是 `not_run`——即使 manifest 與 report 兩邊同時被竄改為宣稱已觸發回程插話或已完成動態插話/故障測試，仍在對應層被拒絕，**定時播放絕不得認列為回程觸發的動態插話或 netem 故障實測**。
- **離線負例覆蓋**：`test_spike.py` 的 `ComparisonResultsTests`（8 項）以 `TraceTests` 既有的合成封包序列（`trace()`／`stream()`）模擬 SIPp／baresip 各自的擷取，覆蓋正常雙向（兩軌 WAV 雜湊相異、重疊 marker 數核對）、缺回程（RTP 封包存在但回程音軌靜音）、缺軌（整個回程方向無任何 RTP 封包）、錯誤通話（Call-ID 不符）、版本不符（`run report.version` 與 pinned manifest 不符）、及兩種錯誤能力宣告（`return_triggered_interruption=true`、`dynamic_barge_in_status="passed"`，含 manifest 本身遭竄改仍被拒絕的補充案例）。
- **能力邊界**：本模組僅驗證已存在的封包紀錄與 JSON 回報是否符合既有 manifest 與正式解析路徑；實際啟動 SIPp／baresip、擷取 hosted PCAP 與產生 post-run `run report` 仍由母卡 `VOICE-E2E-SIP-UA-SPIKE-001` 的授權隔離 runner 完成（`not_run`）。`comparison_results.py` 的 CLI 入口（`tshark` 經 `verify_capture.trace_rows` 解析真實 PCAP）未在本輪離線測試中以子行程方式呼叫，與既有 `verify_capture.py` CLI 的 `trace_rows`/`main()` 相同，只以直接函式呼叫覆蓋核心驗證邏輯；PJSUA2 官方試驗入口、`caller.py`、`pbx_peer.py`、`run-hosted.sh` 與 `comparison_inputs.py` 均未變更。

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
- `verify_capture.py` 的 `inspect_package` 與 `summarize_run` 共用同一固定套件驗證路徑（`_verify_package`），核對受控 archive 大小／SHA-256、`opt/drts-pbx/share/drts-build.json` 大小／SHA-256、Asterisk/pjproject/libsrtp 版本、`buildoptSum`、`runtimeExecuted: false`、`#3866` `inputs.lock.json` 來源鎖定、`requiredTimingModule == res_timing_timerfd.so`，以及所有內含 ELF（含 `res_timing_timerfd.so` 的魔數、大小與 SHA-256）。其 `validate_trace`／`summarize_run` 對齊 UA Call-ID hash、SIP 方向和 CSeq、SDP RTP 埠、ACK–BYE 視窗及兩個 RTP 五元組。要求方向各自單一 SSRC、無 sequence 缺口、160 timestamp step，並檢查第二段 caller WAV 與回程有至少六個 tone packets 重疊；從 wire 重建兩軌 WAV，查 PBX ingress 與 UA RX callback WAV 的 marker，輸出封包數、到達 jitter 估計及 WAV、PCAP、PBX package／manifest SHA-256。

`summarize_run` 保留 `evidence_class: sip_pbx_media_spike`（原始欄位）。合成測試對端屬於確定性媒體驗證，live D2 通過數為 0；Live provider、DB、業務工具、真人與 PSTN 另由相應驗收項處理，不得將本離線測試或媒體試驗列為 live D2 驗收。

## 受控 hosted 重跑

在已核准的隔離 runner 內使用獨立 network namespace、loopback、空的 run 目錄
和合成 URI。唯一路徑是該次 PBX。先核對無外網／產品網段路由、沒有 trunk、
沒有其他 SIP 傳輸、capture 受控、raw 檔案以 runner 存取規則保留。
工作 VM 禁止啟動 UA、PBX、服務或 E2E，僅可執行下一節的離線檢查。

1. 解包前僅先以唯讀純預檢命令 `python3 -B tests/e2e/voice-audio/sip-ua-spike/verify_capture.py /tmp --candidate-sha "$(git rev-parse HEAD)" --pbx-package "$PBX_PACKAGE" --preflight-package-only`（同下方「離線回歸與驗收」命令；`verify_capture.py:413–416` 驗證成功即返回 0，不建立執行目錄、不要求 ARI 環境也不啟動任何擷取或程序）核對受控原包：確認 archive（18,636,049 bytes，SHA-256 `77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7`）、`opt/drts-pbx/share/drts-build.json`（51,399 bytes）、來源鎖定（`sourceCommit: 6336b2b94982e5adbe4b02c24221d53a7b130d8c`）、`requiredTimingModule` 為 `res_timing_timerfd.so` 且實際 `res_timing_timerfd.so` ELF（257,224 bytes）與全體內含 ELF 皆符合 `#3866` manifest。純預檢通過後才以 read-only 原件解包到 runner 的私有 staging，確認相容 library closure，用同一份 package 內的 binary 與 module 路徑配置 Asterisk 的 `asterisk.conf`，config／run／log／spool／DB 目錄指向該次私有目錄；只在該 staging 的 module 目錄 autoload。載入後保存 `core show version`、`module show`、成功的 `timing test` 及 package、manifest digest 供比對。待步驟 2–3 的 PBX 與工具皆就緒後，才於步驟 4 由 `run-hosted.sh` 重驗受控原包（`run-hosted.sh:33–43`）並建立執行目錄執行 `baseline`／`no-return`（毋須新增腳本模式）。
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
4. 步驟 2–3 的 PBX 與工具皆就緒後，從乾淨的候選 checkout 執行。runner 提供完整
   `VOICE_SPIKE_CANDIDATE_SHA`、核准的 `VOICE_SPIKE_PBX_PACKAGE_SHA256`（必須等於 `77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7`）、
   `VOICE_SPIKE_ARI_PASSWORD`、`PBX_PACKAGE` 與既有受控目錄 `SPIKE_EVIDENCE`。`run-hosted.sh` 會先重驗乾淨 checkout、archive 大小／SHA-256 與 `verify_capture.py --preflight-package-only`（`run-hosted.sh:20–43`），再建立新執行目錄並啟動擷取、peer 與 UA（`:44–108`）。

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

```bash
timeout 120s python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v
timeout 90s python3 -B tools/ci/check_test_coverage.py
bash -n tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh
timeout 30s python3 -B tests/e2e/voice-audio/sip-ua-spike/verify_capture.py /tmp \
  --candidate-sha "$(git rev-parse HEAD)" --pbx-package "$PBX_PACKAGE" --preflight-package-only
git diff --check origin/dev...HEAD
```

### 歷史 CI 與本輪離線實測摘要

- `#3850`（head `087da476a1594412a99c144c5063897f8ea428ee`，測試合併版 `970e7b48f0c854002aeeb3cdb8ce06c43f50a9e4`）：[49044305078 · Change scope](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49044305078/job/150857840002) 實跑 `test_spike.py` 11 項、`Ran 11 tests`、`OK`、零跳過；[49044304937 · changes](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49044304937/job/150862248942) 通過 121/121 檔案覆蓋。
- `#3896`（`docs/04-uat/evidence/voice-sip-ua-preflight.md` 文件版）：當時模組目錄不存在於 `dev`，共用 CI 依目錄缺席規則略過 SIP 測試，檔案覆蓋為 124/124。
- `VOICE-E2E-SIP-UA-SPIKE-001-DEV-4` 本機實測（Python 3.12.3）：
  - `test_spike.py`（直接 discovery 與共用 CI `Verify SIP audio spike offline` 步驟）：`Ran 19 tests`、`OK`、零跳過、退出 0（保留原 11 項行為並新增 8 項固定套件與 `run-hosted.sh` 正反例）。
  - `tools/ci/check_test_coverage.py`：`all 126 test files yield tests CI runs.`，退出 0。
  - `#3821` 舊包預檢（`codex-check-5b/drts-pbx.tar.gz`）：退出 1，輸出 `Evidence verification failed: PBX package archive size mismatch`（首個拒絕點於 `verify_capture.py:139`，`18,532,088 ≠ 18,636,049`，尚未讀取 manifest；另以 `tar -xOzf` 確認其 `drts-build.json` 不含 `requiredTimingModule` 鍵且無 timing ELF）；`#3866` 兩輪受控包（`check-fixed-1` 與 `check-fixed-2`）：皆輸出 `Pinned PBX package archive, manifest, source lock and res_timing_timerfd.so ELF verified`，退出 0。
- `VOICE-E2E-SIP-UA-SPIKE-001-DEV-5` 本機實測（基底 `dev` `9a6cd06880da7dddfb2ba5689400dd4b17a3e670`；相鄰候選 `b47ba683fc3fd9bd6c3a0f9751b88cf5842e0e2d` → `d0a57707f3ad8c6312f5cff429380be45b2b0e00` → R1 closeout `e4e0a74c89a5ba5745654895824b57451c7be5ae` → R2 程式碼 `dd0e6cd4fa9bcf434e7074fa819ca2be2776ae97` → R2 closeout / R3 受審版 `5036be8f94d74c37dc24ade17f012e87706cf177` → R3 程式碼修正版 `f094393a012f98a8c64cc35a35210cbbdfb67b98`，R3 README 交接版與該程式碼版共用相同 `comparison_inputs.py` `a470c339e6dceea10e4a3845c1cd0a5b6f6ceb2d786cd354e4fceee183058fc7` 與 `test_spike.py` `afad476f8e8be8265e5676827add6da7bce884b50f309fc2d013df83a774bf48` 位元組）：
  - `test_spike.py`（直接 discovery 與共用 CI `Verify SIP audio spike offline` 步驟，Python 3.12.3）：完整執行原 19 項與新增 10 項 `ComparisonInputsTests`（共 `Ran 29 tests`、`OK`、零跳過、退出 0）；僅於短暫存目錄產生及離線解析隔離設定與合成音訊，未啟動 UA、PBX、服務或網路。
  - `tools/ci/check_test_coverage.py`（`all 126 test files yield tests CI runs.`）、`test_voice_audio_pr_checks.py`（`Ran 4 tests`、`OK`）、`bash -n run-hosted.sh` 與 `git diff --check origin/dev...HEAD` 皆通過（退出 0）；hosted runtime（SIPp／PJSUA2／baresip 實呼、動態插話、`netem` 故障、baseline 與 no-return）仍均為 `not_run`。
- `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6` 本機實測（基底 `dev` `79560bdbe0a9a3f544a89320eb6bc74e7a63ee04`，含 DEV-5 合併版 `f4d59f777d8d3c2575a6d2035fa016e0d98ca691`，Python 3.12.3；`comparison_inputs.py` 位元組與 DEV-5 一致，SHA-256 `a470c339e6dceea10e4a3845c1cd0a5b6f6ceb2d786cd354e4fceee183058fc7`，本輪未變更）：
  - `test_spike.py`（直接 discovery 與共用 CI `Verify SIP audio spike offline` 步驟）：完整執行原 29 項並新增 8 項 `ComparisonResultsTests`（共 `Ran 37 tests`、`OK`、零跳過、退出 0）；僅於短暫存目錄以合成封包序列驗證 `comparison_results.py`，未啟動 UA、PBX、服務、`tshark`/`capture` 或網路。
  - `tools/ci/check_test_coverage.py`（`all 126 test files yield tests CI runs.`）、`test_voice_audio_pr_checks.py`（`Ran 4 tests`、`OK`）、`bash -n run-hosted.sh`、`git diff --check origin/dev...HEAD` 皆通過（退出 0）；hosted runtime（SIPp／PJSUA2／baresip 實呼、動態插話、`netem` 故障、comparison-results 實測、baseline 與 no-return）仍均為 `not_run`。
- `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6 R1` 修正本機實測（相鄰候選：上一輪 `18202bb76b9eb9ae66fa75b9e05f1c1c2af2d567`（generation `2695a86e7c2e40bd82008b1899eb8bb7`）經 Codex2 獨審退回；本輪為其修正版，Python 3.12.3；`comparison_inputs.py` 本輪仍未變更）：Codex2 退修三項——R1-F1（`comparison_results.py` 的 `_load_manifest` 只核對五欄，未依來源契約核對 `official_spike_driver`／`fixture_profile`／`files`／`return_capture`，可被竄改成 `official_spike_driver.version=0.0.0` 等五種偽造仍通過）、R1-F2（`compare_results` 未綁定兩份報告各自的通話與擷取，同一 `trace()`／Call-ID 可被算成兩個 UA，且接受 `candidate_sha='not-a-sha'`）、R1-F3（`comparison_results.py` 無條件沿用 `verify_capture.validate_trace` 的 PJSUA2 回程觸發排序，誤拒定時播放晚到回程）。
  - `_load_manifest` 新增比對 `EXPECTED_OFFICIAL_SPIKE_DRIVER`、重建 `fixture_profile`（含型別防 bool/int）、逐檔核對 `files.*` 的實際 bytes／SHA-256，以及每個 UA 的 `return_capture`（`interface`／`capture_filter`／`reconstructed_wavs`，baresip 另含 `ua_rx_dump` 鍵集合）；僅核對這些 post-run 仍穩定的欄位，不套用要求 `sipp-messages.log` 不存在的 pre-run 守門。
  - `compare_results` 新增 `candidate_sha` 全 40-hex 格式檢查（API 層，非僅 CLI）與 `captures["sipp"]["call_id_sha256"] != captures["baresip"]["call_id_sha256"]` 的重用擷取拒絕；`ComparisonResultsTests._captures` 預設改用兩個獨立 dialog（`CALL_ID`／`BARESIP_CALL_ID`），不再讓單一合成封包序列同時代表兩個 UA。
  - `verify_capture.validate_trace` 新增關鍵字參數 `require_return_triggered`（預設 `True`，`summarize_run`／PJSUA2 入口不變）；`first[-1] < interrupt[0]`（兩段順序）與重疊 marker 數兩項判定維持共用，`first[0] < returned[0] < interrupt[0]`（回程觸發排序）只在 `require_return_triggered=True` 時核對。`comparison_results.summarize_ua_capture` 改以 `require_return_triggered=False` 呼叫，讓 SIPp／baresip 的定時播放（回程可晚於插話段開始）只要求雙向重疊，不再誤判為「回程觸發插話順序錯誤」；PJSUA2 嚴格判定（`verify_capture.py:348` 行為）未被放寬。
  - `test_spike.py` 新增 4 項 `TraceTests`（`test_return_triggered_ordering_violation_is_rejected`、`test_scheduled_mode_allows_late_return_with_sustained_overlap`、`test_scheduled_mode_still_rejects_missing_duplex_overlap`、`test_caller_segment_order_violation_is_rejected_regardless_of_mode`）與 5 項 `ComparisonResultsTests`（`test_tampered_manifest_contract_is_rejected`──5 個 subTest 竄改案例、`test_reused_capture_across_uas_is_rejected`、`test_invalid_candidate_sha_is_rejected`、`test_late_scheduled_return_is_accepted_only_for_timed_comparison`、`test_fault_injection_passed_claim_is_rejected_for_both_uas`），共 46 項。
  - `python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v`：`Ran 46 tests`、`OK`、零跳過、退出 0（即 CI `Verify SIP audio spike offline` 步驟同一命令）。
  - `tools/ci/check_test_coverage.py`（`all 126 test files yield tests CI runs.`，退出 0）、`python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py -v`（`Ran 4 tests`、`OK`，退出 0）、`bash -n tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh`（退出 0）、`git diff --check origin/dev...HEAD`（退出 0）皆通過；hosted PBX package 預檢（需實體 `$PBX_PACKAGE`）與 SIPp／PJSUA2／baresip 實呼、動態插話、`netem` 故障、baseline、no-return 仍均為 `not_run`，待授權隔離 runner 執行。

### 驗收與證據對照表

| 驗收鍵／修復項 | 原始碼依據與修改位置 | 舊版結果 → 修正版結果 | 命令、退出碼與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| `DEV-5` 隔離設定與合成音訊產生器 | `comparison_inputs.py`（`ComparisonTarget`、`generate_comparison_inputs`、`_render_sipp_xml`、`_render_baresip_files`）、`audio.py`（`make_inputs`、`pcm_to_ulaw`） | 舊版 `README.md` 要求人工自訂 SIPp XML 與 baresip 私有設定 → 改以離線命令可重建之產生器輸出，限制 `127.0.0.1`、`15060`/`15061`/`15062`、`16000-16001`、單通 `max_calls=1`、停用註冊 `regint=0`、PCMU PT 0 / 20 ms | `ComparisonInputsTests`（10 項含 CLI `generate`/`validate`）與 `test_spike.py` 29/29 OK（退出 0，Python 3.12.3） | 僅離線產生與檔案解析；未安裝亦未執行 SIPp／baresip／PJSUA2 runtime |
| `DEV-5` 離線解析、反覆保護與禁止誤判規則 | `comparison_inputs.py`（`parse_and_validate_sipp_xml`、`parse_and_validate_baresip_config`、`validate_comparison_bundle`）、`test_spike.py`（`ComparisonInputsTests`） | 離線解析與正反例核對目的地、埠、PCMU、兩段 450/700 Hz 音訊、回程擷取與清理方式；拒絕非隔離目標、覆寫既有檔／目錄／符號連結、及把定時播放標為回程觸發 | `python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v`（`Ran 29 tests`、`OK`、0 skips）；`check_test_coverage.py`（126/126）、`test_voice_audio_pr_checks.py`（4/4）、`git diff --check` 退出 0 | 動態插話、`tc-netem` 故障能力、hosted 雙向媒體與回程重疊均未實測（`not_run`），保留交 `VOICE-E2E-SIP-UA-SPIKE-001` |
| `DEV-5 R1-F1`（baresip 模組載入、位置與 UDP 傳輸限制） | `comparison_inputs.py`（`DEFAULT_BARESIP_MODULE_PATH`、`REQUIRED_BARESIP_APP_MODULES`、`_validate_baresip_module_path`、`_render_baresip_files`、`_parse_baresip_main_config`、`parse_and_validate_baresip_config`）、`test_spike.py`（`ComparisonInputsTests`） | 舊版 `b47ba683f` 缺 `module_app account.so`/`menu.so`、`module_path` 與 `sip_transports udp`（`F1_HAS_MODULE_APP=False`、`F1_HAS_MODULE_PATH=False`、`F1_HAS_SIP_TRANSPORTS=False`）→ 修正版 `d0a57707f`（`comparison_inputs.py` `8eef9020...`、`test_spike.py` `487310cd...`）輸出並驗證 `sip_transports udp`、`sip_trans_def udp`、絕對 `module_path`、4 個 `module` 與 `module_app account.so`/`menu.so`，拒絕缺失、重複、額外及相對 `.`／`..` 路徑 | 離線 probe（`b47ba683f` 重現退出 0、`d0a57707f` 驗證通過）與 `test_baresip_parser_rejects_*`／`test_cli_generate_and_validate_*` 28/28 OK（Python 3.12.3，退出 0） | 實機 baresip 4.14.0 動態載入 `.so` 與啟動仍為 `not_run`；hosted runner 須於 `module_path` 提供對應模組 |
| `DEV-5 R1-F2`（SIPp `-ci` 控制 socket 隔離與嚴格 XML 白名單） | `comparison_inputs.py`（`SIPP_CONTROL_PORT`、`_sipp_command`、`_validate_sipp_command`、`_expected_cleanup_list`、`_validate_sipp_sip_headers`、`_validate_sipp_sdp`、`parse_and_validate_sipp_xml`）、`test_spike.py` | 舊版 `b47ba683f` `_sipp_command` 缺 `-ci`（`F2_HAS_CI=False`），且注入 `<setdest host="192.0.2.1" port="5060" protocol="udp"/>` 並重算 `files.sipp_xml` 後仍通過（回報 `127.0.0.1:15060`）→ 修正版 `d0a57707f` 強制 `-ci 127.0.0.1 -cp 15062` 並納入 cleanup，嚴格限定 `<scenario>`/`<send>`/`<recv>`/`<nop><action><exec rtp_stream=.../>`/`<pause>`、SIP header 與 SDP 白名單，拒絕 `<setdest>`、`<exec command>`、`next` 分支、`<!ENTITY` 及 `Route:` | 離線 probe（`b47ba683f` 重現 `F2_SETDEST_PASSED` → `d0a57707f` 拒絕 `<setdest>`）與 `test_sipp_xml_parser_rejects_*`／`test_manifest_validator_rejects_*` 28/28 OK（退出 0） | 未啟動 SIPp 3.8.0 程序或 bind 控制 socket；`not_run` |
| `DEV-5 R1-F3`（SIPp 連續 20 ms 媒體排程與片長／drain 驗證） | `comparison_inputs.py`（`SEGMENT_DURATION_MS=600`、`SIPP_FIRST_PAUSE_MS=600`、`SIPP_INTERRUPT_PAUSE_MS=800`、`SIPP_BYE_DRAIN_MIN_MS=160`、`parse_and_validate_sipp_xml`）、`test_spike.py`（`test_sipp_schedule_continuity_offline_model_against_verify_capture_rtp_stream`） | 舊版 `b47ba683f` 兩次 `pause=1 ms`（重算 hash）竟通過（`pause_ms_total=2`），且預設 `800 ms` 於兩段間留 200 ms 空白，離線送 `verify_capture.rtp_stream` 於邊界（delta 1760）被拒 → 修正版 `d0a57707f` 固定第一段 `pause=600 ms` 等於 `.ulaw` 片長、第二段 `pause=800 ms`（600 ms + 200 ms drain，允許 760–2000 ms），`0/600 ms` 離線模型（60 包、450/700 Hz 各 30 幀）通過 `verify_capture.rtp_stream` 並保留定時播放標示 | 離線 probe 與 `test_spike.py`（`test_sipp_schedule_continuity_offline_model_against_verify_capture_rtp_stream`、1 ms / 800 ms / 599 ms / 600 ms 負例）28/28 OK（退出 0） | 連續性為離線合成封包模型；實際 SIPp 3.8.0 `rtp_stream` wall-clock 與 jitter 屬 hosted `not_run` |
| `DEV-5 R1-F4`（完整 manifest 比對、寫入目標保護、128-byte 路徑上限與雜湊前值比對） | `comparison_inputs.py`（`_expected_fixture_profile`、`_strict_equal_json`、`_validate_baresip_audio_dev_path`、`BARESIP_AUDIO_DEV_MAX_BYTES=127`、`_validate_manifest`、`validate_comparison_bundle`、`generate_comparison_inputs`）、`test_spike.py` | 舊版 `b47ba683f` 允許改寫 `fixture_profile`、清空 `reconstructed_wavs`、外指 `ua_rx_dump`、預置 `ua-return.wav`、152/156/159 bytes 音訊路徑通過，且 `test_spike.py:847` 同檔自比 → 修正版 `d0a57707f` 逐鍵精準比對（含型別防 bool/int）、拒絕預存輸出或符號連結、於建目錄前強制 `<=127` bytes 上限（127 過 / 128 拒）、改用短暫存目錄並於重跑前保存雜湊比較 | 離線 probe（`b47ba683f` F4A–F4D 全過 → `d0a57707f` 全拒）與 `test_baresip_path_length_limit_enforces_128_byte_c_buffer`／`test_rejects_overwriting_*`／`test_manifest_validator_rejects_*` 28/28 OK（退出 0） | 僅離線路徑與靜態 manifest／檔案驗證；實際檔案寫入與錄音須於 hosted runner 完成 |
| `DEV-5 R2-F1`（baresip `net_interface 127.0.0.1`、僅 `lo` namespace 前提與 wildcard RTP 清理） | `comparison_inputs.py`（`BARESIP_NETWORK_ISOLATION_PREMISE`、`_render_baresip_files`、`parse_and_validate_baresip_config`、`_expected_cleanup_list`、`_validate_manifest`、`generate_comparison_inputs`）、`test_spike.py` | 舊版 `e4e0a74c8` 產生並強制 `net_interface lo`（baresip v4.14.0 `src/net.c:606–631` 會因 `sa_is_loopback` 排除 `lo` 使 `/dial` `EINVAL`），改 `net_interface 127.0.0.1` + 重算雜湊遭拒 `baresip net_interface must be lo` → 修正版 `dd0e6cd4f`（`comparison_inputs.py` `8dcf29e8...`、`test_spike.py` `0fdc464c...`）固定輸出並驗證 `net_interface 127.0.0.1`、保留 `sip_listen 127.0.0.1:15061` 與 `lo` capture、明示僅 `lo` 隔離 namespace 前提及清理 `0.0.0.0`/`::` `16000-16001`，並拒絕 `lo`/`eth0`/`0.0.0.0`/缺失（含重算雜湊） | 離線 probe（Python 3.12.3 `-B`，`e4e0a74c8` 拒絕 `127.0.0.1` → `dd0e6cd4f` 預設 `127.0.0.1` 通過並拒絕 `lo`）與 `test_baresip_parser_rejects_*`／`test_manifest_validator_rejects_*` 29/29 OK（退出 0） | 未啟動 baresip v4.14.0 進行真實 `/dial` 或 RTP socket 綁定；`not_run` |
| `DEV-5 R2-F2`（SIPp XML `<send>` CDATA、完整同通標頭、`[peer_tag_param]`、`Content-Length`、SDP 順序與規範比對） | `comparison_inputs.py`（`_extract_send_cdata_blocks`、`_validate_sipp_sdp`、`_validate_sipp_sip_headers`、`parse_and_validate_sipp_xml`）、`test_spike.py`（`test_sipp_xml_parser_rejects_*`、`test_sipp_dialog_headers_align_with_verify_capture_dialog`、`test_manifest_validator_rejects_*`） | 舊版 `e4e0a74c8` 對 BYE 錯 `Call-ID: wrong-dialog`、缺 INVITE `Call-ID`、缺 BYE `[peer_tag_param]`、INVITE `Content-Length: 0`、`s=-` 取代 `v=0` 及 `ET.tostring` 去 CDATA（重算 `sipp_xml` 雜湊後）皆誤收為完整 dialog / PT 0 → 修正版 `dd0e6cd4f` 強制單一 `<![CDATA[...]]>`、完整必要標頭與 `[call_id]`/`[peer_tag_param]`/`[len]`/`0`、SDP 無重複/不缺 `v=0`/RFC 4566 順序及最後規範產生格式比對，上述 6 案全拒並補 `verify_capture.dialog(rows, CALL_ID)` 正反例對齊 | 離線 probe（`e4e0a74c8` 6 案全過 → `dd0e6cd4f` 6 案全拒）與 `test_sipp_dialog_headers_align_with_verify_capture_dialog` 等 29/29 OK（退出 0） | 未啟動 SIPp 3.8.0 程序解析實際 XML 與執行通話；`not_run` |
| `DEV-5 R2-F3`（SIPp/baresip 安全路徑字元白名單與建目錄前防殘留） | `comparison_inputs.py`（`_SAFE_PATH_RE`、`_validate_safe_path_string`、`_validate_baresip_module_path`、`parse_and_validate_sipp_xml`、`validate_comparison_bundle`、`generate_comparison_inputs`）、`test_spike.py` | 舊版 `e4e0a74c8` 讓 `run[pid]` 產生及驗證皆通過（SIPp 3.8.0 `SendingMessage` 會展開 `[pid]`），而 `a&b` 寫入後才報 XML 錯誤並殘留 14 個子項 → 修正版 `dd0e6cd4f` 嚴格限制 `[A-Za-z0-9/._+-]` 並於建目錄前與 `validate_comparison_bundle`/`parse_and_validate_sipp_xml` 全面核對；`run_01-v4.14.0+ok` 通過，`run[pid]` 與 `a&b` 在建目錄前即拒且 `exists=False`（零殘留） | 離線 probe（`e4e0a74c8` `run[pid]` 過、`a&b` 留 14 項 → `dd0e6cd4f` 全拒且 `exists=False`）與 `test_rejects_overwriting_existing_directory_or_files` 等 29/29 OK（退出 0） | 離線字元與檔案系統檢查；實際 SIPp/baresip 執行路徑仍為 `not_run` |
| `DEV-5 R2 補充`（`.ulaw` 與 `pcm_to_ulaw(read_wav(...))` 逐位元一致與 `cleanup=[]` 拒絕回歸） | `comparison_inputs.py`（`_check_ulaw_matches_wav`、`validate_comparison_bundle`、`_validate_manifest`）、`test_spike.py` | 舊版 `e4e0a74c8` 將 `caller-first.ulaw` 每 byte XOR `0x80` 並重算雜湊仍過（僅驗音調能量/頻率） → 修正版 `dd0e6cd4f` 於 `validate_comparison_bundle` 逐位元組比對 `first_ulaw`/`interrupt_ulaw` 與對應 WAV 轉換結果，拒絕 XOR `0x80` 並明列 `sipp`/`baresip` `cleanup=[]` 拒絕測試 | 離線 probe（`e4e0a74c8` XOR `0x80` 過 → `dd0e6cd4f` 拒絕 `first ulaw bytes do not match`）與 `test_manifest_validator_rejects_*` 29/29 OK（退出 0） | 僅離線比對產生檔案；實際 RTP 封包送出由 hosted 實測覆蓋 |
| `DEV-5 R3-F1`（baresip `conf_parse` 首 byte `#` 原始行解析與帳號參數 `;` 邊界／規範格式） | `comparison_inputs.py`（`_read_baresip_active_lines`、`_render_baresip_account_line`、`_parse_baresip_main_config`、`_parse_baresip_accounts`、`parse_and_validate_baresip_config`）、`test_spike.py` | 舊版 `5036be8f9` 先 `strip()` 再判 `#` 且 `rest.split(";")` 未要求前置 `;`，對 ① 追加 `" #<sip:extra@192.0.2.1:5060>;regint=3600"` 及 ② `">regint=0"`（重算 `baresip_accounts` 雜湊）均通過並回報 `regint=0`（CLI `validate` 退出 0） → 修正版 `f094393a0` 依 baresip v4.14.0 `conf_parse` 僅跳過空行或首 byte `#`、強制 `>` 後以 `;` 開頭（無尾隨 `;`／空參數）並於語意檢查後比對單一固定帳號規範格式；兩案皆拒（CLI 退出 1） | 離線 probe（`5036be8f9` `R3_F1_1 regint=0 cli_rc=0` / `R3_F1_2 regint=0` → `f094393a0` `expected exactly 1 baresip loopback account, found 2` / `cli_rc=1` / `must begin with ';'`）與 `test_baresip_parser_rejects_*`、`test_manifest_validator_rejects_*`、`test_cli_generate_*` 29/29 OK（退出 0） | 僅離線靜態解析與單元／CLI 測試，未啟動 baresip v4.14.0 或發送 SIP 封包（`not_run`） |
| `DEV-5 R3-F2`（`Path()` 正規化前逐字檢查絕對規範路徑、原始 127-byte 長度與固定目標） | `comparison_inputs.py`（`_validate_canonical_abs_path_raw`、`_validate_baresip_audio_dev_path`、`_validate_baresip_module_path`、`parse_and_validate_sipp_xml`、`parse_and_validate_baresip_config`）、`test_spike.py` | 舊版 `5036be8f9` 先以 `Path()` 正規化，對 `audio_source`／`audio_player`／`/ausrc` 檔名末加 `/`（`open(原字串,"rb")` 觸發 `NotADirectoryError:20`）及沿 127-byte 合法邊界改 `/capture//ua-return.wav`（原始 128 bytes 超出 `play_dev[128]`）均通過 → 修正版 `f094393a0` 於 `Path()` 前逐字核對原始 byte 長度、絕對規範路徑（禁尾 `/`、`//`、`.`）與固定目標，保留 127-byte 正例通過並拒絕上述四案 | 離線 probe（`5036be8f9` 4 案皆過 → `f094393a0` 127-byte 正例通過且 4 案全拒，128-byte `/capture//ua-return.wav` 報 `128-byte` 上限）與 `test_baresip_path_length_limit_enforces_128_byte_c_buffer`／`test_baresip_parser_rejects_*`／`test_manifest_validator_rejects_*` 29/29 OK（退出 0） | 離線路徑與檔案驗證；實際 baresip `aufile` 開檔與寫入由 hosted 實測覆蓋（`not_run`） |
| `DEV-5 R3 補充`（`limitations.timed_playback_not_return_trigger` 固定禁止文案） | `comparison_inputs.py`（`TIMED_PLAYBACK_NOT_RETURN_TRIGGER_NOTICE`、`_validate_manifest`、`generate_comparison_inputs`）、`test_spike.py` | 舊版 `5036be8f9` 僅驗非空字串，將 `limitations.timed_playback_not_return_trigger` 的 `MUST NOT` 改為 `MUST` 仍通過 → 修正版 `f094393a0` 抽出共用常數並強制精確比對，拒絕改寫為 `MUST` | 離線 probe（`5036be8f9` `R3_SUPP passed` → `f094393a0` 拒絕 `must match the pinned prohibition notice`）與 `limitations_must_not_changed_to_must` 29/29 OK（退出 0） | 離線 manifest 契約檢查；hosted 驗證仍屬 `not_run` |
| `DEV-5` 保留官方 PJSUA2 入口與 `COMPOSE` 界線 | `caller.py`、`pbx_peer.py`、`run-hosted.sh`、`verify_capture.py`、`audio.py`（全部未變更）、`README.md` | 未新增替代通話入口或更動共用 `COMPOSE` 接線；`README.md` 明列三 UA 動態插話／故障未實測與禁止定時播放充當回程觸發 | `git diff --stat origin/dev...HEAD` 僅含 `comparison_inputs.py`、`test_spike.py`、`README.md`；`bash -n run-hosted.sh` 退出 0 | 正式 PJSUA2 實呼與 UA 選型凍結待母卡於授權隔離 runner 完成 |
| `R1-F1`（受控 hosted 重跑第 1 步純預檢順序） | `README.md` 受控 hosted 重跑第 1／4 步、`run-hosted.sh:9–18, 33–44, 61–84`、`verify_capture.py:413–416` | 舊版 `c23ab4f33` 第 1 步要求解包前同時通過 `run-hosted.sh` 與 Python 核對（但 `run-hosted.sh` 需 ARI 環境並即建目錄／啟動擷取與 peer） → 修正第 1 步僅用 `verify_capture.py --preflight-package-only` 純預檢後解包並保留載入後 `timing test`，僅第 4 步由 `run-hosted.sh` 重驗並執行 | Python 3.12.3 `verify_capture.py --preflight-package-only` 實測 `check-fixed-1`／`check-fixed-2` 均退出 0（不建 run 目錄）；原始碼邊界核對 | 授權隔離 runner、PBX 載入、`timing test` 與第 4 步 hosted 呼叫仍為 `not_run`（留母卡） |
| `R1-F2`（`#3821` 實包內容、首個拒絕點與合成 `null` 負例） | `README.md` 固定套件段與離線摘要、`operations/verification/voice-pbx-release-build/EVIDENCE.md`（`codex-check-5b/drts-pbx.tar.gz`）、`verify_capture.py:139, 171`、`test_spike.py:173–180, 347–402` | 舊版 `c23ab4f33` L8 將 `#3821` 實包記為 `requiredTimingModule: null` → 修正區分實包 `drts-build.json` 不含 `requiredTimingModule` 鍵且無 timing ELF、正式預檢首個拒絕點為 `verify_capture.py:139` archive 大小不符（`18,532,088 ≠ 18,636,049`，未讀 manifest），以及 `test_spike.py` 合成 `null`／缺鍵 manifest 負例 | `tar -xOzf` 解析 `codex-check-5b/drts-pbx.tar.gz`；`verify_capture.py --preflight-package-only` 退出 1；`test_spike.py` 19 項 OK（退出 0） | 僅做唯讀 archive 解析與離線單測，未於 runtime 載入 PBX |
| 接回 #3850 七檔並對齊 #3866 | `tests/e2e/voice-audio/sip-ua-spike/` 全 7 檔；`audio.py`、`caller.py`、`pbx_peer.py` 與 `087da476a` 逐位元一致 | `dev` 基底無模組（CI 略過）→ 接回完整 7 檔模組並對齊草稿 `3217c6b1` 與 `docs/04-uat/evidence/voice-sip-ua-preflight.md` | `git diff 087da476a -- audio.py caller.py pbx_peer.py` 無差異；`bash -n run-hosted.sh` 退出 0 | `caller.py`、`pbx_peer.py`、`run-hosted.sh` 實呼與環境執行保留給原卡 |
| 固定套件預檢與摘要共路 | `verify_capture.py`（`PackagePin`、`PINNED_PBX_PACKAGE`、`_verify_package`、`inspect_package`、`summarize_run`）與 `run-hosted.sh` | 舊 `inspect_package` 僅驗 `asteriskVersion == 22.12.0` 且接受 `res_timing_pthread.so` → 移除舊判定，與 `summarize_run` 共用固定 archive、manifest、來源 lock、`requiredTimingModule == res_timing_timerfd.so` 與內含 ELF 檢查 | `verify_capture.py --preflight-package-only`：`#3821` 舊包退出 1（`PBX package archive size mismatch`）；`#3866` `check-fixed-1`、`check-fixed-2` 退出 0 | 本機僅做唯讀 archive 預檢，未載入 Asterisk 或執行 `timing test` |
| 離線正反例與覆蓋檢查 | `test_spike.py`（`AudioTests`、`PackageTests`、`TraceTests`） | 原 11 項行為（含合成 fixture 通過舊 `inspect_package`）→ 保留原 11 項行為，未打補丁入口拒絕合成／舊／pthread 包，並新增 8 項測試（共 19 項）覆蓋缺件、空 ELF、錯雜湊、錯 timing 宣告與 `run-hosted.sh` 預檢守門 | `unittest discover ... -p 'test_spike.py' -v` 與 CI 離線步驟皆 `Ran 19 tests`、`OK`（退出 0）；`check_test_coverage.py` 126/126（退出 0） | 合成 fixture 僅驗離線邏輯，未建立 SIP/RTP socket 或通話；不得列為媒體實測 |
| `ua_selection_and_contract` | `caller.py`（`Call`、`AudioPort`）與上表三種 UA 比較 | 離線 WAV／PCMU／事件序列檢查通過，版本與 API 靜態核對完成 | `AudioTests`（3 項）與 `TraceTests`（7 項）離線通過 | `not_run`：三個 UA 同條件 hosted 重跑、PJSUA2 實際插話、最終選型與契約凍結 |
| `hosted_sip_rtp_trace` | `pbx_peer.py`、`run-hosted.sh`、`verify_capture.py` | 離線雙向／序號回繞／重疊／WAV 雜湊正反例通過 | `TraceTests` 離線通過；`run-hosted.sh` 預檢守門離線通過 | `not_run`：授權隔離 runner、私有 capture 位置、實際 `timing test`、baseline 與 no-return 實測 |
| `same_sha_review_ci_dev_merge` | 本卡 `VOICE-E2E-SIP-UA-SPIKE-001-DEV-4` 候選與 `tools/ci/check_test_coverage.py` | 本機靜態／CI 守門皆通過 | `check_test_coverage.py` 退出 0；交 Codex2 同 SHA 獨審與 GitHub CI | 本卡合併 `dev` 後，需將合併 SHA 與差異接回母卡 `VOICE-E2E-SIP-UA-SPIKE-001` 續行外部驗收 |
| `DEV-6` 新增比較收據入口並集中共用解析路徑 | `comparison_results.py`（新檔：`_load_manifest`、`validate_run_report`、`summarize_ua_capture`、`compare_results`）、`verify_capture.py`（新增 `RECONSTRUCTED_TRACK_NAMES`、`write_reconstructed_tracks`，`summarize_run` 改呼叫共用函式） | DEV-5 僅驗證 hosted 重跑前的離線輸入（`comparison_inputs.py`，`runtime_status: not_run`），無任何模組解析 post-run SIP/RTP 擷取或 UA 回報 → 新增 `comparison_results.py` 重用 `verify_capture.validate_trace`／新抽出的 `write_reconstructed_tracks` 驗證 SIPp／baresip 各自的同通訊號、雙向 RTP 與兩軌 WAV 重建，不複製第二套解析器；`summarize_run`（PJSUA2）改呼叫同一 `write_reconstructed_tracks`，行為對既有欄位、雜湊與測試斷言不變 | `ComparisonResultsTests.test_normal_duplex_comparison_passes_for_both_uas` 與既有 `TraceTests.test_wire_evidence_also_requires_pbx_ingress_wav`（驗 `summarize_run` 重構後 6 個 `wav_sha256` 鍵不變）皆 OK；`test_spike.py` 37/37 OK（退出 0） | 僅離線合成封包與 JSON 回報；實際 hosted PCAP／`tshark`／真人 SIPp／baresip 擷取仍為 `not_run` |
| `DEV-6` 移除 PJSUA2 專屬回呼欄位假設、保留其嚴格判定 | `comparison_results.py`（`RUN_REPORT_FIELDS`、`validate_run_report`） | 若比照 PJSUA2 `summarize_run` 要求 `ua.json`/`peer.json`（`ua_version`、`interrupt_after_rx_frames`、`answer_ms`/`media_ms`/`bye_ms`、PBX correlation hash）會對 SIPp／baresip 永遠失敗（兩者無對應 callback）→ `comparison_results.py` 只讀 5 個 UA-agnostic 欄位，不觸碰 PJSUA2 專屬欄位；`verify_capture.summarize_run` 的既有 `ua_version == "2.17"`、`interrupt_after_rx_frames >= 3` 等嚴格判定逐行保留未動 | `git diff origin/dev...HEAD -- verify_capture.py` 僅見 `write_reconstructed_tracks` 抽出，無 `summarize_run` 判定邏輯刪改；`ComparisonResultsTests` 8/8 OK 且未匯入／讀取 `ua.json`／`peer.json` | 僅靜態核對與離線合成測試；PJSUA2 hosted 回程觸發的真實插話仍待母卡驗收 |
| `DEV-6` 定時播放不得認列動態插話／故障，雙重防竄改 | `comparison_results.py`（`_load_manifest`、`validate_run_report`） | 若只核對 `run report` 與 manifest 逐欄位相等，manifest 本身被竄改為 `True`／已測時仍會通過 → `_load_manifest` 先核對 manifest 的 `return_triggered_interruption=false`／`scheduled_playback_only=true`／`dynamic_barge_in_status`／`fault_injection_status=not_run` 未被竄改，`validate_run_report` 再對 `run report` 做相同硬性核對（不只是與 manifest 相等） | `ComparisonResultsTests.test_false_capability_claim_is_rejected`（report 竄改）與 `test_manifest_tampering_toward_false_capability_is_also_rejected`（manifest 竄改）皆拒絕（退出對應 `EvidenceError`/`ComparisonResultError`），37/37 OK | 僅離線 JSON 竄改測試；hosted runner 實際回報格式與產生流程仍待母卡以授權隔離環境制定 |
| `DEV-6` 離線正反例與零略過 discovery | `test_spike.py`（`ComparisonResultsTests`，8 項：正常雙向、缺回程、缺軌、錯誤通話、版本不符、兩種錯誤能力宣告、缺鍵回報） | DEV-5 的 29 項未覆蓋 post-run 比較收據 → 新增 8 項覆蓋 `comparison_results.py` 全部驗收情境，複用 `TraceTests` 既有合成封包序列不另造解析器 | `python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v`：`Ran 37 tests`、`OK`、零跳過、退出 0；`check_test_coverage.py`（126/126）、`test_voice_audio_pr_checks.py`（4/4）、`bash -n run-hosted.sh`、`git diff --check origin/dev...HEAD` 皆退出 0 | 合成 fixture 僅驗離線邏輯；真實 SIPp／baresip hosted 擷取、PCAP 與 post-run 回報產生流程仍為 `not_run` |
| `DEV-6 R1-F1`（`_load_manifest` 只核對五欄，未依來源契約核對，且未驗證寫入 `official_spike_driver`） | `comparison_results.py`（新增 `EXPECTED_OFFICIAL_SPIKE_DRIVER`、`EXPECTED_MANIFEST_FILE_PATHS`、`RETURN_CAPTURE_KEYS`、`_expected_fixture_profile`、`_load_manifest`） | 舊版 `18202bb76`（Codex2 retry）：`_load_manifest` 只核對 5 個能力欄位 → `ComparisonResultsTests._bundle_and_manifest`／`_captures` 構造的暫存 manifest 分別刪除 `sipp.return_capture.reconstructed_wavs` 最後一項、移除 `baresip.return_capture`、`official_spike_driver.version` 改 `0.0.0`、`fixture_profile.ptime_ms` 改 `40`、`files.first_wav.sha256` 改 64 個 `0`，`compare_results` 全部通過並可輸出 `0.0.0` → 修正版逐一核對 `official_spike_driver`、重建 `fixture_profile`、對 `files.*` 的實際 bytes/SHA-256 及每個 UA 的 `return_capture` 結構，五案全拒且 `validate_comparison_bundle` 獨立確認為真違規，容許 post-run 已存在的 SIPp log／baresip capture | `test_tampered_manifest_contract_is_rejected`（5 個 `subTest`，各先以 `validate_comparison_bundle` 確認違規再核對 `compare_results` 拒絕）；`test_spike.py` 46/46 OK（Python 3.12.3，退出 0） | 僅離線合成 manifest 竄改測試；hosted 實際 manifest 產生與傳遞流程仍為 `not_run` |
| `DEV-6 R1-F2`（兩份報告未綁定各自通話／擷取，同一 `trace()`／Call-ID 可算兩個 UA，且接受無效 `candidate_sha`） | `comparison_results.py`（`compare_results` 新增 `CANDIDATE_SHA_RE` 全 40-hex 檢查與 `call_id_sha256` 重用拒絕）、`test_spike.py`（`BARESIP_DIALOG_ID`／`BARESIP_CALL_ID`、`_captures` 預設改用兩個獨立 dialog） | 舊版 `18202bb76`：`ComparisonResultsTests._captures` 預設讓 sipp／baresip 共用同一 `trace()` 與 `CALL_ID`，`main()` 指向同一合成輸入、相同 test-dialog、不同輸出目錄仍各自產出 55/55 包與 WAV 摘要；`compare_results(candidate_sha="not-a-sha", ...)` 亦不拒絕 → 修正版要求 `captures["sipp"]["call_id_sha256"] != captures["baresip"]["call_id_sha256"]`，且 `compare_results` 本身（非僅 CLI）核對 `candidate_sha` 全 40-hex；正例改用兩個獨立 dialog，合成音軌雜湊相同不觸發拒絕 | `test_reused_capture_across_uas_is_rejected`、`test_invalid_candidate_sha_is_rejected`、`test_normal_duplex_comparison_passes_for_both_uas`（兩個獨立 Call-ID 正例）；`test_spike.py` 46/46 OK（退出 0） | 僅離線合成擷取重用測試；hosted 實際兩次獨立通話擷取流程仍為 `not_run` |
| `DEV-6 R1-F3`（共用解析路徑無條件套用 PJSUA2 回程觸發排序，誤拒定時播放晚到回程） | `verify_capture.py`（`validate_trace` 新增 `require_return_triggered` 關鍵字參數）、`comparison_results.py`（`summarize_ua_capture` 改以 `require_return_triggered=False` 呼叫）、`test_spike.py`（`TraceTests._late_return_trace`、新 4 項正反例） | 舊版 `18202bb76`：ACK `.05`／BYE `1.50`，`stream(.10,16000,16012,[FIRST_HZ]*30+[INTERRUPT_HZ]*30)` 加 `stream(.74,16012,16000,[RETURN_HZ]*32)`（第二段 `.70` 開始、雙向連續重疊 27 包）仍被 `compare_results` 拒絕為 `return-driven interruption out of order` → 修正版將排序判定拆分：`first[-1] < interrupt[0]`（兩段順序）與重疊 marker 數兩項判定維持共用，`first[0] < returned[0] < interrupt[0]`（回程觸發排序）只在 `require_return_triggered=True`（PJSUA2 `summarize_run`）核對；`comparison_results.py` 改用 `require_return_triggered=False`，上述晚到回程改為通過且 `dynamic_barge_in_status`／`fault_injection_status` 仍為 `not_run` | `test_return_triggered_ordering_violation_is_rejected`（PJSUA2 嚴格路徑仍拒絕同一晚到案例）、`test_scheduled_mode_allows_late_return_with_sustained_overlap`、`test_scheduled_mode_still_rejects_missing_duplex_overlap`（定時模式仍要求實際重疊）、`test_caller_segment_order_violation_is_rejected_regardless_of_mode`、`test_late_scheduled_return_is_accepted_only_for_timed_comparison`；`test_spike.py` 46/46 OK（退出 0） | 僅離線合成封包序列排序測試；PJSUA2 hosted 回程觸發插話與 SIPp／baresip hosted 定時播放實測仍為 `not_run` |
| `DEV-6` `same_sha_review_ci_dev_merge` | 本卡 `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6` 候選與 `tools/ci/check_test_coverage.py` | 本機靜態／CI 守門皆通過 | `check_test_coverage.py` 退出 0；交 Codex2 同 SHA 獨審與 GitHub CI | 本卡合併 `dev` 後，需將合併 SHA 與差異接回母卡 `VOICE-E2E-SIP-UA-SPIKE-001` 續行外部驗收 |

### 接回母卡（`VOICE-E2E-SIP-UA-SPIKE-001`）交接紀錄

- **原分支／PR 保留**：`#3850`（`origin/codex/voice-e2e-sip-ua-spike-001` @ `087da476a1594412a99c144c5063897f8ea428ee`）與母卡原候選保留不變；`DEV-4`、`DEV-5` 與 `DEV-6` 皆為可獨立驗證之開發單，不代行外部操作或修改共用 CI／PBX／`COMPOSE` 接線；`DEV-6` 不改動 `comparison_inputs.py` 或其候選。
- **與 `087da476a`／`9a6cd0688`／`f4d59f777d8d` 差異範圍**：
  - 未變更（與 `9a6cd0688` 位元一致）：`tests/e2e/voice-audio/sip-ua-spike/audio.py`、`tests/e2e/voice-audio/sip-ua-spike/caller.py`、`tests/e2e/voice-audio/sip-ua-spike/pbx_peer.py`、`tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh`。
  - 未變更（與 `f4d59f777d8d` 位元一致，本輪未寫入）：`tests/e2e/voice-audio/sip-ua-spike/comparison_inputs.py`（SHA-256 `a470c339e6dceea10e4a3845c1cd0a5b6f6ceb2d786cd354e4fceee183058fc7`）。
  - `DEV-5` 新增（與 `f4d59f777d8d` 位元一致，`DEV-6` 未再修改）：`tests/e2e/voice-audio/sip-ua-spike/comparison_inputs.py`（SIPp 3.8.0 與 baresip 4.14.0 離線比較輸入產生器與解析驗證器，含 R1 F1–F4、R2 F1–F3 及 R3 F1–F2／補充修正）。
  - `DEV-6` 新增／更新（僅限授權四檔）：`tests/e2e/voice-audio/sip-ua-spike/comparison_results.py`（新檔，post-run SIPp／baresip 比較收據驗證入口；R1 補強 `_load_manifest` 來源契約核對、`compare_results` 的 `candidate_sha` 格式與擷取重用拒絕）、`tests/e2e/voice-audio/sip-ua-spike/verify_capture.py`（抽出共用 `write_reconstructed_tracks`／`RECONSTRUCTED_TRACK_NAMES`；R1 為 `validate_trace` 新增 `require_return_triggered` 關鍵字參數，`summarize_run` 判定邏輯不變）、`tests/e2e/voice-audio/sip-ua-spike/test_spike.py`（保留原 29 項、DEV-6 初版新增 8 項 `ComparisonResultsTests`，R1 再新增 4 項 `TraceTests` 與 5 項 `ComparisonResultsTests`，共 46 項）、`tests/e2e/voice-audio/sip-ua-spike/README.md`（補充比較收據設計、R1-F1–F3 驗收對照表與本接回紀錄）。
- **母卡續留外部驗收**：授權隔離 runner、私有 capture 位置、`res_timing_timerfd.so` 載入與 `timing test`、hosted baseline（`summary.json`）、no-return 控制組、SIPp／PJSUA2／baresip 三種 UA 同條件 hosted 重跑（含實際產生 `comparison_results.py` 所需的 PCAP 與 post-run `run report`）與動態插話／`netem` 故障實測及契約凍結，均保留由 `VOICE-E2E-SIP-UA-SPIKE-001` 完成後辦理驗收。
