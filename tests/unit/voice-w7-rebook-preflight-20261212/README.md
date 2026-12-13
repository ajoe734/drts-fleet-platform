# VOICE-W7-REBOOK-PREFLIGHT-20261212 換車預查與兩次確認

依據 VA-B11 與 VCS-CHANGE-001。原 #3817 同產品案例和收據測試保留。本輪從 `0c84d3253a17231f8d0509260d324b53bef24c4c` 重現，實作與測試版為 `6de248ce2dc8b07c64dff0620af9923c57ce7b8f`。交審提交另加本文件。完整候選 SHA 以任務 handoff 和 PR head 為準。下列問題由 owner 在本輪離線檢查發現，尚無獨立審查結論。

## 乘客能確認的範圍

- 在同一通話內，`get_booking` 讀取已授權原單，換車時將其 `replacement_task_ref` 當作 `prepare_booking_change` 的 `task_ref`。沿用後者回傳的 `task_ref` 呼叫 `prepare_booking`，帶入指定產品與需求。原單版本、乘客條件、通話與資格範圍必須相符。更正需求後必須重新預查。
- 通過預查才可 `prepare_booking_cancellation`。第一次權威覆誦說明取消期限、已知費用或費用不確定性、原單不會自動恢復、新方案須另行確認且建單及派車均無保證。第一次同意只取消原單。取得原單成功收據後，第二次須覆誦新單並取得新的肯定回答。取消後若重訂資格失效，回報原單已取消和重訂失敗，保留兩筆操作供查詢。
- 正向案例為企業派遣原單換成可售的三人即時計程車。六人輪椅車缺少正式能力證明，必須保留原單並交人工處理。一般原單修改與單獨取消另有正向案例。換車請求已成立的同一通話、同一原單，不能藉省略參照或重送先前的單獨取消繞過預查。

## 驗收紀錄

程式檔名相對於 `apps/api/src/modules/voice-booking/`。下表的 U、R、T 對應下方命令。日誌名稱相對於任務工作樹的 `.local/voice-w7-rebook-preflight-20261212/`。實作版為上列 `6de248ce2`，候選重跑結果另見 handoff 的 `final-*.log`。

