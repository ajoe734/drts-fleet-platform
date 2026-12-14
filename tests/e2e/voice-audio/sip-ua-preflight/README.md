# SIP UA 選型前的私有 PBX 配置預檢

`VOICE-E2E-SIP-UA-SPIKE-001-DEV-2` 從 `dev` 的 `4972ccf94f07f496cea3c44b588a5c050bf757f8` 開始。
依據為[固定套件預檢](../../../../docs/04-uat/evidence/voice-sip-ua-preflight.md)和
[#3850 的私有 staging 約定](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/README.md?plain=1#L74-L130)。
本目錄獨立於原 spike。只產生記憶體內的配置，離線檢查設定與解包後的檔案結構。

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
  | awk '/^tests\/e2e\/voice-audio\// {print; v++} /\/sip-ua-preflight\// {s++} END {print NR, v+0, s+0; exit (s != 1)}'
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
| 測試收集                   | `1e5c2db4292ba04468a41a923f640b7b9d17e600` 套用 CI 排除條件後列出 1250 檔，voice-audio 5，本目錄 0。加入入口後分別為 1251、6、1。兩版列檔皆退出 0，以上命令另要求本目錄正好一檔。                                                                                 | 檔數隨 checkout 改變。                  |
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
set -eo pipefail
old=087da476a1594412a99c144c5063897f8ea428ee
run_dir=$(mktemp -d)
trap 'unlink "$run_dir/caller.log"; unlink "$run_dir/capture.log"; rmdir "$run_dir"' EXIT
printf '%s\n' '0 packets dropped by kernel' >"$run_dir/capture.log"
printf '%s\n' 'duplex media: timeout' >"$run_dir/caller.log"
git show "$old:tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh" |
  sed -n '78,88p' |
  env run_dir="$run_dir" mode=no-return caller_status=1 peer_status=0 timeout 5s bash -euo pipefail
```
