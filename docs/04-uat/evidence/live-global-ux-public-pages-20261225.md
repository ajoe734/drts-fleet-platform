# 共享 dev 公開頁 90 筆重測（SR-LIVE-GLOBAL-UX-20261007-DEV-9）

原卡是 `SR-LIVE-GLOBAL-UX-20261007`。這份結果只涵蓋免登入的公開頁，不能代替角色畫面、真實讀屏或設計對照，也沒有登錄原卡剩餘的三項驗收鍵。

## 結論

12/23 之後的修正大多已在共享 dev 生效。版面由 68 筆通過增為 84 筆，鍵盤由 62 筆增為 90 筆，對比由 36 筆增為 48 筆，每項都是 90 筆。鍵盤增加的 28 筆中，有 18 筆是量測工具修正造成的，產品修正只占 10 筆。

還有三個問題沒有修好：

1. 企業派車 7 個狀態頁的頁尾文字對比只有 2.35:1，42 筆全部失敗。
2. 乘客網站選英文時，`<html lang>` 仍是 `zh-TW`，6 筆失敗。
3. 乘客網站首頁未登入時，每次載入都有一筆 401 主控台錯誤，6 筆失敗。

租戶登入頁的對比雖然記為通過，實際上一個文字元素都沒有量到，見「量測限制」。

## 版本與環境

| 項目             | 值                                                                                                                                                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| origin/dev 基準  | `577c4c06c0bdd4f266bb1834ea20cf5315b17fbe`                                                                                                                                                                                                            |
| 部署版本         | `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`（`publish/v2026.12.25.0`，部署 run 51767835731）                                                                                                                                                           |
| 實測時間（UTC）  | 2026-12-25T15:42:25.329Z 至 2026-12-25T15:44:06.472Z                                                                                                                                                                                                  |
| 執行環境         | 本 VM 的無頭 Chromium 147.0.7727.15，對象是共享 dev 的 Cloud Run 服務                                                                                                                                                                                 |
| 執行時的工具提交 | `9933bf9a3a32254cd1535f86ba7dd0303267e496`                                                                                                                                                                                                            |
| 工具檔 blob      | `public-pages-probe.ts` `8b49a971096bbd05f6a90fbbcc22a94a2ed01c08`、`browser-checks.ts` `278ccd69cfc9ed6787c96d1d83d5f13abeaa90c7`、`inventory.ts` `0cff229174401a239ce6d517597f5c7bafcc63a9`、`runner.ts` `6f45f9ec23281d09928a7556295eab1a796d2c8d` |

- `git merge-base --is-ancestor` 確認部署版含 `77a083fe93e312db5f02518e9098bd860a9a7789` 與 `76c5d23ec020c37f448f1716a737cfa7f2ca0929`，兩次都回傳 0。12/23 的部署版 `bc170a1471af90278e127ab177b41f68952c4ab1` 兩者都不含。
- 開始前與結束後各讀回一次 API 與 6 個網站的版本，14 次都是部署版。90 筆頁面回應的版本標頭也都是部署版。
- 開跑前查過 GitHub Actions，沒有部署或共享驗收在排隊或執行。
- 儲存庫裡沒有同類的公開頁探測工具。12/23 的腳本只留在 `.local/`，路徑寫死在當時的工作目錄，所以本卡新增 `public-pages-probe.ts`，沿用它的 15 個路由、案例名稱與判定順序。

## 八項數字

| 項目          | 12/23（`bc170a147`） | 本次（`a8a8440a9`） | 增加的筆數來自哪裡                               |
| ------------- | -------------------- | ------------------- | ------------------------------------------------ |
| ready         | 90/90                | 90/90               | 沒有變化                                         |
| state         | 60/60                | 60/60               | 沒有變化                                         |
| page          | 68/90                | 84/90               | 16 筆都是產品修正                                |
| keyboard      | 62/90                | 90/90               | 18 筆是工具修正，10 筆是產品修正                 |
| contrast      | 36/90                | 48/90               | 12 筆都是產品修正                                |
| console       | 75/90                | 84/90               | 5 筆是產品修正，3 筆是網路雜訊消失，1 筆無法區分 |
| stale         | 90/90                | 90/90               | 沒有變化                                         |
| blockedWrites | 90/90                | 90/90               | 沒有變化，兩次都沒有頁面嘗試寫入                 |

本次一次跑完，沒有網路錯誤，也沒有重跑任何一筆。12/23 有 2 筆因網路錯誤重跑。

## 產品修正與工具修正的區分

`git diff 57af68074 origin/dev` 顯示，12/23 之後量測工具只改了兩處，都在 `0372b3d03`：