| 觸發情境或驗收項                               | 原始碼依據與修改位置                                                                                                                                                                                            | 舊版重現與修正結果                                                                                                                                                         | 命令、版本、退出碼與證據                                                                                                                                                         | 限制                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 六人輪椅需求仍產生原單修改，且能預備獨立取消   | `voice-domain-tool-ports.ts` 的 `VoiceDomainToolPorts.executeToolCall`、`handlePrepareBookingChange`、`prepareReplacement`、`prepareRebookCancellation`                                                         | `0c84d3253` 產生 `change_booking`、無換車參照、可繼續取消。實作版要求預查，拒絕省略參照、降低人數或改報不可售車種                                                          | 舊程式加 `preflight.test.ts` 執行 U，退出 1，`before.log`。最初參照斷言用 `rebook_ref`，定稿沿用 `task_ref`。實作版 U 退出 0                                                     | 沒有保留車輛或推定有大型車可派                       |
| 工具參數影響既有 19 項契約                     | `packages/contracts/src/voice-agent-tools.ts` 的 `VOICE_BASELINE_SYSTEM_INSTRUCTIONS`                                                                                                                           | `88844c127` 起的參數擴充使 VOICE-LLM-01 失敗。`74c4b02ff` 沿用既有欄位，工具目錄保持相容                                                                                   | `voice-llm-redesign` 回歸退出 1，`regression1.log`。修正後子集 21 項退出 0，`regression2.log`。實作版 R 退出 0                                                                   | 初跑另有兩個檔案缺 S3 相依，與契約失敗分開處理       |
| 更正方案預查失敗，舊覆誦仍可取消               | `voice-rebook-preflight.ts` 的 `beginPreflight`、`latestRequest`、`verifiedBinding`                                                                                                                             | `74c4b02ff` 舊方案仍生效。`be75caebe` 先在通話鎖下記錄新嘗試，使失敗的更正也能取代舊預查                                                                                   | U 指定 `workflow.test.ts -t 'supersedes a previously'` 退出 1，篩掉 28 項，`before-correction.log`。修正後 U 30 項退出 0，`unit2.log`                                            | 未實測 PG 併發鎖                                     |
| 乘客開口導致播放代次遞增，或普通摘要缺原單編號 | `voice-rebook-confirmation.ts` 的 `canConfirmRebookStep`、`voice-confirmation.service.ts`，對照 `NativeVoiceRoute.handleBargeIn`                                                                                | `3b85548bc` 誤擋新回答，且普通摘要嘗試查換車事件。實作版拒絕較舊代次與重用回答，無原單的普通摘要不查換車事件，實際取消仍須有原單                                           | U 指定 `workflow.test.ts -t 'qualifies another product'` 退出 1，篩掉 34 項，`before-generation.log`。R 失敗 1 項，退出 1，`regression.log`。修正後子集 56 項退出 0，`rerun.log` | 語音來源及播放完成以測試資料提供                     |
| `voice_w7_rebook_preflight_20261212_evidence`  | `qualifyReplacement`、`qualificationHash`、`VoiceConfirmationService`、`VoiceBookingRepository.findConsumedProposalConfirmation`、`voice-booking-change-tools.ts` 與 `voice-booking-create-tools.ts` 的替代入口 | 實作版驗證不同產品、兩筆意圖與 `operation_ref`、兩次授權與確認、兩筆收據及冪等重送。拒絕錯單、舊版、過期、失去租約或授權、覆誦缺證、資格或費用變動。取消後重訂失敗不報成功 | 實作版 U 39 項、R 362 項均退出 0，無跳過。T 各項退出 0，見 `implementation-*.log`                                                                                                | D1 離線證據。未執行 PG、真實派車、電信、瀏覽器或部署 |
| `same_sha_independent_review_ci_dev_merge`     | 本任務候選分支與目標 `dev` 的 PR                                                                                                                                                                                | 待 Claude2 獨立審查、同版 CI 和合併紀錄                                                                                                                                    | 由 candidate lifecycle 綁定交審 SHA，合併 SHA 另記                                                                                                                               | 未驗。離線結果與單一 PG 測項均不足以驗收 VA-B11 全案 |

## 重跑方式與邊界

從 repo 根目錄執行。U 為本任務測試，R 為相關既有回歸，T 涵蓋測試引入的正式程式、變更檔案與差異檢查。

```bash
t=tests/unit/voice-w7-rebook-preflight-20261212
v=apps/api/src/modules/voice-booking
files=("$v"/{voice-booking.repository,voice-confirmation.service,voice-domain-tool-ports,voice-rebook-preflight,voice-rebook-confirmation}.ts packages/contracts/src/voice-agent-tools.ts "$t"/*.ts "$v"/voice-booking-{change,create}-tools.ts)
regression=(tests/unit/{voice-customer-service,voice-w7-rebook-receipt-20261212,voice-llm-redesign-20261207,voice-confirmation-readback-wiring-20261209,audit-voice-application-regression-20261018/{voice-domain-tool-ports,qualified-readback-composition}.test.ts})
# U
timeout 120s pnpm exec vitest run --maxWorkers=2 "$t"
# R
timeout 180s pnpm exec vitest run --maxWorkers=2 "${regression[@]}"
# T
timeout 150s pnpm exec tsc --project "$t/tsconfig.json" --incremental false --noEmit
timeout 120s pnpm exec eslint "${files[@]}" --max-warnings=0
timeout 60s pnpm exec prettier --check "${files[@]}" "$t/tsconfig.json" "$t/README.md"
git diff --check origin/dev...HEAD
```

- `fixture.ts` 使用正式工具解析、`VoiceBookingDraftService.qualifyResolved`、`ServiceProductService`、`ServiceAreaService`、確認狀態轉換及收據投影。儲存、已核實來電電話、訂單寫入與後續傳送使用替身。沿用 V0086、V0147 的意圖、提案、確認與事件結構，未修改 migration。正式 PG 行為限 GitHub 隔離環境驗證。
- 本機 R 在 `run` 後加 `--config .local/voice-w7-rebook-preflight-20261212/vitest.offline.ts`。該檔沿用根設定，僅將缺少連結的 `@aws-sdk/client-s3` 指到 pnpm 已安裝的 3.1094.0 實體套件。未改共用依賴或跳過檔案。
- 另以 `tsc` 探查所有 `voice-*.ts`，退出 2。初次缺 `nodemailer` 宣告且有兩處 TS2774，後者已修正。使用離線型別快取後，未變更的 `remote-smtp-mail.transport.ts` 第 109、110 行仍報 TS2375、TS2769，見 `type-interim.log`、`type2.log`。T 的型別結果僅涵蓋本任務匯入範圍。

