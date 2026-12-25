# PWD-LOGIN-012 共享 dev 四入口密碼登入走訪：驗收對照與待判定事項

- 本卡：`PWD-LOGIN-012-DEV-4`（Owner：`Claude`，Reviewer：`Claude2`）
- 原卡與接回位置：`PWD-LOGIN-012`。合併後回報完整 SHA 與審查結論，由原卡依原生流程登錄。
- 本文件**不宣告** `pwd-login-012_ready` 通過，仍待判定的項目列在第 8 節。

逐步時間、檔案大小與執行紀錄已在 `PWD-LOGIN-012-DEV-3` 的[收證紀錄](../evidence/pwd-login-012-shared-dev.md)（合併 `ca35100f9910b4869db29e9a97cb546910cbf16a`），這裡不重抄。本文件補上該紀錄沒有的部分：按原卡六項要求的對照與缺件、無截圖步驟的實際原因、截圖能證明到哪裡、三張前置卡合併版本的 CI。

## 1. 結論

- 收據記錄的 39 步全部通過，四入口的部署 revision 前後一致。
- 企業入口缺三項：邀請、設定密碼、TOTP 註冊。這三項只在租戶入口走過。
- 有 9 步沒有截圖，也沒有 trace。
- `PWD-LOGIN-010` 與 `PWD-LOGIN-011` 的合併版本查不到 CI 成功紀錄，列為缺件。
- 驗證碼由程式模擬裝置產生，不是實體驗證器。

## 2. 證據來源

| 項目               | 值                                                                                                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 走訪 run           | [`51640145495`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51640145495)，`success`，2026-12-24T18:04:19Z 至 18:10:33Z                                 |
| 工作流程定義 SHA   | `5b825772457af952966444ccd6e8f0d0adc8b8a8`                                                                                                                             |
| 受測部署 SHA       | `1e57a54869ea6a17f5418d46a9ce986a2087b65e`，由 deploy-dev run [`51560880604`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51560880604) 部署，`success` |
| GitHub 成品        | `17789619349`，1373752 bytes，2027-01-07T18:10:24Z 到期                                                                                                                |
| 成品 zip 的 sha256 | `ed192ffc9aa07eb7541ca3d677d6eab067da73bff6d0cc106deec2937bfad7da`，與 GitHub 記錄的 digest 相同                                                                       |
| 主檢出的本機副本   | `.local/supervisor-interactive-20261225/journey-51640145495/`                                                                                                          |
| 本卡重新下載的位置 | `.local/PWD-LOGIN-012-DEV-4/`（主檢出，不進版本庫）                                                                                                                    |
| 本機副本與成品比對 | 33 個檔案逐檔相同（`diff -r` 退出碼 0），本機副本的 `SHA256SUMS` 驗證也通過                                                                                            |

結果只代表受測部署 SHA。定義 SHA 比它多 44 個提交，那些提交不在受測部署內。

## 3. 收據整體欄位

欄位依 `tests/e2e/agency-portal-business/shared-dev-password-journey.ts` 的 `JourneyReceipt` 逐項讀取。

| 欄位                               | 要求             | 收據實際值                                                         | 判定      |
| ---------------------------------- | ---------------- | ------------------------------------------------------------------ | --------- |
| `phase`                            | `completed`      | `completed`                                                        | 相符      |
| `evidenceClass`                    | `shared_dev_run` | `shared_dev_run`                                                   | 相符      |
| `outcome`                          | `passed`         | `passed`                                                           | 相符      |
| `runtimeUnchanged`                 | `true`           | `true`；`runtime-before.json` 與 `runtime-after.json` 內容相同     | 相符      |
| `api.failure`                      | `null`           | `null`，revision `drts-dev-api-00394-jhf`                          | 相符      |
| 四入口 `failure`、`notRunReason`   | `null`           | 全為 `null`                                                        | 相符      |
| `cleanup`（tenant、agency、fleet） | 停用且可重用     | 三個帳號都是 `member: disabled`、`totp: removed`、`reusable: true` | 相符      |
| `totpSource.physicalAuthenticator` | 照實記錄         | `false`，`kind` 為 `programmatic`                                  | 見第 7 節 |
| `formalAcceptance`                 | 照實記錄         | `not_decided_here`                                                 | 見第 8 節 |

## 4. 四入口對照原卡六項

格內為收據步驟編號與 HTTP 狀態。登入與重設的 401 是預期的拒絕結果。

