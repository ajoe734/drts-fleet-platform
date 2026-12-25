# DRV-ONB-012 共享 dev 就緒清單（2026-12-25）

本清單由 DRV-ONB-012-DEV-3 產出，接回原卡 DRV-ONB-012。讀取時間為 2026-12-25 03:17Z 至 03:30Z，全部唯讀。**這裡沒有登錄任何驗收**，六項驗收鍵、Gemini2 負責與 Codex2 獨審都不變。

## 結論

- 共享 dev 的司機通知**已經開啟**，App 關聯與啟用頁都正常。目前掛載的簡訊商是 Twilio。
- 三竹尚未開通，由 PAX-SMS-PROVIDER-20261009 追蹤。使用者已決定等三竹開通後才做真實簡訊送達驗收，不改用其他簡訊商。所以簡訊實收與簡訊點擊仍須等待。
- 修正前的部署檢查只認 Twilio。只有三竹時，開啟司機通知會使部署失敗。本卡已修正，但**共享 dev 部署版 `1e57a548` 尚未包含**，實收前要先部署含本修正的版本。
- 簽署版 App 的實機步驟仍需要 Android 與 iPhone 各一支未登入的受控裝置，以及一支已有司機登入的裝置。

### 建立三竹秘密前要先知道的兩件事

1. **帳號與密碼要在同一次部署前一起建立。** 共享 dev 的開關是 `true`，只建立其中一項時，下一次 dev 部署會停止並指出缺少的名稱，即使 Twilio 四項齊全也一樣。既有紀錄也要求等三竹確認允許清單後才建立（`.local/mitake-egress-ip-20261224/README.md`）。
2. **改用三竹後，語音訂車結果簡訊會停用。** 共享 dev 設定 `VOICE_BOOKING_RESULT_DELIVERY=twilio`，該功能只讀 Twilio 設定（`voice-booking-result-delivery.ts` 的 `createTwilioVoiceBookingResultDelivery`）。修正前，司機通知會順帶掛載 Twilio，因此這項功能不受影響。修正後依驗收條件只掛三竹。以正式函式實測，只有三竹設定時會回傳 `null`，工作項目記為失敗，不會誤報成功。這不擋司機開通，需由語音功能另行處理。

## 部署版本

| 項目           | 部署 run 51560880604                                                                                                                       | 03:00Z 之後的新部署              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| 完整 SHA       | `1e57a54869ea6a17f5418d46a9ce986a2087b65e`                                                                                                 | 截至 03:25Z 沒有新的部署 run     |
| 結果           | [成功](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51560880604)，2026-12-24 09:59Z 開始                                    | 不適用                           |
| API revision   | `drts-dev-api-00394-jhf`                                                                                                                   | 不適用                           |
| 現行服務版本   | 03:25Z 讀 `https://api.smarttransport.tw/health`，`candidate_sha` 相同                                                                     | 不適用                           |
| 與本卡基準差異 | 本卡基準為 `18ae0d1c99bd31899390b6d451e2376d31311ea5`，已含 `e14fbfb68ce6808d1f0f0f52f0eaa50592fbfeea`，比部署版多 83 個提交（不含本修正） | 實收前需要一次含本修正的正式部署 |

## 設定與端點

### GitHub 變數

| 變數                                              | 狀態                               | 沒有 `DEV_` 前綴的備用名稱                           |
| ------------------------------------------------- | ---------------------------------- | ---------------------------------------------------- |
| `DEV_DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED`     | 已設定，值為 `true`，2026-12-04 起 | `DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED` 未設定     |
| `DEV_DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS` | 已設定 1 組指紋，2026-12-03 起     | `DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS` 未設定 |
| `DEV_DRIVER_ONBOARDING_IOS_APP_ID`                | 已設定，2026-12-03 起              | `DRIVER_ONBOARDING_IOS_APP_ID` 未設定                |

`dev` environment 沒有另設變數，因此以上 repository 變數就是部署使用的值。

### 公開端點

2026-12-25 03:17Z 讀取。三個回應的 `x-drts-candidate-sha` 都是 `1e57a54869ea6a17f5418d46a9ce986a2087b65e`。