## 2026-12-13 退修紀錄 · PR #3887

首審人為 Codex，審查版本為 `8ddf5b1375abacaf06a7fa029ecfbb521ec09168`，generation 為 `80677ce2037b44b08a6a71fe54e8fa3a`。上方為首輪原始紀錄。依據為語音對話工具契約 §§2、3.3、5.2、6.1、6.3 與驗收表 VA-B11。下表修正版為程式與測試提交 `4c1aacdc0fec1eec4a9bb9f5becb7bdc65379dc8`，尚未交審。

- 舊版重現提交 `c7e4f91a046294a6ebf570c60d12c23ea4415376` 僅增加測試。與首審版比對 `git diff --exit-code 8ddf5b137 c7e4f91a0 -- apps packages` 退出 0。下列 B 命令呼叫正式 gateway、授權服務和工具埠，7 項失敗，2 項對照通過，無跳過。其中 1 項失敗是本輪追加的第二步撤權。
- 證據目錄 D 為 `/home/lupin/workspace/drts-fleet-platform/.local/voice-w7-rebook-preflight-20261212/repair-8ddf5b137/`。下表窄測日誌位於 D。修正版整體日誌、`commands.txt`、`versions.txt`、`results.txt` 位於 D 下的完整修正版 SHA 目錄。舊版 review 證據另存於 D 的同層 `8ddf5b1375abacaf06a7fa029ecfbb521ec09168/20261213T130635Z/verification.md`。
- `fixture.ts` 以替身提供 capability 驗證結果、語音事件、既有授權資料、儲存、訂單寫入及後續傳送。實測 `VoiceToolGatewayService`、`VoiceBookingAuthorizationService`、`VoiceDomainToolPorts`、`VoiceConfirmationService` 及原有正式可售性與資格判斷。依 V0086、V0147 的 JSONB evidence、grant、link、intent、receipt 欄位，無新增 migration。未執行真實 PG 鎖競爭、媒體、電信、瀏覽器或部署。