| 項目               | `tenant-console-web`                    | `enterprise-dispatch-web`                    | `agency-portal-web`                    | `fleet-partner-portal-web`                    |
| ------------------ | --------------------------------------- | -------------------------------------------- | -------------------------------------- | --------------------------------------------- |
| 邀請               | 通過：`1_invite` 201                    | **缺件**：沿用租戶邀請                       | 通過：`3_invite` 201                   | 通過：`4_invite` 201                          |
| 設定密碼           | 通過：`1a` 201                          | **缺件**：沿用租戶設定的密碼                 | 通過：`3a` 201                         | 通過：`4a` 201                                |
| TOTP 註冊          | 通過：`1c` 201                          | **缺件**：沿用租戶註冊的 TOTP                | 通過：`3c` 201                         | 通過：`4c` 201                                |
| 登入               | 通過：`1b` 200、`1d2` 401、`1e` 200     | 通過：`2a` 200、`2b` 200                     | 通過：`3b` 200、`3d2` 401、`3e` 200    | 通過：`4b` 200、`4d2` 401、`4e` 200           |
| 登出               | 通過：`1d` 200、`1e2` 200               | 通過：`2c` 200                               | 通過：`3d` 200、`3e2` 200              | 通過：`4d` 200、`4e2` 200                     |
| 重設密碼並重新登入 | 通過：`1f` 201、`1f2` 401、`1g` 200     | 通過：`2d` 201、`2d2` 401、`2e` 200          | 通過：`3f` 201、`3f2` 401、`3g` 200    | 通過：`4f` 201、`4f2` 401、`4g` 200           |
| 部署 revision      | `drts-dev-tenant-console-web-00257-26w` | `drts-dev-enterprise-dispatch-web-00257-8vk` | `drts-dev-agency-portal-web-00109-qsn` | `drts-dev-fleet-partner-portal-web-00257-99z` |
| 入口狀態           | `passed`，11 步                         | `passed`，6 步                               | `passed`，11 步                        | `passed`，11 步                               |

四入口的 `sha` 與 `observedSha` 都是受測部署 SHA，`revision` 與 `observedRevision` 相同，也與執行前後的 runtime 檔一致。

各步驟代表的檢查（依走訪程式）：

- `1b`、`3b`、`4b`：接受邀請頁送出後的首次登入，只用密碼，不是在登入頁手動輸入。
- `1d2`、`3d2`、`4d2`：已註冊 TOTP 的帳號只給密碼，必須被拒。
- `1e`、`2b`、`3e`、`4e`：密碼加驗證碼登入。`2a` 是企業入口未登入時由首頁進入登入頁。
- 登出步驟按的是帳號安全頁的「登出所有裝置」，並用另存的 cookie 確認舊會話回 401。機關入口頁首另有一般「登出」按鈕（見 `3b.png`），本次沒有走。
- `1f2`、`2d2`、`3f2`、`4f2`：重設後舊密碼配有效驗證碼必須被拒。`1g`、`2e`、`3g`、`4g`：同一組驗證碼配新密碼登入成功。
- `2d`：在企業入口申請重設，信件連到租戶入口，新密碼在租戶入口完成設定。

## 5. 沒有截圖的步驟

共 9 步，收據的 `screenshot` 為 `null`。工作流程只上傳 JSON 與 PNG，沒有 trace，因此這 9 步沒有任何畫面證據，只有收據的狀態碼與結果。沒有以其他畫面代替。

| 步驟                               | 原因                                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `1c`、`3c`、`4c`                   | 畫面含 TOTP 密鑰或復原碼，程式不截圖                                                                 |
| `1_invite`、`3_invite`、`4_invite` | 由 API 發出邀請並讀取信箱，此時瀏覽器尚未開啟入口頁面，沒有畫面可截；程式設為不截圖                  |
| `1a`、`3a`、`4a`                   | 程式設為不截圖，原始碼沒有註明理由。記錄時頁面已自動登入並離開邀請頁，即使截圖也拍不到設定密碼的畫面 |

企業入口缺的三項沒有對應步驟，所以也沒有截圖。

## 6. 截圖與收據雜湊

| 檔案                                        | sha256                                                             |
| ------------------------------------------- | ------------------------------------------------------------------ |
| `receipt.json`                              | `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23` |
| `runtime-before.json`、`runtime-after.json` | `95b8712883a3c77574b6f4cd16eed870bc80938fe054a577af824cfb42bd1a47` |

30 張截圖與收據引用的檔名完全一致，共 17 種內容。同一列的檔案位元組相同。

