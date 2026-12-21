# F4 凍結紀錄（VOICE-R03-F4-CANDIDATE-REFREEZE-20261211）

2026-12-21 由 Claude 接續 `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211-DEV`（PR #4017，已併入 dev）的預檢稿 [voice-r03-f4-preflight.md](./voice-r03-f4-preflight.md) 重算。該文件的檢查點 **B**（`e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`，2026-12-15）當時只有 10/15 筆母卡相依合併，5 項缺口（自然錄音同意、一般計程車上車點對齊、geo ports 接線、test-only factory 清理、W7 provider session recovery）在本輪全數確認已合併。本文件是母卡第 4 節重算後的最終凍結紀錄。

## 1. F4 候選 SHA 與選取理由

- **F4 = `adf35659c0094a012c3c08c027f0d2d5601ea2fe`**（PR #4287「NATIVE-DISPATCH-20261221: Reuse worker status and model availability」merge commit，2026-12-21T14:48:22Z 觸發的 trunk CI）。
- 非選用 `origin/dev` 實際 tip `2d82cbaf4c429a93d654b1d583018d34a9f693fb`（2026-12-21T15:02:24Z 推入）：該 commit 自己的 trunk `ci-integ.yml` run（`50828965831`）查核時仍是 `in_progress`；依任務規範不得 `gh run watch`／輪詢等待未完成的 run。`adf35659c0` 是 `2d82cbaf4c` 的祖先，已有**完成且全綠**的 trunk CI（run `50826238630`），且 `git diff adf35659c0 2d82cbaf4c -- apps packages infra` 只牽動司機推播目標相關檔案（`apps/api/.../driver-push-target` repository／tests、`V0152` migration），與語音／R03 無交集，故採用它作為 F4 不損失任何已驗相依的完整性。
- `git merge-base --is-ancestor adf35659c0094a012c3c08c027f0d2d5601ea2fe origin/dev` → exit 0（仍是現行 dev 祖先，之後 dev 前進不影響本次凍結的有效性）。

## 2. 母卡十五項相依 + SMS 前提的祖先核實

全數以 `git merge-base --is-ancestor <merge_sha> adf35659c0094a012c3c08c027f0d2d5601ea2fe` 核實 exit 0；下表的「合併 PR」為實際落地到 dev 的最終 PR（部分任務歷經多輪退修／reland，只列最終合併者）。

| # | 任務 | 合併 PR（最終） | merge SHA |
| --- | --- | --- | --- |
| 1 | `VOICE-R03-CONFIRM-TX-DISPATCH-20261210` | #3761（測試修正 #3794） | `79a58f7159164fb0dfb3a6429112633ddf75408f` |
| 2 | `VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210` | #3818 | `e8ea9d15d968cb8d2334d0dbe62234053d4b519d` |
| 3 | `VOICE-R03-QUALIFICATION-REQUALIFY-20261210` | #3804 | `0c84d3253a17231f8d0509260d324b53bef24c4c` |
| 4 | `VOICE-R03-HISTORY-ORDER-AUTH-20261210` | #3886 | `159cbc10ac3683adc115d6e4dbd8dea6b454c61d` |
| 5 | `VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210` | #3966 | `b88c58b8cbaf99d5c005a80a1ad6f13f87dfbf24` |
| 6 | `VOICE-R03-NATURAL-RECORDING-CONSENT-20261210` | #4071（取代未合規的草稿 #4069） | `59c65d7c50be389d734a69ec584f69de7c1b943b` |
| 7 | `VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211` | #3972 | `3bb61778243028c5549a215e81e2ee87670f5fcb` |
| 8 | `VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211` | #3756 | `cc243721f04cba1ae4f61650396315de1151a47b` |
| 9 | `VOICE-R03-GEO-PORTS-WIRING-20261211` | #4028（接續 #3912／#3931／#4005） | `5c9be2eba3dcce2cb09a5c62ee7e5d40b101bef4` |
| 10 | `VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211` | #4075（接續 #3994） | `b03b8b9d15861cf9f303e882cc34ddbd09157896` |
| 11 | `VOICE-R03-PR3667-GOVERNANCE-RAG-RELAND-20261211` | #3816 | `5b6bd64a5cdc2807ca83104de331d00feaa93bbf` |
| 12 | `VOICE-R03-PG-REGRESSION-CI-GATE-20261211` | #3783 | `c3c9812b938d410f00ddaedc47ec492e1634cca2` |
| 13 | `VOICE-W7-CANCEL-VERSION-20261212` | #3829 | `8a69dd2e09803427b269dfed8bdcf9de47b3e233` |
| 14 | `VOICE-W7-PROVIDER-WIRE-OBSERVATION-20261212` | #3835 | `1d901642f530d1588100c98acdbb50ffa2f90712` |
| 15 | `VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212` | #3968 | `8e99c96f06200c7ae4e7f10eb2d01b68b1d67f91` |
| 前提 | `VOICE-R03-SMS-BOOKING-RESULT-DELIVERY-20261211` | #3771 | `0a90f52c8d3a04ae22b9c7278c99cef3500796e5` |

