# VOICE-E2E-LIVE-PROVIDER-001-DEV-4

基準為 2026-12-15 的 `origin/dev`，完整版本 `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`。
這是 B01 即時叫車及同一路程拒絕的兩通合成測試。候選 SHA 取 PR head，合併點另計。
只有 [PR 工作流程](../../../../../.github/workflows/voice-full-booking-sim.yml) 執行通話。不要在 VM 啟動容器、媒體或產品服務。

## 驗收位置與邊界

- `VOICE-E2E-LIVE-PROVIDER-001` 可由 `runtime.mjs` 的 `exercise` 取得同一通的原生模型、HTTP 與資料庫證據。兩通皆為 `ari_loopback`。真 Asterisk、電信商與真人語料仍待原卡及 `VOICE-E2E-ASTERISK-001`。
- `VOICE-E2E-COMPOSE-001` 可接 `run.mjs` 的資料庫生命週期、`Containerfile` 的同版建置及 `entry.sh` 的單次隔離環境。每通都在新資料庫中跑正式遷移與 `seedVoiceAudioRun`，結束時關閉子程序再刪除該庫。
- `VOICE-E2E-86-RUN-001` smoke 第 2 項接 `calls[0]` 的 B01，第 3 項接 `calls[1]` 的拒絕對照。未通過或缺項不得計分。未執行選配 B02。
- `VoiceApiClient` 使用根路徑。D2 透明觀察器只補 Nest 的 `/api` 前綴，保留工作負載認證與 capability，逐次比對 SHA。無模擬語音 API、注入工具、改寫身分或補登訂單。
- W7 將地圖提供者隔離。本測試把合成邊界放在 Geocoding HTTP 回應，地址與 place ID 對應 D1 服務區內的兩個點。外部 Google Maps、Destinations 與真實地理費用均為零。正式 GoogleGeoProvider、VoiceLocationService、VoiceDomainToolPorts、確認交易、背景 runner 和派單不替換。
- 語音由容器內 eSpeak NG 合成，覆誦使用 worker 現有 TTS 介面和本機合成器。Gemini 正式設定只輸出音訊。來電端在模型回合完成且 RTP 播畢後以離線 Vosk 辨識實際問句，只留下回應分支。決策還須核對收到的覆誦音訊、ARI marker、正式 API 的 armed 回應、相同會話與資料庫票據、行程、代次及序號。
- Cloud Run Job 限 `drts-dev-devcc-20260825`、`us-central1` 和 Vertex `gemini-live-2.5-flash-native-audio`。兩通各限 210 秒、10 個來電者回合及兩條 Vertex 連線（含獨立確認）。只允許 PR 自動觸發的首次嘗試，不重跑 Job。
- 只收 `full-booking-<run_id>-<head_sha>/receipt.json`。檢視 `stage`、`diagnostics.codes`、`diagnostics.issues`、`api`、`tools`、`session`、`final_session`、`usage`、`counts` 與雙向媒體摘要。Call-ID 為本次合成 SIP UUID，其他關聯識別碼雜湊。未收到 provider 資料時保留空 trace，不得認定為成功拒絕。

## 本卡費用

- 2026-12-15 授權上限為所有 run 的 provider 加 Geo 合計 US$5。每通的 `usage_upper_micros` 依 Vertex 實際回報的 token 數和既有音訊費率上界估算，含重複輸入，未歸類 token 用輸出價。加上 `geo_micros` 得 `cost_micros`。單位為百萬分之一美元，與供應商帳單可能有差異。零連線且用量空白時 provider 費用為 0。有連線卻缺該連線的用量就停止，金額記為 null。
- `prior-spend.mjs` 在雲端認證前以唯讀 Actions 權限核對前次執行紀錄。除已證實未建立 Job 的首輪外，逐筆核對 run ID、候選 SHA、通話、模型及費率，再按用量重算，失敗通話照計。序號只用於發現缺漏。缺收據、缺用量、嘗試重跑或先前已觸發停損時，停止並交 Supervisor 核對。
- `prior_micros` 加 `run_micros` 得 `cumulative_micros`。啟動前需容納兩通各 US$0.75 並保留 US$0.50 安全餘額。每通達 US$0.45 即停止，剩餘 US$0.30 供延遲用量。這些餘額不列入支出。沿用原卡費率，未挪用其他案例的授權。

