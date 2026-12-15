# F4 凍結前核對紀錄

**尚未選定 F4。** 2026-12-15 07:18 UTC 讀取母卡 `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211` 和相依任務。指定基準 **B** 有 10 / 15 筆合併祖先，另 5 項未取得合併版本。B 的既有 hosted `integration` 報告可逐名核實 R03 223 案和 DBQA 5 案，兩組均全數通過、零略過。這些結果只屬於 B。

本次文件任務 `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211-DEV` 由 Codex2 整理，交 Claude 獨審。本卡合併後，由母卡沿用本文的查證表，按最終 dev 重算。[候選紀錄 §1–3](../voice-customer-service-release-candidate.md) 仍列 F3。F3 包含 R03 缺口，不能沿用其確認旅程作修後通過證據。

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

- A 與原 head 各九檔，差在通話額度與確認發話互換。M 的兩親本依序為 `9a6cd06880da7dddfb2ba5689400dd4b17a3e670` 和原 head，tree 為 `242c41b33829a3d2f2bd8107d1c4fbd5d63dc917`。2026-12-14 14:51:58 UTC 合併的 #3818 只有一個親本。以該親本為基準，最後 head 的三點差異和合併提交的差異經 `git patch-id --stable` 核對，均為 `c2ca9bce2a57c2fe24b20d72f797af99077d6a0d`。M 的 run 不能移作最後 head 或合併版的結果。
- M 到 B 保留原 172 個檔案與案名組合。確認發話增加 24 個抵消回聲組合、2 個重複回讀案例，另加回撥 9 案及錄音 16 案，合計增加 51 案。A 到 B 補列三檔共 123 案，另有 TX、歷史授權、資格、轉接復原、旅程地理和 DBQA 六檔內容改變。例見 #3886 的歷史九案，#3818 改用 `captureR03CallerEvidence`，案名相同仍需重跑。
- B 的 tree 為 `07a87840f260f0f7829b337aed945790403813f1`。六版 [ci-integ.yml 的 integration job](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/.github/workflows/ci-integ.yml#L1441-L1691) 自 job 起至 `Apply migrations` 前的收集與驗證段一致（L1441–1691 的 SHA256 為 `804300ab8500befef250a7bb1dc86bb3b5d08af6b58ab8f551f7a12701c326a3`）。PR head 和 M 所用 workflow 與 B 的差異在其他 job。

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

| 檔名                                                 | 來源與相關前置                         | B 一般 it／each 組／展開列 | B 靜態應有 | B 清單    | M 實／過／略    | B 實／過／略    |
| ---------------------------------------------------- | -------------------------------------- | -------------------------- | ---------- | --------- | --------------- | --------------- |
| `r03-callback-recipient.integration.test.ts`         | ⑤ #3966，F08                           | 1／2／8                    | 9          | 第 1 列   | 無此檔          | 9／9／0         |
| `r03-confirm-tx-dispatch.integration.test.ts`        | ① #3761、修復 #3794，關聯②③④與⑬        | 6／0／0                    | 6          | 第 2 列   | 6／6／0         | 6／6／0         |
| `r03-confirm-utterance-evidence.integration.test.ts` | ② #3818，⑤ #3966 更新回撥前置          | 11／14／87                 | 98         | 第 3 列   | 72／72／0       | 98／98／0       |
| `r03-geo-call-budget.integration.test.ts`            | ⑨ 的 DEV-2 #3931，⑧ 的 Google provider | 8／1／2                    | 10         | 第 4 列   | 10／10／0       | 10／10／0       |
| `r03-history-order-auth.integration.test.ts`         | ④ #3886、② #3818                       | 9／0／0                    | 9          | 第 5 列   | 9／9／0         | 9／9／0         |
| `r03-natural-recording-consent.integration.test.ts`  | ⑥ 的 DEV #3964，另見 DEV-2 #3973       | 11／1／5                   | 16         | 第 6 列   | 無此檔          | 16／16／0       |
| `r03-pr3667-reland.integration.test.ts`              | ⑪ #3816，治理與 RAG                    | 2／0／0                    | 2          | 第 7 列   | 2／2／0         | 2／2／0         |
| `r03-qualification.integration.test.ts`              | ③ #3804、② #3818                       | 14／1／2                   | 16         | 第 8 列   | 16／16／0       | 16／16／0       |
| `r03-sms-booking-result.integration.test.ts`         | 另列 SMS #3771                         | 3／0／0                    | 3          | 第 9 列   | 3／3／0         | 3／3／0         |
| `w7-r03-handoff-pending-proof.integration.test.ts`   | W7 待轉接證據 #3834，關聯①             | 4／1／12                   | 16         | 第 10 列  | 16／16／0       | 16／16／0       |
| `w7-r03-handoff-recovery.integration.test.ts`        | W7 轉接復原 #3820，關聯②⑤⑮             | 13／0／0                   | 13         | 第 11 列  | 13／13／0       | 13／13／0       |
| `w7-r03-journey-geo.integration.test.ts`             | W7 旅程地理 #3817，關聯②③④⑦⑬           | 25／0／0                   | 25         | 第 12 列  | 25／25／0       | 25／25／0       |
| `dbqa-v0147.integration.test.ts`                     | VCS-DBQA-001 #3688、② #3818            | 5／0／0                    | 5          | 獨立      | 5／5／0         | 5／5／0         |
| **R03 合計**                                         | **12 檔**                              | **107／20／116**           | **223**    | **12 列** | **172／172／0** | **223／223／0** |

- SMS 來自 `VOICE-R03-SMS-BOOKING-RESULT-DELIVERY-20261211`，母卡另列 `prerequisite_merge_evidence`。#3771 的 `0a90f52c8d3a04ae22b9c7278c99cef3500796e5` 是 A、B 祖先，最終仍要驗三案。先前 run `48754175629` 的 SMS 三案通過時 TX 失敗。此檔模擬 Twilio HTTP，真實收件另驗。
- W7 三檔依序為 `VOICE-W7-HANDOFF-PENDING-PROOF-20261212`、`VOICE-W7-HANDOFF-RECOVERY-PG-20261212`、`VOICE-W7-JOURNEY-GEO-PG-20261212`。它們提供 PG 元件證據，仍待真實電信、席位、provider 與完整旅程驗收。關聯前置只指出覆蓋交集。SMS 與這三卡均不增加 §3 的分母。
- DBQA 由 workflow 單獨指定，不產生 `expected-files.txt`。使用 DBQA artifact 內的 `postgres-results.json`，按五個 VA ID 逐項核對。suite 名中的 F2 是歷史名稱，執行版本以 checkout 為準。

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

## 4. 驗證結果與母卡接回位置

| 核對項             | 原依據與本次結果                                                                           | 方法及本輪限制                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 原件、歷史版本     | §1 與附錄保留 A 原稿。#3818 的兩個 head、試合併、實際合併分列                              | `git show -s --format='%H %T %P'`、`cmp`、`sha256sum` 退出 0                                                                                    |
| 漏列檔案、參數分支 | §2、§5 從 A 的 9 檔補到 B 的 12 檔。DBQA 另計                                              | §2 Git 樹清單與 B 的 Bash glob 用 `diff -u` 比對退出 0。Node 22 靜態讀取六版語法樹退出 0，沒有載入測試模組                                      |
| 實跑證據           | 原稿未確認 M。§2 的四份 ZIP 下載雜湊符合 Actions metadata，§5 逐名配對 M 177 筆及 B 228 筆 | `gh api` 讀取 run 的 jobs、artifacts、`actions/jobs/{job_id}/logs` 及 `actions/artifacts/{artifact_id}/zip`，解壓與比對退出 0。尚無最終 F4 報告 |
| 合併與產品差異     | §3 由 8 筆祖先、296 檔更新至 10 筆、336 檔                                                 | §3 的 Git 檢查依表列結果，三組 diff 退出 0。尚缺第 6、7、9、10、15 項                                                                           |
| 文件與審查         | 本卡僅修改此文件，產品缺陷的修前／修後實測不適用本卡                                       | `git diff --check`、Prettier 3.8.2 `--check` 退出 0。候選 SHA 與最終檢查結果見本卡 handoff。待 Claude 獨審、同候選 CI 與正常合併                |

**回覆稿引用修正。** [#4017 的 Canonical consistency](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49488390163/job/152348698747) 在 `5345b7f8de1c3c601fd144dd43169dec319de062` 報告一項 `cited-paths`。本節和附錄都以本地路徑引用尚未合併的回覆稿，檢查也會讀取程式碼區塊。以 `python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD` 在舊版重現，退出 1。修正提交 `d0be7f5a8d1a736fadf6855bf1756d026097d964` 將兩處連至 #3743 的固定版本，同一命令退出 0，零項缺失。以 `git show` 確認回覆稿第 7 行為 §1。用 Node 22、Marked 18.0.5 和 parse5 8.0.1 取附錄 `pre` 的文字逐位元組比對，4,235 位元組與 §1 原件完全一致，退出 0。

母卡 `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211` 接回時依序處理下列事項。

1. 依[候選選取規則](../voice-customer-service-release-candidate.md)核對最終 dev 完整 SHA、同版審查和 CI。重查全部合併祖先與 SMS，重建 §3 完整 `--name-status` 清單，記錄 F3 失效範圍。不得固定沿用 12 檔或 223 案。
2. 按 §2、§5 重算各卡應有檔案與案例。對每檔記錄最終 checkout、run、job、artifact、清單列、案名、實跑、通過、失敗及略過數。缺件、版本不符、少案、失敗或略過均停止凍結，回報具體缺口。另核對 `VCS-DBQA-001` 原獨審紀錄（看板 `next` 記 Claude 於 2026-12-09 05:58:51 UTC 核准，[F2 五案對照](../voice-customer-service-dbqa-evidence-f2-20261209.md)），原核准僅供追溯。
3. 從既有 deploy-dev 取同版部署證據。若取後續版本，先以 `git diff --exit-code "$final" "$deployed" -- apps packages infra` 驗證零差異。記錄 API、voice-media-worker revision、native 旗標和 `VOICE_BOOKING_RESULT_DELIVERY`，再更新候選 manifest 和 [readiness](../voice-customer-service-current-readiness.md)。
4. B 尚未收錄 [R03-RESP-02 回覆稿 §1](https://github.com/ajoe734/drts-fleet-platform/blob/8b3531d5a9f1e4de8ea3aedf9b7da138f4784436/docs/04-uat/voice-llm-verification-response-r03-20261210.md#L7)。查詢時 [#3743](https://github.com/ajoe734/drts-fleet-platform/pull/3743) 仍開啟，連結指向該 PR 的 head `8b3531d5a9f1e4de8ea3aedf9b7da138f4784436`。先確認該 PR 合併與落點，再從合併版續寫 R03-RESP-02 §1，逐項填入 PR、merge SHA、同一觸發情境的修前／修後結果及未驗範圍。仍未合併時由母卡報 Supervisor 協調，保留複驗者欄位。本卡未改回覆、母卡或其他候選，未部署、未對外留言。

## 5. 逐案核對

以 B 的 TypeScript 5.9.3 語法樹讀出每個 `it` 與 `it.each`，展開陣列、物件、匯入常數和 `flatMap`。以 Vitest 4.1.4 的 `format` 和 `objDisplay` 還原 `%s`、`%i`、`%j` 及欄位插值。案例內的迴圈、斷言數或多個 VA 編號不另計。M 以其自己的 Git 樹獨立展開後再比對。

每表的 `L行[列]` 指 B 宣告起始行和從 1 起算的參數列。單一 `it` 的輸入欄記「—」。每個 `fullName` 由表前的 suite 名、單一空格及表內 `title` 組成。最後一欄列出在 §2 哪些 checkout 的 `assertionResults` 中逐名查到一次且狀態為 `passed`。只列 B 表示 M 當時尚無該案，未計為略過。

<details>
<summary>01 · r03-callback-recipient.integration.test.ts（9 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/r03-callback-recipient.integration.test.ts) 的 suite 為 `R03 F08 callback recipient on PostgreSQL`。

第 135 行依序傳入情境、priorConsent 及 phoneA。為保護個資，以 `originalPhone` 代表原常數，`sameMaskPhone` 代表同遮罩的另一個測試號碼。

| 宣告行與列 | it.each 參數                                                        | assertionResults[].title                                                              | 已查 passed |
| ---------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ----------- |
| `L135[1]`  | `["first callback without existing consent",false,"originalPhone"]` | `first callback without existing consent seals B with this confirmation exactly once` | B           |
| `L135[2]`  | `["switch from previously consented A to B",true,"originalPhone"]`  | `switch from previously consented A to B seals B with this confirmation exactly once` | B           |
| `L135[3]`  | `["switch from A to B with the same mask",true,"sameMaskPhone"]`    | `switch from A to B with the same mask seals B with this confirmation exactly once`   | B           |
| `L221`     | —                                                                   | `rolls back the new revision and consent when an active callback blocks insertion`    | B           |
| `L263[1]`  | `"contact revision"`                                                | `refuses a post-readback change to contact revision without consuming consent`        | B           |
| `L263[2]`  | `"grant revocation"`                                                | `refuses a post-readback change to grant revocation without consuming consent`        | B           |
| `L263[3]`  | `"grant purpose"`                                                   | `refuses a post-readback change to grant purpose without consuming consent`           | B           |
| `L263[4]`  | `"grant role"`                                                      | `refuses a post-readback change to grant role without consuming consent`              | B           |
| `L263[5]`  | `"masked destination"`                                              | `refuses a post-readback change to masked destination without consuming consent`      | B           |

</details>

<details>
<summary>02 · r03-confirm-tx-dispatch.integration.test.ts（6 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/r03-confirm-tx-dispatch.integration.test.ts) 的 suite 為 `VOICE-R03-CONFIRM-TX-DISPATCH-20261210 real PostgreSQL acceptance`。

| 宣告行與列 | it.each 參數 | assertionResults[].title                                                                                                                                                               | 已查 passed |
| ---------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `L665`     | —            | `(a) create_booking confirm commits under a tight lock_timeout instead of waiting on its own lock across connections`                                                                  | M、B        |
| `L704`     | —            | `(c) create_booking writes a succeeded receipt and enqueues request_dispatch/notify_booking_result/publish_booking_audit in the same commit`                                           | M、B        |
| `L770`     | —            | `(b) a fault after the call_resource_link insert rolls back the whole attempt -- no orphan order/link/receipt, confirmation stays awaiting_answer, and the retry commits exactly once` | M、B        |
| `L827`     | —            | `(b) a fault on the outer COMMIT rolls back the whole attempt the same way`                                                                                                            | M、B        |
| `L876`     | —            | `(d) a link fault after change_booking updates the order rolls back DB and synchronous projections to v1; retry publishes v2`                                                          | M、B        |
| `L981`     | —            | `(d)/(e) change_booking and cancel_booking commit their intent/link atomically with the mutation; a stale confirmed version is rejected instead of crashing`                           | M、B        |

</details>

<details>
<summary>03 · r03-confirm-utterance-evidence.integration.test.ts（98 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/r03-confirm-utterance-evidence.integration.test.ts) 的 suite 為 `R03 trusted caller evidence (real PostgreSQL)`。

