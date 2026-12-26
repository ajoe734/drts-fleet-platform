# D2 控制端如何重建累計費用

`VOICE-E2E-CI-001-DEV-27` 處理費用與授權安全。從 `origin/dev` 的 `1d64278b5fc468c780f3dc73cfb4b2d80472cbc7` 開始，沿用 [D2 核准與計費契約](d2-approval.md) 和 [工作流程](../../../../.github/workflows/voice-audio-e2e.yml)。[控制端](d2-ledger.mjs) 讀回 GitHub 與長期費用紀錄，組成 `spend`，直接呼叫 [preflightApprovedD2](d2-approval.mjs)。只有該預檢能回傳成功。成功仍為 `liveAuthorized: false`、`livePasses: 0`。

## 主控端呼叫

在受保護的主控端載入已審查版本，使用獨立量測的候選與執行身分。候選只能提供待比對的請求。不得執行候選程式來提供任何控制端資料或讀取函式。

```js
import { preflightD2Ledger } from "./ci/d2-ledger.mjs";

const result = await preflightD2Ledger(
  request,
  { hosted, run, approval, capabilities },
  { get, readRecords, readPins, readReceipt },
);
if (!result.ok) throw new Error(result.reason);
```

- `request` 與 `hosted` 依 [hosted-plan.md](hosted-plan.md)。主控端須查證受保護 main、事件、候選鎖定與實測 checkout，另備妥 provider 授權回執、費率有效期、PBX manifest 與受控位元組 Map。`hosted.provider` 不帶 `now`，由控制端結束查詢時取時。測試才注入 `clock()`，回傳 UTC 毫秒 ISO 字串。
- `run` 取當次可信執行的整數 `{ runId, attempt }`。本次只允許首次執行。`approval` 提供原卡的 `taskId`、`approverIdHash`、`authorizationSha256`。七項 `capabilities` 依實際部署取得。不可傳入 `history`、`environment` 或 `spend`。
- `get(url, options)` 是主控端注入的唯讀、已驗證身分的 fetch。保留指定的 GET、禁止重新導向、逾時訊號及回應標頭，不使用快取。權限須能讀 Actions、核准歷史和環境保護。程式沒有預設網路呼叫，不把 token、回應、例外、結算資料或核准留言寫入輸出。
- 以下三個讀取函式限本卡的長期受控儲存。紀錄和雜湊由不同寫入權限保管，主控端須確認實際隔離。不可從候選、七天到期的 Actions artifact 或剛讀回的紀錄重算獨立雜湊。每次讀取均回報開始讀取的 `readAt`，格式與 `clock()` 相同，與紀錄形成日期分開。

