# F4 凍結核對（母卡接回，2026-12-16）

本文件接續 [`voice-r03-f4-preflight.md`](voice-r03-f4-preflight.md)（checkpoint **B** = `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`，10/15 祖先）。母卡 `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211` 於 2026-12-16 讀回時，B 留下的 5 項缺口（編號 6、7、9、10、15）已全數在看板標記 `done` 並取得 `merge_sha`。本文件核對這 5 項是否確實為最終 dev 祖先、重算 B→最終 dev 的測試差異，並記錄目前仍無法凍結的兩項硬缺口（§3、§4）。**本次未凍結 F4，F3（`0fe49a47744d726aae819ca0aeff1a2d9c17ef8d`）仍是唯一有效基線。**

## 1. 十五項依賴 + SMS 前提的祖先核對

`AI_NAME=Claude2 ai-status.sh show <task>` 逐卡讀回，對每筆 `merge_sha` 執行 `git merge-base --is-ancestor "$merge_sha" origin/dev`（2026-12-16 15:2x UTC，`origin/dev` HEAD = `b03b8b9d15861cf9f303e882cc34ddbd09157896`，下稱候選 **F4**）：

| 編號     | 前置任務                                                                               | 看板狀態                         | merge SHA                                                                                                                                                                         | 是否為 F4 祖先      |
| -------- | -------------------------------------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| 1        | `VOICE-R03-CONFIRM-TX-DISPATCH-20261210`                                               | done                             | `79a58f7159164fb0dfb3a6429112633ddf75408f`（看板本體已歸檔，另有後續修復卡 `VOICE-R03-CONFIRM-TX-HOSTED-REPAIR-20261211` done，merge `113121454980da1c5c48bcc49962d65873818bb7`） | 是（兩者皆 exit 0） |
| 2        | `VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210`                                        | done                             | `e8ea9d15d968cb8d2334d0dbe62234053d4b519d`                                                                                                                                        | 是                  |
| 3        | `VOICE-R03-QUALIFICATION-REQUALIFY-20261210`                                           | done                             | `0c84d3253a17231f8d0509260d324b53bef24c4c`                                                                                                                                        | 是                  |
| 4        | `VOICE-R03-HISTORY-ORDER-AUTH-20261210`                                                | done                             | `159cbc10ac3683adc115d6e4dbd8dea6b454c61d`                                                                                                                                        | 是                  |
| 5        | `VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210`                                        | done                             | `b88c58b8cbaf99d5c005a80a1ad6f13f87dfbf24`                                                                                                                                        | 是                  |
| 6        | `VOICE-R03-NATURAL-RECORDING-CONSENT-20261210`                                         | done                             | `59c65d7c50be389d734a69ec584f69de7c1b943b`（#4071）                                                                                                                               | 是                  |
| 7        | `VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211`                                    | done                             | `3bb61778243028c5549a215e81e2ee87670f5fcb`（#3972）                                                                                                                               | 是                  |
| 8        | `VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211`                                           | done                             | `cc243721f04cba1ae4f61650396315de1151a47b`                                                                                                                                        | 是                  |
| 9        | `VOICE-R03-GEO-PORTS-WIRING-20261211`                                                  | done                             | `5c9be2eba3dcce2cb09a5c62ee7e5d40b101bef4`（#4028）                                                                                                                               | 是                  |
| 10       | `VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211`                                    | done                             | `b03b8b9d15861cf9f303e882cc34ddbd09157896`（#4075）                                                                                                                               | 是（此即 F4 本身）  |
| 11       | `VOICE-R03-PR3667-GOVERNANCE-RAG-RELAND-20261211`                                      | done                             | `5b6bd64a5cdc2807ca83104de331d00feaa93bbf`                                                                                                                                        | 是                  |
| 12       | `VOICE-R03-PG-REGRESSION-CI-GATE-20261211`                                             | done                             | `c3c9812b938d410f00ddaedc47ec492e1634cca2`                                                                                                                                        | 是                  |
| 13       | `VOICE-W7-CANCEL-VERSION-20261212`                                                     | done                             | `8a69dd2e09803427b269dfed8bdcf9de47b3e233`                                                                                                                                        | 是                  |
| 14       | `VOICE-W7-PROVIDER-WIRE-OBSERVATION-20261212`                                          | done                             | `1d901642f530d1588100c98acdbb50ffa2f90712`                                                                                                                                        | 是                  |
| 15       | `VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`                                          | done                             | `8e99c96f06200c7ae4e7f10eb2d01b68b1d67f91`（#3968）                                                                                                                               | 是                  |
| SMS 前提 | `VOICE-R03-SMS-BOOKING-RESULT-DELIVERY-20261211`（母卡 `prerequisite_merge_evidence`） | acceptance（SMS 真送仍 pending） | `0a90f52c8d3a04ae22b9c7278c99cef3500796e5`（#3771）                                                                                                                               | 是                  |

