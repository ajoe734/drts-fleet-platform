# CI-LOG-PAX-SESSION-COOKIE-REDACTION-20261229

本次修正保護乘客登入憑證。共享 dev 的 G 行程在取消後由 `owned-rejection-journey.ts` 呼叫 `recordOrderEvidence`。當 Playwright 中止已送出的請求，原始例外會附上含請求標頭的呼叫紀錄。驗收失敗仍須讓測試失敗。

## 請求與證據邊界

- `safe-request.ts` 只對傳入的 Playwright context 安裝一次 GET、POST 保護。相同頁面後續的直接呼叫及清理也走這層，保留原本的 cookie jar、參數、HTTP 狀態及重試政策。傳輸失敗重新建立例外，只含方法、固定分類與已知錯誤碼。JSON 解析失敗只保留方法及狀態。
- `passenger-cookie-mask.ts` 在乘客登入前監看瀏覽器回應，登入後、讀取可預約狀態前核對 HttpOnly cookies。瀏覽器及 API 回應更新憑證時都會登錄遮罩。Ubuntu Actions 的 Playwright worker 標準輸出也會存進 JSON 報告，因此只把遮罩指令送往 Playwright 主程序繼承的 Actions 管線。管線無法使用時以固定訊息失敗，不回退到 worker 輸出。此路徑限定 Linux Actions worker。
- `evidence.ts` 只將已挑選的訂單、金額、行程、評分和聯繫同意欄位寫進 `record`。HTTP 錯誤及中止不會新增該次的附件。隔離環境的 PostgreSQL 讀回保持原狀。

## 共享 dev 呼叫盤點

以 `.github/workflows/deploy-dev.yml` 和 `.github/workflows/ci-integ.yml` 設定的 `PAX_REVIEW_SHARED_DEV_SMOKE` 與各 Playwright config 追蹤。同一個 context 的 `page.request` 在登入或首次使用共用函式後持續受保護。瀏覽器回應的 `response.request()` 只是取得原請求，沒有另外發送 API 請求。

| 入口                                                                 | 呼叫與處理結果                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本目錄                                                               | `evidence.ts`、`additional-journey.ts`、`arrived-cancellation-journey.ts`、`interrupted-rehearsal-finalizer.ts`、`rehearsal-passenger.ts` 的 GET、POST 都經過保護。聯絡電話驗證的 `directOtpVerify` 沿用已保護的 context。                                      |
| `ordinary-ops-dispatch.ts`                                           | 指派前後的任務 GET 已保護，拒絕指派只顯示既有的公開診斷碼。建立派遣的 GET 保留原有的獨立捕捉、連線及耗時診斷，共用錯誤碼白名單。                                                                                                                                |
| `pax-review-shared-order-demo.spec.ts`                               | 一般登入、輪椅行程及中斷行程經共用入口。乘客帳戶、歷史、收據、資料讀回與中斷清理沿用受保護的請求。一般調度先經建立派遣的診斷層，再由指派任務讀回保護後續 Ops 呼叫。第二個本機 API 的讀回只在隔離環境執行。                                                      |
| `pax-review-additional-branches.spec.ts`                             | 登入、司機登錄分別保護乘客及 Ops，涵蓋再次送出評分、客訴清單、時間軸與 G 行程讀回。                                                                                                                                                                             |
| `pax-real-dispatch-timeout.spec.ts`、`ops-review-recovery.spec.ts`   | 相同入口涵蓋派遣查詢、取消訂單及恢復測試運能。                                                                                                                                                                                                                  |
| `pax-real-quote-expiry.spec.ts`                                      | 登入後的清單讀取器沿用 `pax.request`。逾期下單及清理取消使用相同保護。                                                                                                                                                                                          |
| 局處驗收的 on-trip、receipt-complaint、reliability、matching-timeout | 中斷清理追蹤於登入前安裝保護。司機登錄保護 Ops。走獨立登入的頁面在聯絡電話驗證時加入保護。                                                                                                                                                                      |
| 局處驗收的獨立入口                                                   | `otp-consent-journey.ts` 的獨立驗證及登入後首次讀取、`pax-bureau-acceptance.spec.ts` 的拒絕同意後讀取、`public-trial-booking.spec.ts` 首次呼叫 `authority` 之前的帳戶和付款方式查詢，未必經過此次共用入口。這些檔案在本卡寫入範圍外，只列入盤點，尚未全面涵蓋。 |

## Gemini 退修與驗收結果

PR #4953 於 2026-12-29 退回 `094a7c9c516c27845965a9815916344b94b4db80`。下表的 A 至 E 對應下方命令。執行環境為本機 Linux VM，完整候選 SHA 及同版結果見 `results.md` 和本卡交接。原工作樹的證據已隨清理移除，本輪重新執行並將結果及兩個重跑腳本存放在工作樹以外。