| 路徑                                      | 狀態碼 | `cache-control`       | 內容                                                                     |
| ----------------------------------------- | ------ | --------------------- | ------------------------------------------------------------------------ |
| `/.well-known/assetlinks.json`            | 200    | `public, max-age=300` | 有 Android 關聯：`com.cctechsupport.drts.driver` 與 1 組指紋，與變數相同 |
| `/.well-known/apple-app-site-association` | 200    | `public, max-age=300` | 有 iOS 關聯：與變數相同的 App 識別碼，路徑 `/driver-activate`            |
| `/driver-activate`                        | 200    | `no-store`            | 靜態說明頁，請使用者在 App 開啟連結，或輸入建檔手機與六位數代碼          |

### 部署日誌中的開關與掛載

來源是 run 51560880604 的 [Deploy services job 159363921018](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51560880604/job/159363921018)。只列名稱。

| 項目             | 實際值                                                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 通知開關         | API 環境變數 `DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED=true`                                                                      |
| 司機通知專用秘密 | `DRIVER_ONBOARDING_CODE_PEPPER`、`DRIVER_ONBOARDING_DELIVERY_KEY` 已掛載                                                         |
| 郵件             | `REMOTE_SMTP_HOST`、`_PORT`、`_USERNAME`、`_PASSWORD`、`_FROM_EMAIL`、`_RECIPIENT_ALLOWLIST` 與 `NOTIFICATION_FROM_EMAIL` 已掛載 |
| 簡訊             | `TWILIO_ACCOUNT_SID`、`TWILIO_API_KEY_SID`、`TWILIO_API_KEY_SECRET`、`TWILIO_FROM_NUMBER` 已掛載。沒有任何 `MITAKE_*`            |
| 乘客簡訊         | 同一組 Twilio 與 `PASSENGER_OTP_PEPPER`，合併後每個名稱只有一次                                                                  |

掛載存在只代表 Secret Manager 有該名稱，不代表值有效或訊息能送達。

### 排程與工作負載授權

只引用既有收據，沒有申請新權限。

| 項目                                                      | 狀態                  | 依據                                                                                                                                                                                                                                                   |
| --------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 排程工作 `drts-dev-driver-onboarding-notifications-drain` | 2026-12-04 存在且啟用 | 收據記錄每分鐘一次、`ENABLED`，02:46:36Z 的一次執行回 HTTP 201（`.local/passenger-app-20261009/sms-twilio/live-sms-verification-20261204.json`）                                                                                                       |
| 同一排程的**目前**狀態                                    | 未知                  | 最近一次唯讀匯出 [run 51696966607](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51696966607)（2026-12-25 00:50Z）因缺少 `cloudscheduler.jobs.list` 權限而失敗。12-24 另有「scheduled drains 201」紀錄，但沒寫明是哪一個排程，不能採用。 |
| 工作負載授權（`driver:onboarding:notify` 與該路徑）       | 未知                  | 沒有查到登錄內容的收據。12-04 的 HTTP 201 顯示當時排程能通過該端點的授權，但不能證明目前的登錄內容。查明方式：手冊 5.3 節第 4 步的兩個唯讀查詢，由已有權限的人執行。                                                                                   |

### Android 指紋與 iOS 識別碼

只比對 NATIVE-SIGNED-BUILD-READBACK-20261123 已公開的資料，出處為 `support/unblock/NATIVE-SIGNED-BUILD-READBACK-20261123/` 與所列公開 run。

| 簽署成品來源                                    | Android 指紋                                                                                                                 | iOS 識別碼                                                                                                                              |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 11/27 預覽版 `47a20f01`                         | 與目前設定相同（[run 46430855680](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46430855680) 的 Android 部分） | 與目前設定相同，且回報會對設定的網域啟用（[run 46433020409](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46433020409)）  |
| 12/01 預覽版 `fe90a581`，目前最新的司機成功建置 | 未知。[run 46738410254](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46738410254) 的公開紀錄沒有簽章指紋      | 未知。[run 46738416641](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46738416641) 的公開紀錄沒有簽署後的識別碼與網域權限 |