全數 16 筆 `git merge-base --is-ancestor` 退出 0。**F4 候選 = `b03b8b9d15861cf9f303e882cc34ddbd09157896`**，與項目 10 的 merge commit 相同（該 PR 是目前 dev 最新一筆）。

## 2. B → F4 的測試差異（接續 B 留下的 6、7、9、10、15 五項缺口）

`git diff --stat e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d b03b8b9d15861cf9f303e882cc34ddbd09157896 -- tests/integration/voice-customer-service/`：6 files changed, 2581 insertions(+), 44 deletions(-)。逐檔核對如下。

| 檔案                                                                    | 異動         | 對應 PR／任務                                                                                                  | B→F4 案數 | 是否吃進 `ci-integ.yml` 的 `*r03-*.integration.test.ts` 收集 |
| ----------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------ |
| `r03-caller-number-admission.integration.test.ts`                       | 新增 392 行  | #4043 `VOICE-CALLER-NUMBER-ADMISSION-20261215`（**非母卡 15 項依賴之一**，但檔名含 `r03-` 故被既有 glob 收集） | 無 → 3    | 是                                                           |
| `r03-geo-ports.integration.test.ts`                                     | 新增 413 行  | #4028，項目 9 `VOICE-R03-GEO-PORTS-WIRING-20261211`                                                            | 無 → 4    | 是                                                           |
| `voice-r03-geo-ordinary-taxi-pickup-align-20261211.integration.test.ts` | 新增 892 行  | #3972，項目 7 `VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211`                                              | 無 → 8    | 是                                                           |
| `r03-natural-recording-consent.integration.test.ts`                     | +418／-44 行 | #4074 `VCS-JOURNEYQA-001-DEV-2`（**非母卡 15 項依賴之一**，但直接延伸項目 6 的同一檔）                         | 16 → 33   | 是（B 時已收集，案數變動）                                   |

另有 `tests/unit/voice-w7-rebook-pg-20261212/w7-rebook/attempt-sequence.ts`、`operation-readback.ts`（新增 fixture，來自 `VOICE-W7-REBOOK-PG-20261212-DEV`／`-DEV-2`）——只供 unit suite 使用，不在上述 PG 整合測試 glob 範圍，對 R03/DBQA 收集無影響。

項目 15（`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`，#3968）在 B→F4 之間**未新增任何 `tests/integration/voice-customer-service/` 檔案**；既有 `w7-r03-handoff-recovery.integration.test.ts` 的 VA-R06 案（13 案，案數未變）仍是其唯一 PG 整合證據，另新增獨立 unit suite `tests/unit/voice-w7-provider-recovery-20261212/recovery.test.ts`（非 PG，不計入本節）。此點與 B 原文件已標註的「VA-R06 資料庫案例只驗部分行為」限制一致，F4 未補足此限制。

**F4 預期的 R03／W7 PG 整合案數**：以 B 的 223 案為基礎，加計本節異動（+3 新檔、+4 新檔、+8 新檔、natural-recording-consent 淨增 17 案）＝ **255 案（15 個 glob 命中檔）＋ DBQA V0147 另計 5 案＝合計 260 案**。此為依 Git 樹靜態展開的預期值，**尚未**對到 F4 實際 hosted 執行結果（見 §3）。

## 3. F4 的 hosted CI 原始結果——仍待執行完成

F4（`b03b8b9d1`）push 到 `dev` 觸發的 `CI (integration trunk)` run **[49830584797](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49830584797)**，2026-12-16T15:17:13Z 建立，查核當下 `status=in_progress`、`conclusion` 為空。本輪只查一次，未 poll、未用 `gh run watch`。**在此 run 完成並讀回 `integration` job 的 DBQA／R03 artifact（`postgres-results.json`、`expected-files.txt`）之前，不得宣稱 §2 的 255/5 預期案數已實跑或通過。**

## 4. 部署證據缺口——無法在 F4（或零差異後續 SHA）取得

