# SIP UA media spike

本模組原由 `VOICE-E2E-SIP-UA-SPIKE-001`（[#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850)，`origin/codex/voice-e2e-sip-ua-spike-001` @ `087da476a1594412a99c144c5063897f8ea428ee`）交付，規格使用 [PR #3847 的 35e4cfa5](https://github.com/ajoe734/drts-fleet-platform/tree/35e4cfa5c33ca24f6a63f38693d06f28a9c3a7ad) 內的架構 §4.2–4.3、執行計畫 §2–5 和 UAT §2、§5。
`VOICE-E2E-SIP-UA-SPIKE-001-DEV-4` 以專用工作區草稿（SHA-256 `3217c6b1680e6b52c9d1e8f46d1fc1953bcd51db14b618a9df9cc0794597905d`）與 `docs/04-uat/evidence/voice-sip-ua-preflight.md` 為準，保留原卡與 [#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850) 分支歷史，將七檔完整模組接回 `dev` 候選，並落地固定 PBX 套件預檢與離線負例。`VOICE-E2E-SIP-UA-SPIKE-001-DEV-5` 以包含 `9a6cd06880da7dddfb2ba5689400dd4b17a3e670` 的 `dev` 為基準，新增 `comparison_inputs.py` 並擴充 `test_spike.py` 與本頁，將 SIPp 與 baresip 同條件比較所需的隔離設定、合成音訊與離線重跑解析補齊；原卡 `VOICE-E2E-SIP-UA-SPIKE-001` 與 [#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850) 保留不變。`VOICE-E2E-SIP-UA-SPIKE-001-DEV-6` 以包含 `f4d59f777d8d` 的 `dev` 為基準，新增 `comparison_results.py` 補齊 SIPp 與 baresip 的雙向媒體「比較收據」（post-run 證據驗證），並擴充 `verify_capture.py`、`test_spike.py` 與本頁；`comparison_inputs.py`（DEV-5 既有離線輸入產生器/驗證器）維持不變，不在本輪寫入範圍。相關 UAT 與前序文件、配置預檢、no-return 離線檢查見 `docs/04-uat/evidence/voice-sip-ua-preflight.md` 與 `tests/e2e/voice-audio/sip-ua-preflight/README.md`（DEV / DEV-2 / DEV-3）。

## 固定套件

目前固定的是 45 個模組的 PBX 套件，與其他隔離實測共用，由 [`build-pbx.sh`](../asterisk/isolated/build-pbx.sh) 產生，建置紀錄見 [Asterisk README](../asterisk/README.md#45-module-package)。
來源鎖定為 `d510477491d437356659a01b5a8e8e7acea1af24`，版本為 Asterisk `22.12.0`、pjproject `2.17`、libsrtp `2.6.0`。執行前逐一比對下列大小與 SHA-256，任一不符即停止：

- `drts-pbx.tar.gz`（19,235,898 bytes）`778615daaa40e3e26dbf7d85e758fb3d6e4b86496fb0458bcd998213c67e54b6`
- `opt/drts-pbx/share/drts-build.json`（57,222 bytes）`be4d453789ac736f162260d6fea869b48a1819c2fe47137fa64c8c924a122958`
- `opt/drts-pbx/lib/asterisk/modules/res_timing_timerfd.so`（257,224 bytes）`6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9`

固定值寫在 `verify_capture.py` 的 `PINNED_PBX_PACKAGE`，`run-hosted.sh` 直接讀取它。[`verify_pbx.py`](../asterisk/isolated/verify_pbx.py) 與 [`no-return-evidence.mjs`](../sip-ua-preflight/no-return-evidence.mjs) 各有一份，由 `test_spike.py` 的 `test_every_tool_pins_the_same_package` 核對一致。
更換套件時，數值須從實際套件讀出，見[換用 45 模組套件的紀錄](#dev-fix-f67fd1b21a3a1f91-換用-45-模組套件)。

### 先前的套件（歷史紀錄）

以下是舊套件的原始紀錄。兩個舊套件現在都會在大小核對時被拒絕。

使用 #3813 的 Asterisk 22.12.0 與雙向錄音補丁，以及
[#3821 的 release package、來源 lock 和 module manifest](../../../../operations/verification/voice-pbx-release-build/README.md)。
#3821 舊包（`codex-check-5b/drts-pbx.tar.gz`，18,532,088 bytes，SHA-256 `662c63b8675dad27c4eb462ab34a42bfe07247d30e83673aa9afc5d734472b22`）內的 `opt/drts-pbx/share/drts-build.json` 不含 `requiredTimingModule` 鍵，且包內與 `elf` 清單皆無 timing module ELF；當時按正式預檢命令實跑，首個拒絕點在 archive 大小核對（`verify_capture.py:139`，`18,532,088 ≠ 18,636,049`，退出 1 並回報 `PBX package archive size mismatch`，尚未讀取 manifest）；`test_spike.py` 另以合成負例驗證 `requiredTimingModule: null`（`old_none_declaration`、`test_pkg_version_alone_cannot_supply_duplex_timing`）與缺鍵（`omitted_required_timing`）等 manifest 層拒絕路徑（`verify_capture.py:171`）。之後改用 [#3866 的 41 模組受控套件](../../../../operations/verification/voice-pbx-release-build/EVIDENCE.md)
（dev 合併版 `dce9c63a4f461d7fd38538232772bb1991a515c1`，來源鎖定 `6336b2b94982e5adbe4b02c24221d53a7b130d8c`，Asterisk `22.12.0` / pjproject `2.17` / libsrtp `2.6.0`）。
以下大小與 SHA-256 來自兩輪離線建置紀錄（`check-fixed-1` 與 `check-fixed-2`），固定到 `DEV-FIX-F67FD1B21A3A1F91` 為止：

- `drts-pbx.tar.gz`（18,636,049 bytes）`77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7`
- `opt/drts-pbx/share/drts-build.json`（51,399 bytes）`38b941471bc23900be82f14260be7a832360c8ea822aad417d6a07eb173dbdbb`
- `opt/drts-pbx/lib/asterisk/modules/res_timing_timerfd.so`（257,224 bytes）`6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9`

`check-fixed-1` 與 `check-fixed-2` 當時均通過離線預檢。這個 41 模組套件的載入、`timing test`、雙向媒體與 no-return 結果見[隔離實測與驗收](#隔離實測與驗收)。

### 為何需要 timing module

[Asterisk 22.12.0 的 WebSocket channel driver](https://github.com/asterisk/asterisk/blob/22.12.0/channels/chan_websocket.c#L1689-L1695)
在配置雙向媒體時開啟 timer。[Timing core](https://github.com/asterisk/asterisk/blob/22.12.0/main/timing.c#L115-L143)
從載入的 timing interface 開啟 timer。

#3752 的 live provider harness 依目前 `dev` 的 `ari-loopback-leg.mjs` 使用 PBX
協定模擬，本試驗需要真正啟動同一固定版 Asterisk。

## UA 比較與選型

**選定 PJSUA2 2.17** 作為媒體 driver。三者都能完成雙向通話。PJSUA2 在同一程序內逐 frame 收送音訊，實測證明能依收到的回程決定何時送出下一段。
SIPp 保留給 signaling 與負載，baresip 保留作替代媒體 UA。

下表是同一候選、同一 PBX 套件（#3866 的 41 模組套件）、同一對端與同一擷取條件的實測。數字與證據位置見[隔離實測與驗收](#隔離實測與驗收)。

| 比較項 | PJSUA2 / PJSIP 2.17 | SIPp 3.8.0 | baresip 4.14.0 |
| --- | --- | --- | --- |
| 重跑入口 | `run-hosted.sh baseline`、`no-return` | `run-hosted.sh sipp` | `run-hosted.sh baresip` |
| 全雙工 | 通過。第二段送出時持續收到回程 | 通過 | 通過 |
| 動態插話 | **通過。** 收到三個回程 frame 才送第二段。對照組抑制回程後，第二段沒有送出 | `not_run`。scenario 的 `<pause>` 是定時播放 | `not_run`。`/ausrc` 由 runner 定時送出 |
| 分段音訊 | 兩段相接。尚未收到回程時持續送靜音，RTP 時間戳無間斷 | 相接，或只在切換處停送 20 ms | 任一 frame 都可能停送，多數在切換處，也實測到在片段中間。單通合計最長 60 ms |
| 固定丟失 1/16 RTP | 通話完成，仍由回程觸發第二段 | 通話完成 | 通話完成 |
| 自身錄製的回程 | PCM callback，`ua-return.wav` | 無，由 PCAP 重建 | `aufile`／`sndfile` 輸出 |

- 停送不是掉包：RTP 序號連續，時間戳跳過的長度與實際經過時間相符。三個 UA 的規則不同，驗證器依 UA 判定：
  - SIPp 只在開始播放新檔時把時間戳對齊 20 ms 格點（`src/rtpstream.cpp` 的 `rtpstream_grid_timestamp`），因此只出現在切換處。
  - baresip 的 `tx_thread`（`src/audio.c`）在緩衝不足一個 frame 時只推進時間戳。音檔由 `modules/aufile/aufile_src.c` 的另一個執行緒供應，
    兩邊各自每 4 ms 輪詢，所以任何 frame 都可能來不及，與換檔無關。目前 127 份擷取中有 7 份在片段中間停送。這是次數，不是發生率。
  - PJSUA2 沒有音訊時送靜音，不停送。需要控制每個 frame 送出時間的測試應使用 PJSUA2，不可假設 baresip 的片段連續。
- 丟包由 nftables 在 `lo` 出口丟棄序號最低 4 位元等於 5 的 RTP，雙向都丟，SIP 不受影響。它作用於 UA 之下，三者條件相同。
  延遲、抖動與亂序為 `not_run`，由 [`VOICE-E2E-RTP-001`](../rtp/README.md) 與 [`VOICE-E2E-FAULT-001`](../faults/README.md) 的模組負責。
- 本模組的嚴格驗證器只接受零掉包擷取，遇到遺失或亂序即拒絕。

上游文件：[SIPp 媒體](https://sipp.readthedocs.io/en/latest/media.html)、
[PJSUA2 2.17 媒體 API](https://docs.pjsip.org/en/2.17/api/generated/pjsip/group/group__PJSUA2__MED.html)、
[baresip 模組](https://github.com/baresip/baresip/wiki/Modules)。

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
- **能力邊界與禁止事項**：本產生器僅提供離線設定與解析檢查（`runtime_status: not_run`）。正式試驗入口仍為 PJSUA2 2.17 的 `caller.py`、`run-hosted.sh`、`pbx_peer.py` 與 `verify_capture.py`，既有共用 `COMPOSE` 接線界線維持不變。SIPp `<pause>` 與 baresip 固定時間 `/ausrc` 僅屬定時播放，**嚴禁把定時播放當成回程音訊觸發的動態插話**。離線模型假設 SIPp 兩段相接，實測不一定成立，見[UA 比較與選型](#ua-比較與選型)。

### SIPp／baresip 比較收據驗證（DEV-6）

`comparison_inputs.py`（DEV-5）只產生與驗證 hosted 重跑前的離線設定／音訊輸入（`runtime_status: not_run`），本身不解析任何實際跑完的擷取證據。`comparison_results.py`（DEV-6）補上同一比較流程的「跑完之後」那一段：驗證 hosted runner 針對 SIPp 與 baresip 各自擷取的 SIP/RTP 封包與一份 UA-agnostic 的 post-run 能力回報（`run report`），並輸出單一 `comparison-results.json` 收據。它不啟動 UA、PBX、socket、capture 或通話，只接受已存在的封包紀錄與 JSON 回報：

- **重用正式解析路徑、不複製第二套解析器**：`comparison_results.py` 直接呼叫 `verify_capture.py` 既有的 `validate_trace`（內部沿用 `dialog`、`rtp_stream`、`marker_times`）驗證同通 SIP Call-ID／CSeq、雙向 RTP 五元組（SSRC、sequence、20 ms timestamp step）與回程重疊的 WAV marker；新增的 `verify_capture.write_reconstructed_tracks` 從原本 `summarize_run` 內聯的兩次 `write_wav` 抽成共用函式，`summarize_run`（PJSUA2 官方入口）與 `comparison_results.compare_results`（SIPp／baresip，經 `_validate_ua_capture` 驗證後呼叫）共用同一份 `caller-rtp.wav`／`return-rtp.wav` 重建與雜湊路徑，不另外維護一份重複邏輯（R4 移除了未被 `compare_results` 使用、沒有其他呼叫端的舊入口 `summarize_ua_capture`，`_validate_ua_capture` 為現行唯一的驗證路徑）。
- **不假設 PJSUA2 專屬回呼欄位**：PJSUA2 的 `summarize_run` 讀 `ua.json`／`peer.json`（`ua_version`、`interrupt_after_rx_frames`、`answer_ms`/`media_ms`/`bye_ms`、PBX correlation hash）——SIPp 與 baresip 並無對應的 Python callback 可產生這類欄位，完全不觸碰、不要求 PJSUA2 專屬欄位；PJSUA2 入口 `verify_capture.summarize_run` 的既有嚴格回程觸發判定（`validate_trace` 的 `first[0] < returned[0]`、`returned[0] < interrupt[0]` 排序與依實際音調有聲區段核算的重疊 marker 數，見 R5）維持不變，未被放寬。現行 `comparison_results.py` 的 post-run `run report` 必填恰為 8 個 UA-agnostic 欄位（`RUN_REPORT_FIELDS`），分兩類：**識別欄位**（`candidate_sha`、`call_id_sha256`、`pcap_sha256`，由呼叫端隨 `captures[ua_key]` 一併提供並逐一核對，而非讀自 pre-run 的 `comparison-manifest.json`，因為該檔在通話發生前就已寫入）與**manifest 能力欄位**（`version`、`return_triggered_interruption`、`scheduled_playback_only`、`dynamic_barge_in_status`、`fault_injection_status`，核對 pinned manifest 對應區段）；`set(report.keys()) == set(RUN_REPORT_FIELDS)` 要求整整 8 個欄位缺一不可、多一不收，早期僅描述其中能力欄位子集的紀錄已過時。
- **版本與能力宣告雙重核對**：`_load_manifest` 載入既有 `comparison-manifest.json` 後，先核對其 `sipp.version`/`baresip.version` 與 `comparison_inputs.py` 的 `SIPP_VERSION`/`BARESIP_VERSION` 一致，並再次核對 manifest 自身的 `return_triggered_interruption=false`／`scheduled_playback_only=true`／`dynamic_barge_in_status`／`fault_injection_status=not_run` 未被竄改；`validate_run_report` 接著要求 post-run `run report` 逐欄位等於該 manifest 區段，且硬性核對 `return_triggered_interruption` 必須是 `False`、`scheduled_playback_only` 必須是 `True`、兩個能力欄位必須是 `not_run`——即使 manifest 與 report 兩邊同時被竄改為宣稱已觸發回程插話或已完成動態插話/故障測試，仍在對應層被拒絕，**定時播放絕不得認列為回程觸發的動態插話或 netem 故障實測**。
- **來源佈線深層核對（R3）**：`files` map 的自報雜湊只證明 manifest 與磁碟上該檔自己的 bytes 彼此一致，不證明 SIPp／baresip 的設定真的指向這些 pinned 來源。`_load_manifest` 另外重用 `comparison_inputs.py` 的 `parse_and_validate_sipp_xml`（帶 `expected_first_ulaw`/`expected_interrupt_ulaw`）實際解析 `sipp_xml` 的 `<pause>` 排程與 `<exec rtp_stream>` 實際指向的 `.ulaw` 路徑，並重用 `_render_baresip_files`（以該檔自報的 `module_path`，其餘參數鎖定為 pinned 值重新渲染）逐位元組核對 `baresip/{config,accounts,contacts,control-sequence.txt}` 的實際內容；兩者皆不呼叫 `comparison_inputs.py` 要求空輸出目錄、`sipp-messages.log` 尚不存在的 pre-run 閘門（post-run 時 capture 目錄與該 log 合法存在），也未另外維護第二套解析器。
- **PCAP／Call-ID 識別值格式與重用判定（R3）**：`compare_results` 在比對重用前，先以統一的小寫 64 字元 hex SHA-256 格式驗證兩個 UA 各自的 `call_id_sha256`／`pcap_sha256`（`_require_identity_hash`）；同雜湊但大小寫不同的一對、或任一邊為 `None`／非法值，均在格式檢查即被拒絕，不會留到 `!=` 比對時因型別或大小寫差異而誤判為「未重用」。兩個 UA 的重建 WAV 雜湊本身允許相同（預設合成 fixture 的 RTP payload 內容本就相同，只有 Call-ID 與 PCAP 不同），`compare_results` 不以 WAV 雜湊判斷重用。
- **先驗證兩邊、後寫入收據（R3）**：`compare_results` 先對兩個 UA 的 `run report` 與 SIP/RTP trace 各自完整驗證（`_validate_ua_capture`），全部通過後才呼叫 `write_reconstructed_tracks` 寫入任一方的 `caller-rtp.wav`／`return-rtp.wav`。先前任一 UA 驗證失敗時，另一 UA（先處理完成者）的重建 WAV 已寫入磁碟；修正該 UA 的 `run report` 後在同一組擷取目錄重跑，會因 `write_wav` 的 `xb` 互斥建立模式撞上既有檔案而得到 `FileExistsError`，而非乾淨的二次驗證結果。
- **命令、模組路徑與 limitations 契約核對（R4）**：R3 的 `_load_manifest` 只核對 pinned `sipp_xml`／baresip 設定「檔案本身」的實際內容，從未核對 manifest 自報的 `sipp.command`（`-sf` 指向哪個 XML）、`baresip.command`（`-f` 指向哪個設定目錄）、`baresip.module_path`／`modules`／`module_apps` 是否與實際解析出的設定一致，也從未讀取 `limitations` 區塊。`_load_manifest` 現重用 `comparison_inputs._validate_sipp_command` 核對 `sipp.command` 指向已驗證的 pinned `sipp_xml`，直接比對 `baresip.command == ["baresip", "-f", <baresip 設定目錄>]`，並將 `_parse_baresip_main_config` 解出的 `module_path`／`modules`／`module_apps` 與 manifest 自報值逐一核對；同時核對 `limitations.runtime_tested`／`timed_playback_not_return_trigger`／`untested_capabilities` 三欄未被竄改。合法的自訂 `module_path`（manifest 與實際設定一致）與既有 post-run 輸出不受影響。
- **逐位元組核對改讀原始 bytes（R4）**：R3 的 baresip `config`/`accounts`/`contacts`/`control-sequence.txt` 核對改用 `Path.read_text()` 讀取後與渲染字串比對，但 `read_text()` 會套用 universal-newline 轉換；把檔案所有 `\n` 改成單獨的 `\r` 後，`read_text()` 讀回時會把 `\r` 轉回 `\n`，還原出與渲染字串逐字相同的字串，使比對誤判為一致，即使該檔案以嚴格逐行解析（baresip 自身的 `conf_parse`）讀出來只剩開頭 `#` 註解一行。改為讀取 `read_bytes()` 並與渲染字串的 UTF-8 編碼位元組比較，LF 正例不受影響。
- **以已解析路徑組出 pinned 來源（R4）**：`_load_manifest` 先前用呼叫端傳入、未解析的 `bundle_dir` 直接組出 `files.*` 的實際路徑（`bundle_dir / entry["path"]`），而非 `resolved_root / entry["path"]`；當呼叫端以相對路徑（例如從父目錄傳 `Path("bundle")`）呼叫時，組出的路徑仍是相對路徑，導致 baresip 的絕對路徑要求（`audio_source`／`audio_player` 須為絕對路徑）對完全合法、未竄改的 bundle 誤判為失敗，即使改傳 `bundle_dir.resolve()` 後同一份資料即可通過。改為一律以 `resolved_root` 組出這些路徑，相對與絕對呼叫形式現在行為一致，原有符號連結檢查與設定內絕對路徑要求未被放寬。
- **移除未被使用的重複入口（R4）**：`summarize_ua_capture`（R1 抽出 `_validate_ua_capture` 後留下的舊寫入入口）未被 `compare_results` 或其他任何 Python 呼叫端使用，且繞過 `compare_results` 的「先驗證兩邊、後寫入」保護直接寫出重建 WAV；已移除，`_validate_ua_capture` 搭配 `compare_results` 內聯的寫入步驟為現行唯一路徑。
- **共用回程觸發排序拆分為兩段獨立判定（R5）**：`verify_capture.validate_trace` 先前把 `first[0] < returned[0] < interrupt[0]` 整段判定放在 `require_return_triggered` 之後，使 `require_return_triggered=False`（SIPp／baresip 定時播放）連帶跳過了左半段 `first[0] < returned[0]`——這一半並非 PJSUA2 專屬：`pbx_peer.py:51–64` 的共用 `collect_media` 只在收到 caller 的第一段音訊後才回送回程音，任何 UA 的回程音都不可能早於 caller 自己送出的第一段音訊。現在不論 `require_return_triggered` 為何都先核對 `first[0] < returned[0]`，只有右半段 `returned[0] < interrupt[0]`（回程觸發插話的排序本身，才是 PJSUA2 專屬）維持只在 `require_return_triggered=True` 核對。此參數後來改為 `ua`，見[停送規則](#停送規則)。`ua="pjsua2"` 等同原本的 `True`。
- **重疊 marker 改依實際有聲區段核算、不再把靜音算進重疊（R5）**：先前 `overlap = sum(interrupt[0] < timestamp < interrupt[-1] for timestamp in returned)` 只取插話音調第一個與最後一個 marker 之間的時間跨度；若插話段中途靜音一段後才恢復（例如先送 6 幀 700 Hz、靜音 18 幀、再送 6 幀 700 Hz），落在中段靜音窗內的回程封包仍會被算進 `overlapping_return_packets`，即使當下 caller 完全沒有送插話音調。新增 `_tone_segments` 將 marker 依連續 20 ms 幀分組為多個實際有聲區段（中間出現超過一個 frame step 的間隔即視為新區段），重疊改以「回程 marker 落在任一插話有聲區段內」核算；既有單一連續插話段（無中途靜音）的正例重疊數不受影響，既有排序、連續性與 `MIN_MARKERS` 門檻皆未放寬。
- **離線負例覆蓋**：`test_spike.py` 的 `ComparisonResultsTests`（31 項）以 `TraceTests` 既有的合成封包序列（`trace()`／`stream()`）模擬 SIPp／baresip 各自的擷取，覆蓋正常雙向（兩軌 WAV 雜湊相異、重疊 marker 數核對）、缺回程（RTP 封包存在但回程音軌靜音）、缺軌（整個回程方向無任何 RTP 封包）、錯誤通話（Call-ID 不符）、版本不符（`run report.version` 與 pinned manifest 不符）、兩種錯誤能力宣告（`return_triggered_interruption=true`、`dynamic_barge_in_status="passed"`，含 manifest 本身遭竄改仍被拒絕的補充案例）、R1/R2 既有的 manifest／音訊互換與跨候選重用負例、R3 的來源佈線竄改（5 個子案例：`<pause>` 排程、SIPp 插話段改指向 first ulaw、baresip `/ausrc` 改指向 first wav、baresip 回程路徑改名、baresip `audio_source` 改指向 interrupt wav）、PCAP 識別值大小寫重用與 `None` 值拒絕、同 WAV 異 PCAP 正例、第二個 UA 報告失敗時不得殘留已寫入 WAV 的重跑安全性驗證、R4 新增的命令／模組路徑竄改（5 個子案例：`sipp.command` 的 `-sf` 改指向另一包 XML、`baresip.command` 整段改指向另一設定目錄、`baresip.module_path` 欄位單獨竄改、retamper 實際設定檔的 `module_path` 後自洽重算雜湊、`baresip.modules` 刪除 `g711.so`）、`limitations` 契約竄改（2 個子案例：禁止文案改為肯定回程觸發、`untested_capabilities` 清空）、CR-only 控制序列繞過文字模式比對、相對 `bundle_dir` 正例、合法自訂 `module_path` 正例，以及 R5 新增的早於 caller 音訊的回程（兩個 UA 分別重現）、靜音間隔誤算重疊（timed 與 strict 各一變體），以及 manifest `evidence_class`／`runtime_status`（頂層與兩個 UA）／`cleanup`／`network_isolation_premise`／未定義欄位（頂層與 UA）共 9 個子案例的竄改負例。此計數為 DEV-6 R6 覆核的現行值（R5 文字誤記為 28 項，discovery 實測一直是 31 項）；早期接回紀錄描述的較小數字已過時。
- **能力邊界**：本模組僅驗證已存在的封包紀錄與 JSON 回報是否符合既有 manifest 與正式解析路徑；啟動 SIPp／baresip、擷取 PCAP 與產生 `run report` 的入口見受控重跑步驟 6，hosted 實跑仍由母卡 `VOICE-E2E-SIP-UA-SPIKE-001` 的授權隔離 runner 完成（`not_run`）。`comparison_results.py` 的 CLI 入口（`tshark` 經 `verify_capture.trace_rows` 解析真實 PCAP）未在本輪離線測試中以子行程方式呼叫，與既有 `verify_capture.py` CLI 的 `trace_rows`/`main()` 相同，只以直接函式呼叫覆蓋核心驗證邏輯；PJSUA2 官方試驗入口、`caller.py`、`pbx_peer.py`、`run-hosted.sh` 與 `comparison_inputs.py` 在 DEV-6 均未變更。

## Driver 契約

依上述實測凍結。更改 UA、版本、codec、frame 長度或插話條件，須以新候選重跑 `run-isolated.sh` 的全部模式。

- 建立單一 UDP SIP dialog。只使用隔離 URI `sip:media-spike@127.0.0.1:15060`。
  等 INVITE final 200、ACK、audio active 後送 PCM。完成時由 caller 發 BYE 並核對 200。
  掛斷前須先以 `setNoDev` 停止 null clock，否則 PJSUA2 可能在 RTCP BYE 之後再送一個 RTP 封包。
- `caller.py` 在 null clock 上以 8 kHz、mono、PCM16LE、20 ms callback
  掛接通話。SIP leg 採 RTP/AVP PCMU，payload type 0，160 samples／160 bytes 每包。
  SDP 只提供一條音訊軌。PJSUA2 2.17 預設另提供即時文字軌，須設 `textCount = 0`。
  第一個合成 WAV（450 Hz）之後先送靜音。接收到三個 950 Hz 回程 frame
  後才排入第二個 WAV（700 Hz），接收端在送音同時持續擷取。
- Scenario/RTP 後續適配的動作是 connect、等待 confirmed/audio active、排入
  單段或多段 PCM、等待 RX audio、保持雙向 capture、發送 hangup 和等待
  teardown。每個 wait 有時限，回報已達的階段與失敗，並以退出碼 1 結束。
  PJSUA2 物件須在 `libDestroy` 前釋放，否則程序以 134 中止，失敗原因會遺失。此最小 probe 的兩段素材
  和目標固定，RTP/SCENARIO/COMPOSE 的共享介面由後續任務接線。
- `pbx_peer.py` 以 Asterisk ARI 的 Stasis、mixing bridge、chan_websocket
  ExternalMedia 作合成對端。它在 PBX bridge 實際讀到 caller 450 Hz 後才回送獨立
  的 950 Hz 音訊，並同步檢查接下來的 700 Hz。
  [Asterisk chan_websocket](https://docs.asterisk.org/Configuration/Channel-Drivers/WebSocket/)
- `verify_capture.py` 的 `inspect_package` 與 `summarize_run` 共用同一固定套件驗證路徑（`_verify_package`），核對受控 archive 大小／SHA-256、`opt/drts-pbx/share/drts-build.json` 大小／SHA-256、Asterisk/pjproject/libsrtp 版本、`buildoptSum`、`runtimeExecuted: false`、`inputs.lock.json` 來源鎖定、`requiredTimingModule == res_timing_timerfd.so`，以及所有內含 ELF（含 `res_timing_timerfd.so` 的魔數、大小與 SHA-256）。其 `validate_trace`／`summarize_run` 對齊 UA Call-ID hash、SIP 方向和 CSeq、SDP RTP 埠、ACK–BYE 視窗及兩個 RTP 五元組。要求方向各自單一 SSRC、無 sequence 缺口、160 timestamp step（SIPp 與 baresip 去程依[停送規則](#停送規則)例外），並檢查第二段 caller WAV 與回程有至少六個 tone packets 重疊；從 wire 重建兩軌 WAV，查 PBX ingress 與 UA RX callback WAV 的 marker，輸出封包數、到達 jitter 估計及 WAV、PCAP、PBX package／manifest SHA-256。

`summarize_run` 保留 `evidence_class: sip_pbx_media_spike`（原始欄位）。合成測試對端屬於確定性媒體驗證，live D2 通過數為 0；Live provider、DB、業務工具、真人與 PSTN 另由相應驗收項處理，不得將本離線測試或媒體試驗列為 live D2 驗收。

## 受控 hosted 重跑

在已核准的隔離 runner 內使用獨立 network namespace、loopback、空的 run 目錄
和合成 URI。唯一路徑是該次 PBX。先核對無外網／產品網段路由、沒有 trunk、
沒有其他 SIP 傳輸、capture 受控、raw 檔案以 runner 存取規則保留。

`run-isolated.sh` 以一個指令完成下列全部步驟。依 `AGENTS.md` 2026-12-23 的指示，可在開發 VM 執行，約 50 秒（不含首次建置映像）：

```bash
tests/e2e/voice-audio/sip-ua-spike/run-isolated.sh "$NEW_EVIDENCE_DIR" "$PBX_PACKAGE"
```

- 候選須已提交。證據目錄須尚未存在，放在 `.local/`。第二個參數是上述 19,235,898 bytes 的 45 模組套件。
- 只有建置映像時使用網路。工具來源鎖定 SHA-256，見 `Dockerfile.isolated-tools`。
- PBX、UA 與擷取都在同一個 `--network none` 的唯讀容器內，只有 `lo`，沒有路由，也不對外開埠。容器結束時全部程序一併結束。
  候選由唯讀掛載的 git 目錄取出，不使用工作樹檔案。`NET_RAW` 只給 `tcpdump`，`NET_ADMIN` 只給 `nft`，且只作用於該容器。
- 任一步失敗即退出非 0。成功時寫入 `SHA256SUMS`，並確認 PBX 停止後沒有殘留 socket、證據內沒有 ARI 密碼。

以下是各步驟的內容，供改用其他 runner 時對照。

1. 解包前僅先以唯讀純預檢命令 `python3 -B tests/e2e/voice-audio/sip-ua-spike/verify_capture.py /tmp --candidate-sha "$(git rev-parse HEAD)" --pbx-package "$PBX_PACKAGE" --preflight-package-only`（同下方「離線回歸與驗收」命令；驗證成功即返回 0，不建立執行目錄、不要求 ARI 環境也不啟動任何擷取或程序）核對受控原包：確認 archive（19,235,898 bytes，SHA-256 `778615daaa40e3e26dbf7d85e758fb3d6e4b86496fb0458bcd998213c67e54b6`）、`opt/drts-pbx/share/drts-build.json`（57,222 bytes）、來源鎖定（`sourceCommit: d510477491d437356659a01b5a8e8e7acea1af24`）、`requiredTimingModule` 為 `res_timing_timerfd.so` 且實際 `res_timing_timerfd.so` ELF（257,224 bytes）與全體內含 ELF 皆符合套件內的 manifest。純預檢通過後才以 read-only 原件解包到 runner 的私有 staging，確認相容 library closure，用同一份 package 內的 binary 與 module 路徑配置 Asterisk 的 `asterisk.conf`，config／run／log／spool／DB 目錄指向該次私有目錄；只在該 staging 的 module 目錄 autoload。載入後保存 `core show version`、`module show`、成功的 `timing test` 及 package、manifest digest 供比對。待步驟 2–3 的 PBX 與工具皆就緒後，才於步驟 4 由 `run-hosted.sh` 重驗受控原包並建立執行目錄執行 `baseline`／`no-return`（毋須新增腳本模式）。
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
   `VOICE_SPIKE_CANDIDATE_SHA`、核准的 `VOICE_SPIKE_PBX_PACKAGE_SHA256`（必須等於 `778615daaa40e3e26dbf7d85e758fb3d6e4b86496fb0458bcd998213c67e54b6`）、
   `VOICE_SPIKE_ARI_PASSWORD`、`PBX_PACKAGE` 與既有受控目錄 `SPIKE_EVIDENCE`。`run-hosted.sh` 會先重驗乾淨 checkout、archive 大小／SHA-256 與 `verify_capture.py --preflight-package-only`，再建立新執行目錄並啟動擷取、peer 與 UA。

```bash
spike=tests/e2e/voice-audio/sip-ua-spike
timeout -k 5s 60s "$spike/run-hosted.sh" baseline "$SPIKE_EVIDENCE/baseline" "$PBX_PACKAGE"
timeout -k 5s 60s "$spike/run-hosted.sh" no-return "$SPIKE_EVIDENCE/no-return" "$PBX_PACKAGE"
```

5. baseline 要退出 0 並寫 `$SPIKE_EVIDENCE/baseline/summary.json`。no-return 控制組要求 caller 在
   duplex wait 逾時，且 peer 成功擷取第一段 caller WAV、第二段音訊未出現、
   channel 與 bridge 清理完成。另依[負控制的離線核對程序](../sip-ua-preflight/README.md#no-return-控制組的離線核對)
   核對同版 runner 紀錄與擷取。核對兩次跑完的 PBX 清理，保存 runner job、
   套件識別、實際工具版本和 capture drops 結果。擷取須用 `tcpdump --immediate-mode -B 32768`：
   一般模式結束時會遺失最後不到一秒的封包，且不計入 kernel drops。保留 raw PCAP、WAV 和 runner
   logs 在私有 evidence 位置，只提交 SHA-256、受控 URI 與去識別摘要。
6. 以同一候選與隔離條件，用下列命令依序取得 SIPp、baresip 的擷取與 run report，再產生比較收據。
   runner 的 `PATH` 另需 `sipp` 3.8.0、`baresip` 4.14.0 與 `ss`。baresip 的 RTP 監聽所有介面，
   network namespace 只能啟用 `lo`。`COMPARE_DIR` 須是尚未存在的短路徑，兩個模式共用同一份。

```bash
spike=tests/e2e/voice-audio/sip-ua-spike
python3 -B "$spike/comparison_inputs.py" generate "$COMPARE_DIR" \
  --baresip-module-path /usr/local/lib/baresip/modules
timeout -k 5s 60s "$spike/run-hosted.sh" sipp "$SPIKE_EVIDENCE/sipp" "$PBX_PACKAGE" "$COMPARE_DIR"
timeout -k 5s 60s "$spike/run-hosted.sh" baresip "$SPIKE_EVIDENCE/baresip" "$PBX_PACKAGE" "$COMPARE_DIR"
timeout 60s python3 -B "$spike/comparison_results.py" "$COMPARE_DIR" \
  --candidate-sha "$VOICE_SPIKE_CANDIDATE_SHA" \
  --sipp-directory "$SPIKE_EVIDENCE/sipp" --sipp-pcap "$SPIKE_EVIDENCE/sipp/sip-rtp.pcap" \
  --sipp-call-id "$(<"$SPIKE_EVIDENCE/sipp/call-id")" --sipp-report "$SPIKE_EVIDENCE/sipp/run-report.json" \
  --baresip-directory "$SPIKE_EVIDENCE/baresip" --baresip-pcap "$SPIKE_EVIDENCE/baresip/sip-rtp.pcap" \
  --baresip-call-id "$(<"$SPIKE_EVIDENCE/baresip/call-id")" --baresip-report "$SPIKE_EVIDENCE/baresip/run-report.json"
```

   - 兩個模式沿用步驟 4 的環境變數、候選與套件核對、擷取、peer 和清理。建立執行目錄前先跑
     `comparison_inputs.py validate`，缺檔、遭竄改或已有輸出的比較目錄在此被拒絕。UA 命令直接取自 `comparison-manifest.json`。
   - baresip 依 `control-sequence.txt` 的順序收指令。該檔沒有時間欄位，間隔取自同一 manifest 的 `sipp.media_schedule`：
     通話建立後 600 ms 送 `/ausrc`，再過 800 ms 送 `/hangup`，再過 200 ms 送 `/quit`，送出時間記在 `ua-control.log`。
     兩個 UA 的硬性時限同為 23 秒。
   - UA 結束後核對沒有殘留程序，且 UDP 15061、15062、16000、16001 已釋放。UA 的輸出移到執行目錄的 `ua-output/`，
     比較目錄因此可供另一個 UA 或重跑使用。執行若被中斷，輸出會留在比較目錄，須重新產生一份。
   - 以上全部成功且擷取零掉包時，`run-hosted.sh` 才以下列命令寫報告（baresip 同理），不必另外執行：

```bash
python3 -B "$spike/run_report.py" "$SPIKE_EVIDENCE/sipp" --ua sipp --candidate-sha "$VOICE_SPIKE_CANDIDATE_SHA"
```

   - `run_report.py` 從 `ua-version.txt`（`sipp -v` 或 `baresip -h` 的輸出）讀版本，從該次 PCAP 取 Call-ID 與雜湊，
     並以 `validate_trace` 核對通話與雙向媒體。版本不符、零通、多通或通話不完整都退出 1，不寫報告。
     成功時寫入 `run-report.json` 與 `call-id`，權限皆為 `0600`。
   - 定時播放的 UA 可在去程停送，位置與上限見下方[停送規則](#停送規則)。
   - `call-id` 是原始識別值，只留在私有目錄。執行上述命令時不可開啟 `set -x`。

   收據寫在 `$COMPARE_DIR/comparison-results.json`。合併比較前，必須用下節入口交叉核對這份收據與 baseline。
   任一缺件或核對失敗即停止。報告固定為定時播放（`scheduled_playback_only=true`），動態插話與故障注入為 `not_run`，不計 live D2 通過。

### 停送規則

停送是發送端跳過時間戳而不送封包。規則在 `verify_capture.py` 的 `may_pause` 與 `send_pauses`，嚴格驗證、丟包比較與三方對帳共用同一份。

| 串流 | 可停送的位置 |
| --- | --- |
| SIPp 去程 | 只有第二段的第一個封包 |
| baresip 去程 | 任一封包之前 |
| PJSUA2 去程、三個 UA 的回程 | 不容許 |

- 每次停送都須是 20 ms 的整數倍，且與實際經過時間相差不到 10 ms。序號缺口仍是掉包，嚴格驗證一律拒絕。
- 單通合計上限 100 ms。排程在第二段結束與 BYE 之間只留 200 ms，每次停送都會把第二段的結尾往後推。
  用掉一半以上代表主機過慢，該次不適合拿來比較。實測最長為 60 ms。
- 收據的兩個方向都有 `send_pauses`，逐次列出 `packet`（停送後第一個封包的位置，從 0 起算）與 `ms`，沒有停送時為 `[]`。
  `trace.interrupt_packet` 是第二段第一個封包的位置，兩者對照即知是否在切換處。
- 重建的 WAV 在停送處補上等長靜音。停送期間到達的回程不算重疊。

## 三種 UA 收據的離線交叉核對（DEV-7）

從儲存庫根目錄執行。由核准的候選紀錄提供 `VOICE_SPIKE_CANDIDATE_SHA`，不可從任一收據回填。
`SPIKE_EVIDENCE` 指向該輪受控證據目錄，`COMPARE_DIR` 指向 DEV-6 寫入結果的比較目錄。

```bash
timeout 15s python3 -B tests/e2e/voice-audio/sip-ua-spike/reconcile_ua_evidence.py \
  --candidate-sha "$VOICE_SPIKE_CANDIDATE_SHA" \
  --summary "$SPIKE_EVIDENCE/baseline/summary.json" \
  --comparison-results "$COMPARE_DIR/comparison-results.json"
```

- 只讀取 `summarize_run` 的 `sip_pbx_media_spike` 與 `compare_results` 的 `sip_ua_comparison_result`。
  兩個頂層及 `sipp`、`baresip` 各自的 `candidate_sha` 都要等於指定的 40 位小寫十六進位 SHA。
  核對 `official_spike_driver`、UA 身分及固定版本。缺欄、多欄、重複 JSON 鍵、錯誤類別或版本不符均拒絕。
- 三組 `trace.call_id_sha256` 各自不同，三組 `pcap_sha256` 也各自不同，皆須為 64 位小寫十六進位。
  SIPp、baresip 的 `call_id_sha256` 還須與各自 trace 一致。不同通話可重建出相同 WAV。
- PJSUA2 2.17 保留回程觸發的 callback 證據，`interrupt_after_rx_frames` 須為至少 3 的整數。
  SIPp 3.8.0 與 baresip 4.14.0 只允許定時播放，`return_triggered_interruption=false`、
  `scheduled_playback_only=true`，動態插話與故障注入均為 `not_run`。
- 每個方向的 `send_pauses` 依[停送規則](#停送規則)核對位置、順序、長度與合計上限。

退出 0 時，標準輸出為 `media_only_deterministic` JSON，含 `verification=offline_ua_reconciliation`、
指定 SHA 和三組 `captures` 的版本、識別摘要與上述能力欄位。收據讀取或核對失敗退出 1，無成功摘要。
此步只核對收據的一致性，不重解 PCAP、驗證原始套件或啟動服務。原始資料仍由兩個既有解析器驗證。
此入口不讀負控制，因此固定回報 `hosted=not_run`、`no_return=not_checked`、`live_d2_passes=0`。
缺少獨立 no-return 證據時，母卡的 hosted 正負控制驗收仍未滿足。

## 丟包比較

`run-isolated.sh` 在無丟包的四個模式之後加上丟包規則，讓三個 UA 各再通話一次，再執行：

```bash
python3 -B tests/e2e/voice-audio/sip-ua-spike/loss_report.py "$EVIDENCE" --candidate-sha "$VOICE_SPIKE_CANDIDATE_SHA"
```

- `run-hosted.sh` 必須以 `RTP loss, reorder or duplicate` 拒絕這三次擷取，證明嚴格驗證器會擋下真實掉包。
- `loss_report.py` 另行核對：三次通話正常結束，PCAP 內的序號缺口恰好都是規則指定的序號，三段音調仍在。PJSUA2 還須先收到回程才送第二段。
  停送另列在 `send_pauses`，不與 `lost` 混計，並適用同一份[停送規則](#停送規則)。
- 規則計數保存在 `loss-rule.txt`。丟在通話首尾的封包無法從 PCAP 看出，只計入該計數，因此可能比報告的 `lost` 合計多。
 收據為 `media_only_deterministic`，`live_d2_passes=0`。

## 隔離實測與驗收

**本節各表與雜湊都來自 #3866 的 41 模組套件（`77a9f65f…`），不能當作目前 45 模組套件的證據。** 45 模組套件還沒有用本工具跑過通話，須由母卡或 `VOICE-E2E-86-RUN-001` 另行實測。

環境為開發 VM 上 `run-isolated.sh` 啟動的隔離容器，不是 GitHub hosted runner。程式版本 `203f4ef3db4c064a4b8866fba84fc76572b8bb21`，
之後的提交只改本頁。交審 SHA 另以同一指令重跑，結果見母卡 handoff。
證據目錄 `E` 為主工作樹的 `.local/voice-e2e-sip-ua-spike-001/`，權限 `0700`。原始擷取與 Call-ID 只留在該處，本頁只列計數與雜湊。

固定 Asterisk 22.12.0 以 `timerfd` 啟動，`timing test` 為 1000 ms 內 50 ticks。`E/203f4ef3d-1` 到 `-20` 每四次同時執行，次數事先固定，20 次全部退出 0：

| 通話 | caller → PBX 封包 | PBX → caller 封包 | 重疊回程封包 | 停送合計 | 片段中間停送 | 其他 |
| --- | --- | --- | --- | --- | --- | --- |
| PJSUA2 baseline | 67–68 | 65 | 30 | 無 | 無 | 第二段在收到 30 個 frame 後送出（含靜音，其中至少三個是回程音） |
| PJSUA2 no-return | 350–351 | 0 | — | 無 | 無 | caller 如預期逾時。PBX 收到第一段 30 個 frame，沒有收到第二段 |
| SIPp | 60 | 68–69 | 30 | 0 或 20 ms | 無 | — |
| baresip | 60 | 67–70 | 30–31 | 20 或 40 ms | 1 通（`-13`，packet 48） | — |
| 丟包 PJSUA2 | 62–63 | 60–61 | — | 無 | 無 | 每方向缺 3–5 包，嚴格驗證器全部拒絕 |
| 丟包 SIPp | 56 | 63–65 | — | 0 或 20 ms | 無 | 同上 |
| 丟包 baresip | 56–57 | 62–65 | — | 20 或 40 ms | 1 通（`-5`，packet 49） | 同上 |

每通都有 INVITE、200、ACK、BYE、200。140 次擷取的 kernel drops 都是 0，四個無丟包模式結束後 PBX 都是 0 active channels。

第 13 次的 SHA-256 如下，該次含片段中間停送。20 次的 `SHA256SUMS` 都已複核，各檔完整雜湊在其中。

| 模式 | `sip-rtp.pcap` | `caller-rtp.wav`（去程） | `return-rtp.wav`（回程） |
| --- | --- | --- | --- |
| baseline | `679694aebf86f73ce377418eb0a86c0262ba93e7d2760d8b3694ecadbca25162` | `43f1e3afd5e4cd51851cfe895216be9fce9ea514b71e363b1a196805be9af68d` | `6b5b9ce7bf68e017095aa5ee1a6fb4e807f8422d0e23eee6530b9e5c350a83fc` |
| SIPp | `e554815557696d8c29e97f44304e47703f74cc3d165d8ec26cffabb09e037ee8` | `4ad7faa94e8269fe88c2e2afc6ba5141a661395a9ef40995474e0c8ca553f771` | `751bbdef718010f6258933bc46916938944f87d07459f79ccdb91250b8f26cfb` |
| baresip | `d3788b4578ee29842e984b52622a1e76b1a47c12a640310b5cf150d7f3158fad` | `970b97ba8069adf3d59dc12977a28cfd0cc5154f0fafec1c8221cdd42dde52a3` | `751bbdef718010f6258933bc46916938944f87d07459f79ccdb91250b8f26cfb` |
| no-return | `690fb38c70c0a014ebd87975794f37b9b6552fd2734c65ebe2b4f0f4b3307699` | — | — |

- 20 次共 60 通無丟包通話的 `pbx-ingress.wav` 都與 `caller-rtp.wav` 逐樣本相同，只差停送處補上的靜音：PBX 收到的就是 UA 經 RTP 送出的音訊。
  caller 音訊全由 UA 送出，沒有使用 PBX Playback。
- 工具版本與執行檔雜湊在 `tool-versions.txt`。映像 ID 每次建置都會變，不可用來比對工具是否相同。
- 本輪較早版本的執行：`E/6344adf3d-1` 到 `-20` 全部通過，`E/244f6cb0c-1` 到 `-8` 有 1 次失敗（`-5`）。
- 全部失敗的執行：
  - `E/011c09eec-1`、`E/72a3dec13-1`、`E/9a5896d7f-1`、`E/f21e69d71-1`、`E/cbfb1082a-1`、`-3`、`E/13cc1ee2e-1`、
    `E/review-claude2-fc679b370-1`（審查者執行）與 `E/244f6cb0c-5`：各對應下節一項缺陷。
  - `E/b32a4d402-6`：暫時 worktree 已不存在，沒有執行。

### 實測發現並修正的缺陷

舊版為 `011c09eec`，該版的 `caller.py` 等檔與 dev 相同。突變結果在 `E/mutations-b32a4d402.log`，16 種突變都使對應測試失敗，對照組通過。

| 缺陷 | 舊版實測 | 修正位置 | 修正版 |
| --- | --- | --- | --- |
| PJSUA2 物件比 `libDestroy` 活得久，且 callback 讀取已釋放的 `CallInfo` | baseline 以 134 中止（`E/011c09eec-1`） | `caller.py` 的 `onCallMediaState`、`run`；`CallerTests` | 通過 |
| SDP 多一條即時文字軌 | no-return 收據以 `Invalid SDP audio profile` 拒絕（`E/72a3dec13-1`） | `caller.py` 的 `textCount = 0` | 通過 |
| 擷取停止時遺失尾端封包，仍回報 0 drops | SIPp 報告以缺 BYE 失敗（`E/9a5896d7f-1`） | `run-hosted.sh` 的 `tcpdump` 參數 | 通過 |
| 驗證器把切換處停送當成時間戳錯誤 | baresip（`E/f21e69d71-1`）與 SIPp（`E/cbfb1082a-1`、`-3`）的真實通話被拒 | `verify_capture.py` 的 `rtp_stream`、`validate_trace` | 當時只接受切換處，對 baresip 仍過窄，見下方 F1 |
| 對端刪除 bridge 後立刻核對，偶爾仍讀到 | 通話正常，清場核對失敗（`E/13cc1ee2e-1`）。Asterisk 先回覆 `DELETE`，再由另一個執行緒移除 bridge（`main/bridge.c` 的 `bridge_dissolve`） | `pbx_peer.py` 的 `remove`；`PeerCleanupTests` | 最多等 1 秒，仍存在即失敗 |
| baresip 在片段中間停送，驗證器只容許切換處（Claude2 審查 `fc679b370` 的 F1） | 正常通話被拒：`E/review-claude2-fc679b370-1` 在 packet 19 停送。丟包報告沒有列出 `E/cbfb1082a-2`、`E/b32a4d402-2` 在 packet 43、48 的停送 | `verify_capture.py` 的 `may_pause`、`send_pauses`、`_tone_segments`，`loss_report.py`、`reconcile_ua_evidence.py`；`TraceTests`、`LossReportTests`、`ReconcileUAEvidenceTests`、`RunReportTests` | 依 UA 判定位置，逐次列出，合計上限 100 ms |
| PJSUA2 掛斷時，偶爾在 RTCP BYE 之後再送一個 RTP 封包 | no-return 收據以 `RTP after RTCP BYE` 拒絕（`E/244f6cb0c-5`，晚 0.165 ms）。`pjsua_aud_stop_stream` 先送 RTCP BYE，之後才移除 conference port，其間 null clock 仍在送音 | `caller.py` 的 `hang_up`；`CallerTests` | 掛斷前以 `setNoDev` 停止 null clock，並等該執行緒結束 |

bridge 清場一項由 `E/cleanup-probe.sh` 在真 PBX 上量測：兩個 channel 共用 bridge 時，745 次刪除中有 1 次在第一次讀取時仍存在，
修正版在 24.9 ms 內確認移除。只有一個 channel 時，415 次都沒有出現。只讀一次的舊行為會使 `PeerCleanupTests` 失敗。

停送一項以真實 PCAP 對照兩版規則，指令是 `E/f1-fix/replay-captures.py`，新舊結果在同目錄的 `replay-*.txt`：

- 修正前累積的 108 份擷取（不含 no-return）：舊版拒絕 3 份，新版拒絕 2 份。差別就是審查者那一通。其餘 2 份是上表的 134 中止與缺 BYE，兩版都拒絕。
- `E/6344adf3d-*` 與 `E/203f4ef3d-*` 共 240 份擷取（不含 no-return）：舊版拒絕 `6344adf3d-20` 與 `203f4ef3d-13` 的 baresip，新版全部接受。
- `E/f1-fix/mutate-f1.py` 對停送規則做 22 種改動，包括換回舊版、放寬 SIPp 或 PJSUA2、取消上限、時間、掉包或收據核對，都使測試失敗。對照組通過。
  結果在 `E/f1-fix/mutations-6344adf3d.log`。

掛斷一項以 `E/f1-fix/bye-race.py` 對照。它用本模組的 PJSUA2 設定反覆撥短通話，對端是最小 SIP 應答程式，不是 PBX。
原順序的 1,428 通中有 6 通在 RTCP BYE 後還有 RTP，先停 null clock 的 1,242 通中為 0。
修正前累積的 144 份 PJSUA2 擷取中有 1 份，修正後的 60 份為 0。舊的 `caller.py` 會使兩項 `CallerTests` 失敗。

### 母卡驗收對照

| 驗收鍵 | 證據 | 結果與限制 |
| --- | --- | --- |
| `ua_selection_and_contract` | [UA 比較與選型](#ua-比較與選型)、[Driver 契約](#driver-契約)、`compare/comparison-results.json`、`reconciliation.json`、`loss-report.json` | 選定 PJSUA2 2.17，契約凍結。延遲、抖動、亂序，以及 SIPp 與 baresip 的動態插話為 `not_run` |
| `hosted_sip_rtp_trace` | 上方實測表、`E/203f4ef3d-*/SHA256SUMS` | 正、負控制都通過。環境為開發 VM 的隔離容器，依 `AGENTS.md` 2026-12-23 的指示執行。離線驗證器的 `hosted=not_run` 是固定欄位，只表示驗證器自己沒有啟動通話 |
| `same_sha_review_ci_dev_merge` | 母卡 handoff 的候選 SHA 與 PR | 待 Claude2 同 SHA 獨審、CI 與合併 dev |

離線回歸：`test_spike.py` 97 項增為 114 項，失敗 0、略過 0。`bash -n` 兩個腳本通過，收集檢查 130/130。
全部結果屬 `media_only_deterministic`，live D2 通過數為 0。沒有使用 PSTN、真人音訊或 provider，通話期間沒有外部網路。

## 離線回歸與驗收

```bash
timeout 120s python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v
timeout 90s python3 -B tools/ci/check_test_coverage.py
bash -n tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh
bash -n tests/e2e/voice-audio/sip-ua-spike/run-isolated.sh
timeout 30s python3 -B tests/e2e/voice-audio/sip-ua-spike/verify_capture.py /tmp \
  --candidate-sha "$(git rev-parse HEAD)" --pbx-package "$PBX_PACKAGE" --preflight-package-only
git diff --check origin/dev...HEAD
```

### DEV-FIX-F67FD1B21A3A1F91 換用 45 模組套件

原卡為 `VOICE-E2E-86-RUN-001`，基準為 `dev` 的 `c471722cf8313b5fd69dc5f52bb22fb20e1e4039`，已含 `eeafdcdff`（#4610）與 `11a0e869c`（#4587）。程式與測試在 `6082e170f49e6a9327e71be0af56fd1a2d78f421`，兩個 `ci/` 測試檔的合成資料在 `e1c3bee3b6ed945576267c240a4c3f18b02a51e8`。
交審前併入 `dev` 的 `992b9b922f93cc0e1ab828eace9ba6718fbff18e`，其中 `044691b2ac696d9bc50fdc77393bfa23f8e49520`（#4641）修正了 `ci/hosted-plan.test.mjs` 原有的 1 項失敗。交審 SHA 的完整離線清單結果記在 handoff。
環境為開發 VM、Python 3.12.3。證據目錄 `E` 為主工作樹的 `.local/dev-fix-f67fd1b21a3a1f91/`。沒有啟動 SIP、PBX、資料庫或付費服務，也不登錄任何通話驗收。

固定值由程式從實際套件讀出後寫入，沒有手填。讀取對象是 `.local/dev-fix-b212534fdbda69c5/pbx-45-1/check-1/drts-pbx.tar.gz`，可用下列命令重讀：

```bash
stat -c %s "$PBX_PACKAGE"; sha256sum "$PBX_PACKAGE"
for member in share/drts-build.json lib/asterisk/modules/res_timing_timerfd.so; do
  tar -xOzf "$PBX_PACKAGE" "opt/drts-pbx/$member" | tee >(wc -c >&2) | sha256sum
done
tar -xOzf "$PBX_PACKAGE" opt/drts-pbx/share/drts-build.json | python3 -c '
import json, sys
lock = json.load(sys.stdin)["lock"]
print(lock["sourceCommit"], lock == json.load(open("operations/verification/voice-pbx-release-build/inputs.lock.json")))'
```

輸出在 `E/package-readback.log`：大小與三個雜湊如[固定套件](#固定套件)所列，來源提交為 `d510477491d437356659a01b5a8e8e7acea1af24`，來源鎖定與 repo 的 `inputs.lock.json` 完全相同（`True`）。套件內有 45 個模組。

| 驗收項 | 修正前（基準） | 修正後 | 證據 |
| --- | --- | --- | --- |
| 目前套件通過 | 45 模組實檔被 `verify_capture.py` 以 `archive size mismatch` 拒絕，退出 1。`no-return-evidence.mjs` 以 `Missing or wrong pbx_package_sha256` 拒絕 | 兩份獨立建置都通過，退出 0 | `E/before-real-packages.log`、`E/before-no-return.log`、`E/after-real-packages.log` |
| 舊套件被拒 | 41 模組實檔通過，退出 0 | 41、43、44 模組與 #3821 的實檔都退出 1 | 同上 |
| 測試先失敗再通過 | 新測試在舊程式上失敗：`PackageTests` 12 項中有 5 項失敗，no-return 84 項全部失敗 | `test_spike.py` 116 項、no-return 84 項全部通過，略過 0 | `E/before-spike.log`、`E/after-spike.log`、`E/after-no-return.log` |
| 各工具固定同一套件 | `run-hosted.sh` 自留一份，沒有測試核對 | `run-hosted.sh` 改讀 `verify_capture.py`，其餘兩份由測試核對。17 種單一改動都使測試失敗，對照組通過 | `E/mutations-6082e170f.log` |

離線測試沒有套件實檔，因此以相同大小的空檔與固定雜湊代替。只存在 `verify_capture.py` 一處的 timerfd 大小、版本與 `buildoptSum` 由上述實檔預檢核對。

基準版固定套件雜湊、大小或模組數的位置：

| 位置 | 固定的套件 | 本卡處理 |
| --- | --- | --- |
| 本目錄 `verify_capture.py`、`run-hosted.sh`、`test_spike.py` | 41 模組 | 改為 45 模組。`test_spike.py` 只在拒絕案例保留舊雜湊 |
| `sip-ua-preflight/no-return-evidence.mjs` 與其測試 | 41 模組 | 同上 |
| `asterisk/isolated/verify_pbx.py` | 45 模組 | 數值不變。檔頭說明仍寫本目錄固定 41 模組，不在本卡範圍 |
| `inputs.lock.json`、`infra/gcp/voice-pbx/lib/constants.ts`、`sip-ua-preflight/config.test.mjs` | 45 模組 | 不變 |
| `ci/media-receipt.test.mjs`、`ci/diagnostic-component-revisions.test.mjs` | 41 模組 | 改為 45 模組，每檔只替換套件與 manifest 兩個雜湊。兩檔的合成資料由真正的 `verifyNoReturnEvidence` 核對，只改程式時 22 項中有 11 項失敗（`E/after-ci-two.log`），替換後全部通過（`E/r2-node.log`） |
| `tests/unit/voice-line-echo-measure-20261224/pbx/run-isolated.sh` | 41 模組的歷史量測 | 已裁定保留原值。它是該次量測的紀錄，不是現行工具，同目錄 README 寫明量測對象就是這個舊套件。它自行產生設定，不使用本目錄的固定值，重跑時量到的仍是舊套件 |
| `asterisk/README.md`、`compose/resource-readback.md`、`faults/README.md`、`rtp/README.md` | 45 模組 | 不變。`asterisk/README.md` 有一句仍寫本目錄固定 41 模組，不在本卡範圍 |
| `ci/README.md`「媒體收據的套件缺口」、`scenario/call-source.md` | 說明當時的缺口 | 不在本卡範圍。合併後「三處仍釘選 41 模組套件」已不成立 |
| `docs/04-uat/evidence/voice-sip-ua-preflight.md`、`voice-pbx-release-build/EVIDENCE.md`、`voice-line-echo-measure-20261224/README.md` | 41 模組的歷史紀錄 | 保留原值 |

接回：合併後把完整 SHA 與測試結果回報 `VOICE-E2E-86-RUN-001` 與 `VOICE-E2E-COMPOSE-001`。使用 45 模組套件的實際通話與新收據仍由原卡完成。

### DEV-10 SIPp／baresip 執行入口與 run report 離線驗收

`VOICE-E2E-SIP-UA-SPIKE-001-DEV-10` 的基準為 `9c78184af5a29bef21a9d1f9b4a9a2d8e7529958`，該版沒有 SIPp／baresip 執行入口或
run report 產生器。下表的程式與測試為 `7dec1751e09c3a32efcb47cd578a8af08a1d943d`，交審 SHA 與複驗結果見本卡 handoff。
證據目錄 `E` 為主工作樹的 `.local/voice-e2e-sip-ua-spike-001-dev-10/9c78184af5a2/`，環境為開發 VM、Python 3.12.3、Bash 5.2.21。

測試在暫存 checkout 執行 `run-hosted.sh`。`sipp`、`baresip`、`tcpdump`、`tshark`、`ss`、`caller.py` 與 `pbx_peer.py` 是替身，不開 socket。
「PCAP」內容是合成封包列。套件 pin 換成合成套件的值，其餘守門、`validate`、`trace_rows` 與報告程式都是正式碼。

| 驗收項 | 修改位置 | 舊版 → 修正版 | 命令與證據 | 未驗項 |
| --- | --- | --- | --- | --- |
| 同一守門，baseline／no-return 不變 | `run-hosted.sh`，`test_run_hosted_preflight_guards_*`、`test_baseline_and_no_return_*`、`test_modes_accept_only_*` | 舊版對 `sipp`、`baresip` 退出 2。修正版四個模式都拒絕錯誤 SHA、髒 checkout 與非核准套件。baseline／no-return 測試在兩版 `run-hosted.sh` 都通過 | `E/modes-before.log`、`E/mutations.log` 的 `old run-hosted.sh` 列 | 真實套件與 PBX |
| 命令取自已驗證的 manifest | `run-hosted.sh` 的 `validate` 與 `ua_command`，`test_unusable_comparison_inputs_*` | 缺檔、遭竄改及兩種已有輸出，在兩個模式都於建立執行目錄前退出 1，沒有替身被啟動 | 略過 `validate` 的突變使 8 個子案例與中斷測試失敗，見 `E/mutations.log` | 真實 UA 是否接受這些命令 |
| 八欄報告 | `run_report.py`，`RunReportTests` | 版本不符、`-dev` 或 tag 後的建置、零通、多通與未接通都退出 1，不留報告或 `call-id`，輸出不含 Call-ID | 移除版本、單一通話、清理或權限核對的突變均失敗，見同檔 | 真實 PCAP 與 UA 版本輸出 |
| 離線串接 | `HostedUaRunTests` | 兩個模式接 `comparison_results.py` 產出收據。UA 逾時、未接通、UA 或 peer 失敗、掉包、殘留程序與未釋放的埠都不留報告。中斷時 UA 會停止。步驟 6 的命令區塊以同組替身照原文跑通 | `E/unit-7dec1751e.log`、`E/readme-step6.log` | hosted 執行與實際時序 |
| 能力界線 | `run_report.py` 的固定欄位 | 收據維持 `scheduled_playback_only=true`、兩項能力 `not_run` | 同上 | 動態插話、故障注入、live D2 均為 0 通過 |
| 回歸 | `test_spike.py` | 87 項增為 97 項，失敗 0、略過 0。`bash -n` 通過，收集檢查 130/130 | `E/unit-before.log`、`E/unit-7dec1751e.log`、`E/checks-7dec1751e.log` | Claude2 同版獨審、CI 與合併 dev |

版本輸出、退出碼與 stdin 行為依上游固定版原始碼：SIPp v3.8.0 的 `src/sipp.cpp`、`include/defines.h`，
baresip v4.14.0 的 `src/main.c`、`src/ua.c`、`modules/stdio/stdio.c`。

### DEV-8 原始 JSON 證據與離線驗收

`VOICE-E2E-SIP-UA-SPIKE-001-DEV-8` 從 `733c82b3b9b827ad02c648c2206febab1b295d1a` 接續
DEV-7 的 `65c7f71423349c0529b14c843e54ba6ed1b90e9c`。請直接把原始檔交給 CLI。
先轉成字典再序列化會丟失重複鍵，後續比對無法還原。
`evidence_json.py` 的 `load_evidence` 和 `parse_evidence` 對每個物件分別檢查解碼後的鍵名，
包括陣列中的物件。同一物件即使兩值相同也拒絕，不同物件可使用相同鍵名。

證據目錄 `E` 在主工作樹的 `.local/voice-e2e-sip-ua-spike-001-dev-8/733c82b3b9b8/`。
下列命令從儲存庫根目錄執行，使用 Python 3.12.3。基準對照只取舊版的五個 Python 模組配合本版測試。
CLI 以合成封包列替代 tshark，套件案例以合成封存檔及對應 pin 取代外部套件。

```bash
spike=tests/e2e/voice-audio/sip-ua-spike
PYTHONPATH="$spike" timeout 30s python3 -B "$E/repro.py"
timeout 60s python3 -B "$E/baseline.py"
PYTHONPATH="$spike" timeout 45s python3 -B -m unittest -v test_spike -k duplicate -k test_cli_
timeout 120s python3 -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v
```

| 驗收項 | 讀取入口 | 基準與修正結果 | 命令結果與證據 | 未驗項 |
| --- | --- | --- | --- | --- |
| 原始 run report | `comparison_results._load_run_report`、`main` | 上述兩個完整 SHA 互換，外部指定末值時舊版兩次都產生收據。修正後兩次均為 `ComparisonResultError`。固定外部 SHA 測兩個 UA，正反序及同值均退出 1，無成功輸出、收據或重建 WAV | 探針兩版均退出 0，見 `E/repro-{before,after}.log`。CLI 正負例見下列窄測 | 未讀真實 PCAP |
| 比較 manifest、UA、peer、套件 | `validate_comparison_bundle`、`_load_manifest`、`summarize_run`、`_verify_package` | 舊版放行重複欄位。新版拒絕頂層、巢狀及轉義同名鍵，保留各入口錯誤類型。封存檔內 `drts-build.json` 先核對原始長度和 SHA-256，合法 CRLF 樣本仍通過 | 含上列案例，窄測 8 項，舊版 17 個子案例失敗（退出 1），新版全過（退出 0），見 `E/targeted-{before,after}.log` | 未執行 PBX |
| 對帳與合法控制 | `reconcile_ua_evidence.main` 讀取 `summary.json` 和 `comparison-results.json` | 保留 DEV-7 頂層與巢狀拒絕行為、同版成功輸出及錯版、缺欄、擷取識別不符或重用的拒絕行為 | 上述窄測及完整 discovery。入口清單見 `E/readers.log`，目錄內其餘 `pbx_peer.py` 的 JSON 解碼只讀即時 ARI 和媒體訊息 | `hosted=not_run`、`no_return=not_checked`、`live_d2_passes=0` |
| 同版交審 | `test_spike.py`、CI 的 `Verify SIP audio spike offline` | 實作 `85ea45838de21c4c860366f1977fea522c8e6c8f`，回歸版 `d955a5024f411ead8f0a23b4d06dd6f44844aee0` 通過原 81 項及新增 6 項。交審版另隔離每個 manifest 案例的輸出目錄 | discovery 退出 0，見 `E/unit-d955a5024.log`。最終 SHA 與複驗見本卡 handoff 和 `E/unit-candidate.log` | 待 Gemini 同版獨審、完整 CI 及合併 dev |

合併後將合併 SHA 與讀取規則接回母卡 `VOICE-E2E-SIP-UA-SPIKE-001` 的受控重跑步驟 6，
在 DEV-7 對帳前保留各份原始輸入。母卡候選不變，hosted 正負控制、三種 UA 實測、選型及契約凍結仍由母卡負責。

### DEV-7 離線驗收紀錄

`VOICE-E2E-SIP-UA-SPIKE-001-DEV-7` 的基準為 `39f53f0db3378717d999779f1ff15c1378b03be9`，
含 DEV-6 合併版 `7807b45653aba76f7442eed9ffb43c64543b9800`。下表修正版程式與測試為
`035a165370e40d279792f8025cdd3526d6339241`，交審的完整候選 SHA 與複驗結果見本卡 handoff。
證據目錄 `E` 為主工作樹的 `.local/voice-e2e-sip-ua-spike-001-dev-7/39f53f0db337/`。
以 `PYTHONPATH=tests/e2e/voice-audio/sip-ua-spike timeout 30s python3 -B "$E/repro.py"` 在兩版重現。
測試以合成封包列、PCAP 替身、WAV 與合成套件的 pin 呼叫兩個產生器，修正版再呼叫新核對函式。
單獨重跑新增案例可用 `PYTHONPATH=tests/e2e/voice-audio/sip-ua-spike timeout 45s python3 -B -m unittest -v test_spike.ReconcileUAEvidenceTests`。

| 驗收項 | 原始碼依據與修改位置 | 基準與修正結果 | 命令與證據（Python 3.12.3） | 未驗項 |
| --- | --- | --- | --- | --- |
| 同版與證據類別 | `summarize_run`、`compare_results` → `reconcile_ua_evidence.py` 的 `reconcile_ua_evidence` | 只換 baseline 候選仍可各自產出收據。新入口拒絕錯版、錯類別及任一層 SHA 偏離指定值 | 重現命令退出 0，見 `E/repro-before.log`、`E/repro-035a16537.log` | 收據來源仍由授權 runner 負責 |
| 三組擷取與必要欄位 | `_capture`、`_check_scheduled`、`ReconcileUAEvidenceTests` | PJSUA2 分別與兩個 UA 共用 Call-ID 或 PCAP 的四種輸入原可各自通過，現均拒絕。相同 WAV 的三通正例通過。逐欄刪除、格式錯誤、同組 trace 矛盾或比較組互用也拒絕 | 同上。新增 10 項單測退出 0，見 `E/targeted-10.log` | 未讀真實封包 |
| 觸發方式與驗收界線 | `_check_baseline`、`_check_scheduled`、`main` | 既有兩種觸發方式分開保留。拒絕數字冒充布林、能力混用及自行附加 hosted 通過宣告。CLI 正例仍明列負控制未核對 | 上方 discovery 命令退出 0，見 `E/unit-035a16537.log` | 未做 hosted 正負控制、實際 UA 比較或選型 |
| 回歸與同版交審 | `test_spike.py`、CI 的 `Verify SIP audio spike offline` | 原 71 項與新增 10 項共 81 項通過，失敗 0、略過 0。CI 收集檢查涵蓋 129/129 份 Python 測試檔 | discovery 與 `check_test_coverage.py` 退出 0，見 `E/before.log`、`E/unit-035a16537.log`、`E/coverage-035a16537.log` | 待 Gemini 同版獨審、完整 CI 及合併 dev |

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
- `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6 R2` 修正本機實測（相鄰候選：上一輪 `87082156a34a3a06446011f7102de73307ce6baa`（generation `564b11c9d0fb49469159a6ce4609c2bc`）經 Codex2 R2 獨審退回；本輪為其修正版，Python 3.12.3；`comparison_inputs.py` 本輪仍未變更）：Codex2 R2 退修兩項並擋 CI 一項——R2-F1（延續 R1-F2，`compare_results` 仍無法辨識交錯的通話或候選：只驗五個固定能力欄位與格式化的 `candidate_sha`，未將兩份 report 各自綁定其實際擷取）、R2-F2（延續 R1-F1，post-run 仍接受違反 `return_capture` 與音訊來源契約的 manifest：`reconstructed_wavs`／`ua_rx_dump`／`pbx_rtp_port_range`／`media_schedule` 僅淺層核對或完全未核對）、R2-F3（CI 阻擋：候選 `87082156a34a` 標題誤含「 R1」且缺 `Task-ID`/`LLM-Agent`/`Reviewer` trailer，`check_commit_trailers.py` 逐筆檢查，故只追加提交無法補救）。
  - `comparison_results.py` 的 `RUN_REPORT_FIELDS` 新增三個識別欄位（`candidate_sha`、`call_id_sha256`、`pcap_sha256`，與既有五個能力／版本欄位分拆為 `RUN_REPORT_IDENTITY_FIELDS`／`RUN_REPORT_MANIFEST_FIELDS` 兩組常數）。`captures[ua_key]` 新增對應的 `call_id_sha256`／`pcap_sha256`（CLI `main()` 以 `sha256(call_id)` 與既有 `file_sha256(pcap)` 實算；API 層由呼叫端提供），`validate_run_report` 逐一核對 report 自報的 `candidate_sha`／`call_id_sha256`／`pcap_sha256` 是否等於該次擷取實際傳入的值；`compare_results` 另新增 `pcap_sha256` 不得跨 UA 重用的守門（與既有 `call_id_sha256` 守門並列）。即使 `rows`／`call_id_sha256`／`pcap_sha256` 三者（或其中之一）在兩個 UA 鍵之間整組互換而彼此仍自洽（如 CLI 將 `--sipp-pcap`／`--sipp-call-id` 與 `--baresip-pcap`／`--baresip-call-id` 一起對調，`--*-report` 不變），只要未連同該 UA 的 report 一起互換，就會與 report 自報值不符而被拒絕；`candidate_sha` 比對以同一機制阻擋同一組擷取在不同候選下被重放。
  - `_load_manifest` 的 `fixture_profile`／`return_capture.reconstructed_wavs` 改用 `comparison_inputs._strict_equal_json`（取代逐鍵 `type()` 比對與會把物件轉成鍵名清單的 `list(x) == list(expected)`），新增 `sipp.media_schedule`（重用 `comparison_inputs._expected_media_schedule`）與 `baresip.return_capture.ua_rx_dump`（重算預期路徑）的實際值核對，並重用 `comparison_inputs._check_wav_segment`／`_check_ulaw_matches_wav` 核對 `files.first_wav`／`files.interrupt_wav` 的實際音調頻率與逐位元組 mu-law 對應，而非僅自報雜湊與磁碟內容自洽；兩函式沿用 `comparison_inputs.ComparisonInputError`，故 `_load_manifest` 另行轉譯為 `ComparisonResultError` 以維持本模組單一例外型別。
  - `test_spike.py` 新增 5 項 `ComparisonResultsTests`（`test_tampered_return_capture_and_source_audio_contract_is_rejected`──5 個 subTest（`null_baresip_ua_rx_dump`、`sipp_reconstructed_wavs_rewritten_as_object`、`fixture_profile_port_range_as_floats`、`sipp_media_schedule_scheduled_playback_only_false`、`first_wav_bytes_replaced_by_interrupt_wav`）、`test_swapped_capture_identifiers_across_uas_is_rejected`、`test_swapped_pcap_identifier_across_uas_is_rejected`、`test_fully_swapped_captures_across_uas_is_rejected`、`test_report_cannot_be_replayed_under_a_different_candidate_sha`），共 51 項；`_valid_report`／`_captures` 輔助函式改按 `ua_key` 解析 `call_id_sha256`／`pcap_sha256` 預設值並新增 `candidate_sha` 參數，既有呼叫點（`_valid_report(manifest, "baresip")` 等未顯式傳入識別欄位者）行為不變。
  - `python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v`：`Ran 51 tests`、`OK`、零跳過、退出 0（即 CI `Verify SIP audio spike offline` 步驟同一命令）。
  - `tools/ci/check_test_coverage.py`（126/126，退出 0）、`python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py -v`（`Ran 4 tests`、`OK`，退出 0）、`bash -n tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh`（退出 0）、`git diff --check origin/dev...HEAD`（退出 0）皆通過；hosted PBX package 預檢與 SIPp／PJSUA2／baresip 實呼、動態插話、`netem` 故障、baseline、no-return 仍均為 `not_run`，待授權隔離 runner 執行。
  - R2-F3：依 `docs/ops/branch-strategy.md` §11.4 保留 `claude/voice-e2e-sip-ua-spike-001-dev-6`（含已推歷史 `18202bb76b9eb9ae66fa75b9e05f1c1c2af2d567`、`87082156a34a3a06446011f7102de73307ce6baa`）原樣不 amend/rebase/force-push；本輪修正改從合規基底 `origin/dev` 另開候選分支 `claude/voice-e2e-sip-ua-spike-001-dev-6-r2`，以單一筆提交涵蓋上表四檔完整差異（標題 `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6: <summary>`，補齊 `Task-ID`/`LLM-Agent`/`Reviewer` trailer），`timeout 25s python3 -B tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD` 本機重跑退出 0（提交數 1，逐筆核對通過）。原分支 `claude/voice-e2e-sip-ua-spike-001-dev-6` 與 PR #3969 保留作為歷史紀錄，不再作為候選使用。
- `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6 R3` 修正本機實測（相鄰候選：R2 收尾後重新提交的 `a67b7b2188c97517f6e383afeb241052733c829e`（generation `d3ccd50f5eca4517b0a5fc961aac8bdc`）經 Codex2 R3 獨審退回；本輪為其修正版 `4a0e6c0a9cf26d39c4e95cf73eb9dad4adc169cc`，Python 3.12.3；`comparison_inputs.py` 本輪仍未變更）：Codex2 R3 退修三項——R3-F1（`_load_manifest` 只核對 `files` map 自報雜湊與磁碟上兩份共用 WAV/mu-law 檔的音調內容，從未核對 SIPp XML／baresip 設定「是否真的指向」這些 pinned 來源、排程及回程路徑；對 `sipp_xml` 的 `<pause>` 排程或插話段 ulaw 路徑、baresip `control-sequence.txt` 的 `/ausrc` 目標、baresip `config` 的回程路徑或 `audio_source` 任一項做替換並同步重算對應 `files[]` 項目的 bytes/sha256，五案 `validate_comparison_bundle` 分別因排程、700 Hz 音調、回程路徑或 450 Hz 音調不符而拒絕，`compare_results`（含 CLI 正常 post-run log／capture 實跑）卻全部成功）、R3-F2（新增的 PCAP 識別欄位 API 仍可把同一雜湊算成兩份擷取：同雜湊但大小寫不同的一對、或任一邊設為 `None`，均成功產生收據）、R3-F3（README 接回說明仍停留在舊版 5 欄／8 項測試的描述，與現行 8 個必填欄位、51 項測試不符；另外第二份報告驗證失敗時，先處理完成的 UA 已把重建 WAV 寫入磁碟，修正報告後同目錄重試會撞上既有檔案得到 `FileExistsError`）。
  - `_load_manifest` 新增重用 `comparison_inputs.parse_and_validate_sipp_xml`（帶 `expected_first_ulaw`/`expected_interrupt_ulaw`）解析實際 `sipp_xml` 的排程與來源路徑並交叉核對 `sipp.media_schedule`；重用 `_parse_baresip_main_config` 解出的自報 `module_path` 搭配 `_render_baresip_files` 重新渲染，逐位元組核對 baresip `config`/`accounts`/`contacts`/`control-sequence.txt`（`module_path` 本身除外，因為這是合法可自訂的唯一欄位）；兩者皆不套用要求空輸出目錄、`sipp-messages.log` 尚不存在的 pre-run 閘門，保留合法 post-run log、capture 與自訂 `module_path`。
  - `compare_results` 新增 `_require_identity_hash`：比對重用前先以統一小寫 64 字元 hex SHA-256 格式驗證兩個 UA 的 `call_id_sha256`／`pcap_sha256`，同雜湊不同大小寫的一對或任一邊非法值／`None`，均在格式檢查即被拒絕，不留到 `!=` 比對時因型別或大小寫差異誤判為「未重用」。
  - `test_spike.py` 新增 5 項 `ComparisonResultsTests`（`test_tampered_ua_source_wiring_despite_self_consistent_file_hash_is_rejected`──5 個 subTest：`sipp_pause_ms_tampered_to_200`、`sipp_interrupt_segment_repointed_at_first_ulaw`、`baresip_control_ausrc_repointed_at_first_wav`、`baresip_config_return_path_repointed_at_ua_other_wav`、`baresip_config_audio_source_repointed_at_interrupt_wav`；另 `test_identical_reconstructed_wav_across_uas_with_distinct_pcap_is_accepted`、`test_pcap_identifier_case_variant_reuse_is_rejected`、`test_null_capture_identifier_is_rejected`、`test_second_ua_report_failure_leaves_no_partial_reconstructed_wav_for_retry`），共 56 項；另修正 `test_wrong_call_is_rejected` 原以非雜湊字串 `"unrelated hash"` 誤測 Call-ID 不符（改用 `sha256(b"unrelated-call")`，符合 `_require_identity_hash` 的 64 字元 hex 格式要求）；README 同步更新為現行 8 個必填欄位與 51→56 項測試計數（R3-F3）。
  - `python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v`：`Ran 56 tests`、`OK`、零跳過、退出 0；`tools/ci/check_test_coverage.py`（126/126）、`python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py -v`（`Ran 4 tests`、`OK`）、`bash -n run-hosted.sh`、`git diff --check origin/dev...HEAD`、`check_commit_trailers.py --base origin/dev --head HEAD`（1 筆 OK）皆通過；hosted PBX package 預檢、SIPp／PJSUA2／baresip 實呼、動態插話、`netem` 故障、baseline、no-return 仍均為 `not_run`。
- `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6 R4` 修正本機實測（相鄰候選：R3 修正版 `4a0e6c0a9cf26d39c4e95cf73eb9dad4adc169cc`（generation `04dc27b433124b97ba97547d610b539e`）經 Codex2 R4 獨審退回；本輪為其修正版，Python 3.12.3；`comparison_inputs.py` 本輪仍未變更）：Codex2 R4 退修一項（兩個子問題）並另提兩項——R4-F1（延續 R3-F1 的來源核對：`_load_manifest` 重新解析並逐位元組核對 `sipp_xml`／baresip 設定「檔案本身」的內容，卻從未核對 manifest 自報的 `sipp.command`（`-sf` 指向哪個 XML）、`baresip.command`（`-f` 指向哪個設定目錄）、`baresip.module_path`／`modules`／`module_apps` 是否與實際解析出的設定一致；manifest 的 `sipp.command[3]`／`baresip.command` 整段改指向另一組合法但不同的 pinned 輸入、`baresip.module_path` 欄位單獨竄改、retamper 實際設定檔的 `module_path` 後自洽重算雜湊、`baresip.modules` 刪除 `g711.so`，五案 `validate_comparison_bundle` 均拒絕，`compare_results` 全部成功並寫出收據；另外 `_load_manifest` 從未讀取 `limitations` 區塊，將 `limitations.timed_playback_not_return_trigger` 改為肯定回程觸發文案、或清空 `limitations.untested_capabilities`，`compare_results` 同樣成功）、R4-F2（宣稱逐位元組核對的 baresip `config`/`accounts`/`contacts`/`control-sequence.txt` 比對實際以 `Path.read_text()` 讀取，universal-newline 轉換會把 `control-sequence.txt` 所有 `\n` 改成單獨 `\r` 後，讀回又還原成原始字串，使比對誤判為一致，即使該檔案以嚴格逐行解析讀出來只剩開頭 `#` 註解一行）、R4-F3（`_load_manifest` 用呼叫端傳入、未解析的 `bundle_dir` 直接組出 `files.*` 的實際路徑；完全合法未竄改的 bundle，若以相對路徑（例如從父目錄傳 `Path("bundle")`）呼叫，會因組出的路徑仍是相對路徑而被 baresip 的絕對路徑要求誤拒，即使改傳 `bundle_dir.resolve()` 後同一份資料即可通過）。另建議移除未被 `compare_results` 使用、沒有其他呼叫端的舊入口 `summarize_ua_capture`。
  - `_load_manifest` 新增重用 `comparison_inputs._validate_sipp_command` 核對 `sipp.command` 是否指向已驗證的 pinned `sipp_xml`；直接比對 `baresip.command == ["baresip", "-f", <baresip 設定目錄>]`；將 `_parse_baresip_main_config` 解出的 `module_path`／`modules`／`module_apps` 與 manifest 自報值逐一核對；新增核對 `limitations.runtime_tested`／`timed_playback_not_return_trigger`／`untested_capabilities` 三欄未被竄改。合法的自訂 `module_path`（manifest 與實際設定一致）與既有 post-run 輸出不受影響。
  - baresip `config`/`accounts`/`contacts`/`control-sequence.txt` 的逐位元組核對改為 `Path.read_bytes()` 與渲染字串的 UTF-8 編碼位元組比較，不再經過 `read_text()` 的 universal-newline 轉換；LF 正例不受影響。
  - `_load_manifest` 組出 `files.*` 的實際路徑改一律以 `resolved_root`（而非呼叫端傳入、未解析的 `bundle_dir`）為基礎；相對與絕對兩種呼叫形式現在行為一致，既有符號連結檢查與設定內絕對路徑要求未被放寬。
  - 移除 `summarize_ua_capture`（未被 `compare_results` 使用，也沒有其他 Python 呼叫端，且繞過「先驗證兩邊、後寫入」保護直接寫出重建 WAV）；`_validate_ua_capture` 搭配 `compare_results` 內聯的寫入步驟為現行唯一路徑；`README.md` 第 62、243 行同步更新呼叫鏈敘述。
  - `test_spike.py` 新增 5 項 `ComparisonResultsTests`（`test_command_and_module_wiring_tampering_is_rejected`──5 個 subTest：`sipp_command_sf_repointed_at_other_xml`、`baresip_command_repointed_at_other_config_dir`、`baresip_module_path_field_tampered`、`baresip_config_module_path_retampered_self_consistent`、`baresip_modules_g711_dropped_from_manifest`；`test_limitations_contract_tampering_is_rejected`──2 個 subTest：`notice_flipped_to_affirmative`、`untested_capabilities_cleared`；`test_control_sequence_cr_only_line_endings_bypass_text_mode_comparison_is_rejected`；`test_relative_bundle_dir_is_accepted`；`test_custom_baresip_module_path_is_accepted`），共 61 項。修正前（`4a0e6c0a9c` 原始碼複製到隔離暫存目錄，僅取代 `comparison_results.py` 為修正前版本）重跑這 5 項新測試：`test_command_and_module_wiring_tampering_is_rejected` 5 個 subTest 全部 FAIL（`ComparisonResultError not raised`）、`test_limitations_contract_tampering_is_rejected` 2 個 subTest 全部 FAIL、`test_control_sequence_cr_only_line_endings_bypass_text_mode_comparison_is_rejected` FAIL、`test_relative_bundle_dir_is_accepted` ERROR（`baresip audio_source must be an absolute path: 'bundle/audio/caller-first.wav'`），確認皆為修正前會重現的真實迴歸，僅 `test_custom_baresip_module_path_is_accepted`（正例）在修正前後皆通過。
  - `python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v`：`Ran 61 tests`、`OK`、零跳過、退出 0；`tools/ci/check_test_coverage.py`（126/126）、`python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py -v`（`Ran 4 tests`、`OK`）、`bash -n run-hosted.sh`、`git diff --check origin/dev...HEAD` 皆通過（退出 0）；hosted PBX package 預檢、SIPp／PJSUA2／baresip 實呼、動態插話、`netem` 故障、baseline、no-return 仍均為 `not_run`，`comparison_results.py` 的 CLI 入口（真實 `tshark`／SIPp／baresip 擷取）未在本輪離線測試中以子行程方式呼叫。
- `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6 R5` 修正本機實測（相鄰候選：R4 修正版 `d7eeb4515e602377f7e5c3349763463b7ba58785`（generation `1e6629920b4548c6bec0a274c15ff514`）經 Codex2 R5 獨審退回，相鄰候選 `4a0e6c0a9cf26d39c4e95cf73eb9dad4adc169cc`；本輪為其修正版，Python 3.12.3；`comparison_inputs.py` 本輪仍未變更）：Codex2 R5 退修三項——R5-F1（`verify_capture.py:357–361`、`comparison_results.py:505`：`validate_trace` 把 `first[0] < returned[0] < interrupt[0]` 整段放在 `require_return_triggered` 之後，`require_return_triggered=False` 時連左半段 `first[0] < returned[0]` 也一併跳過；`rows=TraceTests()._late_return_trace(.06,55)` 的回程第一個 950 Hz marker 在 .06s，早於 caller 自己第一段 450 Hz marker 的 .10s，依共用 `pbx_peer.py:51–64` 的 `collect_media` 不可能來自該次送音；strict 路徑正確拒絕，但 timed 路徑（`comparison_results._validate_ua_capture` 固定呼叫的路徑）仍簽出 60/55 包、重疊 22 包）、R5-F2（`verify_capture.py:353–361`：重疊只取插話音調第一個與最後一個 marker 之間的時間跨度，插話段中途靜音後恢復時，落在中段靜音窗內的回程封包仍被算進重疊；兩個合成情境——回程完全落在 `.80–1.18` 間的 `.90–1.08` 靜音窗內，以及回程橫跨 `.70` 前與 `.90–1.08` 靜音窗——API／CLI 甚至連 strict 路徑都誤算 `overlapping_return_packets=10`，實際同時送音 0 包）、R5-F3（`comparison_results.py:170–230,275–325,415`：`_load_manifest` 從未核對 manifest 自身的 `evidence_class`／頂層與兩個 UA 的 `runtime_status`／`cleanup`／`baresip.network_isolation_premise`，也未限制頂層或 UA 區塊的欄位集合；九案竄改皆被既有 `validate_comparison_bundle`（pre-run）拒絕，`compare_results`（post-run）卻全部成功並寫出收據）。
  - `verify_capture.validate_trace` 將回程排序拆成兩段獨立判定：`first[0] < returned[0]`（回程不可早於 caller 自己送出的第一段音訊）不論 `require_return_triggered` 為何皆核對；`returned[0] < interrupt[0]`（回程觸發插話的排序本身）維持只在 `require_return_triggered=True` 核對。新增 `_tone_segments` 將插話 marker 依連續 20 ms 幀分組為實際有聲區段，重疊改以「回程 marker 落在任一有聲區段內」核算，不再把區段間的靜音窗算進重疊；既有單一連續插話段的正例（含 `.74` 晚到正例 60/32、`.22` 正常雙向與 PJSUA2 回呼限制）不受影響。`comparison_results.py` 的 `_load_manifest` 新增 `EXPECTED_MANIFEST_TOP_KEYS`／`EXPECTED_UA_SECTION_KEYS`（對齊 `comparison_inputs._validate_manifest` 的固定欄位集合）與 `OFFLINE_EVIDENCE_CLASS`／`OFFLINE_RUNTIME_STATUS` 核對頂層與兩個 UA 的 `evidence_class`／`runtime_status`，重用 `comparison_inputs._expected_cleanup_list` 核對兩個 UA 的 `cleanup`，並新增核對 `baresip.network_isolation_premise == comparison_inputs.BARESIP_NETWORK_ISOLATION_PREMISE`；九案竄改全拒，保留合法 post-run 輸出，未套用 pre-run 空目錄要求。
  - `test_spike.py` 新增 3 項 `TraceTests`（`test_return_audio_before_any_caller_audio_is_rejected_regardless_of_mode`、`test_timed_mode_rejects_overlap_counted_through_an_actual_silence_gap`、`test_strict_mode_also_rejects_overlap_counted_through_an_actual_silence_gap`）與 3 項 `ComparisonResultsTests`（`test_early_return_before_caller_audio_is_rejected_for_either_ua`──sipp／baresip 各一 subTest、`test_overlap_counted_through_an_actual_silence_gap_is_rejected`、`test_manifest_identity_and_runtime_status_tampering_is_rejected`──9 個 subTest：`evidence_class_flipped_to_pjsua2_spike`、`top_level_runtime_status_flipped_to_passed`、`sipp_runtime_status_flipped_to_passed`、`baresip_runtime_status_flipped_to_passed`、`sipp_cleanup_cleared`、`baresip_cleanup_cleared`、`baresip_network_isolation_premise_nulled`、`top_level_undefined_field_added`、`sipp_undefined_field_added`，各先以 `validate_comparison_bundle` 確認為真違規再核對 `compare_results` 拒絕），共 67 項。修正前（`d7eeb4515e60` 原始碼複製到隔離暫存目錄，僅取代 `verify_capture.py`／`comparison_results.py` 為修正前版本）重跑這 6 項新測試：全部 17 個斷言點（含各 subTest）皆 `FAIL`（`ValueError`/`EvidenceError`/`ComparisonResultError not raised` 或訊息不符），確認皆為修正前會重現的真實迴歸。
  - `python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v`：`Ran 67 tests`、`OK`、零跳過、退出 0；`tools/ci/check_test_coverage.py`（126/126）、`python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py -v`（`Ran 4 tests`、`OK`）、`bash -n run-hosted.sh`、`git diff --check origin/dev...HEAD` 皆通過（退出 0）；hosted PBX package 預檢、SIPp／PJSUA2／baresip 實呼、動態插話、`netem` 故障、baseline、no-return、母卡整體 CI／merge 仍均為 `not_run`／未認列。
- `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6 R6` 修正本機實測（相鄰候選：R5 修正版 `44394596cd96d245ba3541ec6aaad502d39e6c31`（generation `134108d252f347bbaeee39825e54092e`）經 Codex2 R6 獨審退回，相鄰候選 `d7eeb4515e602377f7e5c3349763463b7ba58785`；本輪為其修正版，Python 3.12.3；`comparison_inputs.py` 本輪仍未變更）：Codex2 R6 退修一項——R6-F1（`verify_capture.py:322–350、378–398`：R5 新增的 `_tone_segments` 僅依「相鄰插話音調 marker 的到達時間差落在 10–30 ms 內」判斷是否屬同一有聲區段，且區段結束取最後一個 marker 自己的到達時間，未涵蓋其後續 20 ms 窗口；封包的序號、RTP timestamp 與 payload 皆未變、只有擷取回報的到達時間出現抖動時，這套純時間差啟發式可能把一個真實靜音 RTP 封包兩側原本獨立的插話音調 marker 誤合併成一個有聲區段——十組 `[INTERRUPT_HZ,0,INTERRUPT_HZ]` 各將第二個音調 marker 提早 11 ms 的合成情境，本應 0 個真實重疊回程封包卻簽出 `overlapping_return_packets=10`；另一變體僅將 `tx[36]` 自 `.82` 提早至 `.809`，本應 5 個真實重疊卻簽出 6 個——兩種判定模式與兩個 UA CLI 皆誤判通過；也可能反向把一段真正連續無靜音的插話音調誤拆成兩段，或漏算末幀自身的 20 ms 覆蓋窗口，把原本 6 個真實重疊回程封包少算成 5 個而誤拒（`tx[36]` 自 `.82` 延至 `.832` 的連續插話段變體，以及無任何抖動、僅因末幀窗口未涵蓋 `TraceTests()._late_return_trace(1.185,12)` 情境），兩種判定模式皆受影響）。
  - `_tone_segments` 改依每個方向封包清單中的位置相鄰性分組，取代原本的到達時間差門檻：同一方向封包清單中連續、且皆帶有該音調的幀才算同一有聲區段，任何非該音調的真實封包（含靜音）都會切斷區段；此相鄰性已由 `rtp_stream` 的序號／timestamp 連續性驗證保證與到達時間抖動無關。每個區段的結束時間改為其最後一幀的到達時間加上一個 20 ms frame（`FRAME_SECONDS`），涵蓋該幀自身的完整有聲窗口；重疊核算的上界改為不含邊界（`segment_start <= timestamp < segment_end`），使恰好落在下一幀（真實非該音調）起點的回程封包歸給下一幀，不被誤算進前一個有聲區段。既有單一連續插話段（無抖動、無中途靜音）的正例重疊數不受影響或正確提高——`.74` 晚到正例（`TraceTests()._late_return_trace(0.74)`）本版與 R5 實測一致為 60/32、重疊 28 包（README 第 74 行 `ComparisonResultsTests` 項數先前誤記為 28 項，discovery 實測一直是 31 項，已一併更正）；既有排序、連續性、`MIN_MARKERS=6` 門檻與 R5 的靜音窗判定皆未放寬。
  - `test_spike.py` 新增 4 項 `TraceTests`（`test_arrival_jitter_across_an_isolated_tone_frame_does_not_create_overlap`、`test_jitter_shifted_tone_frame_next_to_a_real_silent_frame_is_not_counted`──以上兩項為假陽性重疊回歸；`test_jitter_shifted_tone_frame_within_a_continuous_run_still_overlaps`、`test_last_tone_frames_full_20ms_window_counts_toward_overlap`──以上兩項為假陰性漏算回歸），共 71 項。修正前（`44394596cd96` 原始碼複製到隔離暫存目錄，僅取代 `verify_capture.py` 為修正前版本）重跑這 4 項新測試：前兩項（各含 `require_return_triggered` 兩個 subTest）共 4 個斷言點皆 `FAIL`（`ValueError not raised`，分別簽出 `overlapping_return_packets=10` 與 `6`）；後兩項共 3 個斷言點皆 `ERROR`（`EvidenceError: no sustained duplex RTP during caller interruption`），確認皆為修正前會重現的真實迴歸。
  - `python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v`：`Ran 71 tests`、`OK`、零跳過、退出 0；`tools/ci/check_test_coverage.py`（126/126）、`python3 -B -m unittest tools/ci/test_voice_audio_pr_checks.py -v`（`Ran 4 tests`、`OK`）、`bash -n run-hosted.sh`、`git diff --check origin/dev...HEAD`、`tools/ci/git/check_canonical_consistency.py --base origin/dev --head HEAD`（`l1-edit-authority`／`cited-paths`／`cited-decisions`／`task-claims` 皆 0 finding）皆通過（退出 0）；hosted PBX package 預檢、SIPp／PJSUA2／baresip 實呼、動態插話、`netem` 故障、baseline、no-return、母卡整體 CI／merge 仍均為 `not_run`／未認列。

### 驗收與證據對照表

以下是各 DEV 卡當時的紀錄，表中的 `not_run` 不代表現況。母卡現況見[隔離實測與驗收](#隔離實測與驗收)。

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
| `DEV-6` 定時播放不得認列動態插話／故障，雙重防竄改 | `comparison_results.py`（`_load_manifest`、`validate_run_report`） | 若只核對 `run report` 與 manifest 逐欄位相等，manifest 本身被竄改為 `True`／已測時仍會通過 → `_load_manifest` 先核對 manifest 的 `return_triggered_interruption=false`／`scheduled_playback_only=true`／`dynamic_barge_in_status`／`fault_injection_status=not_run` 未被竄改，`validate_run_report` 再對 `run report` 做相同硬性核對（不只是與 manifest 相等） | `ComparisonResultsTests.test_false_capability_claim_is_rejected`（report 竄改）與 `test_manifest_tampering_toward_false_capability_is_also_rejected`（manifest 竄改）皆拒絕（退出對應 `EvidenceError`/`ComparisonResultError`），37/37 OK | 僅離線 JSON 竄改測試；回報由 DEV-10 的 `run_report.py` 產生（受控重跑步驟 6），hosted 實跑仍為 `not_run` |
| `DEV-6` 離線正反例與零略過 discovery | `test_spike.py`（`ComparisonResultsTests`，8 項：正常雙向、缺回程、缺軌、錯誤通話、版本不符、兩種錯誤能力宣告、缺鍵回報） | DEV-5 的 29 項未覆蓋 post-run 比較收據 → 新增 8 項覆蓋 `comparison_results.py` 全部驗收情境，複用 `TraceTests` 既有合成封包序列不另造解析器 | `python3 -B -m unittest discover -s tests/e2e/voice-audio/sip-ua-spike -p 'test_spike.py' -v`：`Ran 37 tests`、`OK`、零跳過、退出 0；`check_test_coverage.py`（126/126）、`test_voice_audio_pr_checks.py`（4/4）、`bash -n run-hosted.sh`、`git diff --check origin/dev...HEAD` 皆退出 0 | 合成 fixture 僅驗離線邏輯；真實 SIPp／baresip hosted 擷取與 PCAP 仍為 `not_run`，回報產生流程見受控重跑步驟 6 |
| `DEV-6 R1-F1`（`_load_manifest` 只核對五欄，未依來源契約核對，且未驗證寫入 `official_spike_driver`） | `comparison_results.py`（新增 `EXPECTED_OFFICIAL_SPIKE_DRIVER`、`EXPECTED_MANIFEST_FILE_PATHS`、`RETURN_CAPTURE_KEYS`、`_expected_fixture_profile`、`_load_manifest`） | 舊版 `18202bb76`（Codex2 retry）：`_load_manifest` 只核對 5 個能力欄位 → `ComparisonResultsTests._bundle_and_manifest`／`_captures` 構造的暫存 manifest 分別刪除 `sipp.return_capture.reconstructed_wavs` 最後一項、移除 `baresip.return_capture`、`official_spike_driver.version` 改 `0.0.0`、`fixture_profile.ptime_ms` 改 `40`、`files.first_wav.sha256` 改 64 個 `0`，`compare_results` 全部通過並可輸出 `0.0.0` → 修正版逐一核對 `official_spike_driver`、重建 `fixture_profile`、對 `files.*` 的實際 bytes/SHA-256 及每個 UA 的 `return_capture` 結構，五案全拒且 `validate_comparison_bundle` 獨立確認為真違規，容許 post-run 已存在的 SIPp log／baresip capture | `test_tampered_manifest_contract_is_rejected`（5 個 `subTest`，各先以 `validate_comparison_bundle` 確認違規再核對 `compare_results` 拒絕）；`test_spike.py` 46/46 OK（Python 3.12.3，退出 0） | 僅離線合成 manifest 竄改測試；hosted 實際 manifest 產生與傳遞流程仍為 `not_run` |
| `DEV-6 R1-F2`（兩份報告未綁定各自通話／擷取，同一 `trace()`／Call-ID 可算兩個 UA，且接受無效 `candidate_sha`） | `comparison_results.py`（`compare_results` 新增 `CANDIDATE_SHA_RE` 全 40-hex 檢查與 `call_id_sha256` 重用拒絕）、`test_spike.py`（`BARESIP_DIALOG_ID`／`BARESIP_CALL_ID`、`_captures` 預設改用兩個獨立 dialog） | 舊版 `18202bb76`：`ComparisonResultsTests._captures` 預設讓 sipp／baresip 共用同一 `trace()` 與 `CALL_ID`，`main()` 指向同一合成輸入、相同 test-dialog、不同輸出目錄仍各自產出 55/55 包與 WAV 摘要；`compare_results(candidate_sha="not-a-sha", ...)` 亦不拒絕 → 修正版要求 `captures["sipp"]["call_id_sha256"] != captures["baresip"]["call_id_sha256"]`，且 `compare_results` 本身（非僅 CLI）核對 `candidate_sha` 全 40-hex；正例改用兩個獨立 dialog，合成音軌雜湊相同不觸發拒絕 | `test_reused_capture_across_uas_is_rejected`、`test_invalid_candidate_sha_is_rejected`、`test_normal_duplex_comparison_passes_for_both_uas`（兩個獨立 Call-ID 正例）；`test_spike.py` 46/46 OK（退出 0） | 僅離線合成擷取重用測試；hosted 實際兩次獨立通話擷取流程仍為 `not_run` |
| `DEV-6 R1-F3`（共用解析路徑無條件套用 PJSUA2 回程觸發排序，誤拒定時播放晚到回程） | `verify_capture.py`（`validate_trace` 新增 `require_return_triggered` 關鍵字參數）、`comparison_results.py`（`summarize_ua_capture` 改以 `require_return_triggered=False` 呼叫）、`test_spike.py`（`TraceTests._late_return_trace`、新 4 項正反例） | 舊版 `18202bb76`：ACK `.05`／BYE `1.50`，`stream(.10,16000,16012,[FIRST_HZ]*30+[INTERRUPT_HZ]*30)` 加 `stream(.74,16012,16000,[RETURN_HZ]*32)`（第二段 `.70` 開始、雙向連續重疊 27 包）仍被 `compare_results` 拒絕為 `return-driven interruption out of order` → 修正版將排序判定拆分：`first[-1] < interrupt[0]`（兩段順序）與重疊 marker 數兩項判定維持共用，`first[0] < returned[0] < interrupt[0]`（回程觸發排序）只在 `require_return_triggered=True`（PJSUA2 `summarize_run`）核對；`comparison_results.py` 改用 `require_return_triggered=False`，上述晚到回程改為通過且 `dynamic_barge_in_status`／`fault_injection_status` 仍為 `not_run` | `test_return_triggered_ordering_violation_is_rejected`（PJSUA2 嚴格路徑仍拒絕同一晚到案例）、`test_scheduled_mode_allows_late_return_with_sustained_overlap`、`test_scheduled_mode_still_rejects_missing_duplex_overlap`（定時模式仍要求實際重疊）、`test_caller_segment_order_violation_is_rejected_regardless_of_mode`、`test_late_scheduled_return_is_accepted_only_for_timed_comparison`；`test_spike.py` 46/46 OK（退出 0） | 僅離線合成封包序列排序測試；PJSUA2 hosted 回程觸發插話與 SIPp／baresip hosted 定時播放實測仍為 `not_run` |
| `DEV-6 R2-F1`（延續 R1-F2，report 仍無法辨識交錯的通話或候選） | `comparison_results.py`（`RUN_REPORT_IDENTITY_FIELDS`、`validate_run_report` 新增 `candidate_sha`/`call_id_sha256`/`pcap_sha256` 關鍵字參數核對、`compare_results` 新增 `pcap_sha256` 重用守門、CLI `main()` 新增 `file_sha256(pcap)`）、`test_spike.py`（`SIPP_PCAP_SHA256`/`BARESIP_PCAP_SHA256`、`_valid_report`/`_captures` 按 `ua_key` 解析識別欄位） | 舊版 `87082156a`：`ComparisonResultsTests._bundle_and_manifest`／`_captures` 構造正常擷取後，只互換 `captures["sipp"]`／`["baresip"]` 的 `rows` 與 `call_id_sha256`（或連同 `pcap_sha256` 一起互換，report 不變）`compare_results` 仍成功，SIPp 3.8.0 被記成 baresip 的擷取、baresip 4.14.0 被記成 SIPp 的擷取；同一組擷取另傳不同（但格式合法）的 `candidate_sha` 亦成功改標候選 → 修正版要求每份 report 自報 `candidate_sha`／`call_id_sha256`／`pcap_sha256` 與該次 `captures[ua_key]` 實際傳入值相符，上述互換與跨候選重放皆被拒絕；只換 report 或只換其中一項仍正確拒絕，兩個 UA 使用相異 Call-ID 與相異 PCAP 的正例不受影響 | `test_swapped_capture_identifiers_across_uas_is_rejected`、`test_swapped_pcap_identifier_across_uas_is_rejected`、`test_fully_swapped_captures_across_uas_is_rejected`、`test_report_cannot_be_replayed_under_a_different_candidate_sha`、既有 `test_normal_duplex_comparison_passes_for_both_uas`（新增 `candidate_sha`/`call_id_sha256`/`pcap_sha256` 斷言）；`test_spike.py` 51/51 OK（Python 3.12.3，退出 0） | 僅離線合成擷取交錯重現；hosted 實際 PCAP 雜湊與 run report 產生流程仍為 `not_run` |
| `DEV-6 R2-F2`（延續 R1-F1，post-run 仍接受違反 `return_capture`／音訊來源契約的 manifest） | `comparison_results.py`（`_load_manifest` 改用 `comparison_inputs._strict_equal_json` 核對 `fixture_profile`／`reconstructed_wavs`，新增 `sipp.media_schedule`／`baresip.return_capture.ua_rx_dump` 實際值核對，重用 `_check_wav_segment`／`_check_ulaw_matches_wav`） | 舊版 `87082156a`：將 `baresip.return_capture.ua_rx_dump` 改 `null`、`sipp.return_capture.reconstructed_wavs` 改為以檔名為鍵的物件（`list()` 轉型後鍵名仍符合預期）、`fixture_profile.pbx_rtp_port_range` 改浮點 `[16010.0,16019.0]`（逐鍵 `type()` 檢查未深入 list 內元素）、`sipp.media_schedule.scheduled_playback_only` 改 `false`（原未核對 `media_schedule`）、以 `caller-interrupt.wav` 位元組取代 `caller-first.wav` 並重算 `files.first_wav` 的 bytes/sha256，五案 `validate_comparison_bundle` 皆正確拒絕，`compare_results` 卻全部輸出成功 → 修正版五案皆拒；保留 post-run 已存在 `sipp-messages.log`／`baresip/capture/ua-return.wav` 的正例（四軌實檔 hash 相符） | `test_tampered_return_capture_and_source_audio_contract_is_rejected`（5 個 `subTest`，各先以 `validate_comparison_bundle` 確認為真違規再核對 `compare_results` 拒絕）；`test_spike.py` 51/51 OK（退出 0） | 僅離線合成 manifest／音訊檔竄改測試；hosted 實際 manifest 與擷取音訊產生流程仍為 `not_run` |
| `DEV-6 R2-F3`（候選 `87082156a34a` 提交標題與 trailer 違反 CI 的 commit-trailer 守門） | `.github/workflows/ci.yml:126–157`（`check_commit_trailers.py`）、`docs/ops/branch-strategy.md` §11.4 | `87082156a34a` 標題在任務 ID 與冒號間多了「 R1」且缺 `Task-ID`/`LLM-Agent`/`Reviewer` trailer，`timeout 25s python3 -B tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD` 退出 1；逐筆核對故僅追加新提交仍會失敗，又不得 amend/rebase/force-push 已推送歷史 → 保留 `claude/voice-e2e-sip-ua-spike-001-dev-6`（`18202bb76`、`87082156a`）原樣，從合規基底 `origin/dev` 另開候選分支 `claude/voice-e2e-sip-ua-spike-001-dev-6-r2`，以單一筆合規標題與完整 trailer 的提交涵蓋本輪四檔差異 | `check_commit_trailers.py --base origin/dev --head HEAD` 於新分支本機重跑：退出 0 | 僅本機重跑該 CI 腳本；GitHub Actions 對新分支／PR 的實際執行仍待觸發 |
| `DEV-6 R3-F1`（延續 R2-F2，post-run 仍未核對 UA 是否真的指向 pinned 來源、排程與回程路徑） | `comparison_results.py`（`_load_manifest` 新增重用 `comparison_inputs.parse_and_validate_sipp_xml`、`_parse_baresip_main_config`、`_render_baresip_files`）、`test_spike.py`（`test_tampered_ua_source_wiring_despite_self_consistent_file_hash_is_rejected`） | 舊版 `a67b7b218`：對 `sipp_xml` 的 `<pause>` 排程或插話段 ulaw 路徑、baresip `control-sequence.txt` 的 `/ausrc` 目標、baresip `config` 的回程路徑或 `audio_source` 任一項做替換並同步重算對應 `files[]` 項目的 bytes/sha256，五案 `validate_comparison_bundle` 皆拒絕，`compare_results`（含 CLI 正常 post-run log／capture 實跑）卻全部成功 → 修正版 `4a0e6c0a9c` 重新解析 `sipp_xml` 實際排程／來源並重新渲染 baresip 設定逐位元組核對，五案全拒，保留合法 post-run log、capture 與自訂 `module_path` 正例 | `test_tampered_ua_source_wiring_despite_self_consistent_file_hash_is_rejected`（5 個 `subTest`，各先以 `validate_comparison_bundle` 確認為真違規再核對 `compare_results` 拒絕）；`test_spike.py` 56/56 OK（Python 3.12.3，退出 0） | 僅離線合成來源竄改測試；hosted 實際 SIPp／baresip 設定產生與解析流程仍為 `not_run` |
| `DEV-6 R3-F2`（PCAP／Call-ID 識別值格式未驗證，同雜湊大小寫不同或 `None` 仍判定為未重用） | `comparison_results.py`（新增 `HEX_SHA256_RE`、`_require_identity_hash`，`compare_results` 改用其回傳的小寫值比對重用） | 舊版 `a67b7b218`：`baresip_pcap_sha256=SIPP_PCAP_SHA256.upper()`（兩通 Call-ID 不同、report 與傳入值相同）或 `sipp` 的 `pcap_sha256`／report 同設 `None`，皆成功產生收據 → 修正版比對重用前先以統一小寫 64 字元 hex SHA-256 格式驗證，同雜湊大小寫不同或非法值／`None` 於格式檢查即被拒絕 | `test_pcap_identifier_case_variant_reuse_is_rejected`、`test_null_capture_identifier_is_rejected`、`test_identical_reconstructed_wav_across_uas_with_distinct_pcap_is_accepted`（同 WAV 異 PCAP 正例）；56/56 OK（退出 0） | 僅離線合成識別值重用測試；hosted 實際 PCAP 雜湊比對流程仍為 `not_run` |
| `DEV-6 R3-F3`（README 停留在舊版 5 欄／8 項測試描述；第二份報告失敗後重跑撞既有檔案） | `README.md`（接回說明段落）、`comparison_results.py`（`compare_results` 改為先驗證兩個 UA 再寫入）、`test_spike.py`（`test_second_ua_report_failure_leaves_no_partial_reconstructed_wav_for_retry`） | README 與現行 8 個必填欄位、51 項測試不符；原寫法任一 UA 驗證成功即寫入重建 WAV，另一方失敗修正後同目錄重試撞上 `write_wav` 的 `xb` 互斥建立模式得到 `FileExistsError` → README 更新為現行欄位與計數，`compare_results` 改為兩個 UA 皆驗證通過才寫入任一方 | `test_second_ua_report_failure_leaves_no_partial_reconstructed_wav_for_retry`（驗證失敗後擷取目錄保持淨空，修正後同目錄重試成功）；56/56 OK（退出 0） | 僅離線合成重跑安全性測試；README 現行接回說明仍待母卡最終核對 |
| `DEV-6` `same_sha_review_ci_dev_merge`（R3） | 本卡 `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6` R3 候選（`claude/voice-e2e-sip-ua-spike-001-dev-6-r2` @ `4a0e6c0a9cf26d39c4e95cf73eb9dad4adc169cc`，PR [#3974](https://github.com/ajoe734/drts-fleet-platform/pull/3974)）與 `tools/ci/check_test_coverage.py` | 本機靜態／CI 守門皆通過 | `check_test_coverage.py` 退出 0；交 Codex2 同 SHA 獨審，GitHub 單查 `49369477655` 排隊中未認列 | 本卡合併 `dev` 後，需將合併 SHA 與差異接回母卡 `VOICE-E2E-SIP-UA-SPIKE-001` 續行外部驗收 |
| `DEV-6 R4-F1`（延續 R3-F1，`_load_manifest` 核對檔案內容卻未核對 manifest 自報的命令／module_path／modules／limitations 是否與實際設定一致） | `comparison_results.py`（`_load_manifest` 新增重用 `comparison_inputs._validate_sipp_command`、`baresip.command`／`module_path`／`modules`／`module_apps` 交叉核對、`limitations` 區塊核對） | 舊版 `4a0e6c0a9c`：manifest 的 `sipp.command[3]`（`-sf`）或 `baresip.command` 整段改指向另一組合法 pinned 輸入、`baresip.module_path` 欄位單獨竄改、retamper 實際設定檔的 `module_path` 後自洽重算雜湊、`baresip.modules` 刪除 `g711.so`，五案 `validate_comparison_bundle` 皆拒絕，`compare_results` 全部成功並寫出 3.8.0／4.14.0 及四軌 WAV；另將 `limitations.timed_playback_not_return_trigger` 改為肯定回程觸發文案、或清空 `limitations.untested_capabilities` 同樣成功 → 修正版七案全拒，保留 manifest 與實檔一致的合法自訂 `module_path` 與跑後輸出，收據本身仍標 `not_run` | `test_command_and_module_wiring_tampering_is_rejected`（5 個 `subTest`）、`test_limitations_contract_tampering_is_rejected`（2 個 `subTest`）、`test_custom_baresip_module_path_is_accepted`（自訂路徑正例）；隔離暫存目錄以修正前版本 `comparison_results.py` 重跑，7 個 `subTest` 全部 `FAIL`（`ComparisonResultError not raised`），確認為真實迴歸；修正後 `test_spike.py` 61/61 OK（Python 3.12.3，退出 0） | 僅離線合成命令／設定竄改測試；hosted 實際 SIPp／baresip 呼叫命令與設定產生流程仍為 `not_run` |
| `DEV-6 R4-F2`（宣稱逐位元組核對 baresip 設定檔，實際 `read_text()` 的 universal-newline 轉換可被 CR-only 行尾繞過） | `comparison_results.py`（`_load_manifest` 的 baresip `config`/`accounts`/`contacts`/`control-sequence.txt` 比對改用 `read_bytes()` 與渲染字串 UTF-8 編碼比較） | 舊版 `4a0e6c0a9c`：`control-sequence.txt` 所有 `\n` 改成單獨 `\r` 並重算雜湊，`read_text()` 讀回時 universal-newline 轉換將 `\r` 還原成 `\n`，與渲染字串逐字相同而誤判通過，即使該檔案以嚴格逐行解析讀出來只剩開頭 `#` 註解一行 → 修正版改讀 `read_bytes()` 與渲染字串 UTF-8 編碼比較，CR-only 竄改被拒，LF 正例不受影響 | `test_control_sequence_cr_only_line_endings_bypass_text_mode_comparison_is_rejected`；隔離暫存目錄以修正前版本重跑 `FAIL`（`ComparisonResultError not raised`），確認為真實迴歸；修正後 61/61 OK（退出 0） | 僅離線合成行尾竄改測試；hosted 實際檔案編碼與傳輸流程仍為 `not_run` |
| `DEV-6 R4-F3`（`_load_manifest` 用未解析的 `bundle_dir` 組出 pinned 來源路徑，相對路徑呼叫誤拒合法 bundle） | `comparison_results.py`（`_load_manifest` 的 `files.*` 路徑改一律以 `resolved_root` 組成） | 舊版 `4a0e6c0a9c`：完全合法未竄改的 bundle，若以相對路徑（從父目錄傳 `Path("bundle")`）呼叫，因組出的路徑仍是相對路徑，遭 baresip 絕對路徑要求誤拒（`baresip audio_source must be an absolute path: 'bundle/audio/caller-first.wav'`），即使改傳 `bundle_dir.resolve()` 後同一份資料即可通過 → 修正版一律以 `resolved_root` 組出這些路徑，相對與絕對呼叫形式行為一致 | `test_relative_bundle_dir_is_accepted`；隔離暫存目錄以修正前版本重跑 `ERROR`（同一錯誤訊息重現），確認為真實迴歸；修正後 61/61 OK（退出 0） | 僅離線合成相對路徑呼叫測試；hosted 實際呼叫端傳入路徑形式仍為 `not_run` |
| `DEV-6` 收斂未被使用的重複寫入入口 | `comparison_results.py`（移除 `summarize_ua_capture`）、`README.md`（第 62、71、243 行呼叫鏈敘述） | `summarize_ua_capture` 未被 `compare_results` 或其他任何 Python 呼叫端使用，且繞過 `compare_results` R3 新增的「先驗證兩邊、後寫入」保護直接寫出重建 WAV（`grep -rn summarize_ua_capture` 僅見其自身定義與文件敘述） → 已移除，`_validate_ua_capture` 搭配 `compare_results` 內聯寫入為現行唯一路徑 | `grep -rn "summarize_ua_capture" tests/e2e/voice-audio/sip-ua-spike/*.py` 僅餘定義已移除後的 0 筆 Python 命中；61/61 OK（退出 0） | 僅靜態移除死碼；hosted 實際寫入流程不受影響（本就是 post-run 離線驗證範圍） |
| `DEV-6` `same_sha_review_ci_dev_merge`（R4） | 本卡 `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6` R4 候選（`claude/voice-e2e-sip-ua-spike-001-dev-6-r2` @ `d7eeb4515e602377f7e5c3349763463b7ba58785`，PR [#3974](https://github.com/ajoe734/drts-fleet-platform/pull/3974)） 與 `tools/ci/check_test_coverage.py` | 本機靜態／CI 守門皆通過 | `check_test_coverage.py` 退出 0；交 Codex2 同 SHA 獨審，Codex2 R5 退回三項 F1–F3（見下三列） | 本卡合併 `dev` 後，需將合併 SHA 與差異接回母卡 `VOICE-E2E-SIP-UA-SPIKE-001` 續行外部驗收 |
| `DEV-6 R5-F1`（共用回程排序整段繫於 `require_return_triggered`，timed 路徑連帶漏檢回程早於 caller 送音） | `verify_capture.py`（`validate_trace` 拆分 `first[0] < returned[0]` 與 `returned[0] < interrupt[0]` 為兩段獨立判定） | 舊版 `d7eeb4515e60`：`rows=TraceTests()._late_return_trace(.06,55)`（回程第一個 950 Hz marker .06s 早於 caller 第一段 450 Hz marker .10s，依 `pbx_peer.py:51–64` 共用 `collect_media` 不可能來自該次送音）在 `require_return_triggered=False`（`comparison_results._validate_ua_capture` 固定路徑）仍簽出 60/55 包、重疊 22 包 → 修正版不論 `require_return_triggered` 為何皆先核對 `first[0] < returned[0]`，兩個 UA（sipp／baresip）單換皆拒絕；保留 `.74` 晚到正例、`.22` 正常雙向與 PJSUA2 回呼限制 | `TraceTests.test_return_audio_before_any_caller_audio_is_rejected_regardless_of_mode`、`ComparisonResultsTests.test_early_return_before_caller_audio_is_rejected_for_either_ua`；隔離暫存目錄以修正前版本重跑：兩測試共 4 個斷言點全部 `FAIL`；修正後 `test_spike.py` 67/67 OK（Python 3.12.3，退出 0） | 僅離線合成回程時序測試；hosted 實際回程音訊到達時序仍為 `not_run` |
| `DEV-6 R5-F2`（重疊只取插話 marker 首尾跨度，中途靜音窗仍被算進重疊） | `verify_capture.py`（新增 `_tone_segments`／`FRAME_SECONDS`，重疊改依插話實際有聲區段核算） | 舊版 `d7eeb4515e60`：插話段 `.70–.80` 送 6 幀 700 Hz、靜音 18 幀、`1.18–1.28` 再送 6 幀 700 Hz，回程落在 `.90–1.08` 靜音窗內（變體一）或橫跨 `.22–.40` 與 `.90–1.08`（變體二），實際同時送音 0 包，`overlapping_return_packets` 仍被算成 10（變體二甚至 strict 路徑也誤算）→ 修正版依連續 20 ms 幀將插話 marker 分組為實際有聲區段，回程 marker 須落在某一有聲區段內才算重疊，兩變體、兩種判定模式皆拒絕；既有單一連續插話段正例（`.74` 晚到、`.22` 正常雙向）重疊數不受影響 | `TraceTests.test_timed_mode_rejects_overlap_counted_through_an_actual_silence_gap`、`TraceTests.test_strict_mode_also_rejects_overlap_counted_through_an_actual_silence_gap`、`ComparisonResultsTests.test_overlap_counted_through_an_actual_silence_gap_is_rejected`；隔離暫存目錄以修正前版本重跑：3 測試共 5 個斷言點全部 `FAIL`（`ValueError`/`EvidenceError not raised`）；修正後 67/67 OK（退出 0） | 僅離線合成靜音間隔測試；hosted 實際插話音調連續性與回程到達時序仍為 `not_run` |
| `DEV-6 R6-F1`（R5 的 `_tone_segments` 仍以到達時間差門檻分組，抖動可跨真實靜音封包誤合併或拆散連續音調段） | `verify_capture.py`（`_tone_segments` 改依封包清單位置相鄰性分組，取代到達時間差門檻；區段結束改為最後一幀到達時間加 `FRAME_SECONDS`；重疊核算上界改為不含邊界） | 舊版 `44394596cd96`：十組 `[INTERRUPT_HZ,0,INTERRUPT_HZ]` 各將第二個音調 marker 提早 11 ms（仍落在舊版 10–30 ms 合併門檻內）使其跨過中間真實靜音封包與前一音調 marker 誤合併，實際 0 包重疊卻簽出 `overlapping_return_packets=10`；單一變體僅將 `tx[36]` 自 `.82` 提早至 `.809`，實際 5 包重疊卻簽出 6 包——以上兩案兩種判定模式與兩個 UA CLI 皆誤判通過。反向地，連續插話段僅將 `tx[36]` 自 `.82` 延至 `.832`，或無抖動但 `TraceTests()._late_return_trace(1.185,12)` 情境漏算末幀自身 20 ms 窗口，實際 6 包重疊卻各被少算成 5 包而誤拒「no sustained duplex」→ 修正版依封包清單位置相鄰性（已由 `rtp_stream` 的序號／timestamp 連續性驗證）分組，任何真實非該音調的封包都會切斷區段，區段結束涵蓋最後一幀完整 20 ms 窗口，上界不含邊界避免恰好落在下一幀起點的回程封包被誤算；四案、兩種判定模式皆改判正確（假陽性兩案拒絕、假陰性兩案通過） | `TraceTests.test_arrival_jitter_across_an_isolated_tone_frame_does_not_create_overlap`、`TraceTests.test_jitter_shifted_tone_frame_next_to_a_real_silent_frame_is_not_counted`、`TraceTests.test_jitter_shifted_tone_frame_within_a_continuous_run_still_overlaps`、`TraceTests.test_last_tone_frames_full_20ms_window_counts_toward_overlap`；隔離暫存目錄以修正前版本重跑：前兩項共 4 個斷言點全部 `FAIL`（`ValueError not raised`，簽出 overlap=10／6）、後兩項共 3 個斷言點全部 `ERROR`（`EvidenceError: no sustained duplex RTP during caller interruption`）；修正後 71/71 OK（退出 0） | 僅離線合成到達時間抖動與末幀窗口測試；hosted 實際封包擷取到達時間抖動與插話音調連續性仍為 `not_run` |
| `DEV-6 R5-F3`（`_load_manifest` 未核對 manifest 自身 `evidence_class`／`runtime_status`／`cleanup`／`network_isolation_premise` 與未定義欄位） | `comparison_results.py`（新增 `EXPECTED_MANIFEST_TOP_KEYS`、`EXPECTED_UA_SECTION_KEYS`、`OFFLINE_EVIDENCE_CLASS`、`OFFLINE_RUNTIME_STATUS`，重用 `comparison_inputs._expected_cleanup_list`／`BARESIP_NETWORK_ISOLATION_PREMISE`） | 舊版 `d7eeb4515e60`：將 manifest 頂層 `evidence_class` 改成 PJSUA2 的 `sip_pbx_media_spike`、頂層或任一 UA 的 `runtime_status` 改 `passed`、任一 UA 的 `cleanup` 清空、`baresip.network_isolation_premise` 設 `None`，或頂層／UA 區塊增加未定義欄位，九案 `validate_comparison_bundle`（pre-run）皆拒絕，`compare_results`（post-run）卻全部成功並寫出收據 → 修正版逐一核對這些欄位值與頂層／UA 的固定欄位集合，九案全拒；保留合法 post-run 輸出（log／capture 已存在時仍可通過），未套用 pre-run 要求空輸出目錄的閘門 | `ComparisonResultsTests.test_manifest_identity_and_runtime_status_tampering_is_rejected`（9 個 subTest，各先以 `validate_comparison_bundle` 確認為真違規再核對 `compare_results` 拒絕）；隔離暫存目錄以修正前版本重跑：9 個 subTest 全部 `FAIL`（`ComparisonResultError not raised`）；修正後 67/67 OK（退出 0） | 僅離線合成 manifest 竄改測試；hosted 實際 manifest 產生與傳遞流程仍為 `not_run` |
| `DEV-6` `same_sha_review_ci_dev_merge`（R5） | 本卡 `VOICE-E2E-SIP-UA-SPIKE-001-DEV-6` R5 候選（`claude/voice-e2e-sip-ua-spike-001-dev-6-r2`，待本輪提交後更新 SHA）與 `tools/ci/check_test_coverage.py` | 本機靜態／CI 守門皆通過 | `check_test_coverage.py` 退出 0；交 Codex2 同 SHA 獨審與 GitHub CI | 本卡合併 `dev` 後，需將合併 SHA 與差異接回母卡 `VOICE-E2E-SIP-UA-SPIKE-001` 續行外部驗收 |

### 接回母卡（`VOICE-E2E-SIP-UA-SPIKE-001`）交接紀錄

- `DEV-10` 合併 dev 後，將合併 SHA 與步驟 6 的命令回報母卡，接在受控重跑步驟 6、DEV-7 對帳之前。母卡候選、`caller.py`、`pbx_peer.py`、`comparison_inputs.py`、`comparison_results.py`、共用 workflow 與 COMPOSE 未變更。
- `DEV-7` 合併 dev 後，將合併 SHA 與上方「三種 UA 收據的離線交叉核對」回報母卡，接在受控重跑步驟 6、選型與契約凍結之前。專用工作區的 README 草稿（11,913 bytes，SHA-256 見本頁開頭）所列套件、隔離與負控制要求已納入現版，該模組目錄未見 `preflight.test.mjs`。本次沿用兩份原始輸出與既有負控制流程，未修改原卡候選、driver、解析器或 COMPOSE。
- **原分支／PR 保留**：`#3850`（`origin/codex/voice-e2e-sip-ua-spike-001` @ `087da476a1594412a99c144c5063897f8ea428ee`）與母卡原候選保留不變；`DEV-4`、`DEV-5` 與 `DEV-6` 皆為可獨立驗證之開發單，不代行外部操作或修改共用 CI／PBX／`COMPOSE` 接線；`DEV-6` 不改動 `comparison_inputs.py` 或其候選。
- **與 `087da476a`／`9a6cd0688`／`f4d59f777d8d` 差異範圍**：
  - 未變更（與 `9a6cd0688` 位元一致）：`tests/e2e/voice-audio/sip-ua-spike/audio.py`、`tests/e2e/voice-audio/sip-ua-spike/caller.py`、`tests/e2e/voice-audio/sip-ua-spike/pbx_peer.py`、`tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh`。
  - 未變更（與 `f4d59f777d8d` 位元一致，本輪未寫入）：`tests/e2e/voice-audio/sip-ua-spike/comparison_inputs.py`（SHA-256 `a470c339e6dceea10e4a3845c1cd0a5b6f6ceb2d786cd354e4fceee183058fc7`）。
  - `DEV-5` 新增（與 `f4d59f777d8d` 位元一致，`DEV-6` 未再修改）：`tests/e2e/voice-audio/sip-ua-spike/comparison_inputs.py`（SIPp 3.8.0 與 baresip 4.14.0 離線比較輸入產生器與解析驗證器，含 R1 F1–F4、R2 F1–F3 及 R3 F1–F2／補充修正）。
  - `DEV-6` 新增／更新（僅限授權四檔）：`tests/e2e/voice-audio/sip-ua-spike/comparison_results.py`（新檔，post-run SIPp／baresip 比較收據驗證入口；R1 補強 `_load_manifest` 來源契約核對、`compare_results` 的 `candidate_sha` 格式與擷取重用拒絕；R2 新增 `candidate_sha`/`call_id_sha256`/`pcap_sha256` 報告識別欄位交叉核對、`_load_manifest` 改用 `_strict_equal_json`／實際 WAV 音調與 mu-law 對應核對；R3 新增重用 `parse_and_validate_sipp_xml`／`_render_baresip_files` 的來源佈線深層核對與 `_require_identity_hash` 識別值格式驗證、`compare_results` 改為先驗證兩個 UA 再寫入；R4 新增 `sipp.command`／`baresip.command`／`module_path`／`modules`／`module_apps`／`limitations` 交叉核對、baresip 設定檔改以原始 bytes 逐位元組核對、`files.*` 路徑改以已解析的 `resolved_root` 組成，並移除未被使用的舊入口 `summarize_ua_capture`；R5 新增 `EXPECTED_MANIFEST_TOP_KEYS`／`EXPECTED_UA_SECTION_KEYS`／`OFFLINE_EVIDENCE_CLASS`／`OFFLINE_RUNTIME_STATUS` 核對 manifest 自身的 `evidence_class`／`runtime_status`／固定欄位集合，重用 `comparison_inputs._expected_cleanup_list`／`BARESIP_NETWORK_ISOLATION_PREMISE` 核對 `cleanup`／`network_isolation_premise`）、`tests/e2e/voice-audio/sip-ua-spike/verify_capture.py`（抽出共用 `write_reconstructed_tracks`／`RECONSTRUCTED_TRACK_NAMES`；R1 為 `validate_trace` 新增 `require_return_triggered` 關鍵字參數，`summarize_run` 判定邏輯不變；R2–R4 未再變更；R5 將回程排序拆成 `first[0] < returned[0]`（不論模式皆核對）與 `returned[0] < interrupt[0]`（僅 `require_return_triggered=True`）兩段獨立判定，並新增 `_tone_segments`／`FRAME_SECONDS` 將重疊改依插話實際有聲區段核算；R6 將 `_tone_segments` 改依封包清單位置相鄰性分組（取代 R5 的到達時間差門檻，不受擷取到達時間抖動影響），區段結束改涵蓋最後一幀完整 20 ms 窗口，重疊核算上界改為不含邊界）、`tests/e2e/voice-audio/sip-ua-spike/test_spike.py`（保留原 29 項、DEV-6 初版新增 8 項 `ComparisonResultsTests`，R1 再新增 4 項 `TraceTests` 與 5 項 `ComparisonResultsTests`，R2 再新增 5 項 `ComparisonResultsTests`（共 51 項），R3 再新增 5 項 `ComparisonResultsTests`（共 56 項），R4 再新增 5 項 `ComparisonResultsTests`（共 61 項），R5 再新增 3 項 `TraceTests` 與 3 項 `ComparisonResultsTests`（共 67 項），R6 再新增 4 項 `TraceTests`，共 71 項）、`tests/e2e/voice-audio/sip-ua-spike/README.md`（補充比較收據設計、R1-F1–F3／R2-F1–F3／R3-F1–F3／R4-F1–F3／R5-F1–F3／R6-F1 驗收對照表與本接回紀錄）。
  - **R2-F3 分支沿革**：`claude/voice-e2e-sip-ua-spike-001-dev-6`（含已推歷史 `18202bb76b9eb9ae66fa75b9e05f1c1c2af2d567`、`87082156a34a3a06446011f7102de73307ce6baa`，PR [#3969](https://github.com/ajoe734/drts-fleet-platform/pull/3969)）因 `87082156a34a` 提交標題與 trailer 違反 `check_commit_trailers.py` 且依規不得 amend/rebase/force-push，依 `docs/ops/branch-strategy.md` §11.4 保留原樣作為歷史紀錄；R2 修正從合規基底 `origin/dev` 另開 `claude/voice-e2e-sip-ua-spike-001-dev-6-r2` 作為後續候選分支，內容為同一組四檔差異（累計含 DEV-6 初版、R1、R2 全部修正），不重新代行母卡或原候選的外部操作。R3（`a67b7b218` → `4a0e6c0a9c`）、R4（`4a0e6c0a9c` → `d7eeb4515e60`）、R5（`d7eeb4515e60` → `44394596cd96`）與本輪 R6 修正延續沿用同一分支 `claude/voice-e2e-sip-ua-spike-001-dev-6-r2`（PR #3974），未再另開分支；R6 修正提交的候選 SHA 見本卡 `handoff` 紀錄與下方 `same_sha_review_ci_dev_merge` 列。
- **母卡續留外部驗收**：上述各 DEV 卡留下的實測項目，已由母卡完成，見[隔離實測與驗收](#隔離實測與驗收)。
