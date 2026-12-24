# VOICE-LINE-ECHO-MEASURE-20261224

量測電話線路回音與背景音量的工具，以及它的離線驗證。使用方式、誤差、轉真人比例與第二階段步驟見
[runbook](../../../docs/03-runbooks/voice-line-echo-measurement.md)。

**第二階段（真實線路）沒有執行。** 這裡的聲音全部是合成的。

## 檔案

| 檔案                       | 內容                                                                     | CI 會跑                            |
| -------------------------- | ------------------------------------------------------------------------ | ---------------------------------- |
| `accuracy.test.ts`         | 已知比例與延遲的合成線路，檢查誤差範圍                                   | 會，固定 60 筆，另有 48 筆免持殘響 |
| `line-level-meter.test.ts` | 每次覆誦的報告：時段、背景、中斷、漏包、尾音、沒有播完                   | 會                                 |
| `gateway.test.ts`          | 真正的 `PbxGateway` 與覆誦播放器：有無量測，送出的位元組相同；只輸出數字 | 會                                 |
| `preload.test.ts`          | 以 `--require` 載入轉譯後的檔案；沒有載入就沒有任何作用                  | 會                                 |
| `handoff/`                 | 沿用 #4413 的 168 種情境，加上回音消除器比較轉真人比例                   | 不會，需要 Docker                  |
| `pbx/`                     | #4400 釘選的 Asterisk 22.12.0 實際接通，量已知回音                       | 不會，需要釘選的套件               |

## 重跑

```bash
T=tests/unit/voice-line-echo-measure-20261224
timeout 120 pnpm exec vitest run $T

# 誤差表：600 筆，加上 192 筆免持殘響（part-*-room.jsonl），分六份同時跑，約 1 分鐘
for i in 0 1 2 3 4 5; do
  LINE_ECHO_CASES=600 LINE_ECHO_PART=$i/6 LINE_ECHO_OUT=part-$i.jsonl \
    timeout 170 pnpm exec vitest run $T/accuracy.test.ts &
done; wait

# 轉真人比例：六種設定，約 2 分鐘，結果在 table.md
$T/handoff/run.sh NEW_EVIDENCE_DIR

# 釘選的 PBX：先建置 packages/contracts 與 apps/voice-media-worker
$T/pbx/run-isolated.sh NEW_EVIDENCE_DIR PBX_PACKAGE 0@100 0.05@100 0.05@400@24
```

`pbx/` 的線路寫成 `回音比例@延遲毫秒@覆誦秒數`，秒數預設 10。每條約需覆誦秒數加 12 秒，一個容器總共不能超過
150 秒。可以同時開四個容器。結果裡的 `markerMs`、`lastAudibleMs`、`audibleAfterMarker` 直接取自閘道收到的聲音，
不經過量測工具，用來核對報告。

## 驗收對照

證據根目錄：`.local/voice-line-echo-measure-20261224/`。版本欄是執行時的 commit；之後的 commit 沒有再改動
被測的原始碼，只補了型別標註與文件。

| 驗收項                                                     | 原始碼依據                                                     | 舊 → 新                                                  | 命令、退出碼、版本、證據                                                              | 未驗項                          |
| ---------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------- |
| 記錄覆誦期間與播完後的音量百分位、回音比例與延遲、背景音量 | `line-level-meter.ts`、`estimate-echo.ts`                      | 沒有任何量測 → 每次覆誦一行報告                          | `vitest run` 本目錄，見下方「檢查結果」                                               | 真實線路                        |
| 只輸出數字，不保存或輸出聲音、逐字稿、電話                 | `line-level-meter.ts` 的 `LineLevelReport`、`attach.ts`        | 不適用 → 報告每個值都是數字或 null；通話只有流水號       | `gateway.test.ts`                                                                     |                                 |
| 以已知合成資料驗證並寫明誤差                               | `accuracy.test.ts`、`line.ts`                                  | 沒有誤差數據 → 600 筆都在範圍內，150 筆無回音沒有誤報    | 上方誤差表命令，退出碼 0，`3207bad71`，`3207bad71-final/accuracy/`                    | 真正的手機語音編碼              |
| 預設關閉，不影響通話                                       | `register.ts`（只能用 `--require` 載入）；`server.ts` 沒有改動 | 相同 → 送出的位元組相同，量測出錯時通話照常              | `gateway.test.ts`、`preload.test.ts`                                                  |                                 |
| PBX 回音消除是否啟用、可否啟用                             | #4400 釘選套件（sha256 `77a9f65f…`）                           | 未知 → 沒有啟用，套件也無法啟用；10% 回音原樣收到 10.05% | `pbx/run-isolated.sh` 四份，退出碼 0，`3207bad71`，`3207bad71-final/pbx-1` 至 `pbx-4` | 電信商端的消除                  |
| 啟用後轉真人比例的變化                                     | `handoff/`，正式的 `native-voice-route.ts`                     | #4413 的表 → 重現相同數字，並加上四種消除器設定          | `handoff/run.sh`，退出碼 0，`742587015`，`742587015/handoff/table.md`                 | 真正的消除器產品、真實語音      |
| 不放寬 #4413 的規則或門檻                                  | 只新增檔案，沒有改動任何既有檔案                               | 相同 → 相同                                              | `git diff --stat origin/dev...HEAD`                                                   |                                 |
| 第二階段步驟、樣本數、判定門檻寫進 runbook                 | runbook 第 6 節                                                | 沒有 → 已寫入                                            |                                                                                       | 第二階段本身，等 SIP trunk 開通 |