## 驗證紀錄

### PR #3991 首次建置失敗

- `15b9c0f333cf2a15ba082cc9872790b0b3fc7128` 的 [run 49442290474，job 152194509714](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49442290474/job/152194509714) 在步驟 9 建置映像時失敗。`postgis/postgis:16-3.4` 執行 `apt-get update` 時找不到 `bullseye-pgdg` 的 Release 檔。步驟 10 至 14 跳過，未建立 Job、未通話，沒有收據。首輪 provider 和 Geo 費用均為 US$0。
- `cc34b12a4fdaaf35138a939abc0d3332e2def232` 的 `Containerfile` 改用 [PostgreSQL 16 Bookworm](https://github.com/docker-library/postgres/blob/master/16/bookworm/Dockerfile)，從同版套件庫安裝 PostGIS 3 和擴充腳本。建置時以 `postgres` 檢查擴充檔、Node 與空輸入的 `listen.py`，正式遷移和 `withVoiceAudioDatabase` 的版本讀回維持原樣。
- 該修正版在 Node 22.23.2 通過建置步驟的模組匯入、下列前兩組離線測試（9、19 項）、七個 `RUN` 的 `sh -n` 與 `bash -n entry.sh`，退出碼皆為 0。下輪 hosted run 已確認映像建置成功。未在 VM 執行容器。

### PR #3991 在 API 啟動時停止

Supervisor 回報的候選 `02efbbe6df537bee06421b4052ecfeb580c511e8` 在 [run 49445262508，job 152204651679](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49445262508/job/152204651679) 已跑 146 筆遷移，讀回 PostgreSQL 16.16 及 PostGIS 3.7.0。兩通皆停在 `api_boot`，收據僅有 `AuthConfigurationError`，連線與資料庫各項計數皆 0，用量空白。沒有完成 SIP 或驗證拒絕。

| 觸發情境         | 正式依據與修正                                                                                                                                                                                                                                                                                     | 舊版重現及修正後的離線證據                                                                                                                                                                                                              | 待驗                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| API 啟動失敗     | `apps/api/src/main.ts` 呼叫 `validateAuthStartupConfig`。在 `34423fe51b2b417055560255d7e5a302c8760574` 的 `runtime.mjs` 設 `APP_ENV` 與 `DRTS_ENV` 為 development，`AUTH_MODE=explicit`。每個隔離庫獨立生成金鑰及 pepper。保留 Google 工作負載註冊與限定的 audience，不新增通用 JWT 工作負載身分。 | 對舊版環境呼叫 `buildAuthStartupConfigReport`，local 僅列 `MISSING_CONTROL / AUTH_MODE`。新版通過正式驗證器。兩次產生的秘密值互異，無 insecure 或 mock 登入。同步指定 `MAP_PROVIDER_BACKEND=google`，啟動解析與 Geo 服務均讀回 google。 | hosted API 健康檢查及工作負載身分驗證 |
| 診斷缺少欄位     | 同版 `checkApiAuth` 在啟動前對同一份子程序環境執行正式報告，僅輸出 `code` 和 `control`。                                                                                                                                                                                                           | `offline.mjs` 驗證缺少或錯填模式時，收據經隱私掃描只含固定代碼及欄位名，錯誤文字和值都不輸出。                                                                                                                                          | 新版 hosted 收據                      |
| 零連線仍累計預留 | `07e71edd7ad0b37b0d71c683e89b861001a26ff9` 的 `priorSpend`、`callCost`、`authorizeBudget` 及 workflow。                                                                                                                                                                                            | 舊版累計預留 3,000,000，錯擋第 4 次。以 GitHub 所列前兩次及第二次原收據離線重算為 0。另驗兩條連線、Geo、失敗通話、缺用量及上限。                                                                                                        | Actions 讀取歷史收據與本次實際用量    |

上表在 Node 22.23.2 的正式函式重現及回歸退出碼皆為 0。舊版 probe 僅抽出 `runtime.mjs` 的兩段環境設定，不啟動子服務。機器證據位於主工作區 `.local/voice-e2e-live-provider-001-dev-4/02efbbe6d/20261215T0243Z/`。見 `repro.mjs`、`repro.log`、`receipt.json`、`auth.log`、`cost.log`、`history.log`、`workflow.log`。workflow 離線檢查只以已下載結果替代 gh，預算步驟本身照原腳本執行。

### 逐項驗收

| 驗收項               | 正式依據與改動                                                                                                                                                                                                                                                         | 基準與本版差異                                                                     | 檢查與證據                                               | 待驗                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------- |
| 同通建單及派單       | `database.ts` 以 V0086、V0147 連結會話，`offered` 呼叫 D1 `createdBooking`，檢查合成司機車輛、派單工作、有效 offer 與司機任務                                                                                                                                          | #3910 run 49219405082 的 SIM-02 無自主工具，#3853 是元件驗證。本版未建單就失敗     | `offline.mjs` 驗證缺單、錯會話及漏派拒收                 | hosted 正例收據                              |
| 問句與覆誦           | `media.mjs`、`conversation.mjs`、`policy.mjs`、原生工具觀察器                                                                                                                                                                                                          | 取代預排輪次，確認或否定必須在播放證據之後                                         | 問句分支、逾時、錯誤確認代次及已換票測試                 | 真實模型選擇與雙向 RTP                       |
| 拒絕                 | `VoiceConfirmationService.respondToProposalConfirmation` 的 invalidated/reject 及全庫 `effects`                                                                                                                                                                        | 沒來電、沒有票據或未決均不算拒絕                                                   | 逐一驗證訂單、派單、任務與 receipt 計數非零時失敗        | hosted 拒絕收據                              |
| 隔離、預算與公開資料 | `provider-observation.mjs`、`run.mjs`、`collect.py` 與 D2 的隱私掃描                                                                                                                                                                                                   | 只有結構化收據可寫入工作日誌                                                       | 首次嘗試、累積上限、媒體雜湊及隱私拒絕測試               | 同 SHA 的 CI、Claude 獨立審查與合併          |
| VM 與外部副作用      | PR 的 `isolated-call`、`api-boundary.mjs` 及 `entry.sh`                                                                                                                                                                                                                | 沿用私有一次性 Job 且只開放既定出口。未改共用服務、資料庫或產品                    | 本機限時離線檢查，未手動 dispatch                        | 新 SHA 的 PR 工作流程                        |
| 範圍與交接           | 本文件開頭三張卡的接點、PR #3991                                                                                                                                                                                                                                       | 變更僅限 full-booking 與專用 workflow                                              | 差異路徑及提交 trailers 檢查                             | 由同 SHA 收據、CI、獨立審查與合併確認        |
| 產品行為風險         | `GoogleMetadataIdentityTokenSource.getToken` 與 `BootstrapAuthGuard.tryGoogleWorkloadIdentityFallback`。另見 `VoicePbxAdmissionService` 建立 CRM 的 unknown、`VoiceSessionRepository.findAssertedCallerPhone` 與 `VoiceDomainToolPorts.executeConfirmedProposalEffect` | 正式工作負載驗證可能拒絕重用，未帶入來電號碼可能拒絕建單。未修改產品或寫入來電號碼 | 離線只核對 token 快取及 unknown 讀回，不推論 hosted 停點 | 若發生則以該通 trace 和會話狀態交 Supervisor |

程式檢查版 `07e71edd7ad0b37b0d71c683e89b861001a26ff9`，Node 22.23.2。下列離線三組分別 13、19、381 項通過，退出碼皆為 0。因本機套件連結缺漏，使用現有 pnpm 套件目錄及解析設定。實際命令與結果見上述證據目錄的 `offline-anchor.log` 和 `verify-anchor.log`。最終候選、PR、CI 及後續審查以同卡狀態紀錄為準。

```sh
F=tests/e2e/voice-audio/provider/full-booking
V=tests/e2e/voice-audio
timeout 90 env TSX_TSCONFIG_PATH="$PWD/$F/loader.json" node --import tsx --test "$F/offline.mjs"
timeout 90 node --test "$V/provider/preflight.test.mjs" tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 120 env -u DATABASE_URL -u VOICE_AUDIO_PG_CONTROL_URL VOICE_AUDIO_HOSTED_PG=0 pnpm exec vitest run "$V/provider/native-tool-events.test.ts" "$V/provider/worker-profile.test.ts" "$V/api-db/readback.test.ts" "$V/api-db/dispatch.test.ts" --maxWorkers=2 --no-cache
```