- 固定目錄為 `/home/lupin/workspace/drts-fleet-platform/.local/ci-log-pax-session-cookie-redaction-20261229/`。
- `results.md` 記錄版本、重現、檢查結果及腳本雜湊。`incident.md` 記錄事故版本、時窗、唯讀查核限制與待核准方案。保留結果分類，捨棄原始失敗報告與假憑證。
- 基準為 `4f55c0a65438637e2643ada30130ef2442bfdab4`。第一項修正為 `cb7463f99300e67efb89bbdbcd0947646e5f30b1`，第二項為 `dcfeb6382955262ed194124c6b13b820adb3f632`。本輪交接的完整候選由 `git rev-parse HEAD` 取得，兩筆修正均包含在內。

| Finding 或驗收項                           | 原始碼依據與修正                                                                                                                                                      | 舊版重現與修正版結果                                                                                                                               | 命令、退出碼與證據                                                                   | 限制                                                                                             |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| 逾時、context 中止及失敗附件               | `owned-rejection-journey.ts` 呼叫 `recordOrderEvidence`。由 `safeRequest` 重建例外，`evidence.ts` 只附上欄位投影。                                                    | 基準的 stdio、JSON、errors、附件、error-context 和其他產物均含假值。修正後兩次請求仍各自失敗，六類均無外露，失敗步驟沒有新附件。                   | A 舊版 Vitest 1，重現腳本 0。B 通過 0，見 `results.md`。                             | 真實 Playwright 對本機 HTTP，僅替代上游與截圖。                                                  |
| 退修 1，fd 1 先有未換行文字                | Playwright 1.59.1 的 `ListReporter._appendLine` 分次寫入文字和換行。`passenger-cookie-mask.ts` 的 `register` 用同一次寫入送出前後換行和指令，包含跳脫後的全部位元組。 | `probe/readback.spec.ts` 在父程序管線留下半行。退修版出現 stdio 外露。修正後兩次都獨立成行，四條指令只在管線，4096 位元組可寫、4097 拒絕且不寫入。 | A 退修版 Vitest 1，腳本 0。B 的 `redaction.test.ts`、`safe-request.test.ts` 通過 0。 | Linux 真實 FIFO 和 list、JSON reporter，父程序在記憶體辨識完整指令。長度邊界另用替代管線。       |
| 退修 2，中斷行程的登入回應尚未處理         | `finishNamedInterruptedTrip` 在 `loginPassenger` 返回後，等待 `maskPassengerCookies(pax, PAX)` 完成才呼叫 `authority`。                                               | 退修版與第一項修正版在未遮罩時讀訂單。第二項修正後依序登入、讀取 cookies、完成遮罩才讀訂單。斷線仍拋出固定錯誤。                                   | A 兩版指定案例各 1，腳本 0。B 通過 0。                                               | 用替代登入與頁面延後 cookie 讀取，不觸發 response 事件。執行正式 finalizer、遮罩與訂單讀取函式。 |
| 登入、輪替、POST 中止及 JSON 解析          | `signInBookablePassenger`、`watchPassengerCookies`、`maskSetCookies`、`safeRequest`                                                                                   | HttpOnly 登入後，API 及瀏覽器各輪替一次。四個假值都已遮罩，POST 斷線只送一次，報告及其他輸出無假值。單元測試另核對 HTTP 拒絕及無效 JSON。          | B、C 各 0，見 `results.md`。                                                         | Chromium 真實頁面、cookie jar 和 `page.request`，本機服務替代登入及 API。                        |
| 五條共享 dev 行程及相似入口                | 上方盤點表及兩個 workflow                                                                                                                                             | 複核主行程、額外分支、派遣逾時、Ops 恢復、報價逾期的登入和讀回路徑。                                                                               | D 兩次搜尋各 0，B 相關回歸 0。                                                       | 靜態盤點及本機測試，局處的獨立入口限制見上表。                                                   |
| 退修 3，遺失的證據及歷史憑證               | 固定目錄的兩份紀錄與重跑腳本，事故版本的 `PassengerAccountService` 及 `PostgresPassengerAccountTransaction`                                                           | 本輪重新產生證據。更新憑證仍可能有效，已提出下方單一 family 方案。                                                                                 | A、C 各 0。GitHub 中繼資料 0，GCP 查詢 1，完整命令見 `incident.md`。                 | 需要重新驗證雲端身分。未查詢資料列、重放或撤銷。                                                 |
| `same_sha_independent_review_ci_dev_merge` | 以本卡交接及 PR #4953 head 為準。                                                                                                                                     | 本機回歸與靜態檢查只作交審證據。                                                                                                                   | B、E 各 0，詳見 `results.md`。                                                       | 待 Gemini 同 SHA 獨立審查、完整 CI 及合併 dev，未部署。                                          |

