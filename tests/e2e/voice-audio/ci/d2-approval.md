# D2 付費語音測試的核准與累計費用檢查

原卡是 `VOICE-E2E-CI-001`，本檔由 `VOICE-E2E-CI-001-DEV-26` 交付。[preflightApprovedD2](d2-approval.mjs) 在每次 D2 付費執行前核對四件事：使用者核准的範圍、GitHub 環境保護、這一次的核准人，以及加上先前花費後有沒有超過總額。

它只做離線比對，不連線、不讀環境變數、不扣款。**通過不代表可以執行。** 所有結果都是 `liveAuthorized: false`、`livePasses: 0`，每次付費執行仍須使用者本人在 GitHub 環境按核准。

## 核准內容

核准範圍只存在 [d2-approval.json](d2-approval.json)，程式不接受呼叫端傳入其他上限或核准人。

| 項目     | 值                                                                             |
| -------- | ------------------------------------------------------------------------------ |
| 核准人   | GitHub 帳號 `ajoe734`（id 169176954）                                          |
| 環境     | `voice-audio-d2`                                                               |
| 單次上限 | 5000000 微美元（US$5）                                                         |
| 總額     | 20000000 微美元（US$20），用完即停，要增加須重新問使用者                       |
| 範圍     | 只限原卡的 D2 合成語音。真人聲、試營運、外撥、PSTN、正式資料、真 PSP、SMS 不含 |

來源是原卡 `next` 開頭的轉述紀錄，時間 2026-12-25T09:58:29Z。那是互動工作階段轉述使用者的決定，不是具名回執，所以本卡不登錄 `hosted_approval_budget_privacy`。`VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 的 US$8 是另一份核准，兩邊的額度與花費都不互相計入。

## 修正前的缺口

基準是 `origin/dev` 的 `b718227c787f91354d122c4a2d816116ba573ee7`。當時沒有任何累計上限或環境保護的檢查：[provider/preflight.mjs 第 83 行](../provider/preflight.mjs) 只比對單次上限，[preflightHostedPlan](hosted-plan.mjs) 沿用它的結果。

在基準上假設已花 US$19，再送一筆上限 US$5 的請求，`preflightHostedPlan` 回傳 `ok: true`。把先前花費一起傳進去則得到 `invalid_request`，因為它沒有這個輸入。測試檔第一案保留了同一個對照，本函式對它回傳 `total_budget_exhausted`。

## 手動預檢

[工作流程](../../../../.github/workflows/voice-audio-e2e.yml) 的 `d2` 工作只執行 main 的 [d2-approval.mjs](d2-approval.mjs)。命令列入口 `preflightD2Dispatch` 先用唯讀 token 取得[該次執行的核准歷史](https://docs.github.com/en/rest/actions/workflow-runs#get-the-review-history-for-a-workflow-run)和[環境保護設定](https://docs.github.com/en/rest/deployments/environments#get-an-environment)，核對審核者與環境名稱、ID。拒絕重新導向、非 200、分頁或無法解析的回應。核准歷史只認本人核准的首次執行，不能用代理代按。

環境核准不能提供費率、provider 回執或累計費用。控制端須為這次 run 獨立備妥下列資料，透過環境 secret `VOICE_AUDIO_D2_CONTROL` 傳入 JSON，僅在預檢步驟讀取。不可放入供應商金鑰、付款憑證、音訊或個資，也不從候選、dispatch 或測試 fixture 補值。

- 外層只有 `provider`（下方 `request.provider` 的 `run`、`output`）和 `control`。候選 SHA 和 profile 由工作流程傳入，與 `control.hosted.candidateSha` 獨立核對。
- `control` 包含下表的 `hosted`、`run`、`approval`、`capabilities`、`spend`。其中 `run` 必須對上這一次的 ID 與 attempt。由工作流程直接量測的 `environment`、`approval.history`、`hosted.event`、`hosted.checkoutSha`、`hosted.provider.now` 不可提供。
- `hosted.artifacts`、`spend.receipts` 兩個 Map 在 JSON 各表示為 `[[uri, base64], ...]`，明列空集合為 `[]`。重複 URI 或非標準 base64 會被拒絕。費用清單須由控制端依下節獨立讀回，預檢不會假定以前的費用為零。

控制端資料缺失時，即使 GitHub 已記下核准，預檢仍會以 `controller_evidence_missing` 退出。只有完整通過 `preflightApprovedD2` 才會寫出預檢摘要，限候選、profile、run、attempt、核准政策與回執的雜湊、預算、已知限制及零授權／零通過。欄位和實際 JSON 都經 `scanObjectForDeniedPatterns` 掃描。僅此檔可上傳，保留 7 天。核准留言、環境回應和控制端原文均不輸出。

## COMPOSE 接線時要提供的輸入

```js
import { preflightApprovedD2 } from "./ci/d2-approval.mjs";

