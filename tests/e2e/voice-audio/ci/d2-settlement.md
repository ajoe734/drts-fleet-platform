# D2 當次執行的費用核對

`VOICE-E2E-CI-001-DEV-30` 處理 F20 的費用正確性與授權。原卡 `VOICE-E2E-CI-001` 保留 `hosted_approval_budget_privacy`。本卡只做離線讀回，不開啟付費路徑、不寫帳本、不登錄 hosted 驗收。

## 查核起點

開發 VM 的基線為 `origin/dev` `7f4598c1eb677f72175f2704894574b3c2584059`。與 2026-12-30 盤點版 `15cbfa9f8de0a519fb43342abc077418be7ed1d4` 相比，ci、provider 與 evidence 目錄沒有變更。

- [preflightApprovedD2](d2-approval.mjs) 以核准上限 `holdUsdMicros` 保留本次費用。[preflightD2Ledger](d2-ledger.mjs) 的 `inventory` 排除當次，下一次才會查到這筆結算。
- [verifyUploadSummary](upload-summary.mjs) 核對五個版本、GitHub run 和 attempt 及所有受控物件。基線在失敗案例有兩條連線、無逐筆費用原件時仍可驗過摘要。摘要沒有 job ID 與實際費用。重現使用合成資料，Node v22.23.2 退出 0，見主工作區 `.local/VOICE-E2E-CI-001-DEV-30/baseline.mjs` 與 `baseline.log`。
- [validateBundle](../evidence/validate.mjs) 只加總已回報的用量。付款端須另外確認每條連線、各項費用及漏報，才能減記。

## COMPOSE 接回位置

由 `VOICE-E2E-COMPOSE-001` 在唯一入口的 teardown 結束、已停止收費、確認清理、保全並讀回私有證據後核對。原 job 已結束才能採用結論，強制中斷時由受保護控制端接手。保留第一個失敗或取消。缺證維持完整預留並擋下後續執行。超額保留異常金額並拒絕結算。核對成功也沒有執行權或 live 通過數。

控制程式只載入已審查的受保護版本。以 [D2 控制端](d2-control.md) 查驗過的私有快照和 GitHub 的獨立讀回呼叫下列函式。禁止候選提供讀取函式、核准資料、鎖定值或費用原件。

```js
import { verifyD2Settlement } from "./ci/d2-settlement.mjs";

const result = await verifyD2Settlement(
  control,
  { run, job, source, artifacts, upload, costBytes, record, receiptBytes },
  pin,
);
```

- `control` 包含 `runId, attempt, jobId, controllerSha, candidateSha, approvalSha256, authorizationSha256, pricingSha256, holdUsdMicros, budgetReservation, request, preflight, uploadControl, costReceipt`。三個數字 ID 取受保護控制端原先鎖定的 GitHub 身分，僅允許 attempt 1。工作流程版本與候選版本分開量測。核准政策摘要取自可信政策，授權摘要取自該次授權索引，費率摘要取自獨立費率來源。預留金額取實際核准上限，禁止以較低的預估費用代填。
- `request, preflight` 是 [preflightApprovedD2](d2-approval.md) 的兩個完整輸入，保留當時的時鐘、核准歷史、環境設定、授權原件、原始費率時窗及前次費用快照。由主控端按該次 run 取件並驗明來源、權限與撤銷狀態。不可拿公開預檢摘要替代。核對器會重跑正式預檢，核對環境 ID、核准與授權摘要、案例次序、合成音源、執行時間與費率。最終 scope 扣除 `executionAuthorization`、`budgetReservation` 兩個受控引用後須與獲准的 scope 完全相同。
- `budgetReservation` 是預留時獨立保存的受控引用。原件採既有 v1 未結算列 `{version: 1, taskId: "VOICE-E2E-CI-001", runId, attempt, candidateSha, reservedUsdMicros}` 的 `manifestBytes`。實際授權原件和預留原件均須出現在 bundle 引用的物件中。
- `uploadControl` 是 [verifyUploadSummary](upload-summary.md) 的完整第一參數。提供獨立的五個版本、字串 run 與 attempt、原 job 結論、清理結論、留存期、scope、plan 及私有發布的 run 摘要。第二參數中的 `source, artifacts, upload` 沿用該函式後三個參數，含 v2 bundle、受控原件 Map 及實際讀回的完整封套。不得從待驗的封套回填控制端。驗證時會經 `verifyBundleArtifacts` 核對引用的全部位元組。
- `run, job` 是從指定 repository 及 workflow 取得的手動 run 和該次 attempt 的 D2 job。核對 main、兩個 `head_sha`、三項身分、job 名稱、已完成狀態及原結論。只有 job 的 guard 失敗或取消，後續預檢等步驟依序明列未執行，且整個 bundle 無已執行案例、完整帳單明列各項為零，才可能結算零元。規則與 [歷史帳本](d2-ledger.md) 的 `stoppedBeforePreflight` 對齊。該函式未匯出，測試將同一份 job 正反例再交給正式帳本。現行 workflow 只做預檢，若將來步驟改變，須同步核對這兩處。
- `record` 是 v1 預留列加 `settledUsdMicros` 和 `settlementReceipt`。後者引用的 `receiptBytes` 必須逐位元組等於移除該引用後的 `manifestBytes`，且先前紀錄沒有引用過同一收據。`pin` 單獨取自 [PINS](d2-sources.md) 的分權儲存，為寫入時保存的 `{runId, attempt, jobId, recordSha256}`。核對器只把 `manifestSha256(record)` 用於比對，缺少原 pin 就拒絕。禁止讀回時重算並傳入。雜湊本身無法證明存放區的寫入權限已隔離。