- `deploy-dev.yml` 僅 `workflow_dispatch`（需 `source_ref`：publish/release 參照或完整 SHA）或 `push` 到 `publish/v*`；**不會**因 `dev` push 自動觸發。查核當下沒有任何已執行的 `Deploy — Dev` run 的 `headSha` 等於 F4。
- 最近一次 `Deploy — Dev` run：**[49815058723](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49815058723)**，headSha `522aed85f59ecd8604d5c1d7769cadb5ba3674a3`（落後 F4 兩個合併：缺 `59c65d7c5`「清掉只剩測試用舊 tool/port factory」與 `39690c7ab`「VCS-JOURNEYQA-001-DEV-2」兩筆）。`Build & push images`／`DB migration`／`Deploy services`／`Dev health check` 四個 job 皆 success；整個 run 的 overall `conclusion=failure`，失敗點是另一個 job `Candidate SHA operational acceptance`（`No files were found with the provided path: .artifacts/pax-review-shared-order`，與語音無關的 passenger-app 步驟）。
- `git diff --exit-code 522aed85f59ecd8604d5c1d7769cadb5ba3674a3 b03b8b9d15861cf9f303e882cc34ddbd09157896 -- apps packages infra` **退出 1**（非零差異）：9 files changed, 80 insertions(+), 4142 deletions(-)。依候選規則第 2 點「若取後續版本，先驗證零差異」，此 run **不能**引用為 F4 的部署證據。
- 依本卡驗收與 `AGENTS.md`：本任務只記錄既有 hosted 部署結果，**不觸發新的 `deploy-dev.yml` 執行、不改 Cloud Run 設定**。目前沒有任何已執行且與 F4 零差異的部署 run 可記錄——這是真實缺口，需要有部署授權的角色另外以 `workflow_dispatch` 對 F4 完整 SHA 跑一次 `Deploy — Dev`，本卡才能回填 API／`voice-media-worker` revision、native 旗標與 `VOICE_BOOKING_RESULT_DELIVERY`。

## 5. R03-RESP-02 / PR #3743 缺口

- `docs/04-uat/voice-llm-verification-response-r03-20261210.md` 在 `origin/dev` **不存在**（`git show origin/dev:...` exit 128）。該檔目前只在 [PR #3743](https://github.com/ajoe734/drts-fleet-platform/pull/3743)（`state=OPEN`，head `8b3531d5a9f1e4de8ea3aedf9b7da138f4784436`，branch `claude/voice-llm-r03-response-20261210`，`LLM-Agent: Codex`）。
- #3743 的 `statusCheckRollup`：16 success／31 skipped（skip 均為 scope-skip，無 failure），`reviewDecision` 為空字串，`reviews=[]`，`comments=0`。看板上沒有任何 task 追蹤此 PR（`ai-status.json` 全文未見 `pull/3743`）。
- 依母卡驗收第 4 項：本卡不得另建 `voice-llm-verification-response-r03-20261210.md` 以避免跨 PR 複製內容。R03-RESP-02（合併 PR、merge SHA、修前/修後同觸發情境、hosted run/job/artifact、未驗範圍、VCS-DBQA-001 複驗紀錄位置）須在 #3743 合併後，從合併版續寫。
- PR [#3675](https://github.com/ajoe734/drts-fleet-platform/pull/3675) 目前 5 則留言，已有一則連結 R03-RESP-01（commit `70cbd1ec34f`，#3743）並預告 RESP-02；尚無留言連結 RESP-02 固定版本——此步驟同樣待 #3743 合併、RESP-02 寫入並合併後才能執行。

## 6. 本輪結論

F3 仍有效，**F4 本次未凍結**。阻擋凍結的具體缺口：

1. F4 trunk CI（run 49830584797）尚未完成，無法核對 §2 的 255 R03 + 5 DBQA 預期案數是否實跑、零略過。
2. 無任何與 F4 零差異的 `Deploy — Dev` run 可引用，API／`voice-media-worker` revision 與旗標無法回填。
3. R03-RESP-02 的落點 PR #3743 仍未合併，且無 reviewer 核准紀錄，看板無追蹤卡。

本卡只改動本文件（`docs/04-uat/evidence/voice-r03-f4-freeze-check-20261216.md`），未修改 `voice-customer-service-release-candidate.md`、`voice-llm-verification-response-r03-20261210.md`、`voice-customer-service-current-readiness.md`，未部署、未對外留言。