| 首審觸發情境或驗收項                          | 正式依據與修改處                                                                                                                                                                                                                                                          | 舊版重現與修正版結果                                                                                                                                                                                                                                      | 命令、退出碼與證據                                                                                                                                              | 未驗項與限制                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1. 取消回答的晚到 item 觸發重訂               | `voice-agent-tools.ts` 的 `nativeConfirmationUtteranceSchema`、`voice-confirmation.service.ts` 的 `markProposalReadbackCompleted` 與 `respondToProposalConfirmation`、`voice-rebook-confirmation.ts` 的 `playbackAnswer` 和 `canConfirmRebookStep`                        | 原版同 epoch 加入 `item:late_for_2` 後建單一次。新版第一步先用合約規定的單一來源確認，第二步加別名被拒，建單零次。兩步各檢查 caller、回音、slot、播放次序與代次、來源、回應和工具呼叫。先前已消耗的回答不能換名再用。兩個新回答可成功，重送只取成功收據。 | B 退出 1，`before.log`。A 於 `6ba7d730c` 退出 0，8 過、42 篩除，`answer.log`。修正版 U2、C 均退出 0。                                                           | #3818 的來源產生端未在本分支交付，無原生證據時拒絕換車確認。C 僅驗 API 組合。       |
| 2. 不帶 task_ref 的輪椅、超大行李及更正       | `vehicle-eligibility/booking-requirements.ts` 的 `validateBookingRequirements`、`voice-rebook-preflight.ts` 的 `requiresReplacement`、`voice-domain-tool-ports.ts` 的 `handlePrepareBookingChange`                                                                        | 原版兩種需求可改單並繞過預查取消，已覆誦的舊方案也能在更正後取消。新版只回換車要求。同單的行李、時間或下車點更正會取代舊計畫。普通修改、獨立取消與他單照常。                                                                                              | B 退出 1，`before.log`。M 於 `7669b6a3b` 退出 1，8 過、F09 失敗、49 篩除，`change.log`。修正版 U2 退出 0。                                                      | R2 的 F09 尚需更新舊契約斷言，詳見下節。                                            |
| 3. gateway 列出原單後、確認交易入口撤權       | `voice-rebook-confirmation.ts` 的 `hasRebookAccess`、`voice-booking.repository.ts` 的 grant、link、intent 及 receipt 查詢、`voice-domain-tool-ports.ts` 的取消後連結處理                                                                                                  | 原版只在交易外查一次，撤權後仍可取消或建單。新版在交易內重讀並鎖定授權資料，兩步分別拒絕，取消產生的連結不能替代失效授權。有效 grant、獨立連結或相符收據可用，其他通話的連結與收據不可用。                                                                | B 退出 1，`before.log`。G 於 `7669b6a3b` 有 2 敗、13 過，退出 1，`access.log`。於 `44cc326c1` 有 15 過，退出 0，`access-new.log`。兩次各篩除 37 項。U2 退出 0。 | 儲存替身記錄交易 executor，未驗 PG 真實撤權併發時序。                               |
| 3a. 既有連結的 intent 為空                    | `upsertCallResourceLink` 的 COALESCE 會補上本次取消 intent，故已有同通話連結時保留原歸屬                                                                                                                                                                                  | `d1c94e914` 取消後合法連結失效，不能覆誦新單。修正版可完成兩步。                                                                                                                                                                                          | L 退出 1，10 過、1 敗、23 篩除，`link-before.log`。L2 退出 0，15 過、19 篩除，`link-after.log`。                                                                | 連結更新用儲存替身。                                                                |
| 4. 只改人數卻失去預約及三件行李               | `owned-mobility.service.ts` 的企業單、`voice-rebook-preflight.ts` 的 `originalPickupTime`、`originalLuggageCount`、`originalConditions`、`requestProjection`、`matchesOriginalRoute`、`matchesRequest` 與 `voice-domain-tool-ports.ts` 的清單、單筆查詢、預查、鎖單及重訂 | 原版回建立時間，即時零行李仍可取消。新版清單與單筆回原預約，缺值、快照矛盾或未要求更動的條件不符即拒絕。測試啟用預約商品後可保留原預約及三件行李，也可明示改成即時一件。原單鎖定時或取消後資料漂移均拒絕寫入下一步。                                      | B 退出 1，`before.log`。P 於 `4dfc4c20e` 退出 1，12 敗、2 過、51 篩除，`trip-before.log`。修正版 U2 退出 0。                                                    | 預約正例使用正式 ServiceProductService 加入可售測試商品與政策，未宣稱正式環境可售。 |
| `voice_w7_rebook_preflight_20261212_evidence` | 上述正式入口及 `review.test.ts`、`workflow.test.ts`、`preflight.test.ts`                                                                                                                                                                                                  | U2 與 C 各 73 過，Q 24 過，均無跳過。R2 有 361 過、1 敗、無跳過。                                                                                                                                                                                         | U2、C、Q、T 各退出 0，R2 退出 1。見修正版 SHA 目錄下的 `unit.log`、`composed.log`、`qualification.log`、`regression.log` 和 T 日誌。                            | 尚未滿足。須修復 F09、重跑並交獨審。                                                |
| `same_sha_independent_review_ci_dev_merge`    | PR #3887 目標 dev                                                                                                                                                                                                                                                         | 首審版 CI 49104959218、49104959261 不能沿用。                                                                                                                                                                                                             | 新版未 handoff，待同一候選重驗。                                                                                                                                | 未有新版獨審、CI 或 dev 合併證據。未驗收 VA-B11 全案。                              |

### F09 擴充單檔範圍前的失敗紀錄

`tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts` 的 F09 在第 888–913 行用輪椅加超大行李準備改單，接著直接確認 `String(chgPrepUnsupported.data.proposal_ref)`，預期於確認時拋出 `BOOKING_REQUIREMENTS_UNSUPPORTED`。首審版 R 的 362 項全過。修正第 2 項後不再核發可執行改單提案，該測試第 372 行附近的確認替身以 `"undefined"` 查無提案，在寫入 status 時出錯。前後兩輪 R2 只有此項失敗。未修改該檔，未放寬正式檢查。