16/16 全數 exit 0，無任一缺口。未發現同一任務 ID 有兩個互相衝突、各自宣稱最終的合併版本（多輪退修的早期 PR 均被最終 PR 的合併提交取代，git 歷史上不互相矛盾）。

## 3. 相對 F3 的產品變動（apps／packages／infra）

```
f3=0fe49a47744d726aae819ca0aeff1a2d9c17ef8d
cand=adf35659c0094a012c3c08c027f0d2d5601ea2fe
git diff --shortstat "$f3" "$cand" -- apps packages infra
```

- **F3 → F4：603 檔變更，+177,953 ／ −37,619 行**。遠大於 F3→B 的 336 檔，因 dev 在 B 之後另外吸收了與語音無關的大型工作（三個退休網頁殼下架 `-tenant-portal-web`／`-concierge-portal-web`／`-passenger-web`、司機生命週期證據檢查、native-dispatch 等）。
- 新增／變更的語音相關 migration（F3 之後）：`infra/migrations/V0148__voice_geo_call_budget.sql`、`V0150__subsidy_rules.sql`、`V0151__voice_handoff_reason_capacity.sql`（均存在於 F4）。`V0152` 為司機推播，只存在於 `2d82cbaf4`（dev tip），不在 F4，與本次語音凍結無關。
- `V0147__voice_continuous_llm_multi_task.sql` 在 F4 下 sha256 仍為 `07cba50f186ddc5dac94201fceb2774db9ac3e9eb6c9156b690907ec37e7c46e`（與 F3／B 相同，未變更）。
- B → F4 的語音測試面新增：`r03-caller-number-admission`、`r03-geo-ports`、`r03-handoff-enqueue-atomicity-20261217`、`r03-prepare-booking-task-binding-20261216`、`voice-r03-geo-ordinary-taxi-pickup-align-20261211`、`w7-r03-rebook`（6 個新檔）；既有 `r03-callback-recipient`、`r03-history-order-auth`、`r03-natural-recording-consent`、`r03-qualification` 四檔內容有變更。

## 4. F3 失效範圍（延續母卡 §4a 格式）

- **觸發原因**：F3（`0fe49a4774`）凍結後，R03 §2 確認的全部缺口（F02 可信 utterance、F04 歷史訂單、F05/F06/F09 確認交易與資格、F08 回撥、F13 一般計程車／Google 入口／ports、自然錄音同意）陸續合併，`apps/api/src/modules/voice-booking`、`apps/voice-media-worker` 與對應 migration 均有產品位元組變更。
- **範圍**：F3 上執行過的任何「確認類旅程」（建單確認、改單確認、取消確認、回撥確認、退款確認）在 F4 下必須視為未驗，因為 F06 自鎖、F08 回撥綁定錯誤對象等缺口直到 R03 修正合併才解決；F3 執行當時這些路徑如走到交易確認，結果不可信。
- **對已執行 W7 證據之影響**：W7 的 `VCS-INTEGRATION-001`／`VCS-JOURNEYQA-001`／`VCS-TELEPHONY-001`／`VCS-LANGGEOQA-001`／`VCS-RELEASE-001` 在 F3 凍結期間均為 `blocked`，**沒有任何已宣告通過的驗收**（與 F2→F3 失效時相同模式），故不存在需作廢的既有通過紀錄；後續一律以 **F4**（`adf35659c0094a012c3c08c027f0d2d5601ea2fe`）為唯一有效候選。`VCS-DBQA-001` 已在 F2 結案，F3、F4 trunk CI 均重跑同一 `dbqa-v0147.integration.test.ts` 且維持 5/5 零略過（見 §5），DB 層證據不因重新凍結而作廢。

