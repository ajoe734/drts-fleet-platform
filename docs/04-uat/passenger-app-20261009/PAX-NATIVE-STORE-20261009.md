# 智行乘客｜iOS 與 Android 上架素材盤點

**兩平台都已有建置用圖示與版本設定，尚缺可送審的商店資料和真機驗收。** 本文是 `PAX-NATIVE-STORE-20261009-DEV` 的離線交付。盤點基準為 `dev` 的 `5cbab2fc3a773f820021f43b2cf84ae0927b5231`，包含 `8060bd38f`。缺件指以下來源尚無可採用的交付或回證，未查詢商店或服務帳號。

原卡 `PAX-NATIVE-STORE-20261009` 維持 `blocked`。本卡經 Gemini 獨立審查、同一候選 CI 與合併後，原卡沿用本文件的合併版本，供原負責人與 Claude 逐項判定 `pax-native-store_builds_and_store_readiness`。本卡不改原候選、不登錄原卡驗收。

## 1. 品牌、圖示與版本

[Expo 設定](../../../apps/passenger-app/app.config.ts) 的 `passengerAppConfig` 指定顯示名稱「智行乘客」、slug `drts-passenger-app`、scheme `drtspassenger`、直向、淺色與版本 `0.1.0`。[登入頁](../../../apps/passenger-app/components/auth/passenger-login-screen.tsx)與[共用頁首](../../../apps/passenger-app/components/application/passenger-screen-header.tsx)顯示「智行叫車」。[介面色票](../../../packages/ui-tokens/src/colors.ts)的 `PASSENGER_P5_COLORS` 主色為 `#0B5CAB`、頁首深色為 `#07437E`。兩圖皆有藍綠底、黃色 TAXI 車頂燈、「智行」及「智行叫車」。商店正式名稱、圖文一致性和識別碼歸屬待發版方確認。

| 平台    | 可沿用的原生設定                                                                           | 已追蹤的素材與用途                                                                                                                                                                                    | 仍需核對                                                                       |
| ------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| iOS     | `ios.bundleIdentifier = com.cctechsupport.drts.passenger`（暫定），`supportsTablet = true` | 未另設 `ios.icon`，使用頂層 `icon` → [icon.png](../../../apps/passenger-app/assets/icon.png)，1024 × 1024、8 位元 RGB、無 alpha 通道                                                                  | 可作 App 圖示來源。待核對目標安裝包的圖示、iPhone 與 iPad 顯示及商店預覽。     |
| Android | `android.package = com.cctechsupport.drts.passenger`（暫定）                               | 頂層 `icon` 同上。`android.adaptiveIcon.foregroundImage` → [adaptive-icon.png](../../../apps/passenger-app/assets/adaptive-icon.png)，1024 × 1024、8 位元 RGBA、透明外緣，`backgroundColor = #0D9488` | 可作啟動器前景。待核對遮罩裁切及小字辨識度，另缺獨立 Play 商店圖示與主題圖片。 |

`apps/passenger-app/assets/` 僅有這兩張圖。依上表順序，原圖 SHA-256 為 `325102d68e5e1696cbab64c43f2b3caa4f6a486d23ca5457c035cb1341f2b648`、`4c969d0abf192a23ad9e4416b4ca8223c12b459639029731980ff49e6e4ee3b4`。兩檔於 `6761fe586` 進入開發主線，無法據此認定舊成品含相同像素。

### 建置來源

[發布手冊](../../03-runbooks/passenger-app-native-release-runbook.md)與 [eas.json](../../../apps/passenger-app/eas.json) 對照如下。EAS CLI 固定 `21.4.0`，`cli.appVersionSource = remote`。[package.json](../../../apps/passenger-app/package.json) 也寫 `0.1.0`，其 `build` 只做型別檢查。iOS build number 與 Android versionCode 由 EAS 管理，下一號需對照遠端與商店最後接受版本，不能從本機版本或歷史號碼推算。