### 受控費用原件

`costReceipt` 是獨立計費來源結清後交付的 [controlledArtifact](../evidence/format.mjs)。`costBytes` 為從該來源讀回的帳單原始位元組。這是供 `VOICE-E2E-LIVE-PROVIDER-001` 與 COMPOSE 接回的合成資料契約。真正的來源須涵蓋全部計費項目、每條連線和最終收費，並與適用費率相符。若有未映射的收費或仍在等用量，就維持全額預留。不能用預估上限反推實際單價、從案例自報費用簽發帳單或借用其他卡的付費額度。

帳單採 `manifestBytes` 標準排序與末尾 LF，金額均為非負安全整數微美元。欄位封閉，少欄、多欄或重複 JSON 鍵均拒絕。

| 層級            | 必填內容                                                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 帳單            | v1 未結算列的六欄，加上 `jobId, controllerSha, approvalSha256, authorizationSha256, pricingSha256, runSha256, conclusion, billedUsdMicros, cases`。以發布後的 run 摘要綁定完整 bundle。                                                                |
| `cases[]`       | 依原計畫順序逐案列出 `caseId, attemptIdHash, connections, jobCpuUsdMicros, jobMemoryUsdMicros, ttsUsdMicros, geoUsdMicros`。共用 Job 成本由計費來源分攤一次。未執行案也要列，attempt hash 為 null，連線清單為空，各項明列 0。                          |
| `connections[]` | 每條連線一列，含 `sessionIdHash, inputAudioMs, outputAudioMs, inputTokens, outputTokens, audioInputUsdMicros, audioOutputUsdMicros, textInputUsdMicros, textOutputUsdMicros`。未收費項明列 0。同一連線多次用量由受控來源彙總，重連和獨立判讀連線分列。 |

**發布前強制中斷時，帳單明填 `runSha256: null`。** 控制端保留缺少發布收據的事實，不從待驗 bundle 計算摘要補值，也不沿用其他 run 的摘要。此時帳單只能用來辨認超額，不能結算。舊帳單若省略該欄也保留可讀的超額。只有取得獨立發布摘要、計費來源重新簽發相符的帳單並補齊其餘證據，才可重新核對結算。

多案共用 Job 時，由計費來源依實際費率分攤並確認沒有漏列或重複計費。已執行的個別案例即使分攤為零，也須列出所有連線、用量與各項零元費用。整批結算為零仍須 GitHub 步驟及所有案例共同證明未執行。