## 第一次退修（Claude2，候選 22a41c32a）

審查證據：`.local/voice-line-echo-measure-20261224-review-claude2-22a41c32a/`。
修正證據：`.local/voice-line-echo-measure-20261224/rework-1/`，修正版為 `befa5faaf`。

| Finding                         | 修改位置                                                       | 舊版 `22a41c32a` → 修正版                                                                                                       | 命令、退出碼、證據                                                                                                                                                            | 未驗項                                                 |
| ------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 1. 覆誦超過 20 秒，報告錯誤     | `line-level-meter.ts` 的 `completed()`、`finish()`             | 釘選 PBX，回音 5%：21 秒 pct 3.93、24 秒 pct 4.73，尾音全漏 → 5.04、5.05，尾音 11 個封包與獨立計數相同，`notPlayedMs` 920、3920 | `line-level-meter.test.ts` 舊版 5 項失敗（`old-22a41c32a-meter.log`），修正版通過；`pbx/run-isolated.sh` 四份，退出碼 0，`befa5faaf-pbx-1` 至 `-4`、`befa5faaf-pbx-table.txt` | 目前使用的 22.6.0 沒有實跑                             |
| 2. 免持的回音被低估，分級偏低   | `line-level-meter.ts` 的 `heardPackets`；runbook 第 2、3、6 節 | 192 筆合成殘響，分級偏低 38 筆 → 0 筆；`echo.pct` 仍低估最多 30%，已寫明                                                        | `accuracy.test.ts`，六份退出碼 0，`part-*-room.jsonl`、`room-table.txt`；審查者的 240 筆殘響題組：偏低 0 筆、偏高 9 筆，`review-probe.txt`、`review-probe-300.txt`            | 真實房間、超過 300 毫秒的殘響                          |
| 3. 誤差表筆數                   | runbook 第 3 節                                                | 194 / 195 → 193 / 194，各列合計 600 筆                                                                                          | 由 `3207bad71-final/accuracy/*.jsonl` 重新計數                                                                                                                                |                                                        |
| 4. 查詢濾掉 `failed`、`enabled` | runbook 第 6 節步驟 5、6                                       | 只查 `call` → 三種都查                                                                                                          | 內容核對                                                                                                                                                                      | 本機帳號沒有讀取雲端紀錄的權限，查詢沒有對真實紀錄跑過 |
| 5. 未壓縮的大檔                 | `.local/…/handoff-try-1`、`handoff-try-2`                      | 9 個檔 3.5 GB → `zstd` 壓成 0.2 GB                                                                                              | 內容是 spandsp 的逐樣本除錯訊息；原檔雜湊在 `canceller-logs.sha256`                                                                                                           |                                                        |

`estimate-echo.ts` 沒有改動，所以 600 筆誤差表沿用原證據。

## 檢查結果

| 檢查                                   | 結果                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 本目錄四個測試檔                       | 130 項通過，退出碼 0；168 項跳過，是需要 Docker 的 `handoff/`                                            |
| #4413 的安全測試                       | 454 項通過，53 項跳過，退出碼 0                                                                          |
| 其他引用語音 Worker 的 83 個測試檔     | 3,013 項通過，0 失敗，150 項跳過，退出碼 0。`22a41c32a` 的結果；退修只改這些檔案沒有引用的 `line-level/` |
| eslint、prettier、Worker 的 `tsc` 建置 | 退出碼 0                                                                                                 |
| 本卡新增檔案的型別檢查                 | 退出碼 0                                                                                                 |
| 根目錄完整 `tsc`                       | **本機沒有跑完**：需要約 4 GB 記憶體，超過這個工作階段的上限，由 CI 執行                                 |

## PBX 測試的兩處轉換

釘選的 22.12.0 與 Worker 目前使用的協定不同，任一處都會讓通話中斷。測試只轉換這兩種文字訊框，聲音原樣通過：

1. `MEDIA_START` 多了欄位，Worker 不接受。#4418 正在修正。
2. Worker 用 `STOP_MEDIA_BUFFERING <id>` 確認覆誦播完。22.12.0 在沒有先開始緩衝時回覆
   `ERROR … STOP_MEDIA_BUFFERING can't be called when media buffering isn't active.`，Worker 隨即掛斷。測試改送
   `MARK_MEDIA <id>`，再把 `MEDIA_MARK_PROCESSED` 轉回 Worker 認得的 `MEDIA_BUFFERING_COMPLETED`。
   **2026-12-24 查看 #4409 與 #4418 的差異內容，都沒有處理這一處**，換用 22.12.0 前必須處理，否則確認前的覆誦一定失敗。

## 限制

- 「波形被改掉」的回音是雜音替代模型，不是真正的手機語音編碼。
- 消除器比較沒有測試來電者小聲說「不要」時會不會被削弱。
- spandsp 0.0.6 的 `echo_can` 沒有列入：語音回音 110 RMS 進去，殘留變成 17,137 RMS；開啟非線性處理後，
  2,000 RMS 的來電者聲音變成 0。
- PBX 測試的延遲含測試話機與主機負載，只用來確認比例。
