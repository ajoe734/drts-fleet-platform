# VOICE-E2E-LIVE-PROVIDER-001-DEV-4

初版基準為 `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`。2026-12-15 為重驗 #4006，已併入 `origin/dev` 的 `0f712b9ed5c8ae03e966f54e05e14f240fd1d413`。
這是 B01 即時叫車及同一路程拒絕的兩通合成測試。候選 SHA 取 PR head，合併點另計。
只有 [PR 工作流程](../../../../../.github/workflows/voice-full-booking-sim.yml) 執行通話。不要在 VM 啟動容器、媒體或產品服務。

## 驗收位置與邊界

- `VOICE-E2E-LIVE-PROVIDER-001` 可由 `runtime.mjs` 的 `exercise` 取得同一通的原生模型、HTTP 與資料庫證據。兩通皆為 `ari_loopback`。真 Asterisk、電信商與真人語料仍待原卡及 `VOICE-E2E-ASTERISK-001`。
- `VOICE-E2E-COMPOSE-001` 可接 `run.mjs` 的資料庫生命週期、`Containerfile` 的同版建置及 `entry.sh` 的單次隔離環境。每通都在新資料庫中跑正式遷移與 `seedVoiceAudioRun`，結束時關閉子程序再刪除該庫。
- `VOICE-E2E-86-RUN-001` smoke 第 2 項接 `calls[0]` 的 B01，第 3 項接 `calls[1]` 的拒絕對照。未通過或缺項不得計分。未執行選配 B02。
- `VoiceApiClient` 使用根路徑。D2 透明觀察器只補 Nest 的 `/api` 前綴，保留工作負載認證與 capability，逐次比對 SHA。無模擬語音 API、注入工具、改寫身分或補登訂單。
- W7 將地圖提供者隔離。本測試把合成邊界放在 Geocoding HTTP 回應，地址與 place ID 對應 D1 服務區內的兩個點。外部 Google Maps、Destinations 與真實地理費用均為零。正式 GoogleGeoProvider、VoiceLocationService、VoiceDomainToolPorts、確認交易、背景 runner 和派單不替換。
- 來電者使用容器內的 MeloTTS。十個分支必須先通過 PCMU 來回辨識，再連線給模型。覆誦使用 worker 現有 TTS 介面和獨立的本機合成器。Gemini 正式設定只輸出音訊。來電端在模型回合完成且 RTP 播畢後以離線 Vosk 辨識實際問句，只留下回應分支。決策還須核對收到的覆誦音訊、ARI marker、正式 API 的 armed 回應、相同會話與資料庫票據、行程、代次及序號。
- Cloud Run Job 限 `drts-dev-devcc-20260825`、`us-central1` 和 Vertex `gemini-live-2.5-flash-native-audio`。兩通各限 210 秒、10 個來電者回合及兩條 Vertex 連線（含獨立確認）。只允許 PR 自動觸發的首次嘗試，不重跑 Job。
- 只收 `full-booking-<run_id>-<head_sha>/receipt.json`。檢視 `caller.checks`、`stall_code`、`stage`、`diagnostics.codes`、`diagnostics.issues`、`api`、`tools`、`session`、`final_session`、`usage`、`counts` 與雙向媒體摘要。Call-ID 為本次合成 SIP UUID，其他關聯識別碼雜湊。未收到 provider 資料時保留空 trace，不得認定為成功拒絕。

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

### PR #3991 在 admission 收到 401

Supervisor 退修的 `b489f69a8e170be4912ff79276d69da479a2fa6a` 在 [run 49450363819，job 152222010262](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49450363819/job/152222010262) 已通過 API 啟動及先前費用檢查。B01 和 B01-reject 各有一次 admission 和兩次 recovery 回 401，`diagnostics.codes` 空白。兩通都沒有 Vertex 連線或用量，資料庫計數全零，累計 US$0。原收據沒有 HTTP 錯誤碼或 adapter 拒絕原因，不能把離線錯誤碼當成雲端觀測值。

| 觸發情境         | 正式依據及修正邊界                                                                                                                                                                                                                                           | 舊版重現與離線結果                                                                                                                                                                                                                                                  | 待驗                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 收據無法區分錯誤 | `7b3d0c0fa322754992723fb26873ddcaf30a46e7` 的 `runtime.mjs` 使用 `observeChild` 和 `ingressOptions`。D2 只投影工具的錯誤，其他失敗從各自的回應副本讀取 `error.code`，保存在 `failures[].error_code` 和去重的 `diagnostics.codes`。                           | `repro-diagnostics.mjs` 對舊版的子程序輸出及 D2 記憶體核心輸入合成的 `UNKNOWN_ERROR` 與三筆 `JWT_INVALID`，皆遺失。新版 `offline.mjs` 驗證跨片段 reason、啟動代碼、工具及非工具錯誤。只收大寫英文字母與底線，拒收訊息、路徑、信箱和非 JSON 內容，保留原回應位元組。 | 新 SHA 的 hosted 收據                               |
| 服務身分驗證     | `guard-probe.mjs` 使用同一份 `apiEnvironment`、正式 `InternalKeyMiddleware`、`JwtAuthService`、`BootstrapAuthGuard`、`GoogleWorkloadIdentityAdapter`、Nest 控制器 metadata 和 `IdentityRepository` 內建記憶體模式。                                          | 六條工作負載路由在各自獨立的 assertion 紀錄下都通過 adapter。錯誤 principal、audience、動詞、路徑以及同一紀錄中重用 assertion 均被拒絕。經全域 guard 則六條皆為 `401 JWT_INVALID`，取得 JWKS 次數為 0。                                                             | 產品身分政策，雲端實際身分和 PG 寫入尚未驗證        |
| 工具及覆誦完成   | `VoiceApiClient.executeToolCall` 和 `markConfirmationReadbackCompleted` 的 Bearer 是第二階段 capability。依 [SD §4.2](../../../../../docs/02-architecture/phase1-unattended-voice-booking-sd-20260906.md)，使用 `VoiceCapabilityService.issue` 和 `verify`。 | 正式專用 verifier 接受會話憑證且拒絕工作負載憑證。兩個 `@OpenRoute()` 在 `BootstrapAuthGuard.populateOpenRouteIdentity` 仍回 `401 JWT_INVALID`，尚未到達控制器的 `VoiceCapabilityGuard.authenticate`。                                                              | 產品憑證分流、資料庫 scope 和 epoch、實際工具及覆誦 |

離線重現版本為 `d8047c5d208435f50620055c81b5d658111f0b0a`。在 `VoiceApiClient` 的 HTTP 邊界擷取實際方法、路徑和標頭，核對 `VoiceBookingController` 的方法與路由。使用臨時自簽 RS256 測試身分，驗證端只在 `api-boundary.mjs` 後替換 JWKS 來源。沒有啟動伺服器、執行工具或查詢雲端身分。探針要求合法請求通過，獨立執行以保留實際失敗。