const result = preflightApprovedD2(request, {
  hosted, // 原樣交給 preflightHostedPlan 的控制端資料
  run: { runId, attempt },
  approval: { taskId, approverIdHash, authorizationSha256, history },
  environment: { readAt, settings },
  capabilities,
  spend: { readAt, runs, records, receipts },
});
if (!result.ok) throw new Error(result.reason);
```

`request` 與 `hosted` 的格式見 [hosted-plan.md](hosted-plan.md)。以下各項都由控制端取得，不能取自 dispatch 欄位或候選程式。

| 輸入                           | 來源與要求                                                                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`                          | 目前這次的 `GITHUB_RUN_ID` 與 `GITHUB_RUN_ATTEMPT`，轉成整數。`attempt` 只能是 1                                                                |
| `approval.taskId`              | 固定 `VOICE-E2E-CI-001`                                                                                                                         |
| `approval.approverIdHash`      | 控制端對核准人帳號算出的雜湊，須等於 provider 回執內的值                                                                                        |
| `approval.authorizationSha256` | 這次 provider 回執的 `executionAuthorization.sha256`                                                                                            |
| `approval.history`             | `GET /actions/runs/{run_id}/approvals` 的原始陣列                                                                                               |
| `environment.settings`         | `GET /environments/voice-audio-d2` 的原始物件，404 時給 `null`                                                                                  |
| `capabilities`                 | `humanAudio`、`pilot`、`outboundCall`、`pstn`、`productionData`、`realPsp`、`sms` 七項都要明列 `false`，依實際部署設定填寫，不能寫死            |
| `spend.runs`                   | 每次執行一列 `{ runId, attempt, recordSha256 }`，須含目前這次。目前這次不帶 `recordSha256`                                                      |
| `spend.records`                | 先前每次執行的費用紀錄，格式見下節                                                                                                              |
| `spend.receipts`               | `Map`，鍵為結算收據的受控 URI，值為原始位元組                                                                                                   |
| 兩個 `readAt`                  | 開始讀取的 UTC 毫秒時間。須在 `hosted.provider.now` 之前 5 分鐘以內。5 分鐘是本卡訂的值，用來避免拿等待核准前的舊資料判斷，不是使用者核准的條件 |

### 完整的執行清單

- `GET /actions/workflows/{file}/runs` 對每個 run 只回最新的 attempt。控制端要依 `run_attempt` 展開 1 到 n，再用 `GET /actions/runs/{id}/attempts/{n}/jobs` 留下實際建立過 D2 job 的列。少了較早的 attempt 會被拒絕。
- 被使用者拒絕、取消或預檢失敗的執行也在清單內，因此也要有紀錄。它們的 job 不會執行到寫紀錄的步驟，須由下一次執行的控制端補寫。只有 GitHub 的 job 資料證明付費步驟沒有開始，才能結算為 0。無法證明就只寫預留金額。
- 雜湊 `recordSha256` 要和紀錄分開保存，否則改紀錄的人可以一起改雜湊，竄改就查不出來。

### 費用紀錄與收據