11/27 的讀回來自未合併的臨時分支，只能當參考，不能代替正式收據。12/01 成品的受控讀回由 NATIVE-SIGNED-BUILD-READBACK-20261123 處理，目前為 `blocked`。

## 九種情境

情境來自 `docs/04-uat/driver-onboarding-dual-channel-acceptance.md`。「可自行實測」指可由工作者使用既有測試信箱、瀏覽器或模擬器完成。寄信的項目都要等 2026-12-25T18:15Z 之後，因為測試信箱目前由 SR-LIVE-MAIL-001 使用。既有的 PG 測試已驗證不需真實寄送的部分，下表不重複列。

| #   | 情境                 | 可自行實測                                                                                                                                                                                                                                       | 缺少的具體設定或裝置                                                                                                    | 來源                                                                                          |
| --- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 1   | 首次核可             | **部分可測。** 瀏覽器完成車隊送審、平台核可與遮罩狀態回讀。18:15Z 後以測試信箱實收 Email。車隊送審、撤回、再送審的瀏覽器流程已在部署版通過（下方註 1）。                                                                                         | `drts-dev-mitake-username`、`drts-dev-mitake-password` 與三竹允許清單確認；受控手機一支。缺簡訊就不能核對兩則代碼相同。 | PAX-SMS-PROVIDER-20261009；SR-LIVE-MAIL-001                                                   |
| 2   | 簡訊點擊             | **部分可測。** Android 模擬器可測冷啟動開連結、完成驗證與進入工作台。目前沒有司機 App 的模擬器流程，可參考 `passenger-android-return-emulator.yml`。模擬器用的除錯簽章不在 `assetlinks.json`，因此不能證明系統會自動開啟 App。                   | 同情境 1 的三竹設定；簽署版 Android App；兩支實體 Android 手機（第二支測重放被拒）。                                    | PAX-SMS-PROVIDER-20261009；NATIVE-SIGNED-BUILD-READBACK-20261123                              |
| 3   | Email 點擊           | **部分可測。** 18:15Z 後可實收 Email，並在瀏覽器版司機 App 開啟連結。瀏覽器版開啟啟用連結並進入工作台已在部署版通過，但該連結由營運端產生，不是由 Email 取得（註 1）。                                                                           | 簽署版 iOS App；實體 iPhone，分別測未啟動與在背景；每次使用獨立邀請。「簡訊連結無法再次綁定」另需三竹。                 | NATIVE-SIGNED-BUILD-READBACK-20261123；PAX-SMS-PROVIDER-20261009                              |
| 4   | 原本已登入           | **可測 App 邏輯。** `apps/driver-app/tests/unit/driver-activation-screen.test.ts` 已涵蓋「顯示已有登入且可繼續使用」。瀏覽器版可再測一次。                                                                                                       | 簽署版 App 與一支已有其他司機登入的實體手機。                                                                           | NATIVE-SIGNED-BUILD-READBACK-20261123；原卡受控裝置                                           |
| 5   | 手動六位數           | **可測。** 18:15Z 後由測試信箱取得代碼，在瀏覽器版輸入正確與錯誤的手機及代碼，再開同組連結。`0` 開頭的代碼是隨機產生，共享 dev 不能指定，需重複送件直到出現；`tests/unit/driver-onboarding-notifications/delivery.test.ts` 使用 `0` 開頭的代碼。 | 測試信箱可用時段。若原卡要求在簽署版 App 操作，另需實體手機。                                                           | SR-LIVE-MAIL-001                                                                              |
| 6   | 代碼試錯             | **可測。** 18:15Z 後在瀏覽器版連錯五次，再試正確代碼，最後開 Email 的原始連結。                                                                                                                                                                  | 測試信箱可用時段。                                                                                                      | SR-LIVE-MAIL-001                                                                              |
| 7   | 期限、停權、證照失效 | **可測。** 用三份獨立邀請。停權由管理端操作後立即測；期限要實際等 24 小時。在共享 dev 讓證照失效的畫面操作方式本次未確認。                                                                                                                       | 簽署版 App 看到的拒絕提示需要實體手機。                                                                                 | `driver-device-session.service.ts` 的 `DRIVER_INVITATION_EXPIRES_IN_HOURS = 24`；原卡受控裝置 |
| 8   | 重送、回滾與通道失敗 | **部分可測。** 瀏覽器可測重複核可的提示。回滾、暫時失敗、受理不明已由真資料庫測試驗證（11 案）。                                                                                                                                                 | 共享 dev 上的真實供應商暫時失敗與受理不明：未知，沒有查到能在共享 dev 製造這兩種結果的既有方法。簡訊部分另需三竹。      | `apps/api/tests/unit/driver-onboarding-delivery.pg.test.ts`；PAX-SMS-PROVIDER-20261009        |
| 9   | 無 App 或掃描預覽    | **可測。** 今天以 HTTP GET 讀 `/driver-activate` 得 200，只顯示說明頁。18:15Z 後可用真實連結先 GET 數次，再於瀏覽器版兌換，確認 GET 不消耗邀請。                                                                                                 | 「之後用簽署版 App 仍能兌換」需要實體手機。                                                                             | NATIVE-SIGNED-BUILD-READBACK-20261123；原卡受控裝置                                           |

