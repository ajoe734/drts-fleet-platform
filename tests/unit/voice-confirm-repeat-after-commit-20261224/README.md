# VOICE-CONFIRM-REPEAT-AFTER-COMMIT-20261224

來電者說「好」，訂單已寫入，但結果沒有傳回。來電者再答一次時，舊版說「還不能確認」或
「已過期」。修正後改為告知訂單已成立，並說明既有收據的內容；資料仍只有一筆。

本卡只在本機用真 PostgreSQL 驗證，沒有付費呼叫、部署或手動觸發 workflow。
**本卡通過不代表付費模擬或實機通話通過。**

## 原因

有兩層，只修一層不夠：

1. **API**（`voice-confirmation.service.ts`）：提案已成立時，只有 `confirm` 會讀收據。`unclear`、
   `reject`、`correct` 都落到 `CONFIRMATION_NOT_ARMED`。過了提案期限還會把已成立的提案標成
   `expired`。
2. **worker**（`native-voice-route.ts`）：第一次確認還在等結果時來電者又開口，worker 會停用這份提案。
   之後任何回答都在本機回 `PROPOSAL_EXPIRED`，不會送到 API。另外，回答無法判斷或來電者沉默時，
   worker 直接重問或轉真人，沒有先查是否已成立。

## 修正

- API：提案已成立時，`unclear` 和 `confirm` 一樣只讀收據，不寫入任何資料。`reject`、`correct` 保留
  `CONFIRMATION_NOT_ARMED`（既有 `w7-dryrun-replay-precheck.test.ts` 固定了這個錯誤碼），訊息改為
  「已送出，這次回答沒有取消或更改」。四種回答都不再把已成立的提案標成過期。通話、擁有者、租約與真人
  等候的檢查仍在前面；換車授權在讀收據時照舊核對。
- worker：記住「確認已連同證據送出，而 API 還沒說沒有成立」的提案。只有這些提案會多查一次收據，
  查詢一律用不帶證據的 `unclear`，因此不可能成立訂單。四個時機會查：
  - 提案已在本機停用，來電者又回答；
  - 來電者說「不要」或要更正，API 回 `CONFIRMATION_NOT_ARMED`；
  - 準備重問之前（證據遺失、無法判斷、答覆太長或混入回音）；
  - 來電者沉默，準備轉真人之前。
- 查到收據時，結果多一段 `receipt_instruction`，要主模型說明已成立、編號與狀態，不得說未確認、
  已過期或已取消。來電者說「不要」或要更正時，另外指出既有的取消、更改工具與轉真人；仍須重新覆誦
  並取得同意，系統不會自動取消。
- 查不到收據時，照原本的流程重問、拒絕或轉真人。查詢失敗時回報結果未知，不說已過期。

「過期提案不得讀到收據」解讀為**沒有成立就過期**的提案。已成立的提案過期後，同一通電話仍可讀到
收據；`confirm` 原本就是如此。

## 逐項證據

「舊版」是 dev `70d08b13d` 的兩個原始檔，搭配本卡同一份測試，載入時替換，沒有改動工作目錄。
PG 指 `tests/integration/voice-customer-service/confirm-repeat-after-commit.integration.test.ts`。

| 驗收項                         | 舊版 → 修正版                                                                                                                                 | 測試                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 先在最新 dev 重現              | 重現。連線中斷：再答得到 `CONFIRMATION_NOT_ARMED`；被插話：再答得到 `PROPOSAL_EXPIRED`，API 沒有收到                                          | PG                                          |
| 再答同意、不明確、再次失去證據 | 聽不到已成立 → 得到收據與說明                                                                                                                 | PG「reply dropped」「reply overtaken」      |
| 再答「不要」或要更正           | 聽不到已成立 → 得到收據，並列出取消、更改、轉真人；訂單狀態不變                                                                               | 同上                                        |
| 訂單、派單、付款各一筆         | 再答前後，`voice`、`ops`、`crm`、`billing` 中與這通電話有關的資料列完全相同（對話狀態兩表除外）。訂單 1、收據 1、稽核 1、派單工作 1、付款列 0 | 同上                                        |
| 依既有規則取消                 | 告知已成立 → `prepare_booking_cancellation` → 覆誦 → 同意後才變成 `cancelled`                                                                 | PG「cancels only through…」                 |
| 沒有證據仍不得成立             | 相同：沒有證據的同意 0 筆，重問後明確同意 1 筆；直接送出仍回 `CONFIRMATION_SOURCE_AMBIGUOUS`                                                  | PG「never stored」                          |
| 別通電話、別的提案、過期提案   | 相同：`RESOURCE_NOT_ACCESSIBLE`、`CONFIRMATION_NOT_ARMED`、`PROPOSAL_EXPIRED`，回覆都不含訂單編號                                             | PG、`api-receipt.test.ts`                   |
| 尚未覆誦時的提示               | 相同：`CONFIRMATION_NOT_ARMED` 與 `present_confirmation` 指引                                                                                 | 同上，及既有 `voice-not-armed-present-hint` |
| `VOICE-CONFIRM-LOST-EVIDENCE`  | 測試未修改，全部通過                                                                                                                          | 既有測試                                    |
| 來電者沉默                     | 直接轉真人 → 先查收據並告知                                                                                                                   | PG、`worker-receipt.test.ts`                |

