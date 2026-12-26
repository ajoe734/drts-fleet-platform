# SIP UA 選型前的私有 PBX 配置預檢與 no-return 證據核對

`VOICE-E2E-SIP-UA-SPIKE-001-DEV-2` 從 `dev` 的 `4972ccf94f07f496cea3c44b588a5c050bf757f8` 開始。
依據為[固定套件預檢](../../../../docs/04-uat/evidence/voice-sip-ua-preflight.md)和
[#3850 的私有 staging 約定](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/README.md?plain=1#L74-L130)。
本目錄獨立於原 spike。配置預檢只產生記憶體內的配置，離線檢查設定與解包後的檔案結構。
DEV-9 的[寫入入口](#寫入入口的離線核對)在預檢通過後，才將配置寫入 runner 指定的私有 staging。
通話後的產物核對見下方 [no-return 控制組](#no-return-控制組的離線核對)。

## 接回原卡

`VOICE-E2E-SIP-UA-SPIKE-001` 在 #3850「受控 hosted 重跑」第 1 步核對原包之後、第 2 步寫入設定之前使用以下介面。
須使用支援直接匯入 TypeScript 的 Node 22.18+ 和 Linux。以下 `root` 由授權 runner 獨立指定，不能從待驗計畫讀取。

```js
import { generateConfig, validateConfig } from "./config.mjs";

const plan = generateConfig(root);
const checked = validateConfig(root, plan);
```

1. runner 建立獨占的 `0700` 目錄，使用無符號連結的絕對路徑。路徑各段只用 ASCII 英數、點、底線及連字號，禁止空段、`.` 和 `..`。含 `/run/asterisk.ctl` 的全長須小於 108 bytes。將已核准的套件解到其下，頂層只有 `opt`。#3866 套件只有 41 個模組，以 43 或 44 個模組清單建置的套件也缺後來加入的模組。[清單更新](#模組清單更新為-45-個)後，這些套件都會被第 3 步拒絕，須改用目前固定的 45 模組套件。原包、manifest、timerfd 與其餘 ELF 的來源及內容核對依 [sip-ua-spike 的固定套件](../sip-ua-spike/README.md#固定套件)執行。
2. `generateConfig(root)` 可重複產生可序列化的計畫。`requiredFiles` 為 daemon、manifest、3 個版本化函式庫與 45 個模組。`libraryLinks` 列出另外 3 個相對連結。模組沿用 [PBX catalog](../../../../infra/gcp/voice-pbx/lib/constants.ts) 的 42 個上游、2 個 DRTS 模組，加上 `res_timing_timerfd.so`。只允許這些模組在該次 staging 的目錄 autoload。
3. `validateConfig(root, plan)` 在注入憑證前逐一比對完整計畫與模板文字，拒絕額外欄位、指令、重複段落或其他路徑。唯讀檢查目錄、檔案類型、非空、連結、daemon 執行位及實際模組集合。不讀檔案內容或環境變數，不驗 ELF 載入能力。失敗即拋錯並停止，檔案系統錯誤只對外記錄代碼。成功後只使用新回傳的 `checked`。
4. 解包及第 1 步的來源核對完成後，runner 在獨占期間、啟動 PBX 之前執行下列入口，不再手動建立目錄或寫入設定。[`apply-config.mjs`](./apply-config.mjs) 自行產生計畫並重跑第 2、3 步，通過後才依 `checked` 以 `directoryMode` 建立 `createDirectories`，以 `fileMode` 獨占建立七份 `templates`（路徑都相對於 root）。不覆寫、不跟隨連結。主配置使用該次獨立的 run、log、spool、DB 等目錄。

   ```bash
   timeout 15s node tests/e2e/voice-audio/sip-ua-preflight/apply-config.mjs "$root"
   ```

   也可匯入 `applyConfig(root)`。唯一參數是 staging 根目錄。成功時 stdout 輸出一行 JSON，列出建立的目錄與檔案，`hosted` 固定為 `not_run`，退出 0。失敗時 stdout 為空、退出 1，stderr 的錯誤只含固定文字或檔案系統代碼。

5. 入口只從環境變數 `VOICE_SPIKE_ARI_PASSWORD` 讀取專用短期密碼，依 `runnerOnly` 最後寫入 `etc/ari.conf` 的 `[media-spike]`。runner 須以同一變數將同一密碼交給原 peer。密碼限 1 到 128 個 ASCII 英數或 `. _ ~ + / = -`，缺值、空值或含其他字元就在建立任何檔案前拒絕，不跳脫也不修剪。勿將值放入計畫、參數、日誌或證據，勿把注入後的檔案送回本模組。
6. 出現 `Incomplete staging, discard it` 表示寫入中斷。入口會移除寫到一半的檔案，已建立的目錄及無密碼設定留在原處。丟棄整個 staging，從第 1 步的新目錄重來。同一 staging 重複執行一律拒絕。退出 0 只代表設定已寫入，PBX 啟動、baseline、no-return 與 UA 比較仍為 `not_run`。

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
| 模組、目錄與一致性         | 逐一移除 45 個模組，測試多餘模組、空檔、硬連結、符號連結、目錄逸出與指令注入。`9a97df04c` 的 `node --test --test-name-pattern refuses` 兩例失敗（退出 1）。補查不可執行 daemon 與未列函式庫後兩例通過。                                                           | runner 維持獨占，負責寫入時的檔案保護。 |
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

## 模組清單更新為 43 個

本節是該次更新的紀錄，現行清單與鎖檔數值見[最新一次更新](#模組清單更新為-45-個)。

`DEV-FIX-2562AE74E71BC3CB` 從 `dev` 的 `e0c6161e3` 開始，修正原卡 `VOICE-E2E-ASTERISK-001` 回報的共用問題 `voice-pbx-required-module-catalog`。
[PBX catalog](../../../../infra/gcp/voice-pbx/lib/constants.ts) 加入兩個上游模組，總數由 41 變為 43：

- `func_callerid.so` 提供 dialplan 的 `CALLERID()`。缺少時，主叫號碼傳不到 Worker。
- `res_ari_asterisk.so` 提供 `GET /ari/asterisk/info`，Worker 的 `getInstanceIdentity` 會呼叫。缺少時回 404。

兩者都在固定的 Asterisk 22.12.0 原始碼內（原包 SHA-256 與鎖檔相符）。前者沒有 `.requires`，後者需要的 `res_ari`、`res_ari_model`、`res_stasis` 已在清單。

| 驗收項              | 依據與修正前後結果                                                                                                                                                                                                                                                       | 待驗範圍                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| 清單與 manifest     | [`uv-pbx-001.test.ts`](../../../unit/voice-native-sip-gcp/uv-pbx-001.test.ts) 渲染 dialplan 與 manifest，並以正式 `AriHttpClient` 確認請求路徑為 `/ari/asterisk/info`。清單未改時兩個新案例失敗（104 通過、2 失敗，退出 1），改後全部通過。                              | 模組實際載入。                                     |
| 建置來源鎖定        | [`inputs.lock.json`](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json) 的來源提交為 `f860737221b9fc3f267f709192d1ff8f60d201b8`，共 156,324 bytes。`export_source` 核對通過並取出 40 個上游模組。換回舊提交、舊雜湊或舊位元組數，三者都拒絕。 | 以新清單編譯。                                     |
| 模組集合            | `config.test.mjs` 逐一移除 43 個模組或加入多餘模組都拒絕。扣除新增的兩個模組後，其餘 49 個路徑仍與 #3866 原包的清單雜湊相同。                                                                                                                                            | 新套件的檔案、大小與雜湊。                         |
| 歷史套件與現行鎖檔  | [`test_spike.py`](../sip-ua-spike/test_spike.py) 把 #3866 套件的來源提交與 `constants.ts` 雜湊固定為原值，其餘欄位仍須與現行鎖檔相同。竄改歷史雜湊，或讓歷史套件冒用新清單的雜湊，都會失敗。`verify_capture.py` 未改。                                                   | 換用新套件後更新固定值。                           |
| 主叫號碼與 ARI 端點 | 本機只跑離線測試，沒有編譯或啟動 PBX。                                                                                                                                                                                                                                   | 主叫號碼傳到 Worker、`/ari/asterisk/info` 回 200。 |

來源提交在本卡分支上，dev 只接受 squash 合併，合併後 dev 的歷史不含該提交。需要時執行 `git fetch origin refs/pull/4419/head` 取回，GitHub 在分支刪除後仍保留這個 ref。本機沒有該提交時，`export_source` 改讀 `HEAD`，並以同一份雜湊與位元組數核對，不符即拒絕。

接回位置是原卡 `VOICE-E2E-ASTERISK-001`。`readiness.mjs` 引用同一份清單與鎖檔，會拒絕舊的 41 模組建置，原卡須先以新清單重建 PBX，再於已授權的隔離環境驗證上表的待驗範圍。

## 模組清單更新為 44 個

本節是該次更新的紀錄，現行清單與鎖檔數值見[下一節](#模組清單更新為-45-個)。

`DEV-FIX-0F4CD98381F6E0FB` 從 `dev` 的 `f34e2f156` 開始，修正共用問題 `pbx-module-catalog-bridge-holding`。登記的原卡是 `VOICE-LINE-ECHO-MEASURE-20261224`，實際使用這項修正的是 `VOICE-E2E-SCENARIO-001`。
[PBX catalog](../../../../infra/gcp/voice-pbx/lib/constants.ts) 加入上游模組 `bridge_holding.so`，總數由 43 變為 44。

Worker 以 `POST /ari/channels/{id}/dial` 撥席位。缺少這個模組時 ARI 仍回 204，但 PBX 不會送出 INVITE，Worker 最後得到 `no_answer`。以下行號取自固定的 Asterisk 22.12.0 原包（SHA-256 `f8b2ba98…e35e2`，與鎖檔相符）：

| 步驟           | 原始碼位置                                              | 行為                                                                                                 |
| -------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| ARI 收到撥接   | `res/ari/resource_channels.c:2350–2355`                 | 只把撥接排入佇列就回 204，不等結果。                                                                 |
| 先放進等候橋接 | `res/stasis/control.c:1711–1713`                        | 通道還沒進橋接時先呼叫 `add_to_dial_bridge`，失敗就返回，到不了 1719 行送出 INVITE 的 `ast_call`。   |
| 建立等候橋接   | `res/stasis/control.c:1051`、`res/res_stasis.c:860–861` | 指定 `holding` 類型，只要求 `AST_BRIDGE_CAPABILITY_HOLDING`。                                        |
| 挑選橋接模組   | `main/bridge.c:541,851–856`                             | 沒有模組具備該能力時記錄 `Could not create class stasis` 並返回 `NULL`。                             |
| 提供該能力     | `bridges/bridge_holding.c:394`                          | `bridges/` 內只有這個模組提供。清單原有的 `bridge_simple`、`bridge_softmix` 只提供一對一與多方混音。 |
| 模組相依       | `bridges/bridge_holding.c:31–33,204–208,442`            | 沒有 `<depend>` 或 `.requires`，不需再加模組。等候音樂未載入時改送靜音。                             |

| 驗收項             | 依據與修正前後結果                                                                                                                                                                                                                                                       | 待驗範圍                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| 清單與 manifest    | [`uv-pbx-001.test.ts`](../../../unit/voice-native-sip-gcp/uv-pbx-001.test.ts) 以正式 `AriHttpClient` 確認撥接路徑，並要求清單與 manifest 各列一次 `bridge_holding.so`。清單未改時只有這個新案例失敗（115 通過、1 失敗，退出 1），改後 116 項全部通過。                   | 席位接聽後的正式轉接。           |
| 建置來源鎖定       | [`inputs.lock.json`](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json) 的來源提交為 `f96ec5b3ce5243b27c845c211f1b6fd4a33f71f6`，共 156,507 bytes。`export_source` 核對通過並取出 41 個上游模組。換回舊提交、舊雜湊或舊位元組數，三者都拒絕。 | 無，新套件已由此來源建成。       |
| 模組集合           | `config.test.mjs` 核對 52 個路徑，逐一移除 44 個模組或加入多餘模組都拒絕。扣除 #3866 之後新增的三個模組後，其餘 49 個路徑仍與 #3866 原包的清單雜湊相同。                                                                                                                 | 無，新套件已核對。               |
| 歷史套件與現行鎖檔 | [`test_spike.py`](../sip-ua-spike/test_spike.py) 只更新註解。該目錄的固定套件仍是 #3866 的 41 模組建置，來源提交與 `constants.ts` 雜湊的原值不變，也仍拒絕它冒用現行清單的雜湊。                                                                                         | 該目錄換用新套件時再更新固定值。 |

本卡另在開發機的離線容器建出 44 模組套件，並在只有 loopback 的容器啟動它：

- 套件共 19,053,204 bytes，SHA-256 為 `892cda83bb14a84573144670d1795e823582e4ae4f3f58a99a8b3e2eb77bb4d9`。兩份獨立建置完全相同。與 43 模組套件相比，只多一個 `bridge_holding.so`，建置清單隨之更新。
- PBX 載入 60 個模組，包含套件的 44 個與內建的 16 個，`bridge_holding.so` 為 `Running`。
- 以正式 `AriHttpClient` 撥同一個假席位，只改變是否載入這個模組。兩次 ARI 都回 204。載入時席位收到 INVITE 並回報響鈴。未載入時席位沒有收到 INVITE，PBX 記錄 `Could not create class stasis`。

四個通話案例與錄製輸出見 [Asterisk README](../asterisk/README.md#44-module-package)。假席位沒有接聽，因此不代表正式轉接、`pbx-media-ack` 或 hosted 驗收通過。

來源提交同樣只在本卡分支上，合併後的取回方式與上一節相同，ref 改用本卡 PR 的編號。

合併後把完整 SHA 回報 `VOICE-E2E-SCENARIO-001`。`DEV-FIX-C4D621091E97D3EF` 已合併（#4459），該卡可改用上述套件，以正式流程取得 `pbx-media-ack`。

## 模組清單更新為 45 個

`DEV-FIX-B212534FDBDA69C5` 從 `dev` 的 `f63c990ccbb435be91c497dc5f802df488ab391a` 開始，修正共用問題 `pbx-inbound-caller-number-module`。原卡是 `VCS-LANGGEOQA-001`，該卡的交付與外部驗收不變。
[PBX catalog](../../../../infra/gcp/voice-pbx/lib/constants.ts) 加入上游模組 `res_pjsip_caller_id.so`，總數由 44 變為 45。

`func_callerid.so` 只從通道讀取號碼。少了這個模組，就沒有程式把 INVITE 的號碼放進通道，`CALLERID(num)` 是空字串，Worker 與 API 都拿不到來電號碼。以下行號取自固定的 Asterisk 22.12.0 原包（SHA-256 `f8b2ba98…e35e2`，與鎖檔相符）：

| 步驟              | 原始碼位置                                                              | 行為                                                                                                                                                                |
| ----------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 收到第一個 INVITE | `res/res_pjsip_caller_id.c:218–228,611–617`                             | 在建立通道之前，把來電身分寫進 `session->id`。                                                                                                                      |
| 號碼來源          | `res/res_pjsip.c:2847–2861`                                             | 端點預設不信任 `P-Asserted-Identity` 與 `Remote-Party-ID`，因此取 `From`。預設值見 `res/res_pjsip/pjsip_configuration.c:2312`。                                     |
| 建立通道          | `channels/chan_pjsip.c:661–663,735–736`                                 | 從 `session->id` 設定通道的來電號碼，`CALLERID(num)` 讀的就是這個值。                                                                                               |
| 撥出的身分標頭    | `res/res_pjsip_caller_id.c:536–547,560–577`                             | 只有設定 `send_pai` 或 `send_rpid` 才加 `P-Asserted-Identity` 或 `Remote-Party-ID`。兩者預設關閉（`pjsip_configuration.c:2314–2315`），範本也沒有開啟，所以不會加。 |
| 撥給席位的 `From` | `res/ari/resource_channels.c:2335`、`res/res_pjsip_session.c:1714–1755` | 撥號時把來電身分複製到席位通道，再由 `set_from_header` 寫進 INVITE 的 `From`，與上一列的兩個設定無關。                                                              |
| 模組相依          | `res/res_pjsip_caller_id.c:19–24,638`                                   | 需要 `res_pjsip`、`res_pjsip_session` 與隨附的 pjproject。清單都已有，不需再加模組。                                                                                |

**換用新套件後，席位 INVITE 的 `From` 會由匿名變成乘客號碼。** Worker 撥席位時以 `caller` 帶入來電通道（[`ari-http-client.ts:142–147`](../../../../apps/voice-media-worker/src/pbx/ari-http-client.ts)）。獨審 `7ac7cafeb` 時，在只有 loopback 的容器以正式 `AriHttpClient` 撥假席位，同一個 45 模組套件只切換是否載入這個模組：

| `res_pjsip_caller_id.so` | 假席位收到的 `From`                             |
| ------------------------ | ----------------------------------------------- |
| 有載入                   | `<sip:0912000345@127.0.0.1>`，即合成的來電號碼  |
| 沒載入                   | `"Anonymous" <sip:anonymous@anonymous.invalid>` |

因此乘客號碼會出現在席位端的 SIP 信令與封包。營運後台原本就向操作員顯示完整號碼，所以接受這個行為，不改程式。假席位沒有接聽，不代表正式轉接通過。

| 驗收項             | 依據與修正前後結果                                                                                                                                                                                                                                                              | 待驗範圍                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 清單與 manifest    | [`uv-pbx-001.test.ts`](../../../unit/voice-native-sip-gcp/uv-pbx-001.test.ts) 要求 dialplan 讀取 `CALLERID(num)` 時，清單與 manifest 各列一次 `res_pjsip_caller_id.so`，且它的相依模組都在清單。清單未改時只有這個新案例失敗（116 通過、1 失敗，退出 1），改後 117 項全部通過。 | 無。                             |
| 建置來源鎖定       | [`inputs.lock.json`](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json) 的來源提交為 `d510477491d437356659a01b5a8e8e7acea1af24`，共 156,769 bytes。`export_source` 核對通過並取出 42 個上游模組。換回舊提交、舊雜湊或舊位元組數，三者都拒絕。        | 無，新套件已由此來源建成。       |
| 模組集合           | `config.test.mjs` 核對 53 個路徑，逐一移除 45 個模組或加入多餘模組都拒絕。扣除 #3866 之後新增的四個模組後，其餘 49 個路徑仍與 #3866 原包的清單雜湊相同。                                                                                                                        | 無，新套件已核對。               |
| 歷史套件與現行鎖檔 | [`test_spike.py`](../sip-ua-spike/test_spike.py) 只更新註解。該目錄的固定套件仍是 #3866 的 41 模組建置，原值不變，也仍拒絕它冒用現行清單的雜湊。                                                                                                                                | 該目錄換用新套件時再更新固定值。 |

本卡另在開發機的離線容器建出 45 模組套件：

- 套件共 19,235,898 bytes，SHA-256 為 `778615daaa40e3e26dbf7d85e758fb3d6e4b86496fb0458bcd998213c67e54b6`。兩份獨立建置完全相同。與 44 模組套件相比，只多一個 `res_pjsip_caller_id.so`，建置清單隨之更新。
- [`verify_pbx.py`](../asterisk/isolated/verify_pbx.py) 只接受這個套件，43 與 44 模組套件都被拒絕。

四個通話案例、號碼判定與錄製輸出見 [Asterisk README](../asterisk/README.md#45-module-package)。

**部署順序：API 先設定對話快照加密金鑰，才可換用新套件。** 缺金鑰時，讀取帶有來電號碼的通話會回 503。步驟見 [PBX README](../../../../infra/gcp/voice-pbx/README.md#來電號碼的部署順序)。共用 dev 是否已有金鑰，本卡沒有查證。

來源提交同樣只在本卡分支上，合併後的取回方式與前兩節相同，ref 改用本卡 PR 的編號。

合併後把完整 SHA 與新套件雜湊回報 `VOICE-E2E-ASTERISK-001`、`VOICE-E2E-SCENARIO-001`、`VOICE-E2E-FAULT-001`、`VOICE-E2E-LIVE-PROVIDER-001` 與 `VCS-TELEPHONY-001`，並通知原卡 `VCS-LANGGEOQA-001`。這些卡須改用新套件，因為舊套件會被新的固定值拒絕。原卡已登錄的驗收證據綁定舊候選，不改寫。

上列三節的「歷史套件與現行鎖檔」是各卡當時的狀態。`DEV-FIX-F67FD1B21A3A1F91` 起，`sip-ua-spike` 與本目錄的 `no-return-evidence.mjs` 都改為固定這個 45 模組套件，並拒絕 #3866 的 41 模組套件，見[換用紀錄](../sip-ua-spike/README.md#dev-fix-f67fd1b21a3a1f91-換用-45-模組套件)。下方各節的離線紀錄早於這次更換，當時的測試資料使用 #3866 套件的雜湊。

## 寫入入口的離線核對

`VOICE-E2E-SIP-UA-SPIKE-001-DEV-9` 從 `dev` 的 `e16eee0b5` 開始，新增 [`apply-config.mjs`](./apply-config.mjs)。
模板、路徑、模式與驗證規則全部取自 `config.mjs`，該檔沒有修改。
接回位置是原卡 `VOICE-E2E-SIP-UA-SPIKE-001` 的[第 4、5 步](#接回原卡)，在固定套件預檢之後、啟動 PBX 之前。
本卡沒有修改 `run-hosted.sh`、`caller.py`、`pbx_peer.py`、COMPOSE 接線或 workflow。合併 SHA 於合併後記回原卡。

[`apply-config.node.test.ts`](./apply-config.node.test.ts) 沿用配置入口的作法，要求 [12 項 Node 測試](./apply-config.test.mjs)全部成功且零跳過。
測試只用暫存目錄、合成套件檔與合成密碼，不啟動 Asterisk、UA、socket 或擷取。

```bash
set -eo pipefail
d=tests/e2e/voice-audio/sip-ua-preflight
timeout 30s node --test "$d/apply-config.test.mjs" "$d/config.test.mjs"
timeout 90s pnpm run test:unit "$d/apply-config.node.test.ts" "$d/config.node.test.ts" --reporter=verbose
timeout 300s python3 tools/ci/check_test_coverage.py
timeout 60s pnpm exec eslint "$d" --max-warnings=0
timeout 30s pnpm exec prettier --check "$d"
```

| 驗收項或觸發情境   | 驗證方式                                                                                                                 | 待驗範圍                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| 目錄、檔案與內容   | 比對整棵目錄樹、`0700`／`0600` 模式與七份內容。`ari.conf` 只在 `[media-spike]` 多一行 `password`。函式與命令列各驗一次。 | Asterisk 實際載入留給 hosted。           |
| 密碼               | 缺值、空值、換行、控制字元、註解、跳脫、引號、非 ASCII、過長等 22 組在建立檔案前拒絕，錯誤物件與命令列輸出不含密碼。     | 未接觸真實憑證。                         |
| 既有目標與路徑     | 既有或連結的 `etc`、根目錄別名、上層連結、`..`、重複執行皆拒絕，原內容不變。                                             | 無。                                     |
| 驗證後才出現的變更 | 攔截檔案系統呼叫，在寫入前放入檔案、連結、懸空連結，或將上層目錄換成連結，皆拒絕且外部目標不變。                         | 檢查與建立間仍有空窗，須由 runner 獨占。 |
| 中途寫入失敗       | 模擬寫入部分內容後 `ENOSPC`。拋錯、關閉檔案並移除該檔，磁碟不留密碼。                                                    | 錯誤為模擬，未填滿真實磁碟。             |
| 測試有效性         | 逐一移除獨占建立、失敗清理、上層檢查、模式檢查、密碼檢查、錯誤遮蔽及最後寫入密碼等防護，測試皆失敗。                     | 無。                                     |

本機以 Node 22.23.2、Vitest 4.1.4 執行。兩組 Node 測試 26/26、兩個 Vitest 入口 2/2，零跳過。
實作前先跑測試，因缺少 `apply-config.mjs` 失敗。測試涵蓋、eslint 與 prettier 檢查皆退出 0。
根層 `typecheck:root` 在本機 worktree 退出非 0，共 88 個錯誤，`tests/e2e/voice-audio` 為 0，且 `apply-config.node.test.ts` 在檢查清單內。
錯誤都在未修改的檔案，完整型別檢查以候選的 hosted CI 為準。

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

| JSON 欄位                                                             | 來源與判定                                                                                                                                                                                    |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `candidate_sha`、`ua_version`                                         | 實際乾淨 checkout 的 `head` 須與授權的 40 碼 SHA 相同。runner 保留實際 PJSUA2 版本，與 `caller.configure` 的 `2.17` 相符。                                                                    |
| `pbx_package_sha256`、`pbx_package_manifest_sha256`、`timerfd_sha256` | runner 在 staging 前分別量測原包、manifest 和 timerfd ELF。三者須符合[目前固定的 45 模組套件](../sip-ua-spike/README.md#固定套件)，#3866 的 41 模組套件會被拒絕。離線比對紀錄不證明實際載入。 |
| `mode`、`peer_options`                                                | 實際模式為 `no-return`，peer 參數為 `["--no-return"]`。這是 `pbx_peer.py` 令 `collect_media` 抑制回送的精確條件。                                                                             |
| `caller_status`、`peer_status`、`capture_status`                      | 保留 shell 取得的數字 1、0、0。外層 timeout、訊號或其他失敗均拒絕。                                                                                                                           |
| `file_sha256`                                                         | 由 runner 在產物關閉時獨立封存以下九個原始檔的檔名到 SHA-256 對照，重跑時逐一比對檔案內容。                                                                                                   |

- `caller.log` 須恰有一行完整的 `duplex media: timeout`，以 LF 結束。這是 `caller.run` 在七秒等待失敗後走 `finally` 的路徑。`run-hosted.sh` 合併 stdout 和 stderr，因此逾時行之前或之後可以有一組從第一行開始、依序出現的 PJSUA2 2.17 初始化訊息。核對時間格式、來源欄位、縮排及訊息全文，只接受下方列出的 POSIX 預設建置輸出。整份原檔都計入雜湊。
- 逾時路徑沒有 `ua.json`、`ua-return.wav` 或 baseline 的 `summary.json`，混入即拒絕。Call-ID 雜湊來自單一 SIP dialog，無法由這些資料另證 UA 內部 RX callback 的內容。
- `peer.ready` 和 `peer.log` 應為空檔。`peer.json` 來自 `pbx_peer.run` 在 StasisEnd、DELETE 與 GET 清場及 ingress 驗證後寫出的 `cleanup: verified` 與三個相異的 `pbx_channel_sha256`、`bridge_sha256`、`external_media_sha256`。全場 PBX 停機與殘留資源仍由 runner 查核。
- `caller-first.wav`、`caller-interrupt.wav` 比對 `audio.make_inputs` 的原始 SHA-256。兩個輸入檔都要有，第二段不得送出。`pbx-ingress.wav` 依 Python wave 的 8 kHz 單聲道 PCM16LE、20 ms 完整影格檢查。ingress 和 caller RTP 各需至少六幀 450 Hz，兩者都拒絕任何 700 Hz 或 950 Hz 標記。
- Caller RTP 解碼與 ingress WAV 各自建立 `markerDetector`，互不共用取樣。任一取樣絕對值達 32000 即拒絕。第一段計數沿用 `audio.has_tone`，只計原始 160 取樣幀中 RMS 大於 500 且 450 Hz 占能量至少 70% 的幀。
- [原 peer 的 `collect_media`](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/pbx_peer.py#L51-L64) 要求完整 PCMU 幀，音調可以在幀內開始或結束。`withoutFirstTone` 分別從幀首、幀尾逐步擴大範圍，以最小平方法估計 450 Hz 的相位和振幅。只在最佳擬合的能量超過 `160 × 500²` 時，從該範圍扣除擬合的訊號，保留其餘取樣。
- `hasForbiddenTone` 檢查原幀及相鄰非靜音幀之間逐取樣移動的 160 取樣窗。原訊號 RMS 大於 500 時，剩餘訊號中的 700 或 950 Hz 單頻能量達 `0.7 × 160 × 500²` 即拒絕。滑動視窗只用來找禁用音，不會增加第一段計數。這是固定合成音的離線檢查，不能排除低於門檻的訊號。
- `capture.log` 需記錄 lo、零 kernel drops，captured 數量須與 `sip-rtp.pcap` 相同。直接讀取 tcpdump 的 classic PCAP（上限 50 MiB，小端微秒、Ethernet、IPv4 loopback UDP）。依 `verify_capture.dialog` 的順序、方向、CSeq、目標、SDP 埠和同一 Call-ID 核對 INVITE、200、ACK、BYE、200。僅支援此受控格式，遇到其他封裝或不明流量即拒絕。
- `trace.sip_times_us` 記錄 PCAP 中的 `invite`、`answer`、`ack`、`bye`、`byeOk` 微秒時間戳。依 [caller.run](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/caller.py#L159-L181)，接聽、媒體及清場分別等待 8、7、2 秒。考量 20 ms 事件輪詢、排程和階段切換，離線檢查為各階段上限預留 500 ms。INVITE 到 ACK 最多 8.5 秒，接聽 200 到 ACK 最多 0.5 秒，ACK 到 BYE 須在 7 至 7.5 秒內，BYE 到最後 200 最多 2.5 秒。
- [run-hosted.sh](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh#L56-L77) 在 INVITE 前啟動兩個外層計時器。從 INVITE 算起，最後 200 和 caller RTCP 均須早於 23 秒，PBX RTCP 須早於 32 秒。這只能排除與外限矛盾的紀錄，實際程序時長及退出仍須由 runner 核對。
- 依 `caller.configure` 的 noVad 和 20 ms 送音時鐘，本離線檢查要求至少 350 包且首尾跨度至少 6.9 秒。各向 RTP 只接受單一 SSRC、PT 0、160 bytes、無擴充標頭，序號連續且時間戳步距 160，允許回繞。回程可無 RTP，若有則每個 PCMU 樣本解碼後須為零。序號核對能發現串流內缺包，無法單憑封包缺席證明對端的發送意圖，故同時要求 runner 保留實際參數。
- RTCP 可缺席。若在 SDP 兩端 RTP 埠各加一的流向看到 RTCP，逐段核對版本、長度與 SSRC。受控格式限無 padding 的 SR、RR、隨附的 SDES 及 BYE，每端只有一個來源。PBX 沒送 RTP 時仍可用固定 SSRC 回報 caller 的接收狀況。每份 SR 或 RR 至多一個接收區塊。只有 caller 尚未收到回程 RTP 時可用 24 bytes 全零的空區塊。其餘區塊須指向已擷取的對向 RTP，區間與累計遺失都為零，延伸最高序號在當時已見的範圍內。
- SR 的送包數不得超過當時同向的擷取量，payload 位元組數須為送包數乘 160。送包數與延伸最高序號均不得倒退。固定版 caller 只在新增發送後組 SR。RTCP BYE 必須結束該 datagram，此後同端不能再送 RTP。只允許 caller 停流和銷毀串流時的兩份一致結束報告，第二份必須是 RR、相同 SDES 與 BYE。詳細條件見下方 PJSUA2 對照。
- SR、RR 接收區塊的 LSR 和 DLSR 同為零時，可不引用任何 SR。若有引用，LSR 須等於先前擷取的對端 SR 的 NTP 中間 32 位。DLSR 是收到該 SR 後經過的時間，以 1/65536 秒計。上限取兩包的擷取時差加 20 ms，向上取整至下一個計時單位。即使兩份結束報告彼此一致，也逐份核對來源和時差。

### DEV-3 離線重跑

下列 [84 項 Node 單測](./no-return-evidence.test.mjs) 只在臨時目錄合成封包、WAV、日誌與 runner 數值，
實際呼叫驗證函式與 CLI。套件欄位在此是測試資料，沒有解包或載入。
[根層入口](./no-return-evidence.node.test.ts) 逐項核對 TAP，要求 84 項全過，拒絕缺項、取消、跳過與待辦。
單次 CLI 測試限 3 秒，整組 Node 子程序限 30 秒，外層 Vitest 案例限 35 秒。

```bash
set -eo pipefail
d=tests/e2e/voice-audio/sip-ua-preflight
timeout 30s node --test "$d/no-return-evidence.test.mjs"
timeout 55s node --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 45s pnpm run test:unit "$d/no-return-evidence.node.test.ts" --reporter=verbose
timeout 50s pnpm run test:unit "$d/"*.node.test.ts --maxWorkers=2
timeout 90s pnpm run test:unit tests/e2e/voice-audio/api-db/{dispatch,handoff,postgres-run,readback}.test.ts "$d/"*.node.test.ts --maxWorkers=2
timeout 40s pnpm exec vitest list --filesOnly \
  --exclude tests/integration/unattended-voice-postgres.integration.test.ts \
  --exclude 'tests/integration/system-remediation/sr-leave-be-001/**' \
  --exclude tests/e2e/system-remediation/sr-host-fe-001/host-api-sql-acceptance.test.ts \
  | awk '/^tests\/e2e\/voice-audio\// {print; v++} /\/sip-ua-preflight\/no-return-evidence\.node\.test\.ts$/ {s++} END {print NR, v+0, s+0; exit (s != 1)}'
timeout 60s pnpm exec tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --types node --strict --skipLibCheck "$d/"*.node.test.ts
NODE_OPTIONS=--max-old-space-size=8192 timeout 240s pnpm run typecheck:root --incremental false
timeout 35s pnpm exec eslint "$d" --max-warnings=0
timeout 25s pnpm exec prettier --check "$d"
git diff --check origin/dev...HEAD
timeout 30s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
timeout 30s python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD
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
從根目錄執行以下指令，分別用各輪固定測試比對退修版或中間提交與目前版本。反例重算變更檔案的 SHA-256，封包改動一併重算擷取計數，再將 runner 紀錄交給驗證函式或正式 CLI。

```bash
(
  set -eo pipefail
  d=tests/e2e/voice-audio/sip-ua-preflight
  probe=$(mktemp -d)
  trap 'unlink "$probe/no-return-evidence.test.mjs"; unlink "$probe/no-return-evidence.mjs"; rmdir "$probe"' EXIT
  for pair in \
    "d974485a4bbf21bd998b0636df96d9e4269443ee 80ddb7a1851c107e9fc4c770bd5c42e6cf6ca2b7" \
    "6998857324bb555bda2e7868f52e207f4d04dfa7 fdede8f595e40c6156d49653f94ddaa03cd3983d" \
    "6ae969fab9c939ed9ad2ea838f5c24e9643ce4d3 f106a0ce8d06984c31c0cc0fc13c4673a1512f15" \
    "7760ee1703c7f5843b94371c59e7974a6411ef73 26b5d2c994665f592a9e55e0f9c58053f9995465" \
    "ff470006bb45c8103b9f732fbf97df666e53145b 3afe6bdc23d3bb11927c89507ee6f514dc53134d" \
    "bd616541e6950a95c71fe0af382f4799ddfca13a 3292f76df9bef20b104a2a64e920a3a03679a38a" \
    "fb988e3ad56744bcc8b04d87241d70c3f2dd7027 6e536293a1364344c907c61910f87c98b76bd22d"; do
    read -r suite previous <<<"$pair"
    git show "$suite:$d/no-return-evidence.test.mjs" >"$probe/no-return-evidence.test.mjs"
    for ref in "$previous" HEAD; do
      git show "$ref:$d/no-return-evidence.mjs" >"$probe/no-return-evidence.mjs"
      rc=0
      timeout 30s node --test --test-reporter=tap "$probe/no-return-evidence.test.mjs" || rc=$?
      echo "$suite against $ref exit $rc"
      if [[ "$ref" == HEAD ]]; then test "$rc" = 0; else test "$rc" = 1; fi
    done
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

#### Codex2 複審後的混音與逾時對照

[#3930](https://github.com/ajoe734/drts-fleet-platform/pull/3930) 退修版 `fdede8f595e40c6156d49653f94ddaa03cd3983d`，審查 generation `4facf4ccf4ad4937930c5eb541f57ee6`。
上方第二組固定測試 `699885732` 在退修版有 12 項失敗，均為 CLI 應退出 1 卻退出 0，整組退出 1。
在 `a8904b4e5c18f02676d040cb4639505e935b1ee7` 重跑為 42/42，退出 0。該輪另核對時間戳輸出，並新增一項時限邊界測試，共 43 項。

| 觸發情境或驗收項            | 原始碼與修復結果                                                                                                                                                                                 | 對照及限制                                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 未削波的 700 與 950 Hz 混音 | `c755f64a7` 修正 `firstMarker` 的禁用頻率門檻。等幅混音原本兩頻各占一半，均未達 70%。單改 caller RTP、單改 ingress 或兩側一起改，舊 CLI 都退出 0，新版都退出 1。                                 | 在 450 Hz 上疊加十分之一振幅的 700 或 950 Hz，兩側分開重封也拒絕。靜音、乾淨第一段及 ±31999 仍通過，±32000 拒絕。                                                   |
| #3850 原音訊互通            | 以 Python 3.12.3 原 `audio.py` 生成 30 幀 450 Hz、30 幀逐樣本相加的混音及 290 幀靜音。經 PCMU 編解碼、`verify_ingress(..., suppress_return=True)` 和 `write_wav`，峰值 18812。三種替換結果同上。 | 混音 WAV SHA-256 為 `48ee5824d50b2fd6f6c64230f7e4804e8195ebc9e196d80732f6f1ea055da135`。兩版乾淨對照各讀到 30/30 幀，削波對照均退出 1。                             |
| 接聽、媒體與清場超時        | `a8904b4e5` 的 `signal` 記錄五個時間點，`verifyTiming` 檢查各階段及整體。接聽延後 10 或 30 秒、ACK 或 BYE 延後 2 秒、最後 200 延後 3 或 60 秒，舊 CLI 退出 0，新版退出 1。                       | 接聽延後 30 秒的 PCAP SHA-256 為 `ab6d46b937b0296ba3bb48cffb7faff05645b83dc0ddba3f862db823cd6e541a`。非零起點、接聽 7.04 秒、媒體 7.2 秒及清場 1.8 秒的對照退出 0。 |
| 正常結束後仍有過晚的 RTCP   | `verifyTrace` 依來源核對外限。caller 在第 24 秒或 PBX 在第 33 秒送 RTCP BYE 都拒絕。                                                                                                             | 前輪固定測試從 19/25 回到 25/25。無 RTCP、零遺失 RR、回程靜音與回繞均通過，遺失或矛盾 SR 仍拒絕。                                                                   |
| 原始產物與根層回歸          | #3850 兩日誌探針仍退出 0。新入口核對九份原始檔、版本與套件，拒絕缺件、錯版、錯誤退出及清場矛盾。Node 43/43、語音 235/235、Vitest 入口 1/1、兩入口 2/2、六檔 338/338，均退出 0，零跳過。          | 列檔 1257，語音 7，本入口 1。hosted PG 僅列檔。合成資料只算離線 D1，hosted 未執行，live D2 0。                                                                      |
| 同版交付                    | 含文件的候選 SHA 見本卡 handoff。交 Codex2 獨審，待 GitHub bus 核對同版 CI 及 dev 合併。                                                                                                         | 原卡 `VOICE-E2E-SIP-UA-SPIKE-001` 接回時替換 #3850 第 80–88 行，保留 baseline 和 ingress 檢查。實際隔離通話、私有 capture 及選型仍留原卡。                          |

本輪使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3。
本機紀錄位於工作樹的 `.local/voice-e2e-sip-ua-spike-001-dev-3/fdede8f595e4-repair/`。
`compare.tap` 是上方兩組比對，`audio.tap` 和 `time.tap` 分別記錄 15/15 和 17/17 的分項檢查。
`timeout 85s bash "$E/interop.sh"` 以該目錄為 `E`，從儲存庫根目錄重跑原音訊和兩份日誌的探針，結果見 `interop.txt`。
`timeout 40s bash "$E/boundaries.sh"` 另驗五種相位的混音、接聽與 ACK 上限及超過 1 ms 的情況、剛好到外限的 RTCP。結果見 `boundaries.tap`，3/3 通過，未計入 43 項。
`code-checks.txt` 記錄限時回歸、兩入口型別、ESLint、Prettier、差異、提交及文件一致性檢查，均退出 0。
共用依賴缺少 `@drts/passenger-client` 等連結，並混用 Next.js 16.2.3 和 16.4.6，首次根層型別檢查退出 2，見 `code-typecheck.txt`。
依鎖檔離線安裝隔離依賴後，根層型別檢查退出 0。六檔合跑時，43 項測試的 Node 子程序觸及原 15 秒時限，337/338，退出 1，見 `locked-checks.txt` 和 `locked-unit.txt`。
將子程序時限對齊上方獨立測試的 30 秒，外層保留 5 秒餘裕。每次 CLI 限時、SIP 判定與 TAP 要求不變。
在 `f4863665e9f564def4c3098b5bb4b92d40080a24` 以相同鎖檔和兩個 worker 重跑六檔，338/338、零跳過。
專測 43/43、語音 235/235、根層入口 1/1 與 2/2、列檔 1257/7/1、兩入口及根層型別、ESLint、Prettier、差異和提交檢查均退出 0。
完整指令及結果見 `locked-rerun/checks.txt`，檢查後已比對並還原原有依賴連結。此版本到交接候選僅更新本段重驗紀錄。

#### Codex2 複審後的幀內起訖與疊音對照

[#3930](https://github.com/ajoe734/drts-fleet-platform/pull/3930) 退修版 `f106a0ce8d06984c31c0cc0fc13c4673a1512f15`，審查 generation `7c2d876de7254cd1a6e34cd6e01c8d35`。
固定測試 `6ae969fab` 在退修版為 44/52，退出 1。八項失敗包含下表兩個樣本各三種替換及兩個單側疊音測試。
修正及測試版本為 `a151e0ac0e84dd507baacc5ba753b0c3c55a1990`，同組 52/52，退出 0。交接另記含文件的候選 SHA。

`shiftedClip` 用 350 幀靜音承載 30 幀 450 Hz，先在 PCM16 上疊音再編成 PCMU。
單改出向時只替換 RTP payload，單改 ingress 時只寫入 PCMU 解碼後的 WAV，另測兩側一起換。
每次重封變動檔案的 SHA-256，PCAP 同步重算擷取計數。兩份 WAV 的雜湊均由測試鎖定。
另以 Python 3.12.3 執行 #3850 原 `audio.py` 和 `pbx_peer.py` 中的 `collect_media`，只用合成非同步訊息來源每次提供 160 bytes，
經 `verify_ingress(..., suppress_return=True)` 與 `write_wav` 產生相同樣本，交給兩版正式 CLI。

| 觸發情境或驗收項     | 呼叫路徑與實測結果                                                                                                                                                                                                                                   | 佐證及限制                                                                                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 尾端抵消第二段       | 第一段偏移 21 個取樣，在第 30 幀（從零算）疊入十分之一振幅的 700 Hz。整幀投影振幅從 559.57 降為 436.35，差值訊號的振幅為 994.74。`verifyIngress` 與 `verifyTrace → rtp` 均改由 `withoutFirstTone` 扣除部分第一段。三種替換的 CLI 退出碼都由 0 變 1。 | WAV SHA-256 為 `8fadcfd539cd83a33ec9a664eb6c206ccce052159af1858cf41f97aabfb3dfac`。移到第 0、29、31 幀或換成 950 Hz，兩側獨立測試仍拒絕。                                                 |
| 乾淨第一段誤報       | 第一段偏移 48 個取樣，無第二段及回程音。`firstMarker` 保留原幀計數，禁用音改測剩餘訊號。三種替換的 CLI 都由退出 1 變 0，變更側讀到 29 幀，與原 peer 一致。                                                                                           | WAV SHA-256 為 `d0545d9f589b0ffffc652b1699156c83ac26f2769f32c1517bb63443345b0bd1`。偏移 0、16、21、80、160 的乾淨對照均通過。                                                             |
| 跨包單音及近門檻混音 | 初修 `26b5d2c99` 漏判緊接第一段、跨兩幀的 20 ms 弱音，也會從振幅各約 600 的 700 + 950 Hz 混音扣除過多訊號。`hasForbiddenTone` 改為逐取樣移動檢查窗，並保留擬合能量不足時的原訊號。                                                                   | 固定 `7760ee170` 測試在初修版 52/56，退出 1。出向與 ingress 四項新增負例修正後均拒絕，56/56，退出 0。                                                                                     |
| 原始產物與既有回歸   | #3850 兩日誌舊判斷仍退出 0。新入口核對九份原檔、版本、套件、指定逾時與清場，拒絕缺件、錯誤退出、雜湊不符、混音、削波、回程洩入、丟包、矛盾 RTCP 或超時。上方首兩組固定測試為 25/25 和 42/42。                                                        | 只用合成資料，沒有啟動 UA、PBX、擷取服務或 hosted 測試，live D2 0。                                                                                                                       |
| 根層收集             | 以上限時指令的 Node 專測 56/56、語音 248/248、Vitest 單入口 1/1、雙入口 2/2、六檔 338/338 均退出 0，零跳過。                                                                                                                                         | 列檔 1257，語音 7，本入口 1。hosted PG 只列檔。                                                                                                                                           |
| 同版交付             | 交 Codex2 獨審。同版 CI 與 dev 合併由 GitHub bus 收錄。                                                                                                                                                                                              | `VOICE-E2E-SIP-UA-SPIKE-001` 接回時仍須替換 #3850 `run-hosted.sh` 第 80–88 行的成功捷徑，保留 baseline 和 ingress 核對。隔離 runner、私有 capture、三種 UA 比較、選型與實際驗收留在原卡。 |

本輪使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3。
本機證據根目錄 `E` 為儲存庫主工作樹下的 `.local/voice-e2e-sip-ua-spike-001-dev-3/f106a0ce8d06-repair/`。
初次產生合成 WAV 時只配置一幀，測試資料寫入失敗，未計入重現。改按取樣總數配置後，`repro.tap`、`additional.tap` 分別記錄退修版與初修版的失敗。
`edges-2.tap` 記錄音訊專測 25/25。`final/compare.tap` 是上方四組固定測試的兩版結果。
從儲存庫根目錄執行 `timeout 90s bash "$E/interop.sh"` 重跑原 Python 產物及 CLI 對照，見 `final/interop.txt`。
`timeout 50s bash "$E/sweep.sh"` 掃過所有 160 個偏移，出向和 ingress 各自通過 320 個乾淨首尾幀，另在 ingress 檢查五種相位與兩種振幅的 6400 組疊音，均拒絕。
`timeout 50s bash "$E/cross.sh"` 另測 1600 組在第一段前後、頭尾及跨尾端的單幀標記，均拒絕。
以上探針退出 0，結果見 `final/sweep.txt` 與 `final/cross.txt`，未計入 56 項。
共用依賴的 `@nestjs/common` 與 `@drts/passenger-client` 連結失效，沿用上方鎖檔離線安裝方式在本任務工作樹隔離依賴。
根層收集、單測及靜態檢查的命令與退出碼見 `final/checks.txt`，含文件的交接版本另見 `final/candidate-checks.txt`。
兩入口與根層型別、ESLint、Prettier、差異、提交格式及文件一致性檢查均退出 0。檢查後還原並比對原有依賴連結，`final/dependencies.before` 與 `final/dependencies.after` 相同。
從 `a151e0ac0` 到交接候選僅更新本文件。

#### Codex2 複審後的 PJSUA2 2.17 產物對照

[#3930](https://github.com/ajoe734/drts-fleet-platform/pull/3930) 退修版 `3afe6bdc23d3bb11927c89507ee6f514dc53134d`，審查 generation `98e91804f4f44efc97e44aa0da0b51d6`。
依 [#3850 的獨立建置說明](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/README.md?plain=1#L131-L139)，
唯讀比對 `pjproject-2.17.tar.bz2` 原始碼。封存檔 8975382 bytes，
SHA-256 `04b2eb1f0f01aa0ad1945b167171843448a51aa6b7c3e806496d434f13a112b7` 與 [鎖檔](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json) 相符。
以下資料都由測試合成。每次變更重算產物雜湊和 PCAP 擷取計數，再呼叫正式驗證器。

| 觸發情境       | 原始碼依據與實測                                                                                                                                                                                                                                       | 拒絕邊界                                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 合併日誌       | `run-hosted.sh:70–71` 合併輸出。`caller.configure` 先呼叫 `libCreate`，到 `libInit` 才套用等級 0。`pjsua_core.c:964–1054,1097–1099` 與 `log.c:392–459` 對應 `4478c1f41` 的 `verifyCallerLog`。只有 pj_init 加逾時、六行在逾時前或後，CLI 均由 1 變 0。 | 唯一完整逾時及整份原始雜湊缺一不可。錯版、其他錯誤、重複逾時、錯序、未知行及截斷均拒絕。                                                                                                                       |
| 空接收區塊     | `stream.c:2440–2443`、`pjsua_aud.c:740–741` 送啟動報告。`rtcp.c:219–245,950–1005` 固定一個區塊，`stream_imp_common.c:591–595` 收到 RTP 才更新來源。`8506a7874` 的 `rtcpReport` 讓 45 ms 的 RR 及 5010 ms 的 SR（248 包、39680 bytes）由 1 變 0。       | PBX 空區塊、已有回程 RTP、24 bytes 中任一非零且無對向來源、SSRC 不符、錯誤發送量或非法尾段均拒絕。無區塊的 RR 仍通過。                                                                                         |
| 停流後銷毀串流 | `pjsua_aud.c:518,567`、`stream_common.c:543–550,651–686,744–756` 及 `stream.c:2526–2535` 對應 `3292f76df` 的 `rtcp`、`rtcpBye`。7051 ms 送 SR、7052 ms 送 RR，各帶 SDES 和 BYE，單放均退出 0，連放由 1 變 0。                                          | 僅限同一 caller、單一接收區塊、相同 CNAME 與不帶原因的 BYE。最後 SR 計數須與當時發送量一致。兩份接收欄位須一致，只有同一非零 LSR 的延遲可增加。拒絕遺失、改來源、缺段、第三份、PBX 重複結束、同端 BYE 後 RTP。 |
| 啟動至清場     | 無回程及純靜音回程各合併兩份啟動 RR、中途 SR、兩份結束報告與緩衝日誌。CLI 均由 1 變 0，逐一核對九份檔案雜湊、350 包出向、0 或 350 包回程及 peer 清場。                                                                                                 | 同時保留候選、固定套件、第一段、禁用音、抑制參數、退出碼、SIP 時限、擷取丟包與清場缺件回歸。                                                                                                                   |

初始化六行依序來自 `os_core_unix.c:260` 的 pjlib 2.17 POSIX、`sip_endpoint.c:464` 的 endpoint、
`ioqueue_select.c:293` 的 select queue、`sip_endpoint.c:232` 的 mod-msg-print、
`sip_transport.c:1733` 的 transport manager 及 `pjsua_core.c:2233` 的 NULL → CREATED。
`pj/config.h:477–488` 的 22 與 14 欄來源格式分別驗證，佇列位址只接受十六進位指標。只留雜湊，不在摘要輸出日誌內容。
兩份結束報告的合成 PCAP SHA-256 為 `351ac7cb5fa043f9e623f0fe396b82870fbe20d6c71ff17ff6b24c72f9c59540`。

驗證器版本 `6e9bd66b03c872ac39823a7e1991c17a08281fea`。上方固定測試 `ff470006b` 在退修版為 59/69，退出 1。
九個正例誤拒，另有一項 BYE 後 RTP 負例提前在第二份 RTCP 失敗。修正後 69/69，退出 0。
初修版 `3292f76df` 還允許首包 RTP 前的零計數 SR。`rtcp.c:950–991` 只在上次 SR 後新增發送才送 SR，否則送 RR。
加入此負例、14 欄日誌及 DLSR 正反例的固定測試 `bd616541e` 在初修版為 70/71，退出 1。
收緊 caller SR 計數後 71/71，前四組 25/25、42/42、52/52、56/56，均退出 0。

本輪機器證據根目錄 `E` 為主工作樹的 `.local/voice-e2e-sip-ua-spike-001-dev-3/3afe6bdc23d3-repair/`。
`inputs.txt` 記錄封存檔與沿用腳本的來源及 SHA-256，`compare.tap` 記錄六組兩版重跑結果。
`timeout 80s bash "$E/pj-probe.sh"` 重放 #3850 第 78–88 行的原判斷與兩版 CLI，另用 tcpdump 4.99.4 唯讀解碼合成 PCAP，退出 0，見 `pj-probe.txt`。
合成封包未填 IP 校驗和，僅用來驗證控制組的 UDP 內容。原判斷只有兩份日誌仍可退出 0。
`timeout 90s bash "$E/../f106a0ce8d06-repair/interop.sh"` 重跑前輪 #3850 原 Python 音訊對照，退出 0，見 `interop.txt`。

本輪使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3。共用依賴的 `@drts/passenger-client` 連結失效，沿用上方鎖檔離線安裝方式隔離檢查。
首次在跨版比對期間執行專測，達 30 秒上限，退出 124，見 `checks.txt`。分開執行後，專測和回歸均通過。ESLint 指出五處連續空格，退出 1，見 `serial/checks.txt`。
`17cb5d49651aa2109e9b0e83416f6e836e3b53be` 將兩個空格寫成明確的正規表示式次數，日誌專測 8/8，見 `log-format.tap`。再跑 `pj-probe.sh` 退出 0，除版本外，`verified/pj-probe.txt` 和原紀錄相同。

- `verified/checks.txt` 記錄上方限時命令。專測 71/71、語音 263/263、根層單入口 1/1、雙入口 2/2、六檔合跑 338/338，均退出 0，零跳過。列檔 1257，語音 7，本入口 1。hosted PG 只列檔。
- 兩入口及根層型別、ESLint、Prettier、差異、提交格式和文件一致性檢查均退出 0。`verified/dependencies.before`、`verified/dependencies.after` 與首次檢查前的原依賴連結一致。交接候選僅再補本文件，另見 `candidate-checks.txt`。
- 同版獨審交 Codex2，CI 與 dev 合併待 GitHub bus 收錄。未修改 #3850，`VOICE-E2E-SIP-UA-SPIKE-001` 接回時仍須替換 `run-hosted.sh` 第 80–88 行，保留 baseline 和 ingress 核對，獨審確認舊捷徑消失。隔離 runner、私有擷取、三種 UA 比較、選型凍結及實際媒體驗收留原卡。未執行 hosted，live D2 0。

#### Codex2 複審後的 RTCP 來源與時差核對

[#3930](https://github.com/ajoe734/drts-fleet-platform/pull/3930) 退修版 `6e536293a1364344c907c61910f87c98b76bd22d`，審查 generation `38486a3b0b1549d2b2d7529a78ff2a77`。
[#3850 的擷取範圍](https://github.com/ajoe734/drts-fleet-platform/blob/087da476a1594412a99c144c5063897f8ea428ee/tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh#L48-L77) 涵蓋通話前到清場後的兩向 RTCP。
依[鎖檔](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json) 核對 pjproject 2.17 和 Asterisk 22.12.0 原包 SHA-256。
`pjmedia/src/pjmedia/rtcp.c:572–583,1040–1067` 和 `res/res_rtp_asterisk.c:7138–7140,4934–4938,4957–4958` 均記錄收到的 SR 與接收時間。
若 SR 的 NTP 中間 32 位恰為零，pjmedia 清零兩欄。Asterisk 仍可填入非零延遲，此時也須找得到該 SR。

`dd6faad74f6fba988d7e44219338e37599755fd1` 的 `verifyTrace` 依擷取順序將時間經 `rtcp` 傳給 `rtcpReport`。
每端固定一個 SSRC，各自按 NTP 中間 32 位記錄 SR 時間，包含無接收區塊或有合法空區塊的 SR。
接收端可能稍晚才處理封包，因此只檢查 DLSR 上限。離線容差採 `caller.py:102,120` 的一個 20 ms 輪詢週期，另容許計時量化。
沒有 RTCP 或未引用 SR 時，無法由這兩欄推論有無遺失未被引用的報告。

| 合成 PCAP 與觸發情境                                    | 退修版 → 修正版的正式 CLI 結果                                                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 無回程 RTP，5010 ms 的 PBX RR 引用 5000 ms 的 caller SR | 358 包維持退出 0。刪除被引用的 SR、只在 5011 ms 補入、改錯 LSR 或把 10 ms 延遲改成 60.01 秒，均由 0 變 1。                           |
| 靜音回程，兩份 caller RR 或結束 SR 加 RR 引用 PBX SR    | 709 包、延遲由 2041 增至 2042 ms 維持退出 0。移除唯一 PBX SR 後，即使兩份報告相符，兩案均由 0 變 1。                                 |
| 兩向 SR 自帶接收區塊                                    | 同端 SR 時戳相同、對端只有不同或稍後的 SR、任一結束報告延遲過長，均由 0 變 1。來源吻合、零延遲或合理量化、序號及時間戳回繞仍可通過。 |

上述兩份缺包樣本的 SHA-256 分別為 `799689d6e5e7b7357172f59bb879db30e7b5b4af6b17310881c7a5677c36b544`（357 包）及
`b9bc686caeff5964961053170183444e8521d22207ffe003ec30c83c7eaeae16`（708 包，兩份 RR）。
每案以 `fixture.capture` 重算 PCAP、擷取計數和雜湊。上方固定測試 `fb988e3ad` 在退修版為 72/84，退出 1。修正後 84/84，退出 0。

從工作樹根目錄執行下列命令，`E` 指向主工作樹的 `.local/voice-e2e-sip-ua-spike-001-dev-3/6e536293a136-repair/`。
使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、Python 3.12.3 和 tcpdump 4.99.4。

- `inputs.txt`、`history.txt` 記錄來源、雜湊與提交。執行 `timeout 70s bash "$E/rtcp-probe.sh"` 和 `timeout 70s bash "$E/closing.sh"`，兩版結果見同名 `.txt`。前者核對審查樣本和 tcpdump 離線解碼，後者分別核對結束 SR、RR 及第二份 BYE 的延遲。兩個比對腳本均退出 0。
- `timeout 45s bash "$E/ticks.sh"` 退出 0，見 `ticks.txt`。27 個合成案例核對兩向 SR、RR、零欄位和同一微秒的擷取順序。當擷取時差為 10 ms，計入容差後 DLSR 1967 通過，1968 拒絕。
- `compare.tap` 記錄本輪兩版及前六組固定測試。前六組在修正版為 25/25、42/42、52/52、56/56、69/69、71/71，均退出 0。沿用前兩輪的 `pj-probe.sh` 和 `interop.sh` 各限 90 秒，均退出 0，見 `pj-probe.txt` 和 `interop.txt`。雙 BYE 和偏移 48 的乾淨第一段通過，偏移 21 的末幀疊音在出向、ingress 及兩側均拒絕。
- `f1448376e8dbf60ab70bc923e88fb39a52b44e56` 的 `verified/checks.txt` 記錄上方限時檢查。專測 84/84、語音 276/276、根層單入口 1/1、雙入口 2/2、六檔 338/338，均退出 0，零跳過。列檔 1257，語音 7，本入口 1。兩入口及根層型別、ESLint、Prettier、差異、提交格式與一致性均退出 0。共用依賴的 `@drts/passenger-client` 連結失效，按上方鎖檔離線隔離安裝，還原後 22 個連結與原紀錄相同。候選僅再補本文件，另見 `candidate-checks.txt`。
- 未改 #3850。待 Codex2 獨審、GitHub bus 核對同版 CI 和 dev 合併後交回 `VOICE-E2E-SIP-UA-SPIKE-001`。原卡須替換 `run-hosted.sh` 第 80–88 行的提前成功判斷，保留 baseline 和 ingress 核對。合成資料只供離線驗證，未跑 hosted 或私有擷取，live D2 0。