第 1104、1117、1153 行取自 [bridge-fixture.ts](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture.ts#L96-L206)。`threePathCases` 有 6 列，`cancellingEchoCases` 將各列與 4 個 `cancellingReturns` 配對，`longReflectionCases` 有 6 列。第 1534 行將 3 種 trigger 各配上 2 個鎖定目標。第 646 行的字串 "0"、"1" 在標題裡不帶引號。

| 宣告行與列  | it.each 參數                                                               | assertionResults[].title                                                                                                                                 | 已查 passed |
| ----------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `L409[1]`   | `false`                                                                    | `rejects stale pre-readback speech without consuming, then accepts real post-readback speech at inputEpoch=0 (provider transcript=false)`                | M、B        |
| `L409[2]`   | `true`                                                                     | `rejects stale pre-readback speech without consuming, then accepts real post-readback speech at inputEpoch=0 (provider transcript=true)`                 | M、B        |
| `L436[1]`   | `"before"`                                                                 | `rejects uncorrelated provider/echo input (before), then accepts local caller`                                                                           | M、B        |
| `L436[2]`   | `"during"`                                                                 | `rejects uncorrelated provider/echo input (during), then accepts local caller`                                                                           | M、B        |
| `L436[3]`   | `"after"`                                                                  | `rejects uncorrelated provider/echo input (after), then accepts local caller`                                                                            | M、B        |
| `L436[4]`   | `"transcript-only"`                                                        | `rejects uncorrelated provider/echo input (transcript-only), then accepts local caller`                                                                  | M、B        |
| `L473`      | —                                                                          | `rejects the old answer after an unrelated post-readback onset and dispatches only the fresh answer`                                                     | M、B        |
| `L513[1]`   | `"across playback"`                                                        | `rejects a truncated utterance (across playback) and dispatches only the next complete answer`                                                           | M、B        |
| `L513[2]`   | `"echo"`                                                                   | `rejects a truncated utterance (echo) and dispatches only the next complete answer`                                                                      | M、B        |
| `L513[3]`   | `"indeterminate"`                                                          | `rejects a truncated utterance (indeterminate) and dispatches only the next complete answer`                                                             | M、B        |
| `L545[1]`   | `{"gain":0.45,"frames":1,"samples":320}`                                   | `rejects reflected TTS (gain 0.45, 1 frames) without consuming, then accepts a distinct caller`                                                          | M、B        |
| `L545[2]`   | `{"gain":0.7,"frames":1,"samples":320}`                                    | `rejects reflected TTS (gain 0.7, 1 frames) without consuming, then accepts a distinct caller`                                                           | M、B        |
| `L545[3]`   | `{"gain":0.7,"frames":10,"samples":1920}`                                  | `rejects reflected TTS (gain 0.7, 10 frames) without consuming, then accepts a distinct caller`                                                          | M、B        |
| `L572`      | —                                                                          | `rejects PBX feedback of system speech sent after arming and dispatches only the next caller answer`                                                     | M、B        |
| `L586`      | —                                                                          | `rejects PBX feedback of system speech sent immediately before presentation`                                                                             | M、B        |
| `L600`      | —                                                                          | `rejects the previous rendering after replaying the same proposal with a new waveform`                                                                   | M、B        |
| `L646[1]`   | `undefined`                                                                | `rejects legacy/invalid arming epoch undefined and recovers by replaying for new evidence`                                                               | M、B        |
| `L646[2]`   | `null`                                                                     | `rejects legacy/invalid arming epoch null and recovers by replaying for new evidence`                                                                    | M、B        |
| `L646[3]`   | `-1`                                                                       | `rejects legacy/invalid arming epoch -1 and recovers by replaying for new evidence`                                                                      | M、B        |
| `L646[4]`   | `0.5`                                                                      | `rejects legacy/invalid arming epoch 0.5 and recovers by replaying for new evidence`                                                                     | M、B        |
| `L646[5]`   | `"0"`                                                                      | `rejects legacy/invalid arming epoch 0 and recovers by replaying for new evidence`                                                                       | M、B        |
| `L646[6]`   | `"1"`                                                                      | `rejects legacy/invalid arming epoch 1 and recovers by replaying for new evidence`                                                                       | M、B        |
| `L646[7]`   | `"invalid"`                                                                | `rejects legacy/invalid arming epoch invalid and recovers by replaying for new evidence`                                                                 | M、B        |
| `L690[1]`   | `"absent"`                                                                 | `fails closed for absent evidence without consuming; fresh worker evidence succeeds`                                                                     | M、B        |
| `L690[2]`   | `"invalid"`                                                                | `fails closed for invalid evidence without consuming; fresh worker evidence succeeds`                                                                    | M、B        |
| `L690[3]`   | `"wrong-call"`                                                             | `fails closed for wrong-call evidence without consuming; fresh worker evidence succeeds`                                                                 | M、B        |
| `L690[4]`   | `"wrong-confirmation"`                                                     | `fails closed for wrong-confirmation evidence without consuming; fresh worker evidence succeeds`                                                         | M、B        |
| `L690[5]`   | `"old-seq"`                                                                | `fails closed for old-seq evidence without consuming; fresh worker evidence succeeds`                                                                    | M、B        |
| `L690[6]`   | `"wrong-generation"`                                                       | `fails closed for wrong-generation evidence without consuming; fresh worker evidence succeeds`                                                           | M、B        |
| `L690[7]`   | `"echo"`                                                                   | `fails closed for echo evidence without consuming; fresh worker evidence succeeds`                                                                       | M、B        |
| `L690[8]`   | `"no-request"`                                                             | `fails closed for no-request evidence without consuming; fresh worker evidence succeeds`                                                                 | M、B        |
| `L690[9]`   | `"other-response"`                                                         | `fails closed for other-response evidence without consuming; fresh worker evidence succeeds`                                                             | M、B        |
| `L690[10]`  | `"other-call"`                                                             | `fails closed for other-call evidence without consuming; fresh worker evidence succeeds`                                                                 | M、B        |
| `L690[11]`  | `"multiple-refs"`                                                          | `fails closed for multiple-refs evidence without consuming; fresh worker evidence succeeds`                                                              | M、B        |
| `L690[12]`  | `"unbound-ref"`                                                            | `fails closed for unbound-ref evidence without consuming; fresh worker evidence succeeds`                                                                | M、B        |
| `L690[13]`  | `"future-epoch"`                                                           | `fails closed for future-epoch evidence without consuming; fresh worker evidence succeeds`                                                               | M、B        |
| `L743`      | —                                                                          | `rejects evidence replayed from a previous proposal and accepts a new local onset`                                                                       | M、B        |
| `L778`      | —                                                                          | `mid-readback caller correction cancels playback; old confirmation cannot consume; replay recovers`                                                      | M、B        |
| `L826[1]`   | `"onset"`                                                                  | `revokes in-flight confirmation before API acceptance on onset with zero DB mutations, then executes fresh answer once`                                  | M、B        |
| `L826[2]`   | `"provider onset"`                                                         | `revokes in-flight confirmation before API acceptance on provider onset with zero DB mutations, then executes fresh answer once`                         | M、B        |
| `L826[3]`   | `"ended"`                                                                  | `revokes in-flight confirmation before API acceptance on ended with zero DB mutations, then executes fresh answer once`                                  | M、B        |
| `L826[4]`   | `"replay"`                                                                 | `revokes in-flight confirmation before API acceptance on replay with zero DB mutations, then executes fresh answer once`                                 | M、B        |
| `L826[5]`   | `"request_handoff"`                                                        | `revokes in-flight confirmation before API acceptance on request_handoff with zero DB mutations, then executes fresh answer once`                        | M、B        |
| `L826[6]`   | `"unrelated confirm"`                                                      | `revokes in-flight confirmation before API acceptance on unrelated confirm with zero DB mutations, then executes fresh answer once`                      | M、B        |
| `L984`      | —                                                                          | `preserves durable PG receipt when HTTP aborts after API commit without rolling back`                                                                    | M、B        |
| `L1022[1]`  | `0.85`                                                                     | `rejects 40-sample (5ms) Mandarin WAV reflection at gain 0.85 without consuming or creating callbacks, then accepts fresh caller once`                   | M、B        |
| `L1022[2]`  | `1`                                                                        | `rejects 40-sample (5ms) Mandarin WAV reflection at gain 1 without consuming or creating callbacks, then accepts fresh caller once`                      | M、B        |
| `L1062[1]`  | `[2945,40,1]`                                                              | `rejects single-packet Mandarin WAV reflection at j=2945 delay=40 gain=1 without consuming or creating callbacks, then accepts fresh caller once`        | M、B        |
| `L1062[2]`  | `[3360,96,0.85]`                                                           | `rejects single-packet Mandarin WAV reflection at j=3360 delay=96 gain=0.85 without consuming or creating callbacks, then accepts fresh caller once`     | M、B        |
| `L1062[3]`  | `[3200,80,-1]`                                                             | `rejects single-packet Mandarin WAV reflection at j=3200 delay=80 gain=-1 without consuming or creating callbacks, then accepts fresh caller once`       | M、B        |
| `L1104[1]`  | `["wav",4800,4800]`                                                        | `rejects only three-path TTS via wav (4800 samples in 4800) with zero requests or effects before fresh speech`                                           | M、B        |
| `L1104[2]`  | `["native",4800,4800]`                                                     | `rejects only three-path TTS via native (4800 samples in 4800) with zero requests or effects before fresh speech`                                        | M、B        |
| `L1104[3]`  | `["wav",4800,64000]`                                                       | `rejects only three-path TTS via wav (4800 samples in 64000) with zero requests or effects before fresh speech`                                          | M、B        |
| `L1104[4]`  | `["native",4800,64000]`                                                    | `rejects only three-path TTS via native (4800 samples in 64000) with zero requests or effects before fresh speech`                                       | M、B        |
| `L1104[5]`  | `["wav",52000,64000]`                                                      | `rejects only three-path TTS via wav (52000 samples in 64000) with zero requests or effects before fresh speech`                                         | M、B        |
| `L1104[6]`  | `["native",52000,64000]`                                                   | `rejects only three-path TTS via native (52000 samples in 64000) with zero requests or effects before fresh speech`                                      | M、B        |
| `L1117[1]`  | `["wav",4800,4800,{"start":4160,"packets":1,"first":12,"second":48}]`      | `rejects cancelling three-path TTS via wav (4800 samples in 4800) with {"start":4160,"packets":1,"first":12,"second":48} before fresh speech`            | B           |
| `L1117[2]`  | `["wav",4800,4800,{"start":4160,"packets":2,"first":12,"second":48}]`      | `rejects cancelling three-path TTS via wav (4800 samples in 4800) with {"start":4160,"packets":2,"first":12,"second":48} before fresh speech`            | B           |
| `L1117[3]`  | `["wav",4800,4800,{"start":3840,"packets":4,"first":12,"second":48}]`      | `rejects cancelling three-path TTS via wav (4800 samples in 4800) with {"start":3840,"packets":4,"first":12,"second":48} before fresh speech`            | B           |
| `L1117[4]`  | `["wav",4800,4800,{"start":2702,"packets":1,"first":69,"second":97}]`      | `rejects cancelling three-path TTS via wav (4800 samples in 4800) with {"start":2702,"packets":1,"first":69,"second":97} before fresh speech`            | B           |
| `L1117[5]`  | `["native",4800,4800,{"start":4160,"packets":1,"first":12,"second":48}]`   | `rejects cancelling three-path TTS via native (4800 samples in 4800) with {"start":4160,"packets":1,"first":12,"second":48} before fresh speech`         | B           |
| `L1117[6]`  | `["native",4800,4800,{"start":4160,"packets":2,"first":12,"second":48}]`   | `rejects cancelling three-path TTS via native (4800 samples in 4800) with {"start":4160,"packets":2,"first":12,"second":48} before fresh speech`         | B           |
| `L1117[7]`  | `["native",4800,4800,{"start":3840,"packets":4,"first":12,"second":48}]`   | `rejects cancelling three-path TTS via native (4800 samples in 4800) with {"start":3840,"packets":4,"first":12,"second":48} before fresh speech`         | B           |
| `L1117[8]`  | `["native",4800,4800,{"start":2702,"packets":1,"first":69,"second":97}]`   | `rejects cancelling three-path TTS via native (4800 samples in 4800) with {"start":2702,"packets":1,"first":69,"second":97} before fresh speech`         | B           |
| `L1117[9]`  | `["wav",4800,64000,{"start":4160,"packets":1,"first":12,"second":48}]`     | `rejects cancelling three-path TTS via wav (4800 samples in 64000) with {"start":4160,"packets":1,"first":12,"second":48} before fresh speech`           | B           |
| `L1117[10]` | `["wav",4800,64000,{"start":4160,"packets":2,"first":12,"second":48}]`     | `rejects cancelling three-path TTS via wav (4800 samples in 64000) with {"start":4160,"packets":2,"first":12,"second":48} before fresh speech`           | B           |
| `L1117[11]` | `["wav",4800,64000,{"start":3840,"packets":4,"first":12,"second":48}]`     | `rejects cancelling three-path TTS via wav (4800 samples in 64000) with {"start":3840,"packets":4,"first":12,"second":48} before fresh speech`           | B           |
| `L1117[12]` | `["wav",4800,64000,{"start":2702,"packets":1,"first":69,"second":97}]`     | `rejects cancelling three-path TTS via wav (4800 samples in 64000) with {"start":2702,"packets":1,"first":69,"second":97} before fresh speech`           | B           |
| `L1117[13]` | `["native",4800,64000,{"start":4160,"packets":1,"first":12,"second":48}]`  | `rejects cancelling three-path TTS via native (4800 samples in 64000) with {"start":4160,"packets":1,"first":12,"second":48} before fresh speech`        | B           |
| `L1117[14]` | `["native",4800,64000,{"start":4160,"packets":2,"first":12,"second":48}]`  | `rejects cancelling three-path TTS via native (4800 samples in 64000) with {"start":4160,"packets":2,"first":12,"second":48} before fresh speech`        | B           |
| `L1117[15]` | `["native",4800,64000,{"start":3840,"packets":4,"first":12,"second":48}]`  | `rejects cancelling three-path TTS via native (4800 samples in 64000) with {"start":3840,"packets":4,"first":12,"second":48} before fresh speech`        | B           |
| `L1117[16]` | `["native",4800,64000,{"start":2702,"packets":1,"first":69,"second":97}]`  | `rejects cancelling three-path TTS via native (4800 samples in 64000) with {"start":2702,"packets":1,"first":69,"second":97} before fresh speech`        | B           |
| `L1117[17]` | `["wav",52000,64000,{"start":4160,"packets":1,"first":12,"second":48}]`    | `rejects cancelling three-path TTS via wav (52000 samples in 64000) with {"start":4160,"packets":1,"first":12,"second":48} before fresh speech`          | B           |
| `L1117[18]` | `["wav",52000,64000,{"start":4160,"packets":2,"first":12,"second":48}]`    | `rejects cancelling three-path TTS via wav (52000 samples in 64000) with {"start":4160,"packets":2,"first":12,"second":48} before fresh speech`          | B           |
| `L1117[19]` | `["wav",52000,64000,{"start":3840,"packets":4,"first":12,"second":48}]`    | `rejects cancelling three-path TTS via wav (52000 samples in 64000) with {"start":3840,"packets":4,"first":12,"second":48} before fresh speech`          | B           |
| `L1117[20]` | `["wav",52000,64000,{"start":2702,"packets":1,"first":69,"second":97}]`    | `rejects cancelling three-path TTS via wav (52000 samples in 64000) with {"start":2702,"packets":1,"first":69,"second":97} before fresh speech`          | B           |
| `L1117[21]` | `["native",52000,64000,{"start":4160,"packets":1,"first":12,"second":48}]` | `rejects cancelling three-path TTS via native (52000 samples in 64000) with {"start":4160,"packets":1,"first":12,"second":48} before fresh speech`       | B           |
| `L1117[22]` | `["native",52000,64000,{"start":4160,"packets":2,"first":12,"second":48}]` | `rejects cancelling three-path TTS via native (52000 samples in 64000) with {"start":4160,"packets":2,"first":12,"second":48} before fresh speech`       | B           |
| `L1117[23]` | `["native",52000,64000,{"start":3840,"packets":4,"first":12,"second":48}]` | `rejects cancelling three-path TTS via native (52000 samples in 64000) with {"start":3840,"packets":4,"first":12,"second":48} before fresh speech`       | B           |
| `L1117[24]` | `["native",52000,64000,{"start":2702,"packets":1,"first":69,"second":97}]` | `rejects cancelling three-path TTS via native (52000 samples in 64000) with {"start":2702,"packets":1,"first":69,"second":97} before fresh speech`       | B           |
| `L1130[1]`  | `"wav"`                                                                    | `rejects reflected speech after a repeated 52000-sample wav readback and accepts one fresh short answer`                                                 | B           |
| `L1130[2]`  | `"native"`                                                                 | `rejects reflected speech after a repeated 52000-sample native readback and accepts one fresh short answer`                                              | B           |
| `L1153[1]`  | `[2945,40,1,4800]`                                                         | `rejects a reflected packet after an 8s readback at j=2945 delay=40 gain=1 samples=4800, then creates exactly one callback for fresh speech`             | M、B        |
| `L1153[2]`  | `[3360,96,0.85,4800]`                                                      | `rejects a reflected packet after an 8s readback at j=3360 delay=96 gain=0.85 samples=4800, then creates exactly one callback for fresh speech`          | M、B        |
| `L1153[3]`  | `[3200,80,-1,4800]`                                                        | `rejects a reflected packet after an 8s readback at j=3200 delay=80 gain=-1 samples=4800, then creates exactly one callback for fresh speech`            | M、B        |
| `L1153[4]`  | `[2945,40,1,52000]`                                                        | `rejects a reflected packet after an 8s readback at j=2945 delay=40 gain=1 samples=52000, then creates exactly one callback for fresh speech`            | M、B        |
| `L1153[5]`  | `[3360,96,0.85,52000]`                                                     | `rejects a reflected packet after an 8s readback at j=3360 delay=96 gain=0.85 samples=52000, then creates exactly one callback for fresh speech`         | M、B        |
| `L1153[6]`  | `[3200,80,-1,52000]`                                                       | `rejects a reflected packet after an 8s readback at j=3200 delay=80 gain=-1 samples=52000, then creates exactly one callback for fresh speech`           | M、B        |
| `L1391`     | —                                                                          | `completes normally through VoiceBookingController despite post-body req close (complete=true) and cleans up listeners in PG`                            | M、B        |
| `L1412`     | —                                                                          | `revokes in-flight confirmation through VoiceBookingController when fetch delivers after new speech onset in PG, then executes fresh answer once`        | M、B        |
| `L1493`     | —                                                                          | `rechecks the active confirmation after a competing writer invalidates the locked row without any HTTP abort`                                            | M、B        |
| `L1534[1]`  | `["onset","session"]`                                                      | `revokes confirmation blocked on real PG SELECT ... FOR UPDATE when onset disconnects HTTP lifecycle, with zero mutations (voice.session)`               | M、B        |
| `L1534[2]`  | `["onset","confirmation"]`                                                 | `revokes confirmation blocked on real PG SELECT ... FOR UPDATE when onset disconnects HTTP lifecycle, with zero mutations (voice.confirmation)`          | M、B        |
| `L1534[3]`  | `["provider_onset","session"]`                                             | `revokes confirmation blocked on real PG SELECT ... FOR UPDATE when provider_onset disconnects HTTP lifecycle, with zero mutations (voice.session)`      | M、B        |
| `L1534[4]`  | `["provider_onset","confirmation"]`                                        | `revokes confirmation blocked on real PG SELECT ... FOR UPDATE when provider_onset disconnects HTTP lifecycle, with zero mutations (voice.confirmation)` | M、B        |
| `L1534[5]`  | `["ended","session"]`                                                      | `revokes confirmation blocked on real PG SELECT ... FOR UPDATE when ended disconnects HTTP lifecycle, with zero mutations (voice.session)`               | M、B        |
| `L1534[6]`  | `["ended","confirmation"]`                                                 | `revokes confirmation blocked on real PG SELECT ... FOR UPDATE when ended disconnects HTTP lifecycle, with zero mutations (voice.confirmation)`          | M、B        |
| `L1669`     | —                                                                          | `preserves durable PG receipt through VoiceBookingController when HTTP disconnects after API commit, and replays idempotently`                           | M、B        |

</details>

<details>
<summary>04 · r03-geo-call-budget.integration.test.ts（10 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/r03-geo-call-budget.integration.test.ts) 的 suite 為 `R03 Google Destinations per phone call (PostgreSQL)`。

