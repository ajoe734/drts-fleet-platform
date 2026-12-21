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

- **F3 → F4：603 檔變更，+177,953 ／ −37,619 行**。遠大於 F3→B 的 336 檔，因 dev 在 B 之後另外吸收了與語音無關的大型工作（三個退休網頁殼下架 `-tenant-portal-web`／`-concierge-portal-web`／`-passenger-web`、司機生命週期證據檢查、native-dispatch 等）。**完整可逐檔核對的 `git diff --name-status` 清單（603 行、依頂層目錄分組的檔數、語音相關子集單獨列出）見 [voice-r03-f4-diff-name-status-20261221.md](./voice-r03-f4-diff-name-status-20261221.md)**（本輪新增，修正 Codex #4289 審查指出「僅 shortstat、無法核對差異清單」的缺口）。
- **語音核心模組確有變更，不是零異動**：`git diff --shortstat "$f3" "$cand" -- apps/api/src/modules/voice-booking` 為 **37 檔變更，+13,466／−5,555 行**（含 `voice-confirmation.service.ts`、`voice-domain-tool-ports.ts`、`voice-booking.controller/module/repository.ts`、`voice-callback.service.ts`、`voice-pbx-admission.service.ts`、`voice-handoff.service.ts` 等既有檔案修改，以及 `voice-rebook-*.ts`／`voice-identity-otp-delivery.ts`／`rebooking/followup-*.ts` 等新檔）；`apps/voice-media-worker` 另有 20 檔變更。§4b（release-candidate.md）先前誤寫「`F3→F4` 無 `apps/api/src/modules/voice-booking` 核心檔變更」，已訂正。
- 新增／變更的語音相關 migration（F3 之後）：`infra/migrations/V0148__voice_geo_call_budget.sql`、`V0150__subsidy_rules.sql`、`V0151__voice_handoff_reason_capacity.sql`（均存在於 F4）。`V0152` 為司機推播，只存在於 `2d82cbaf4`（dev tip），不在 F4，與本次語音凍結無關。**唯一保持不變的只有單一檔案**：`V0147__voice_continuous_llm_multi_task.sql` 在 F4 下 sha256 仍為 `07cba50f186ddc5dac94201fceb2774db9ac3e9eb6c9156b690907ec37e7c46e`（與 F3／B 相同，未變更）——這只代表該既有 migration 檔本身未被改寫，不代表 `voice.handoff` 的 schema 本身零變更：`V0151` 對 `voice.handoff` 表執行 `ALTER COLUMN reason TYPE varchar(600)`、`ALTER COLUMN agent_id TYPE text`，是 F3 之後新增的 schema 變更。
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

本節第二輪訂正（Codex #4289 複審指出：不可由 workflow 整體失敗推論沒有部署，且三路徑檔數應為 22 非 19）。部署時點（實際是否執行了某次 `gcloud run deploy`）與整體驗收結論（該次 workflow run 是否全綠）分開記錄：