付款列為 0 是正常的：電話訂單向司機付款，不會建立線上付款資料。

舊版對照（失敗案數／總數）：

| 還原的檔案 | PG      | 單元    |
| ---------- | ------- | ------- |
| 兩個都還原 | 21 / 25 | 50 / 97 |
| 只還原 API | 20 / 25 | 13 / 97 |
| 只還原路由 | 20 / 25 | 37 / 97 |
| 修正版     | 0 / 25  | 0 / 97  |

舊版在 PG 仍通過的 4 案都是「不得改變」的對照：既有取消流程、過期提案、沒有證據、別的提案。

變異檢查：在兩個檔案各改壞一處，共 23 種，單元測試每一種都有失敗。

## 執行紀錄

環境是本 VM、PostgreSQL 16 加 PostGIS 3.4 的容器，每次建立並刪除自己的資料庫。紀錄檔在主工作區
`.local/voice-confirm-repeat-after-commit-20261224/`，不提交。以下回歸都在 `f65c79aca` 執行，之後只改了
本卡 PG 測試的失敗訊息與這份說明；PG 測試改完後已重跑。

| 範圍                                                 | 結果                                                 | 紀錄                             |
| ---------------------------------------------------- | ---------------------------------------------------- | -------------------------------- |
| 本卡 PG 測試                                         | 25 案通過                                            | `pg-new.log`                     |
| 本卡單元測試                                         | 97 案通過                                            | `unit-new.log`                   |
| `voice-*`、`audit-voice-*`、`unattended-voice-pilot` | 8,290 案通過，1 案失敗（下述），260 案略過，2 案待辦 | `reg-unit1.log`～`reg-unit3.log` |
| `tests/integration/voice-customer-service`           | 414 案通過，3 案失敗（下述），4 案略過               | `reg-integration.log`            |
| 其他直接引用這兩個檔案的測試                         | 137 案通過                                           | `reg-other.log`                  |
| 型別（worker、本卡測試）、eslint、prettier           | 通過                                                 | 無                               |

4 案失敗都與本卡無關：

- `voice-readback-length-20261224/readback.postgres.test.ts` 的更改行程一案得到 `readback_too_long`。
  兩個檔案還原成舊版後，失敗相同（`readback-length-old.log`）。
- `w7-r03-journey-geo` 的 3 案退款測試只允許在 GitHub 主機執行。

API 完整型別檢查在本機有 3 個錯誤，都在 `auth` 與 `identity`：共用的套件建置檔是 12-11 的舊版。語音模組
沒有錯誤，完整檢查由 CI 執行。

## 已知限制

- PostgreSQL 測試在 CI 會略過：CI 的資料庫檢查只挑 `r03-*` 檔案，該 workflow 不在本卡範圍。CI 會執行
  `api-receipt.test.ts` 與 `worker-receipt.test.ts`。
- 供應端連線、Asterisk、HTTP 與地理服務是替身。主模型是否照 `receipt_instruction` 說話，本卡沒有驗證。
- 第一次回應遺失的當下，主模型仍收到 `CAPABILITY_UNAVAILABLE`，沒有修改。來電者再答，或沉默約 8 秒後，
  才會查到收據。
- 主模型若不等回答，對已成立的提案再呼叫 `present_confirmation`，仍得到 `PROPOSAL_EXPIRED`，沒有修改。
- 等候真人期間只有回電提案能讀收據，沿用原本的限制。改以回電取代等候時若遺失回應，恢復流程的通話狀態
  檢查可能先停止 AI 對話；該檔案不在本卡範圍，沒有修改，也沒有測試。