- `measureKeyboard` 開始按 Tab 之前，會先把焦點起點移回頁首。`measurePage` 與 `measureContrast` 沒有改，所以版面與對比的改善都來自產品。
- `inventory.ts` 可以辨識乘客網站的繁中文案來源。乘客網站前後使用的文案鍵清單都是空的，所以不影響版面判定。

為了區分鍵盤的 28 筆，另外用 12/23 的舊版 `browser-checks.ts`（取自 `57af68074`）量同一個部署版：

| 對象                      | 筆數 | 舊工具量新部署                              | 新工具量新部署 | 判定     |
| ------------------------- | ---- | ------------------------------------------- | -------------- | -------- |
| 機關入口 3 個路由         | 18   | 18 筆都失敗，焦點落在 `BODY`，與 12/23 相同 | 18 筆通過      | 工具修正 |
| 租戶登入頁                | 6    | 6 筆通過                                    | 6 筆通過       | 產品修正 |
| 企業派車 4 頁，英文 390px | 4    | 4 筆通過                                    | 4 筆通過       | 產品修正 |

這兩次對照只跑部分案例，程式都判為 `incomplete`，沒有計入八項數字。

| 改善                                                      | 筆數 | 來源                                                                                                     |
| --------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------- |
| page：企業派車 4 頁，英文 390px                           | 4    | 產品 `77a9566d6`                                                                                         |
| page：乘客網站 `/` 與 `/login`，繁中                      | 6    | 產品 `77a083fe9`                                                                                         |
| page：轉介叫車頁                                          | 6    | 產品 `0372b3d03`                                                                                         |
| keyboard：機關入口                                        | 18   | 工具 `0372b3d03`                                                                                         |
| keyboard：租戶登入頁、企業派車 4 頁                       | 10   | 產品 `77a9566d6`                                                                                         |
| contrast：車行登入頁                                      | 6    | 產品 `77a9566d6`                                                                                         |
| contrast：轉介叫車頁                                      | 6    | 產品 `0372b3d03`                                                                                         |
| console：租戶登入頁                                       | 5    | 產品 `76c5d23ec`                                                                                         |
| console：租戶登入頁，英文 390px                           | 1    | 無法區分。12/23 這筆有 13 個錯誤，只留下 5 個樣本，都是 `net::ERR_NETWORK_CHANGED`，不知道其中有沒有 401 |
| console：企業派車 `/degraded` 1 筆、`/quota-blocked` 2 筆 | 3    | 12/23 的網路雜訊，不是產品或工具修正                                                                     |

## P-1 至 P-7 與 H-1 至 H-3

| 編號                     | 狀態             | 路由                                                                                    | 12/23                                                                | 本次                                                                                                |
| ------------------------ | ---------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| P-1 按鈕超出畫面         | 已修正           | 企業派車 `/approval-rejected`、`/no-supply`、`/quota-blocked`、`/suspended`，英文 390px | 各有 1 個控制項超出畫面，右緣在 397 至 438                           | 4 筆的 `clippedControls` 都是 0，`overflow` 都是 0                                                  |
| P-2 狀態頁對比           | 仍存在，部分修正 | 企業派車 7 個狀態頁                                                                     | 每頁 6 個元素不合格：3 個欄位標籤 4.35:1，路由字樣與 2 行頁尾 2.35:1 | 欄位標籤與路由字樣已合格。2 行頁尾仍是 2.35:1，42 筆都失敗                                          |
| P-3 登入說明對比         | 已修正           | 車行 `/login`                                                                           | 3.61:1                                                               | 6 筆通過，最低 6.71:1                                                                               |
| P-4 轉介頁對比           | 已修正           | `/embed/yuhe-residence`                                                                 | 2.98:1                                                               | 6 筆通過，最低 4.62:1，門檻是 4.5:1                                                                 |
| P-5 租戶登入頁焦點與 401 | 已修正           | 租戶 `/login`                                                                           | 輸入框聚焦時外框樣式是 `none`；載入時有 401                          | 6 筆鍵盤通過，各 7 個停留點；主控台錯誤 0                                                           |
| P-6 缺主標題             | 已修正           | 乘客 `/` 與 `/login`、轉介叫車頁                                                        | `h1` 有 0 個                                                         | 18 筆都只有 1 個 `h1`                                                                               |
| P-7 語系屬性與 401       | 仍存在           | 乘客 `/` 與 `/login`；401 只在 `/`                                                      | 英文時 `lang="zh-TW"`；`/` 有 1 筆 401                               | 兩者都沒有改變。12/23 缺主標題先失敗，所以這個問題當時沒有單獨反映在 page 數字裡                    |
| H-1 乘客文案來源         | 仍存在，部分修正 | 乘客 `/` 與 `/login`                                                                    | 12 筆都是 `translation-source-adapter-missing`                       | 繁中 6 筆已解決。英文 6 筆是 `passenger-en-us-translation-source-missing`，因為乘客網站沒有英文文案 |
| H-2 焦點起點             | 已修正           | 機關 `/login`、`/login?error=AUTH_STATE_MISMATCH`、`/invite`                            | 18 筆落在 `BODY`                                                     | 18 筆通過，停留點分別是 7、7、1                                                                     |
| H-3 未登入的 401 雜訊    | 仍存在，部分修正 | 租戶 `/login`、乘客 `/`                                                                 | 兩頁都有                                                             | 租戶已消失，乘客 `/` 仍有，6 筆                                                                     |