紀錄在付費動作開始前寫入，結算後更新。金額全部是整數微美元。

```js
const record = {
  version: 1,
  taskId: "VOICE-E2E-CI-001",
  runId,
  attempt,
  candidateSha,
  reservedUsdMicros, // 回傳的 holdUsdMicros，必填
  settledUsdMicros, // 可省略
  settlementReceipt, // 可省略，artifactRef(收據的 sha256)
};
```

- 收據的位元組是 `manifestBytes(record 去掉 settlementReceipt)`，`recordSha256` 是 `manifestSha256(record)`。兩個函式都在 [evidence/format.mjs](../evidence/format.mjs)。
- 金額與收據都有且相符才用結算金額。缺任何一項就以預留全額計。
- [hosted-plan.md](hosted-plan.md) 規定 GitHub artifact 最多留 7 天。紀錄、收據與雜湊都要放在會長期保存的受控位置，否則幾天後清單會缺漏，後續執行全部被拒。
- 本函式不預留額度。通過後要在同一個 `voice-audio-d2` 併發群組內先寫好紀錄，才能開始付費動作。

### 本次費用以核准上限計

累計時，本次費用取回執核准的 `costCeilingUsdMicros`，回傳為 `holdUsdMicros`。原本的估算值 `reservedUsdMicros` 照樣回傳，計價沒有改。

理由是執行最多可以花到核准上限，估算只涵蓋已定價項目，例如 VA-R03 估算約 US$0.07。若用估算值累計，已花 US$19 時仍會放行上限 US$5 的請求。要用完最後的額度時，把該次上限設成估算值即可。

## 拒絕原因

`preflightHostedPlan` 的拒絕原樣回傳。其餘如下，都是固定代碼，不含輸入內容。

| reason                                                                   | 情境                                                                            |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `invalid_control`、`invalid_profile`                                     | 控制端欄位缺少或多出；不是 D2 profile                                           |
| `excluded_scope`                                                         | 七項排除範圍有任何一項不是 `false`、缺少或多出                                  |
| `environment_missing`、`environment_mismatch`、`environment_stale`       | 環境不存在；名稱不同；讀取時間過舊或晚於現在                                    |
| `environment_unverified`                                                 | 環境回應缺少需要的欄位                                                          |
| `reviewer_missing`                                                       | 沒有必要審核者。GitHub 替不存在的環境自動建立的就是這種                         |
| `approver_mismatch`                                                      | 審核者或這次按核准的人不是 `ajoe734`，或另有其他審核者。GitHub 只需其中一人核准 |
| `approval_missing`、`approval_unverified`                                | 這次沒有該環境的核准或曾被拒絕；核准紀錄與回執對不上                            |
| `rerun_not_allowed`                                                      | attempt 大於 1。核准歷史沒有 attempt 欄位，無法證明重跑另外核准過               |
| `per_run_budget_exceeded`、`total_budget_exhausted`                      | 超過 US$5；先前花費加本次上限超過 US$20                                         |
| `ledger_duplicate`、`ledger_missing`、`ledger_unknown`、`ledger_altered` | 執行或紀錄重複、缺漏、來路不明、與雜湊或收據不符                                |
| `ledger_foreign`、`ledger_overrun`、`ledger_stale`、`ledger_invalid`     | 其他卡的紀錄；結算高於預留；清單過舊；格式錯誤                                  |

## 回執的 taskId 是否衝突

名稱不同，但不需要改 provider。[provider/preflight.mjs 第 53 行](../provider/preflight.mjs) 只接受 `taskId` 為 `VOICE-E2E-LIVE-PROVIDER-001` 的回執，改寫成 `VOICE-E2E-CI-001` 會得到 `invalid_authorization`。該欄位指的是定義這份格式的卡，單看這份回執不能證明它屬於使用者這次的核准。

因此 `approval` 另外記明 `VOICE-E2E-CI-001`，並用 `authorizationSha256` 綁住那一份回執，兩者要一起保存。回執的 `taskId` 不指向 DEV-4 那張卡，也不會把它的 US$8 帶進來。

