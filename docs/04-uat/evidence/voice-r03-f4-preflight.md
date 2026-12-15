# F4 凍結前核對紀錄

**尚未選定 F4。** 2026-12-15 07:18 UTC 讀取母卡 `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211` 和相依任務。指定基準 **B** 有 10 / 15 筆合併祖先，另 5 項未取得合併版本。B 的既有 hosted `integration` 報告可逐名核實 R03 223 案和 DBQA 5 案，兩組均全數通過、零略過。這些結果只屬於 B。

本次文件任務 `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211-DEV` 由 Codex2 整理，交 Claude 獨審。母卡合併後接回本文的查證表，按最終 dev 重算。[候選紀錄 §1–3](../voice-customer-service-release-candidate.md) 仍列 F3。F3 包含 R03 缺口，不能沿用其確認旅程作修後通過證據。

## 1. 版本與收集差異

[原預檢稿](https://github.com/ajoe734/drts-fleet-platform/blob/8b5d0380f7290c6f235d6037cfdcad97b146a82d/docs/04-uat/evidence/voice-r03-f4-preflight.md) 依 A 撰寫，原件 SHA256 `1d5bf6b6419bfdadc630653fe077384dce652d57ecaee755c8c1b13f14136788`。取回後以 `cmp` 及 `sha256sum` 核對，原文另附於文末。下表的檔數和案例數來自**各版 Git 樹的靜態展開**，不含獨立執行的 DBQA 五案。八個共同檔案見 §2 的逐檔表，另四檔在此列出案數。空缺以「無」表示。

| 版本                                                                       | 完整 SHA                                   | R03 檔／案 | geo-call-budget | confirm-utterance-evidence | callback-recipient | natural-recording-consent |
| -------------------------------------------------------------------------- | ------------------------------------------ | ---------- | --------------- | -------------------------- | ------------------ | ------------------------- |
| A 原稿 dev，2026-12-14 10:04 UTC                                           | `aea58cbceab57f81d36c26865d765488ff424f9f` | 9／100     | 10              | 無                         | 無                 | 無                        |
| #3818 原 PR head                                                           | `1fbe0ebabe1f5d7afc0f561d04242591b19584bd` | 9／162     | 無              | 72                         | 無                 | 無                        |
| M 原 PR 試合併，run 49255908657 實際 checkout                              | `d781ce02400265b23e6403eca4b8b2b85986dbb5` | 10／172    | 10              | 72                         | 無                 | 無                        |
| #3818 最後 PR head                                                         | `0788163e9a34c4fbccb1f27d4ea5004058e52262` | 9／188     | 無              | 98                         | 無                 | 無                        |
| [#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818) 實際合併 | `e8ea9d15d968cb8d2334d0dbe62234053d4b519d` | 10／198    | 10              | 98                         | 無                 | 無                        |
| B 本次 dev 核對基準                                                        | `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d` | 12／223    | 10              | 98                         | 9                  | 16                        |

- A 與原 head 各九檔，差在通話額度與確認發話互換。M 的兩親本依序為 `9a6cd06880da7dddfb2ba5689400dd4b17a3e670` 和原 head，tree 為 `242c41b33829a3d2f2bd8107d1c4fbd5d63dc917`。2026-12-14 14:51:58 UTC 合併的 #3818 採用最後 head。M 的 run 不能移作最後 head 或合併版的結果。
- M 到 B 保留原 172 個檔案與案名組合。確認發話增加 24 個抵消回聲組合、2 個重複回讀案例，另加回撥 9 案及錄音 16 案，合計增加 51 案。A 到 B 補列三檔共 123 案，另有 TX、歷史授權、資格、轉接復原、旅程地理和 DBQA 六檔內容改變。例見 #3886 的歷史九案，#3818 改用 `captureR03CallerEvidence`，案名相同仍需重跑。
- B 的 tree 為 `07a87840f260f0f7829b337aed945790403813f1`。六版 [ci-integ.yml 的 integration job](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/.github/workflows/ci-integ.yml#L1441-L1691) 自 job 起至 `Apply migrations` 前的收集與驗證段一致。PR head 和 M 所用 workflow 與 B 的差異在其他 job。

## 2. Hosted 收證對照

### 身分和原始報告

由既有 `ci-integ.yml` run 的 `integration` 原始 log 讀取 checkout 步驟 `git log -1 --format=%H`，對應 §1 的完整 SHA。下表每列的數字依次為**實跑／通過／失敗／略過**。實跑計入 passed 和 failed，另查 pending、skipped、todo。兩次 log 的逐檔通過數都與 ZIP 內的 JSON 相符。未在本機執行 PG，也未重送 workflow。

| checkout         | run／job                                                                                                              | artifact ID                                                                                                  | 報告 | 實跑／通過／失敗／略過 | ZIP SHA256                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---- | ---------------------- | ------------------------------------------------------------------ |
| M `d781ce024002` | [49255908657／151548678703](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49255908657/job/151548678703) | [16738697544](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49255908657/artifacts/16738697544) | R03  | 172／172／0／0         | `e137527a05e2d019b6a0361b2a621290feb58993b2a8b5dc70da8ddc97d434c8` |
| M `d781ce024002` | [49255908657／151548678703](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49255908657/job/151548678703) | [16737599937](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49255908657/artifacts/16737599937) | DBQA | 5／5／0／0             | `6ab5fca9fc26c92000b4bedc5db220d54993d0e4706ac3d5e7325f9d0aaf8c37` |
| B `e7c5cccddeb0` | [49435401126／152174852296](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49435401126/job/152174852296) | [16831208337](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49435401126/artifacts/16831208337) | R03  | 223／223／0／0         | `ecfe21febb001365c039a7860ae104f2cc2c26d7fb2bbe6576d78714e76a3926` |
| B `e7c5cccddeb0` | [49435401126／152174852296](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49435401126/job/152174852296) | [16831544487](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49435401126/artifacts/16831544487) | DBQA | 5／5／0／0             | `eef92d957dd6a044a0d5a8d1e0f0a3bc06f1889561a6d850998f7c486561eba3` |

R03 封存名稱為 `voice-r03-postgres-${{ github.sha }}`，DBQA 為 `voice-customer-service-dbqa-${{ github.sha }}`，保留期各 14 天。此處分別以 M、B 的完整 checkout SHA 核對後綴。PR 事件的 run `head_sha` 可能只是來源分支，如 M 顯示原 head。需同時核對 job、checkout 和實際檔案。

### 逐檔查證表

檔名均接在 `tests/integration/voice-customer-service/` 後。前置編號見 §3，⑫ 的收集規則套用全部 R03 檔。B 的列號對應 `expected-files.txt` 原始順序，並用完整路徑查 `postgres-results.json`。M、B 各欄沿用上表同組的 run、job 和 artifact，依次記錄**實跑／通過／略過**，失敗均為 0。逐案的輸入與報告原名見 §5。

| 檔名                                                 | 來源與相關前置                          | B 一般 it／each 組／展開列 | B 靜態應有 | B 清單    | M 實／過／略    | B 實／過／略    |
| ---------------------------------------------------- | --------------------------------------- | -------------------------- | ---------- | --------- | --------------- | --------------- |
| `r03-callback-recipient.integration.test.ts`         | ⑤ #3966，F08                            | 1／2／8                    | 9          | 第 1 列   | 無此檔          | 9／9／0         |
| `r03-confirm-tx-dispatch.integration.test.ts`        | ① #3761、修復 #3794，另有③④②與⑬取消回歸 | 6／0／0                    | 6          | 第 2 列   | 6／6／0         | 6／6／0         |
| `r03-confirm-utterance-evidence.integration.test.ts` | ② #3818，⑤ #3966 更新回撥前置           | 11／14／87                 | 98         | 第 3 列   | 72／72／0       | 98／98／0       |
| `r03-geo-call-budget.integration.test.ts`            | ⑨ 的 DEV-2 #3931，⑧ 的 Google provider  | 8／1／2                    | 10         | 第 4 列   | 10／10／0       | 10／10／0       |
| `r03-history-order-auth.integration.test.ts`         | ④ #3886、② #3818                        | 9／0／0                    | 9          | 第 5 列   | 9／9／0         | 9／9／0         |
| `r03-natural-recording-consent.integration.test.ts`  | ⑥ 的 DEV #3964，另見 DEV-2 #3973        | 11／1／5                   | 16         | 第 6 列   | 無此檔          | 16／16／0       |
| `r03-pr3667-reland.integration.test.ts`              | ⑪ #3816，治理與 RAG                     | 2／0／0                    | 2          | 第 7 列   | 2／2／0         | 2／2／0         |
| `r03-qualification.integration.test.ts`              | ③ #3804、② #3818                        | 14／1／2                   | 16         | 第 8 列   | 16／16／0       | 16／16／0       |
| `r03-sms-booking-result.integration.test.ts`         | 另列 SMS #3771                          | 3／0／0                    | 3          | 第 9 列   | 3／3／0         | 3／3／0         |
| `w7-r03-handoff-pending-proof.integration.test.ts`   | W7 待轉接證據 #3834，關聯①              | 4／1／12                   | 16         | 第 10 列  | 16／16／0       | 16／16／0       |
| `w7-r03-handoff-recovery.integration.test.ts`        | W7 轉接復原 #3820，關聯②⑤⑮              | 13／0／0                   | 13         | 第 11 列  | 13／13／0       | 13／13／0       |
| `w7-r03-journey-geo.integration.test.ts`             | W7 旅程地理 #3817，關聯②③④⑦⑬            | 25／0／0                   | 25         | 第 12 列  | 25／25／0       | 25／25／0       |
| `dbqa-v0147.integration.test.ts`                     | VCS-DBQA-001 #3688、② #3818             | 5／0／0                    | 5          | 獨立      | 5／5／0         | 5／5／0         |
| **R03 合計**                                         | **12 檔**                               | **107／20／116**           | **223**    | **12 列** | **172／172／0** | **223／223／0** |

- SMS 來自 `VOICE-R03-SMS-BOOKING-RESULT-DELIVERY-20261211`，母卡另列 `prerequisite_merge_evidence`。#3771 的 `0a90f52c8d3a04ae22b9c7278c99cef3500796e5` 是 A、B 祖先，最終仍要驗三案。先前 run `48754175629` 的 SMS 三案通過時 TX 失敗。此檔模擬 Twilio HTTP，真實收件另驗。
- W7 三檔依序為 `VOICE-W7-HANDOFF-PENDING-PROOF-20261212`、`VOICE-W7-HANDOFF-RECOVERY-PG-20261212`、`VOICE-W7-JOURNEY-GEO-PG-20261212`。它們提供 PG 元件證據，仍待真實電信、席位、provider 與完整旅程驗收。關聯前置只指出覆蓋交集。SMS 與這三卡均不增加 §3 的分母。
- DBQA 由 workflow 單獨指定，不產生 `expected-files.txt`。只讀其自己的 `postgres-results.json`，按五個 VA ID 逐項核對。suite 名中的 F2 是歷史名稱，執行版本以 checkout 為準。

### 重算與判讀

1. 對目標版的 `.github/workflows/ci-integ.yml` 先查 `integration` 條件和 `actions/checkout@v4`。本版要 `run_full_ci == 'true'` 且 `product == 'true'`。兩個 PG 步驟都指定 `UV_BOOKING_TEST_DATABASE_URL`、PostGIS 16、`--no-file-parallelism --maxConcurrency=1`。測試有 `describe.skipIf`，缺連線、整個 job 略過或只有彙總綠燈均無法證明實跑。
2. R03 步驟開啟 Bash `nullglob`，用 `tests/integration/voice-customer-service/*r03-*.integration.test.ts` 取同層非隱藏檔，包含 `w7-r03-*`。空集合即失敗。下面從 Git 樹重建同一集合，逐列比對 ZIP 內的 `expected-files.txt`，缺檔、多檔、重複都要查。排序後每列含結尾 LF，M 的 SHA256 為 `bf7d2f0ce523b1238567762eeaffe3e99416a2e89a01f2c8d105e51f8aff02c5`，B 為 `c5e585c220afccef203f50657987f0d361ee15817119e926ee7d552cc3f8b87e`。

```bash
set -eo pipefail
rev=e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d
dir=tests/integration/voice-customer-service
git ls-tree -r --name-only "$rev" -- "$dir/" |
  LC_ALL=C grep -E "^$dir/[^/]*r03-[^/]*\.integration\.test\.ts$" |
  grep -v "^$dir/\." | LC_ALL=C sort | sha256sum
git ls-tree --name-only "$rev" -- "$dir/dbqa-v0147.integration.test.ts"
```

3. 讀取兩組 JSON 的 `testResults[].name`，反斜線換成斜線，僅接受相等或以 `/` 加完整相對路徑結尾。各檔限對到一個 suite，禁止缺、多、重複、模糊、空陣列。R03 的 `numTotalTests > 0`、`numPendingTests == 0`、`success == true` 和每筆 `assertionResults[].status == "passed"` 是正式 gate。DBQA gate 要求總數至少 5、全過、pending 為 0 且 success。
4. 另外從目標版重建 §5 的案名。逐檔比對 `ancestorTitles`、`title`、`fullName` 和出現次數，核實 DBQA 指定五案、各卡應有檔案及每列分支。正式 gate 只看收到的案例，可能漏掉整組已從來源移除的案例。對數時用 `numTotalTests`、`numPassedTests`、`numFailedTests`、`numPendingTests`、`numTodoTests` 和逐案狀態，勿用 `numTotalTestSuites` 充當檔數。M、B 的 R03 該值各為 20、24，實際各 10、12 檔。

## 3. 母卡的十五項相依

看板用 `ai-status.sh show` 逐卡讀取 `status` 與 `merge_sha`，對每筆有值的 merge 執行 `git merge-base --is-ancestor "$merge_sha" "$rev"`。下表有 SHA 的十筆對 B 均退出 0，其中八筆對 A 也退出 0，新增的 #3818 與 #3966 對 A 退出 1。其餘五筆沒有可查的合併 SHA，不拿 PR head、子卡合併或測試通過補數。

| 編號 | 前置任務                                            | A → B 看板            | B 已驗 PR 與 merge SHA                           | 查證範圍或缺口                                              |
| ---- | --------------------------------------------------- | --------------------- | ------------------------------------------------ | ----------------------------------------------------------- |
| 1    | `VOICE-R03-CONFIRM-TX-DISPATCH-20261210`            | done → done           | #3761 `79a58f7159164fb0dfb3a6429112633ddf75408f` | F06 確認交易與派車，另見 #3794 修正 fixture 和投影          |
| 2    | `VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210`     | in_progress → done    | #3818 `e8ea9d15d968cb8d2334d0dbe62234053d4b519d` | F02 確認發話，新增 98 案，並接回 DBQA 等六檔                |
| 3    | `VOICE-R03-QUALIFICATION-REQUALIFY-20261210`        | done → done           | #3804 `0c84d3253a17231f8d0509260d324b53bef24c4c` | F05／F09 資格與上車點重驗                                   |
| 4    | `VOICE-R03-HISTORY-ORDER-AUTH-20261210`             | done → done           | #3886 `159cbc10ac3683adc115d6e4dbd8dea6b454c61d` | F04 歷史訂單授權，九案保留                                  |
| 5    | `VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210`     | todo → done           | #3966 `b88c58b8cbaf99d5c005a80a1ad6f13f87dfbf24` | F08 回撥對象與本次同意，另調整發話和轉接測試                |
| 6    | `VOICE-R03-NATURAL-RECORDING-CONSENT-20261210`      | backlog → blocked     | 無                                               | 待正式語音同意接線與驗收。#3964 和 #3973 只交付子項         |
| 7    | `VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211` | backlog → integrating | 無                                               | F13 上車點，#3972 尚無 merge SHA                            |
| 8    | `VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211`        | done → done           | #3756 `cc243721f04cba1ae4f61650396315de1151a47b` | F13 Google 入口、接送點。#3756 交付 unit 測試，無同名 PG 檔 |
| 9    | `VOICE-R03-GEO-PORTS-WIRING-20261211`               | todo → todo           | 無                                               | 待正式 ports 與乘客備註覆誦。#3931 僅驗通話額度             |
| 10   | `VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211` | backlog → backlog     | 無                                               | 待清理測試專用 factory 並複核正式入口                       |
| 11   | `VOICE-R03-PR3667-GOVERNANCE-RAG-RELAND-20261211`   | done → done           | #3816 `5b6bd64a5cdc2807ca83104de331d00feaa93bbf` | 治理、RAG 與線路設定                                        |
| 12   | `VOICE-R03-PG-REGRESSION-CI-GATE-20261211`          | done → done           | #3783 `c3c9812b938d410f00ddaedc47ec492e1634cca2` | 負責 workflow 收集與零略過檢查                              |
| 13   | `VOICE-W7-CANCEL-VERSION-20261212`                  | done → done           | #3829 `8a69dd2e09803427b269dfed8bdcf9de47b3e233` | 取消版本遞增，另核 TX 與旅程的取消情境                      |
| 14   | `VOICE-W7-PROVIDER-WIRE-OBSERVATION-20261212`       | done → done           | #3835 `1d901642f530d1588100c98acdbb50ffa2f90712` | provider 傳輸觀測，屬獨立單元測試                           |
| 15   | `VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`       | backlog → in_progress | 無                                               | 等待 #3968 合併。既有 VA-R06 資料庫案例只驗部分行為         |

子項亦核實為 B 祖先。⑥ 的 #3964 `19a88c28ecb4b6a8a1e91e5cb071c29c71a796c1` 提供 API 與 PG 檔，#3973 `6aa02bfc173bff2fb0edab5048c1e149bec0976d` 保留首次有效 DTMF。該測試以模擬 PBX、媒體及 HTTP 驗證錄音同意，未證明正式通話接線。⑨ 的 #3931 `3887c765dd3c5d9c2a77cb893d64373d949acaa5` 提供額度持久化與並行測試，替代了 Google HTTP 邊界。B 未收錄 `voice-r03-geo-ordinary-taxi-pickup-align-20261211.integration.test.ts` 或 `r03-geo-ports.integration.test.ts`，後續要按實際合併樹增補。

### 相對 F3 的產品變動

以完整兩端 SHA 比較 `apps packages infra`。下列 SHA256 是 `git diff --name-status` 的原始輸出，方便重建完整路徑清單。A 到 B 直接變更 46 檔，其中 6 檔已在 F3 到 A 的差異內，所以清單淨增 40 檔。

| 比較   | 新檔／修改 | 總檔    | 新增行／刪除行    | name-status SHA256                                                 |
| ------ | ---------- | ------- | ----------------- | ------------------------------------------------------------------ |
| F3 → A | 99／197    | 296     | 79,530／5,135     | `722e2dc790c5baa072a3fc0548984d52ee182d6d33a1266986228d8610b2b768` |
| F3 → B | 109／227   | **336** | **84,975／8,126** | `a91a5b33280bbcadc41cf1a3a9530b4c48cadefc2d22b82bea71de2e94961153` |
| A → B  | 10／36     | 46      | 5,450／2,996      | `b9f35784d04a8f356ff8c7e43a5af745885144bf85bac1a52cd2e5d0f57b28ff` |

| F3 → B   | 新檔／修改 | 檔數 | 新增行／刪除行 |
| -------- | ---------- | ---- | -------------- |
| apps     | 95／214    | 309  | 82,863／7,734  |
| packages | 0／6       | 6    | 138／28        |
| infra    | 14／7      | 21   | 1,974／364     |

```bash
f3=0fe49a47744d726aae819ca0aeff1a2d9c17ef8d
a=aea58cbceab57f81d36c26865d765488ff424f9f
rev=e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d
git merge-base --is-ancestor "$f3" "$a"
git merge-base --is-ancestor "$a" "$rev"
git merge-base --is-ancestor "$rev" origin/dev
git diff --shortstat "$f3" "$rev" -- apps packages infra
git diff --numstat "$f3" "$rev" -- apps packages infra
git diff --name-status "$f3" "$rev" -- apps packages infra | sha256sum
```

B 的 `infra/migrations/V0147__voice_continuous_llm_multi_task.sql` SHA256 仍為 `07cba50f186ddc5dac94201fceb2774db9ac3e9eb6c9156b690907ec37e7c46e`。另新增 `V0148__voice_geo_call_budget.sql`，由通話額度檔在 V0147 後套用。DBQA 五案的涵蓋範圍仍是 V0147。

## 附錄　原稿存證

<details>
<summary>展開 2026-12-14 的原文。下列「目前」均指 A，包含當時尚待查明的 #3818 和 #3743。</summary>

```text
# F4 凍結前核對紀錄

核對基準 `aea58cbceab57f81d36c26865d765488ff424f9f`。看板時間 2026-12-14T10:04:25Z。

F3 仍有效。此清單只核對 Git 版本與測試檔案，未選定 F4。

| 前置任務 | 看板狀態 | 已核對為基準祖先的 merge SHA |
| --- | --- | --- |
| VOICE-R03-CONFIRM-TX-DISPATCH-20261210 | done | 79a58f7159164fb0dfb3a6429112633ddf75408f |
| VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210 | in_progress | 尚無 |
| VOICE-R03-QUALIFICATION-REQUALIFY-20261210 | done | 0c84d3253a17231f8d0509260d324b53bef24c4c |
| VOICE-R03-HISTORY-ORDER-AUTH-20261210 | done | 159cbc10ac3683adc115d6e4dbd8dea6b454c61d |
| VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210 | todo | 尚無 |
| VOICE-R03-NATURAL-RECORDING-CONSENT-20261210 | backlog | 尚無 |
| VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211 | backlog | 尚無 |
| VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211 | done | cc243721f04cba1ae4f61650396315de1151a47b |
| VOICE-R03-GEO-PORTS-WIRING-20261211 | todo | 尚無 |
| VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211 | backlog | 尚無 |
| VOICE-R03-PR3667-GOVERNANCE-RAG-RELAND-20261211 | done | 5b6bd64a5cdc2807ca83104de331d00feaa93bbf |
| VOICE-R03-PG-REGRESSION-CI-GATE-20261211 | done | c3c9812b938d410f00ddaedc47ec492e1634cca2 |
| VOICE-W7-CANCEL-VERSION-20261212 | done | 8a69dd2e09803427b269dfed8bdcf9de47b3e233 |
| VOICE-W7-PROVIDER-WIRE-OBSERVATION-20261212 | done | 1d901642f530d1588100c98acdbb50ffa2f90712 |
| VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212 | backlog | 尚無 |

## 重新選版時的核對方式

對每個合併版本執行 `git merge-base --is-ancestor <merge_sha> <F4>`，再確認 F4 位於 dev。以 `git diff --name-status 0fe49a47744d726aae819ca0aeff1a2d9c17ef8d <F4> -- apps packages infra` 產生完整差異。目前基準相對 F3 的統計為 296 files changed, 79530 insertions(+), 5135 deletions(-)。

目前基準下符合 R03 收集規則的檔案如下。選版時重新列舉，逐一對照各卡應有案例與同 SHA hosted 原始紀錄。

- `r03-confirm-tx-dispatch.integration.test.ts`
- `r03-geo-call-budget.integration.test.ts`
- `r03-history-order-auth.integration.test.ts`
- `r03-pr3667-reland.integration.test.ts`
- `r03-qualification.integration.test.ts`
- `r03-sms-booking-result.integration.test.ts`
- `w7-r03-handoff-pending-proof.integration.test.ts`
- `w7-r03-handoff-recovery.integration.test.ts`
- `w7-r03-journey-geo.integration.test.ts`

本次新增 #3931（`3887c765dd3c5d9c2a77cb893d64373d949acaa5`）的通話額度測試。該檔含八個獨立案例與一組兩列的參數化案例，預期共十案。核對同一通話並行預留、重連與結束後的額度限制。GEO-PORTS-WIRING 母卡仍待正式接線，這些案例不代表母卡完成。

#3886 歷史訂單驗證。基準檔案含九個靜態案例，涵蓋授權撤銷、過期及確認交易內重驗。已推送的 #3818 分支也修改此檔，合併後須逐案核對。

## #3818 的測試收集差異

依 ci-integ.yml 的 `tests/integration/voice-customer-service/*r03-*.integration.test.ts` 比對 Git 樹。

| 版本 | 檔數 | 通話額度 | 確認發話證據 |
| --- | --- | --- | --- |
| 本次 dev 基準 | 9 | 有 | 無 |
| PR head `1fbe0ebabe1f5d7afc0f561d04242591b19584bd` | 9 | 無 | 有 |
| 試合併 `d781ce02400265b23e6403eca4b8b2b85986dbb5` | 10 | 有 | 有 |

試合併的第一親本為 `9a6cd06880da`。先核實 run 49255908657 的 checkout 與 tree，再比對 expected-files.txt 和 postgres-results.json。檔數相同仍須比對完整檔名。此表只描述收集範圍，執行結果待查。

DBQA V0147 五案及所有 R03 整合測試須逐項記錄 run、job、artifact、通過與跳過數。任何缺件、失敗或跳過皆暫停凍結。部署證據另核對 API、worker revision 與旗標，後續版本須先證明產品差異為空。

本基準缺少 `docs/04-uat/voice-llm-verification-response-r03-20261210.md`。先核對 #3743 合併及文件落點，再由合併版續寫 R03-RESP-02。

本機原回覆分支與 origin/claude/voice-llm-r03-response-20261210 的追蹤版本均為 `8b3531d5a9f1e4de8ea3aedf9b7da138f4784436`。此文件仍未進入基準，保留原工作樹，避免跨 PR 複製。
```

</details>
