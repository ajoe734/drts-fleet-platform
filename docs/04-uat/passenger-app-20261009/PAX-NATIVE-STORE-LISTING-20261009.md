# 乘客 App｜繁體中文商店文案與版本說明草稿

**供審閱，尚未送審或發布。** 每個純文字區塊對應一個商店欄位。正式名稱、版號與發布決策待確認，未放入文案。兩則版本說明以預約時間提示與費用說明的變更為題，使用前須核對目標版本與前版的差異。

## 1. iOS｜App Store

### 副標題

```text
預約叫車、試算車資、查詢行程紀錄
```

### 描述

```text
本服務僅提供預約叫車。登入後，您可以先查看最早可預約的時間，再選擇上車日期和時間。

預約前先看車資
搜尋並選取上車和下車地址，輕點「下一步」。試算成功後，您可以核對地址、時間和預估車資範圍。實際車資以行程完成時的計費結果為準。

送出預約
選好付款方式，閱讀費用規則並勾選「我已確認費用與優惠說明」，再輕點「確認預約」。車輛安排以派車結果為準。

查詢行程
想再確認上車時間或地點？從「我的帳號」開啟「行程紀錄」，查看派車狀態，或依「進行中」、「已完成」、「已取消」篩選行程。
```

### 關鍵字

```text
上車時間,地址搜尋,費用說明,派車狀態
```

### 版本說明（此版本的新增功能）

```text
修正了「最早可預約」誤顯示建議上車時間的問題。「確認預約」畫面新增「費用規則」標題，方便您在送出前核對費用。
```

## 2. Android｜Google Play

### 簡短說明

```text
本服務僅提供預約叫車。選擇上車時間，送出預約前先看預估車資，之後可依狀態查詢行程。
```

### 完整說明

```text
本服務僅提供預約叫車。登入後，您可以預先安排乘車時間，並在出發前查詢派車狀態。

如何安排上車時間？
預約畫面會顯示最早可預約的時間。搜尋並選取上車和下車地址，再點選「預約時間」下的「更改」，選擇日期和上車時間。

車資怎麼看？
點選「下一步」試算車資。試算成功後，畫面會列出預估車資範圍。實際車資以行程完成時的計費結果為準。送出預約前，請核對地址、時間與付款方式，並勾選「我已確認費用與優惠說明」。車輛安排以派車結果為準。

如何查詢行程？
在「我的帳號」點選「行程紀錄」，即可查看各筆行程的預約時間、上下車地址和狀態。您也可以只看進行中的行程，或回顧已完成、已取消的行程。
```

### 版本說明

```text
修正預約畫面誤將建議上車時間列為最早可預約時間的問題。確認預約時，費用說明按鈕的文字改為「查看完整費用與優惠說明」。
```

## 3. 欄位與長度核對

按區塊內文計算 Unicode 字元，含標點與段內換行（每個 LF 算一字元），不含標題、圍欄及結尾換行。關鍵字另計 UTF-8 位元組，含半形逗號。功能依據見 §4。

| 平台與欄位       |               實計 |            上限 | 內容與適用位置                                                                           |
| ---------------- | -----------------: | --------------: | ---------------------------------------------------------------------------------------- |
| iOS 副標題       |            16 字元 |         30 字元 | 名稱下方的摘要。預約、試算及紀錄。                                                       |
| iOS 描述         |           239 字元 |      4,000 字元 | 產品頁純文字。從選時、確認費用到查詢派車結果。                                           |
| iOS 關鍵字       | 19 字元，51 位元組 |      100 位元組 | 四詞各四字，對應選時、搜尋地址、費用規則與行程狀態。                                     |
| iOS 版本說明     |            54 字元 |      4,000 字元 | 首版無此欄，後續版本必填。本稿對應時間提示修正與費用標題。                               |
| Android 簡短說明 |            41 字元 |         80 字元 | 商店資訊摘要。僅預約、預估車資及行程篩選。                                               |
| Android 完整說明 |           288 字元 |      4,000 字元 | 商店資訊內文。選時、試算與確認、查詢及篩選。                                             |
| Android 版本說明 |            58 字元 | 每語言 500 字元 | 版本資訊，對應時間提示修正與費用按鈕更名。置於後台提供的繁中語言標記之間，標記各占一行。 |

