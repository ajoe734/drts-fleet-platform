# 乘客 App 登入與預約首頁 UI 檢討

## 2026-12-30 再交付前檢討

第 6 版曾因缺少連線設定而在啟動時停住。第 8 版（`2202030fba60e7d72b88064eaa9756faefe63b0d`）已補上預覽環境設定並改善啟動失敗時的重試。12 月 4 日在 iPhone 16、iOS 18.5 模擬器分別通過[共用測試環境登入入口](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47291521041)及[演練資料預約流程](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47377663845)。12 月 11 日用同版 SDK 和受控演練帳號完成共用測試環境的登入和預約資料讀取。上述檢查沒有驗證使用者手機上的安裝。

12 月 30 日 05:58 UTC 從開發 VM 重測第 8 版 EAS 內部分發。安裝頁和 iOS 安裝清單都回傳 HTTP 200，清單指定的 IPA 卻回傳 HTTP 404。原因尚未獲分發服務確認。舊連結暫停交付。[檢查結果](../../../.local/passenger-native-ui-20261129-check/ios-startup-20261203/recovery-verified/build8-ota-availability-20261230.json)

### 本次放行標準

1. 重新簽署 iOS `configured-preview`。記錄來源 SHA、建置編號及環境。核對啟動設定、實機佈建、有效期與可安裝的裝置範圍。
2. 從提供給乘客的安裝頁走到安裝清單，再下載實際 IPA。比對回執的位元組數及 SHA-256。任一環節失敗即暫停交付。保存可重跑的檢查，避免在公開紀錄留下安裝網址或裝置識別碼。
3. 驗證登入欄位、預約資料讀取、日期時間與帳號導覽。各自標明共用測試 API、模擬器、演練資料與實機證據的範圍。驗收不建立真實訂單或扣款。
4. 僅將已登記 iPhone 上實際安裝、冷啟動及本人收取驗證碼列為 `external_gate`（實體裝置與本人身分）。自動化檢查先完成，實機驗收另記版本及結果。

### 畫面回歸風險與修正決定

檢查開發分支 `15cbfa9f8de0a519fb43342abc077418be7ed1d4` 發現兩點。其一，啟動失敗時仍只有一句文字，缺少聯絡選項。沿用登入頁的品牌頁首與客服號碼，提供撥號及無法撥號時的手動聯絡方式，保留無效設定時停止連線的行為。其二，預覽版未設定條款時，在登入和預約頁上方重複展示帳號頁已有的警告。將缺少條款的提示集中在「我的帳號」，無法讀取帳號時仍可見。已設定條款時仍需完成同意，正式建置缺少任一必要設定仍須失敗。以單元測試和模擬器驗證。

### 第 9 版驗收結果

2026-12-30 的內部分發版為 **0.1.0 (9)**，支援 iOS 15.1 以上已登記的 iPhone。程式修正 `eb0341e25fc319cd6f712b552d21b1101997fe14` 與實際封裝來源 `b32f8951b0670b90ec3676458d1637665cafc094` 的乘客 App 目錄完全相同。簽名建置額外包含驗收流程。以下分別列出實機安裝包、共用測試 API 和模擬器的檢查結果。