## 仍失敗的項目

以下交由 Supervisor 安排，本卡沒有改產品程式。原始碼位置以部署版為準；表中的檔案在 origin/dev 基準都沒有再改過，除非另有修正合併，下次部署後這三項仍會存在。

| 路由                                                                                                                            | 筆數 | 元素與量測值                                                                                                                                                                                     | 原始碼位置                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 企業派車 `/auth-required`、`/suspended`、`/approval-pending`、`/approval-rejected`、`/quota-blocked`、`/no-supply`、`/degraded` | 42   | 頁尾 2 個 `SPAN`：「© 2026 未知企業 · 企業派車前台」與「接送服務由 智慧運輸科技 DRTS 營運」。文字 `rgb(154, 163, 180)`、11px，頁面底色 `rgb(244, 246, 250)`，對比 2.35:1，門檻 4.5:1。英文頁相同 | `apps/enterprise-dispatch-web/components/enterprise-shell.tsx:482` 使用 `t.faint`，色值在 `apps/enterprise-dispatch-web/lib/enterprise-theme.ts:100` |
| 乘客 `/` 與 `/login`，英文                                                                                                      | 6    | `<html lang="zh-TW">`，`localeMatches` 是 false；主標題也仍是「登入智行叫車」                                                                                                                    | `apps/passenger-app-web/app/layout.tsx:31` 寫死 `zh-TW`；乘客網站沒有英文文案                                                                        |
| 乘客 `/`                                                                                                                        | 6    | 每次 1 筆：`/api/passenger-app/me` 回 401                                                                                                                                                        | `apps/passenger-app-web/components/booking/booking-screen.tsx:119` 未登入時也會查詢帳號，收到 401 後才在第 108 行轉到 `/login`                       |

頁尾在企業派車的共用外框裡，不在狀態頁元件裡，所以使用同一外框的登入後頁面也可能有相同問題。本次沒有量那些頁面。

## 量測限制

- 對比只量不透明的純色文字。租戶 `/login` 的 12 個文字元素全部無法自動量測，所以它的 6 筆通過只表示沒有量到不合格的文字。12/23 也是如此，仍需人工測色。
- 部分元素無法自動量測的還有：企業派車狀態頁每頁 10 個、轉介叫車頁 3 個、乘客頁 2 個、機關與車行登入頁各 1 個。
- 鍵盤檢查遇到第一個不合格的元素就停止。本次 90 筆都通過，不受影響。
- 與 12/23 腳本的差異：頁面就緒另外要求 HTTP 200、版本相符且網址正確；寫入攔截由同源擴大到所有來源與 WebSocket；等待元素出現的上限由 10 秒改為 5 秒；同時開 4 頁，原本是 2 頁。這些改動都沒有放寬判定。

## 只讀與判定的離線證明

`public-pages-probe.ts` 不點擊、不輸入，也不送出表單，只按 Tab。含有按鍵或輸入步驟的操作配方會被拒絕執行。

- **真實 Chromium 對本機伺服器**：頁面嘗試 9 種寫入，包括 POST、PUT、PATCH、DELETE、跨來源 POST、XHR、`sendBeacon`、表單與 WebSocket。不攔截時伺服器收到 9 筆；攔截時收到 0 筆，計數是 9，讀取仍正常。每次實測前都會先重做這項檢查，不成立就不開始。
- **單元測試**：22 項全過，零略過。版本不符、頁面未就緒、缺版本標頭、檢查沒有執行、缺筆數或重複時，整批都判為未完成，不輸出八項數字。中途換版時整批作廢，但保留紀錄。
- **相關測試**：同一目錄共 10 個測試檔。整批執行時有 2 個既有檔案因本機負載逾時（`gates.test.ts` 與 `public-page-ux.test.tsx`），單獨重跑後 84 項全過、零略過；其餘檔案第一次就全過。型別檢查、eslint 與 prettier 都通過。
- **突變檢查**：在副本上逐一拿掉 10 個判斷，例如放行 POST、不計數、忽略未就緒或忽略換版，每一個都有測試失敗；沒有突變的副本 22 項全過。