| Profile              | 模式與 EAS 環境                                       | Android                | iOS                                     |
| -------------------- | ----------------------------------------------------- | ---------------------- | --------------------------------------- |
| `preview`            | demo，preview，internal                               | APK                    | 內部分發裝置版                          |
| `preview-simulator`  | 繼承 preview                                          | 同 preview             | `simulator = true`，僅模擬器            |
| `configured-preview` | configured，preview，繼承 internal                    | 繼承 APK，未設自動遞增 | 內部分發，`autoIncrement = buildNumber` |
| `production`         | configured，production，store，`autoIncrement = true` | `app-bundle`（AAB）    | 商店分發封裝                            |

目前雙平台共用[手動建置流程](../../../.github/workflows/build-passenger-native.yml)，由 [ci-workflows](../../../repo-classification.json) 收錄。選定平台與 profile 後，流程傳入 `PASSENGER_APP_EAS_PROJECT_ID`，檢查設定，再等待 EAS 終態。兩個 configured 設定檔都會在所選環境及遠端安裝前執行[連線檢查](../../../apps/passenger-app/scripts/check-build-connection.mjs)，核對 `EXPO_PUBLIC_PASSENGER_MODE`、非空的 `EXPO_PUBLIC_PASSENGER_API_BASE_URL` 與 `EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI`。仍須核對目標包內實值、API 可達與 OAuth 回跳。流程沒有商店提交或 `lookup-existing` 入口。建置成功仍可能因無法下載而缺少檔案雜湊。

## 2. 商店資料逐項缺口

[乘客內容決策 §2](../../02-architecture/passenger-app-20261009/02_content_and_rules.md)與[帳號、行程及付款設計](../../02-architecture/passenger-app-20261009/01_system_sa_sd.md)提供文案依據。以下「可用」指能直接引用的資料或能示範的操作路徑。兩平台均未見整套定稿、上傳紀錄或審核結果。

| 項目       | 可用資料與來源                                                                                                                                                                                                                   | App Store Connect 尚缺                                                                                  | Google Play 尚缺                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 名稱與文案 | §1 的現行名稱。可引用「本服務僅提供預約叫車」，參考[預約](../../../apps/passenger-app/components/booking/native-booking-screen.tsx)及[行程紀錄](../../../apps/passenger-app/components/history/passenger-history-screen.tsx)畫面 | 正式名稱、副標題、描述、關鍵字、分類、分級與版本說明                                                    | 正式名稱、簡短與完整說明、分類、內容分級與版本說明                          |
| 視覺素材   | §1 兩張原圖。[乘客畫板](../../05-ui/passenger-app-design-20261015/README.md)可供構圖，[既有 iPhone 檢討](PAX-NATIVE-LOGIN-BOOKING-UI-REVIEW-20261129.md)可供避開測試入口和載入中畫面                                             | 目標版本的 iPhone、iPad 截圖組與圖示預覽                                                                | 獨立商店圖示、主題圖片、Android 手機截圖組，依實際支援裝置補平板圖          |
| 隱私       | §3 的政策設定與帳號刪除行為可供填表。按實際使用的帳號聯絡資料、上下車地點及行程、付款、客服與推播裝置資料逐項核對                                                                                                                | 公開隱私權政策網址、App Privacy 標籤，含各 SDK 的蒐集用途、與身分連結及追蹤判定                         | 公開政策網址、資料安全性表單，含第三方分享、保護方式、保留及刪除說明        |
| 刪除帳號   | §3 的 App 內操作步驟及未結清提示                                                                                                                                                                                                 | 可供審查的操作說明與目標版本示範，補資料保留項目及期間                                                  | App 內步驟、對外可用的刪除申請網頁與處理說明，含保留範圍及期間              |
| 支援與聯絡 | 客服 [02-2944-0985](../../../packages/contracts/src/passenger-fee-disclosure.ts)（`PASSENGER_SUPPORT_PHONE`），服務網域 `ride.smarttransport.tw`（內容決策第 1、2 項）                                                           | 已核准且可開啟的支援網址、審查聯絡人與聯絡方式                                                          | 商店支援信箱、公開支援頁與開發者聯絡資料確認                                |
| 審查與內測 | §1 的打包入口與 §4 歷史成品可定位版本                                                                                                                                                                                            | Apple Developer 與 App Store Connect 對應 App 的可用權限、登入審查指引、TestFlight 處理與測試者安裝回證 | Play Console 對應套件的可用權限、審查存取指引、AAB 上傳與內部測試軌安裝回證 |