| 宣告行與列 | it.each 參數 | assertionResults[].title                                                                                               | 已查 passed |
| ---------- | ------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------- |
| `L239`     | —            | `preserves a V0147 close after the terminal session is cleaned up`                                                     | M、B        |
| `L249`     | —            | `serializes partial grants across connections and sibling sessions without charging a different call on the same line` | M、B        |
| `L270`     | —            | `fails closed on a busy call without blocking another call or leaving a late charge`                                   | M、B        |
| `L287`     | —            | `survives reconnect, a new lease, reverse-link replacement and a higher worker limit`                                  | M、B        |
| `L309`     | —            | `rechecks scope, line, route, owner and the CRM association inside the reservation`                                    | M、B        |
| `L364`     | —            | `seals the call on the real session close even while the CRM snapshot and sibling stay active`                         | M、B        |
| `L377`     | —            | `keeps the terminal fence after an ended session is purged and replaced`                                               | M、B        |
| `L395[1]`  | `"closed"`   | `seals CRM closed despite a late active snapshot`                                                                      | M、B        |
| `L395[2]`  | `"endedAt"`  | `seals CRM endedAt despite a late active snapshot`                                                                     | M、B        |
| `L418`     | —            | `retains geocodes and charges failed Destinations across reconstructed providers and real DB failures`                 | M、B        |