每個已執行案例的 `observed.usage.trace` 引用 `manifestBytes({runId, attempt, jobId, runIdHash, ...row})`，其中 `row` 是該案完整費用列。此原件在核定 run 摘要之前保存。核對器按 provider 事件逐一比對連線，核對各用量計數、逐案費用、總額及正式驗證器的 `casesWithUnverifiedUsage`、`budgetVerified`、`budgetExceeded`。即使案例失敗也不能只查總金額。費用原件、帳本、pin 和各案資料都留在私有存放區。

### 結果與入帳

只有 `settlementVerified === true` 才可將這一份已核對的 v1 列、原收據與獨立 pin 用於下輪歷史帳本。控制端要以同一快照做一次性更新，禁止核對後換件。失敗時維持原預留列，不能將較低的待驗金額寫入下一輪。**控制端須另存異常原件與金額，並在下一次付費前擋下未解的異常。** 既有 v1 帳本會拒絕超額列，但只保留原預留列時，下輪預檢只看得到預留額。

核對器先分別讀取帳單總額、已知案例與連線費用合計、已記錄的逐案用量合計、v1 列及收據中的結算金額。帳單位元組須符合獨立的 `costReceipt`，v1 收據位元組須符合該列的收據引用。這些來源描述同一筆費用，取最高值，不能跨來源相加。即使帳單有未對應的收費、版本不符、取消後缺案或 pin 無法讀取，已辨認的超額仍優先回報 `budget_exceeded`。不完整的資料只能提高拒絕時的保留額，不能用來減記或通過結算。

預留額由控制端的 `budgetReservation` 對照原始 v1 預留列，核准上限由正式預檢重驗。兩者不一致時拒絕結算，保留較大金額，超額依較低上限判斷。只能驗明其中一項時沿用該值，兩者皆無法查證時以政策單次上限保留。

回傳只有固定欄位。`originalConclusion` 保留原 job 結論，無法辨認時為 null。`accountedUsdMicros` 在完整核對後為實際費用，否則至少保留全部預留。連預留額也無法取得時，以政策單次上限保守標示並停止。任何可辨認的超額按較高的回報值保留，`budgetExceeded` 為 true。`liveAuthorized` 永遠是 false，`livePasses` 永遠是 0。函式不回傳任何收據、ID、URI、原始錯誤或上傳物。

| `reason`                                                                     | 判讀                                                                   |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| null                                                                         | 結算一致。原執行結論不變。                                             |
| `invalid_control`、`github_mismatch`、`approval_mismatch`                    | 輸入不符、工作身分或版本錯置、核准或預留無法證實。                     |
| `usage_unverified`、`cost_receipt_unverified`、`charges_unverified`          | bundle 或用量未核實、缺少可信帳單、漏列或錯列案例／連線／費用。        |
| `zero_unverified`、`budget_exceeded`                                         | 無法證明未執行、非零費用與未執行證明矛盾，或已超過預留。超額優先報告。 |
| `record_mismatch`、`receipt_unverified`、`pin_mismatch`、`upload_unverified` | v1 列、結算原件、獨立 pin 或清理與上傳證據無法核對。                   |

## 重跑及驗收

在乾淨的候選工作樹與已備妥的 Node 相依套件上執行。以 [CI 清單](README.md) 原入口量測四個來源，保留現行 `COMPOSE` 缺件標記。VM 的整體時限預留共用 CPU 的等候時間，未修改工作流程或測試本身的限制。