- **最早的整體成功 run**：**[50708287957](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50708287957)**（2026-12-21T01:33:44Z，headSha `06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`），conclusion `success`。`git diff --shortstat 06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d adf35659c0094a012c3c08c027f0d2d5601ea2fe -- apps packages infra` → **192 檔變更，+28,939／−22,867 行**。`Deploy services` job [156512787875](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50708287957/job/156512787875)：`drts-dev-api` revision `drts-dev-api-00381-hgx`、`drts-dev-voice-media-worker` revision `drts-dev-voice-media-worker-00017-cdw`，皆 100% 流量，2026-12-21T03:58Z。
- **之後唯一更新的 deploy-dev run（更接近 F4，先前輪誤判為「不可採用」）**：**[50778152332](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50778152332)**（2026-12-21T10:14:48Z，headSha `bdc5955a34c36902631ab49f0a3843e17495b085`）。該 run **整體 conclusion 為 `failure`**，但逐 job 核對：`Prepare dev deploy`／全部 `Build & push images`／`DB migration`／**`Deploy services`**（job [156701090130](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50778152332/job/156701090130)）／`Dev health check`／`Fail-closed retired service cleanup`／`Candidate SHA operational acceptance` 皆 `success`；唯一失敗的是 **`Candidate SHA quote-expiry acceptance`**（job [156705684417](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50778152332/job/156705684417)，步驟「Exercise real shared-dev quote expiry and recovery」於 10:46:57Z 失敗），屬部署**之後**另一項與報價過期回收相關的驗收探針，不代表部署步驟本身失敗。`Deploy services` job 原始 log：`git log -1 --format=%H` 核對 checkout 為 `bdc5955a34c36902631ab49f0a3843e17495b085`；10:26:12Z 部署 `drts-dev-api` revision **`drts-dev-api-00384-7t9`**、10:26:25Z 部署 `drts-dev-voice-media-worker` revision **`drts-dev-voice-media-worker-00018-lwg`**，皆 100% 流量。**因此 shared dev 實際上已執行過一次比 `06dfb32bc7bb` 更接近 F4 的部署，不是「兩輪都沒有任何部署動作」**；只是該次 run 的整體 workflow 結論仍是 failure，不滿足凍結規則要求的「run conclusion 全綠」。
- **`bdc5955a34c3` 相對 F4 的差距**：`git diff --exit-code bdc5955a34c36902631ab49f0a3843e17495b085 adf35659c0094a012c3c08c027f0d2d5601ea2fe -- apps packages infra` → exit **1**，**121 檔差異**（遠小於 `06dfb32bc7bb` 的 192 檔）。這 121 檔中只有 **5 檔**落在語音三路徑（`apps/api/src/modules/voice-booking`、`apps/voice-media-worker`、`packages/contracts`）：`voice-customer-service-ports.ts`、`voice-domain-tool-ports.ts`、`apps/voice-media-worker/src/language/language-router.ts`、`apps/voice-media-worker/src/providers/twm/README.md`、`packages/contracts/src/voice-agent-tools.ts`（+253／−215 行，來自 `git log bdc5955a34c3..adf35659c0`：`21ef56d1a`／[#4229](https://github.com/ajoe734/drts-fleet-platform/pull/4229) 與 `a1398458a`／[#4253](https://github.com/ajoe734/drts-fleet-platform/pull/4253)）；其餘 116 檔是三個已下架殼網頁（`apps/concierge-portal-web`、`apps/passenger-web`、`apps/tenant-portal-web` 整檔刪除）與 `channel-partner-portal-web`／`fleet-partner-portal-web` 的非語音修改，與 R03／語音無關。
- **三路徑舊基準的檔數訂正**：`git diff --shortstat 06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d adf35659c0094a012c3c08c027f0d2d5601ea2fe -- apps/api/src/modules/voice-booking apps/voice-media-worker packages/contracts` 實際為 **22 檔**（+4,345／−663 行），先前兩輪文件誤寫「19 檔」，本輪訂正（亦見 current-readiness.md §12、本文件 §8）。
- 依母卡預檢稿 §4 第 3 點「若取後續版本，先以 `git diff --exit-code` 驗證零差異」的規則，**`bdc5955a34c3` 仍非零差異**（121 檔），不滿足凍結規則；**此次沒有任何 deploy-dev run 滿足與 F4 零差異的條件**。
- 因此 **本卡仍無法提供「F4 本身」的部署版本、revision 或旗標證據**；但可記錄目前 shared dev 實際運行中（`gcloud run services describe`／`gcloud run revisions describe` 唯讀讀回，非 workflow log 推論）的最新版本，供對照，**不得當作 F4 現況**：
  - `drts-dev-api` 目前 `latestReadyRevisionName` = `drts-dev-api-00384-7t9`；`drts-dev-voice-media-worker` 目前 `latestReadyRevisionName` = `drts-dev-voice-media-worker-00018-lwg`（2026-12-21 查核時仍是這兩個 revision，未被後續部署覆蓋）。
  - `drts-dev-api-00384-7t9` 容器環境變數（`gcloud run revisions describe` 讀回）：`DRTS_CANDIDATE_SHA=bdc5955a34c36902631ab49f0a3843e17495b085`、**`VOICE_BOOKING_RESULT_DELIVERY=twilio`**（已是實際執行期值，非靜態判讀）、`VOICE_BACKGROUND_RUNNER_ENABLED=true`。
  - `drts-dev-voice-media-worker-00018-lwg` 容器環境變數：`DRTS_CANDIDATE_SHA=bdc5955a34c36902631ab49f0a3843e17495b085`、`VOICE_NATIVE_ROUTE_ENABLED=true`、`VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED=true`、`VOICE_NATIVE_PROVIDER=auto`、`VOICE_NATIVE_GEMINI_PROJECT=drts-dev-devcc-20260825`、`VOICE_NATIVE_GEMINI_LOCATION=us-central1`、`VOICE_NATIVE_GEMINI_MODEL_ID=gemini-live-2.5-flash-native-audio`、`VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN=true`；`OPENAI_API_KEY`／`VOICE_NATIVE_REALTIME_API_KEY` 掛載自 secret `drts-dev-voice-openai-api-key`（本卡未核對該 secret 是否存在或有值，不代為確認 provider 可連線）。**這些是 `bdc5955a34c3`（非 F4）的實際執行期值**；在有零差異的 F4（或之後無 apps/packages/infra 差異之 SHA）deploy-dev run 之前，不可宣稱這就是 F4 的部署配置。
- **此項目仍視為本卡的 blocker**：F4 部署證據缺口不阻擋前 5 節（候選凍結、CI 零略過、文件更新）本身完成，但依母卡 acceptance 第 3 項，需等下一次 deploy-dev 成功**且**與 F4（或之後無 apps/packages/infra 差異的 SHA）零差異後，由本卡或後續任務補上；本輪查核時（2026-12-21）沒有更新的 deploy-dev run，`bdc5955a34c3` 仍是目前 shared dev 實際運行中的最新版本。

## 7. PR #4072／C16 對帳（Codex #4289 審查退回新增）

依 [project-supervisor-continuation-20261216.md#C16](https://github.com/ajoe734/drts-fleet-platform/blob/ffbef55066ee3f6a3568df140df697515ee1a726/docs/03-runbooks/project-supervisor-continuation-20261216.md#c16) 列出的相關 PR（#4062、#4054、#3984）逐項核對，不以 PR 數或合併訊息代替實跑結果：

- **清理（對應 C16／原 V01／V09）**：[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984) **仍是 OPEN，未合併**，不在 F4 內。PR 標題仍寫「清除廢碼並補齊 **39** 份修正與驗收工作規格」，但該標題是歷史殘留（Codex #4289 複審指出並訂正）：PR head `afd2d1879fbc5d1f44a6ff419ca62d198026dab6` 的實際規格文件 `docs/03-runbooks/project-remediation-work-items-20261215.md:5` 與固定規格 `ffbef55066ee3f6a3568df140df697515ee1a726:docs/03-runbooks/project-supervisor-continuation-20261216.md:6` 均明載「共有 **43 份** 工作說明：18 份語音／整合、15 份既有音訊卡、10 份平台切片；原始 39 份為歷史版本」——內容已更新為 43，只是 PR 標題沒有同步改。F4 已合併的清理是 [#4075](https://github.com/ajoe734/drts-fleet-platform/pull/4075)（merge `b03b8b9d15861cf9f303e882cc34ddbd09157896`）與 [#4229](https://github.com/ajoe734/drts-fleet-platform/pull/4229)（merge `21ef56d1ad325108620dcaa69d60bbe5705c2934`，兩者均以 `--is-ancestor` 核實為 F4 祖先，exit 0）。逐檔核對 #3984 diff 與 F3→F4 實際差異：#3984 列出要刪除的 `voice-booking-change-tools.ts`／`voice-booking-create-tools.ts`／`voice-booking-query-tools.ts`／`voice-callback-tools.ts`／`voice-identity-tool-ports.ts`／`voice-refund-tools.ts` 六個 factory，F4 tree 確認皆已刪除（`#4075` 涵蓋）；`language-router.ts` 的文字 heuristic（64 行）與 `apps/channel-partner-portal-web/lib/fleet-portal-fixtures.ts`（588 行）也已在 F4 刪除。**`apps/fleet-partner-portal-web/lib/fleet-portal-data.server.ts` 項（訂正，原文件誤寫「未逐行核對」）**：`git diff adf35659c0094a012c3c08c027f0d2d5601ea2fe...afd2d1879fbc5d1f44a6ff419ca62d198026dab6 -- apps/fleet-partner-portal-web/lib/fleet-portal-data.server.ts` 核對過，#3984 對這個檔案的修改只是**移除三個已無任何正式 caller 的空 stub**（`export type FleetTraining`、`export interface TrainingView`、`export async function loadTraining`，該函式本體固定回傳 `rows: [], source: "fallback", connected: false`），不是刪除整個檔案；F4 本身在這三者被 #3984 清掉之前就已經有**真正的替代實作**：[#4229](https://github.com/ajoe734/drts-fleet-platform/pull/4229) 新增的 `readAcademyMetrics`（`fleet-portal-data.server.ts:230,356,1036`）透過 `academy-data.server.ts`／`academy-api.server.ts` 接上正式 Academy API（`app/training/page.tsx:55` 呼叫的是 `academy-data.server.ts` 的 `loadFleetTraining`，不是本檔的舊 `loadTraining`），本檔 grep 核對确認 F4 全 repo 沒有任何地方還 import 舊 `loadTraining`／`TrainingView`/`FleetTraining`（來自本檔）。**結論**：#3984 對此檔案的提案是刪除已死的舊 stub，不是修補仍在用的功能；真正的訓練指標資料來源（#4229／`readAcademyMetrics`）已在 F4 內落地且與 #3984 無關。#3984 提案的程式清理範圍與 #4075／#4229 已合併的結果高度重疊，但 #3984 本身不是 F4 的祖先，不得把它算作已完成；其文件交付（43 份規格，PR 標題仍誤寫 39）未落地。
- **C03／自然錄音同意（原 finding 只列 #4071，Codex 指出需另列 #4074）**：F4 的祖先包含 [#4071](https://github.com/ajoe734/drts-fleet-platform/pull/4071)（`59c65d7c50be389d734a69ec584f69de7c1b943b`，口頭同意記錄器接上正式路徑）與 [#4074](https://github.com/ajoe734/drts-fleet-platform/pull/4074)（`39690c7ab70fb0b918e87fc83209d739a362a564`，標題「補齊正式錄音 API 對有效口頭同意的授權及正負向回歸」，均已 `--is-ancestor` 核實為 F4 祖先，exit 0）。#4074 修改 `voice-pbx-admission.service.ts` 的 `readScopedRecordingConsent`（F4 下該函式在 1624 行起，呼叫點在 1608 行），新增判斷 `consent.method !== "speech_llm"`（F4 下第 1778 行附近）允許口頭同意的 scoped recording authority 通過。PG 回歸在 `tests/integration/voice-customer-service/r03-natural-recording-consent.integration.test.ts`：F4 下第 709 行 `"issues scoped recording authority for a valid affirmative speech_llm answer after completed playback"` 核對有效 authority 核發；第 809 行附近 `"carries the same formal speech grant through API callback, scoped attachment and call close"` 使用測試自建的 `PbxCallAuthorityVerifier` 替身（`async (token, operation) => {...}`）核對 token 在 API callback／scoped attachment／call close 間的一致性。**這兩個案例驗證的是「有效 authority 的發放與傳遞」，驗證方法是外部 PBX 的替身（test double），不是真 PBX 的 ack／finalize 事件**；F4 同 SHA hosted CI 顯示該檔 35/35 passed、0 略過（見 §5），但真 PBX 的 ack／finalize 流程仍未被這批案例驗證，屬 `VCS-TELEPHONY-001`／`VCS-INTEGRATION-001` 的驗收範圍，本卡不代為宣稱已驗。
- **C04／完整叫車 e2e（原 finding 只列合併結果，F4 樹沒有該目錄；本輪訂正第三輪 Codex #4289 複審指出的先後順序錯誤）**：`tests/e2e/voice-audio/provider/full-booking` **不存在於 F4 tree**（`git ls-tree adf35659c0 -- tests/e2e/voice-audio/provider/` 只列 `README.md`／`native-tool-events.*`／`preflight.*`／`worker-profile.*`，無 `full-booking/` 子目錄）；該目錄只存在於 PR [#4054](https://github.com/ajoe734/drts-fleet-platform/pull/4054)（仍 OPEN），不是 F4 的祖先。依該 PR 的 `full-booking/README.md` 原始記錄，按 SHA 分列，並標明本輪查核截點（2026-12-21，查核時 PR head 已前進，另有執行中 run，不可混入舊 head 或 F4）：
  - **舊失敗（修正前）**：候選 `4fc871a1e3c40bbefd21b188d0788f83d5dda277`（已含 #4070，不含 #4080）在 run [49964927767](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49964927767/job/154008892142) 的結果：**B01**（即時叫車）與 **B01-reject**（同路程拒絕對照）兩通皆成功 `prepare`／`present`／播放標記，但最後一次決策請求都是 `CONFIRMATION_SOURCE_AMBIGUOUS`，兩通最終 `decision` 皆為 `null`，七項副作用計數皆 0——**B01 與 B01-reject 均為舊失敗，非通過**。
  - **訂正先後關係（Codex #4289 第三輪複審指出原文件誤判）**：`git rev-parse 07228799f15c605a68862981656183f8dff386a5^` → `382c36a4ad0c4321c588044c8ef9ef69e251606e`，即 **`382c36a4a` 是 `07228799f` 的父提交，不是「PR head 之後另一版離線修正」**；`git diff --name-only 382c36a4a 07228799f` 只有 `tests/e2e/voice-audio/provider/full-booking/README.md` 一檔（純文件，記錄 `382c36a4a` 當輪完成的離線工作：`all-probes` 54 項、`all-preflight` 19 項、`all-regression` 6 檔 401 項皆通過、0 略過，以及 12 分支來電端語料離線 PCMU 往返辨識）。`.github/workflows/voice-full-booking-sim.yml:21,42–44` checkout 的是 PR head（`07228799f`），而 `382c36a4a` 的程式與測試內容（非 README）已完整包含在 `07228799f` 的 tree 內——**`382c36a4a` 記錄的離線修正不是「尚待驗證」，而是已經包含在下方同版失敗的 hosted run 裡，兩者是同一套程式碼**。
  - **PR head（`07228799f`，含 `382c36a4a` 離線修正＋#4080）同版 hosted 結果——已實跑，結果仍是失敗**：run [50703447576](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50703447576)（`pull_request` event，headSha 核對與 `07228799f` 相同）、job [156457410654](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50703447576/job/156457410654)「B01 and refusal (ARI loopback, Vertex and private PostGIS)」，conclusion `failure`。該 job 的 artifact [17398266006](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50703447576/artifacts/17398266006) 內 `receipt.json`（下載 SHA256 `bbfaf20331b5d46ae7b56de07613ee74c6ba670cc027d843cad50f0459c07df7`）：頂層 `candidate_sha=07228799f15c605a68862981656183f8dff386a5`、`stage=finished`、`run_micros=366276`、頂層 `passed=false`；`calls` 陣列兩筆（對應 B01、B01-reject），**兩筆 `passed` 皆為 `false`，皆無 `decision`／`receipt` 欄位**，`counts`（`assignments`／`consumed`／`dispatch`／`jobs`／`orders`／`receipts`／`tasks`）**七項皆為 0**；job 步驟 `Remove this job` 成功（清理作業本身正常，與測試結果無關）。**這代表 `382c36a4a` 當輪聲稱的離線修正，在送進真正 hosted run（ARI loopback、Vertex、private PostGIS）後仍然失敗，不是「同版新失敗」與「舊修正尚待驗」的並列，而是同一批已修正程式碼的唯一 hosted 收據，結論就是失敗**。
  - **本輪查核截點之後的新進展（2026-12-21 查核時）**：PR #4054 的 head 已前進到 `880757c543003ab2b4d35d6915cb7c5d844bed62`（`git merge-base --is-ancestor 07228799f15c605a68862981656183f8dff386a5 880757c543003ab2b4d35d6915cb7c5d844bed62` exit 0，確認 `07228799f` 是其祖先），中間另合入 dev（含 #4288 長覆誦修正）並新增 commit `880757c54`「require both isolated answers after playback and verify API result codes」。本輪查核時對應的 run [50847171779](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50847171779) 狀態為 **`in_progress`**，依任務規範不得 `gh run watch`／輪詢等待，本文件**不**引用其尚未產生的結果。`880757c54` 與其 run 50847171779 的結果**不得移花接木算到 `07228799f` 或 F4 身上**；若該 run 完成且通過，仍需在 PR #4054 合併、確認其是否成為 F4 祖先後，才能重算 C04 狀態。
  - **缺少的版本與收據**：目前沒有任何同時滿足「候選是 F4 祖先」與「實際 hosted run 執行且 B01／B01-reject 皆為正向通過決策」的收據；#3984、UI 側結果均與本項無關，不得混入判讀。PR #4054 本身仍未合併，不在 F4 範圍內。識別碼（依 C16 要求列出）：provider/model＝Vertex `gemini-live-2.5-flash-native-audio`（`us-central1`、Cloud Run Job，`drts-dev-devcc-20260825`）；corpus＝容器內 MeloTTS 中文模型＋Vosk `small-cn-0.22` 離線辨識的十二分支來電端語料；case-map＝`VOICE-E2E-86-RUN-001` smoke 第 2 項（B01）、第 3 項（B01-reject）。
  - **結論**：C04 在 F4 範圍內完全未驗（目錄不存在）；即使採計 #4054 分支自身的進度，`382c36a4a` 離線修正已完整包含在 `07228799f` 的同版 hosted 結果（run 50703447576）中，該結果仍是失敗，不是「另一版尚無收據」；PR head 之後新的 `880757c54` 與其 run 50847171779 查核時仍 `in_progress`，尚無可引用結果。三者（F4 無目錄、`07228799f` 同版失敗、`880757c54` 查核時未完成）都不得記為 pass，也不得互相替代或挪用彼此的結果。

## 8. 給母卡與 Supervisor 的結論

- F4 = `adf35659c0094a012c3c08c027f0d2d5601ea2fe` 可依本文件 §2、§5 的證據凍結為新的唯一有效候選，取代 F3。
- `VCS-DBQA-001` 的 F4 重跑結果維持 5/5 零略過，既有獨立 reviewer 核准（見 [voice-llm-verification-response-r03-20261210.md](../voice-llm-verification-response-r03-20261210.md) 相應段落）可追溯延續至 F4，不需重新核准 DB schema 本身。
- `VCS-INTEGRATION-001`／`VCS-JOURNEYQA-001`／`VCS-TELEPHONY-001`／`VCS-LANGGEOQA-001`／`VCS-RELEASE-001` **可依 F4 原始碼與本文件 §5 的 hosted CI 證據開始規劃各自的案例對照、腳本與資料前置（例如比對 F3 失效的確認類旅程清單、準備案例觸發條件）；但不能直接執行真旅程／真電話驗收**——訂正（Codex #4289 審查退回，避免被讀成「F4 現在就能直接跑真電話」；本輪再訂正檔數並補最新部署時點，見 §6）：shared dev 目前**實際運行**的 revision（`drts-dev-api-00384-7t9`／`drts-dev-voice-media-worker-00018-lwg`，checkout `bdc5955a34c3`，來自 run 50778152332 的 `Deploy services` job 156701090130，該 run 整體雖因另一項 quote-expiry 驗收探針而 conclusion 為 `failure`，但部署步驟本身成功）雖已含全部 16 筆 R03 修正，但相對 F4 在 `apps packages infra` 仍有 121 檔差異（三路徑子集 5 檔，見 §6），**不是零差異**，且**此前一版基準（`06dfb32bc7bb`）相對 F4 的三路徑差異訂正為 22 檔（非先前誤寫的 19 檔）**；真旅程／真電話驗收必須先有一次與 F4（或之後無 apps/packages/infra 差異的 SHA）零差異的成功 `deploy-dev` run，才能在該環境上執行，不得在此之前宣告已可驗收。
- §7 的 PR #4072／C16 對帳另外確認：`#3984` 程式清理仍未合併（不算 F4 已完成；其提案對 `fleet-portal-data.server.ts` 只是刪除已無 caller 的舊 stub，真正的訓練指標替代實作 `readAcademyMetrics` 已由 #4229 落地在 F4 內，與 #3984 是否合併無關；PR 標題仍誤寫規格份數為 39，實際規格內容已是 43）；自然錄音同意的 PG 證據（#4071＋#4074）只驗證「有效 authority 透過外部 PBX 替身的發放與傳遞」，真 PBX ack／finalize 仍未驗；完整叫車 e2e（#4054，C04）在 F4 範圍內完全不存在，該 PR head（`07228799f`，含 #4080 及其父提交 `382c36a4a` 記錄的離線修正）本身同版 hosted run（50703447576／job 156457410654）結果也是失敗（B01／B01-reject 皆 `passed=false`、七項計數皆 0）——`382c36a4a` 的離線修正已完整包含在這次失敗的 hosted 結果中，不是另一版尚待驗證；PR head 之後新增的 commit（`880757c54`）查核時對應 run 50847171779 仍 `in_progress`，尚無可引用結果。這三項缺口均不阻擋凍結 F4 本身，但下游 W7 任務引用這些能力時不得視為已通過。
