# 智行乘客｜iOS 與 Android 上架素材盤點

**兩平台都已有建置用圖示與版本設定，尚缺可送審的商店資料和真機驗收。** 本文是 `PAX-NATIVE-STORE-20261009-DEV` 的離線交付。盤點基準為 `dev` 的 `5cbab2fc3a773f820021f43b2cf84ae0927b5231`，包含 `8060bd38f`。缺件指以下來源尚無可採用的交付或回證，未查詢外部帳號。

原卡 `PAX-NATIVE-STORE-20261009` 維持 `blocked`。本卡經 Gemini 獨立審查、同一候選 CI 與合併後，原卡由本文件的**合併版本**接回，供原 owner 與 Claude 逐項判定 `pax-native-store_builds_and_store_readiness`。本卡不改原候選、不登錄原卡驗收。

## 1. 品牌、圖示與版本

[Expo 設定](../../../apps/passenger-app/app.config.ts) 的 `passengerAppConfig` 指定顯示名稱「智行乘客」、slug `drts-passenger-app`、scheme `drtspassenger`、直向、淺色與版本 `0.1.0`。[登入頁](../../../apps/passenger-app/components/auth/passenger-login-screen.tsx)與[共用頁首](../../../apps/passenger-app/components/application/passenger-screen-header.tsx)顯示「智行叫車」。[介面色票](../../../packages/ui-tokens/src/colors.ts)的 `PASSENGER_P5_COLORS` 主色為 `#0B5CAB`、頁首深色為 `#07437E`。兩圖皆有藍綠底、黃色 TAXI 車頂燈、「智行」及「智行叫車」。商店正式名稱、圖文一致性和識別碼歸屬待發版方確認。

| 平台    | 可沿用的原生設定                                                                           | 已追蹤的素材與用途                                                                                                                                                                                    | 仍需核對                                                                       |
| ------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| iOS     | `ios.bundleIdentifier = com.cctechsupport.drts.passenger`（暫定），`supportsTablet = true` | 未另設 `ios.icon`，使用頂層 `icon` → [icon.png](../../../apps/passenger-app/assets/icon.png)，1024 × 1024、8 位元 RGB、無 alpha 通道                                                                  | 可作 App 圖示來源。待核對目標封裝的圖示、iPhone 與 iPad 顯示及商店預覽。       |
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

目前雙平台共用[手動建置流程](../../../.github/workflows/build-passenger-native.yml)，由 [ci-workflows](../../../repo-classification.json) 收錄。選定平台與 profile 後，流程傳入 `PASSENGER_APP_EAS_PROJECT_ID`，檢查設定，再等待 EAS 終態。兩個 configured 模式都會在所選環境及遠端安裝前執行[連線檢查](../../../apps/passenger-app/scripts/check-build-connection.mjs)，核對 `EXPO_PUBLIC_PASSENGER_MODE`、非空的 `EXPO_PUBLIC_PASSENGER_API_BASE_URL` 與 `EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI`。仍須核對目標包內實值、API 可達與 OAuth 回跳。流程沒有商店提交或 `lookup-existing` 入口。建置成功仍可能因無法下載而缺少檔案雜湊。