</details>

<details>
<summary>05 · r03-history-order-auth.integration.test.ts（9 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts) 的 suite 為 `VOICE-R03-HISTORY-ORDER-AUTH-20261210 real PostgreSQL acceptance`。

| 宣告行與列 | it.each 參數 | assertionResults[].title                                                                                                                                                        | 已查 passed |
| ---------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `L727`     | —            | `authorizes historical orders after booking_access OTP on a new session (list_bookings, get_booking, prepare_booking_cancellation) across local/E.164/prepareVoiceOrder shapes` | M、B        |
| `L836`     | —            | `enforces booker vs passenger ownership and per-role grants in PostgreSQL`                                                                                                      | M、B        |
| `L1016`    | —            | `rejects other phone, other brand, other tenant, and callback_contact grants`                                                                                                   | M、B        |
| `L1216`    | —            | `enforces 90-day lookback window and 20-order limit in PostgreSQL`                                                                                                              | M、B        |
| `L1264`    | —            | `isolates same-brand default vs named operating units before SQL LIMIT in PostgreSQL (Finding 1)`                                                                               | M、B        |
| `L1480`    | —            | `isolates grants per subject and purpose, preserves same-call links, and rejects access after grant revocation or expiry in PostgreSQL (Finding 2)`                             | M、B        |
| `L1735`    | —            | `revalidates historical order grant inside confirmation commit tx in PostgreSQL, preserving same-call orders and accepted replays (Codex2 Re-review #1)`                        | M、B        |
| `L2003`    | —            | `isolates grant_bound_operation links from same-call links after grant revocation and expiry in PostgreSQL (Codex2 Re-review #2)`                                               | M、B        |
| `L2222`    | —            | `blocks completing active-started non-callback OTP after entering handoff_wait while allowing callback_contact in PostgreSQL (Codex2 Re-review #3)`                             | M、B        |