## 環境設定與建議

2026-12-25T10:21:16.623Z 以 `gh api repos/ajoe734/drts-fleet-platform/environments/voice-audio-d2` 唯讀讀回，輸出 SHA-256 為 `a7ef543a080d9b4e5d5806562046a83dfbf07ce9b41ab64c04432d6b02b982a2`。2026-12-25T18:49:05.931Z 再讀回一次，輸出逐位元組相同。必要審核者只有 `ajoe734`，secrets 與 variables 各 0 個。這份原始輸出通過本檢查，其餘輸入是合成資料。

已知限制有三項會列在結果的 `knownLimits`：

- `admins_can_bypass`：管理員可以略過保護規則。
- `self_review_allowed`：觸發者可以核准自己的執行。目前觸發與核准共用 `ajoe734`，直接開啟 `prevent_self_review` 會讓唯一的審核者無法核准，要先分開帳號。
- `any_branch_allowed`：沒有分支限制。

另有一項程式查不出來：工作者、派工器與使用者共用 `ajoe734`。核准歷史只能證明是這個帳號按的，不能證明是本人。代理不得代按核准。

2026-12-26 重查，環境回應雜湊相同，環境 secrets 和 variables 仍各 0 個。**建議在配置控制端資料前，將環境端的自訂分支規則限定為 `main`。** 本版工作流程已檢查受保護的 `refs/heads/main`，但其他分支可以改寫自己的工作流程並請求同一個環境的核准。僅勾選「受保護分支」也會包含 dev 與 publish 分支。本次未改 GitHub 設定或寫入環境資料。

## 驗證與接回

環境是開發 VM、Node v22.23.2，沒有付費呼叫，沒有觸發 workflow。測試期間 `fetch` 與 `Socket.connect` 的呼叫數為 0。

```bash
voice=tests/e2e/voice-audio
timeout 90s node --test "$voice/ci/d2-approval.test.mjs"
TMPDIR=/tmp timeout 580s node --test "$voice"/ci/*.test.mjs
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$voice"/ci/d2-approval*.mjs
timeout 40s node_modules/.bin/prettier --check "$voice"/ci/d2-approval*
```

| 驗收                         | 測試（`d2-approval.test.mjs`）                                                                       | 結果                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| US$19 加 US$5 的缺口         | `a US$5 request after US$19 …`                                                                       | 基準放行，本版拒絕                                                   |
| 設定檔內容與來源             | `the approval file holds exactly …`                                                                  | 逐欄相符                                                             |
| 剛好等於總額與多 1 微美元    | `spending exactly the total …`、`the run holds its approved ceiling …`                               | 前者通過，後者拒絕                                                   |
| 未確認費用、缺收據、紀錄異常 | `a run without a confirmed cost …`、`duplicate, missing, altered …`                                  | 前兩者以全額計，紀錄異常 28 種都拒絕                                 |
| 環境與核准人                 | `the environment as GitHub returned it …`、`a missing, unprotected …`、`only the named approver's …` | 正例通過，環境 17 種、核准 14 種異常都拒絕                           |
| 排除範圍與 US$8              | `human audio, pilot …`、`the US$8 of …`                                                              | 全部拒絕                                                             |
| 沿用既有預檢與計價           | `a free profile …`、`raising the shared tool's cap …`                                                | 拒絕原因原樣回傳。共用工具的上限調高到 US$8 時，本檢查仍以 US$5 拒絕 |

另對程式與設定逐一改壞 60 處，每一處都有測試失敗。

未驗範圍：沒有 hosted 執行，也沒有真實的費用紀錄可讀。管理員略過保護時核准歷史會回什麼，目前沒有實例可查。

合併後把完整 SHA、測試結果與環境讀回紀錄回報 `VOICE-E2E-CI-001`，由 Supervisor 判斷是否恢復原卡收證。接線由 COMPOSE 負責。