需將這段案例獨立，以正式預查要求、無修改提案、未核實不能取消及原單未變為斷言。保留後段普通行李與上車點編輯、取消費未知及版本漂移回歸，讓它們在沒有待處理換車的情境執行。取得範圍後重跑 U2、C、Q、R2、T。

### 退修重跑命令

沿用上節的 t、v、files、regression 變數與 T。下列舊版重現以表列版本的測試執行。C 以 `git merge-tree --write-tree HEAD f8243cf8fc9c500f8a2a8a49faadcb608c51a1f9` 產生無衝突 tree `f2504bad65768e3fe6398ead9b9a54b69a235baa`。Vitest 僅在記憶體載入該 tree 與修正版有差異的 API／contracts 來源，實際載入 `voice-confirmation.service.ts`。分支未合入 #3818。配置檔 `vitest.composed.ts` 存於修正版證據目錄，`vitest.offline.ts` 沿用首審版證據目錄的小型設定。兩者放在工作樹的 `.local/voice-w7-rebook-preflight-20261212/`，以工作樹根目錄設定解析。

```bash
cfg=.local/voice-w7-rebook-preflight-20261212
unit=(timeout 120s pnpm exec vitest run --no-cache --maxWorkers=2)
"${unit[@]}" "$t/review.test.ts" # B
"${unit[@]}" "$t" -t 'alias|fresh answer|grant revocation never|older answer|authorization|expired grant' # A
"${unit[@]}" "$t" tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts -t 'without task_ref|ordinary edits|F09: persists|six wheelchair|without a task hint' # M
"${unit[@]}" "$t" -t 'grant|authorization|fresh answer|without task_ref|ordinary edits' # G
"${unit[@]}" "$t" -t 'original trip|reserved trip' # P
"${unit[@]}" "$t/review.test.ts" -t 'independent order access|watermark|without task_ref' # L
"${unit[@]}" "$t/review.test.ts" -t 'independent order access|grant|watermark|without task_ref' # L2
"${unit[@]}" "$t" # U2
"${unit[@]}" --config "$cfg/vitest.composed.ts" "$t" # C
"${unit[@]}" --config "$cfg/vitest.offline.ts" tests/unit/voice-r03-{qualification,confirm-tx-dispatch}-20261210 # Q
timeout 180s pnpm exec vitest run --no-cache --config "$cfg/vitest.offline.ts" --maxWorkers=2 "${regression[@]}" # R2
```

中途檢查另列。首個 T 型別檢查於 `61b04b5b5` 退出 2，清單查詢缺少 timing，詳見 `first-tsc.log`。改用共用投影後 `310fce912` 退出 0，詳見 `second-tsc.log`。R2 第一次以符號連結載入設定，因相對匯入無法解析退出 1，未執行案例，見 D 下的 `regression.log`。以工作樹內的小型設定檔重跑，`310fce912` 的 `regression-retry.log` 與修正版的 `regression.log` 均僅餘 F09。

## 2026-12-13 F09 補驗 · PR #3887

接續 `dcf85f31084481c913c21b505c14ed75af4e426f`，測試提交為 `535dbbc766a918fb2545ed7a223897f9687199ce`。僅拆分 `f05-f06-f08-f11-fixes.test.ts` 中的 F09，並讓儲存替身可依通話讀回已寫入的事件。比對 `4c1aacdc0` 的 apps、packages 和本任務原有 TypeScript 測試，差異為空。首審四項修正和 #3817 收據回歸均保留。