截圖可按「登入入口 → 預約與時間 → 行程狀態 → 行程紀錄 → 我的帳號」取景。兩平台分別記錄語系、機型、像素尺寸、來源 SHA 與原生版號，以目標版本和去識別資料核對。設計稿、網頁截圖、舊包照片與 App 圖示均未列作商店截圖。

## 3. 政策、刪除與登入決策

- **條款與隱私**。§1 的 `configuredLegalPolicy` 及 [readNativePassengerLegalPolicy](../../../apps/passenger-app/lib/config.ts) 需要 `EXPO_PUBLIC_PASSENGER_TERMS_URL`、`EXPO_PUBLIC_PASSENGER_PRIVACY_URL` 和各自的 `TERMS_VERSION`、`PRIVACY_VERSION`（同前綴）。每欄依序採用 `EXPO_PUBLIC_PASSENGER_`、`EXPO_PUBLIC_`、`NEXT_PUBLIC_` 第一個非空值。兩個網址須為 HTTPS 且兩版號齊全。[啟動與同意畫面](../../../apps/passenger-app/lib/bootstrap.tsx)缺設定時會提示無法記錄同意。[示範隱私頁](../../../apps/passenger-app-web/app/demo/privacy/page.tsx)和服務網域都不能證明正式政策已公開。目標環境的內容、版號、可達性與商店填報一致性待核。
- **可引用的刪除步驟**。登入後從預約首頁進「我的帳號」→「刪除帳號」→「確認刪除帳號」，亦可選「保留帳號」。[帳號畫面](../../../apps/passenger-app/components/account/passenger-account-screen.tsx)呼叫 `passenger.deleteAccount()`。[DELETE /api/passenger-app/me](../../../apps/api/src/modules/passenger-app/account/passenger-account.controller.ts) 經 [deleteAccount](../../../apps/api/src/modules/passenger-app/account/passenger-account.service.ts) 同一交易撤銷工作階段並執行 [anonymize](../../../apps/api/src/modules/passenger-app/account/passenger-account.repository.ts)。[未結清檢查](../../../apps/api/src/modules/passenger-app/payment/unpaid-payment.guard.ts)可回 `409 pending_payment_block` 並回滾。成功會清除帳號個資與登入綁定，保留行程及交易紀錄。[網頁帳號頁](../../../apps/passenger-app-web/app/account/page.tsx)需讀取帳號，未驗為對外刪除申請入口。
- **Apple 登入待決**。[登入頁](../../../apps/passenger-app/components/auth/passenger-login-screen.tsx)按 API 回傳提供手機與 Email，另依瀏覽器與回跳支援顯示 Google、Facebook、LINE。未見 Apple 選項。依上述設計 §5 與內容決策第 11 項，由使用者決定是否實作 Sign in with Apple 及送審安排。未核對正式環境實際開放方式，亦未判定商店豁免。

## 4. 既有建置與簽署證據

### 11 月 22 日指定的 configured-preview

依 [PD-01 乘客範圍](../../../support/unblock/NATIVE-SIGNED-BUILD-READBACK-20261123/NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-PLANNING-DECISION.md)，保留 2026-11-22 的兩個 `INTERNAL` 成品。兩者的 Expo 內嵌名稱「智行乘客」、slug、scheme 與 §1 一致，封裝識別碼均為 `com.cctechsupport.drts.passenger`。歷史來源為 `c0821992b9885e5f6c0ff5970a46cd33ff987b38`，本地 Git 未能解析此物件。以下數字取自留存報告，未重下載或重新驗簽。

