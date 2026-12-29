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

## 驗證

在儲存庫根目錄執行 `pnpm exec vitest run tests/unit/pax-review-shared-order/`。測試在本機迴路伺服器使用每次隨機產生的假資料。子程序會故意失敗，僅父程序判斷輸出、報告、附件與遮罩指令。請透過 Vitest 執行，以免直接輸出子程序的失敗紀錄。

| 情境                                       | 程式與檢查                                                                                                                            | 結果和限制                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 逾時及 context 中止                        | `redaction.test.ts` 呼叫 `probe/readback.spec.ts`，真實 Playwright APIRequestContext 對本機 HTTP 送出請求。只替代頁面截圖和上游服務。 | 舊版的標準輸出、錯誤、JSON、error-context 和附件檢查均失敗。修正後兩種中止依然被判為失敗，輸出不含假憑證，成功附件排除非契約欄位。 |
| 登入及輪替、POST 斷線、無法解析的回應      | `safe-request.test.ts` 使用替代的瀏覽器、網路與指令管線，核對登入後的第一次讀取順序、更新及原始狀態碼。                               | 另以本機無頭 Chromium 驗證實際 HttpOnly cookie jar、兩種更新及 POST 斷線。未執行共享 dev 部署。                                    |
| 原登入狀態                                 | 事故版本的 `PassengerAccountService.issue`、`refresh`、`logout` 和 `PassengerAccountRepository.findLiveFamily`。                      | 關閉瀏覽器不保證伺服器端撤銷。已向使用者回報查核限制及僅撤銷該次登入 family 的方案，尚未執行。                                     |
| `same_sha_independent_review_ci_dev_merge` | 以原卡交接鎖定的候選和 PR 為準。                                                                                                      | 待 Gemini 獨立審查、同 SHA 完整 CI 及 dev 合併。                                                                                   |

版本與退出碼見原卡交接及工作樹的 `.local/ci-log-pax-session-cookie-redaction-20261229/`。只保留檢查結果，不保存子程序的原始失敗報告。