量測都直接呼叫 `browser-checks.ts`，沒有複製門檻。只有它自己的斷言失敗才算頁面缺陷；量測程式出錯時，該筆算未就緒，整批未完成。

## 證據檔

目錄是主工作區的 `.local/sr-live-global-ux-20261007-dev9-20261225/`，不進 Git。檔案不含工作階段、權杖或個資，寫檔前會以 `assertNonSecretBytes` 檢查。

| 檔案                                                           | sha256                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------ |
| `run1.json`（90 筆結果）                                       | `92836ed37c1e11620cfd87e8d76a5d09f1a65825cf88c20e8e75d14e40e67b34` |
| `control-old-tool-agency.json`（舊工具對照，18 筆）            | `03505f0582af3ed331a24b942fcdac5cff4fa1aa0bd404cb9156195d2304af8a` |
| `control-old-tool-tenant-enterprise.json`（舊工具對照，10 筆） | `2f643ecb805cf540fc3c934eb040f4e66cce25810adc57aea12ea21f21079180` |

12/23 的來源在 `.local/sr-live-global-ux-20261007-acceptance-20261223/`，使用前核對過雜湊，與原卡記錄一致：

- `REPORT.md`：`44b349f747314fbed5fe9d7d4d2769ddf1e54526638cfbbaf32d850d0f9f8672`
- `live-probe-results.json`：`e3c63ce58e8b028d3a8eb86050a639ce721a624effc4af9e2125468b0aea383c`

## 下次換版重測

在儲存庫根目錄執行，部署版的提交必須已在本機：

```bash
pnpm exec tsx tests/e2e/system-remediation/sr-live-global-ux-20261007/public-pages-probe.ts <部署版完整 SHA> <新的結果檔>
```

結束碼 0 表示全部通過，1 表示量測完整但有項目失敗，2 表示這批不能使用。既有的結果檔不會被覆寫。

## 驗收項對照

| 驗收項                          | 結果與位置                                      |
| ------------------------------- | ----------------------------------------------- |
| 基準 SHA 與既有工具             | 已記錄，見「版本與環境」                        |
| 部署版含兩個修正                | 兩次祖先檢查都回傳 0                            |
| 15 路由、2 語系、3 寬度逐筆列出 | 見「90 筆明細」                                 |
| 每筆核對版本，前後各讀回一次    | 90 筆與 14 次讀回都相符，中途沒有換版           |
| 只讀、寫入攔截並計數            | 見「只讀與判定的離線證明」                      |
| 直接使用 `browser-checks.ts`    | 是，本卡沒有改這個檔案                          |
| 不符條件時整批判為未完成        | 由單元測試與突變檢查證明                        |
| 八項數字並列                    | 見「八項數字」                                  |
| 區分產品與工具的改善            | 見「產品修正與工具修正的區分」，有 1 筆無法區分 |
| P-1 至 P-7、H-1 至 H-3          | 逐項標示，沒有未測的項目                        |
| 仍失敗的項目                    | 3 項，見「仍失敗的項目」                        |
| 不含敏感資料，附雜湊            | 見「證據檔」                                    |
| 測試與靜態檢查                  | 見「只讀與判定的離線證明」                      |
| 原卡驗收鍵與合併                | 沒有登錄任何驗收鍵；獨審、CI 與合併在交審後進行 |

合併後，把完整 SHA、部署版本、八項數字與三項仍失敗的清單回報 `SR-LIVE-GLOBAL-UX-20261007`。

## 90 筆明細

每筆都是 HTTP 200，版本標頭都是部署版。console、stale、blockedWrites 三欄是筆數，0 才算通過。