| 讀取函式           | 完整回傳值                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `readRecords()`    | `{readAt, totalCount, rows}`。每列為[原契約](d2-approval.md#費用紀錄與收據)的 v1 紀錄。預留值取當次 `holdUsdMicros`。                                  |
| `readPins()`       | 同樣的清單格式。每列為 `{runId, attempt, jobId, recordSha256}`。`jobId` 是該次實際 D2 job 的數字 ID，雜湊為寫入時獨立保管的 `manifestSha256(record)`。 |
| `readReceipt(uri)` | `{readAt, bytes}`。只按受控 URI 讀取原始 Uint8Array 或 Buffer。確認無收據時回 `bytes: null`。讀取失敗要拋錯。                                          |

兩個清單都要讀完所有頁才回傳，`totalCount` 為來源總筆數。只列本卡以往所有 D2 attempts，不能預先按照 GitHub 結果篩選。首跑也必須明確讀回兩份空清單。讀取失敗、未讀完或缺少紀錄均停止。主控端須在同一個 `voice-audio-d2` 併發群組內維護一致的長期資料，包括補登拒絕、取消和預檢失敗的紀錄。此函式不寫入、不預留、不更新 secret。現有工作流程的 `--d2-preflight` 仍使用原來的控制端輸入，本次未更動部署或工作流程。

## 如何核對

1. 固定查詢 `ajoe734/drts-fleet-platform` 的 `actions/workflows/voice-audio-e2e.yml/runs`，不加搜尋條件，逐頁檢查總數、筆數、唯一 ID、分頁標記、repo、工作流程路徑及 ID。頁碼自行建立，不跟隨回應提供的網址。只展開 `workflow_dispatch` 的 1 到 `run_attempt`，逐頁查 `actions/runs/{id}/attempts/{n}/jobs`。空的 jobs 回應不足以認定該次免費。
2. 核對 job 的 run、attempt 及 `head_sha`。該 SHA 是執行工作流程的版本，候選另由主控端鎖定。`Voice audio offline list` 不計費，`D2 approval and budget preflight` 依實際建立的 job 納入，未知名稱停止。既往每列必須在兩個清單各有唯一對應，無法對應的多餘費用也拒絕。讀完儲存後再查手動執行，若途中新增重跑或執行清單改變即停止。
3. 費用只在結算金額與受控收據都能核對時減記。缺金額或缺收據以預留全額計。結算為零還要求 GitHub 顯示該 job 已結束、第一道檢查失敗或取消、後續含正式預檢在內的工作步驟依序明列跳過且無開始與結束時間。單憑結論、空白步驟或片段不足以證明零元。無法舉證時，寫入端應只登錄預留額。已登錄且有收據的零元結算若與 GitHub 證據不符，整次拒絕。若工作流程日後增加付費步驟，須先重新核對這項規則。
4. 獨立查詢當次 approvals 及 `voice-audio-d2` 環境並核對環境 ID。從第一次查詢到最終取時、各儲存讀取和已提供的 HTTP Date 都必須在既有五分鐘內。由正式預檢檢查核准人、排除範圍、定價、紀錄雜湊、收據、連續 attempts 與單次 US$5、累計 US$20。沿用既有清單上限，超過 1024 筆含本次時停止，不截斷。

查詢、歷史異動或識別錯誤回 `github_read_failed`，儲存不完整或無法核對回 `ledger_unverified`，過期回 `ledger_stale`，額外自報資料回 `invalid_control`。正式預檢的拒絕碼原樣回傳。

## 離線驗證與交接

在開發 VM 使用 Node v22.23.2，僅模擬 GitHub transport、獨立儲存、時間與主控端輸入。[測試](d2-ledger.test.mjs) 禁止實際 fetch 與 socket 連線。基準的正式預檢只比對收到的清單，第一案用同一函式重現遺漏 US$19 的結果。其餘測試按下表核對。

| 情境                                       | 修改位置與預期結果                                                                                                                                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 自報只列本次、漏頁、重複、重跑、來源改變   | `pages`、`manualRuns`、`d2Jobs` 拒絕不完整歷史。兩頁 runs 與兩頁 jobs 計入三筆各 US$5，剩餘 US$0。                                                                                                    |
| 缺紀錄、竄改、零元、過期                   | `inventory`、`readSpend`、`stoppedBeforePreflight` 搭配正式預檢，驗證全額保留及有證據的零元。中途版本 `f7b57382b3854a01281bb1b009b3ae1d38a7caa8` 曾接受單行跳過證據與過期 HTTP Date，末兩案保留重現。 |
| 缺核准、跨候選、超額                       | `readApproval`、`preflightD2Ledger` 交正式預檢。兩項上限剛好相等可通過，多一微美元即拒絕。                                                                                                            |
| `same_sha_independent_review_ci_dev_merge` | 交接鎖定最終候選 SHA。獨立審查、完整 CI 和 dev 合併由原卡流程另行收證。                                                                                                                               |

```sh
d=tests/e2e/voice-audio/ci
timeout 45s node --test "$d/d2-ledger.test.mjs"
TMPDIR=/tmp timeout 580s node --test "$d"/*.test.mjs
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$d"/d2-ledger*.mjs
timeout 40s node_modules/.bin/prettier --check "$d"/d2-ledger*
```

各次 SHA、命令、結果及雜湊記於開發 VM 的 `.local/VOICE-E2E-CI-001-DEV-27/`。依 #3885 和 #4072 C16，僅計離線元件驗證。原 86 案、77 項 D2 義務與驗收分母不變。未接真實 GitHub 執行歷史或長期儲存，未執行 hosted、付費、D2 live 或 D3。