| 觸發情境或驗收項                              | 正式依據與修改處                                                                                                                             | 舊版重現與新結果                                                                                                                                                                                                                              | 命令、退出碼與證據                                                                                                                                | 未驗項與限制                                                                                     |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 首審第 2 項，未帶 task_ref 的輪椅加超大行李   | `VoiceDomainToolPorts.executeToolCall` → `handlePrepareBookingChange` → `requiresReplacement`，對照 `validateBookingRequirements` 與工具契約 | 首審版搭配新 F09 仍導向 `present_confirmation`，缺少 `requires_rebooking` 和版本。新程式搭配舊 F09 在第 913 行因確認不存在的提案失敗。新版回傳換車要求、原單編號與版本、非空 task_ref，下一步僅有 `prepare_booking`，沒有 effect 或改單提案。 | 舊程式對照退出 1，1 敗、1 過、5 篩除，見 `reviewed.log`。舊 F09 退出 1，1 敗、5 篩除，見 `repro.log`。新版退出 0，2 過、5 篩除，見 `narrow.log`。 | 舊程式對照在記憶體載入首審版有差異的六個 API 和契約檔。                                          |
| 換車尚未預查即取消                            | `handlePrepareBookingCancellation` → `latestRequest`，帶回參照時進入 `prepareRebookCancellation`                                             | 同通話帶回或省略 task_ref 均得到 `unavailable` 和 `CAPABILITY_UNAVAILABLE`。全程無提案寫入、無改單或取消呼叫。每一步比對原單深拷貝，含需求、狀態及 aggregateVersion。                                                                         | 新 F09 和 R2 均退出 0，見 `narrow.log`、`regression.log`。                                                                                        | `makeHarness` 的 `listApplicationEvents` 模擬 V0147 同通話事件讀取，訂單、確認與持久化用原替身。 |
| 一般改單、費用未知與版本漂移                  | 另一個 F09 使用獨立的 `makeHarness`，走普通改單及取消入口                                                                                    | 明確得到 `change_booking`，確認後保留兩件行李與上車點。未知費用不宣稱免費，版本與費用改變後確認回 `ORDER_VERSION_CHANGED`，訂單仍為 created。                                                                                                 | 新舊正式程式對照中普通編輯均通過。新版 R2 退出 0。                                                                                                | 未連線查費或派車。                                                                               |
| `voice_w7_rebook_preflight_20261212_evidence` | 上述兩個 F09 及首審四項的完整回歸                                                                                                            | U2 73/73、C 73/73、Q 24/24、R2 363/363，四組均無跳過。C 使用 #3818 的 `f8243cf8f` 合成 tree `519fcef02dd75b05b852fe2be88c203c0a0f2cce`，載入 `voice-confirmation.service.ts`。                                                                | U2、C、Q、R2、T、F09 型別、ESLint、Prettier 和差異檢查均退出 0，見 `commands.txt`、`results.txt`、`versions.txt` 及各項日誌。                     | R2 有既有轉接替身缺少 `getDialogueSnapshotRestoration` 的警告。僅有離線證據，待獨審。            |
| `same_sha_independent_review_ci_dev_merge`    | #3887 → dev，交審 SHA 以 PR head 及 handoff 為準                                                                                             | 待 Codex 同版獨審、必要 CI 與 dev 合併。                                                                                                                                                                                                      | 由 GitHub bus 收錄新候選的結果及另列的合併 SHA。                                                                                                  | 未在 VM 執行 PG、伺服器、瀏覽器、電信、付費服務或部署。VA-B11 全案尚未驗收。                     |

證據位於 `/home/lupin/workspace/drts-fleet-platform/.local/voice-w7-rebook-preflight-20261212/f09-dcf85f310/`。窄測、`before-result.txt` 與新增的兩個設定檔在此目錄，首審程式對照與整體重跑日誌在測試提交完整 SHA 子目錄。第一次窄測因 `@nestjs/common` 連結失效退出 1，零案例，見 `before.log`。依 `dependency-links.txt` 在隔離工作樹使用已快取的同版相依後才取得 `repro.log`，未修改共用相依。沿用上節兩個 Vitest 設定和逾時，將新增的設定檔也放入 `$cfg`。F09 的型別設定繼承根 tsconfig，僅指定該測試作為入口。

```bash
f=tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts
files+=("$f") # 上節 T 的 ESLint 及 Prettier 加查此檔
"${unit[@]}" --config "$cfg/vitest.offline.ts" "$f" -t 'F09:' # 舊、新 F09 窄測
"${unit[@]}" --config "$cfg/vitest.reviewed.ts" "$f" -t 'F09:' # 新 F09 對照首審程式
timeout 150s pnpm exec tsc --project "$cfg/tsconfig.f09.json" --incremental false --noEmit
```
