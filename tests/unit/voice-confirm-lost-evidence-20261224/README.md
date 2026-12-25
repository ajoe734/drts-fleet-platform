# VOICE-CONFIRM-LOST-EVIDENCE-20261224

付費探測 run 51628936344：來電者說「不要，先不用」，隔離判斷卻回 `confirm`，worker 沒有降為
`unclear` 就送往 API，只靠 API 的 `CONFIRMATION_SOURCE_AMBIGUOUS` 擋下。本卡只做離線重現與
修正，沒有付費呼叫。**本卡通過不代表付費模擬或實機通話通過。**

## 原因

`native-confirmation-wiring.ts` 只在 `meta.confirmationUtterance` 存在時才核對轉錄。隔離連線結束時
證據失效，有兩個時間點會漏掉：

1. **同一輪事件內**：`toolCall(confirm)` 之後連線立刻結束。工具執行前證據已經不在，核對整段略過。
   付費探測遇到的是這一種。
2. **等待 API 准入時**：轉錄「好」已經核對通過，隔離連線才在 `getSession`、`issueCapability` 期間
   結束。舊版移除證據，但仍送出 `confirm`。這是自查找到的，卡片沒有列出。

## 修正

- `native-voice-route.ts`：Gemini 隔離判斷的工具呼叫帶上 `isolatedConfirmation`。
- `native-confirmation-wiring.ts`：送出前最後一次核對。帶這個標記的 `confirm` 若沒有仍然有效的證據，
  就改送 `unclear`。
- `gemini-live-duplex-session.ts` 與 API 都沒有修改。重問、次數上限與轉真人沿用原本的流程。

隔離判斷的 `confirm` 若指向另一筆提案，本來就沒有證據，現在同樣改送 `unclear`，照舊重問一次。

## 逐項證據

「舊版」是 `6716869d4` 的 worker 原始碼，搭配本目錄同一份測試。都在本 VM 執行。

| 驗收項                           | 舊版 → 修正版                                                                                                                                                 | 測試                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 五種連線結束，同一輪事件內       | 都送出 `confirm` → 都是 `unclear`，沒有佐證，只重問一次；重問後的明確同意成立一次                                                                             | `lost-evidence.test.ts`                                            |
| 五種連線結束，准入期間、已聽到好 | 都送出 `confirm` → 都是 `unclear`，只重問一次                                                                                                                 | 同上                                                               |
| 次數上限                         | 連續四次失去證據：送出四次 `confirm` → 四次 `unclear`；前三次的提示相同（重問 2 次、最後提示 1 次），修正版第四次轉真人。舊版在這之前就失敗，沒有核對到轉真人 | 同上                                                               |
| `reject`、`correct`、`unclear`   | 失去證據時都原樣送出 → 相同                                                                                                                                   | 同上                                                               |
| 有證據的明確同意                 | 成立一次 → 相同                                                                                                                                               | 同上，以及 `api-evidence.postgres.test.ts`                         |
| 主對話未武裝時送 `confirm`       | 原樣送出，`CONFIRMATION_NOT_ARMED` 與 `present_confirmation` 指引原樣傳回 → 相同                                                                              | `lost-evidence.test.ts`、既有 `main-session-preempt.test.ts`       |
| OpenAI 路徑                      | 失去證據的 `confirm` 仍送出，由 API 拒絕 → 相同                                                                                                               | `lost-evidence.test.ts`                                            |
| 錄音告知同意                     | 不經過這個執行器，沒有修改                                                                                                                                    | 既有 `recording-consent.test.ts`、`speech-consent-capture.test.ts` |
| 正式 API 加真 PostgreSQL         | 五種情況都送出 `confirm` → 都是 `unclear`、0 筆寫入；重問後的明確同意各寫入一筆                                                                               | `api-evidence.postgres.test.ts`                                    |
| API 的檢查保留                   | 直接送沒有來源的 `confirm`，仍回 `CONFIRMATION_SOURCE_AMBIGUOUS`、0 筆                                                                                        | 同上                                                               |

舊版結果：單元 31 案失敗、18 案通過；PostgreSQL 5 案失敗、2 案通過。失敗的斷言都是收到
`confirm`，通過的都是「不得改變」的對照。修正版 49 案與 7 案全部通過。

變異檢查：

| 變異                          | 失敗的測試                   |
| ----------------------------- | ---------------------------- |
| 標記也加到 OpenAI             | 只有 OpenAI 那一案           |
| 只檢查執行前的證據            | 只有「准入期間」五案         |
| 沒有證據的 `confirm` 一律降級 | 主對話未武裝與 OpenAI 各一案 |

## 執行紀錄

命令前綴為 `pnpm exec vitest run`。紀錄檔在主工作區
`.local/voice-confirm-lost-evidence-20261224/`，不提交。

| 範圍                                                             | 結果                                 | 紀錄                                  |
| ---------------------------------------------------------------- | ------------------------------------ | ------------------------------------- |
| 所有 `tests/unit/voice-*`                                        | 7,522 通過、374 略過、2 todo、1 失敗 | `voice-unit.log`                      |
| 上列失敗的一案單獨重跑，加上其他引用 worker server 的單元測試    | 370 通過                             | `rerun.log`                           |
| 確認相關 PostgreSQL：本卡、misheard、silent-call-guard、R03 佐證 | 161 通過                             | `postgres.log`                        |
| 確認相關 PostgreSQL：W7 確認延續                                 | 6 通過（PostGIS 映像）               | `postgres-w7.log`                     |
| 舊版與變異                                                       | 如上                                 | `base-6716869d4.log`、`mutations.log` |

- 失敗的一案是 `callback-null-deadline.test.tsx` 的 5 秒逾時，屬於回電頁面測試，不使用 worker；
  與其他測試同時執行時發生，單獨重跑通過。
- `postgres.log` 最後的退出碼是 1：W7 套件需要 PostGIS，第一次用的映像沒有。換映像後見下一列。
- worker 的 `typecheck`、`lint`，以及本目錄測試的型別檢查都通過。整個 repo 的型別檢查留給 CI。

重跑 PostgreSQL 套件需要 `UV_BOOKING_TEST_DATABASE_URL`；沒有設定時會略過，所以 CI 的單元測試
不會執行它。套件會自行建立並刪除資料庫。

## 限制

- 供應端連線、PBX、HTTP 與簡訊都是替身。真實供應端在 `toolCall` 之後送出哪一種事件、間隔多久，
  要等 DEV-4 的付費通話才知道。
- OpenAI 路徑失去證據的 `confirm` 仍只靠 API 擋下。卡片要求不得改變這條路徑。
