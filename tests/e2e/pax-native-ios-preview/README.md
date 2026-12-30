# 乘客 iPhone 內部分發驗收

## 安裝路徑

使用 `configured-preview` 實機版建置產生的 `passenger-eas-config.log` 與 `passenger-eas-build-receipt.json`，兩份檔案放在同一個目錄。將 Expo 安裝頁網址單獨存放在只有自己可讀的檔案。使用建置工作對應的完整 Git SHA。驗收程式需要專案的 Node.js、Playwright 與 Chromium，以及 Python 3.10 以上與 OpenSSL。從專案根目錄執行以下命令。

```sh
timeout 40s python3 -B -m unittest discover -s tests/e2e/pax-native-ios-preview
timeout 40s node tests/e2e/pax-native-ios-preview/install-request.test.mjs
timeout 240s python3 -B tests/e2e/pax-native-ios-preview/verify_delivery.py \
  --source "$SIGNED_SOURCE" --receipt-dir "$RECEIPT_DIR" --page-file "$INSTALL_PAGE_FILE"
```

檢查由沒有登入狀態的 Chromium 模擬 iPhone，在安裝頁點「Install」。若出現「How to install on iOS」，繼續點「Confirm」。驗收程式核對瀏覽器交給 iOS 的安裝要求確實指向該專案與建置的清單，再下載清單和 IPA。清單的版號可能為通用值，實際版本及建置編號以 IPA 的 Info.plist 和簽名回執交叉核對。只有實機版、來源、檔案大小、SHA-256、套件、版本、連線驗證所用 JS bundle、有效的裝置佈建資料全部相符才會成功。失敗時可在 JSON 的 `stage` 看出卡在哪一步。若回傳 `ipa` 與 HTTP 404，應停止交付並重新取得有效的分發檔。重新交付前要再執行一次。輸出只含可供核對的摘要，安裝頁、安裝清單、IPA 和裝置編號不可加入版本庫。

OpenSSL 只檢查內嵌佈建內容的簽署完整性。Apple 信任鏈、App 簽章與簽署者是否在佈建檔內，另在 macOS 驗證相同 SHA-256 的 IPA。上述檢查不能確認某一支特定 iPhone 已安裝。

## 畫面

在相同來源以 Release 建立兩份 iOS 模擬器 App，先安裝對應版本，再使用 Maestro 2.13.0 執行該項流程。請在專用測試模擬器執行，流程會清除測試 App 狀態。

- `configured-preview` 連接共用測試 API。執行 `maestro test tests/e2e/pax-native-ios-preview/ios-launch-flow.yml`，確認手機和 Email 登入欄位與按鈕狀態。測試不送出驗證碼。
- `preview-simulator` 使用內建示意資料。執行 `maestro test tests/e2e/pax-native-ios-preview/ios-booking-flow.yml`，確認示意驗證碼、費用告知、上下車欄位、預約時間、跨月取消、帳號、歷史和付款方式。測試不建立訂單。
- 實體 iPhone 安裝、冷啟動以及本人收取驗證碼須另記實機版號與結果。示意驗證碼無法證明簡訊投遞。

## 逾時與重試

在隔離的 iOS 模擬器執行第三組測試。它使用同一份 App 程式與 `configured-preview` 設定，將 API 改為模擬器所在主機的 `https://127.0.0.1:39443`。此設定僅供本機建置與模擬器使用，不可上傳 EAS 或變更共用環境。完整建置、憑證初始化、測試及截圖步驟見[隔離模擬器工作流程](https://github.com/ajoe734/drts-fleet-platform/blob/66a9a2703ba0fb48167080153f908bc85646ba7d/.github/workflows/build-passenger-native.yml)。

完成模擬器版編譯並安裝後，以 `SIM_ID` 指定此次建立的測試模擬器，在專案根目錄用 Bash 執行以下命令。此處的測試 CA 只加入該模擬器。驗收後移除該次專用模擬器。

```bash
set -eu
dir=tests/e2e/pax-native-ios-preview
tls="$(mktemp -d)"
bash "$dir/make-fixture-tls.sh" "$tls"
xcrun simctl keychain "$SIM_ID" add-root-cert "$tls/ca.pem"
node --import tsx "$dir/fixture.mts" "$tls" &
pid=$!
trap 'kill "$pid" || true; wait "$pid" || true; rm -f "$tls"/{ca.pem,ca.srl,server.pem,server.key,openssl.cnf,restore}; rmdir "$tls"' EXIT
curl --cacert "$tls/ca.pem" --fail --retry 5 --retry-connrefused --max-time 10 \
  https://127.0.0.1:39443/api/passenger-app/auth/providers
maestro --device "$SIM_ID" test "$dir/ios-retry-flow.yml"
touch "$tls/restore"
maestro --device "$SIM_ID" test "$dir/ios-restore-flow.yml"
```

`fixture.mts` 使用本機示意資料，只在迴路介面提供服務。第一組流程先模擬驗證成功後帳號查詢延遲，再模擬預約設定延遲。兩次回應均延遲 22 秒，畫面應在 15 秒後開放重試。重讀帳號後，乘客應可接著閱讀費用告知、填寫上下車地址、選擇日期及開啟帳號頁。

第一組流程最後會關閉 App。保留同一個模擬器、服務程序與登入狀態，建立 `restore` 標記，再開始第二組流程。服務會延遲重開 App 後的第一筆帳號查詢。預期點選「重新讀取帳號」後可直接進入預約頁，無須重填驗證碼。重跑整組測試時需重啟服務並使用新的測試憑證目錄。