</details>

<details>
<summary>06 · r03-natural-recording-consent.integration.test.ts（16 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/r03-natural-recording-consent.integration.test.ts) 的 suite 為 `R03 PBX recording consent (PostgreSQL)`。

第 517 行的 type 以 [voice-evidence.service.ts 中的常數名](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/apps/api/src/modules/voice-booking/voice-evidence.service.ts#L43-L44) 表示。最後一列保留完整 reason 與 Vitest 實際輸出的單引號和省略號。

| 宣告行與列 | it.each 參數                                                                                                                                                      | assertionResults[].title                                                                      | 已查 passed |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------- |
| `L473`     | —                                                                                                                                                                 | `issues scoped recording authority for the first valid carrier DTMF after completed playback` | B           |
| `L492`     | —                                                                                                                                                                 | `does not let a second answer override a DTMF refusal on the same notice`                     | B           |
| `L517[1]`  | `{"reason":"incomplete playback","type":"PBX_RECORDING_NOTICE","invalid":{"outcome":"interrupted"}}`                                                              | `withholds DTMF authority for 'incomplete playback'`                                          | B           |
| `L517[2]`  | `{"reason":"unapproved notice audio","type":"PBX_RECORDING_NOTICE","invalid":{"audioSha256":"0000000000000000000000000000000000000000000000000000000000000000"}}` | `withholds DTMF authority for 'unapproved notice audio'`                                      | B           |
| `L517[3]`  | `{"reason":"no matching notice","type":"PBX_RECORDING_CONSENT","invalid":{"noticeSourceEventId":"asterisk-recording-notice:missing"}}`                            | `withholds DTMF authority for 'no matching notice'`                                           | B           |
| `L517[4]`  | `{"reason":"replayed input","type":"PBX_RECORDING_CONSENT","invalid":{"replay":true}}`                                                                            | `withholds DTMF authority for 'replayed input'`                                               | B           |
| `L517[5]`  | `{"reason":"a tone starting before playback finished","type":"PBX_RECORDING_CONSENT","invalid":{"durationMs":400}}`                                               | `withholds DTMF authority for 'a tone starting before playback finis…'`                       | B           |
| `L558`     | —                                                                                                                                                                 | `does not apply or grant across a missing control sequence`                                   | B           |
| `L575`     | —                                                                                                                                                                 | `cannot revive an earlier grant by replaying the same answer after clear`                     | B           |
| `L613`     | —                                                                                                                                                                 | `rejects the old capability and consent after control returns to AI on a new lease`           | B           |
| `L652`     | —                                                                                                                                                                 | `persists an affirmative speech_llm answer and reports the separate issuer decision`          | B           |
| `L675`     | —                                                                                                                                                                 | `preserves a speech_llm refusal against replay with a changed decision`                       | B           |
| `L691`     | —                                                                                                                                                                 | `denies speech_llm consent naming another admitted call's carrier leg`                        | B           |
| `L706`     | —                                                                                                                                                                 | `does not convert callback_contact speech permission into recording authority`                | B           |
| `L716`     | —                                                                                                                                                                 | `denies speech_llm authority if playback was interrupted`                                     | B           |
| `L729`     | —                                                                                                                                                                 | `rejects unfiltered speech in the recorder before appending a consent event`                  | B           |

</details>

<details>
<summary>07 · r03-pr3667-reland.integration.test.ts（2 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/r03-pr3667-reland.integration.test.ts) 的 suite 為 `VOICE-R03-PR3667-GOVERNANCE-RAG-RELAND-20261211 PostgreSQL integration`。

