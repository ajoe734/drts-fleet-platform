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