| 平台與終態         | 封裝版本               | 成品 bytes 與 SHA-256                                                         | 歷史檢查範圍                                                                                                    |
| ------------------ | ---------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Android `FINISHED` | APK `0.1.0 (1)`        | 69350977 · `cec7a33ced59b928fb58baabc515b71e1f568ffe0e6f4a11007f632fd6614d5d` | 已解析 manifest，原型工具核過 APK v2 摘要與簽章。缺平台 apksigner 及安裝驗證。                                  |
| iOS `FINISHED`     | Ad Hoc IPA `0.1.0 (4)` | 7890171 · `30b3adf9b7f9ef7740ca68ee89194716100ba074240bc4adf2122687ecd63dcd`  | 裝置版，曾核主程式與佈建檔 CMS、CodeDirectory 948 頁、特殊欄位雜湊與簽署權限。未驗 Apple 信任鏈及全部內嵌框架。 |

**回查方法**。以下機器紀錄相對於原卡的 `.local/system-release-20261123/`。主報告 `native-signed-builds.json`（本次 SHA-256 `7ef1110d4d78df6e01da019aa54fb48c246e925b5ad995cb7301acb810b7c34b`）取 `branded_builds` 與 `builds` 中 `role=passenger` 的兩列，對照 `creation_receipt`、`packaged_identity`、`artifact_readback.inspection` 及 `passenger_readiness_items`。

- 依原報告引用核對 `../firebase-20261108/passenger-zhixing-builds.json` 的來源檔雜湊、`../firebase-20261108/eas-zhixing-branded-builds-20261122.json` 的 `data.pa.byId`、`data.pi.byId`，以及 `native-existing-preview-readback.json` 的 `records` 與 `native-signed-original-review.json` 的 `branded_builds_verified`。後三份與主報告的乘客建置識別碼逐平台相符。範圍讀取僅取前四位元組，成品雜湊來自主報告的完整檔案檢查。`../firebase-20261108/eas-all-icon-builds-20261121.json` 的兩筆乘客識別碼均不同，已排除。
- **官方回證仍缺**。兩列 `fresh_authenticated_build_view=false`，缺對應這兩個包的授權終態讀回、可追溯的 Actions run 與來源綁定，以及同一成品的正式簽章、manifest／entitlements 回證。原報告可供獨立判讀既有檢查，簽章本身無法證明 Git 來源。無法取得或雜湊不合時保留缺口，不換包。

### Production 與後續內部版分開看

- **iOS production**。`existing-expo-production-build-findings.json` 記錄 run `44711787911`（`134df5cc4`）為 `ERRORED / XCODE_BUILD_ERROR`。11 月 23 日另一次 run `45108058264`、job `137473797081` 的來源為 `d26f09f5ed102bbb580347b787c3f662ca22dced`。該 `STORE` IPA `0.1.0 (5)` 為 `FINISHED`，9757427 bytes，SHA-256 `36b0036b6257b985b4f92f9f709e9e4e53ff14e089676762e6877b202281ef04`。`PAX-IOS-MERGED-PRODUCTION-PROFILE-RECEIPT-20261123` 曾接受其簽署證據。主報告 `passenger_production_existing_acceptance` 與 `pax-ios-merged-production-profile-receipt.json` 的雜湊一致，後續讀回時官方 run 已查無封存成品。該包簽署權限缺 `aps-environment`，`pax-ios-build5-connection-inputs.json` 亦未確認包內連線值。無 TestFlight 或推播驗收。
- **Android production**。上述紀錄未提供可核對的乘客 AAB、來源 run、簽署與內測軌回證。11 月 22 日 APK 僅供內部測試。
- **較新 iOS 內部版**。[登入與預約檢討](PAX-NATIVE-LOGIN-BOOKING-UI-REVIEW-20261129.md)記錄 11 月 30 日 run `46342251126` 的 `configured-preview` 也是 `0.1.0 (5)`，來源 `6c9bbfead` 與上述 STORE 包不同。12 月 3 日第 6 版曾缺連線設定，第 7 版有包內檢查，仍待真機登入與預約驗收。當日兩筆建置 [run 紀錄](../../../support/unblock/NATIVE-SIGNED-BUILD-READBACK-20261123/NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-MANUAL-UNBLOCK.md)（`47034471430`、`47039777776`）均不取代 11 月 22 日指定對象。

