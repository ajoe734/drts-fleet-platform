# SIP UA 選型前的私有 PBX 配置預檢與 no-return 證據核對

`VOICE-E2E-SIP-UA-SPIKE-001-DEV-2` 從 `dev` 的 `4972ccf94f07f496cea3c44b588a5c050bf757f8` 開始。
依據為[固定套件預檢](../../../../docs/04-uat/evidence/voice-sip-ua-preflight.md)和
[#3850 的私有 staging 約定](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/README.md?plain=1#L74-L130)。
本目錄獨立於原 spike。配置預檢只產生記憶體內的配置，離線檢查設定與解包後的檔案結構。
通話後的產物核對見下方 [no-return 控制組](#no-return-控制組的離線核對)。

## 接回原卡

`VOICE-E2E-SIP-UA-SPIKE-001` 在 #3850「受控 hosted 重跑」第 1 步核對原包之後、第 2 步寫入設定之前使用以下介面。
須使用支援直接匯入 TypeScript 的 Node 22.18+ 和 Linux。以下 `root` 由授權 runner 獨立指定，不能從待驗計畫讀取。

```js
import { generateConfig, validateConfig } from "./config.mjs";

const plan = generateConfig(root);
const checked = validateConfig(root, plan);
```

1. runner 建立獨占的 `0700` 目錄，使用無符號連結的絕對路徑。路徑各段只用 ASCII 英數、點、底線及連字號，禁止空段、`.` 和 `..`。含 `/run/asterisk.ctl` 的全長須小於 108 bytes。將已核准的 #3866 套件解到其下，頂層只有 `opt`。原包、manifest、timerfd 與其餘 ELF 的來源及內容核對仍按固定套件預檢執行。
2. `generateConfig(root)` 可重複產生可序列化的計畫。`requiredFiles` 為 daemon、manifest、3 個版本化函式庫與 41 個模組。`libraryLinks` 列出另外 3 個相對連結。模組沿用 [PBX catalog](../../../../infra/gcp/voice-pbx/lib/constants.ts) 的 38 個上游、2 個 DRTS 模組，加上 `res_timing_timerfd.so`。只允許這些模組在該次 staging 的目錄 autoload。
3. `validateConfig(root, plan)` 在注入憑證前逐一比對完整計畫與模板文字，拒絕額外欄位、指令、重複段落或其他路徑。唯讀檢查目錄、檔案類型、非空、連結、daemon 執行位及實際模組集合。不讀檔案內容或環境變數，不驗 ELF 載入能力。失敗即拋錯並停止，檔案系統錯誤只對外記錄代碼。成功後只使用新回傳的 `checked`。
4. runner 在獨占期間依序以 `directoryMode` 建立 `createDirectories`，以 `fileMode` 專用新檔寫入 `templates`（路徑都相對於 root）。不得覆寫或跟隨連結。七份模板為 `asterisk.conf`、`modules.conf`、`pjsip.conf`、`extensions.conf`、`rtp.conf`、`http.conf`、`ari.conf`，均位於 `etc`。主配置使用該次獨立的 run、log、spool、DB 等目錄。
5. `runnerOnly` 只描述注入位置。ARI 模板缺少密碼，禁止直接啟用。僅授權 runner 可在執行時將專用短期密碼安全編碼到 `0600` 的 `etc/ari.conf` 內 `[media-spike]` 的 `password`，並透過 `VOICE_SPIKE_ARI_PASSWORD` 交給原 peer。缺值或不能安全寫入就停止。勿將值放入計畫、參數、日誌或證據，勿把注入後的檔案送回本模組。

[#3850 caller](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/caller.py)
自 `127.0.0.1:15061` 呼叫唯一 UDP 目標 `sip:media-spike@127.0.0.1:15060`。
只匹配 `127.0.0.1/32`，禁止 direct media，使用 PCMU（ulaw）。額外明定 `media_address=127.0.0.1` 及 `bind_rtp_to_media_address=yes`，PBX RTP 範圍 `16010–16019`，caller 保留 `16000`。
`sip-ua-spike` context 只進入 `Stasis(media-spike,caller)`，退出後掛斷。
對應 [pbx_peer.py 的 run 與 bridge_call](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/pbx_peer.py) 的 `APP`、`["caller"]`、ARI HTTP、事件及媒體 WebSocket，全部使用 `127.0.0.1:18088`。

## 離線重跑與驗收

從 repo 根目錄執行。Node 測試在暫存目錄建立合成檔案並於結束時移除，實際呼叫兩個公開函式。
根層 [Vitest](../../../../vitest.config.ts) 在 e2e 只收 `**/*.test.ts`。
[`config.node.test.ts`](./config.node.test.ts) 是一個 Vitest 案例，使用空環境執行同目錄的 [14 項 Node 測試](./config.test.mjs)。
Node 在同一子程序內執行全部案例，逾 15 秒終止，外層限時 20 秒。
須退出 0、TAP 逐項回報 1 到 14 全部成功，且計畫與統計完整、零失敗、零取消、零跳過、零待辦。日後增減案例時須同步更新入口的預期數量。

```bash
set -eo pipefail
d=tests/e2e/voice-audio/sip-ua-preflight
timeout 30s node --test "$d/config.test.mjs"
timeout 55s node --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 45s pnpm run test:unit "$d/config.node.test.ts" --reporter=verbose
timeout 90s pnpm run test:unit tests/e2e/voice-audio/api-db/{dispatch,handoff,postgres-run,readback}.test.ts "$d/config.node.test.ts" --maxWorkers=2
timeout 40s pnpm exec vitest list --filesOnly \
  --exclude tests/integration/unattended-voice-postgres.integration.test.ts \
  --exclude 'tests/integration/system-remediation/sr-leave-be-001/**' \
  --exclude tests/e2e/system-remediation/sr-host-fe-001/host-api-sql-acceptance.test.ts \
  | awk '/^tests\/e2e\/voice-audio\// {print; v++} /\/sip-ua-preflight\/config\.node\.test\.ts$/ {s++} END {print NR, v+0, s+0; exit (s != 1)}'
timeout 35s pnpm exec eslint "$d" --max-warnings=0
timeout 25s pnpm exec prettier --check "$d"
```

配置與 Node 測試沿用 `5426228cda57c018b059d5792cae2da4080c0b29`。Vitest 入口及以下本機重驗使用 `adef8b2c52b98f5f2e743825535539a9b8e079ac`、Node 22.23.2、Vitest 4.1.4。
新功能在原基底沒有前版。下表的舊版是開發中實際重現問題的提交。

| 驗收項或觸發情境           | 依據與驗證結果                                                                                                                                                                                                                                                    | 待驗範圍                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| 可重跑配置及清單           | `generateConfig` 的 JSON 往返及 #3866 路徑比對。舊 `643df4cac` 漏 `libasteriskssl.so`，清單 diff 退出 1。補齊後 46 檔與 3 連結皆吻合。另以 Python 3.12.3 唯讀比對 45 個內含 ELF 大小及雜湊，再依原包路徑、模式及連結以單位元組檔案建模，`validateConfig` 退出 0。 | 測試不載入 PBX。                        |
| SIP、ARI、Stasis、RTP 隔離 | `config.test.mjs` 驗模板正例，變更位址、網段、埠、codec、路由、參數、回程設定及 RTP 界限皆拒絕。                                                                                                                                                                  | 實際綁定與通話留給 hosted。             |
| 模組、目錄與一致性         | 逐一移除 41 個模組，測試多餘模組、空檔、硬連結、符號連結、目錄逸出與指令注入。`9a97df04c` 的 `node --test --test-name-pattern refuses` 兩例失敗（退出 1）。補查不可執行 daemon 與未列函式庫後兩例通過。                                                           | runner 維持獨占，負責寫入時的檔案保護。 |
| 憑證介面                   | 測試核對 `runnerOnly`、`0600`、模板無密碼、拒絕合成注入且錯誤訊息不回顯。                                                                                                                                                                                         | 未接觸真實憑證。                        |
| 測試收集                   | `1e5c2db4292ba04468a41a923f640b7b9d17e600` 套用 CI 排除條件後列出 1250 檔，voice-audio 5，本目錄 0。加入入口後分別為 1251、6、1。兩版列檔皆退出 0，以上命令要求配置入口正好一檔。                                                                                 | 檔數隨 checkout 改變。                  |
| 離線執行                   | 兩個 Node 命令分別通過 14/14、192/192。根層 `test:unit` 單跑入口通過 1/1，合跑 5 個離線檔通過 337/337，均零跳過、退出 0。                                                                                                                                         | 未選取 hosted PG 測試。                 |
| 入口誤判                   | 暫存目錄保留入口原碼，只替換子程序的測試檔。14 項成功的對照組通過。失敗、取消、跳過、待辦、逾時、異常退出、訊號、空輸出、13 或 15 項，以及缺 TAP 計畫、單筆結果、總數或待辦統計的 14 組負例均被拒絕。                                                             | 獨立探針退出 0，未計入配置測試。        |
| 同版交付                   | 交給 Codex2 獨審，由 GitHub bus 核對同一 SHA 的 CI 與獨立 dev 合併紀錄。                                                                                                                                                                                          | 待審查、CI 及合併。                     |

### 兩套 CI 的收集方式

[CI 的 `product_root_unit`](../../../../.github/workflows/ci.yml#L411-L475) 與
[整合 CI 的 `unit-shard`](../../../../.github/workflows/ci-integ.yml#L1254-L1369) 採用相同的根層排除條件。
本機分別取兩套 workflow 的參數列檔，與各自彙整步驟的 [`discover_manifest`](../../../../tools/ci/verify_unit_partition_coverage.py) 比對，差集皆為空。
兩組參數各自單跑入口皆通過。以 Vitest 的 `BaseSequencer.shard` 對清單分片，四片各 313、313、313、312 檔，入口僅在第 2 片。
這是本機收集與選跑結果。非草稿的 `dev` PR 由整合 CI 執行根層分片，CI 會[檢查委派結果](../../../../.github/workflows/ci.yml#L571-L592)。

`Verify SIP audio spike offline` 只收 #3850 的 Python 模組，本 checkout 實跑步驟回報目錄不存在、略過、退出 0。

依[執行計畫 A0](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)，
`VOICE-E2E-ASTERISK-001` 保留啟停、readiness、timing test、通道、橋接、ExternalMedia 與清場。
原 SPIKE 卡保留隔離 runner 上三個 UA 的比較、baseline、no-return、受控 trace／WAV 及 driver 契約。這些皆為 `not_run`，沒有 hosted 或 live D2 通過紀錄。

## No-return 控制組的離線核對

`VOICE-E2E-SIP-UA-SPIKE-001-DEV-3` 從 `9f7baa950a06f45516ee5b8f0f6927b25d51b702` 接續
[#3914](https://github.com/ajoe734/drts-fleet-platform/commit/8fcf0fc803c62c4c4a7c5575899f4cb13e94ba46)。
[原卡 #3850 的成功分支](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh#L78-L88)
只核對 capture log 中一行零丟包、兩個退出碼及 caller log 中一行逾時文字。
以下探針只取該提交的原判斷，模擬上游程序退出與兩份日誌。
沒有 PCAP、WAV 或清場證明，仍印出已驗證 ingress 並退出 0。
這只重現腳本的判斷缺口。原 peer 的 `verify_ingress` 另有獨立檢查。

```bash
(
  set -eo pipefail
  old=087da476a1594412a99c144c5063897f8ea428ee
  run_dir=$(mktemp -d)
  trap 'unlink "$run_dir/caller.log"; unlink "$run_dir/capture.log"; rmdir "$run_dir"' EXIT
  printf '%s\n' '0 packets dropped by kernel' >"$run_dir/capture.log"
  printf '%s\n' 'duplex media: timeout' >"$run_dir/caller.log"
  git show "$old:tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh" |
    sed -n '78,88p' |
    env run_dir="$run_dir" mode=no-return caller_status=1 peer_status=0 timeout 5s bash -euo pipefail
)
```

### 原卡接回位置

只讀 [#3850 的五個來源檔](https://github.com/ajoe734/drts-fleet-platform/tree/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike)。
原分支接回時，在 `run-hosted.sh` 等待 caller、peer、tcpdump 結束並核對 kernel drops 後，
用下列入口**取代第 80–88 行整個 no-return 分支的判斷**。接回時在該分支直接傳遞驗證器的退出碼。
保留事前的乾淨 checkout、固定包預檢、peer 的 `verify_ingress` 及第 90–95 行的 baseline 退出碼與
`verify_capture.py` 檢查。獨審須確認舊的 grep 成功捷徑已消失，用上節缺件輸入驗證不能提前成功。
這些接線動作由 `VOICE-E2E-SIP-UA-SPIKE-001` 在原分支完成。本卡沒有修改原候選或專用工作區的 README 原稿。

```bash
d=tests/e2e/voice-audio/sip-ua-preflight
timeout 15s node "$d/no-return-evidence.mjs" "$run_dir" "$VOICE_SPIKE_CANDIDATE_SHA" "$runner_record"
```

此命令只重讀已封存的私有檔案，成功將 JSON 摘要寫到 stdout，缺件或不一致退出 1。
同一入口可匯入為 [`verifyNoReturnEvidence(directory, candidate, run)`](./no-return-evidence.mjs)。
使用 Node 22.18+。由 runner 獨占原始目錄，給不含連結的絕對路徑。封存期間不得更換檔案。
不要把 stdout 寫回來源檔案。原始 PCAP、WAV、日誌與 runner 紀錄留在私有位置，對外交雜湊、受控 URI 與去識別摘要。

### 既有產物與缺件

`candidate` 取自獨立授權的完整 SHA。`runner_record` 是 runner 另存的受控 JSON 檔，解析後即 `run`。
只記以下欄位，字串與鍵使用無空白的 ASCII 文字，雜湊用小寫十六進位。
原腳本沒有持久化這份紀錄，**只有舊 run 目錄不能通過**。須在該次執行時留存以下觀測值，不能從待驗檔案回填期望值。

| JSON 欄位                                                             | 來源與判定                                                                                                                                                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `candidate_sha`、`ua_version`                                         | 實際乾淨 checkout 的 `head` 須與授權的 40 碼 SHA 相同。runner 保留實際 PJSUA2 版本，與 `caller.configure` 的 `2.17` 相符。                                                                             |
| `pbx_package_sha256`、`pbx_package_manifest_sha256`、`timerfd_sha256` | runner 在 staging 前分別量測原包、manifest 和 timerfd ELF。三者須符合[固定套件預檢 #3866](../../../../docs/04-uat/evidence/voice-sip-ua-preflight.md#固定套件與拒絕條件)。離線比對紀錄不證明實際載入。 |
| `mode`、`peer_options`                                                | 實際模式為 `no-return`，peer 參數為 `["--no-return"]`。這是 `pbx_peer.py` 令 `collect_media` 抑制回送的精確條件。                                                                                      |
| `caller_status`、`peer_status`、`capture_status`                      | 保留 shell 取得的數字 1、0、0。外層 timeout、訊號或其他失敗均拒絕。                                                                                                                                    |
| `file_sha256`                                                         | 由 runner 在產物關閉時獨立封存以下九個原始檔的檔名到 SHA-256 對照，重跑時逐一比對檔案內容。                                                                                                            |

- `caller.log` 只能是 `duplex media: timeout` 和一個換行。這是 `caller.run` 在七秒等待失敗後走 `finally` 的路徑。此時沒有成功路徑的 `ua.json`、`ua-return.wav` 或 baseline 的 `summary.json`，混入即拒絕。Call-ID 雜湊來自單一 SIP dialog，無法由這些資料另證 UA 內部 RX callback 的內容。
- `peer.ready` 和 `peer.log` 應為空檔。`peer.json` 來自 `pbx_peer.run` 在 StasisEnd、DELETE 與 GET 清場及 ingress 驗證後寫出的 `cleanup: verified` 與三個相異的 `pbx_channel_sha256`、`bridge_sha256`、`external_media_sha256`。全場 PBX 停機與殘留資源仍由 runner 查核。
- `caller-first.wav`、`caller-interrupt.wav` 比對 `audio.make_inputs` 的原始 SHA-256。兩個輸入檔都要有，第二段不得送出。`pbx-ingress.wav` 依 Python wave 的 8 kHz 單聲道 PCM16LE、20 ms 完整影格及 `audio.has_tone` 檢查。ingress 和 caller RTP 各需至少六幀 450 Hz，兩者都拒絕任何 700 Hz 或 950 Hz 標記。
- `capture.log` 需記錄 lo、零 kernel drops，captured 數量須與 `sip-rtp.pcap` 相同。直接讀取 tcpdump 的 classic PCAP（上限 50 MiB，小端微秒、Ethernet、IPv4 loopback UDP）。依 `verify_capture.dialog` 的順序、方向、CSeq、目標、SDP 埠和同一 Call-ID 核對 INVITE、200、ACK、BYE、200。僅支援此受控格式，遇到其他封裝或不明流量即拒絕。
- ACK 至 BYE 需涵蓋七秒等待，短於外層 23 秒。依 `caller.configure` 的 noVad 和 20 ms 送音時鐘，本離線檢查要求至少 350 包且首尾跨度至少 6.9 秒。各向 RTP 只接受單一 SSRC、PT 0、160 bytes、無擴充標頭，序號連續且時間戳步距 160，允許回繞。回程可無 RTP，若有則每個 PCMU 樣本解碼後須為零。序號核對能發現串流內缺包，無法單憑封包缺席證明對端的發送意圖，故同時要求 runner 保留實際參數。
- RTCP 可缺席。若在 SDP 兩端 RTP 埠各加一的流向看到 RTCP，逐段核對版本、長度與 SSRC。受控格式限無 padding 的 SR、RR、隨附的 SDES 及 BYE，每端只有一個來源。PBX 沒送 RTP 時仍可用固定 SSRC 回報 caller 的接收狀況。每份 SR 或 RR 至多一個接收區塊，須指向已擷取的對向 RTP，區間與累計遺失都為零，延伸最高序號在當時已見的範圍內。SR 的送包數不得超過當時同向的擷取量，payload 位元組數須為送包數乘 160。送包數與延伸最高序號均不得倒退。無法判讀、來源不符或同端 RTCP BYE 後仍送包都拒絕。
- Caller RTP 解碼與 ingress WAV 共用 `firstMarker`。任一取樣絕對值達 32000 即拒絕該次證據，避免把削波幀算成無標記。完整且未削波的低能量幀才可直接計為零。

### DEV-3 離線重跑

下列 [29 項 Node 單測](./no-return-evidence.test.mjs) 只在臨時目錄合成封包、WAV、日誌與 runner 數值，
實際呼叫驗證函式與 CLI。套件欄位在此是測試資料，沒有解包或載入。
[根層入口](./no-return-evidence.node.test.ts) 沿用配置測試的限時及 TAP 逐項核對，要求 29 項全過，拒絕缺項、取消、跳過與待辦。

```bash
set -eo pipefail
d=tests/e2e/voice-audio/sip-ua-preflight
timeout 30s node --test "$d/no-return-evidence.test.mjs"
timeout 55s node --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 45s pnpm run test:unit "$d/no-return-evidence.node.test.ts" --reporter=verbose
timeout 90s pnpm run test:unit tests/e2e/voice-audio/api-db/{dispatch,handoff,postgres-run,readback}.test.ts "$d/"*.node.test.ts --maxWorkers=2
timeout 40s pnpm exec vitest list --filesOnly \
  --exclude tests/integration/unattended-voice-postgres.integration.test.ts \
  --exclude 'tests/integration/system-remediation/sr-leave-be-001/**' \
  --exclude tests/e2e/system-remediation/sr-host-fe-001/host-api-sql-acceptance.test.ts \
  | awk '/^tests\/e2e\/voice-audio\// {print; v++} /\/sip-ua-preflight\/no-return-evidence\.node\.test\.ts$/ {s++} END {print NR, v+0, s+0; exit (s != 1)}'
NODE_OPTIONS=--max-old-space-size=8192 timeout 240s pnpm run typecheck:root --incremental false
timeout 35s pnpm exec eslint "$d" --max-warnings=0
timeout 25s pnpm exec prettier --check "$d"
git diff --check origin/dev...HEAD
```

#### 首輪候選的離線證據

驗證程式和測試版本為 `d9adf0b90227a98f8a68da52929df9728dd096bb`，Node 22.23.2、Vitest 4.1.4、TypeScript 5.9.3。
本節保留離線證據，交接另記含文件的候選 SHA。

| 驗收或觸發情境        | 原始依據與結果                                                                                                                                                                                                          | 限制                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 退出與文字誤判        | 上方 `087da476a` 探針退出 0。新入口拒絕同一對日誌及空檔、缺件、錯誤退出碼、其他等待階段或混入成功產物。正例重跑兩次，九檔雜湊與清單不變。                                                                               | 舊分支尚未接線。                                                                             |
| 版本、雜湊與清場      | `checkRunner`、`cleanupEvidence` 拒絕錯版、三項套件雜湊錯誤、缺抑制參數或清場紀錄。以新增的矛盾退出碼、peer 錯誤與逐檔缺件案例測 `014bd7a14`，18 項有 5 項失敗，退出 1。補查 ready、日誌、全部原檔雜湊與重複鍵後全過。  | 依賴 runner 獨立保存實測值。                                                                 |
| 媒體、丟包與 teardown | `verifyIngress`、`verifyTrace` 接受無回程或純靜音及序號、時間戳回繞。改檔並重算測試雜湊，仍拒絕第一段不足、第二段或回程洩入、錯碼、缺包、跳號、錯流、短擷取、kernel drops 或漏 BYE 200。                                | 合成證據僅供 D1，`media_only_deterministic`、`hosted: not_run`、`live_d2_passes: 0`。        |
| 原音訊格式            | 另以 Python 3.12 的 #3850 `audio.make_inputs`、`ulaw_to_pcm(pcm_to_ulaw(tone(FIRST_HZ)))` 重複 30 幀加 320 幀靜音，經 `verify_ingress(..., suppress_return=True)` 與 `write_wav` 交給新入口。兩側均讀到 30 幀，退出 0。 | 合成 ingress SHA-256 為 `585611ee899b93985919e19feb94276d53a0943081633405ea73a29ad572b6e9`。 |
| 根層收集及回歸        | 以上列檔為 1257 檔，voice-audio 7，新入口 1。Node 分別 18/18、210/210，Vitest 單跑 1/1、合跑 6 檔 338/338，退出 0，零跳過。                                                                                             | 只列出 hosted PG 測試，沒有選跑。                                                            |
| 同版交付              | 交 Codex2 獨審，待 GitHub bus 核對相同候選的 CI 與 dev 合併紀錄再交回原卡。                                                                                                                                             | 隔離 runner、私有 capture、三種 UA 實測比較、選型與契約凍結及實際媒體驗收均留在原卡。        |

本輪首次合跑因共享依賴連結失效，四個 API 測試檔缺 `@nestjs/common`，退出 1。首次根層型別檢查達到 Node 預設 heap 上限，退出 134。
以本機快取、同一鎖檔及 `pnpm install --offline --frozen-lockfile --ignore-scripts --package-import-method=hardlink` 在隔離目錄準備依賴後重驗，
上表的根層合跑及提高 heap 上限的型別檢查均退出 0。原依賴連結已還原。ESLint、Prettier 及差異檢查均退出 0。
本輪機器紀錄在任務工作樹的 `.local/voice-sip-no-return/`，包含 `no-return.tap`、`voice.tap`、`discovery.txt`、`interop.txt`、`locked-root-unit.txt` 及 `locked-typecheck.txt`。

#### Codex2 退修後的逐項核對

[#3930](https://github.com/ajoe734/drts-fleet-platform/pull/3930) 首輪候選 `80ddb7a1851c107e9fc4c770bd5c42e6cf6ca2b7`，審查 generation `299523bd92c6453bb1f7f3bd5a35390c`。
固定重現測試為 `d974485a4`。只換驗證器，同一組 25 項在舊版有 6 項失敗，退出 1，修正後 25 項全過，退出 0。
從根目錄執行以下指令即可比對兩版。新增的六個反例都重算變更檔案的 SHA-256，封包改動一併重算擷取計數，再將 runner 紀錄交給正式 CLI。

```bash
(
  set -eo pipefail
  d=tests/e2e/voice-audio/sip-ua-preflight
  probe=$(mktemp -d)
  trap 'unlink "$probe/no-return-evidence.test.mjs"; unlink "$probe/no-return-evidence.mjs"; rmdir "$probe"' EXIT
  git show "d974485a4bbf21bd998b0636df96d9e4269443ee:$d/no-return-evidence.test.mjs" >"$probe/no-return-evidence.test.mjs"
  for ref in 80ddb7a1851c107e9fc4c770bd5c42e6cf6ca2b7 HEAD; do
    git show "$ref:$d/no-return-evidence.mjs" >"$probe/no-return-evidence.mjs"
    rc=0
    timeout 30s node --test "$probe/no-return-evidence.test.mjs" || rc=$?
    echo "$ref exit $rc"
    if [[ "$ref" == HEAD ]]; then test "$rc" = 0; else test "$rc" = 1; fi
  done
)
```

| 觸發情境                            | 修改位置與重跑結果                                                                                                                                                                                                                                            | 佐證與限制                                                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| RR 明報遺失，或 SR 送包數與回程矛盾 | `verifyTrace` 原先跳過相鄰埠的報告內容。`f7eb249e4` 加入 `rtcp`、`rtcpReport`、`rtcpMetadata`。在 5010 ms 插入 PBX 對 caller 的報告，兩案均擷取 357 包、kernel drops 為零、回程 RTP 為零。舊 CLI 均退出 0，新版分別因遺失與送包數退出 1。                     | `tcpdump -n -t -vvv -T rtcp -r - 'udp and port 16001'` 只讀合成 PCAP，解出 `rr 42 41 1l 65777s` 與 `sr 42` 的 `200p 32000b`。改成零遺失 RR 仍退出 0。 |
| 700 或 950 Hz 被單一削波取樣掩蓋    | `eee6dcac1` 在 `verifyIngress` 與 `rtp` 共用的 `firstMarker` 先驗取樣，再由 `hasTone` 做頻譜判斷。30 幀 450 Hz 後，另 30 幀各只改首取樣。出向 PCMU `0x80` 與 ingress PCM16 `32124` 分開測，四案舊 CLI 退出 0，新版退出 1。                                    | 末幀最後一個取樣為 ±32000 也拒絕，±31999 對照通過。回程仍只接受數位靜音。                                                                             |
| 與 #3850 音訊互通                   | 以 Python 3.12.3 執行原 `audio.py` 的函式。將 30 幀 450 Hz、30 幀削波 700 Hz 和 290 幀靜音的 PCMU 解碼，用 `verify_ingress(..., suppress_return=True)` 與 `write_wav` 產生 ingress。兩側同時混入時舊 CLI 退出 0，新版退出 1。原乾淨對照兩側各 30 幀，退出 0。 | 削波 WAV 的 SHA-256 為 `2e39f1dafddde69e2562cf35412444685a525e804c19d3967529285b4d5c6bef`。只有合成媒體，沒有啟動通話。                               |
| 離線回歸及根層收集                  | 沿用本節限時指令。Node 29/29、語音 221/221、根層入口 1/1、合跑 6 檔 338/338，全數退出 0，零跳過。列檔 1257，語音 7，新入口 1。                                                                                                                                | 保留無 RTCP、純靜音回程、雙向序號及時間戳回繞、錯版、缺件、退出碼、逾時與清場測試。hosted PG 只列檔。                                                 |
| 同版交付                            | 修正及測試版本為 `eee6dcac1567e6d175cbe70b81e216b992a41350`。含文件的候選 SHA 由本卡 handoff 記錄，交 Codex2 複審。                                                                                                                                           | 同版 CI 及 dev 合併待 GitHub bus 核對。原卡仍須替換 #3850 的提前成功判斷，保留 baseline 與 ingress 驗證。hosted 未跑，live D2 0。                     |

本輪使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4 與 TypeScript 5.9.3。
工作樹的共用 `@nestjs/common` 連結失效，沿用上節的離線鎖檔安裝方式準備隔離依賴，檢查後還原原連結。
根層型別檢查、ESLint、Prettier、`git diff --check`、提交格式及文件一致性檢查均退出 0。
機器紀錄位於本任務工作樹的 `.local/voice-sip-no-return/review-80ddb7a18/`。
`compare.tap` 保留兩版結果，`rtcp.tap` 與 `clip.tap` 分別記錄 9/9 和 8/8 的窄範圍檢查。
`interop.sh` 與 `interop.txt` 保留 #3850 兩日誌探針、音訊對照與 tcpdump 離線解碼，`code-checks.txt` 及各項 `code-*.txt` 記錄回歸結果。
