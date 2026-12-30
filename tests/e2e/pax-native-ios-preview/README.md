# 乘客 iPhone 內部分發驗收

## 安裝路徑

使用 `configured-preview` 實機版建置產生的 `passenger-eas-config.log` 與 `passenger-eas-build-receipt.json`，兩份檔案放在同一個目錄。將 Expo 安裝頁網址單獨存放在只有自己可讀的檔案。使用建置工作對應的完整 Git SHA。驗收程式需要 Python 3.10 以上與 OpenSSL。從專案根目錄執行以下命令。

```sh
timeout 40s python3 -B -m unittest discover -s tests/e2e/pax-native-ios-preview
timeout 180s python3 -B tests/e2e/pax-native-ios-preview/verify_delivery.py \
  --source "$SIGNED_SOURCE" --receipt-dir "$RECEIPT_DIR" --page-file "$INSTALL_PAGE_FILE"
```

檢查會讀取安裝頁、該專案與建置的 iOS 安裝清單和清單內的 IPA。只有實機版、來源、檔案大小、SHA-256、套件、版本、連線驗證所用 JS bundle、有效的裝置佈建資料全部相符才會成功。失敗時可在 JSON 的 `stage` 看出卡在哪一步。若回傳 `ipa` 與 HTTP 404，應停止交付並重新取得有效的分發檔。重新交付前要再執行一次。輸出只含可供核對的摘要，安裝頁、安裝清單、IPA 和裝置編號不可加入版本庫。

OpenSSL 只檢查內嵌佈建內容的簽署完整性。Apple 信任鏈、App 簽章與簽署者是否在佈建檔內，另在 macOS 驗證相同 SHA-256 的 IPA。上述檢查不能確認某一支特定 iPhone 已安裝。

## 畫面

在相同來源以 Release 建立兩份 iOS 模擬器 App，先安裝對應版本，再使用 Maestro 2.13.0 執行該項流程。請在專用測試模擬器執行，流程會清除測試 App 狀態。

- `configured-preview` 連接共用測試 API。執行 `maestro test tests/e2e/pax-native-ios-preview/ios-launch-flow.yml`，確認手機和 Email 登入欄位與按鈕狀態。測試不送出驗證碼。
- `preview-simulator` 使用內建示意資料。執行 `maestro test tests/e2e/pax-native-ios-preview/ios-booking-flow.yml`，確認示意驗證碼、費用告知、上下車欄位、預約時間、跨月取消、帳號、歷史和付款方式。測試不建立訂單。
- 實體 iPhone 安裝、冷啟動以及本人收取驗證碼須另記實機版號與結果。示意驗證碼無法證明簡訊投遞。