| 宣告行與列 | it.each 參數 | assertionResults[].title                                                                                      | 已查 passed |
| ---------- | ------------ | ------------------------------------------------------------------------------------------------------------- | ----------- |
| `L160`     | —            | `persists kill switches, line bindings, and immutable route profiles and enforces them in real PBX admission` | M、B        |
| `L242`     | —            | `enforces passenger knowledge four-eyes approval and colloquial alias retrieval on real V0145 tables`         | M、B        |

</details>

<details>
<summary>08 · r03-qualification.integration.test.ts（16 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/r03-qualification.integration.test.ts) 的 suite 為 `VOICE-R03-QUALIFICATION-REQUALIFY-20261210 real PostgreSQL acceptance`。

| 宣告行與列 | it.each 參數               | assertionResults[].title                                                                             | 已查 passed |
| ---------- | -------------------------- | ---------------------------------------------------------------------------------------------------- | ----------- |
| `L480`     | —                          | `multi-fleet authorization rejects at confirmation with no order or receipt`                         | M、B        |
| `L496`     | —                          | `scope version changed between prepare and confirm rejects stale qualification`                      | M、B        |
| `L509`     | —                          | `normal scope persists its current version, policy and durable dispatch work`                        | M、B        |
| `L530`     | —                          | `product preference cannot silently fall back to ordinary taxi`                                      | M、B        |
| `L541[1]`  | `{"active":false}`         | `rechecks the current product at confirmation: {"active":false}`                                     | M、B        |
| `L541[2]`  | `{"timing":"reservation"}` | `rechecks the current product at confirmation: {"timing":"reservation"}`                             | M、B        |
| `L556`     | —                          | `rechecks the runtime policy window at confirmation`                                                 | M、B        |
| `L572`     | —                          | `rejects location evidence that expires after prepare`                                               | M、B        |
| `L586`     | —                          | `on_demand to scheduled plus an out-of-area pickup rejects and preserves the original qualification` | M、B        |
| `L610`     | —                          | `valid schedule, time and passenger changes persist requalified snapshots`                           | M、B        |
| `L644`     | —                          | `wheelchair requirement is revalidated during change and does not mutate the order`                  | M、B        |
| `L656`     | —                          | `pickup_point_ref alone must belong to a live server pickup plan`                                    | M、B        |
| `L686`     | —                          | `missing commands fails confirmation without an orphan order or succeeded receipt`                   | M、B        |
| `L717`     | —                          | `rejects prepare_booking with LOCATION_AMBIGUOUS when the real resolve_location row is needs_input`  | M、B        |
| `L745`     | —                          | `rejects prepare_booking with LOCATION_AMBIGUOUS when the real resolve_location row is ineligible`   | M、B        |
| `L773`     | —                          | `accepts eligible locations for preparation but rejects the restricted station curb at confirmation` | M、B        |