| 截圖（`screenshots/`）       | 畫面                           | sha256                                                             |
| ---------------------------- | ------------------------------ | ------------------------------------------------------------------ |
| `1b.png`、`1e.png`           | 租戶後台登入後首頁，主內容全遮 | `32a9f657e2744e715b7676e5b221b6fcb4390169a3e3e11e9beb70ee6adc48c3` |
| `1g.png`                     | 同上，API 狀態顯示不同         | `cbbcfcb39a563a385fa8c62fc17f2c9a0fc210e46616adbad079b033a38875bc` |
| `1d.png`、`1e2.png`          | 登出後回到租戶登入頁           | `97067ac5a7a97886652080390c83f412c51bf4874b5d9b493b41fcfb0a91f888` |
| `1d2.png`、`1f2.png`         | 租戶登入頁顯示拒絕訊息         | `375e68f64211f6b14af9b2d798ef342c0ea3762ab54b899acafae28f64930d40` |
| `1f.png`、`2d.png`           | 租戶入口重設密碼完成           | `3549443ffb63622a85969d834e70e3a81c11638fcd2a8fc88ab5058872240a37` |
| `2a.png`、`2c.png`           | 企業登入頁，未登入             | `289837758535aa69e7377794091b7928411d8490aac661419ef9b526e860f6df` |
| `2b.png`、`2e.png`           | 企業入口登入後首頁，主內容全遮 | `589a2a5eca1576fb6d5249484dde900d7eb68235b45d255ac484b2d662761bc1` |
| `2d2.png`                    | 企業登入頁顯示拒絕訊息         | `99ba447638112cf965cbb74f2852d6e818c60dae4f264136cdee8132935e52fc` |
| `3b.png`、`3e.png`、`3g.png` | 機關入口登入後首頁，主內容全遮 | `dd86c23d8985dd9fd061df92091dc0dd862a6569b639ab943f3923529cabcf1f` |
| `3d.png`、`3e2.png`          | 登出後回到機關登入頁           | `b33b6d9daf40e3655e2c17dd64d2f813d6de200e10149f8622d4ef30b996996e` |
| `3d2.png`、`3f2.png`         | 機關登入頁顯示拒絕訊息         | `20c84321beb2152a2ce336ed63760d35577ee0b11a5f3a687a16ebc8432bb4b9` |
| `3f.png`                     | 機關入口重設密碼完成           | `aba3b53d1105279b89a0ff7591406bf392736cb3a2cd7f4bf40b0b5cf5aa3c69` |
| `4b.png`、`4e.png`、`4g.png` | 車行入口登入後首頁，主內容全遮 | `6a594448480a049227e6435c8e31f2522532b4958397eba0b9e3ffa663d228c8` |
| `4d.png`、`4e2.png`          | 登出後回到車行登入頁           | `ef1dca5f87edf1f32141cf0a98ea0e9340f81d473ad0564c3a98301c853868f7` |
| `4d2.png`                    | 車行登入頁顯示拒絕訊息         | `fe6ef6311498784cf8c28cfc33eb1f2f58360acd43c16833e8030f7a4f6914b3` |
| `4f2.png`                    | 車行登入頁顯示拒絕訊息         | `47f9e0434a9ddc6efbdbc3fcc7e6bf689e9b95bcd41c92b0567887f12a766501` |
| `4f.png`                     | 車行入口重設密碼完成           | `b345704afe4a0e14dc3d49d8fdf95d5b51313814b58fab5f12dc57165498af7d` |

截圖的限制：

- 只用密碼登入、加驗證碼登入、重設後登入，三者的畫面相同或幾乎相同。圖只能證明已進入該入口，差別要看收據。
- 「缺驗證碼」與「舊密碼」兩種拒絕的錯誤文字相同，圖無法分辨是哪一種。
- 登出步驟的收據路徑是 `/account/security`，但截圖是登出後的登入頁。
- `2d.png` 是租戶入口的頁面，不是企業入口的頁面。

## 7. 驗證碼來源與共用邀請

**驗證碼**：全部由程式的模擬裝置依 RFC 6238 產生，收據標示為 `simulated_totp_authenticator_fixture (real_backend_rfc6238_verification)`。驗證由共享 dev 的後端執行，沒有使用手機驗證器 App。實作任務文件對本項的寫法是「以 Playwright 與 TOTP fixture 自動走訪」（`docs/02-architecture/portal-password-login-20261113/02_implementation_tasks.md`，PWD-LOGIN-012）。`Claude2` 在 DEV-3 審查時已表示接受模擬裝置，請在本次審查一併寫明。

**共用邀請**：收據的企業入口 `invitationModel` 是 `shared_invitation`，`sharedWithPortal` 為 `tenant-console-web`，`hasSeparateInvitationUrl` 為 `false`。這是產品現況：

- 受測 SHA 的企業入口沒有 `/invite` 頁面，其他三個入口都有。
- SA/SD §1 的對照表寫明企業入口與租戶後台共用同一套 membership 與 session 規則。
- 企業入口有自己的 `/account/security/totp` 頁面，本次沒有在該頁註冊 TOTP。

原卡要求四入口各走一次六項。共用邀請是否算符合，由 `Claude2` 判斷。

## 8. 仍待判定的項目