- [GitHub Ubuntu 自動驗收](https://github.com/ajoe734/drts-fleet-platform/actions/runs/52692030807/job/163070835700)通過型別檢查、613 項 App 測試及 12 項乘客 SDK 測試。開發 VM 的工作區（基準 `c0a5b7aa4513fa6b93596d255a9211db7242f33d` 加上同項修正）另驗證啟動及條款畫面共 17 項。
- [EAS 簽名建置](https://github.com/ajoe734/drts-fleet-platform/actions/runs/52692030807/job/163070835988)從 Hermes 讀回實際生效的模式、API 與登入回跳設定，均與預覽環境相符。開發 VM 以全新 Chromium 瀏覽器模擬 iPhone 15，從 Expo 安裝頁點「Install」與「Confirm」，確認交給 iOS 的清單屬於本次建置。安裝頁、清單和實際下載的 IPA 都回傳 HTTP 200。安裝檔共 7,964,420 位元組，SHA-256 為 `cab1fe793e372eeef77e80cb8fba24b4ca791bd710eb0b9bd0ee5f18ef60f98e`。[可重跑的安裝驗收](../../../tests/e2e/pax-native-ios-preview/README.md)
- [macOS 15 簽章驗證](https://github.com/ajoe734/drts-fleet-platform/actions/runs/52693180749)核對相同 IPA 的 Apple 簽章、套件名稱、版本及簽署憑證。佈建檔內有已登記裝置，有效期至 2027-11-20 09:10 UTC。該有效期無法保證分發檔在相同期間都可下載。
- 開發 VM 以同版 SDK 和受控演練帳號登入共用測試 API。手機、Email 均有開放，模擬驗證碼登入成功。帳號、費率、預約設定及付款方式都回傳 HTTP 200，最後登出成功。沒有傳送簡訊、預約車輛或扣款。[去識別讀取紀錄](../../../.local/passenger-native-ui-20261129-check/ios-startup-20261203/dec30/booking-read.json)
- iPhone 16、iOS 18.5 的兩組模擬器測試使用上述封裝來源。[連線版登入頁](https://github.com/ajoe734/drts-fleet-platform/actions/runs/52692030807/job/163070836085)已確認入口、手機、Email 及輸入後啟用傳送按鈕。[示意預約流程](https://github.com/ajoe734/drts-fleet-platform/actions/runs/52692030807/job/163070835986)已驗證費用告知、上下車欄位、選擇明天 18:25、切至下月後取消保留原時間，並可從帳號開啟行程紀錄及付款方式。
- 在開發 VM 用相同來源的 SDK 和讀取逾時程式，對 [HTTPS 隔離測試服務](../../../tests/e2e/pax-native-ios-preview/fixture.mts)重現慢請求。預約設定初次讀取在 15.008 秒逾時，重試 0.282 秒即完成，原始讀取到 22.070 秒才回來。[量測紀錄](../../../.local/passenger-native-ui-20261129-check/ios-startup-20261203/dec30/loopback-booking-read.json)
- [iPhone 隔離服務重試測試](https://github.com/ajoe734/drts-fleet-platform/actions/runs/52694752114)的驗收提交是 `66a9a2703ba0fb48167080153f908bc85646ba7d`。編譯前確認乘客 App、共用 SDK、合約、UI 樣式及鎖定檔與第 9 版相同。模擬器將 API 指向隔離測試資料，未啟用示意操作面板。畫面依序通過驗證碼、讀取中、逾時、重試、費用告知、上下車地址與跨年選日。帳號頁可見缺少條款設定的提示，登入與預約首頁皆無此提示。[四頁截圖與驗收範圍](../../../.local/passenger-native-ui-20261129-check/ios-startup-20261203/dec30/passenger-iphone-9.pdf)

第 6 版 IPA 也已回傳 HTTP 404，無法重新比對舊裝置清單。這部 VM 沒有連接實體 iPhone。實機安裝、冷啟動及本人收取驗證碼仍待裝置確認。正式發布前仍須由發布方提供條款及隱私權政策網址與版號。

## 2026-11-30 登入與預約首頁檢討

兩張 iPhone 截圖都和既有乘客 App v2 畫板有可核對的差異。登入入口混入測試快捷操作，手機與 Email 也沒有進入各自的輸入畫面。預約首頁露出推播設定訊息與測試帳號名稱，四個等寬按鈕把預約內容往下推。截圖也拍到預約資料載入中，但單張照片無法判斷等待了多久或是哪支 API 卡住。

## 對照截圖、設計與程式

| 截圖看到的情況                                                            | v2 畫板的行為                                                                                            | 程式證據與判斷                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 8:17 登入頁出現「一鍵快速登入（雲端實測乘客帳號）」及「重新載入登入方式」 | AU-01 的「登入或註冊」只列已啟用的登入方式。當登入服務暫停時，才顯示重新整理與客服。                     | 修改前的工作區曾在正式模式顯示快捷登入，並直接呼叫寫死的共用開發環境測試端點。同一位置的快捷入口在比對用的 `origin/dev` 原始碼中不存在。重新載入按鈕則出現在兩份舊程式的正常畫面。仍需核對截圖版本的 iOS build number 與打包來源。 |
| 8:17 看得到手機、Email、「取得驗證碼」，卻看不到可輸入的位置              | AU-01 先選登入方式。手機進 AU-02，Email 進 AU-04，各有標籤、輸入框、對應鍵盤與傳送按鈕。送出後進 AU-03。 | 舊版預設選 Email 或手機，直接在同一畫面渲染 `auth-target`。空欄位既沒有 placeholder，也沒有可見的樣式，足以解釋截圖中欄位看起來消失的現象。                                                                                        |
| 8:18 頁首顯示推播未提供、「審查演練乘客」和四個導覽按鈕                   | BK-01 頁首為「智行叫車」、「預約叫車」，右上有「我的帳號」。AC-01 提供行程紀錄、付款方式與帳號設定。     | 舊 App 外層在每個登入後頁面都渲染推播狀態、帳號顯示名稱和全域導覽。測試帳號名稱進入預約頁，是這個共用頁首直接顯示帳號資料的結果。                                                                                                  |
| 8:18 預約區只有讀取提示、停用的重新讀取按鈕和客服                         | BK-01 正常可操作時要能填上下車地點與預約時間，並銜接費用告知和預約確認。                                 | 舊預約頁用 `Promise.all` 同時讀取帳號、費率、預約設定及付款方式。這一層沒有等待期限。任一請求長時間未完成，都能使畫面持續等待且無法重試。截圖當時是否發生這種情形仍待查證。                                                        |

設計來源為 2026-10-15 的 v2 畫板與 2026-10-24 的 Email 狀態補稿。正式畫面可在原 Claude Design 畫布核對。原檔與規格為 [AU-01 登入入口](../../../.local/passenger-app-20261009/claude-design-20261015/project/Main.dc.html)、[AU-02 手機](../../../.local/passenger-app-20261009/claude-design-20261015/project/AU-02.dc.html)、[AU-03 驗證碼](../../../.local/passenger-app-20261009/claude-design-20261015/project/AU-03.dc.html)、[AU-04 Email](../../../.local/passenger-app-20261009/claude-design-20261015/project/AU-04.dc.html)、[BK-01 預約](../../../.local/passenger-app-20261009/claude-design-20261015/project/BK-01.dc.html)、[AC-01 帳號](../../../.local/passenger-app-20261009/claude-design-20261015/project/AC-01.dc.html)、[設計規格](../../../.local/passenger-app-20261009/claude-design-20261015/design-spec-20261010.md)。

遠端開發分支的比對基準是 `aed90f1a3ed9`。在該 Git 版本的 `apps/passenger-app/components/` 下，可查看 `auth/passenger-login-screen.tsx:165`、`:327`、`:354`，`application/native-passenger-application.tsx:330`、`:336`，以及 `booking/native-booking-screen.tsx:227`、`:655`、`:681`。該基準用來核對程式結構，截圖所用的安裝包版本仍待確認。

## 修正範圍

1. **登入入口、手機、Email、驗證碼**。沿用 AU-01～AU-04 的順序與乘客品牌配色。只顯示 API 回傳且裝置可用的方式。輸入框有可見標籤、提示及對應鍵盤。服務無法載入時，提供重試與客服。若共用測試環境仍要保留快速登入，先確認哪個測試包可以顯示這個入口。
2. **預約首頁與帳號導覽**。依 BK-01 將「我的帳號」放右上，依 AC-01 從帳號頁進入行程紀錄與付款方式。推播可用時從帳號頁設定。預約首頁只顯示預約相關狀態，測試帳號名稱留在其帳號資料內。
3. **載入失敗與重試**。等待中顯示「正在載入預約資料…」。讀取失敗才出現重試，客服保持可用。登入方式與預約資料讀取採用 15 秒的畫面等待上限。重試只讀取資料，送出預約仍需原本的乘客確認。
4. **預約日期與時間**。依 BK-04 從預約首頁開啟選擇畫面。日期有今天、明天、後天及其他日期，時間可用每 5 分鐘的選項設定。最早可預約時間由現有預約設定計算，確認時再用當下時間檢查。現行 API 未提供可預約天數，畫板上的 7 天屬示意。取消關閉選擇畫面時，保留原本的日期、時間和地址。[BK-04 日期與時間](../../../.local/passenger-app-20261009/claude-design-20261015/project/BK-04.dc.html)

## 驗收

- 使用同一個 iOS 候選安裝包，附 build number 與完整來源 commit。拍下登入入口、手機或 Email 輸入、驗證碼、預約首頁及我的帳號。與原畫板並排，核對頁首、欄位、按鈕、導覽及鍵盤開啟後的可操作性。
- 驗證正常登入、服務未提供任何登入方式、預約資料載入成功、請求失敗後重試這四條流程。驗證其中一個讀取請求逾時後仍可重試，且舊回應晚到時，畫面維持最新讀取結果。
- 檢查預約首頁只出現乘客需要的文案，並從「我的帳號」打開行程紀錄和付款方式，再返回預約首頁。核對原有費用告知、聯絡手機與付款規則。若再次卡在載入，記錄失敗的 API 路徑、HTTP 狀態、耗時及請求識別碼。
- 在 iPhone 選擇明天及其他日期，變更上車時間後核對預約確認頁。驗證取消可保留原值，距現在過近的時間會顯示最早可預約時間。iOS 候選包用專案既有的 EAS `configured-preview` 流程核對提交、簽名、build number，以及已註冊的 iPhone 能否安裝。實機截圖要能和該 build number 對應。

## 修正結果

- 正式登入入口只顯示可用方式。選擇手機或 Email 才進入輸入頁。驗證碼頁遮罩收件資訊並顯示 60 秒重送倒數。快速登入按鈕及寫死的測試端點已從 App 移除。[登入程式](../../../apps/passenger-app/components/auth/passenger-login-screen.tsx)
- 預約頁首採用乘客品牌頁首與右上的「我的帳號」。行程紀錄、付款方式和可用的行程通知設定可從帳號頁進入。預約讀取失敗後可以重試，舊回應晚到時，畫面會維持最新讀取結果。[預約程式](../../../apps/passenger-app/components/booking/native-booking-screen.tsx)、[App 導覽](../../../apps/passenger-app/components/application/native-passenger-application.tsx)
- 預約時間改為 BK-04 選擇畫面，可選今天、明天、後天或月曆日期，再選小時與分鐘。返回會保留原本的預約資料，確認後才更新時間。測試以畫面按鈕選擇跨月日期並驗證 API 的預約時間，也驗證確認當下已低於最短前置時間時會阻擋。[預約時間選擇器](../../../apps/passenger-app/components/booking/native-booking-time-picker.tsx)
- 原生 App 的 22 個單元測試檔共 262 項通過，TypeScript 型別檢查通過，iOS Hermes JS 離線匯出通過。截圖當時的 API 狀態尚無請求紀錄可查。[單元測試紀錄](../../../.local/passenger-native-ui-20261129-check/vitest-picker-final.log)、[型別檢查紀錄](../../../.local/passenger-native-ui-20261129-check/typecheck-picker-final.log)、[iOS JS 匯出紀錄](../../../.local/passenger-native-ui-20261129-check/expo-ios-export.log)

## iPhone 內部分發與實機驗收狀態

EAS `configured-preview` 已於 2026-11-30 02:45 UTC 完成 iPhone 簽名建置。回執確認內部分發版本為 **0.1.0 (5)**，提交為 `6c9bbfead9756184180382c819895717dbe5696a`。GitHub 建置已下載並核對安裝包大小與 SHA-256。[GitHub 建置 #46342251126](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46342251126)、[EAS 建置回執](../../../.local/passenger-native-ui-20261129-check/hosted-ios-receipt/passenger-eas-build-receipt.json)

### 實機啟動失敗（2026-12-03）

- 「智行乘客」0.1.0 (6) 的 iPhone 實機回報顯示「應用程式設定尚未完成，請聯絡服務提供者。」App 停在初始化，乘客無法登入。原先只確認簽名和安裝檔，漏查包內的啟動設定。[第 6 版建置紀錄](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47022712026)
- 第 6 版的 EAS `preview` 沒有設定 API 網址和 App 回傳 URI。已補齊原專案的預覽環境，並確認共用測試 API 回傳 HTTP 200，提供手機及 Email 兩種登入方式。[預覽設定讀回](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47034204918)
- GitHub Actions 送出建置前和 EAS 工作者安裝相依套件前都會檢查設定。缺少必填項目時，建置直接失敗並指出欄位。重新封裝後須驗證包內設定，再於已註冊的 iPhone 上確認登入頁、驗證碼、預約首頁及日期時間選擇。[新版簽名建置](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47034471430)
- **0.1.0 (7)** 已簽名並下載核對。安裝包 SHA-256 與建置回執一致，已確認包內包含實機佈建檔、API 網址和回傳 URI。共用測試環境回傳手機及 Email 登入方式。新版的實機登入和預約仍待驗收。[安裝包檢查](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47035463136)