```bash
voice=tests/e2e/voice-audio
ci="$voice/ci"
sha=$(git rev-parse HEAD)
mkdir -p .local
timeout 300s pnpm --filter '@drts/api^...' run build
timeout 120s node --test "$ci/d2-settlement.test.mjs"
TMPDIR=/tmp timeout 900s node --test --test-concurrency=1 \
  "$ci"/d2-*.test.mjs "$ci"/upload-*.test.mjs "$ci/hosted-plan.test.mjs" \
  "$voice/compose/entrypoint-integration.test.mjs" "$voice/provider/preflight.test.mjs" \
  "$voice/evidence/evidence.test.mjs"
timeout 410s python3 -B -m unittest -v tools.ci.test_voice_audio_pr_checks
timeout 120s node_modules/.bin/eslint --max-warnings=0 "$ci"/d2-settlement*.mjs
timeout 90s node_modules/.bin/prettier --check "$ci"/d2-settlement*
timeout 60s python3 tools/ci/git/check_commit_trailers.py --base 7f4598c1eb677f72175f2704894574b3c2584059 --head "$sha"
git diff --check 7f4598c1eb677f72175f2704894574b3c2584059 "$sha"
TMPDIR=/tmp timeout -k 30s 3400s taskset -c 2-5 node "$ci/run-offline.mjs" \
  --candidate "$sha" --worker-source apps/voice-media-worker --api-source apps/api \
  --schema-source infra/migrations --missing-modules COMPOSE \
  --collect-timeout-seconds 900 --run-timeout-seconds 2400 \
  --out "$(mktemp -d .local/voice-d2-offline-XXXXXX)"
```

合成邊界包含 GitHub、時鐘、儲存、授權、合成 WAV、部署及費用資料。實際使用 v2 驗證器、預檢、上傳及 v1 帳本。程式與測試版 `8838175f998ef9ba551d7146955409e4b5328117` 的 20 案在開發 VM 全過，0 失敗、略過、取消及待辦。逐項記錄在主工作區 `.local/VOICE-E2E-CI-001-DEV-30/`，含文件的候選 SHA、退出碼及完整複驗見該 SHA 子目錄與本卡 handoff。

Claude2 審查 [#5007](https://github.com/ajoe734/drts-fleet-platform/pull/5007) 的 `4726845d45ebf45f2fdec737353af79c5fec17df` 時發現超額會被其他缺件遮住。開發 VM、Node v22.23.2 在相同實作上加回歸後，原 20 案通過，6 案重現漏報或少計。修正版 `abb1dfa4f82345ec13194d01ae85d798360c7761` 共 34 案全過。見主工作區本卡目錄的 `review-claude2-4726845d45/README.md`、`rework-4726845d45/before.log`（退出 1）及 `rework-4726845d45/focused.log`（退出 0）。

- 預留 4,000,000 微美元。帳單多收費欄、綁定錯置、發布前強制中斷或取消缺案時，原本只記預留，修後均回報 4,500,000。控制端缺預留、缺結論或 pin 無法複製時，回報 6,500,000。帳單總額 4,200,000 而已知項目合計 4,300,000 時保留 4,300,000。
- 分別替換 run 或 job 的 `head_sha`、一起替換上傳兩端的 run 或 attempt、重新封存不同範圍、案例、音源及逾期執行，均拒絕。未執行卻有非零帳單、未開始案例列出零元連線也拒絕。

| 驗收或觸發條件                                             | 修改與結果                                                                                                                                                                               | 證據及限制                                                               |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 同版成功、失敗、取消、可信零元與下一輪累計                 | `verifyD2Settlement` 和測試的 `nextLedger` 將 1,200、2,500、3,500 微美元送入正式帳本，已花 7,200。抽掉第二筆收據改以 4,000,000 預留計，累計 4,004,700。完整 guard 停止與零元原件才結零。 | `focus4.log` 退出 0。實際儲存權限與收據簽發未驗。                        |
| 只換 job、漏第二連線、串版、變造或重用收據、無證零元、超額 | 基線摘要不能區分的情境由 `githubMatches`、`checkApproval`、`checkCase`、`readCosts` 和獨立 pin 比對拒絕。多一微美元按 4,000,001 記。所有結果零授權、零 live 通過。                       | `baseline.log`、`focus4.log` 均退出 0。合成邊界未連真 provider，未上傳。 |
| 既有回歸、同版獨審、完整 CI 與 dev 合併                    | 以候選重跑上述指令，完整離線結果按 `summary.json` 和收據核對。                                                                                                                           | 本卡交接鎖定候選，Claude2 獨審、正式 CI 與 dev 合併由既有流程另行收證。  |

本卡沒有更動原卡、入口、工作流程或環境，也沒有真實付費、D2 live 或 D3 通過證據。86 案和 77 項 D2 義務均不變。