## 5. Hosted CI 原始證據（同一 F4 SHA）

- Run **[50826238630](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50826238630)**（push，headSha = `adf35659c0094a012c3c08c027f0d2d5601ea2fe`，conclusion **success**）。`integration` job **[156862722360](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50826238630/job/156862722360)**：以該 job 原始 log 的 `git log -1 --format=%H` 核對 checkout 確為 `adf35659c0094a012c3c08c027f0d2d5601ea2fe`，與下列兩個 artifact 檔名後綴完全一致（`voice-r03-postgres-adf35659c0...`、`voice-customer-service-dbqa-adf35659c0...`），非 PR event 的來源分支 head，是實際 checkout 的 SHA。
- **R03 真 PostgreSQL 回歸**：artifact [17449765943](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50826238630/artifacts/17449765943)（下載 SHA256 `74c40c4352794bc625cfb424ed06da9ff11e7ef6e1e8624d1ba71e49618965f2`）。`postgres-results.json`：`numTotalTests=327`、`numPassedTests=327`、`numFailedTests=0`、`numPendingTests=0`、`success=true`。以 `tests/integration/voice-customer-service/*r03-*.integration.test.ts` 的 nullglob 從 F4 tree 重建檔名清單（`git ls-tree -r --name-only adf35659c0 -- tests/integration/voice-customer-service/ | grep -E '^tests/integration/voice-customer-service/[^/]*r03-[^/]*\.integration\.test\.ts$'`），結果與 artifact 內 `expected-files.txt` 逐行相同，**18 檔，零缺漏、零多餘**：

  | 檔名（`tests/integration/voice-customer-service/` 之後） | 實跑案例數（passed／total） |
  | --- | --- |
  | `r03-callback-recipient.integration.test.ts` | 14／14 |
  | `r03-caller-number-admission.integration.test.ts` | 3／3 |
  | `r03-confirm-tx-dispatch.integration.test.ts` | 6／6 |
  | `r03-confirm-utterance-evidence.integration.test.ts` | 98／98 |
  | `r03-geo-call-budget.integration.test.ts` | 10／10 |
  | `r03-geo-ports.integration.test.ts` | 4／4 |
  | `r03-handoff-enqueue-atomicity-20261217.integration.test.ts` | 12／12 |
  | `r03-history-order-auth.integration.test.ts` | 10／10 |
  | `r03-natural-recording-consent.integration.test.ts` | 35／35 |
  | `r03-pr3667-reland.integration.test.ts` | 2／2 |
  | `r03-prepare-booking-task-binding-20261216.integration.test.ts` | 14／14 |
  | `r03-qualification.integration.test.ts` | 50／50 |
  | `r03-sms-booking-result.integration.test.ts` | 3／3 |
  | `voice-r03-geo-ordinary-taxi-pickup-align-20261211.integration.test.ts` | 8／8 |
  | `w7-r03-handoff-pending-proof.integration.test.ts` | 16／16 |
  | `w7-r03-handoff-recovery.integration.test.ts` | 13／13 |
  | `w7-r03-journey-geo.integration.test.ts` | 25／25 |
  | `w7-r03-rebook.integration.test.ts` | 4／4 |
  | **合計** | **327／327，0 失敗，0 略過** |

  四檔（`r03-caller-number-admission`、`r03-handoff-enqueue-atomicity-20261217`、`r03-prepare-booking-task-binding-20261216`、`w7-r03-rebook`）不是母卡 §3 列出的 15 項相依各自新增的檔案，是母卡登錄後其他已合併任務附帶新增、同在 R03 nullglob 範圍內的檔案；一併計入 0 略過的判讀，但不逐案核對其觸發情境（不在本卡 write_scopes 的任何上游任務內）。
- **DBQA V0147**：artifact [17448991191](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50826238630/artifacts/17448991191)（下載 SHA256 `876dff0c78f170334d8f99b4ac9920e624bd9aa1d34df4a30ce08ba125d261ea`）。`evidence-summary.json`：`taskId=VCS-DBQA-001`、`candidateBaseline=adf35659c0094a012c3c08c027f0d2d5601ea2fe`，5 案 `VA-A06`／`VA-R02`／`VA-R04`／`VA-R07`／`VA-R08` 皆 `status: passed`；`postgres-results.json` 確認 `numTotalTests=5`、`numPassedTests=5`、`numFailedTests=0`、`numPendingTests=0`、`success=true`。
- 下載的兩個 ZIP 已在核對後於本機刪除（`.local`／`/tmp` 磁碟空間規範），本節的雜湊與計數供重新下載核對。