### 公開索引邊界

沿用 #3902 的 `operations/verification/native-existing-builds/README.md` §5 及 `public-receipt-index.cjs` 的 `createPublicReceiptIndex`（查核版本 `d34c64a514f16b85dd1b9febff46a779bc0c9813`）。該實作限定 12 月 1 日**司機** preview，未套用於乘客。以上為歷史盤點，沒有產生乘客索引或 `pair_indexed` 結論。

契約只公開 `schemaVersion=1`、`expectedSourceSha`、`controlledReceiptSha256`、`status`、`builds`。受控收據取原始位元組含尾端換行計算摘要，與報告、App 成品的雜湊分開。依 ANDROID、IOS 排序，每列僅有 `platform`、`status`、`sourceSha`、`sizeBytes`、`sha256`。未觀察的來源填 `null`，僅 `artifact_indexed` 可帶大小與雜湊，兩列及總結果都符合才有 `pair_indexed`。缺件保留 `blocked`，輸入不符契約時拒絕。建置識別碼、下載網址、原始回證、裝置與憑證資料、失敗細節及對應關係留在受控位置。

## 5. 真機通知待驗範圍

| 項目             | 現有依據                                                                                                                                                                                                                                                                                                                                                                                     | 原卡仍要取得的證據                                                                                                                                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Firebase 與 Maps | §1 的 `configuredGoogleServicesFile` 僅檢查 `PASSENGER_GOOGLE_SERVICES_ANDROID_FILE` 或 `PASSENGER_GOOGLE_SERVICES_IOS_FILE` 是否指向檔案。[Firebase 外掛](../../../apps/passenger-app/plugins/with-passenger-firebase.cjs)依平台啟用。11 月 22 日兩包的通知設定標誌為真，APK 有訊息服務，Android 地圖設定標誌為假。                                                                         | 目標包與 Firebase 專案、套件或 bundle 的對應、裝置註冊與 FCM 送達。Android 地圖另核對 `GOOGLE_MAPS_ANDROID_KEY` 配置及顯示。                                                                                                 |
| iOS APNs         | 有 iOS 服務檔才加入 `remote-notification` 及 `aps-environment`。`PASSENGER_IOS_APS_ENVIRONMENT` 預設 development，兩個 configured profile 均設 production。11 月 22 日 build 4 有簽入 production，11 月 23 日 build 5 未簽入。                                                                                                                                                               | 核對目標包實際簽署權限、佈建、Firebase 與 APNs 對接和 iPhone 收件。                                                                                                                                                          |
| 第一方推播       | [原生通知處理](../../../apps/passenger-app/lib/platform/native-passenger-firebase-notifications.ts)檢查平台、設定標誌、App 識別碼、版本及 `EXPO_PUBLIC_PASSENGER_NOTIFICATION_CONSENT_VERSION`。[FCM provider](../../../apps/api/src/modules/multi-taxi/fcm-push.provider.ts) 的 `isConfigured` 要求 `PASSENGER_PUSH_FIRST_PARTY_ENABLED=true` 且 `PASSENGER_PUSH_FCM_PROJECT_ID` 格式有效。 | 未讀取或變更線上旗標。需核對環境與投遞權限，分平台記錄[我的帳號 → 設定行程通知](../../../apps/passenger-app/components/application/native-passenger-application.tsx)、同意、裝置登錄、實際行程事件、發送時間與裝置收到時間。 |
| 點擊回行程       | 前景「查看行程」、背景 `onNotificationOpenedApp`、冷啟動 `getInitialNotification` 經 [openNotification](../../../packages/passenger-client/src/native/push-lifecycle.ts) 讀 `ride_ref`，以目前帳號查 `getRide` 並重核工作階段，再由 [onOwnedRide](../../../apps/passenger-app/lib/native-passenger-runtime.ts) 開啟行程。                                                                    | 各平台以同一測試包記錄機型、OS、版號、來源、去識別事件及點擊後正確行程畫面。另核對拒絕通知、無效行程、登出與換帳號後不開啟舊行程。                                                                                           |