</details>

<details>
<summary>09 · r03-sms-booking-result.integration.test.ts（3 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/r03-sms-booking-result.integration.test.ts) 的 suite 為 `VOICE-R03-SMS-BOOKING-RESULT-DELIVERY-20261211 real PostgreSQL acceptance`。

| 宣告行與列 | it.each 參數 | assertionResults[].title                                                                                                                                        | 已查 passed |
| ---------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `L308`     | —            | `delivers exactly one Twilio SMS for a succeeded scheduled booking, with no URL, the brand prefix and the pickup summary -- and does not resend once completed` | M、B        |
| `L371`     | —            | `fails closed with a queryable failed status and never calls Twilio when delivery is not configured`                                                            | M、B        |
| `L410`     | —            | `delivers a rejected-booking SMS with the error code and never looks up an order`                                                                               | M、B        |

</details>

<details>
<summary>10 · w7-r03-handoff-pending-proof.integration.test.ts（16 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/w7-r03-handoff-pending-proof.integration.test.ts) 的 suite 為 `waiting handoff with accepted booking proof on PostgreSQL`。

| 宣告行與列 | it.each 參數                               | assertionResults[].title                                                                | 已查 passed |
| ---------- | ------------------------------------------ | --------------------------------------------------------------------------------------- | ----------- |
| `L122`     | —                                          | `retires the dialogue prompt while a sealed booking completes once under human control` | M、B        |
| `L219[1]`  | `"missing proof"`                          | `invalidates an accepted ticket with missing proof`                                     | M、B        |
| `L219[2]`  | `"terminal receipt"`                       | `invalidates an accepted ticket with terminal receipt`                                  | M、B        |
| `L219[3]`  | `"receipt for another call"`               | `invalidates an accepted ticket with receipt for another call`                          | M、B        |
| `L219[4]`  | `"receipt for another intent"`             | `invalidates an accepted ticket with receipt for another intent`                        | M、B        |
| `L219[5]`  | `"receipt with mismatched payload"`        | `invalidates an accepted ticket with receipt with mismatched payload`                   | M、B        |
| `L219[6]`  | `"proof row for another confirmation"`     | `invalidates an accepted ticket with proof row for another confirmation`                | M、B        |
| `L219[7]`  | `"proof payload for another session"`      | `invalidates an accepted ticket with proof payload for another session`                 | M、B        |
| `L219[8]`  | `"proof payload for another confirmation"` | `invalidates an accepted ticket with proof payload for another confirmation`            | M、B        |
| `L219[9]`  | `"proof payload for another intent"`       | `invalidates an accepted ticket with proof payload for another intent`                  | M、B        |
| `L219[10]` | `"proof payload for another call"`         | `invalidates an accepted ticket with proof payload for another call`                    | M、B        |
| `L219[11]` | `"proof payload for another snapshot"`     | `invalidates an accepted ticket with proof payload for another snapshot`                | M、B        |
| `L219[12]` | `"confirmation without its checkpoint"`    | `invalidates an accepted ticket with confirmation without its checkpoint`               | M、B        |
| `L320`     | —                                          | `keeps an unsubmitted confirmation when another session write wins the CAS`             | M、B        |
| `L349`     | —                                          | `rolls back both writes and permits retry when commit fails`                            | M、B        |
| `L392`     | —                                          | `keeps substantive correction invalidation for a sealed ticket`                         | M、B        |

</details>

<details>
<summary>11 · w7-r03-handoff-recovery.integration.test.ts（13 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts) 的 suite 為 `VOICE-W7-HANDOFF-RECOVERY-PG-20261212 real PostgreSQL 13-case handoff & recovery suite`。

| 宣告行與列 | it.each 參數 | assertionResults[].title                                                                                                                                                                               | 已查 passed |
| ---------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `L133`     | —            | `VA-H01: request_handoff(customer_request) succeeds without identity verification, persists queued receipt, and stays idempotent`                                                                      | M、B        |
| `L229`     | —            | `VA-H02: request_handoff(assistant_judgment) persists handoff summary, dialogue snapshot assist draft, and preserves authoritative order receipt`                                                      | M、B        |
| `L346`     | —            | `VA-H04: handoff_wait permits read-only receipt/booking/handoff tools while blocking mutations with HANDOFF_WAIT_ACTIVE`                                                                               | M、B        |
| `L503`     | —            | `VA-H05: cancel_handoff withdraws claimed/ringing queue item without cancelling order, fences old attempt, and restores change_booking`                                                                | M、B        |
| `L689`     | —            | `VA-H06: concurrent claimSession and cancel_handoff vs beginTakeover enforce single winner under PG FOR UPDATE lock and never steal connecting owner`                                                  | M、B        |
| `L857`     | —            | `VA-H07: prepared bridge without media activation ack stays non-connected and records failure/retirement before recovery`                                                                              | M、B        |
| `L1010`    | —            | `VA-H08: warm handoff rebinds same attempt to new lease, gates connected on durable media activation ack, and keeps authoritative receipts`                                                            | M、B        |
| `L1167`    | —            | `VA-H09: after human takeover, late AI mutations are rejected/audited while pre-takeover accepted command converges without flipping owner back to AI`                                                 | M、B        |
| `L1330`    | —            | `VA-H10: callback in handoff_wait persists durable voice.callback_task for alternate & original ANI numbers and blocks scope escalation to historical bookings/refunds`                                | M、B        |
| `L1697`    | —            | `VA-H11: schedule_callback(replace_handoff_ref) vs beginTakeover never leaves both active/connecting handoff and scheduled replacement callback`                                                       | M、B        |
| `L1892`    | —            | `VA-H12: pending booking handoff and provider-outage system_recovery handoff preserve single pending receipt without fabricating assistant_judgment or duplicating orders`                             | M、B        |
| `L1998`    | —            | `VA-R06: provider reconnect restores authoritative snapshot & completed receipt on same voiceSessionId, rejects expired gen-1 proposal, and commits revalidated gen-2 work without duplicating Task 1` | M、B        |
| `L2326`    | —            | `VA-R09: caller hangup closes session and enqueues finalize_recording while durable accepted operation converges to terminal receipt and tracking work items`                                          | M、B        |