## 6. Deploy-dev 證據缺口（未滿足，明確回報不代填）

- `gh run list --workflow=deploy-dev.yml` 最新一筆 **成功** 的 run 是 **[50708287957](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50708287957)**（2026-12-21T01:33:44Z，headSha `06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`），**早於** F4（`adf35659c0`，14:48:22Z）。
- `git diff --shortstat 06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d adf35659c0094a012c3c08c027f0d2d5601ea2fe -- apps packages infra` → **192 檔變更，+28,939／−22,867 行**，其中包含明確的語音相關檔案（`voice-booking-qualification.ts`、`voice-booking.controller/module/repository.ts`、`voice-callback.service.ts`、`voice-confirmation.service.ts`、`voice-customer-service-ports.ts`、`voice-domain-tool-ports.ts`、`voice-identity-otp-delivery.ts`、`voice-rebook-*.ts`、`dialogue-provider-composition.ts`、`language-router.ts`、`server.ts`、`media-worker-server.ts`、`native-provider-recovery.ts`、`packages/contracts/src/voice-agent-tools.ts`、`voice-callback-operations.ts` 等）。
- 依母卡預檢稿 §4 第 3 點「若取後續版本，先以 `git diff --exit-code` 驗證零差異」的規則，**此次沒有任何 deploy-dev run 滿足零差異條件**；之後僅有的更新 deploy-dev run（`50778152332`，2026-12-21T10:14:48Z）conclusion 為 `failure`，不可採用。
- 因此 **本卡無法提供 F4 的部署版本、revision 或旗標證據**；僅記錄最後一次成功部署（非 F4）供對照，不得當作 F4 現況：
  - Run [50708287957](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50708287957) `Deploy services` job [156512787875](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50708287957/job/156512787875)：`drts-dev-api` revision `drts-dev-api-00381-hgx`、`drts-dev-voice-media-worker` revision `drts-dev-voice-media-worker-00017-cdw`，皆 100% 流量，2026-12-21T03:58Z。
  - `VOICE_BOOKING_RESULT_DELIVERY`：`.github/workflows/deploy-dev.yml:1390` 僅在 `DEV_PAX_REVIEW_DEMO_ENABLED=true` 時注入 `=twilio`；現行 repo 變數 `DEV_PAX_REVIEW_DEMO_ENABLED=true`（`gh variable list`，設定於 2026-10-15）。**這是讀工作流程原始碼與變數值得到的「下次部署會注入什麼」靜態判讀，不是從任何已完成 F4 部署 run 讀回的實際執行期值**；在有零差異的 deploy-dev run 之前不可宣稱已確認。
- **此項目視為本卡的 blocker**：F4 部署證據缺口不阻擋前 5 節（候選凍結、CI 零略過、文件更新）本身完成，但依母卡 acceptance 第 3 項，需等下一次 deploy-dev 成功且與 F4（或之後無 apps/packages/infra 差異的 SHA）零差異後，由本卡或後續任務補上。

## 7. 給母卡與 Supervisor 的結論

- F4 = `adf35659c0094a012c3c08c027f0d2d5601ea2fe` 可依本文件 §2、§5 的證據凍結為新的唯一有效候選，取代 F3。
- `VCS-DBQA-001` 的 F4 重跑結果維持 5/5 零略過，既有獨立 reviewer 核准（見 [voice-llm-verification-response-r03-20261210.md](../voice-llm-verification-response-r03-20261210.md) 相應段落）可追溯延續至 F4，不需重新核准 DB schema 本身。
- `VCS-INTEGRATION-001`／`VCS-JOURNEYQA-001`／`VCS-TELEPHONY-001`／`VCS-LANGGEOQA-001`／`VCS-RELEASE-001` 可在 F4 上開始各自的真旅程／真電話驗收；**部署版本與旗標證據仍缺**（§6），需要先有一次與 F4 零差異的成功 deploy-dev run。