```sh
F=tests/e2e/voice-audio/provider/full-booking
timeout 70 env TSX_TSCONFIG_PATH="$PWD/$F/loader.json" node --import tsx --test "$F/guard-probe.mjs"
```

- `apps/api/src/common/auth/auth.policy.ts:1051` 的 `callcenter/` 政策由 `baseAllowedRealms("ops")` 取得 system 和 ops，另需 `callcenter:read` 或 `callcenter:write`。控制器的六個工作負載入口只宣告 system 和 `voice:capability:issue`。在 `bootstrap-auth.guard.ts:298` 合併後，`tryGoogleWorkloadIdentityFallback` 在第 864 行的單一 realm 條件提前返回，沒有進入 adapter，也不會寫出第 903 行的 reason。這能解釋為何只補 reason 仍可能沒有診斷。
- 六個入口涵蓋 admission、查詢和綁定 recovery、驗證通話授權、簽發 capability 及讀取 session。另需核對 `GoogleMetadataIdentityTokenSource.getToken` 快取與一次性 assertion 的相容性。重用拒絕只在 adapter 對照觀察到，未歸因於本次雲端 401。V0068 和 V0072 的 PG 路徑仍待 hosted。
- 在 `bootstrap-auth.guard.ts:727`，開放路由攜帶 Bearer 時先執行一般 `verifyAccessToken`。語音憑證的 `aud=voice-tool-gateway` 和一般登入憑證的契約不同。兩種入口都需要產品端核對。保留原有認證、權限、重放保護、建單及拒絕斷言，交 Supervisor 協調。
- Node 22.23.2 上探針退出碼 1，四項對照通過，八個合法入口失敗，父測試也標為失敗。下方三組離線回歸分別 15、19、381 項通過，型別、lint、格式及差異檢查退出碼均為 0。主工作區增量證據在 `.local/voice-e2e-live-provider-001-dev-4/b489f69a8/20261215T0326Z/` 的 `receipt.json`、`repro-diagnostics.log`、`production.log`、`guard-routes.log` 與 `verify-anchor.log`。產品碼和 `apiEnvironment` 與舊版一致。尚未完成任何一通的建單、派單或覆誦後拒絕。

### PR #3991 併入 #4006 後的認證回歸

