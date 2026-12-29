# VOICE-W7-JOURNEY-GEO-PG-20261212

37 案的書面 DB 義務與實際測試對照在 [case-index.json](./case-index.json)。
這是 D1 component evidence 索引，沒有任何完整 VA 案通過、凍結 F4、真人、電話、
真地理、D2/D3 或支付成功聲明。原案例規格保持唯讀。

W7 的 31 個正式 domain/repository PG probes 對應 37 案的部分資料庫義務。其中 25 個有託管結果，
另外六個由 [DEV-7](#dev-7-補上的-s05-授權測試) 加入，本索引尚未收錄它們的託管 run。
VCS-JOURNEYQA-001 的 33 案另引用其他 12 個 R03 測試檔的 37 個標題，最新結果是
`hosted_r03_full_suite_383`，對應 run 51573630135，見[R03 引用與最新結果](#r03-引用與最新結果)。
四個 G 案沿用 `hosted_r03_confirmation_rollback_25`，對應 run 48955774805。該次
25 個 probes 全部通過，共有 103 組讀回。B11 的正向與故障 probes 都通過。
較早的 `hosted_r03_receipt_repair_25` 和 `hosted_r03_cancellation_repair_25`
分別對應 48948495975 和 48943873231，各有一項 B11 故障 probe 失敗。
原 20 項、第一輪 25 項及取消診斷的證據保留在 `hosted_r03_original_20`、
`hosted_r03_repaired_25`、`hosted_r03_cancellation_diagnostic_25`。
B11 的跨產品變更、強制 preflight 與後續追蹤紀錄已由 `w7-r03-rebook` 的四項測試證明。
原 F2 compose fixture 的第二筆訂單與 receipt 是 SQL clone，
只能證明讀取與 linking guard，不能當作第二次產品建單成功。
本組新增的兩單 probe 兩次都走正式 prepare/confirm/transaction，沒有 SQL 植入成功收據。

## R03 引用與最新結果

由 VCS-JOURNEYQA-001-DEV-5 加入，成果接回原卡 VCS-JOURNEYQA-001。原卡四個驗收鍵仍待驗。

### 引用規則

- 索引可引用 `tests/integration/voice-customer-service/*r03-*.integration.test.ts`，
  與 `ci-integ.yml` 的 R03 選檔相同。`*` 不跨目錄。
- 標題須與原始碼逐字相符，且在該檔只宣告一次。`it.each` 寫樣板原文，例如
  `VA-C09: an order version committed %s refuses …`，一個樣板涵蓋它的全部資料列。
  由輔助函式以迴圈註冊的標題寫展開後的全文，例如 B11 的 `… / immediate-success`。
- `skip`、`todo` 與註解掉的測試不能引用。同一案不能重複引用同一項。
- `w7-r03-journey-geo` 的每一項仍須列入索引，其他檔只核對被引用的標題。

### 標籤

- `passed_with_independent_readbacks`：該項通過，且同一次 run 的讀回檔有它的資料。
  目前只有 `w7-r03-journey-geo`、`w7-r03-confirmation-continuity` 與 `w7-r03-rebook` 符合。
- `hosted_assertions_passed`：該項在託管 PostgreSQL 通過，但沒有留下讀回檔。
- 案例層的 `probe_status` 與 `assertions_execution_status` 取所引用測試中最弱的一級。
  任何一項引用測試沒有託管標籤時，案例層為 `not_run`，其他測試的標籤與舊 run 仍有效。
- 目前 13 案因含有只有斷言的測試而標為 `hosted_assertions_passed`，原 W7 probe 的讀回仍在。
  VA-S05 為 `not_run`：引用的 13 項中，七項舊測試有標籤，DEV-7 的六項沒有。
- 沒有標籤的 W7 引用也算最弱一級。帳本之前的六個 W7 標籤（`hosted_r03_original_20` 至
  `hosted_r03_confirmation_rollback_25`）只看最近一次，必須是 `passed`。其他名稱的標籤一律拒絕。
  案例層任何含 `pass` 的字樣都要有託管結果，沒有引用測試的案例也不能寫通過。
- 33 案的 `status` 都是 `partial_existing_evidence`。兩種標籤都不是整案通過。

### 綁定的託管執行

完整欄位在 `hosted-evidence.json` 的 `r03_runs.hosted_r03_full_suite_383`。

| 項目          | 值                                                                                                                                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| run／job      | [51573630135](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51573630135)／[159403286916](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51573630135/job/159403286916)，`integration`，成功 |
| artifact      | [17763892686](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51573630135/artifacts/17763892686)，2027-01-07 到期                                                                                         |
| PR head       | `5a971046ef60c02bb814419ed3f34efe56509773`（#4508，DEV-4 候選）                                                                                                                                                       |
| 實際 checkout | `ab431de02a265950efcf45845a4e8904b4ce7205`，PR head 併入 base 的合併提交                                                                                                                                              |
| `GITHUB_SHA`  | `ab431de02a265950efcf45845a4e8904b4ce7205`，這次與 checkout 相同，與 PR head 不同                                                                                                                                     |
| 結果          | 20 檔 383 項，383 通過、0 失敗、0 略過                                                                                                                                                                                |
| 索引引用      | 13 檔 62 個標題，對應 105 筆結果，全部通過                                                                                                                                                                            |
| 原始檔        | zip、job log 與九個解壓檔的路徑、大小、SHA-256 在帳本；檔案在 `.local/vcs-journeyqa-001-dev-5/`，未進版本庫                                                                                                           |

```sh
python3 tests/integration/voice-customer-service/w7-journey-geo/validate-evidence.py \
  --results <artifact>/postgres-results.json \
  --expected-files <artifact>/expected-files.txt \
  --readbacks <artifact>/w7-journey-geo-readbacks.json \
  --checkout-sha ab431de02a265950efcf45845a4e8904b4ce7205 \
  --run-id 51573630135
```

三個檔案須在同一個解壓目錄。驗證器會核對九檔的摘要、被引用測試與其測試輔助檔在
checkout 與目前版本一致、每個引用的結果筆數，以及每個讀回標籤的讀回檔。

DEV-7 修改了 `w7-r03-journey-geo.integration.test.ts`，所以上方命令在目前版本會拒絕。這個 run 有兩種重驗方式：

- 完整核對 62 個引用標題：在 `2b2be54cec81599278d786dccad15236f6c75c42` 的檔案樹執行上方命令，exit 0。
- 在目前版本加上 `--source-ref ab431de02a265950efcf45845a4e8904b4ce7205`，exit 0。這只核對當時的索引與
  25 個 W7 probes，不核對引用標題。

目前版本須取得新的託管結果並在 `r03_runs` 加一筆，舊紀錄保留。

### 仍沒有資料庫測試的書面義務

以下依 `db_obligation` 逐字核對，全部 R03 檔案都找不到對應斷言。逐案完整限制見索引的 `limits`。

- L01：09:00 輪椅預約訂單與收據。現有輪椅請求都被拒絕，沒有成立訂單。
- B02：可售運能檢查。現有測試只核對車型容量表。
- B04：quota 回補。取消的 outbox 事件見[下節](#dev-6-補上的五案測試)。
- B05：取消收據上的費用與 policyVersion。
- C01：預覽取消不產生隱性扣費。沒有測試帶付款或 quota 資料。
- C09：費用、政策或派單版本改變後，以新條件重新確認。現有測試只證明拒絕。
- S05：grant 到期後或真人接手後確認退款。受理後的授權變更見 [DEV-7](#dev-7-補上的-s05-授權測試)。

### DEV-6 補上的五案測試

由 VCS-JOURNEYQA-001-DEV-6 加入，基準是 `origin/dev` 的 `a83b829c744f3a542d2602242522a7b647fe00f4`。
測試在 `w7-r03-case-cancel-obligations.integration.test.ts`，每案一項，標題以案例編號開頭。
索引與帳本尚未收錄這個檔案，所以下列五案在索引的 `limits` 仍是舊內容。
託管結果以該卡 PR 的 `ci-integ` 為準，讀回檔是 artifact 內的 `w7-case-cancel-obligations-readbacks.json`。
合併後由 VCS-JOURNEYQA-001 的後續工作收錄。五案都不是整案通過，原卡四個驗收鍵也不受影響。

| 案例 | 新增的斷言                                                                                                                                                                | 仍未證明                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| L05  | 隔日來電的同一通話內，昨日訂單的遺失物案件與明日訂單改為 09:30 都已提交。兩者的操作編號、確認、連結與完成事件各自獨立，昨日訂單整列不變                                   | 模型的多工作 snapshot                                              |
| L06  | 09:00 與 14:00 兩單都已派車。取消 14:00 後，它的指派與司機任務為 cancelled，司機與車輛保留為 released。`ops` 內沒有任何一列屬於 09:00 單的資料改變                        | 模糊指代與追問，較晚那張由明確的 `booking_ref` 指定                |
| B04  | 取消恰好寫入一筆 `cancel_booking_completed` 事件與一筆 `order.cancelled` 派遣軌跡。`voice.work_item` 與乘客通知 outbox 都沒有新增。重送同一次確認兩次，整個資料庫逐列不變 | quota 回補；事件寫入失敗後的補寫，見下方缺陷                       |
| B07  | 一般客訴建案成功：來源 `phone`、類別 `driver_service`，並關聯本通電話與訂單。開案 timeline 恰好一筆，操作紀錄為 confirmed，案件狀態仍是 `new`                             | 由對話收集類別與內容                                               |
| B08  | 補件後 timeline 恰好多一筆，並有自己的操作紀錄。重送兩次，整個資料庫逐列不變。同品牌的另一通話對這個案件補件回 `RESOURCE_NOT_ACCESSIBLE`，整個資料庫逐列不變              | 確認後、提交前才失去案件權限的情境；案件含內部備註時的乘客可見投影 |

- 案件、改單與取消都不寫 `voice.command_receipt`。它們的已提交紀錄是 `voice.intent`、已使用的確認、
  完成事件，案件另有 `crm.phase1_complaint_pending_commits`。測試逐項讀回這些列。
- 昨日訂單的日期與狀態、同品牌的另一通話、OTP 授權、車輛與司機、預約單派車前的保留狀態都是測試前置，
  在程式碼以 `Fixture:` 標明。保留狀態由 DEV-FIX-2F622F45761AA8DE 處理，測試不斷言它。
- **B04 的產品缺陷，尚未修正。** 完成事件在取消交易提交之後才另外寫入。那次寫入失敗時，訂單已取消，
  重送確認與查詢操作狀態都回成功，事件卻永遠是 0 筆。
  [目標規格](../../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) §6.1
  要求 outbox 與業務結果同一交易寫入。同一段程式也負責建單、改單、建案與補件的完成事件。重現為
  `.local/vcs-journeyqa-001-dev-6/event-lost-after-commit.patch`，未放進測試套件。
- 新增檔案沒有影響舊 run 的重驗。驗證器從該次 checkout 的 commit 取得選檔清單，上方命令在加入本檔後
  仍為 exit 0，不需要另外指定 `--source-ref`。

### DEV-7 補上的 S05 授權測試

由 VCS-JOURNEYQA-001-DEV-7 加入，基準是 `origin/dev` 的 `2b2be54cec81599278d786dccad15236f6c75c42`。
成果接回原卡 VCS-JOURNEYQA-001 的 VA-S05。六項測試都在 `w7-r03-journey-geo.integration.test.ts` 的
`authorization changes after acceptance`。

每項先以正式的 `VoiceBookingCommandService.accept` 取得 `pending` 收據，再只改一項授權，最後由正式的
`VoiceCommandRunnerService.execute` 執行。先前假設授權失效後兩種操作都要拒絕，這與 SD §7.1 不符：
受理後的授權由已封存的 command proof 限定，業務條件不再成立時才把收據寫成 `rejected`。

| 受理後、執行前的改變    | 已受理的建單                                       | 對先前行程的新操作                                                              |
| ----------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------- |
| 不變（對照）            | `succeeded`，一張訂單、一張收據，確認為 `consumed` | 查詢與取消成功；退款通過授權，由政策回 `REFUND_NOT_ELIGIBLE`                    |
| 兩種 grant 到期         | 同對照                                             | 查詢、退款、準備取消，以及確認已回讀的取消，都回 `RESOURCE_NOT_ACCESSIBLE`      |
| 兩種 grant 撤銷         | 同對照                                             | 同上                                                                            |
| 改用新簽發的唯讀憑證    | 同對照                                             | 查詢仍可；退款、取消與受理新命令都回 `VOICE_UNAUTHORIZED_SCOPE`                 |
| 通話改屬另一個營運單位  | `rejected`／`VOICE_SCOPE_FORBIDDEN`，沒有訂單      | 舊憑證的工具呼叫都回 `VOICE_SCOPE_DENIED`，受理新命令回 `VOICE_SCOPE_FORBIDDEN` |
| 通話所屬的 scope 被撤銷 | `rejected`／`VOICE_QUALIFICATION_STALE`，沒有訂單  | 同上                                                                            |

- 規格沒有定義 caller scope。這裡分成呼叫方憑證的權限、通話所屬的 resource scope，以及該 scope 的有效狀態，各測一項。
- 唯讀憑證是另外簽發的一張。原本的完整憑證沒有被撤銷，該項也沒有再使用它，所以不能證明舊憑證失效。
- 每項都重讀命令、收據、確認、intent、session、訂單與工作項目。再次執行，以及成功案例再次送出受理時，
  `voice`、`ops`、`crm`、`admin` 四個 schema 的每一列都不變。
- 被拒絕的操作同樣不改變任何一列。唯一例外是命令完成後確認已回讀的取消：它留下一筆
  `cancel_booking_failed` 事件，自己的 intent 改為 `failed`，先前行程不變。
- 命令仍為 `pending` 時，確認取消會先因 `CONFIRMATION_NOT_ARMED` 被擋。因此命令完成後再試一次，才能看到授權本身的拒絕。
- 既有的「changed control owner/lease blocks new confirmation」測試沒有修改。
- 錄音內容、簡訊碼、商品與服務區查詢是合成資料。到期、撤銷與 scope 變更以 SQL 寫入：
  `apps/api/src` 沒有撤銷 grant 或修改 resource scope 的程式。呼叫方憑證由正式的簽發服務產生。

**發現一項產品缺陷，已由 [DEV-8](#dev-8-修正歷史訂單的跨範圍存取) 修正。** 通話改屬另一個 scope 後，為新 scope 簽發的憑證
當時仍可用舊 scope 的 grant 讀取並取消先前行程，換成另一個品牌也一樣。重現為
`.local/vcs-journeyqa-001-dev-7/grant-crosses-resource-scope.patch`。

| 驗收項或 finding               | 原始碼                                                               | 舊→新結果                                                                   | 命令與證據                                                                | 未驗項                       |
| ------------------------------ | -------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------- |
| 受理後改變授權，已受理命令收斂 | `VoiceBookingCommandService.validate`、`VoiceCommandRunnerService`   | 沒有測試 → 六項通過。讓執行端也要求 grant 時，到期與撤銷兩項失敗            | 本機 PostgreSQL 16.4：該檔 31 項通過、0 略過，`round2/w7-journey-geo.log` | 託管 run，見下方             |
| 失去授權後的新操作被拒絕       | `listActiveIdentityGrants`、`assertVoiceCapabilityScope`、提交時重驗 | 沒有測試 → 通過。分別移除到期、撤銷、憑證權限與提交時檢查，對應測試都會失敗 | `logs/mut-*.log`：九種修改各有測試失敗，未修改的對照組六項通過            | 退款的確認；真人接手後的退款 |
| 重播不重複寫入                 | `VoiceCommandRunnerService.execute`                                  | 移除終態直接回放後，六項都失敗                                              | 同上                                                                      | 兩個執行端同時執行同一命令   |
| owner 與 lease 拒絕            | 既有測試、`w7-r03-handoff-recovery`                                  | 不變                                                                        | 本機：`w7-r03-handoff-recovery` 18 項通過，`round2/handoff-recovery.log`  | 無                           |
| 舊 grant 跨 scope 使用         | `VoiceBookingAuthorizationService`                                   | 缺陷重現：先前行程被取消為 v2                                               | 上述 patch、`logs/defect.log`                                             | 見 DEV-8                     |

證據在主要 checkout 的 `.local/vcs-journeyqa-001-dev-7/`，未進版本庫。本機結果來自本 VM 的私有 PostGIS 容器，
沒有啟動產品服務或 Compose，也不能取代託管結果。本機為縮短時間，以單一 `psql` 套用退款測試的 migration。
`round2/` 的兩份紀錄來自本卡 `74245c5639a84165b83bbd8b911791abd7f3d45c` 與 `origin/dev`
`2ee7146f06ad7bf87180030e0484f78dbed58a8f` 的試合併，測試檔與本版相同。`logs/` 是較早的執行，當時測試檔尚未提交，
只作為修改產品碼後測試會失敗的紀錄。

託管結果以本卡 PR 的 `ci-integ` 為準，選檔沿用 `*r03-*.integration.test.ts`。取得後由 VCS-JOURNEYQA-001 在帳本
`r03_runs` 記錄 run、attempt 與案例數，為六項加上標籤，再提升 VA-S05 的案例層標籤。資料庫證據只計 D1。F4、真實語音與原卡四個驗收鍵仍待驗。

### DEV-8 修正歷史訂單的跨範圍存取

由 VCS-JOURNEYQA-001-DEV-8 加入，基準是 `origin/dev` 的 `4cb2e5b09373499ffa3af5139bdf5cb3a499eaa6`。
成果接回原卡 VCS-JOURNEYQA-001 的 VA-S05，原卡的候選與四個驗收鍵不變。

**現在的規則。** 一張訂單要能證明自己屬於通話目前的 scope，才可以查詢、改單、取消、退款或換車。
同一通電話剛建立的訂單、歷史 grant 列出的訂單都用同一個檢查：`VoiceBookingRepository.findOrdersInSessionScope`。
scope 列可以在編號不變的情況下改給別的品牌、營運單位或租戶，所以編號相同、scope 列沒有更新過，或訂單由同一通電話建立，
都不算證明。訂單要自己寫明下單時的品牌與營運單位。

| 訂單已存的資料                                                | 結果                                                                                                |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 寫明 scope、品牌與營運單位（現在的語音訂單）                  | 編號、品牌、營運單位與租戶都和目前的 scope 相同才可用。只改政策或版本的更新不影響                   |
| 寫明 scope 與營運單位，沒有寫品牌                             | 該訂單自己的受理收據寫明同一品牌時，同上一列；沒有收據就拒絕                                        |
| 寫明 scope，但沒有寫營運單位（以前的語音訂單）                | 拒絕，scope 列沒有更新過也一樣。「沒有營運單位」要明寫成空值才算有寫                                |
| 沒有寫 scope，但寫了品牌與營運單位                            | 品牌、營運單位與租戶都相同才可用。用 grant 查詢時，scope 列還要在簽發後沒有改過，否則要重新驗證身分 |
| 任一項不同、沒有 scope 資料、訂單不存在、scope 停用或已不存在 | 拒絕。同一通電話建立的訂單也一樣                                                                    |

- 語音下單的兩條路徑都要求 scope 仍屬於乘客確認時的品牌與營運單位。準備當時的值存成 `scopeOwner`，
  確認、受理與建單時和已用 `FOR SHARE` 鎖住的 scope 列比對，不同就不建單，也不拿現在的值補。沒有 migration。
  - 提案（`VoiceDomainToolPorts`）：`scopeOwner` 隨提案內容一起受雜湊保護。不同或沒有時，確認回
    `RESOURCE_NOT_ACCESSIBLE`。
  - 換車：取消原訂單之前，準備與確認都先檢查新訂單的 `scopeOwner`。新訂單不能成立時，原訂單不會被取消。
  - 正式命令：`VoiceBookingDraftService` 把 `scopeOwner` 寫進草稿快照。草稿版本與受理證明都只能新增，證明裡的快照雜湊
    綁定這份草稿。`VoiceBookingCommandService.validate` 在受理與執行時各比對一次，不同或沒有就回
    `VOICE_QUALIFICATION_STALE`；已受理的命令以拒絕結案一次，不建單。
  - 訂單把同一個 `scopeOwner` 寫進 `ops.phase1_owned_orders.record` 的 `brandId` 與 `operatingUnitId`，
    這是既有讀取端已在使用的 JSON 欄位。
  - 租戶不必另存：`voiceOrdinaryRuntimeMappingSchema` 不接受帶租戶的 scope，所以語音訂單的租戶一定是空的。
- `VoiceBookingRepository.listActiveIdentityGrants` 每次讀取都重新比對，沒有剩下訂單的 `booking_access` 與
  `refund_access` 不回傳。簽發 grant 時也只收通過比對的訂單。
- 確認交易內以 `FOR SHARE` 鎖住 scope 列直到提交。訂單列維持最後才鎖（SD §7.1），並由提交時的版本比對保護。
- 已提交的操作再次確認時，只回傳該操作自己的結果，不新增任何一列。通話已改屬別的 scope 時也一樣，
  訂單本身仍不能查詢。
- 影響：以前的語音訂單沒有寫營運單位，AI 一律不能再查詢或異動，須轉人工。本次沒有回填舊資料，因為舊訂單沒有
  可以證明當時營運單位的紀錄。上線當下尚未完成的舊提案、舊草稿與已受理的舊命令也沒有這份紀錄，會被拒絕，
  乘客要重新確認一次。
- `apps/api/src` 沒有更新 scope 列的程式，也沒有會改寫 `voice.session.resource_scope_id` 的程式。測試以 SQL 模擬。

資料庫測試在 `r03-history-order-auth.integration.test.ts` 的
`VCS-JOURNEYQA-001-DEV-8 orders of a scope that the call has left`。W7 檔沒有新增標題，只在既有的
S05、B10 與 L08 的案例內加入斷言：

- 「calls moved」與「revoked refund grant」：加入新 scope。
- 「changed control owner/lease」：準備後 scope 改給別的品牌、營運單位或租戶，停用，消失，以及確認等待期間改變，都沒有建單。
  沒有 `scopeOwner` 的舊提案，不論 scope 有沒有改給別人都沒有建單。只改 `granted_by` 時照常建單一張。
- 「revoked after acceptance」：受理後 scope 改給別的品牌、營運單位或租戶，命令都以拒絕結案一次，沒有訂單。沒有 `scopeOwner` 的
  舊命令，不論 scope 有沒有改給別人也一樣。同一 scope 另一筆已確認但未受理的命令，受理時拒絕，不寫入任何一列。
- 「with valid grants」：受理後只改 `granted_by`，命令仍完成一次。
- S05 與 L08 下單後另核對訂單寫明品牌與營運單位。

舊命令的情況是模擬的：草稿不寫 `scopeOwner`，受理那一次跳過 `validate`，執行時用正式的檢查。
換車的四種組合（取消或新建的確認，新訂單沒有 `scopeOwner` 或 scope 已改給別的營運單位）也在 `r03-history-order-auth` 檔，
以已派車的計程車走正式的準備、複誦與確認。拒絕取消時，原計程車留在 `assigned` 的 v1；拒絕新訂單時，原單維持已取消的 v2，
沒有第二張訂單。兩種拒絕都只改語音自己的紀錄。`voice-w7-rebook-preflight-20261212/workflow.test.ts` 另有記憶體版。

審查退回兩次。首輪退回 `8099b23b0ec61e8fc2503f2c5b82dc009bb793ec`（F1、F2），第二輪退回
`f77548180ec7b223693e636c97c636c63ae5e8dc`（R1、R2）。`round5/` 是目前版本的結果，`round4/` 是舊版重現與提交前的結果，
`round3/` 是第二輪候選的結果。

| 驗收項或 finding                                | 原始碼                                                            | 舊→新結果                                                                                                                                                                                                                 | 命令與證據                                                                           | 未驗項                                               |
| ----------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| R1：受理後 scope 改給別的營運單位，命令仍建單   | `VoiceBookingCommandService.validate`、`VoiceBookingDraftService` | `f77548180e`：命令 `succeeded`，新單位多一張訂單。新版：以 `VOICE_QUALIFICATION_STALE` 結案一次，沒有訂單。沒有 `scopeOwner` 的舊命令也一樣；單位沒變的新命令仍完成一次                                                   | `round4/old-f775-r1.log`、`round5/w7-full.log`                                       | 託管 run                                             |
| R2：舊提案沒有 `scopeOwner` 時拿現在的單位補    | `executeConfirmedProposalEffect`                                  | `f77548180e`：scope 改給別的單位後確認仍為 `ok`。新版：`RESOURCE_NOT_ACCESSIBLE`，沒有訂單、收據或關聯。新提案在單位沒變時仍建單一張                                                                                      | `round4/old-f775-r2.log`、`round5/w7-full.log`                                       | 同上                                                 |
| 同類：乘客確認後、受理前 scope 改給別人         | `VoiceBookingCommandService.validate`                             | `f77548180e`：改品牌或單位後仍可受理。新版：受理拒絕，不寫入任何一列                                                                                                                                                      | `round4/old-f775-accept.log`、`round4/old-f775-r2-brand.log`、`round5/w7-full.log`   | 同上                                                 |
| 同類：換車的新訂單不能成立，原訂單仍被取消      | `qualifyReplacement`、`executeConfirmedProposalEffect`            | `f77548180e`：新訂單沒有 `scopeOwner` 時，原計程車仍被取消並釋出派車，之後還能以現在的單位建立新訂單。新版：停在取消的確認，原單留在 v1；取消後才發現時，新訂單被拒絕。scope 已改給別的單位時，兩版都由原單自己的檢查拒絕 | `round5/old-f775-rebook-pg.log`、`round5/hist-new.log`、`round4/old-f775-rebook.log` | 託管 run                                             |
| 第二輪候選讓「Voice audio offline list」失敗    | `tests/e2e/voice-audio/api-db/dispatch.test.ts`                   | `f77548180e`：假資料庫沒有回答 `findOrdersInSessionScope`，240 項失敗，本機清單漏跑。新版：該目錄四檔 349 項通過                                                                                                          | `round5/api-db.log`                                                                  | 託管 run                                             |
| F1：scope 列直接改成別的品牌後，舊 grant 仍可用 | `findOrdersInSessionScope`                                        | `8099b23b0e`：仍可查詢。新版：列表、查詢、準備與確認改單或取消都拒絕，重新驗證身分也不開放，訂單留在 v1。改成別的營運單位、別的租戶或移除租戶也一樣。只改政策與版本時，寫明品牌與單位的訂單仍可取消一次                   | `round3/old-8099.log`、`round3/hist-new.log`                                         | 託管 run                                             |
| F2：同通訂單在租戶不符或缺資料時仍可用          | `listSessionBoundOrderIds`、`keepOrdersInSessionScope`            | `8099b23b0e`：scope 改給租戶或別的營運單位、訂單失去 scope 資料，三種都仍可查詢。新版：查詢、列表與已複誦的取消都拒絕，訂單留在 v1。scope 未變時可以取消，提交為 v2                                                       | 同上                                                                                 | 同上                                                 |
| 只憑 scope 編號、更新時間或同一通電話放行       | `findOrdersInSessionScope`                                        | `25ae97466f`：scope 列沒有更新過時，只寫編號的訂單仍可使用。新版：缺品牌或營運單位就拒絕，歷史訂單與同通訂單都一樣，補齊後可用                                                                                            | `round3/old-25ae.log`、`round3/hist-new.log`                                         | 同上                                                 |
| 建單時保存品牌與營運單位，缺權威資料時不建單    | `executeConfirmedProposalEffect`、`VoiceCommandRunnerService`     | `25ae97466f`：兩條路徑都沒有寫營運單位，命令路徑也沒有寫品牌。新版：兩條路徑都寫入。scope 改屬別人、停用或消失時不建單                                                                                                    | `round3/w7-a.log`、`round3/w7-b.log`、`round3/mutants.txt`                           | 同上                                                 |
| 舊 grant 不能跨 scope、品牌、租戶存取           | `keepGrantsInSessionScope`                                        | `4cb2e5b093`：通話改屬別的 scope 後仍可查詢，已複誦的取消提交為 v2。新版全部拒絕。被拒的確認只留下自己的失敗紀錄，其餘拒絕不改任何一列                                                                                    | `logs/old-confirm.log`、`round3/hist-new.log`                                        | 同上                                                 |
| 退款不能跨 scope                                | `refund_access` 經同一讀取點                                      | 準備退款回 `RESOURCE_NOT_ACCESSIBLE`；已複誦的退款回 `IDENTITY_REQUIRED`，付款資料不變，PSP 呼叫 0 次                                                                                                                     | `round3/w7-a.log`                                                                    | 同上                                                 |
| 同 scope 查詢與異動保留，命令只收斂一次         | `listAuthorizedOrderIds`、`resolveOrderMutationAuthorization`     | 回到原 scope 後可以改單與取消，各提交一次；重送與換 scope 後重送都不新增任何一列                                                                                                                                          | `round3/hist-new.log`                                                                | 同上                                                 |
| 撤銷、逾期、用途不符、資料不足                  | `listUsableBookingGrants`、`findOrdersInSessionScope`             | 逐項拒絕，恢復後又可用                                                                                                                                                                                                    | 同上                                                                                 | 同上                                                 |
| 交易期間 scope 改變                             | `FOR SHARE OF r`                                                  | 租戶或營運單位改變、scope 撤銷、通話搬移先開始時，確認會等待並拒絕；確認先開始時，scope 的更新要等它提交。拿掉鎖時四項失敗                                                                                                | 同上、`round3/mutants.txt`                                                           | 正式環境的並行量                                     |
| 索引缺託管回執不得寫通過                        | `validate-evidence.py` 的 `check_labels`                          | `74245c563` 誤標的索引：舊版 exit 0，新版 exit 1。本版索引 exit 0。六次歷史 run 重播的輸出與修改前逐字相同                                                                                                                | `logs/validator-old-new.log`、`logs/validator-historical.log`、索引單元測試          | 帳本之前的六個標籤只有名稱與結果，沒有綁定原始檔摘要 |

- 逐項拿掉一個檢查的修改各有測試失敗，未修改的對照組全過（`round3/mutants.txt`；`scopeOwner` 的檢查在 `round5/mutants.txt`）。
- 索引尚未引用這些新標題。VA-S05 的 `limits` 仍寫著「Open defect」，`case-index.json` 不在本卡的寫入範圍，
  由原卡取得託管結果後一併更新。
- 證據在主要 checkout 的 `.local/vcs-journeyqa-001-dev-8/`，未進版本庫。本機結果來自本 VM 的私有 PostGIS 容器，
  不能取代託管結果。資料庫證據只計 D1。

### 查過但不引用的測試

- `e03681c450d8358426ef91100e564f5b546baf34` 在 `w7-r03-handoff-recovery` 加入的測試處理
  乘客等待真人時掛斷。它們沒有真人接手、grant 到期或 scope 改變，不符合 S05。
- `e193891683518ffcf4942bb6402f8decdcd9c041` 加入的 `agent-relay-media-order.test.ts`
  驗證媒體接續順序，沒有資料庫，也不在 R03 選檔內。
- `w7-r03-handoff-recovery` 的 `VA-H09` 也證明接手後受理命令收斂，屬 VCS-TELEPHONY-001。S05 改引用
  `w7-r03-handoff-pending-proof` 的同類測試。

| Finding                                | 原始碼                                               | 舊→新結果                                                                                      | 命令與證據                                                                    | 未驗項                                  |
| -------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------- |
| 索引只能引用單一測試檔                 | `validate-evidence.py`：`is_r03`、`declared_titles`  | `r03-history-order-auth` 的既有測試加進 VA-S01，舊版以 `Unexpected test source` 拒絕，新版接受 | `.local/vcs-journeyqa-001-dev-5/logs/before.log`；`w7-evidence-index.test.ts` | 無                                      |
| 不存在的標題、重複引用、R03 以外的檔案 | `titles_in`、`declared_titles`、`Duplicate citation` | 各有負向測試；擷取的標題與 artifact 的 383 個實際標題雙向相符                                  | `w7-evidence-index.test.ts`                                                   | 非 Prettier 排版的宣告不支援            |
| 沒有讀回檔的測試不得標成有獨立讀回     | `check_labels`、`check_readbacks`                    | 新增 `hosted_assertions_passed`；標籤錯誤會被拒絕                                              | 同上                                                                          | 無                                      |
| 託管結果綁定                           | `check_citations`；帳本 `r03_runs`                   | 舊版只對 W7 一檔核對標題、讀回與原始碼；新版對全部引用核對，另核對九檔摘要與帳本 SHA           | 上方命令 exit 0；`logs/hosted-after.log`                                      | artifact 到期後只能用已下載的原始檔重驗 |
| 歷史 `--source-ref`                    | `main` 的 `source`                                   | 六次保存的 run 重播，輸出與退出碼和修改前逐字相同                                              | `logs/historical-before.log`、`logs/historical-after.log`                     | 無                                      |
| 33 案的限制與現況不符                  | `case-index.json`                                    | C08 至 C11、S01、S05、B11 及另外 14 案補上實際斷言；已證明的限制移除，其餘逐條保留             | 索引的 `assertions`、`limits`、`tests`                                        | 上方清單與各案 `limits`                 |

## 證據與版本

[hosted-evidence.json](./hosted-evidence.json) 保存完整 checkout/run head SHA、
run/job/artifact URL、真 PG 命令、退出狀態、原始小型 zip/log 的既有絕對路徑、大小與 SHA-256。
不複製既有大檔。Ledger 保存各次測試來源的內容 hash，歷史 checkout 以該次原始碼驗證。

- DBQA run `48230547413` / job `148053860424` / artifact `16248673968`：
  5 passed、0 skipped，exit 0；實際 checkout 為
  `b7c4698fa877facc6e85df415d5e8ed342e71a72`，不是 run head
  `0831d52db54b3509f71f9bd084944bf42933e2d2`。
  這五案是 A06/R02/R04/R07/R08，保留為回歸來源，不給本組 37 案整案 credit。
- F2 compose run `48190712412` / job `147919748304` / artifact `16231453900`：
  checkout `7d9ce081a90d29c5b3683b668270a64cee49ed98`，3 passed、0 skipped，exit 0。
- 原 PR [#3817](https://github.com/ajoe734/drts-fleet-platform/pull/3817) 保留為 owner 分支。
  原組合 draft [#3819](https://github.com/ajoe734/drts-fleet-platform/pull/3819) 的
  `9de025c2f5909cb3a608529091b7bcef34521c1f` 保留不動。
  **draft PR 的 candidate gate 會跳過完整 CI**，不能把其排隊狀態稱為 PG 待跑。
- 已用原 workflow 的 `workflow_dispatch` 啟動
  [run 48907673101](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48907673101)，
  immutable 組合 SHA `eeb518fdbf633d72ae4c8ed723b2d59e6499a643`，含 20 probes、
  #3783 gate 與 #3794 修復。GitHub-hosted integration job
  [150451275645](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48907673101/job/150451275645)
  已完成，R03 exit 1。PostgreSQL 16.4、PostGIS 3.4.3；29 項中 16 通過、13 失敗、0 跳過。
  W7 通過 13、失敗 7，確認交易 suite 失敗 6，SMS suite 通過 3。
  已下載 [artifact 16594082947](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48907673101/artifacts/16594082947)
  並核對 SHA-256、完整收件檔案、exact titles 與 13 組獨立讀回。失敗 probes 無讀回。
  其中 C07 的跨 session 確認與零交易、G08 的過期／穩定識別，以及 G11 的
  去回程、上下車和跨 session 隔離均有通過的部分資料庫斷言。
- W7 六項於確認時拒絕。正式 `ServiceAreaService.evaluate` 的最小重現確認原座標落在
  `TPE_STATION_PICKUP_BLOCK`，改用同服務區內的可上車 synthetic 座標。L01/B02 第二次
  prepare 的同 task/field 由正式 repository 提升解析版本，fixture 改用讀回版本。
  新 run 已通過更正時間後的 09:00 建單斷言；六項原受座標阻擋的 probes 全部進入確認，
  其中指定取消仍在後續版本斷言失敗。
- 確認交易 suite 的 6 項失敗發生於 `resolveDispatchQueueState` 讀取未初始化的
  `complianceFlags`。上游組合 [run 48904027528](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48904027528)
  的 R03 產物已驗到 6 個 TX 與 3 個 SMS 測試全部通過、零跳過，該次 checkout 未收錄 W7。
- 修正版 [run 48926234209](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48926234209)
  使用 immutable 組合 `238af5a94f4543cd47a35cffa144adfede414033`，以 9 項通過的
  上游 checkout 為基礎。[integration job 150494397041](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48926234209/job/150494397041)
  已完成。PostgreSQL 16.4 / PostGIS 3.4.3，完整 R03 共 34 項，31 通過、3 失敗、零跳過、
  exit 1。W7 有 22 項通過並附獨立讀回，確認交易 6 項、SMS 3 項全數通過。
  [Artifact 16599977141](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48926234209/artifacts/16599977141)
  的 ZIP hash、完整三檔收件清單、25 個精確 title、checkout／workflow SHA 與實際退出碼已核對，
  三項失敗的讀回保留在 ledger。
- #3794 已合入 `dev`（merge SHA `113121454980da1c5c48bcc49962d65873818bb7`）。
  07:05 UTC 觀測時 `dev` 為 `9dad10d422aea7c17a53d8feaccfe832f4631907`，仍缺
  #3783 的 R03 gate。#3783 待 #3828 錄音綁定 producer 合入後續接。原 #3817 保留，候選仍需正常 CI。
  #3811 已提供 C07、G08、G11 的 in-memory 契約回歸，PG 斷言仍使用本索引的
  hosted 讀回。[#3811 案例與驗收邊界](https://github.com/ajoe734/drts-fleet-platform/blob/d9560b38f42b3bcee06656416ed584d522ca642d/tests/fixtures/voice-no-pbx-acceptance/README.md#f4-handoff-to-existing-d2-harness-3752)

## 執行與邊界

本 VM 不啟 DB、Docker、產品或 browser server。PG suite 只接受
`UV_BOOKING_TEST_DATABASE_URL`，不 fallback 到一般 `DATABASE_URL`。
隔離子資料庫使用正式 migrations 的 voice/runtime 最小集合（含 V0056 相關欄位片段），
另套 V0036 與 V0145；不是全 migration-chain rollout 證據。
`postgres-harness.ts` 列出完整順序；seed 只有 synthetic session/admission 與 expiry/fault 狀態。

地圖 provider 是 synthetic stub；VoiceLocationService、V0147 repository、confirmation、
OwnedMobilityService、ComplaintService 與 knowledge SQL 未 mock。
車輛供給、tenant quota、runtime 音訊與 LLM 未接入。退款新增 probes 重用
`tests/unit/pax-qa-20261009/payment-postgres-harness.ts` 的完整正式 migration runner，
使用正式 bind/capture 服務建立前置金流狀態，沒有 SQL 插入成功退款收據。
退款的 PSP、已完成旅程依賴與 gateway authorizedOrderIds 為明示 fixture；
refund grant、prepare/confirm、PaymentRefundService／Repository、ComplaintService
及 billing／journal 讀回均為正式實作。退款資料庫版本另逐 probe 保存。
Artifact 保存實際 `git HEAD`、workflow SHA、run ID、PostgreSQL/PostGIS 版本及逐測試 SQL readbacks。
`afterEach` 的 status 可能仍為暫態，**最終 pass 只看 JSON reporter**。

本機可重跑索引核對（不建立服務）：

```sh
python3 tests/integration/voice-customer-service/w7-journey-geo/validate-evidence.py
```

下列命令會核對原 run 的 exact titles、全部 R03 檔案、13 組通過的讀回及當時
test/harness 版本，並因該次 R03 失敗回傳 exit 1：

```sh
python3 tests/integration/voice-customer-service/w7-journey-geo/validate-evidence.py \
  --source-ref eeb518fdbf633d72ae4c8ed723b2d59e6499a643 \
  --results <artifact>/postgres-results.json \
  --expected-files <artifact>/expected-files.txt \
  --readbacks <artifact>/w7-journey-geo-readbacks.json \
  --checkout-sha eeb518fdbf633d72ae4c8ed723b2d59e6499a643 \
  --run-id 48907673101
```

修正版 run 48926234209 用同一命令，三個 artifact 路徑換成該次下載檔，
`--source-ref` 與 `--checkout-sha` 同時改為 `238af5a94f4543cd47a35cffa144adfede414033`，
`--run-id 48926234209`。預期 exit 1，22 個通過的 probes 均有獨立讀回。
Run 48955774805 也用歷史方式驗證，`--source-ref` 與 `--checkout-sha` 都是
`f0cdd5550501e49c305d3c6363e06f5bf5307d7a`。預期 exit 0，四套 R03 suite 共 36 項通過、零跳過。
目前版本的驗證命令見[綁定的託管執行](#綁定的託管執行)。
驗證器同時核對 artifact 內的 task ID、run ID、實際 checkout SHA 及 `GITHUB_SHA`。
以上 `workflow_dispatch` 的兩個 SHA 相同。若不同，用 `--github-sha` 指定經核對的事件 SHA。

## 驗收與未解 finding

本節記錄 2026-12-12 各次 run 當時的狀態。B11 等案的現況以[R03 引用與最新結果](#r03-引用與最新結果)和索引為準。

B09／B10 三項 probe 都在 run 48926234209 通過並附獨立讀回。前一 anchor
`855a5f283` 尚未接入 paymentRefund，無退款 PG fixture。

- B09：`prepare_refund` read-only、review_required／submit_refund_review，確認後
  一筆審核案件／intent／resource link／application event receipt；PSP refund 及
  readRefund 零呼叫，charge／billing／refund journal 不變。
- B10：eligible_auto 確認，正式退款 journal 與 synthetic PSP receipt，兩 authority
  狀態及 voice actor；payment same-key 與 confirmation replay 不重複退款。
- B10 拒絕：prepare 後 grant 撤銷或政策上限縮緊，PSP 零呼叫、無 refund key、
  confirmation 未 consumed、無 committed intent／resource link。

gateway 授權清單／PSP stub 邊界與尚未覆蓋的政策版本切換、payment／voice 兩交易間
crash 恢復列在 case-index。

B11 的同產品預覽在 run 48926234209 與診斷 run 48938757006 都保持原單及業務筆數。
兩個 probe 取消後的 SQL 與 JSON 版本仍為 v1，預期 v2。診斷 run 繼續執行後取得下列讀回。

- 分開確認的正向 probe 讀到獨立的新訂單、各自 succeeded 的取消與建單 operation
  投影，且舊單取消保留。`command_receipt` 只有原建單與重訂各一筆，取消由 committed
  intent 投影。最終業務讀回為 2 orders、2 receipts、2 links、3 consumed confirmations。
- 故障 probe 在 replacement receipt 寫入前收到預期的注入 transport rejection，舊單
  的取消投影維持 succeeded。重訂 operation 投影為 `accepted`、`resourceRef=null`，
  觸發獨立的空投影斷言失敗。後續公開 `get_operation_status`、intent／回滾筆數、armed
  confirmation、無成功事件與同 proposal retry/replay 斷言未執行。

`handlePrepareBookingChange`、`handlePrepareBookingCancellation` 及建單是不同 action
路徑；測試安排順序不表示產品會強制 preflight，也不是九人座／輪椅跨產品可售性。
SQL 錯誤封裝、正式持久化補償追蹤與跨產品可售性仍為驗收缺口。

### B11 無提交收據的 operation 投影

最小重現使用 `prepare_booking`、正式確認和 `failNextConfirmationWrite`，在
`INSERT INTO voice.command_receipt` 注入 transport rejection，再使用獨立連線經
`findOperationReceiptByExecutionRef` 讀取重訂 operation。V0086 將 `voice.intent.status`
預設為 `collecting`，V0147 保留這個預設，`createOrGetTaskIntent` 依賴它。
`mapOperationReceiptRow` 僅在 receipt 缺失且 intent 為 `drafting`／`qualified` 時回 null，
`collecting` 落入 `accepted`。`handleGetOperationStatus` 優先採這一投影，診斷 run 在
呼叫公開工具前已停止。SD §7.1 的 durable accepted 需要先寫入 `pending` receipt；
修正須相容既有 `collecting` 資料、保持真實的已受理／已提交投影，並按正式 schema 校準
測試中對 `drafting` 的字面假設。產品映射超出 W7 write scopes。

[PR #3836](https://github.com/ajoe734/drts-fleet-platform/pull/3836) 候選
`ee817450dd02ebb04a0cd61c69f150ce7bfa9c45` 讓新建單 task 明寫 `drafting`，並排除
沒有 receipt 的既有 `collecting`、`drafting`、`qualified` 投影。此為原始碼核對，
需用下方 hosted 對照驗證正式 schema 中的 public status、回滾與重試。

跨產品可售性與正式 preflight 由 `VOICE-W7-REBOOK-PREFLIGHT-20261212` 負責，
部分成功追蹤由 `VOICE-W7-REBOOK-FOLLOWUP-20261212` 負責，擴充 PostGIS 回歸由
`VOICE-W7-REBOOK-PG-20261212` 負責。這些驗收仍列於原 B11 案例邊界。

### 取消未推進訂單版本

最小重現走正式確認：建一筆可取消訂單 v1、以 v1 預覽並確認取消，再按
`booking_ref` 直接查 `ops.phase1_owned_orders` 的 `status`、`aggregate_version`
與 JSON `aggregateVersion`。結果為 cancelled v1。指定兩單的窄投影同時讀到
09:00 單仍是 created v1，後續的整列對照、收據比對及取消 intent 斷言未執行。

SD §7.5 要求以單調的 aggregateVersion 為權威，取消適用同一 UoW／版本保護。
`VoiceDomainToolPorts.executeConfirmedProposalEffect` 透過
`OwnedMobilityService.cancelOwnedOrder` 在 row lock 內重驗版本與費用。取消呼叫
`persistOrderWorkflow`，其 order upsert 未更新 `aggregate_version`。同 repository
的 `updateOrderWithCas` 會同步更新欄位與 JSON，但該取消路徑未使用。
修正由原 task `VOICE-W7-CANCEL-VERSION-20261212` 的 [PR #3829](https://github.com/ajoe734/drts-fleet-platform/pull/3829)
處理。候選 `7c97f6bcd54566d0feb3a9954e43ae83299c6626` 在取消的 row lock 內呼叫
`updateOrderWithCas`，相同交易仍持久化取消的 workflow 變更。W7 三項版本斷言要求 v2，
使用 soft assertion 讓版本失敗時繼續執行獨立收據、重訂與故障回滾斷言。

- 舊版診斷 [run 48938757006](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48938757006)
  固定 checkout `1b23a6a3b33569e532735b2260dd6f16040c997f`，產品與 workflow 沿用
  48926234209，涵蓋當時全部三個 R03 suites。[Integration job 150528214949](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48938757006/job/150528214949)
  與 [artifact 16605056842](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48938757006/artifacts/16605056842)
  已核對。PostgreSQL 16.4／PostGIS 3.4.3，R03 31 通過、3 失敗、零跳過、exit 1。
  W7 22 通過均有獨立讀回；三項 v2 斷言維持失敗，故障 probe 另有空 projection 斷言失敗。
  14:00 單只變成 cancelled v1，09:00 單整列及兩筆原建單收據均不變，已獨立驗到取消
  intent committed 與 operation succeeded。
- 修正版 [run 48943873231](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48943873231)
  固定 checkout `cf79d75ae8da4023de5c40d2f21884ff679cdf1f`，包含 #3829 修正與
  [#3828](https://github.com/ajoe734/drts-fleet-platform/pull/3828) `7379caa656ab750317a079798c493b207b7efbb1`
  的錄音綁定 producer。W7 測試與兩份 harness 內容一致，原 workflow 檔案一致，
  glob 涵蓋當時全部四個 R03 suites，另含已進 `dev` 的 `r03-pr3667-reland`。
  [integration job 150542013438](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48943873231/job/150542013438)
  的 [artifact 16606915853](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48943873231/artifacts/16606915853)
  顯示 R03 35 通過、1 失敗、零跳過、exit 1，W7 24 項通過皆有獨立讀回。
  L06／B04／C12 的 SQL 欄位確認只有 14:00 單取消至 v2，09:00 單整列、兩筆原建單收據維持原值，
  取消另有 committed intent 與 succeeded operation。B11 正向的獨立取消與重訂也通過。
  B11 故障重現 `accepted` 且沒有 resource 的重訂投影，在呼叫公開狀態工具前停止。

### #3836 hosted 對照

Supervisor 已派送 [run 48948495975](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48948495975)，
固定 checkout `de803ca812e01af0470de8712a0fa2448bdf81d2` 直接接在 `cf79d75ae8da4023de5c40d2f21884ff679cdf1f`。
`git diff --name-status` 只列 `voice-booking.repository.ts` 及 `operation-receipt.test.ts`，
兩檔與 #3836 候選逐 byte 相同。四個 R03 suites、workflow、兩份 harness 和 86 案規格皆逐 byte 相同。
四個收件路徑與檔案 SHA-256 見 ledger 的 `rebook_receipt_repair_dispatch`。

[Integration job 150556103960](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48948495975/job/150556103960)
的 [artifact 16606903543](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48948495975/artifacts/16606903543)
同樣為 R03 35 通過、1 失敗、零跳過、exit 1。兩個 artifact 均來自 PostgreSQL 16.4／PostGIS 3.4.3。
驗證器核對 ZIP 解出的四檔、25 個 W7 exact titles、24 個通過項目的讀回、checkout SHA 與
`GITHUB_SHA`。兩組原始結果都是 exit 1；依上方命令分別指定原 run、artifact 與 `--source-ref`。

- B11 正向通過。兩次 preview 保留原整列與業務筆數。獨立確認後，舊單維持 cancelled v2，
  SQL 欄位及整列 JSON 都讀到 v2，兩個 operation 各自 succeeded 並指向不同訂單，保留兩筆建單收據。
- B11 故障進到公開 `get_operation_status` 為 `drafting` 且 `resource_ref=null`；正式 repository
  回 null，重訂 intent 仍為無綁單的 `drafting`，舊單仍 cancelled v2，重訂 order、link、receipt
  及 receipt-linked audit 的獨立筆數皆為零。測試以 `armed` 比對 `voice.confirmation.state`，
  實際讀到 `awaiting_answer` 而停止。缺少完成事件與同 proposal retry/replay 斷言尚未執行。

### B11 確認回滾的持久化狀態

正式 `VoiceConfirmationService.markProposalReadbackCompleted` 以 V0147 的 `awaiting_answer`
與 playback sequence/generation 持久化已聽完回讀。`respondToProposalConfirmation` 在同一交易內
消耗確認並呼叫 `onConfirmed`；receipt write 失敗時回滾到同一確認狀態。既有 R03 TX fault probe
也核對 `awaiting_answer`，並在兩組對照皆通過。

修正版用同一 `confirmation_id` 和 `proposal_id` 讀回注入前後的狀態、sequence 42、generation 1，
保留正式公開狀態、零交易筆數與成功事件為零的斷言。重試加 replay 須回傳同一新單，最後只留下
一組重訂持久化列及一個 `create_booking_completed`。原 workflow 的
[run 48955774805](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48955774805) 使用
`f0cdd5550501e49c305d3c6363e06f5bf5307d7a`，以 48948495975 的組合 checkout 為父提交，
唯一差異是本 probe 所在的 W7 檔，內容與原 PR 的測試相同。
[Integration job 150578768317](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48955774805/job/150578768317)
以相同 glob 在 PostgreSQL 16.4／PostGIS 3.4.3 執行四套 R03，36 通過、0 失敗、0 跳過，
exit 0。[Artifact 16610654495](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48955774805/artifacts/16610654495)
的 ZIP hash、checkout／workflow SHA、完整收件清單、25 個 W7 exact titles 和讀回皆已核對。

- 注入失敗後，舊單整列維持 cancelled v2；公開狀態為 drafting 且 resource 為 null，
  正式 repository 回 null。重訂 intent 無綁單，order／link／receipt／audit 及完成事件均為零。
- 同一 confirmation／proposal 在失敗前後都讀到 `awaiting_answer`，playback sequence 42、
  generation 1。重試和重放回傳同一筆新單，只有一組 order／link／receipt／audit
  及一個 `create_booking_completed`。整體為 2 orders、2 receipts、2 links、3 consumed。
- 同組合的 [typecheck job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48955774805/job/150578768311)
  在平台後台導覽 unit test 的 `resolveNavRouteHref` 讀取 `href` 失敗。這次 D1 component
  驗證採用已完成的 PostGIS step，原 #3817 的正常候選 CI 仍須取得。

| Finding／驗收項                                  | 原始碼與修改位置                                                                                                                | 驗證結果／證據                                                                                      | 未驗項與修正邊界                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 逐案對照                                         | `case-index.json`；fixtures `expected_effects`                                                                                  | 37 個 title/tool/DB 義務、25 個 exact test titles；本輪檢查見 ledger                                | 斷言描述不等於執行結果；逐案 limits 保留                                                     |
| B09 退款送審 fixture                             | `handlePrepareRefund` → `PaymentRefundService` → `ComplaintService`                                                             | Run 48926234209 一項通過，6 組讀回                                                                  | synthetic PSP／gateway                                                                       |
| B10 自動退款與拒絕 fixture                       | `PaymentRefundRepository`／billing V0115                                                                                        | Run 48926234209 兩項通過，分別有 7／12 組讀回                                                       | 無 real PSP、跨交易 crash 或政策版本 rollout 證據                                            |
| B11 獨立取消／重訂與第二交易故障                 | `cancelRebookFixture`、`failNextConfirmationWrite`、`markProposalReadbackCompleted`                                             | 48948495975 故障 probe 在確認狀態斷言失敗。48955774805 的正向、回滾、零事件與同提案重試／重放皆通過 | 跨產品可售性、正式複合 preflight、持久化補償追蹤仍缺                                         |
| 指定兩單取消                                     | `handlePrepareBookingCancellation`／`cancelOwnedOrder`                                                                          | 48943873231 及 48948495975 均通過 14:00 cancelled v2，09:00 整列、兩筆原建單收據完整比對            | 資源釋放、取消 outbox 與 quota 待驗                                                          |
| 歷史 SHA 誤歸屬                                  | `hosted-evidence.json`                                                                                                          | 原始 checkout log 確認 b7c4698，zip digest 與 GitHub 相符；非產品修復，不適用舊版失敗 probe         | 不冒稱此 run 執行於 F2 純產品 SHA 或目前候選                                                 |
| G03 原子性與歷史                                 | `VoiceLocationService.executeConversationalResolve`；`VoiceBookingRepository.upsertLocationTask` / `invalidateProposalsForTask` | 原 run 的順序式 CAS/失效 probe 通過，附 SQL 讀回                                                    | 兩次呼叫未共用交易；未證明並行原子失效，也無持久化撤銷歷史；產品修復不在本 task write scopes |
| `case_indexed_hosted_postgis_component_evidence` | W7 suite、harness、index、ledger                                                                                                | 48955774805 完整 R03 36 項通過、exit 0。25 個 W7 probes 均有讀回並對應 37 案                        | 逐案驗收限制保留，之後仍須凍結 F4 重跑                                                       |
| `independent_candidate_review_ci_and_dev_merge`  | 原 PR #3817；reviewer Claude2                                                                                                   | 原 PR 等待同 SHA review、正常候選 CI、dev merge                                                     | 正常 R03 CI 需 #3783、#3829、#3836 進入整合基線                                              |

先前 20-probe 本機 checks：scoped TypeScript、ESLint 與索引核對 exit 0；Vitest 載入
20 tests / 20 skipped（exit 0，只證明收集與缺 URL 時不連 DB）；`git diff --check` exit 0。
先前 23-probe 結果記錄於 ledger 的 `refund_probe_round`；本輪 25-probe checks
見 `b11_component_round`。收集檢查不給 PG credit。
logs 位於 canonical `.local/w7-journey-geo-*-round2.*`。
前輪 full-root TypeScript 在 120 秒 timeout，沒有 root typecheck pass 聲明。
本輪 scoped TypeScript、ESLint、Prettier、37 案／25 title 索引、兩份 artifact hash 與逐案
結果比對、`git diff --check` 皆通過。更新後的 suite 本機收集 25 項，未提供 DB URL，25 項全跳過。