### 外露登入的唯讀查核與待核准撤銷

事故版本 `84ef2d6ccd399791c782f130ac2fe0d296a95958` 的 `issue` 設定 30 天，`refresh` 沿用到期時間。中止後關閉瀏覽器不能證明後端已登出。依事故步驟時窗推算，可能有效至 2027-01-25 約 20:43 UTC。未取得資料庫實際狀態前按可能有效處理。

1. 以共享 dev 唯讀身分，依 G 行程在 `passenger.booking_histories` 的訂單歸屬和登入時窗，在 `passenger.sessions` 唯一定位該次登入的 family。無法唯一定位就停止。
2. 檢查該組歷代的消耗、撤銷和到期狀態，依 `findLiveFamily` 確認是否仍有有效代。只回報狀態與筆數。
3. 若仍有效，取得核准後才在交易中 `lockAccount`、重新核對歸屬，再以 `revokeFamily` 只撤銷該帳號的該組登入。核對有效代歸零且其他組未變，異常即回滾，提交後再次唯讀確認。

### 重跑命令與版本

VM 使用 Node 22.23.2、pnpm 10.33.0、Python 3.12.3、Playwright 1.59.1、Chromium 147.0.7727.15、Vitest 4.1.4、TypeScript 5.9.3、ESLint 9.39.4 和 Prettier 3.8.2。從候選工作樹根目錄以 Bash 執行。A 從 Git 取出舊版必要檔案，配合同一版測試，在暫存目錄比對預期失敗後自動清除。B 共 12 檔 163 項通過。單獨重跑本卡可用 `timeout 130s pnpm exec vitest run tests/unit/pax-review-shared-order/`。請由父測試攔截刻意失敗的子程序輸出。

```bash
E=/home/lupin/workspace/drts-fleet-platform/.local/ci-log-pax-session-cookie-redaction-20261229
P=tests/e2e/pax-review-shared-order
U=tests/unit/pax-review-shared-order
T=tests/unit/pax-review-shared-order-demo-20261015
base=4f55c0a65438637e2643ada30130ef2442bfdab4
changed_ts() { git diff --name-only "$base" HEAD -- "$P/" "$U/" | grep -E '\.ts$'; }

# V 版本
git rev-parse HEAD
uname -sr
node --version
pnpm --version
python3 --version
node -e 'for (const p of ["@playwright/test","vitest","typescript","prettier","eslint"]) console.log(p,require(p+"/package.json").version)'

# A 舊版最小重現
timeout 510s python3 "$E/check-baseline.py"

# B 本卡回歸與相鄰行程
timeout 100s pnpm --filter @drts/control-plane-auth build
timeout 190s node_modules/.bin/vitest run --maxWorkers=2 "$U/" tests/unit/passenger-additional-branches-budget.test.ts "$T"/{ordinary-ops-dispatch-readback,rehearsal-passenger,dispatch-diagnostic,journey-progress}.test.ts tests/unit/passenger-interrupted-rehearsal-recovery-20261017/tracking.test.ts tests/unit/pax-bureau-journey-coverage-20261018/interrupted-on-trip-completion.test.ts tests/unit/pax-real-quote-linked-orders-20261023/ tests/unit/pax-rehearsal-verified-contact-phone-20261208/

# C 無頭 Chromium
timeout 140s python3 "$E/browser-check.py"

# D 入口盤點
rg -n 'PAX_REVIEW_SHARED_DEV_SMOKE|pnpm exec playwright test -c' .github/workflows/{deploy-dev,ci-integ}.yml
rg -n 'signIn(BookablePassenger|OnReviewPage)|trackInterruptedRehearsal|finishNamedInterruptedTrip|registerDriver\(|\.request\.(get|post)|safeRequest\(' "$P" tests/e2e/{pax-review-shared-order-demo,pax-review-additional-branches,pax-real-dispatch-timeout,ops-review-recovery,pax-real-quote-expiry}.spec.ts tests/e2e/pax-bureau-acceptance/

# E 變更檔與提交檢查
timeout 200s node_modules/.bin/tsc --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --target ES2022 --module ESNext --moduleResolution bundler --skipLibCheck --types node $(changed_ts)
timeout 150s node_modules/.bin/eslint --max-warnings=0 $(changed_ts)
timeout 110s node_modules/.bin/prettier --check $(git diff --name-only "$base" HEAD -- "$P/" "$U/")
python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
git diff --check origin/dev...HEAD
```