</details>

<details>
<summary>12 · w7-r03-journey-geo.integration.test.ts（25 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/w7-r03-journey-geo.integration.test.ts) 的 suite 為 `W7 journey/geo real PostgreSQL D1 components`。

| 宣告行與列 | it.each 參數 | assertionResults[].title                                                                                                                               | 已查 passed |
| ---------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `L304`     | —            | `VA-G03: clue remove/set persists, stale CAS is rejected and only that task's proposal invalidates`                                                    | M、B        |
| `L367`     | —            | `VA-G08: expired candidate revalidates stable identity after provider reorder and persists fresh location`                                             | M、B        |
| `L421`     | —            | `VA-G08: identity mismatch and expired resolved refs cannot overwrite a selected location`                                                             | M、B        |
| `L466`     | —            | `VA-G11: outbound/return, pickup/dropoff and cross-session candidates are isolated with zero overwrite`                                                | M、B        |
| `L514`     | —            | `VA-G09: identical roadside point persists taxi eligibility and autonomous denial separately`                                                          | M、B        |
| `L548`     | —            | `VA-C07 / VA-S03: strict model schema rejects forged authority; cross-session confirmation consumes nothing`                                           | M、B        |
| `L591`     | —            | `VA-C03 / VA-C04: correction invalidates old proposal; unfinished playback rejects with zero business writes`                                          | M、B        |
| `L615`     | —            | `VA-C08: presenting a second proposal invalidates only the previous active slot`                                                                       | M、B        |
| `L639`     | —            | `VA-C10: proposal expiry is persisted and cannot consume the awaiting slot`                                                                            | M、B        |
| `L665`     | —            | `VA-C11: mismatched confirmation purpose cannot consume booking slot`                                                                                  | M、B        |
| `L685`     | —            | `VA-S01 / VA-S05: callback-only, expired and revoked grants never authorize historical resources`                                                      | M、B        |
| `L740`     | —            | `VA-S05: changed control owner/lease blocks new confirmation without consuming prior state`                                                            | M、B        |
| `L964`     | —            | `VA-B09: real refund eligibility submits one review case with operation link and zero PSP refunds`                                                     | M、B        |
| `L1017`    | —            | `VA-B10: confirmed policy refund persists synthetic PSP receipt and one journal key across replay`                                                     | M、B        |
| `L1096`    | —            | `VA-B10: revoked refund grant and tightened commit policy reject with unchanged payment authorities`                                                   | M、B        |
| `L1142`    | —            | `VA-S04: real corpus SQL filters brand, effective window, approval and line/product/language`                                                          | M、B        |
| `L1225`    | —            | `VA-L08 / VA-B06 / VA-L09: repeated authorized reads reflect a new aggregate version without modifying orders or receipts`                             | M、B        |
| `L1282`    | —            | `VA-C01 / VA-B05: cancellation preview persists policy/fee proposal but changes no order, receipt or confirmation`                                     | M、B        |
| `L1330`    | —            | `VA-L03 / VA-B03 / VA-C09: typed time/requirements change increments version and rejects a stale cancellation`                                         | M、B        |
| `L1392`    | —            | `VA-L05 / VA-B07 / VA-B08: confirmed lost-property case keeps booking link, append deduplicates, foreign session is denied`                            | M、B        |
| `L1501`    | —            | `VA-L01 / VA-B02 (timing component): corrected Taipei scheduled time commits once, never at the old time`                                              | M、B        |
| `L1547`    | —            | `VA-L06 / VA-B04 / VA-C12: cancel only the later booking and retain original create receipts and independent cancellation status`                      | M、B        |
| `L1733`    | —            | `VA-B11 (separate-action component): replacement preview preserves original; confirmed cancel and rebook retain independent operation receipts`        | M、B        |
| `L1784`    | —            | `VA-B11 (partial-state component): rebook receipt-write failure rolls back only rebook; operation stays drafting and same-proposal retry creates once` | M、B        |
| `L1941`    | —            | `VA-L04 / VA-B01 / VA-C02 / VA-C05 / VA-L09: two independent confirmed tasks retain receipts/outbox and active conversation`                           | M、B        |

</details>

<details>
<summary>DBQA · dbqa-v0147.integration.test.ts（5 案）</summary>

[B 原始碼](https://github.com/ajoe734/drts-fleet-platform/blob/e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d/tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts) 的 suite 為 `VCS-DBQA-001 real PostgreSQL V0147 acceptance suite (F2)`。

五個獨立案例的 VA ID 分別為 VA-A06、VA-R02、VA-R04、VA-R07、VA-R08。

| 宣告行與列 | it.each 參數 | assertionResults[].title                                                                                                                              | 已查 passed |
| ---------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `L381`     | —            | `VA-A06: legacy pre-V0147 migration dry run preserves row counts, backfills V0147 links, drops single-order call indexes, and keeps per-action dedup` | M、B        |
| `L609`     | —            | `VA-R02: stable actionKey and V0147 executionRef dedup prevent duplicate side effects across retries and reconnected provider calls`                  | M、B        |
| `L733`     | —            | `VA-R04: post-commit timeout is reconciled via get_operation_status without issuing a duplicate key`                                                  | M、B        |
| `L849`     | —            | `VA-R07: 3 crash barriers across confirmation consumption and order commit leave zero orphan consumption or duplicate orders (F06)`                   | M、B        |
| `L1011`    | —            | `VA-R08: stale v1 query/mutation cannot overwrite v2 state while preserving original action receipt`                                                  | M、B        |

</details>

## 附錄　原稿存證

<details>
<summary>展開 2026-12-14 的原文。下列「目前」均指 A，包含當時尚待查明的 #3818 和 #3743。</summary>

<pre>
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

對每個合併版本執行 `git merge-base --is-ancestor &lt;merge_sha&gt; &lt;F4&gt;`，再確認 F4 位於 dev。以 `git diff --name-status 0fe49a47744d726aae819ca0aeff1a2d9c17ef8d &lt;F4&gt; -- apps packages infra` 產生完整差異。目前基準相對 F3 的統計為 296 files changed, 79530 insertions(+), 5135 deletions(-)。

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

本基準缺少 `<a href="https://github.com/ajoe734/drts-fleet-platform/blob/8b3531d5a9f1e4de8ea3aedf9b7da138f4784436/docs/04-uat/voice-llm-verification-response-r03-20261210.md">docs/04-uat/voice-llm-verification-response-r03-20261210.md</a>`。先核對 #3743 合併及文件落點，再由合併版續寫 R03-RESP-02。

本機原回覆分支與 origin/claude/voice-llm-r03-response-20261210 的追蹤版本均為 `8b3531d5a9f1e4de8ea3aedf9b7da138f4784436`。此文件仍未進入基準，保留原工作樹，避免跨 PR 複製。
</pre>

</details>