1. 是否接受以模擬裝置產生的驗證碼。
2. 企業入口的邀請與設定密碼沿用租戶入口，是否符合「各走一次」。
3. 企業入口自己的 TOTP 註冊頁沒有走過，是否需要補走。
4. 9 步沒有截圖或 trace，而任務文件要求「每步驟畫面截圖或 browser trace」，是否接受以收據代替。
5. `PWD-LOGIN-010` 與 `PWD-LOGIN-011` 的合併版本沒有成功的 CI，是否接受第 9 節的補充紀錄。
6. 登出只驗了「登出所有裝置」，是否足夠。
7. `pwd-login-012_ready` 尚未登錄，只能由原卡依原生流程處理。

## 9. 前置卡合併版本的 CI

「合併版本」指該 SHA 在 `dev` 上的 push CI（`ci-integ.yml`）。經 GitHub compare API 確認，三個合併 SHA 都包含在受測部署 SHA 內。

| 卡              | 合併 SHA                                   | 合併版本的 CI                                                                                         | 判定     |
| --------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------- | -------- |
| `PWD-LOGIN-009` | `9f45e2bb950c43f7f37d52f54935e6e9b1616132` | [`43662293408`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/43662293408)，`success`   | 有       |
| `PWD-LOGIN-010` | `2c0af801f98c077baf0dbd5802110af8dc2021dc` | [`43630068745`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/43630068745)，`failure`   | **缺件** |
| `PWD-LOGIN-011` | `c2815397375ddf5a30384171fbcee35d82b3b491` | [`43678986620`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/43678986620)，`cancelled` | **缺件** |

`PWD-LOGIN-010` 的失敗在 `ui-route-e2e`：38 項通過，1 項失敗，是平台管理後台使用者頁的點擊逾時（3000ms）。`e2e` 與 `ci-integ` 因此連帶失敗。

以下是補充紀錄，版本與合併 SHA 不同，不能當成合併版本的成功紀錄：

| 卡              | 合併前 PR head 的 CI                                                                                                                                 | 之後包含該合併的 `dev` 成功 CI                                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PWD-LOGIN-010` | [`43626317459`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/43626317459)，`success`，head `76f51325af193468b6a0b4cd128d07bd84157372` | [`43662293408`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/43662293408)，SHA `9f45e2bb950c43f7f37d52f54935e6e9b1616132`（多 5 個提交） |
| `PWD-LOGIN-011` | [`43675246430`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/43675246430)，`success`，head `463594b16b677f59a66714dfacbf34c738062d82` | [`43682089779`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/43682089779)，SHA `3bfa2fee1dbf9f41707f8d9d5e20821c827291a9`（多 2 個提交） |

**不屬於共享 dev 證據**：ci-integ run [`50894978996`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50894978996)（SHA `69e84a4a42847e793ca2ac577c070b0ac2c82d93`，`success`）也走過四入口，但服務都在 runner 的 localhost，郵件用本機 SMTP 模擬。它只能列為一次性環境的自動化覆蓋。

## 10. 驗收對照

本卡只新增這份文件，沒有重跑走訪、觸發部署或修改產品碼。「舊版重現」不適用。

| 驗收項                            | 位置       | 核對方式與結果                                                                                  | 限制                 |
| --------------------------------- | ---------- | ----------------------------------------------------------------------------------------------- | -------------------- |
| 綁定 run、定義 SHA、受測 SHA      | 第 2 節    | GitHub API 讀回 run 與成品，三者相符                                                            | 無                   |
| 收據、runtime、截圖雜湊與成品比對 | 第 2、6 節 | 重新下載後逐檔比對，33 檔相同                                                                   | 成品 2027-01-07 到期 |
| 四入口六項與 revision，缺件標示   | 第 4 節    | 以腳本讀 `receipt.json`，並與 DEV-3 紀錄的 39 列比對，0 項不符                                  | 企業入口缺三項       |
| 收據整體欄位                      | 第 3 節    | 逐欄讀取，沒有不符                                                                              | 無                   |
| 無截圖步驟與原因                  | 第 5 節    | 收據 `null` 共 9 步，原因依走訪程式核對                                                         | 沒有 trace           |
| 模擬驗證器與共用邀請              | 第 7 節    | 收據欄位與受測 SHA 的頁面檔案                                                                   | 待 `Claude2` 判斷    |
| 009、010、011 合併版本 CI         | 第 9 節    | GitHub API 查 run、job 與祖先關係                                                               | 010、011 缺件        |
| 不含信箱與憑證，原始檔不進版本庫  | 全文       | 以走訪程式的 `findEvidenceLeaks` 掃描本文件，並另行搜尋信箱格式；`.local/` 由 `.gitignore` 排除 | 無                   |
| 不宣告 ready，列出待判定項目      | 第 8 節    | 人工核對                                                                                        | 無                   |
| 同一提交完成獨審與 CI 後合併      | PR         | 交接後由 `Claude2` 與 GitHub bus 處理                                                           | 撰寫時尚未發生       |