| 網站                       | 路由                               | 語系  | 寬度 | ready | state  | page     | keyboard | contrast | console | stale | blockedWrites |
| -------------------------- | ---------------------------------- | ----- | ---- | ----- | ------ | -------- | -------- | -------- | ------- | ----- | ------------- |
| `enterprise-dispatch-web`  | `/auth-required`                   | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/auth-required`                   | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/auth-required`                   | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/auth-required`                   | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/auth-required`                   | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/auth-required`                   | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/suspended`                       | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/suspended`                       | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/suspended`                       | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/suspended`                       | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/suspended`                       | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/suspended`                       | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-pending`                | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-pending`                | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-pending`                | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-pending`                | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-pending`                | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-pending`                | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-rejected`               | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-rejected`               | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-rejected`               | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-rejected`               | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-rejected`               | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/approval-rejected`               | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/quota-blocked`                   | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/quota-blocked`                   | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/quota-blocked`                   | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/quota-blocked`                   | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/quota-blocked`                   | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/quota-blocked`                   | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/no-supply`                       | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/no-supply`                       | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/no-supply`                       | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/no-supply`                       | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/no-supply`                       | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/no-supply`                       | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/degraded`                        | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/degraded`                        | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/degraded`                        | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/degraded`                        | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/degraded`                        | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `enterprise-dispatch-web`  | `/degraded`                        | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | **失敗** | 0       | 0     | 0             |
| `agency-portal-web`        | `/login`                           | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login`                           | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login`                           | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login`                           | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login`                           | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login`                           | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login?error=AUTH_STATE_MISMATCH` | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login?error=AUTH_STATE_MISMATCH` | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login?error=AUTH_STATE_MISMATCH` | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login?error=AUTH_STATE_MISMATCH` | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login?error=AUTH_STATE_MISMATCH` | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/login?error=AUTH_STATE_MISMATCH` | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/invite`                          | zh-TW | 390  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/invite`                          | zh-TW | 768  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/invite`                          | zh-TW | 1440 | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/invite`                          | en-US | 390  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/invite`                          | en-US | 768  | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `agency-portal-web`        | `/invite`                          | en-US | 1440 | 就緒  | 通過   | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `tenant-console-web`       | `/login`                           | zh-TW | 390  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `tenant-console-web`       | `/login`                           | zh-TW | 768  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `tenant-console-web`       | `/login`                           | zh-TW | 1440 | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `tenant-console-web`       | `/login`                           | en-US | 390  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `tenant-console-web`       | `/login`                           | en-US | 768  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `tenant-console-web`       | `/login`                           | en-US | 1440 | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `fleet-partner-portal-web` | `/login`                           | zh-TW | 390  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `fleet-partner-portal-web` | `/login`                           | zh-TW | 768  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `fleet-partner-portal-web` | `/login`                           | zh-TW | 1440 | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `fleet-partner-portal-web` | `/login`                           | en-US | 390  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `fleet-partner-portal-web` | `/login`                           | en-US | 768  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `fleet-partner-portal-web` | `/login`                           | en-US | 1440 | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `passenger-app-web`        | `/`                                | zh-TW | 390  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 1       | 0     | 0             |
| `passenger-app-web`        | `/`                                | zh-TW | 768  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 1       | 0     | 0             |
| `passenger-app-web`        | `/`                                | zh-TW | 1440 | 就緒  | 不適用 | 通過     | 通過     | 通過     | 1       | 0     | 0             |
| `passenger-app-web`        | `/`                                | en-US | 390  | 就緒  | 不適用 | **失敗** | 通過     | 通過     | 1       | 0     | 0             |
| `passenger-app-web`        | `/`                                | en-US | 768  | 就緒  | 不適用 | **失敗** | 通過     | 通過     | 1       | 0     | 0             |
| `passenger-app-web`        | `/`                                | en-US | 1440 | 就緒  | 不適用 | **失敗** | 通過     | 通過     | 1       | 0     | 0             |
| `passenger-app-web`        | `/login`                           | zh-TW | 390  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `passenger-app-web`        | `/login`                           | zh-TW | 768  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `passenger-app-web`        | `/login`                           | zh-TW | 1440 | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `passenger-app-web`        | `/login`                           | en-US | 390  | 就緒  | 不適用 | **失敗** | 通過     | 通過     | 0       | 0     | 0             |
| `passenger-app-web`        | `/login`                           | en-US | 768  | 就緒  | 不適用 | **失敗** | 通過     | 通過     | 0       | 0     | 0             |
| `passenger-app-web`        | `/login`                           | en-US | 1440 | 就緒  | 不適用 | **失敗** | 通過     | 通過     | 0       | 0     | 0             |
| `referral-embed-web`       | `/embed/yuhe-residence`            | zh-TW | 390  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `referral-embed-web`       | `/embed/yuhe-residence`            | zh-TW | 768  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `referral-embed-web`       | `/embed/yuhe-residence`            | zh-TW | 1440 | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `referral-embed-web`       | `/embed/yuhe-residence`            | en-US | 390  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `referral-embed-web`       | `/embed/yuhe-residence`            | en-US | 768  | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
| `referral-embed-web`       | `/embed/yuhe-residence`            | en-US | 1440 | 就緒  | 不適用 | 通過     | 通過     | 通過     | 0       | 0     | 0             |
