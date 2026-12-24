# 完整叫車 artifact 17077595268 留存紀錄

- 任務：`VOICE-E2E-REPORT-001-DEV-20`；原卡與接回位置：`VOICE-E2E-REPORT-001`
- 核對時間：2026-12-22T22:03:38Z，早於 artifact 到期時間 2026-12-24T03:25:12Z
- 結果：受控位置已有相符的原始 ZIP，本次沿用，未重新下載，也未覆寫

## 1. 來源

| 欄位            | 值                                                                  |
| --------------- | ------------------------------------------------------------------- |
| Run / attempt   | `49964927767` / 1（Voice full booking simulation）                  |
| Run 結論        | `failure`                                                           |
| 候選 SHA        | `4fc871a1e3c40bbefd21b188d0788f83d5dda277`                          |
| Artifact ID     | `17077595268`                                                       |
| Artifact 名稱   | `full-booking-49964927767-4fc871a1e3c40bbefd21b188d0788f83d5dda277` |
| 建立 / 到期時間 | 2026-12-17T03:25:13Z / 2026-12-24T03:25:12Z                         |

2026-12-22 以 GitHub 唯讀 API 查詢，artifact 尚未到期，大小為 7966 bytes，`digest` 與下表的 ZIP SHA-256 相同。

## 2. 受控留存

- 取得時間：2026-12-21T00:10:45Z，依同目錄 `retention-manifest.json` 的 `retained_at`，與檔案修改時間一致
- 受控 URI：`.local/evidence-retention/run-49964927767-artifact-17077595268/`，相對於原專案根目錄 `/home/lupin/workspace/drts-fleet-platform`，不在任務工作樹內
- `.local/` 由 `.gitignore` 排除，原件未提交到 Git

| 檔案                                                                    | 大小（bytes） | SHA-256                                                            |
| ----------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------ |
| `full-booking-49964927767-4fc871a1e3c40bbefd21b188d0788f83d5dda277.zip` | 7966          | `8c1ec6c7be75cec3568af7411aad2834688bbb97d884102da47e894ce68eab62` |
| ZIP 內唯一成員 `receipt.json`，另有解出副本 `extracted/receipt.json`    | 84186         | `2b3e53468f283c10bda2d7f64560a1b0dd6dd1078a51e29bd1719a2b25ebf538` |

同一份原件先前已由 `VOICE-E2E-REPORT-001-DEV-19`（PR #4324）核對，見 [JSON 收據](./voice-full-booking-49964927767-retention.json)。本文件補上實際命令、退出碼與逐案結果。

## 3. 核對命令

在原專案根目錄或任一工作樹執行。ZIP 視為不受信任資料，只讀取，不執行其中內容。

```bash
D=/home/lupin/workspace/drts-fleet-platform/.local/evidence-retention/run-49964927767-artifact-17077595268
Z=$D/full-booking-49964927767-4fc871a1e3c40bbefd21b188d0788f83d5dda277.zip
```

| 命令                                                                                                             | 退出碼 | 結果                                  |
| ---------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------- |
| `stat -c %s $Z`                                                                                                  | 0      | `7966`                                |
| `echo "8c1ec6c7be75cec3568af7411aad2834688bbb97d884102da47e894ce68eab62  $Z" \| sha256sum -c`                    | 0      | `OK`                                  |
| `unzip -t $Z`                                                                                                    | 0      | 無錯誤，只有 `receipt.json`           |
| `unzip -p $Z receipt.json \| sha256sum`                                                                          | 0、0   | 與第 2 節的 receipt SHA-256 相同      |
| `git -C /home/lupin/workspace/drts-fleet-platform check-ignore -v $Z`                                            | 0      | 由 `.gitignore` 的 `.local/` 規則排除 |
| `git merge-base --is-ancestor c8be4bc11200702c1977df69327b6cf7033238fd 4fc871a1e3c40bbefd21b188d0788f83d5dda277` | 1      | 預期結果：候選不含 PR #4080 的 merge  |

## 4. 逐案結果與使用限制

下表取自 ZIP 內 receipt 的結構化欄位。整份 receipt 的 `passed` 也是 `false`。

| 案例         | 結果                      | 停在的階段（`stage`）  | `media_path`                   |
| ------------ | ------------------------- | ---------------------- | ------------------------------ |
| `B01`        | failed（`passed: false`） | `confirm_and_dispatch` | `ari_loopback`（ARI loopback） |
| `B01-reject` | failed（`passed: false`） | `reject`               | `ari_loopback`（ARI loopback） |

- 該次 run 建立於 2026-12-17T03:07:15Z，早於 PR #4080 合併（2026-12-20T05:57:36Z，merge `c8be4bc11200702c1977df69327b6cf7033238fd`）。
- 這份原件只證明該候選當時的失敗，不得算入 86 案通過數，也不得作為目前 dev 的驗收。它同樣不能證明目前 dev 仍有相同問題。
- ARI loopback 不是實際 Asterisk／PBX 的媒體證據。
- 本文件不含原始音訊、逐字稿、電話、OTP 或金鑰。

## 5. 接回原卡

`VOICE-E2E-REPORT-001` 可直接引用第 2 節的受控 URI 與兩個 SHA-256。86 案分母覆核、歸因重測、簽核與採納讀回仍由原卡負責，等待 86-RUN。

本次未觸發或重跑 workflow，未撥打付費通話，未改動對帳程式或 PR #4054 分支。