Supervisor 指定的依賴 [#4006](https://github.com/ajoe734/drts-fleet-platform/pull/4006) 以 `7b6065dfc8ff7642ee8785cc5b43e4868fc0a0a9` 合入 dev。用前節相同命令和未修改的探針，在 Node 22.23.2 比對 `6fb21695dce2a32fc0bd0f4deebec5443c91ca26`（退出 1）與合併後的 `93705a4140e422853df9ffcfd95fc01c03b369a4`（退出 0）。兩次均未啟動服務。

| 觸發情境                           | 正式依據                                                                                                                 | 合併前後與對照                                                                                                                                 | 待驗                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 同一張工作負載憑證連續呼叫六個入口 | `resolveRouteAuthPolicy` 只對列舉的路由套用 `VOICE_WORKLOAD_ROUTE_KEY`，`tryGoogleWorkloadIdentityFallback` 驗證服務身分 | 六個 401 變成六個通過，測試 JWKS 讀取從零次變成一次。錯誤受眾仍遭全域守衛拒絕。直接呼叫 adapter 的錯誤主體、受眾、方法、路徑及重放對照仍遭拒絕 | Job 實際工作負載身分、admission 及 session |
| 工具及覆誦完成請求攜帶通話憑證     | `VoiceBookingController` 以 `VoiceCapabilityRoute` 標記兩個入口，`BootstrapAuthGuard` 將憑證留給專用驗證器               | 兩個 401 變成兩個通過。工作負載憑證仍無法通過通話簽章驗證                                                                                      | 受理工具、覆誦及資料庫授權狀態             |

`669eb4c1852f3cf5fbe484007052cb920fd5d44f` 的 `guard-probe.mjs` 另核對工作負載僅有 `voice:capability:issue`、讀取簽章公鑰、通話憑證維持原值且未賦予 IAM 身分。`Containerfile` 建置時一併執行探針。下方三組分別通過 28（含探針父測試）、19、381 項。另在 `apps/api` 執行 `timeout 100 node ../../node_modules/vitest/vitest.mjs run tests/unit/voice-worker-route-auth.test.ts --maxWorkers=1 --no-cache`，合併版通過 46 項。全部退出 0，無略過。

主工作區增量在 `.local/voice-e2e-live-provider-001-dev-4/6fb21695d/20261215T1031Z/`。見 `guard-before.log`、`guard-merged.log`、`voice-worker-auth.log`、`build-tests.log`、`preflight-anchor.log`、`readback-anchor.log`。前三輪依首次建置失敗紀錄及兩份原收據重算合計 US$0，見 `history.log` 和 `cost-inputs.sha256`。新通話的用量與業務結果以同 SHA 的 hosted 收據為準。

### 第四次執行通過認證，兩通都未建單

依 Supervisor 2026-12-15 11:13 UTC 的指示，對照 [run 49520633316，job 152458901646](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49520633316/job/152458901646) 和 `5c47e8f1820e49e7547274d8a216127bde0d5339`。收據為 `full-booking-49520633316-5c47e8f1820e49e7547274d8a216127bde0d5339/receipt.json`。兩通的 admission 都回 201，Call-ID 不同，API 同版，協定、雙向有聲 RTP 與 WAV 摘要均有記錄。兩通最終 `caller_present=false`，都停在 `model_response`，提案及覆誦證據缺席，七項計數全為零。

| 案例       | 實際事件                                                                                                                                                                                                       | 驗收及費用                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| B01        | 模型依序選 `list_bookings`（`IDENTITY_REQUIRED`）、兩次 `begin_identity_verification`（`CAPABILITY_UNAVAILABLE`）、`request_handoff`（500）。最終 `handoff_wait`，未選 `resolve_location` 或 `prepare_booking` | 建單、派單與司機任務失敗。8 筆用量合計 US$0.036081 |
| B01-reject | 來電端送出 request 及 timing。沒有工具、覆誦或拒絕決定                                                                                                                                                         | 不能以零訂單判定拒絕通過。1 筆用量 US$0.002148     |

前三輪加本輪的 `priorSpend` 已重算為 38,229 微美元，包含失敗通話，Geo 為零。下輪沿用動態歷史核對。若新收據顯示語音預檢通過後仍先查單，保留兩輪工具和讀回對照並交 Supervisor。不可改提示詞、工具、來電身分或交易條件。

#### 來電端辨識對照

以 `e4aa7df73c2b993586815b40c8494175e78f2e75` 的 `caller.mjs`、`caller.py` 和 `listen.py` 實測。十句原始台詞與第四輪一致。舊版依照 `audio-synth.mjs` 的 cmn、速率 155、音量 95，直接以 eSpeak NG 1.51 和 FFmpeg 經管線產生 PCMU，再按舊版重新編碼。新版使用 [MyShell MeloTTS 中文模型](https://huggingface.co/myshell-ai/MeloTTS-Chinese) 及 [sherpa-onnx 轉換版](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/vits.html#vits-melo-tts-zh-en-chinese-english-1-speaker)。映像保留隨附的 MyShell MIT 授權及著作權聲明，與[上游授權](https://github.com/myshell-ai/MeloTTS/blob/main/LICENSE) 逐位元組相同。建置先核對模型封裝與 Vosk 下載檔的 SHA-256。每次合成前核對 ONNX 權重 `bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d`。

| 觸發情境                                    | 變更和驗證                                                                                                                                                                                                                                                                                 | 限制                                                                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 8 kHz μ-law 經 20 ms 分包、解碼和升頻後辨識 | 以相同的 Vosk 0.3.45、small-cn-0.22 和 `intelligible` 檢查 request、pickup、dropoff、route、party、timing、contact、repeat、confirm、reject。eSpeak NG 0/10，MeloTTS 10/10。OpenCC 僅供簡體字典轉字形。短決定句以 0.85 倍速保留首尾，其他句為 1 倍速。路線要求兩個路名，確認和拒絕分開檢查 | 本機 Python 3.12.3、FFmpeg 7.0.2。這是離線關鍵詞檢查。Gemini 的 `gemini-live-duplex-session.ts:56` 宣告 `supportsInputTranscript=false`，無法從轉錄驗證模型理解，未加推測欄位 |
| 預檢缺失、合成失敗或語音不符                | `0dd37fd90` 的 `run.mjs` 在啟動 API、worker 和撥號前完成整批檢查。兩通送出同一批通過檢查的幀。失敗即停，無其他合成器。收據的 `caller` 僅有合成器、模型雜湊及十個布林值。覆誦由獨立的本機 eSpeak NG 處理，僅接收 worker 的權威文字                                                          | `d8f38dca8` 的 `collect.py` 實測 1 個可收及 7 個拒收情境。仍須核對 hosted 預檢與兩通實際結果                                                                                  |
| 空白或無對應分支的回應                      | 在 `0dd37fd90` 都誤選 route。相同 `nextTurn` 探針在 `d10bc63dc` 都回 null。`stall_code` 區分未回應、未完成、無音訊、辨識器失敗、空白、無腳本分支及轉人工等待。未收到同一張票據的覆誦和播放證據仍不能決定                                                                                   | 無法單憑聽到但未匹配的詞判定模型語意。線上以實際分類與狀態讀回為準                                                                                                            |

#### 轉人工 500 的修正邊界

- [工具契約](../../../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) 允許未驗證身分使用轉人工。D1 的 `run-fixture.ts` 已設定 `ops-default-queue`。`VoiceHandoffQueueRepository.save` 不查真人席位，V0086 的佇列 ID 可空，V0136 的目標是字串，V0147 允許 queued。沒有證據顯示需補 fixture 或來電身分。
- 確認產品有欄寬與交易邊界風險。`packages/contracts/src/voice-agent-tools.ts` 的 `reason_summary` 上限 600。經 `VoiceDomainToolPorts.executeToolCall`、`VoiceHandoffToolPorts.executeHandoffTool`、`VoiceHandoffService.enqueueWaitingHandoff` 及 `VoiceHandoffQueueService.enqueue` 傳至 V0086 的 `voice.handoff.reason varchar(60)`。`VoiceSessionRepository.casUpdateSessionControl` 自行完成交易後才入隊，寫入失敗未復原。原收據沒有例外細節或佇列列數，不能把這次 500 歸因於特定 SQLSTATE。
- `1f1bdefe5` 的 `handoff-probe.mjs` 測到正式 schema 接受 61 字、正式 service 和 repository 原樣送至寫入邊界。替代會話儲存、快照來源及資料庫 I/O，在寫入邊界模擬 22001，觀察會話留在 handoff_wait 且確認失效。這項定位探針獨立執行，未以產品缺陷持續存在作為通話前提。由 Supervisor 另案處理產品修復。
- `02f961aca` 至 `d8f38dca8` 以 `api-preload.mjs` 在原 `SnakeCaseExceptionFilter` 丟棄細節前觀察 request_handoff 的 500。`diagnostics.handoff_failure` 僅保留例外類別、SQLSTATE、已知表名、約束及函式名，未知欄位留空。原回應和權限不變。會話增加同一通的 `handoff_queued` 讀回。離線探針通過兩項，認證探針在分離編譯檔載入後通過 13 項。新一輪若無該工具失敗，不會補造原因。

機器證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/5c47e8f18/20261215T111407Z/`。見 `history.log`、`baseline.log`、`new-voice.log`、`decision.log`、`preflight.log`、`render.log`、`branch-before.log`、`branch-after.log`、`handoff.log`、`guard-preload-after.log`、`verification.log` 及 `result.txt`。完整語音比較、工具探針、收據測試和既有離線回歸的命令與退出碼分列。未在 VM 執行產品服務、資料庫或撥號。

### 第五次執行有八筆地點工具回應，沒有工具 API 紀錄

[run 49530499165，job 152493234453](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49530499165/job/152493234453) 對應 `cd53fc9c2362e7fab07ba340b0c69034ad4d7107`。第 11、12 步失敗，第 13 步已上傳收據。以原收據離線重播 `collect.py`，run ID、SHA、MeloTTS 與十個布林檢查通過。收據先寫入，接著因通話驗證失敗退出 1。另核對權重摘要與上述釘選值相符。27 個收集案例涵蓋缺件、重複、身分錯誤（均未寫檔）、逐項 caller 檢查與兩通結果錯誤（均留檔），以及驗證旗標齊備的合成對照。

兩通 admission 皆為 201，Call-ID 不同，API 同版，雙向有聲 RTP 與 WAV 雜湊齊全。各用一條連線。資料庫皆無 proposal、覆誦、決定或 receipt，七項副作用計數為零。拒絕對照未達覆誦後否定的條件。

| 案例       | 工具與停滯                                                                                | 用量與費用         |
| ---------- | ----------------------------------------------------------------------------------------- | ------------------ |
| B01        | 七組 `resolve_location` 及回應，無 `tool_execution`。接連三次 repeat，最後 `branch_limit` | 14 筆，US$0.097500 |
| B01-reject | 一組 `resolve_location` 及回應，無 `tool_execution`。最後 `no_branch`                     | 6 筆，US$0.024573  |

`priorSpend` 依前五個 run 和四份收據重算，含 US$0.038229 歷史支出，本輪增加 US$0.122073，累計 US$0.160302，Geo 為零。第 5 次的回應間隔為 0–8 ms，舊收據無參數和回應碼，不能判定八筆都是缺欄位。`nextTurn` 可重現重問地點的重複上限與無對應問句，但舊證據不足以判定模型實際問了什麼。保留原腳本、工具與驗收條件。

#### 依 Supervisor 2026-12-15 13:00 UTC 指示補齊觀測

在 Node 22.23.2 以本節末的 `offline.mjs` 命令重現。行程內使用正式 `FramedNetworkTransport`、`GeminiLiveDuplexSession`、`NativeVoiceCallRoute`、`createNativeToolCallExecutor`、`VoiceApiClient` 和 D2 觀測核心。測試替換網路、會話及能力憑證來源，HTTP 對端收到序列化請求後只回 503，未提供地點結果。離線「到達」僅指這個 HTTP 邊界，後續模型事件來自測例。線上只觀察雙向資料，不送測例。

| 觸發條件                                      | 舊行為與本輪證據                                                                                                                                                                                                                                                      | 驗證邊界                                                                                                                   |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| search 缺 description、完整參數、未知鍵、空值 | `5a2a057f6` 與 `5a6565573` 的同版契約和正式 session 對照。缺 description 退回 `INVALID_TOOL_ARGUMENTS`，相同 ID 更正後通過解析仍無請求，換新 ID 才到 HTTP。未知鍵只記 `unknown_key`，空欄位只記布林                                                                   | 本版 Gemini 將缺省與 null 都預設成空物件。兩者在 list_bookings 都到 HTTP，在 resolve_location 都退回。上游合併後須重新驗證 |
| ID 與傳送條件                                 | 空白、已消耗 ID、隔離確認的無效參數及送出拋錯都未送出提示。舊版過長 ID 搭配無效參數確有退回，搭配有效參數則在 route 被擋。雙 socket 同 ID 不串接                                                                                                                      | `id_shape` 按含代次前綴的 155 字上限分類。實際送出僅以原始 `send` 成功返回為準                                             |
| Blob 與批次錯序                               | 舊入口 Blob 先到卻後記，`blob-before.mjs` 退出 1。新入口先編接收序號，每條連線只在觀測副本排隊。一般及延後解碼的傳輸順序與內容未變。混合批次在 `e9e02e599` 誤把結果歸給未消耗 ID 的前一筆，`729974810` 起依同一連線與接收序號核對同步退回，非同步結果對應已通過的請求 | 兩個反例修正後退出 0。正式 transport 設定 arraybuffer，Blob 僅驗觀測器。診斷失敗標示不完整並持續計費，用量無法核對仍停損   |

`provider-observation.mjs` 從 worker 的套件位置載入同版契約。`provider-trace.mjs` 按正式入口呼叫 `voiceAgentToolCallSchema`。`runtime.mjs` 將結果寫入 `diagnostics.tool_calls`，保留已知工具與模式、欄位是否空白、最多八個去識別錯誤、接收順序及判定。只在記憶體用雜湊關聯，診斷不寫識別碼或雜湊。一般連線以代次前綴與正式 API 觀測對應，隔離確認另有 worker 產生的識別碼，無法對應時標 `unknown`。`next` 區分同工具重試、其他工具、模型繼續輸出、連線關閉和未知。`model_turn` 只證明有後續輸出，不能據此推斷問句內容。

`VOICE-TOOL-SCHEMA-PARITY-20261215` 的 [#4039](https://github.com/ajoe734/drts-fleet-platform/pull/4039) 已於 `bba839ca0` 併入 `origin/dev`，見下一節的合入後重驗。

主工作區增量在 `.local/voice-e2e-live-provider-001-dev-4/cd53fc9c2/20261215T1314Z/`。原收據、`budget.mjs`、`collector.py`、`baseline-fixed.log`、`blob-before.log`、`mixed-before.log`、`mixed-after.log`、`projection.log`、`check.sh` 及 `verification.log` 記錄版本與逐項結果。編譯後預載入口由 `d746e41d4` 的映像建置檢查，需另核對 hosted 結果。

### 逐項驗收

| 驗收項               | 正式依據與改動                                                                                                                                                                                                      | 基準與本版差異                                                                 | 檢查與證據                                        | 待驗                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------- | --------------------------------------------------------- |
| 同通建單及派單       | `database.ts` 以 V0086、V0147 連結會話，`offered` 呼叫 D1 `createdBooking`，檢查合成司機車輛、派單工作、有效 offer 與司機任務                                                                                       | #3910 run 49219405082 的 SIM-02 無自主工具，#3853 是元件驗證。本版未建單就失敗 | `offline.mjs` 驗證缺單、錯會話及漏派拒收          | hosted 正例收據                                           |
| 問句與覆誦           | `media.mjs`、`conversation.mjs`、`policy.mjs`、原生工具觀察器                                                                                                                                                       | 取代預排輪次，確認或否定必須在播放證據之後                                     | 問句分支、逾時、錯誤確認代次及已換票測試          | 真實模型選擇與雙向 RTP                                    |
| 拒絕                 | `VoiceConfirmationService.respondToProposalConfirmation` 的 invalidated/reject 及全庫 `effects`                                                                                                                     | 沒來電、沒有票據或未決均不算拒絕                                               | 逐一驗證訂單、派單、任務與 receipt 計數非零時失敗 | hosted 拒絕收據                                           |
| 隔離、預算與公開資料 | `provider-observation.mjs`、`run.mjs`、`collect.py` 與 D2 的隱私掃描                                                                                                                                                | 只有結構化收據可寫入工作日誌                                                   | 首次嘗試、累積上限、媒體雜湊及隱私拒絕測試        | 同 SHA 的 CI、Claude 獨立審查與合併                       |
| VM 與外部副作用      | PR 的 `isolated-call`、`api-boundary.mjs` 及 `entry.sh`                                                                                                                                                             | 沿用私有一次性 Job 且只開放既定出口。未改共用服務、資料庫或產品                | 本機限時離線檢查，未手動 dispatch                 | 新 SHA 的 PR 工作流程                                     |
| 範圍與交接           | 本文件開頭三張卡的接點、PR #3991                                                                                                                                                                                    | 變更僅限 full-booking 與專用 workflow                                          | 差異路徑及提交 trailers 檢查                      | 由同 SHA 收據、CI、獨立審查與合併確認                     |
| 產品行為風險         | `VoicePbxAdmissionService.ensureCrmCallRow` 建立 CRM 的 `unknown`，`VoiceSessionRepository.findAssertedCallerPhone` 回傳 null，`VoiceDomainToolPorts.executeConfirmedProposalEffect` 缺號碼時回 `IDENTITY_REQUIRED` | 兩階段認證已通過離線探針。未補寫來電號碼或修改產品                             | `guard-probe.mjs` 及 `offline.mjs`                | 核對 hosted 收據的 `caller_present`、工具結果和資料庫計數 |

早期檢查版 `07e71edd7ad0b37b0d71c683e89b861001a26ff9` 尚未加入探針，三組分別 13、19、381 項通過。第四輪後的離線檢查另加獨立的轉人工定位探針。最終候選、PR、CI 及後續審查以同卡狀態紀錄為準。

#### 依 Supervisor 2026-12-15 14:20Z / 15:10Z 指示合入 #4039/#4043 後續做

- `git merge origin/dev`（併入 `#4039` `bba839ca0` 與 `#4043` `d93d8fa5c`，均已先確認 `done`）及 `git merge origin/codex/voice-e2e-live-provider-001-dev-4`（併入前一位 owner 在 `67b48b43c` 的 full-booking 實作）皆無衝突，分支改為 `claude2/voice-e2e-live-provider-001-dev-4`。
- `#4039` 把 `GeminiLiveDuplexSession.receiveTools` 的 `validId` 與代次前綴 155 字上限檢查合併為同一條件（`gemini-live-duplex-session.ts` 570–577），過長 ID 現在直接無任何修正回覆（之前是先各自判斷，過長 ID 搭配無效參數仍會收到 `INVALID_TOOL_ARGUMENTS`）。`offline.mjs` 的 `wireCases`「long ID」案例因此從期待 1 筆 `INVALID_TOOL_ARGUMENTS` 回覆改為期待 0 筆回覆（與下一筆「long valid args」同形狀），其餘 37 項離線斷言（含 `description` 必填、`args` 缺省／`null` 以空物件驗證）均符合合入後的正式契約，未再更動。
- `#4039` 候選 `922b4a6af` 曾改動 Gemini 對 `args` 缺省與 `null` 的預設方式，已在合入 dev 前還原為原行為（`call?.args ?? {}` 對兩者一致預設），`provider-trace.mjs`／`offline.mjs` 的「args omitted」「args null」案例維持原斷言不變，已重跑確認。
- Supervisor 15:10Z 指出 `media.mjs` 的 `dial()` 原以 `fromUser: "synthetic-b01"` 撥入，`pbx-sip-ari-bridge.mjs` 原樣轉成 `ani`，經 `tools/voice-d2-live-provider/ari-loopback-leg.mjs:113` 的 `args: [dnis, ani]` 成為 StasisStart 第二參數，`stasis-call-controller.ts:622` 讀作 `event.args[1]`；非數字格式在 `#4043` 合入後會被 `voice-pbx-admission.service.ts` 的 `callerPhoneOrUnknown` 判定非法格式而視為未知來電，即便是建單正例也會回 `IDENTITY_REQUIRED`。改為 `media.mjs` 新增的 `SYNTHETIC_CALLER_NUMBER = "+15555550199"`（NANP 保留供虛構使用的 555-0100~0199 區段，符合 `^\+?\d{8,15}$` 且非全零／非 `+0` 開頭），比照真實來電由 SIP From 帶入，不直接寫 CRM、資料庫或報到欄位。`offline.mjs` 新增一項測試驗證此常數的格式、NANP 虛構區段，以及它不會出現在 `run.mjs`／`database.ts`／`policy.mjs` 原始碼中（防止意外寫入收據或結構化記錄）。
- 本輪離線 39 過（`offline.mjs` + `guard-probe.mjs`），另三組命令（`handoff-probe.mjs` 2 項、`preflight`/`budget-and-privacy` 19 項、vitest 4 檔 381 項）全過，未啟任何服務或容器。證據：`.local/voice-e2e-live-provider-001-dev-4/<CANDIDATE_SHA>/`（下方腳本輸出）。

```sh
F=tests/e2e/voice-audio/provider/full-booking
V=tests/e2e/voice-audio
timeout 90 env TSX_TSCONFIG_PATH="$PWD/$F/loader.json" node --import tsx --test "$F/offline.mjs" "$F/guard-probe.mjs"
timeout 90 env TSX_TSCONFIG_PATH="$PWD/$F/loader.json" node --import tsx --test "$F/handoff-probe.mjs"
timeout 90 node --test "$V/provider/preflight.test.mjs" tests/d2/voice-customer-service/budget-and-privacy.test.mjs
timeout 120 env -u DATABASE_URL -u VOICE_AUDIO_PG_CONTROL_URL VOICE_AUDIO_HOSTED_PG=0 pnpm exec vitest run "$V/provider/native-tool-events.test.ts" "$V/provider/worker-profile.test.ts" "$V/api-db/readback.test.ts" "$V/api-db/dispatch.test.ts" --maxWorkers=2 --no-cache
```

#### 候選 `9c2105d95` / PR #4054：workflow 分支守門跳過 isolated-call

- candidate 9c2105d95be7de2b7354b593637523bfb7a5fe31 handoff 後，GitHub bus 於 CI (integration trunk) run 49684376412 回報 `ci_status=failure`（job 153045727621 `dependency-security`）。核對 `dev` 自身最新 run 49677224221（2026-12-16T00:47Z 前，trunk 自己也是 `failure`，同一 `dependency-security` job）確認這是 trunk 既有、與本卡 write_scopes 無關的既存缺口，非本候選引入；未改動 `package.json`／`pnpm-lock.yaml`／`tools/ci/dependency_security.py`。
- 同一批次另查到本卡真正關鍵的 `Voice full booking simulation` workflow（run 49679720491，PR 轉正式前觸發）conclusion 是 `skipped`，而非失敗或略過等待。追查 `.github/workflows/voice-full-booking-sim.yml:24` 的 `isolated-call` job `if` 條件寫死 `github.head_ref == 'codex/voice-e2e-live-provider-001-dev-4'`——這是前任 owner Codex 遺留的分支守門，所有權轉給 Claude2 後實際分支是 `claude2/voice-e2e-live-provider-001-dev-4`，造成條件恆假、唯一會跑真 SIP/RTP/Vertex/PostGIS 的 job 整輪被跳過，驗收項全數未驗證。
- 修正為 `endsWith(github.head_ref, '/voice-e2e-live-provider-001-dev-4')`，搭配既有 `github.event.pull_request.head.repo.full_name == github.repository`，使任一受權 agent 分支前綴（`claude2/`、`codex/`、`gemini/`…）都能觸發同一授權任務的 job，同時維持只信任本倉庫內、符合本任務 ID 尾綴分支的限制；不放寬到任意分支。核對 `prior-spend.mjs:26` 的 `GITHUB_HEAD_REF` 比對本就取執行時環境變數、無寫死分支名，不需同步修改。
- 回歸：`offline.mjs`＋`guard-probe.mjs` 39 過、`handoff-probe.mjs` 2 過、`preflight`/`budget-and-privacy` 19 過、vitest 4 檔 381 過，皆 0 fail；`git diff --check` 乾淨；YAML 經 `python3 -c "import yaml; yaml.safe_load(...)"` 解析成功。未啟動任何服務、容器或 workflow_dispatch。證據：`.local/voice-e2e-live-provider-001-dev-4/<CANDIDATE_SHA>/`（本輪新增）。
- 待驗：新 SHA 推送後由 PR #4054 pull_request 事件（非手動 dispatch）觸發 `isolated-call`，核對其確實執行（非 skipped）且達成上方驗收表；`dependency-security` 的 trunk 既存失敗預期與本候選無關，若合併前仍未修復由其他已知工單處理，不在本卡 write_scopes 內修正。

#### 候選 `7466417ce` 退回：`prior-spend.mjs` 的 receipt 必要性未隨換 owner 調整

- Claude 01:20Z 退回與 Supervisor 2026-12-16 指出，上一輪「`prior-spend.mjs:26` 無寫死分支名、不需修改」的判斷只對了一半：`GITHUB_HEAD_REF` 比對確實取自執行環境，但比對目標是**字面相等**於目前分支（`run.headBranch !== env.GITHUB_HEAD_REF`），換 owner 後 run 1–6（`codex/voice-e2e-live-provider-001-dev-4`）與目前分支（`claude2/…`）字面不等，仍會在 `budget_history_invalid` 卡住；同時每筆歷史都要求 `receiptFor` 能下載到 artifact，而 run 7（49679720491，整個 job `conclusion=skipped`，無 artifact）與 run 8（49689432532，`budget` 步驟失敗，第 6–11 步含 `create`／`execute` 全部 `skipped`，無 artifact）皆無收據，只放寬分支比對仍會在這兩筆拋 `budget_receipt_invalid`。候選 `7466417ce` 的 hosted run 49689432532 因此仍停在第 4 步 `budget_unverified`，未進雲端驗證，沒有撥出電話、沒有費用。
- 修正 `prior-spend.mjs`：
  1. 分支檢查改為 `priorSpend` 內動態建構的 `^[a-z0-9]+/<目前分支後綴>$`（由 `env.GITHUB_HEAD_REF` 自身的 `owner/後綴` 結構推導，不寫死任一 owner 名稱或任務 ID 字面值），取代原本的字面相等比對；run number 連續、`attempt=1`、`completed`、`pull_request`、40 碼十六進位 SHA 等既有檢查全數保留。
  2. 新增 `hasNoSpendEvidence(jobs)`：當 `receiptFor` 回傳 `null`（無 artifact）時，改讀 Actions Jobs API（`gh api repos/<repo>/actions/runs/<id>/jobs`）判定是否真的零費用——job 本身 `conclusion === "skipped"`（對應 run 7 的整輪跳過），或 `Create a private one-task job from the image digest` 與 `Run both calls without retry` 兩步結論都是 `skipped`（對應 run 8：budget 步驟先失敗，兩個真正花錢的步驟都未啟動）。找不到對應 job、步驟缺漏、或任一步驟結論不是 `skipped`（例如曾經 `success`／`failure`，代表確實執行過）一律 fail closed，丟 `budget_receipt_invalid`，不歸零。`checkHistory` 的 `receiptFor` 改為下載失敗時回傳 `null`（而非讓例外往上拋穿），並新增 `jobsFor` 呼叫同一支 `gh` 包裝器查 Jobs API，同樣只回傳解析結果或 `null`，不在公開 log 印出內容。
  3. 未鬆動：歷史不得歸零、既有檢查未移除、US$5 上限未調高（`authorizeBudget`／`policy.mjs` 未改動）；若某一輪由其他 PR 觸發同一 workflow 而整輪 skip，一樣要通過上述 job-level 證據才計 0，不會被直接濾掉繞過檢查。
- `offline.mjs` 新增／更新三組測試（涵蓋 Supervisor 指定的負向案例）：
  - 既有「history charges failed calls...」案例改用 `owner/task` 形式分支，驗證換 owner（不同前綴、同任務後綴）歷史仍可通過，並新增「後綴不符」的拒絕案例。
  - 新增「a run with no receipt counts as zero spend only when GitHub job data proves gcloud never ran」：以合成 job/step 資料逐一驗證「整輪 skip」「budget 先失敗兩步皆 skip」兩種合法零費用形狀，以及「查無 job」「步驟缺漏」「步驟結論不是 skipped（代表曾執行）」等必須 fail closed 的負向案例。
  - 新增「the real voice-full-booking-sim history...」：直接取自 `gh run list`／`gh api .../jobs` 讀到的本卡真實 8 筆歷史（run 1 的 `buildFailure` 編譯失敗特例、run 2–6 的 `codex/...` 分支、run 7 的整輪 `skipped`、run 8 的 `budget` 步驟失敗＋兩步 `skipped`），搭配合成但內部一致的 run 2 用量／Geo 收據，驗證 `priorSpend` 在這個真實形狀下不拋例外且只為真正執行過的 run 計費；另以 4 組變異（run 7 證據改回空陣列、run 8 缺 `execute` 步驟資料、run 7 的 Jobs API 查詢失敗回 `null`、換成不符的分支後綴）驗證這些情況維持 fail closed。
- 回歸：`offline.mjs` 28 過（原 26 + 本輪新增 2 組）、`guard-probe.mjs` 13 過、`handoff-probe.mjs` 2 過、`preflight`/`budget-and-privacy` 19 過，皆 0 fail；`pnpm exec eslint` 與 `pnpm exec prettier --check` 對本輪兩個改動檔案皆 0 問題。未在 VM 啟動任何服務、容器或 workflow_dispatch；讀取 run/jobs 歷史僅用 `gh run list`／`gh api .../jobs`（唯讀），未下載或列印任何收據內容。證據：`.local/voice-e2e-live-provider-001-dev-4/<CANDIDATE_SHA>/`（本輪新增）。
- 待驗：新 SHA 推送後由 PR #4054 pull_request 事件觸發 `isolated-call`，核對 `budget` 步驟輸出 `prior_micros` 且等於 run 2–6 的 receipt 實際加總（Supervisor 指出應為 262725），非跳過或 `budget_unverified`；`dependency-security` 既存失敗與本候選無關，不在本卡範圍內修。

#### 候選 `053cdf0dc`：budget 步驟已通過，兩通卡在 `resolve_location` 永遠 `needs_input`、從未送出 `select`

- 候選 `053cdf0dcbf49db2421197a5e8c5c5a38addbbcb` 推送後，PR #4054 觸發 `isolated-call`（run 49696507468，job 153082986319）。`budget` 步驟輸出 `prior_micros=262725`，與 Supervisor 指出的 run 2–6 加總一致（非跳過、非 `budget_unverified`），確認上一輪 `prior-spend.mjs` 的修正在 hosted 環境正確生效。`dependency-security`（job 153085263764）仍是 trunk 既存失敗：同一時刻 `dev` 自身最新 run 49690155436（job 153065735385）同樣因未排除的 `node-semver` ReDoS（ID 1253088/1253089）失敗，與本候選無關，未改動 `package.json`／`pnpm-lock.yaml`。
- `Run both calls without retry` 步驟本身以 `gcloud run jobs execute --wait` 回報執行失敗（`ERROR: (gcloud.run.jobs.execute) The execution failed.`），原因是 `collect.py` 寫入收據後因業務驗證失敗退出 1（"Booking or refusal verification failed. See sanitized receipt."）。下載 artifact `full-booking-49696507468-053cdf0dcbf49db2421197a5e8c5c5a38addbbcb/receipt.json`（`passed=false`，`stage=finished`，雙方皆為 `ari_loopback`／`v1beta1`／`gemini-live-2.5-flash-native-audio`，兩通各有獨立 Call-ID 與雙向 RTP/WAV 摘要）核對：
  - B01（`call_id` 以 sha256 記錄於主收據，`stall_code=branch_limit`）：`diagnostics.tool_calls` 依序為 `prepare_booking`（序號 2，缺 `pickup_location_ref`／`dropoff_location_ref`，`invalid_arguments`）、`resolve_location` mode=`search`（序號 18，`accepted=true`）、`resolve_location` mode=`search`（序號 50，`accepted=true`）、`prepare_booking`（序號 103，`accepted=true`）、`prepare_booking`（序號 249，`accepted=true`）。但頂層 `api[]` 逐筆讀回顯示：兩次 `resolve_location` 的 `tool_execution` 結果都是 `outcome=needs_input`，兩次 `prepare_booking` 的 `tool_execution` 結果都是 `outcome=rejected`、`error_code=LOCATION_AMBIGUOUS`。`counts` 全為 0（`orders`/`dispatch`/`tasks`/`assignments`/`jobs`/`receipts`/`consumed`），`final_session` 的 `proposal`/`decision`/`receipt` 皆 `null`、`confirmation=absent`。模型從未送出 `resolve_location` mode=`select`。
  - B01-reject（對照通話）：`diagnostics.tool_calls` 只有兩次 `resolve_location` mode=`search`（序號 19、69，`accepted=true`），頂層 `api[]` 顯示兩次都 `outcome=needs_input`；之後再無任何工具呼叫，直接 `branch_limit`。同樣 `counts` 全 0、無 proposal/決定/receipt——與正例一樣卡在同一步，不是「覆誦後否定」，不能計入拒絕通過。
  - 兩通費用：B01 `cost_micros=126342`，B01-reject `cost_micros=64164`，`geo_micros` 均為 0（符合 README 開頭 W7 合成 Geocoding 邊界，未產生真實地理費用）。`run_micros=190506`，`cumulative_micros=453231`（US$0.453231／US$5 上限，尚餘約 US$4.55）。
- 定位：`apps/api/src/modules/geo/voice-location.service.ts` 的 `resolve_location` 在 `mode==="search"` 分支（約 590–680 行）設計上一律回傳 `outcome="needs_input"`——即使 `candidates.length===1`（`resolutionState="candidates"`），仍要求再呼叫一次 `mode==="select"`（683 行起）並附 `candidate_ref` 才會產生可用的已解析地點。`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts` 的 `handlePrepareBooking`（1411–1450 行）直接用 `findLocationByLocationRef` 查找 `args.pickup_location_ref`／`args.dropoff_location_ref`；查不到（因為從未完成 `select`）即回 `rejected`/`LOCATION_AMBIGUOUS`（1443–1450 行，訊息「Pickup or dropoff location_ref is invalid or expired; re-resolve location first.」）。本輪合成地址（`maps.mjs` 的 `audio-pickup`＝桃園市中壢區中山路100號、`audio-dropoff`＝中央路20號）在 Geocoding 層各自唯一匹配、非多重候選，但正式流程仍要求顯式 `select`；真實 Gemini Live 模型在兩通（正例與對照）都只送出 `search`，從未送出 `select`，因而無法進入下一步。這與先前第五輪（`cd53fc9c2`，US$0.097500／US$0.024573，同樣七次／一次 `resolve_location` 無 `tool_execution`）屬同一類停滯模式的延續，只是這次已通過認證與 schema parity，第一次讓模型實際到達真正的工具執行與資料庫層。
- 範圍判定：`resolve_location`／`prepare_booking` 的二階段（search→select）契約、工具描述與模型如何被引導呼叫 `select`，屬 `apps/api/src/modules/geo/voice-location.service.ts`、`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`、`packages/contracts/src/voice-agent-tools.ts`（工具 schema／描述文字）及 Gemini Live 系統提示詞，均在本卡 `write_scopes`（僅 `tests/e2e/voice-audio/provider/full-booking/**` 與 workflow 檔）之外。未修改任何產品碼、提示詞或工具定義；未放寬 `offline.mjs`／`collect.py` 的驗收斷言；未注入工具呼叫或補造 `select`。
- 機器證據：`.local/voice-e2e-live-provider-001-dev-4/053cdf0dc/20261216T0213Z/receipt.json`（原始 sanitized 收據，sha256 `af5be71b040e1d322f3a29e42d5a722aee718e5a5d43aa212580a248ba7209fa`）。CI run/job：[isolated-call run 49696507468，job 153082986319](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49696507468/job/153082986319)；[dependency-security job 153085263764](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49696507469/job/153085263764)；對照 `dev` trunk [run 49690155436，job 153065735385](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49690155436)。
- 待驗：需要產品端（獨立工單）決定是否調整 `resolve_location`／`prepare_booking` 的工具描述或系統提示詞，引導模型在取得 `needs_input` 後呼叫 `mode="select"`，或改變 `search` 對單一候選時的回應方式；本卡在該修復合入前無法完成「同通建單並派單」的驗收項。

### 候選 `b8a276f0b` / 合入 `2345a1f67`：補 affirm 分支、收據加定位診斷、workflow 排除純文件 push

依 2026-12-16 02:40Z 的分工，產品端缺 select 指引已另開 `VOICE-LOCATION-SELECT-GUIDANCE-20261216` 處理；本卡在 `write_scopes` 內先完成三件不受阻擋的事，三者合併為一次候選：

- **affirm 分支**：舊版 `policy.mjs` 的 `answerQuestion` 把「…對嗎／正確嗎／確認／核對」這類回讀式問句一律答成 `repeat`（重新完整覆誦），即使模型問的是「先前已經說過、且與固定劇本一致」的地點或叫車內容，來電者也只會不斷重述而永遠無法對一句「對，沒錯」表示肯定，通話因此空轉到 `maxTurns` 上限。新增的 `affirm` 分支只在三個條件同時成立時觸發：`confirmation_state` 為 `absent`（結構上由既有 `nextTurn` guard 保證，`awaiting_answer` 階段完全走獨立的 `confirm`/`reject` 分支，不會呼叫 `answerQuestion`）、辨識出的欄位（`pickup`/`dropoff`/`route`/`party`/`timing`/`contact`）先前已經在 `history` 中出現過一次、且問句未提到與固定劇本（`中山路`／`中央路`）矛盾的其他路名（新增 `contradictsScript`，以 `[一-鿿]{1,4}路` 擷取問句內所有「ＸＸ路」子字串並檢查是否包含固定街名；因正規式貪婪由左至右掃描且固定街名恰為「路」字前相鄰兩字，即使比對到的子字串往左多吃了無關字元，仍保證固定街名完整落在子字串內，已用 node 直接執行 `answerQuestion` 核對過全部手寫案例的實際輸出）。不符合任一條件時退回原本的重述分支（地點不符或尚未提過時一律重述正確資料），不附和。`affirm` 的文字「對，沒錯」只是新增一個獨立分支名，不計入 `confirm`/`reject`、不觸發 `conversation.mjs` 的 `presented`（該邏輯只認 `branch === "confirm" || branch === "reject"`，未改動）。`caller.mjs` 的 `keywords` 新增 `affirm: /[對对].{0,2}[沒没][錯错]/`（涵蓋簡繁體與 ASR 可能漏收的逗號），`collect.py` 第 37–38 行的 `branches` 允許清單同步加入 `affirm`，兩者皆由既有的 `Object.keys(phrases)` 動態關聯、不必另外列舉。`offline.mjs` 新增兩項回歸：「affirm only follows an already-given answer that names no contradicting street」涵蓋正例（`pickup`/`route` 皆有先前歷史且地址相符時回 `affirm`）與兩個負向案例（`中正路` 取代固定街名時仍回原欄位、從未提過時仍回原欄位、泛用確認仍回 `repeat`）；「affirm never leaks into the proposal readback stage」驗證 `confirmation_state=readback_playing` 時，即使問句本身是「上車地中山路一百號對嗎」或直接講「對，沒錯」，`nextTurn` 仍回 `null`（既有的 `confirmation_state !== "absent"` 提前返回保證，不是新加的檢查）。
- **定位診斷**：`runtime.mjs` 的 `ingressOptions.fetchImpl` 新增 `projectLocationDiagnostics`，只讀取既有請求／回應位元組（與既有 `error_code` 投影同一組 `response.clone().json()`，未改動任何送出的 bytes），對每次 `resolve_location` 記錄 `mode`（固定集合 `search`/`select`/`refine`，三個字面值取自 `packages/contracts/src/voice-agent-tools.ts` 的 `resolveLocationArgsSchema` 判別聯集）、`field`（以該檔匯出的 `voiceLocationFieldSchema` 驗證）、`candidates`（`data.candidates` 陣列長度，整數，不含陣列內容）、`resolution_state`（以該檔匯出的 `locationResolutionStateSchema` 驗證，不在列舉內一律 `"unknown"`）及 `has_location_ref`（布林，`data.location_ref` 是否為非空字串）；對每次 `prepare_booking` 記錄 `pickup_ref_selected`／`dropoff_ref_selected` 兩個布林，表示該次傳入的 `pickup_location_ref`／`dropoff_location_ref` 是否等於本通話之前某次 `resolve_location` select 成功回傳過的 `location_ref`（以程序記憶體內的 `Set`，隨 `exercise()` 每通重建，絕不外洩原始 ref 值）。不合法或可疑輸入（例如非列舉字串、SQL 關鍵字、中文地址當成 `mode`/`field` 傳入）一律收斂為 `"unknown"`／`0`／`false`，不回顯任何自由文字。`formatSafeStructuredLog` 的 `FORBIDDEN_ARTIFACT_KEYS` 未列出本次新增的欄位名（`tool`/`mode`/`field`/`candidates`/`resolution_state`/`has_location_ref`/`pickup_ref_selected`/`dropoff_ref_selected`），確認不會被隱私掃描誤判為禁用鍵名。`offline.mjs` 新增兩項測試：一項直接呼叫 `projectLocationDiagnostics` 核對純函式在正常輸入、跨通 ref 比對及惡意／不明輸入下的輸出（並斷言輸出不含注入的地址文字）；另一項透過 `ingressOptions`＋`createApiObserverCore` 的完整路徑模擬三次真實往返（`search` 回傳含地址標籤的候選、`select` 回傳 `location_ref`、`prepare_booking` 分別命中與未命中該 ref），核對 `report.diagnostics.location_calls` 的最終內容，並對整份 `report` 跑 `formatSafeStructuredLog` 斷言輸出不含注入的地址或任何一個原始 ref 字串。
- **workflow 路徑排除**：`voice-full-booking-sim.yml` 的 `paths` 新增 `"!tests/e2e/voice-audio/provider/full-booking/README.md"`（GitHub Actions 的 `paths` 清單內 `!` 前綴為官方支援的排除語法，與既有兩條 include 共用同一清單，未新增 `paths-ignore`，故不衝突）。`6fc6ab568` 單獨只改 README 仍觸發了付費的 `run 49702843105`，之後本文件的證據一律與程式修正同一次 push 推送，不再單獨推 README。

三者僅觸碰本卡 `write_scopes` 內的檔案，未改動 `resolve_location`／`prepare_booking` 的產品碼、提示詞或工具 schema，未放寬 `collect.py`／`offline.mjs` 既有斷言，未調整 US$5／每 run 4 通／每通 4 分鐘上限。本輪另把 `origin/dev` 的 `4630a8978`（#4058，semver 6.3.2/7.8.6 升級，GHSA-rfgr-cjwv-66j6）合入同一次 push（合併提交 `2345a1f67`，與本卡 `write_scopes` 無檔案衝突），讓下一次 CI 的 `dependency-security` 檢查對照已修補的相依樹。

本機於 Node v22.23.2 執行：`offline.mjs`＋`guard-probe.mjs` 45 過（含本輪新增 4 項）、`handoff-probe.mjs` 2 過、`preflight.test.mjs`＋`budget-and-privacy.test.mjs` 19 過、vitest 4 檔 381 過，皆 0 fail、0 skip；`eslint`、`prettier --check`（含 workflow YAML 與本輪四個 `.mjs`）、`git diff --check`、YAML `yaml.safe_load` 解析退出碼均為 0。未在 VM 啟動任何服務、容器或 workflow_dispatch。機器證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/2345a1f67/20261216T0320Z/`，見 `result.txt`、`offline-guard.log`、`handoff-probe.log`、`preflight-budget.log`、`vitest.log`、`eslint.log`、`prettier.log`、`diffcheck.log`、`yaml.log` 與 `checksums.sha256`。

- 待驗：新 SHA 推送後由 PR #4054 的 `pull_request` 事件（非手動 dispatch）觸發 `isolated-call`，核對 hosted 環境下模型是否已能在 `search` 之後對某一欄位送出 `select`（若候選數為 1 而仍未 `select`，依 Supervisor 指示以 blocker 等待 `VOICE-LOCATION-SELECT-GUIDANCE-20261216`，不重複付費重跑），以及新收據的 `caller.checks.affirm` 與 `diagnostics.location_calls` 是否如預期出現；`dependency-security` 應因本輪合入 `#4058` 轉綠，若仍失敗則與本候選無關，列為既存問題另案處理。