註 1：[Candidate SHA operational acceptance job 159372322675](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51560880604/job/159372322675) 在同一部署版成功。該流程的司機 Email 使用保留網域、手機使用演練號碼，**沒有實收任何訊息**。演練號碼的 `skipped` 不計入實收。

測試信箱只有 SR-LIVE-MAIL-001 已授權的兩個別名可收信，收件允許清單以外的地址會被拒絕。自行實測須先與該卡協調使用時段。

## 六項驗收鍵

全部**未登錄**。實收與真機證據必須和部署是同一 SHA，因此下表的現有 run 只供參考。

| 驗收鍵                                | 目前狀況                                                                                                                     | 還缺什麼                                                                                                                                               |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dev_deploy_run_url`                  | 可自行取得。目前有 run 51560880604。                                                                                         | 含本修正、且三竹兩項秘密齊全的新部署 run。                                                                                                             |
| `dev_deploy_sha`                      | 可自行取得。目前為 `1e57a54869ea6a17f5418d46a9ce986a2087b65e`。                                                              | 同上部署的完整 SHA。                                                                                                                                   |
| `operational_acceptance_run_url`      | 可自行取得。目前同一 run 的 job 159372322675 成功。                                                                          | 新部署 run 的同一項 job。是否足以支持本鍵由 Codex2 判定。                                                                                              |
| `operational_acceptance_sha`          | 可自行取得。目前與部署 SHA 相同。                                                                                            | 新部署的完整 SHA。                                                                                                                                     |
| `driver_onboarding_dual_delivery`     | **不能完整自測。** Email 可在 18:15Z 後自測。2026-12-04 的兩則 Twilio 測試只到供應商「已送出」，使用者未確認收到，不能採用。 | 三竹開通與允許清單確認；`drts-dev-mitake-username`、`drts-dev-mitake-password`；受控手機實收；同一邀請的 Email 實收。來源：PAX-SMS-PROVIDER-20261009。 |
| `driver_onboarding_native_activation` | **不能自測。** 瀏覽器版與模擬器不能代替簽署成品。                                                                            | 簽章與目前關聯相符的 Android、iOS 成品收據（NATIVE-SIGNED-BUILD-READBACK-20261123）；原卡所列實體手機。                                                |

## 本卡修正與驗證

| 驗收項                        | 原始碼依據與修改位置                                                                                                                                                                       | 舊版重現 → 修正版結果                                                                                                                                                                                          | 檢查與證據                                                                               | 未驗項                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------- |
| 部署檢查與 API 選同一家簡訊商 | `operations/deployment/resolve-driver-onboarding-secret-mounts.sh`。規則與 `.github/workflows/deploy-dev.yml` 第 1181 至 1190 行、`twilio-sms.adapter.ts` 的 `createSmsPortFromEnv` 相同。 | 舊版：只有三竹時以 `requires complete Twilio SMS secrets (missing drts-dev-twilio-account-sid)` 結束。修正版：掛載三竹兩項，`MITAKE_API_URL` 存在才加入，沒有 `TWILIO_*`。只有一項三竹時拒絕並指出缺少的名稱。 | `tests-before-fix.log`：10 失敗、22 通過。`tests-after-fix.log`：32 通過，含原有 16 案。 | 沒有真實三竹秘密，未在共享 dev 實跑 |
| 合併後每個變數只出現一次      | 測試直接執行 `Resolve passenger app optional secret mounts` 與 `Deploy — api` 內的合併段落，再以 `createSmsPortFromEnv` 確認選到的簡訊商。                                                 | 三竹、兩家都有、Twilio 三種情況都通過。                                                                                                                                                                        | 同上                                                                                     | 同上                                |
| 其餘行為不變                  | 開關為 `false`，以及只有 Twilio、Twilio 不全、兩家都沒有。                                                                                                                                 | 新舊腳本的退出碼、輸出與 `GITHUB_OUTPUT` 逐字相同。                                                                                                                                                            | `compare-resolvers.txt`：18 種組合，12 種相同，6 種依設計改變                            | 無                                  |
| 不讀取秘密值                  | 假 `gcloud` 記錄每次呼叫。                                                                                                                                                                 | 所有呼叫都是 `secrets describe`；輸出只有「變數=秘密名稱:latest」。                                                                                                                                            | 同上兩份測試紀錄                                                                         | 無                                  |
| 語音簡訊受影響                | `createVoiceBookingResultDelivery`                                                                                                                                                         | 只有三竹時回傳 `null`；有 Twilio 四項時為 `twilio`。                                                                                                                                                           | `voice-sms-after-mitake.log`：2 通過                                                     | 需語音功能另行處理                  |

本機紀錄在 `/home/lupin/workspace/drts-fleet-platform/.local/drv-onb-012-dev-3/`，環境為本 VM，使用假 `gcloud`，沒有雲端呼叫。

相關的 13 個部署與簡訊測試檔另跑一次：432 案中 429 通過，3 案在主機高負載下超過預設 5 秒逾時（`related-tests.log`）。這 3 案所在的兩個檔案把逾時放寬到 60 秒後 13 案全過（`related-tests-rerun-60s.log`），本卡沒有修改它們。改動的測試檔通過 ESLint 與單檔型別檢查。完整型別檢查與測試由候選的 hosted CI 執行，撰寫時尚無結果。重跑方式：

```bash
timeout 170 pnpm exec vitest run tests/unit/deploy-dev-driver-onboarding-workflow.test.ts
```

## 本卡未改、需要其他卡處理

- `.github/workflows/deploy-dev.yml` 第 1112 行的註解仍寫 `complete Twilio SMS`。該檔由 ENTRY-TENANT-GOOGLE-OIDC-20261005 持有。
- 同檔第 1386 至 1394 行的語音簡訊註解寫著沿用 Twilio 掛載、不使用三竹，改用三竹後就不成立。
- 正式發布流程有同樣限制。`operations/verification/production-release-rail/driver-onboarding.cjs` 第 9 至 16 行固定列出四項 Twilio，第 60 至 61 行在開啟時全部要求，第 82 行的錯誤訊息也只寫 Twilio。`rail.cjs` 第 109 至 126 行的選用秘密清單同樣沒有 `MITAKE_*`。正式環境要用三竹前須先修改。

## 接回 DRV-ONB-012

1. 本卡合併後，把合併 SHA 與本檔位置回報原卡。
2. 18:15Z 之後，先做不需三竹與實機的項目：情境 5、6、7、9 的瀏覽器部分，以及情境 1、3 的 Email 實收。
3. 三竹確認允許清單後，同時建立兩項三竹秘密，再部署含本修正的版本。
4. 用該次部署的 SHA 完成簡訊實收與真機開通，交 Codex2 獨立核驗。