- Apple [App 資訊](https://developer.apple.com/tw/help/app-store-connect/reference/app-information/app-information/)與[平台版本資訊](https://developer.apple.com/tw/help/app-store-connect/reference/app-information/platform-version-information/)列出欄位限制。關鍵字也符合[搜尋指引](https://developer.apple.com/app-store/search/)的 100 字元及逗號間不加空格要求。定名與分類後再排除與名稱、公司、分類及副標題重複的詞。
- Google Play [建立及設定應用程式](https://support.google.com/googleplay/android-developer/answer/9859152?hl=zh-Hant)列出兩種說明的字數。[準備及推出版本](https://support.google.com/googleplay/android-developer/answer/9859348?hl=zh-Hant)另訂每個語言的版本資訊格式。版本說明僅列變更，不含宣傳或下載邀請。

## 4. 功能與文案依據

基準為 `dev` 的 `9f7baa950a06f45516ee5b8f0f6927b25d51b702`，含 #3905。以下對照[法規文案與規則定稿](../../02-architecture/passenger-app-20261009/02_content_and_rules.md)、[系統設計](../../02-architecture/passenger-app-20261009/01_system_sa_sd.md)及兩平台共用的原生畫面。

- **僅限預約**。規則 §2 第 6 項與 [NativeBookingScreen](../../../apps/passenger-app/components/booking/native-booking-screen.tsx) 的 `booking-reservation-only` 一致。兩篇長文及 Play 簡短說明均採「本服務僅提供預約叫車」。系統設計 §3、§7 的提前時間由設定決定。[NativeBookingTimePicker](../../../apps/passenger-app/components/booking/native-booking-time-picker.tsx) 可選日期與上車時間，`scheduledAt` 送出前再檢查。文案不指定固定分鐘數。
- **地址及車資**。預約畫面的 `search`、`address`、`getQuote` 透過 [PassengerBookingClient](../../../packages/passenger-client/src/booking/client.ts) 搜尋並解析地址，再向 `POST /api/passenger-app/quotes` 試算。依[回應契約](../../../packages/contracts/src/passenger-app.ts)的 `FareQuoteResponse`，只有 `serviceable` 回應含預估範圍，收到 `not_serviceable` 時畫面會提示修改地址。依系統設計 §7、§9，不承諾地區、固定車價或車輛供應。
- **送出前確認**。規則 §1 的 E-19a／E-19b 對應首次費用同意及下單前的[費用摘要](../../../packages/contracts/src/passenger-fee-disclosure.ts)。預約畫面的 `phoneReady` 依設定檢查聯絡手機。`booking-submit` 需選付款方式且勾選確認，`submit` 以有效試算的 `fareSnapshotId`、`paymentMethodId` 等建立 `CreatePassengerRideCommand`。文案僅描述確認方式，不宣稱特定支付、登入或推播服務已開通。
- **行程紀錄**。[ApplicationBody](../../../apps/passenger-app/components/application/native-passenger-application.tsx) 在「我的帳號」提供「行程紀錄」按鈕，點開後頁面標題為「乘車紀錄」。[PassengerHistoryScreen](../../../apps/passenger-app/components/history/passenger-history-screen.tsx) 的 `load` 經 [getRides](../../../packages/passenger-client/src/client.ts) 讀取時間、地址及狀態。`filters` 對應 `GetPassengerRidesQuery.status` 的 `active`、`completed`、`cancelled`，全部則省略狀態。[listRides](../../../apps/api/src/modules/passenger-app/booking/passenger-booking.controller.ts) 取登入者身分，[getRideList](../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service.ts) 按帳號查詢並篩選，符合系統設計 §3、§7。`statusLabels` 包括未能派車和沒有可用車輛，建立預約後仍須看派車結果。
- **版本差異**。預約畫面在 `f6e07eabf`（#3558）改用 [earliestBookingTime](../../../packages/passenger-client/src/booking/time.ts) 顯示最早時間，原本顯示的是另留餘裕的 `proposedBookingTime`。`b02175d60`（#3719）加入「費用規則」標題並更改 `booking-confirm-fees` 文字。這兩筆為原始碼變更。僅在目標包相對前版確有該差異時採用對應句子，否則按實際差異重寫。

## 5. 待決事項與原卡接回位置

- [建置設定](../../../apps/passenger-app/app.config.ts)的「智行乘客」與[原生頁首](../../../apps/passenger-app/components/application/passenger-screen-header.tsx)的「智行叫車」不同。品牌、兩平台正式商店名稱、iOS Bundle ID、Android 套件名稱、商店分類及年齡／內容分級均待發版方確認。
- 兩平台正式版本號、iOS build number、Android versionCode、對照前版、是否首發及發布安排均待決。不以建置設定或歷史包代填。Apple 登入決策與外部驗收仍歸原卡。
- 本卡 `PAX-NATIVE-STORE-20261009-DEV-2` 經 Gemini 獨審、同一候選必要 CI 與合併後，由原卡 `PAX-NATIVE-STORE-20261009` 引用本文件合併後的 §1、§2，接回[素材盤點 §2「名稱與文案」](PAX-NATIVE-STORE-20261009.md)。本文只補文字草稿，未操作商店帳號、送審、發布或變更原卡候選及 `pax-native-store_builds_and_store_readiness` 驗收。

## 6. 驗證紀錄

本次新增文件，無前輪退修或產品行為修改，舊版缺陷重現不適用。草稿從 `442bedf48` 修訂至 `fa0bb2dde`，後者為 §1、§2 的核對版本。最終候選的完整 SHA、分支與 PR 以本卡交接紀錄為準。

| 驗收項               | 依據與位置              | 核對結果                                                           | 命令與退出碼                                                     | 未驗項                                                   |
| -------------------- | ----------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------- | -------------------------------------------------------- |
| iOS 四欄             | §1、§3、§4              | 純文字與關鍵字格式、字元數和位元組數符合限制                       | Python 3.12.3 擷取區塊並比對表格，0                              | 未填入 App Store Connect                                 |
| Android 三欄         | §2、§3、§4              | 說明與版本資訊分列，三欄長度符合限制                               | 同一次 Python 檢查，0                                            | 未填入 Play 管理中心                                     |
| 功能、適用欄位與引用 | §3、§4 及下列測試       | 人工對照五份官方說明及兩次程式變更，16 個相對連結均為追蹤檔案      | `git show`、Python 搭配 `git ls-files` 各 0                      | 未比對正式發行包                                         |
| 預約及供車限制       | §4 預約、費用與行程元件 | 逐欄檢視服務敘述。測試涵蓋過早選時、範圍外拒絕試算、確認與行程篩選 | Vitest 4.1.4 四檔 100 項通過，0                                  | 原生宿主、網路及裝置介面使用測試替身，未驗真機或實際派車 |
| 保留決策與交審       | §5 與單檔差異           | 待決值未寫入商店欄位，格式及差異檢查通過                           | Prettier 3.8.2、`git diff --check`、提交尾註及文件一致性檢查各 0 | Gemini 獨審、同版 CI 和合併結果由本卡另記                |

測試環境為 Node.js 22.23.2。首次執行因共用依賴的 `zod` 連結失效，四檔未載入（退出碼 1）。在隔離工作樹暫時連結本機已有的鎖定版本 `zod@4.6.7` 與 `react@19.1.0` 後重跑通過，已移除臨時連結。主工作區 `.local/pax-native-store-20261009-dev-2/` 保留 `442bedf48-native.log`、`442bedf48-native-pinned.log` 及 `<完整 SHA>.log`。在儲存庫根目錄使用鎖檔依賴可重跑以下檢查。

````sh
doc=docs/04-uat/passenger-app-20261009/PAX-NATIVE-STORE-LISTING-20261009.md
base=9f7baa950a06f45516ee5b8f0f6927b25d51b702
timeout 20s python3 - "$doc" <<'PY'
import re, sys
from pathlib import Path
fields = re.findall(r"^```text\n([\s\S]*?)\n```$", Path(sys.argv[1]).read_text(encoding="utf-8"), re.M)
for i, (text, limit) in enumerate(zip(fields, [30, 4000, 100, 4000, 80, 4000, 500], strict=True)):
    size = len(text.encode("utf-8")) if i == 2 else len(text)
    print(i + 1, len(text), size, limit)
    assert 0 < size <= limit
PY
timeout 100s pnpm --dir apps/passenger-app exec vitest run --config vitest.config.ts \
  tests/unit/booking/native-booking-screen.test.ts \
  tests/unit/account-history/passenger-account-history-screen.test.tsx \
  tests/unit/application/native-passenger-application.test.tsx \
  tests/unit/pax-native-copy-parity.test.tsx
timeout 25s pnpm exec prettier --check "$doc"
timeout 20s git diff --check "$base" HEAD
timeout 20s python3 tools/ci/git/check_commit_trailers.py --base "$base" --head HEAD
timeout 30s python3 tools/ci/git/check_canonical_consistency.py --ci --base "$base" --head HEAD
````