僅回填上述缺件的去識別結果，沿用既有受控帳號與權限。未登入商店、讀取秘密、增加費用、改設定、派發建置、部署或發布。

## 6. 離線驗證與交接

本次新增盤點，無前輪退修或產品行為變更，舊版行為重現不適用。首版圖示盤點為 `dbb3ba7fe`，商店及回證盤點為 `022f6aab1`。候選完整 SHA、分支與 PR 由本卡交接紀錄綁定，合併 SHA 另由 GitHub bus 回填。原卡接回時引用該合併 SHA 下的本路徑，§4 對應建置與簽署，§2、§3、§5 對應上架及真機驗收。

| 驗收項           | 核對來源與位置              | 結果                                                                                                      | 限時檢查與退出碼                                                                                                 | 未驗範圍                                      |
| ---------------- | --------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 雙平台品牌與版本 | §1 設定、資產與連線檢查     | 兩個圖檔引用、PNG 標頭與摘要一致。四個 profile 符合輸入時通過，模式錯誤或 configured 缺任一連線欄位時拒絕 | Node.js 22.23.2 乾淨環境載入 `passengerAppConfig` 並以合成值呼叫正式檢查，20 秒，整體 0，拒絕案例各 1            | 未讀 EAS 環境或重建原生包                     |
| 上架資料         | §2、§3 商店欄位、畫面與 API | 逐項分列可用來源、缺件和刪除限制                                                                          | `git ls-files`、`rg` 與原圖目視核對，來源清單與引用檢查 0                                                        | 未送審、未驗公開網頁                          |
| 建置歷史與簽署   | §4 原報告及 #3902           | 11 月 21 日快照比對失敗（1），改按報告指定的 11 月 22 日快照，逐平台吻合。production 單列                 | Python 3.12.3 收據欄位與摘要比對，25 秒，0。另 `git cat-file -t c0821992b9885e5f6c0ff5970a46cd33ff987b38` 回 128 | 缺 Git 物件、授權讀回與正式簽署回證           |
| 推播與登入決策   | §3、§5 及下列兩組測試       | 建置流程與通知生命週期 38 項通過                                                                          | Vitest 4.1.4，100 秒，0。EAS、下載、裝置和 API 使用測試替身                                                      | 真機送達、點擊、登入決策及內測均待原卡        |
| 引用、差異、交審 | 本文件與基準的單檔差異      | 本機引用、格式及空白檢查通過                                                                              | Python 逐一核對 Markdown 相對連結與 Git 追蹤檔，20 秒，0。Prettier 3.8.2 與 `git diff --check` 各 0              | Gemini 審查、同一候選 CI 與合併以本卡紀錄為準 |

在儲存庫根目錄重跑下列檢查。完整離線核對命令及結果存於主工作區的 `.local/pax-native-store-20261009-dev/<候選完整 SHA>.log`，只留去識別結果。歷史收據比對須在有原卡受控檔案的機器執行。

```sh
doc=docs/04-uat/passenger-app-20261009/PAX-NATIVE-STORE-20261009.md
timeout 15s file apps/passenger-app/assets/*.png
timeout 15s sha256sum apps/passenger-app/assets/*.png
timeout 100s pnpm exec vitest run tests/unit/passenger-native-build/passenger-native-build.test.ts tests/unit/pax-native-app-20261009/native-push-lifecycle.test.ts
timeout 30s pnpm exec prettier --check "$doc"
timeout 20s git diff --check 5cbab2fc3a773f820021f43b2cf84ae0927b5231 HEAD
```
