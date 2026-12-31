# VOICE-E2E-LIVE-PROVIDER-001-DEV-4

初版基準為 `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`。2026-12-15 為重驗 #4006，已併入 `origin/dev` 的 `0f712b9ed5c8ae03e966f54e05e14f240fd1d413`。
這是 B01 即時叫車及同一路程拒絕的兩通合成測試。候選 SHA 取 PR head，合併點另計。
只有 [PR 工作流程](../../../../../.github/workflows/voice-full-booking-sim.yml) 會撥打付費通話。`policy.mjs` 的 `runMode` 決定一次推送跑什麼：`full_booking` 是兩通叫車，`transcription_probe` 只做轉錄探測，不撥號，也不會通過檢查。推送前先在本機執行 [`walkthrough/run.sh`](walkthrough/run.sh)，不連網、不花錢，走完同樣的兩通。

## 驗收位置與邊界

- `VOICE-E2E-LIVE-PROVIDER-001` 可由 `runtime.mjs` 的 `exercise` 取得同一通的原生模型、HTTP 與資料庫證據。兩通皆為 `ari_loopback`。真 Asterisk、電信商與真人語料仍待原卡及 `VOICE-E2E-ASTERISK-001`。
- `VOICE-E2E-COMPOSE-001` 可接 `run.mjs` 的資料庫生命週期、`Containerfile` 的同版建置及 `entry.sh` 的單次隔離環境。每通都在新資料庫中跑正式遷移與 `seedVoiceAudioRun`，結束時關閉子程序再刪除該庫。
- `VOICE-E2E-86-RUN-001` smoke 第 2 項接 `calls[0]` 的 B01，第 3 項接 `calls[1]` 的拒絕對照。未通過或缺項不得計分。未執行選配 B02。
- 目前可引用的收據是 GitHub 序號 33（run 51738461453），兩通都通過。內容與限制見文末「C04 序號 33 結果」。
- `VoiceApiClient` 使用根路徑。D2 透明觀察器只補 Nest 的 `/api` 前綴，保留工作負載認證與 capability，逐次比對 SHA。無模擬語音 API、注入工具、改寫身分或補登訂單。
- W7 將地圖提供者隔離。本測試把合成邊界放在 Geocoding HTTP 回應，地址與 place ID 對應 D1 服務區內的兩個點。外部 Google Maps、Destinations 與真實地理費用均為零。正式 GoogleGeoProvider、VoiceLocationService、VoiceDomainToolPorts、確認交易、背景 runner 和派單不替換。
- 來電者使用容器內的 Kokoro v1.1 中文語音（序號 31 以前是 MeloTTS）。每一句必須先通過清楚度檢查，再連線給模型。三句決定短句取 worker 實際送出的音檔，須由 Vosk 與 SenseVoice 都整句聽對。其他句子以 Vosk 比對關鍵詞。覆誦使用 worker 現有 TTS 介面和獨立的本機合成器。Gemini 正式設定只輸出音訊。來電端在模型回合完成且 RTP 播畢後以離線 Vosk 辨識實際問句，只留下回應分支。決策還須核對收到的覆誦音訊、ARI marker、正式 API 的 armed 回應、相同會話與資料庫票據、行程、代次及序號。
- Cloud Run Job 限 `drts-dev-devcc-20260825`、`us-central1` 和 Vertex `gemini-live-2.5-flash-native-audio`。兩通各限 235 秒、10 個來電者回合及四條 Vertex 連線：主對話一條，每次回答覆誦各一條獨立判斷，最多三條。播放錄音告知時，worker 另開一條聽口頭同意，每通最多一條，分開計費。只允許 PR 自動觸發的首次嘗試，不重跑 Job。序號 31 的轉錄探測另可使用 `gemini-3.8-live`（Supervisor 2026-12-24 核准），整通通話不變。
- 只收 `full-booking-<run_id>-<head_sha>/receipt.json`。檢視 `caller.voices`、`stall_code`、`stage`、`diagnostics.codes`、`diagnostics.issues`、`api`、`tools`、`session`、`final_session`、`usage`、`counts` 與雙向媒體摘要。Call-ID 為本次合成 SIP UUID，其他關聯識別碼雜湊。未收到 provider 資料時保留空 trace，不得認定為成功拒絕。

## 本卡費用

- 2026-12-15 授權上限為所有 run 的 provider 加 Geo 合計 US$5；2026-12-22 使用者核准提高為 US$8（僅本卡，見下方「C04 第 20 次收據與第 21 次準備」）。`policy.mjs` 的 `TASK_MAX_BUDGET_USD` 為本卡專屬常數，不改動 `tools/voice-d2-live-provider/budget-and-privacy.mjs` 的共用 `MAX_DISPATCH_BUDGET_USD`（其他 harness 仍沿用 US$5）。門檻公式（已用 + 通數 × `callLimitMicros` ≤ 上限 − 500,000）不變。每通的 `usage_upper_micros` 依 Vertex 實際回報的 token 數和既有音訊費率上界估算，含重複輸入，未歸類 token 用輸出價。加上 `geo_micros` 得 `cost_micros`。單位為百萬分之一美元，與供應商帳單可能有差異。零連線且用量空白時 provider 費用為 0。有連線卻缺該連線的用量就停止，金額記為 null。
- `prior-spend.mjs` 在雲端認證前以唯讀 Actions 權限核對前次執行紀錄。除已證實未建立 Job 的首輪外，逐筆核對 run ID、候選 SHA、通話、模型及費率，再按用量重算，失敗通話照計。序號只用於發現缺漏。缺收據、缺用量、嘗試重跑或先前已觸發停損時，停止並交 Supervisor 核對。
- `prior_micros` 加 `run_micros` 得 `cumulative_micros`。啟動前需容納兩通各 US$0.75 並保留 US$0.50 安全餘額。每通達 US$0.60 即停止，剩餘 US$0.15 供延遲用量。這些餘額不列入支出。沿用原卡費率，未挪用其他案例的授權。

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

以 `e4aa7df73c2b993586815b40c8494175e78f2e75` 的 `caller.mjs`、`caller.py` 和 `listen.py` 實測。十句原始台詞與第四輪一致。舊版依照 `audio-synth.mjs` 的 cmn、速率 155、音量 95，直接以 eSpeak NG 1.51 和 FFmpeg 經管線產生 PCMU，再按舊版重新編碼。新版使用 [MyShell MeloTTS 中文模型](https://huggingface.co/myshell-ai/MeloTTS-Chinese) 及 [sherpa-onnx 轉換版](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/vits.html#vits-melo-tts-zh-en-chinese-english-1-speaker)。映像保留隨附的 MyShell MIT 授權及著作權聲明，與[上游授權](https://github.com/myshell-ai/MeloTTS/blob/main/LICENSE) 逐位元組相同。建置核對來電端使用的四個 MeloTTS 檔案與 Vosk 下載檔的 SHA-256。每次合成前核對 ONNX 權重 `bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d`。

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

### 候選 `ebc441d35`：修正 `caller.mjs` affirm 關鍵字，ASR 往返一律漏收開頭「對」

上一輪候選 `7bbd712a1` 推送後，[`isolated-call` run 49710422019，job 153129377593](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49710422019/job/153129377593) 在第 4 步 `budget` 通過後，於第 11 步 `gcloud run jobs execute` 失敗（`Executing job failed`），第 12 步 `collect.py` 印出 `Caller verification failed. See sanitized receipt.` 後 exit 1。下載收據 artifact `full-booking-49710422019-7bbd712a1e77e495ab69d11aadb228c520fd7dde/receipt.json`（sha256 見 `checksums.sha256` 的 `receipt-7bbd712a1-49710422019.json`）顯示 `stage=caller_check`、`calls=[]`、`run_micros=0`（未撥號、零費用）、`caller.checks.affirm=false`，其餘 10 項皆 `true`。此為新增 `affirm` 分支後第一次真正跑到 `caller_check` 階段（前一輪 `budget` 步驟尚未通過）。

- 定位：`caller.mjs` 的 `checkClips()` 對每個分支各自合成一句固定台詞（`policy.mjs` 的 `phrases`）、經 `ffmpeg` 轉 PCMU、packetize 後**原樣**送進本機 Vosk（`listen.py`）做 ASR 往返，再以 `keywords[branch]` 的正規式核對辨識文字，模擬真實通話雙向都會經過的編解碼鏈路（非連線到 provider，純離線自我核對）。本機以既有離線環境（`/home/lupin/.cache/drts-voice-001` 的 venv、`vits-melo-tts-zh_en`、`vosk-model-small-cn-0.22`，供先前輪次重現 PCMU/Vosk 用）直接呼叫 `caller.mjs` 匯出的 `corpus()`／`intelligible()` 重現：`affirm` 台詞「對，沒錯」ASR 往返後穩定遺失或誤認開頭單字「對」——無 `confirm`/`reject` 既有的 960/3200 靜音 padding 時得「没错」（`對`整字消失）；比照 `confirm`/`reject` 把 `affirm` 也加入 `caller.py` 的 `decision`（加 padding、語速降到 0.85）後，開頭仍被誤認成不相關音節「得」，得「得没错」。對照 `confirm`（台詞「好，照這樣」，開頭「好」同樣被誤認成「啊」）與 `reject`（台詞「不要，先不用」，前段「不要」只辨出「不」）：兩者既有關鍵字 `/照[這这][樣样]/`、`/不要|不用/` 本就不要求比對到開頭字，`reject` 能過是因為台詞後段「不用」本身可單獨匹配。`affirm` 的舊關鍵字 `/[對对].{0,2}[沒没][錯错]/` 卻要求開頭「對/对」，與這個 ASR 往返鏈路的已知限制衝突。
- 修正：只改 `caller.mjs` 第 21 行，`affirm` 關鍵字由 `/[對对].{0,2}[沒没][錯错]/` 改為 `/[沒没][錯错]/`，比照 `confirm`／`reject` 只核對辨識穩定的後段「沒錯／没错」。未改動 `caller.py`（加 padding 不解決開頭誤認，保留原 `decision` 集合，維持單檔最小 diff）、未改動 `policy.mjs`（`affirm` 分支觸發條件不變）、未改動 `collect.py`。`intelligible()` 只拿各分支自己的音檔核對同名關鍵字（`checkClips()` 逐分支獨立呼叫），放寬不影響其他 10 個分支，也不會讓某一分支的音檔被誤判成另一分支。
- 本機驗證：`node` 直接呼叫 `caller.mjs` 的 `corpus()` 重現，修正前 `affirm:false`（其餘 10 項 `true`），修正後 `ALL PASSED`（11 項皆 `true`）；另以 `caller.py`＋`listen.py` 逐分支核對 ASR 文字，`affirm` 修正前得「没错」／加 padding 後得「得没错」，修正後的關鍵字兩者皆可匹配。回歸：`offline.mjs`＋`guard-probe.mjs` 45 過、`handoff-probe.mjs` 2 過、`preflight.test.mjs`＋`budget-and-privacy.test.mjs` 19 過、vitest 4 檔 381 過，皆 0 fail、0 skip；`eslint`、`prettier --check`、`git diff --check` 退出碼均為 0。未在 VM 啟動任何服務、容器或 workflow_dispatch，僅呼叫既有 `/home/lupin/.cache/drts-voice-001` 離線 venv 的 CLI 腳本（非服務）。機器證據：`.local/voice-e2e-live-provider-001-dev-4/ebc441d35/20261216T0445Z/`（`receipt-7bbd712a1-49710422019.json`、`job-153129377593-steps-11-12.log`、`affirm-caller-check-repro.mjs`、`affirm-asr-per-branch-repro.mjs`、`affirm-repro-results.txt`、五組回歸 log、`checksums.sha256`）。
- 待驗：新 SHA 推送後查 PR #4054 自動觸發的 `isolated-call` 新 run，核對 `caller.checks.affirm` 是否轉 `true` 並進入下一階段（之後仍受 `VOICE-LOCATION-SELECT-GUIDANCE-20261216` 的 search→select 產品缺陷影響，兩通預期仍會卡在同一步，待該上游工單修復後再驗「同通建單並派單」）。

### 候選 `28e5f99b2`：`prior-spend.mjs` 計入撥號前零花費、`caller.py` 加 affirm 短句 padding、合入 dev 的 #4059/#4063

候選 `ebc441d35` 推送後，[`isolated-call` run 49722688884](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49722688884) 在第 4 步 `budget` 失敗（`budget_unverified`），雲端登入與之後步驟全部 `skipped`，本輪未撥號、花費 US$0，累計仍為 US$0.556209。追查原因：舊版 `prior-spend.mjs` 要求每份收據 `stage=finished` 且 `calls` 為 2 筆，而上一輪 49710422019 的收據停在 `stage=caller_check`、`calls=[]`、`run_micros=0`、`prior_micros=cumulative_micros=556209`（未撥號即因 `caller_check` 失敗退出），因此被判為 `budget_receipt_invalid`，連帶讓本輪的 `budget` 步驟本身也失敗。

- **`prior-spend.mjs` 零花費分支**：新增一條 fail-closed 分支，只在以下全部條件同時成立時，才把卡在撥號前的收據計為零花費——身分欄位（`sim_channel`/`run_id`/`candidate_sha`）與該筆 run 相符；`stage` 為 `synthesis` 或 `caller_check`（`run.mjs` 只在 `corpus()` 全部通過、進入 `calls` 階段後才建立任何通話，兩者都嚴格早於第一通撥號）；`calls` 是空陣列；`run_micros===0`；`prior_micros===cumulative_micros` 且等於當時依歷史累計算出的 `spent`。其餘一律維持原本需要完整 2 筆通話驗證的 fail-closed 路徑，包括 `calls` 非空、`stage` 為 `calls`／`budget_stop`／`authorization`，或金額缺漏、不一致、型別錯誤。沒有針對任何 run 編號或分支名稱的特例。
- `offline.mjs` 新增一組測試（正向：`stage` 為 `synthesis`／`caller_check` 各驗一次；反向：`calls` 非空、`run_micros` 非 0 或為 `null`、`cumulative_micros` 與 `prior_micros` 不一致、`prior_micros` 與歷史累計不符、`stage` 回到 `calls`／`budget_stop`／`authorization` 共 8 組），搭配既有一筆完整計費的 `paid` run 驗證跨筆的 `spent` 正確累加。以唯讀 `gh run list --workflow voice-full-booking-sim.yml` 與 `gh api .../jobs`（本卡真實 12 筆歷史）直接呼叫 `checkHistory(env)` 重現，確認回傳 556209（微美元），與上一輪收據的 `cumulative_micros` 一致；重現腳本與結果見機器證據。
- **`caller.py` affirm 短句 padding**：`render()` 的 `decision`（降速至 0.85、補前後 960/3200 位元組靜音）集合由 `("confirm", "reject")` 加入 `"affirm"`。上一輪 `ebc441d35` 只改了 `caller.mjs` 的 `affirm` 關鍵字（`/[沒没][錯错]/`，不再要求開頭「對/对」），但 Supervisor 指出「對，沒錯」僅約 0.77 秒，開頭字被切掉的根因（短句無首尾靜音緩衝）未處理，模型端 Gemini Live 實際聆聽時可能同樣漏收。本機以既有離線 venv（`/home/lupin/.cache/drts-voice-001/venv`，含該 venv 自帶的 `ffmpeg`／`imageio_ffmpeg` 二進位，本機系統未另外安裝 `ffmpeg`）重跑 `corpus()` 的 11 句自檢：`ALL PASSED`（`affirm` 連同其餘 10 項皆 `true`）。
- **合入 `origin/dev`**：已審查通過的 `VOICE-LOCATION-SELECT-GUIDANCE-20261216`（PR #4059，`0b770e1f9`）與 `VOICE-UNKNOWN-TOOL-REPLY-20261216`（PR #4063，`65a764ab4`）CI 通過後合併入 `dev`（另含較早的 `VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212` #3968 連線復原）；以一般合併提交（`027c01749`）併入，與本卡 `write_scopes` 無檔案衝突。
- **合入後兩項既有離線測試需要更新**：`#4063` 把 `packages/contracts/src/voice-agent-tools.ts` 的 `parseVoiceProviderToolCall` 改為對任何被拒絕的呼叫都回傳 `feedback`（未宣告的工具名得 `tool:"unknown"`/`UNKNOWN_TOOL`；已宣告工具但非物件 `args`，例如陣列，得 `INVALID_TOOL_ARGUMENTS`），取代舊版「未宣告工具名或非物件 `args` 一律不回覆（保持靜默）」的行為，`gemini-live-duplex-session.ts` 的 `receiveTools` 隨之對這兩種形狀也送出回覆並登記該次呼叫的 `id`。`offline.mjs` 原本假設這兩種形狀維持靜默、也不佔用 `id` 的兩項測試因此斷言失準（透過實際跑測量測到的精確數值修正，而非臆測）：
  - 「Gemini send failure and unknown input never imply corrective feedback」改名為「answers an unknown tool call once, and a later send failure never implies further corrective feedback」：第一通以未宣告工具名呼叫，在 `failSend` 設定之前即實際送出一次 `UNKNOWN_TOOL` 回覆（`normal.replies().length` 由期待 `0` 改為 `1`）；第二通在 `failSend=true` 之後嘗試送出合法工具名但畸形引數的回覆，`send()` 擲出例外使其從未進入 `sent`，`report.api.length` 仍為 `0`，其餘既有斷言（`rows.length`、`rows[0].tool==="unknown"`、`rows.every(...)`）不受影響。
  - 「Gemini unconsumed malformed envelopes cannot take a later reply or API observation」改名為「malformed envelopes answer once per ID, so a reused ID never takes a later reply or API observation」：原本以陣列 `args` 測試「非物件引數不佔用 `id`、之後可合法重用」，合入後陣列 `args` 同樣立即收到 `INVALID_TOOL_ARGUMENTS` 回覆並登記 `id`，導致後續兩次重用同一 `id`（即使換成合法完整引數）一律被判為重複而捨棄，從未觸及真正的 `resolve_location` 執行；更新 `normal.replies().length`（兩處皆為 `2`）、`report.api.length`（`0`）與 `rows` 的 `[sequence, response, api]` 斷言為實際觀測值。
  - 兩項測試改動純屬反映已合入 `dev` 的既有產品合約，未放寬任何假值、未新增或刪減場景，也未改動 `prior-spend.mjs`／`caller.py`／`caller.mjs`／`policy.mjs`。
- 回歸：`offline.mjs`＋`guard-probe.mjs` 46 過（含本輪新增 8 項、修正 2 項）、`handoff-probe.mjs` 2 過、`preflight.test.mjs`＋`budget-and-privacy.test.mjs` 19 過、vitest 4 檔 381 過，皆 0 fail、0 skip；`eslint`、`prettier --check`、`git diff --check`、YAML `yaml.safe_load` 解析退出碼均為 0。未在 VM 啟動任何服務、容器或 workflow_dispatch；讀取 run/jobs 歷史僅用 `gh run list`／`gh api .../jobs`（唯讀）。機器證據：`.local/voice-e2e-live-provider-001-dev-4/28e5f99b2/20261216T0615Z/`（`affirm-caller-render-repro.mjs`、`checkhistory-real-repro.mjs`、`checkhistory-real-result.txt`、五組回歸 log、`checksums.sha256`）。
- 待驗：新 SHA 推送後查 PR #4054 自動觸發的 `isolated-call` 新 run，核對 `budget` 步驟是否通過（`prior_micros=556209`，非 `skipped`／`budget_unverified`），以及 `caller.checks.affirm` 是否因加了 padding 而更穩定轉 `true`；之後兩通仍受 `VOICE-LOCATION-SELECT-GUIDANCE-20261216` 已合入的 search→select 指引影響，核對模型是否已能在 `search` 之後送出 `select` 並進入下一步。

### 候選 `c634bfb8c`：budget 與 affirm 皆已通過，兩通改卡在 `prepare_booking` 對已正確 `select` 的 location_ref 回 `RESOURCE_NOT_ACCESSIBLE`

候選 `c634bfb8cf58e6b2c3ec5cc4e7c966e768b0f4d8` 推送後，PR #4054 觸發 `isolated-call`（[run 49733750833，job 153205771884](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49733750833/job/153205771884)）。`budget` 步驟通過（`prior_micros=556209`，與上一輪累計一致）；`gcloud run jobs execute --wait` 本身回報執行失敗，`collect.py` 印出「Booking or refusal verification failed. See sanitized receipt.」後 exit 1（與先前各輪相同的「容器內業務驗證失敗才 exit 1」設計，非基礎設施崩潰或逾時——900s task-timeout 下僅耗時約 7分50秒）。下載 artifact `full-booking-49733750833-c634bfb8cf58e6b2c3ec5cc4e7c966e768b0f4d8/receipt.json`（sha256 `bfd7e88c570eeb590d605ad5658571866e78bb3974867d5ce1b785b127a3c0c5`）核對：

- B01（`call_id` 以 sha256 記錄，`stall_code=no_branch`，`elapsed_ms=9207`）：`diagnostics.tool_calls` 只有一筆，序號 2，模型一開口就直接呼叫 `prepare_booking`（未先呼叫 `resolve_location`），`pickup_location_ref`／`dropoff_location_ref` 兩欄位皆 `invalid_type`，得 `invalid_arguments`／`next=model_turn`；之後再無任何工具呼叫，`turns` 只停在 `request` 分支（189 frames）即结束。`counts` 全 0，`final_session.proposal`/`decision`/`receipt` 皆 `null`。`cost_micros=4605`。
- B01-reject（對照通話，`elapsed_ms=72432`）：`diagnostics.location_calls` 顯示 `resolve_location` 已能從 `search`（`candidates=1`）進到 `select`（`has_location_ref=true`、`resolution_state=operationally_validated`），pickup、dropoff 兩欄位皆完成——確認上一輪合入 `dev` 的 `VOICE-LOCATION-SELECT-GUIDANCE-20261216` 在 hosted 環境對真實 Gemini Live 模型確實生效，模型這次會送出 `select`。但接著 `diagnostics.tool_calls` 顯示模型呼叫 `prepare_booking` 三次（序號 133、136、183），每次 `accepted=true` 且配對的 `diagnostics.location_calls` 都顯示 `pickup_ref_selected=true`／`dropoff_ref_selected=true`；頂層 `api[]` 對應的三筆 `tool_execution` 卻全部是 `outcome=rejected`、`error_code=RESOURCE_NOT_ACCESSIBLE`（`call_id_sha256` 分別為 `e8ee9b96...`、`f05697bc...`、`6ac14d94...`）。之後無更多工具呼叫，`counts` 全 0，`final_session.proposal`/`decision`/`receipt` 仍為 `null`——通話從未到達覆誦／確認階段，不是「覆誦後否定」，不能計入拒絕通過。`cost_micros=110295`。
- 兩通費用：`run_micros=114900`，`cumulative_micros=671109`（US$0.671109／US$5 上限，尚餘約 US$4.33）。

定位（唯讀追蹤既有原始碼，未修改任何產品碼）：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts` 的 `handlePrepareBooking`（約 2939–3080 行）本身只會直接回 `LOCATION_AMBIGUOUS`（`findLocationByLocationRef` 查無結果時，約 2971–2980 行）或 `unavailable`／`OWNER_CHANGED`，從未自己回傳 `RESOURCE_NOT_ACCESSIBLE`。該錯誤碼唯一來源是所有 `prepare_*` 工具共用的 `savePreparedProposal`（1843–2057 行起）內部的 `conflict()` 輔助函式（1868–1874 行，訊息「Cannot bind the proposal to an unsubmitted action in this session.」），其呼叫點遍布 intent 身分比對（`matchesIntent`，1875 行）、proposal 欄位不符（1927–1940 行）、對話快照／session／generation 一致性（1983–2029 行）及既有 task／operation 識別碰撞（2042–2056 行）等多處。`handlePrepareBooking` 在 `args.task_ref` 缺省時，每次呼叫都會以 `newTaskSeed(context.trustedContext)`（2991–2998 行）重新算出 `taskRef`，而 `trustedContext` 內如 `inputEpoch`／`lastProcessedInputSequence`／`providerConnectionGeneration` 等欄位會隨對話輪次遞增，使同一通話內多次重試 `prepare_booking` 很可能每次都拿到不同的 `taskRef`／`operationRef`。這與本次觀察（3 次重試、每次 `location_ref` 均經診斷確認已正確 `select`、卻全數在 `conflict()` 的某個分支被拒）一致，但受限於本卡 write_scopes（僅 `tests/e2e/voice-audio/provider/full-booking/**` 與 workflow 檔）與本 VM 服務限制（無法起 apps/api＋PostgreSQL 做即時重現），未能進一步鎖定 `conflict()` 的確切觸發分支；完整判定需產品端另開工單並在可起服務的環境重現。

範圍判定：`resolve_location` 的 search→select 已確認修復生效，不再是本卡卡點；新卡點（`prepare_booking` 對已正確 `select` 的 location_ref 重試仍回 `RESOURCE_NOT_ACCESSIBLE`）屬 `voice-domain-tool-ports.ts` 的 `savePreparedProposal`／`handlePrepareBooking`，在本卡 `write_scopes` 之外。未修改任何產品碼、提示詞或工具定義；未放寬 `offline.mjs`／`collect.py` 既有斷言；未注入工具呼叫或補造 `select`／`prepare_booking` 結果。

機器證據：`.local/voice-e2e-live-provider-001-dev-4/c634bfb8c/20261216T0930Z/`（`receipt.json`、`result-summary.txt`、`job-153205771884-exit.log`）。CI run/job：[isolated-call run 49733750833，job 153205771884](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49733750833/job/153205771884)；CI 與 CI(integration trunk) 對同一 SHA 皆 `success`。

- 待驗：需要產品端（獨立工單，類比先前 `VOICE-LOCATION-SELECT-GUIDANCE-20261216`）判定 `savePreparedProposal`／`handlePrepareBooking` 在同一通話內對 `prepare_booking` 重試的 `taskRef`／`operationRef`／session-generation 一致性要求是否符合預期，並在可起服務的環境重現、修正；本卡在該修復合入前無法完成「同通建單並派單」的驗收項。本卡費用上限 US$5 尚餘約 US$4.33；每次 run 至多 4 通的上限本輪只用了同一 run 內既有的 2 通，不建議在此已知產品缺陷修復前再次付費重跑。

### 評估並新增 `pardon` 來電者分支：沒聽清楚，請再說一次（每通最多 2 次，超過才維持 `no_branch`）

候選 `c634bfb8c` 的 B01（[run 49733750833，job 153205771884](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49733750833/job/153205771884)）在 9207ms 就以 `stall_code=no_branch` 結束：模型第一句後立刻呼叫缺 `location_ref` 的 `prepare_booking`，收到 `invalid_arguments` 後說的下一句，`policy.mjs` 的 `answerQuestion` 既有欄位（`pickup`/`dropoff`/`route`/`party`/`timing`/`contact`）與 `confirmPhrasing`/請求重述等正則一個都比不上，`conversation.mjs` 第 119–120 行（`if (question != null && !next) throw Error(question.trim() ? "no_branch" : "asr_empty")`）隨即拋錯、`until()` 的 catch 記下 `stall_code` 後整通結束——真人來電者此時通常會說「沒聽清楚，麻煩再說一次」，而不是直接掛斷。

評估後判斷**應該加**：這只是在既有「來電者依辨識出的問句挑選腳本分支」機制中新增一個分支，不改提示詞、不注入工具呼叫、不放寬任何驗收斷言；真正無法辨識的問句在用完重試額度後仍會走回原本的 `no_branch`，不會把產品缺陷偽裝成通過。

- **新分支**：`policy.mjs` 的 `phrases` 新增 `pardon: "不好意思，我剛剛沒聽清楚，麻煩您再說一次。"`；`answerQuestion` 在既有欄位、`confirmPhrasing`（回讀式確認）、請求重述（`再說一次`等既有正則，比對的是模型問句而非來電者台詞，命名空間不同不衝突）皆比對失敗、且問句本身非空白（`q` 非空字串，避免吃掉原本的 `asr_empty` 判斷）時，若本通已使用的 `pardon` 次數小於新增的 `pardonLimit`（= 2）才回傳 `"pardon"`；達到上限後維持原本回傳 `null`，交由 `conversation.mjs` 既有邏輯判為 `no_branch`。未修改 `conversation.mjs`、`nextTurn` 既有的欄位比對與每分支累計 3 次即 `needs_input_loop`（`branch_limit`）上限邏輯。
- **關鍵詞不衝突**：`caller.mjs` 的 `keywords` 新增 `pardon: /[沒没][聽听][清清]楚/`，只比對「沒聽清楚／没听清楚」，逐字核對新台詞與既有 11 句台詞的字面內容，確認與 `request`（`叫.*計程車`）、`confirm`（`照這樣`）、`reject`（`不要|不用`）、`affirm`（`沒錯`）互不重疊；`offline.mjs` 新增雙向斷言（`intelligible("pardon", phrases[request|confirm|reject|affirm])` 與反向皆為 `false`）覆蓋這點。
- **PCMU 往返自檢**：`offline.mjs` 既有的「unrestricted recognition must identify the requested service…」以 `Object.entries(phrases)` 泛型迭代，新增 `pardon` 後自動從 11 句擴為 12 句，同一測試即核對新台詞的正向與負向辨識。真正的音訊往返（MeloTTS 合成 → mulaw 20ms 封包 → 解碼 → Vosk 辨識）無法在本機容器外用 CI 的 `/opt/asr/bin/python` 路徑執行，改用既有離線 venv（`/home/lupin/.cache/drts-voice-001/venv`，含 sherpa-onnx MeloTTS 與 vosk 小型中文模型，另有 venv 內建 `ffmpeg`／`imageio-ffmpeg` 供 mulaw 轉碼）直接呼叫 `caller.mjs` 的 `corpus()`（與 hosted 容器同一函式，只換 `python` 路徑），12 個分支（含新 `pardon`）的 `checks` 全為 `true`。驗證用腳本為本機暫存檔，核對通過後已刪除，未提交、未啟動任何常駐服務。
- **範圍邊界**：只動 `policy.mjs`／`caller.mjs`／`collect.py`（收據驗證允許清單同步加入 `pardon`，沿用既有 `Object.keys(phrases)` 動態關聯的其餘檔案不需改動）／`offline.mjs`，皆在本卡 `write_scopes` 內；未改動 `.github/workflows/voice-full-booking-sim.yml`。收據只記錄分支名稱（如既有設計），不記錄模型或來電者的原文。
- **已知限制**：這不會修復 c634bfb8c 記錄的任何產品缺陷（模型略過 `resolve_location` 直接呼叫 `prepare_booking`、或對已 `select` 的 `location_ref` 重試仍遭 `RESOURCE_NOT_ACCESSIBLE`）；只在模型的問句單純對不上既有腳本分類時，多給最多 2 次「請再說一次」的機會。是否真能讓某些原本 `no_branch` 的通話繼續，要等下一次真實 Gemini Live 撥測才能驗證，而本輪依指示不付費重跑（見下方待驗）。
- **回歸**：`offline.mjs`＋`guard-probe.mjs` 47 過（47 = 原 46 + 本輪新增 1 項 `answerQuestion` 單元測試；`pardon` 的雙向關鍵詞斷言與 nextTurn 分支覆蓋計入既有兩個測試案例內，未另計整數）、`handoff-probe.mjs` 2 過、`preflight`／`budget-and-privacy` 19 過、vitest 4 檔 381 過，皆 0 fail；`eslint`／`prettier --check`／`git diff --check` 均 0 問題。未啟動任何服務、容器或 workflow_dispatch。
- **提交但未推送**：本節改動僅做本機 commit，依指示暫不 push（push 會觸發 Cloud Run Job 的真實付費通話）；待產品卡 `VOICE-PREPARE-BOOKING-TASK-BINDING-20261216` 合入 `dev` 後，連同本節改動一併併入最新 `origin/dev`、重跑上述離線檢查，再一次性 push 並觸發新的 hosted run。
- 待驗：下一次真實撥測（待產品卡合入後）核對 B01／B01-reject 的 `diagnostics` 是否出現 `pardon` 分支、出現時是否確實讓通話繼續而非立即 `no_branch`；若模型從未問出本分類無法辨識的問句，`pardon` 分支預期不會被觸發，這本身不是失敗。

### 依 Supervisor 2026-12-17 02:38Z 指示合入 dev（含 #4070）、新增 README-only 推送零花費跳過

背景核對：上一輪候選 `39f44bd0d`（未含本節改動）推送後，`isolated-call` run [49765085017](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49765085017)（job 153309378079）的 `budget` 步驟通過（`prior_micros=671109`，與上一輪累計一致），但兩通皆以 `stall_code=no_branch` 結束、`run_micros=138108`、`cumulative_micros=809217`（US$0.809217／US$5，與本卡 Supervisor 記錄相符）：B01 只呼叫一次 `resolve_location`（`mode=search`、`field=pickup`、`candidates=1`、`has_location_ref=false`，序號 16，`turns` 只到「`branch=pickup`」這輪即结束，`diagnostics.codes`／`issues` 皆空陣列，無更多工具呼叫可供定位，不排除是模型在 search 後的下一句問到本分類無法辨識的問題，只是 39f44bd0d 尚未含上一節新增的 `pardon` 重試）；B01-reject 則走到 `resolve_location` search→select（pickup／dropoff 皆 `operationally_validated`）後，`prepare_booking` 仍重複 3 次收到 `error_code=RESOURCE_NOT_ACCESSIBLE`（`api[]` 的 `tool_execution` 逐筆可見），與 `c634bfb8c` 記錄的同一卡點一致——這是 `VOICE-PREPARE-BOOKING-TASK-BINDING-20261216`（`#4070`）合入 dev 之前的候選，預期在合入後的下一次撥測改觀。兩通皆未到覆誦／確認階段，`final_session.proposal`／`decision`／`receipt` 皆為 `null`，`counts` 全 0。收據已下載到本機暫存目錄核對後即刪除，未提交、未寫入任何逐字稿或音訊。

- `git merge origin/dev`（併入 8 筆新 commit，含 `#4070` `eb22694ea` 讓 `prepare_booking` 在 `task_ref` 缺省時不再對已 `select` 的 `location_ref` 回 `RESOURCE_NOT_ACCESSIBLE`；及先前合併產生的 `voice-booking` 工具 port 清理、`native-voice-route.ts` 改動等，皆與本卡 write_scopes 無關），合併提交 `d70f24a87`，無衝突；確認本卡既有 import（`offline.mjs`／`guard-probe.mjs`／`handoff-probe.mjs` 所引用的 `apps/api`／`apps/voice-media-worker` 相對路徑）合併後仍全部存在，無因上游刪檔而失效。
- 新增 `change-scope.mjs`：`.github/workflows/voice-full-booking-sim.yml` 既有 `paths` 過濾是用整個 PR diff（`base...head`）比對，不是這次 push 自己的變更範圍——若 PR 先前已有程式變更觸發過一次付費 run，之後單純補一個只改 README 的 synchronize push，仍會因 PR 全域 diff 仍含先前程式變更而再次整輪重跑，白白重花一次預算。新增 `Determine whether this push changes more than the README` 步驟（置於既有 `budget` 步驟之前），以 `gh api repos/<repo>/compare/<github.event.before>...<CANDIDATE_SHA>`（唯讀、不印出比對內容）取得這次 push 實際的檔案異動；只有 `action=synchronize`、`before` 是可用的 40 字 hex（非全零）、比對結果 `status=ahead` 且檔案集合恰好等於 `tests/e2e/voice-audio/provider/full-booking/README.md` 時才輸出 `needs_run=false`。`action` 非 `synchronize`（`opened`／`reopened` 等）、`before` 不可用、`status` 非 `ahead`（`behind`／`diverging`／`identical`，代表非祖先或無異動）、檔案集合含其他檔案、或 `gh api` 失敗，一律 fail open 為 `needs_run=true`，不猜測、不擴大跳過範圍。後續 `budget`／`docker/setup-buildx-action`／`google-github-actions/auth`／`setup-gcloud`／`Configure dev artifact registry`／`docker/build-push-action`／`Create a private one-task job...`／`Run both calls without retry` 皆加上 `if: steps.scope.outputs.needs_run == 'true'`；下游 `Collect only the structured receipt`／`upload-artifact`／`Remove this job` 沿用既有 `if: always() && steps.create.outcome == 'success'`，`create` 被跳過時三者自動一併跳過，不需改動。
- `prior-spend.mjs` 的 `hasNoSpendEvidence` 原本就只檢查 `Create a private one-task job from the image digest`／`Run both calls without retry` 兩個步驟的 `conclusion` 是否皆為 `skipped`，不限制造成跳過的原因；這次新增的 README-only 跳過只是讓這兩步變成 `skipped` 的另一條合法路徑，既有零花費判定不需修改即可辨識，未改動 `prior-spend.mjs`。
- `offline.mjs` 新增 3 組測試（共新增小計見下方回歸數字）：`needsIsolatedCall` 的正向（僅 `README.md` 一檔、`status=ahead`）與反向（含其他檔案、空陣列、`null` 檔案清單、`behind`／`diverging`／`identical`／`null` 比對結果）；`action` 非 `synchronize`（`opened`／`reopened`／缺省／空字串）與 `before` 不可用（全零、空字串、`undefined`、非 hex、長度不足、大寫）一律 fail open；`checkChangeScope` 只在 `action=synchronize` 且 `before`可用時才呼叫注入的比對函式，正確代入 `repository`／`before`／`head` 三個參數，且在不該比對時完全不呼叫（以丟例外的假比對函式驗證未被呼叫）。
- caller 自檢（含 `pardon` 片語）：`pardon` 分支已在上一節本機 commit 加入（本輪未再修改 `policy.mjs`／`caller.mjs`），這輪改用離線 venv（`/home/lupin/.cache/drts-voice-001/venv/bin/python3`，PATH 另加 venv 自帶的 `venv/bin/ffmpeg`／`imageio_ffmpeg` 供 `caller.py` 的 mulaw 轉碼子行程使用）直接呼叫 `caller.mjs` 的 `corpus()`（與 hosted 容器同一函式，只換 `python` 路徑與補 `ffmpeg` on PATH），12 個分支（含 `pardon`）的 `checks` 全為 `true`。驗證用腳本為本機暫存檔，核對通過後已刪除，未提交、未啟動任何常駐服務。
- 回歸：`offline.mjs`＋`guard-probe.mjs` 50 過（47 + 本輪新增 3 項）、`handoff-probe.mjs` 2 過、`preflight`／`budget-and-privacy` 19 過、vitest 4 檔 381 過，皆 0 fail、0 skip（含合入 dev 後重跑一次確認無回歸）；`eslint`／`prettier --check`（含 workflow YAML 與本輪新增的 `change-scope.mjs`／`offline.mjs`）／`git diff --check` 均 0 問題；YAML 經 `python3 -c "import yaml; yaml.safe_load(...)"` 解析成功。未在 VM 啟動任何服務、容器或 workflow_dispatch；讀取 run/jobs 歷史與下載收據僅用 `gh run download`／`gh api`（唯讀）。機器證據：`.local/voice-e2e-live-provider-001-dev-4/<CANDIDATE_SHA>/`（本輪新增）。
- 待驗：新 SHA 推送後由 PR #4054 的 `pull_request`／`synchronize` 事件觸發 `isolated-call`（本次改動本身含程式變更，不屬於 README-only，預期 `needs_run=true` 正常執行，不會被本輪新增的跳過邏輯誤跳）；核對 `budget` 步驟 `prior_micros=809217`（非 `skipped`／`budget_unverified`），以及 B01／B01-reject 兩通在 `#4070` 合入後，`prepare_booking` 是否不再對已正確 `select` 的 `location_ref` 回 `RESOURCE_NOT_ACCESSIBLE`；通過條件依本卡驗收：B01 同通需唯一建單、派單、司機任務與收據可讀回，B01-reject 需先到有效提案與覆誦後才由 caller 拒絕、零訂單。費用上限 US$5 尚餘約 US$4.19，本輪預期僅觸發一次 run（至多 2 通、每通 ≤4 分鐘）。

### C04 於 2026-12-21 接續 #4054 的兩通驗證

沿用 #4054 的 `4fc871a1e3c40bbefd21b188d0788f83d5dda277` 與同一個 PR 工作流程。
`e98fb4a0b` 合入 `dev` 的 `f9595c652b596f07038f9b508ab29362677fe6e9`，含 #4070（`eb22694ea`）及 #4080（`c8be4bc11`）。
以下核對對應 [C04 規格](https://github.com/ajoe734/drts-fleet-platform/blob/ba38f088d0754113bc508a45f8beb064e0925537/docs/03-runbooks/project-supervisor-continuation-20261220.md#c04)。

| 觸發情境                                                                                                                                | 原始依據與處理                                                                                                                                                                                                                                                                        | 驗證結果及界線                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [49765085017](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49765085017) 的 B01 提早結束                                  | `39f44bd0d` 的 pickup search 在序號 16 回一個候選，後續為 `model_turn`，來電端已送 request、pickup。依 `converse` 與 `stallCode`，`no_branch` 表示收到有內容但無匹配分支的問句。沒有保留逐字稿，無法斷定未匹配的用詞。拒絕案則有三次 prepare 被拒，均為 `RESOURCE_NOT_ACCESSIBLE`。   | 兩通均未到決策。沿用有限次 pardon 及 #4070，未增加等待時間。與 UI 的 429 分開判讀。                                                                                                                                                                                 |
| [49964927767 / 154008892142](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49964927767/job/154008892142) 兩通均缺確認來源 | `4fc871a1e` 已含 #4070。兩通都有成功的 prepare、present 及播放標記。B01 在第 3301 個回傳封包後送出 confirm，播放代次 89、序號 1。對照在第 3392 個封包後送出 reject，代次 67、序號 1。                                                                                                 | 各一條連線，最後決策請求皆為 `CONFIRMATION_SOURCE_AMBIGUOUS`，兩通最終 decision 皆為 null，七個副作用計數皆 0。兩案失敗，待 #4080 同版實測。                                                                                                                        |
| #4086 後舊轉真人探針無法執行                                                                                                            | `e98fb4a0b` 的 `handoff-probe.mjs` 缺 `withTransaction`，退出 1。V0151 已加寬 reason。`287d6756c` 改用正式 `VoiceSessionRepository`、`VoiceHandoffQueueRepository` 及服務，僅替代資料庫驅動與對話快照來源。                                                                           | 在寫入邊界模擬舊欄寬的 22001，核對原始原因、狀態更新、確認失效、同一交易 ROLLBACK 及釋放連線。兩項通過。此處未執行 PG。                                                                                                                                             |
| 正向建單後的 D1 比對會遺失覆誦證據                                                                                                      | `VoiceConfirmationService.markProposalReadbackCompleted` 寫入 `armedAtInputEpoch`，`readback.ts` 的 `verifyConfirmation` 從 presentation 取得期望值。`287d6756c` 的 `offered` 省略 presentation，帶 epoch 0 的正式讀回重現 `missing matching durable confirmation evidence`，退出 1。 | `ed3c3ddbf` 起，`capturePresentation` 在發話前從同一會話取得 epoch、播放 ID 和正式提案，與 worker 的來源一併傳入 `createdBooking`。離線只替代 PG 回傳列。正確資料通過確認檢查並在刻意缺少所有權時遭拒，錯誤 epoch、代次、序號、播放 ID 和語音來源均在確認檢查被拒。 |
| 來電者回答和模型決策的先後及歸屬                                                                                                        | `converse` 依收完的覆誦、ARI marker 和正式 armed 回應選擇分支。`ingressOptions` 在請求到達時核對已送出的有聲幀、會話及提案。正向須有 Gemini 隔離請求及單一可信來源。#4080 保留主連線拒絕路徑。                                                                                        | `382c36a4a` 的 `verdict` 核對實際 socket 與工具角色，並比對播放和建單的識別碼雜湊。記憶體 HTTP 邊界測試涵蓋提前到達但延後收到結果、回音、來源錯誤及拒絕。原文、語音來源值及提案內容均不寫入收據。                                                                   |

主工作區增量位於 `.local/voice-e2e-live-provider-001-dev-4/4fc871a1e/20261221T0036Z/`。
原件 `17077595268.zip` 7,966 bytes 的 SHA-256 為 `8c1ec6c7be75cec3568af7411aad2834688bbb97d884102da47e894ce68eab62`。
`receipt.json` 84,186 bytes 的 SHA-256 為 `2b3e53468f283c10bda2d7f64560a1b0dd6dd1078a51e29bd1719a2b25ebf538`。
見 `SHA256SUMS`、`history.json`、`reprice.log`。按原 `priorSpend` 重算第 1–15 次執行，最後一輪 US$0.315609，累計 US$1.124826，含 Geo，距 US$5 上限 US$3.875174。

Node 22.23.2，pnpm 10.33.0。命令、退出碼及結果見同目錄的 `*.cmd`、`checks.txt`、`*.log`。
舊版定位見 `baseline-handoff`、`repro-epoch.patch`、`repro-epoch.log`，修正後見 `pinned-epoch` 與 `decision`。
`382c36a4a` 的 `all-probes` 54 項、`all-preflight` 19 項、`all-regression` 6 檔 401 項皆通過，無略過。
`all-imports`、`all-type`、`all-lint`、`all-format`、`all-trailers` 均退出 0。
`corpus.log` 記錄同一版來電端 12 個分支的離線 PCMU 往返辨識。

**待驗項目**為新 PR head 的 hosted 收據、兩通用量、隔離庫清理和 Job 移除紀錄。
正向須讀回唯一的訂單、收據、派單工作、派單、指派、司機任務及已消耗確認。
拒絕須在播放後有實際拒絕決策及失效票據，七項計數全零。
兩通維持 `media_path=ari_loopback`。只有同 SHA 實測通過者可接回頁首列出的原卡、COMPOSE 及 86-RUN smoke 第 2、3 項。

### C04 接回 #4288 後的離線檢查

[第 16 次執行](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50703447576/job/156457410654) 的候選為 `07228799f`。兩通已選點、準備、播完並收到回答，但各只有主連線。B01 未見最後一次回答到達 API，B01-reject 收到 `CONFIRMATION_SOURCE_AMBIGUOUS`。兩張票據仍待回答，零訂單不構成拒絕通過。

在原 PR 上合併 `326152de3` 得 `119189fa0`。核對 `Containerfile`、`runtime.mjs` 的 `exercise` 及正式 `server.ts`，仍啟動同版 `apps/api/dist/main.js` 與 `apps/voice-media-worker/dist/server.js` 的 native 路由。#4235 移除的 fixture 對話入口未被引用。地圖隔離維持在 Geocoding HTTP 邊界。

- 舊探針擷取測試函式的 import 已改成多行。調整擷取後，沿用原 1,246 幀覆誦及 82、85 幀回答，三份 PCMU 雜湊和 #4288 相同。瞬送覆誦後立即回答時，confirm 第 56 幀、reject 第 19 幀未定，兩者皆未開隔離連線。此情境跳過 `capture().drained`，仍保留失敗結果。
- #4288 以實際送達時間區分 2 秒近距窗及全歷史窗。使用與該回歸相同的 20 ms 虛擬時鐘，或瞬送後依 `media.mjs` 的 `capture().drained` 播完 24,920 ms 再回答，confirm、reject 分別在索引 72、76 各開一次隔離連線。重播均未開線。僅用記憶體 Wire 與模擬的播放、API 邊界，未驗證真模型語意。
- `52825737b` 的 `observeVertex` 從 setup 計算 `diagnostics.connections_by_role`，未送工具亦可判別。收據的 `diagnostics.tool_calls[].decision` 僅取契約列舉或 `invalid`。工具呼叫、API 的 `status_code`、`outcome`、`error_code` 和資料庫的 `counts` 分別取證。沒有隔離工具結果時不得推定已作判斷。
- 原 `verdict` 允許主連線拒絕。本輪兩案都須一條對話及一條隔離連線、隔離判斷與來電者分支一致，並由成功的 `prepare_booking` 使用同通兩次正式 `select` 所得的正確欄位。負例涵蓋角色錯誤、相反決策、選點失敗、欄位互換與提前作答。原有 `createdBooking`、拒絕票據失效及七項計數檢查保留。

機器證據位於主工作區 `.local/voice-e2e-live-provider-001-dev-4/326152de3/20261221T1621Z/`。見 `inputs.txt`、`probe.patch`、`probe-burst.log`、`probe-final.log`、`drained.log`、`baseline.log`、`checks.txt` 及 `reprice.log`。核對舊 artifact 17077595268 和 17398266006 內的收據原件。第 1–16 次按實際用量及 Geo 重算累計 US$1.491102。新候選仍待同 SHA hosted 兩通、清理證據、CI 及 Gemini2 獨審。未取得結果前不計原卡、COMPOSE 或 86-RUN smoke 第 2、3 項通過。

### C04 第 17 次執行與播完後的隔離判斷

[原 run 50847171779，job 156934343658](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50847171779/job/156934343658) 的 PR #4054 版本為 `880757c543003ab2b4d35d6915cb7c5d844bed62`，含 #4070、#4080、#4288。兩通均為 `ari_loopback`。同版 API、雙向 RTP/WAV 摘要、PostgreSQL 16.16、PostGIS 3.7.0 及 149 個遷移已核對。兩通各一條主連線，均未開隔離連線，七個副作用計數均為零。兩案皆失敗，不計入上列整合與 smoke 驗收。

| 案例       | 正式路徑與結果                                                                                                                                              | 後續核對                                                                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| B01        | 兩次 prepare 都使用正確選點，未見 present。主連線序號 119、182 的提前確認都收到 `CONFIRMATION_NOT_ARMED`。第九輪後 `branch_limit`，無建單與派單。           | `nextTurn` 配合同一份歷史可重現第四次 pickup 或 affirm 被擋。未留原問句，無法判斷是哪一個。產品提示另見 `VOICE-NOT-ARMED-PRESENT-HINT-20261221`。 |
| B01-reject | prepare、present 和可聽覆誦已完成。代次 60、序號 1，第 2536 包後送出 85 幀 reject。沒有 respond，提案仍待確認，票據為 `awaiting_answer`，decision 為 null。 | 零訂單無法證明拒絕成功。缺少當次 worker 逐幀判斷，尚不能將線上結果唯一歸因於回音檢查。                                                            |

主工作區增量在 `.local/voice-e2e-live-provider-001-dev-4/880757c54/20261221T1651Z/`。原件 `17459053312.zip` SHA-256 為 `75c0c26c5b7c3eae6119da5c20aea48f186cff6d4b4c893d7c5950270a4bc869`，`receipt.json` 為 `e3a61b0cc8b0f6c50f707e5b0071c2d7fbcc9999ad45122eb8ff77b1f2ee1fd6`。見 `verify.log`、`job.json`、`runs.json`。Job 移除成功，沒有逐庫 DROP 回執。第 17 次用量估算為 US$0.318147，含 Geo 累計 US$1.809249。一般 CI 通過，查詢時 integration 仍在執行。通話沒有 API 429。

**產品重現**。從原 worktree 用 `bash "$e/wire.cmd"` 執行，其中 `e` 為上述增量的絕對路徑。這是記憶體 Wire 單元探針，替代外部模型、PBX 及 present 回覆，使用正式 Gemini Live 音訊解碼、NativeVoiceCallRoute 和 ConfirmationEchoReference。

- `wire.log` 與 `matrix.log` 退出 1。無先前對話時，1246 幀覆誦播完後，confirm、reject 各開一條隔離連線。透過主連線先播放一段 173 幀合成問句，保留末三秒，再播相同覆誦。回答分別在索引 43、42 未定，整段捨棄，兩者都未開線。重播控制均不開線。
- `matrix.cmd` 以記憶體 repository 配合正式 `VoiceDomainToolPorts.executeToolCall` 產生全文，經 `renderReadback` 得相同音訊。單獨加入播放中或播放後的模型音訊未重現。Gemini 的 `supportsInputTranscript` 為 false，傳入 `beginDialogueInput` 仍未呼叫。加入先前問句後，拒絕在實際時鐘及同程序負載下均於索引 42 捨棄。當次 hosted 覆誦區間最多 1238 包，探針為合成對照，沒有保存或還原當次錄音。
- `counter.cmd` 退出 0。原函式與加計數的記憶體副本回傳一致。在 `apps/voice-media-worker/src/media/confirmation-echo-reference.ts:803–812`，八幀視窗需預留 4,392,000，正反各僅剩 4,266,536、4,191,336，回傳 undefined。`server/native-voice-route.ts:590–599` 因此退休回答。請由產品 owner 補有對話歷史的正反回歸，保留回音、未定、預算和重播防護。

**本機診斷**。第 17 次執行後在 harness 新增 `diagnostics.readback`，不回填舊收據。以 worker 的 `confirmation_readback_completed` 起算，第一筆非 false 的語音幀及收音序號從 1 起算。記錄檢查結果、最大毫秒、隔離判斷、方法呼叫及例外、釋放次數與前十次相對毫秒，以及主連線的收發計數和關閉碼。Gemini 無選配 begin 方法時記 `begin_available=0`。通話後 IPC 缺失或格式錯誤記 null。原判準不變。

`7d13234bb` 的 `local-checks.txt`、`local-*.log` 記錄限時離線 58、19、469 項通過，型別、lint、格式、語法、匯入及 trailers 均通過。`observed.cmd` 核對 12 組開線、捨棄和語音幀結果與原版相同。`ipc.cmd` 以原始碼對應編譯模組路徑，僅測載入和 IPC。新診斷未在 hosted 執行，仍需 Supervisor 核定後才能推送。

### C04 第 18 次執行前的聲線對照

候選 `7b7d9adfc` 合入 #4290、#4292。沿用第 17 次的記憶體 Wire 探針，以 20 ms 步進，播完 1246 幀覆誦後再回答。正式通話的回音歷史只收系統送出的音訊。下列 `prior`、`pickup` 則刻意用 `caller.py` 產生與來電者相同聲線的歷史。

- **同聲線的兩組拒絕回答仍遭捨棄。** `prior`（173 幀）接 `reject` 在索引 49 判定未定，`pickup`（155 幀）接 `reject` 在索引 47 判定未定。兩組都沒有開啟隔離連線，不能算完成拒絕。兩組 `confirm` 都在索引 72 開啟一次。
- 換用不同聲線 `cmn+f3`（280 幀），`confirm` 和 `reject` 分別在索引 72 和 76 開啟一次隔離連線。無歷史、尾段、`prior`、`pickup` 和不同聲線這五組重播都沒有開線。
- 探針索引從 0 起算。`observed.log` 中上述兩組未定分別對應從 1 起算的第 18、16 個有聲幀及第 50、48 個收音封包。這些數字只描述離線對照，兩通實測另查各自收據的 `diagnostics.readback`。

主工作區證據在 `.local/voice-e2e-live-provider-001-dev-4/694509793/20261221T1807Z/`。原 `wire.cmd` 與擴充的 `compare.cmd` 均退出 1，詳見 `original.log`、`wire.log`。15 組觀測前後行為一致，見 `observed.log`、`identity.log`。同版離線 58、19、475、14 項測試及型別、lint、格式檢查通過，見 `local-checks.txt`。

### C04 第 18 次執行結果

[PR #4054 的 run 50866879350，job 157003199382](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50866879350/job/157003199382) 測試的是 `7b7d9adfcff9ea150cf3a5af7351c287a0a2da37`。**兩案均失敗**。兩通都有不同的合成 Call-ID 及 session，SIP INVITE、BYE 都回 200，雙向 RTP/WAV 雜湊齊全。正式 API 版本相符，隔離庫為 PostgreSQL 16.16、PostGIS 3.7.0，149 個遷移。兩通均使用 `ari_loopback` 及 Vertex `gemini-live-2.5-flash-native-audio`（`v1beta1`），各一條主連線、零條隔離確認連線。通話 API 沒有 429。

- **B01** 用兩個已驗證的選點完成 `prepare_booking`。主連線序號 338 呼叫 `present_confirmation` 成功，覆誦完成回報 201。代次 108、序號 1、標記 1。依 `conversation.mjs` 的播放及提案核對，第 4954 個回傳包後送出 82 幀 confirm。收音共 5208 包。覆誦回報後，主連線序號 455 的 `respond_to_confirmation` 要求 confirm，API 回 201，業務結果為 `rejected / CONFIRMATION_SOURCE_AMBIGUOUS`。提案仍為 `awaiting_confirmation`，票據仍為 `awaiting_answer`。沒有完成隔離確認、建單或派單。
- **B01 的觀測缺口**。通話耗時 210070 ms，停在 `confirm_and_dispatch`。`diagnostics.readback=null`，無法取得逐幀檢查、首個非 false 有聲幀及收音序號、隔離判斷、請求、釋放或主線事件計數。`runtime.mjs` 的 `exercise` 在 210000 ms 設有中止及終止 worker 的計時器，`collectReadback` 在 `dial` 結束後才取 IPC 統計。收據無法確認缺失原因。多出的 254 包以回答開始前的收音量為基準，無法據此證明主線在回答播完後的活動，也無法判定回音檢查結果。`voice-confirmation.service.ts` 兩處可回傳該錯誤，缺少來源與證據驗證失敗無法再細分。
- **B01-reject** 在四次選點請求收到 `ORDER_VERSION_CHANGED` 後，最終以驗證過的兩點完成 `prepare_booking`。第六輪後停在 `model_response / branch_limit`，未呼叫 `present_confirmation`，未覆誦、未送出 reject、未呼叫 `respond_to_confirmation`。最終 session 無提案，確認狀態為 `absent`。觀測器的完成、收音、有聲幀、各種檢查結果、隔離判斷、請求、釋放、覆誦後主線事件計數皆為零，兩個首幀欄位皆為 null。
- **分支重現**。六輪依序為 `request / route / affirm / affirm / pickup / affirm`。尚未達十輪上限，只有 affirm 達三次。將此歷史與合成問句交給 `policy.mjs` 的 `nextTurn`，第三次 affirm 允許，第四次觸發 `needs_input_loop`，由 `conversation.mjs` 的 `stallCode` 歸為 `branch_limit`。同一歷史仍允許 pickup。此對照沒有還原當次問句。

兩通的資料庫讀回均為 `decision=null`，`consumed`、`receipts`、`orders`、`dispatch`、`jobs`、`assignments`、`tasks` 各為 0。拒絕案沒有有效提案覆誦後的拒絕與票據失效證據。原卡、COMPOSE 及 86-RUN smoke 第 2、3 項均未通過本次驗收，沒有真 PBX 證據。

主工作區增量在 `.local/voice-e2e-live-provider-001-dev-4/7b7d9adfc/20261221T1834Z/`。原件 `17467447129.zip` SHA-256 為 `f66d5f969235d152e8afb2ec31fb7c31092b2d2edd7b194c47fb5064cfcd4495`，`receipt.json` 為 `5871d75519942b88a1e0396be0cdd8d8e3d7fd85723c20632e485c5abe31ee5d`。從工作樹執行 `timeout 55s bash "$e/verify.cmd"`（`e` 為該目錄絕對路徑）退出 0，核對兩個失敗結果、分支對照與歷史原件，詳見 `verify.log`。依 `callCost` 重算 27、25 筆用量樣本，分別 US$0.321045、US$0.380304，Geo 均為零。本次 US$0.701349，累計 US$2.510598，上限 US$5。

`jobs.json` 記錄執行與收集步驟失敗。`collect.py` 在檢查通過條件前已寫出收據，上傳及 `Remove this job` 成功。`withVoiceAudioDatabase` 及 `entry.sh` 有清理流程，沒有逐庫 DROP 或 PostgreSQL 停止成功的獨立回執。一般 CI 50866879113 成功，整合 CI 50866879242 查詢時仍在執行。

### C04 第 18 次逾時後的離線診斷

依 Supervisor 2026-12-21 19:06 UTC 指示，沿 #4054 的 `601fd472fa74ac903e1164136bf2a1aa2a59a10a` 修改 harness。實作至 `ffa4b5ddc5eb2cafd8c7ebee103a709a5c4a1da9`。以下只驗證觀測方式，無法補回第 18 次已遺失的事件。

**如何讀收據**

- `diagnostics.readback_final=1` 代表父行程收到了通話結束後請求的有效回覆。值為 0 時，`diagnostics.readback` 是中斷前最後一份通過固定欄位檢查的快照，尚無有效快照才為 null。`snapshot_ms` 表示取樣時間。強制中止前尚未送達的變化無法保證留存。
- 以父行程啟動媒體子行程前的 Linux 單調時鐘為零點，跨行程只報相對毫秒。`readback.playback_ms` 取首次播放邊界及 API 確認後的完成事件，`diagnostics.answer_start_ms` 取綁定回答音檔首包呼叫 RTP send 返回的時刻，`readback.respond_ms` 取覆誦完成後任一 Vertex 連線首次收到 `respond_to_confirmation` 的時刻，包括後來被拒絕的要求。缺值為 null。收聽端排空與決策來源仍依既有判準。舊欄位 `disposal_ms` 保留從首次覆誦完成起算的語意。
- `created`、`cleared` 只計實際的 `completedReadback` 建立與清除。`capacity_stops` 計主線因保留空間不足而取消回應的次數。`changes` 留最近 20 筆，每筆只含 `ms`、`code`、`frames`、`provider_frames`。前者幀數為 PBX 已確認傳送且進入 `recordFollowUp` 的累積樣本數除以 160 取整，後者為持有覆誦期間主線送到路由的音訊區塊數，包含未送到 PBX 的區塊。分段不足一幀的樣本會跨區塊累計。
- 代碼 0 為建立，6 為超量停送。清除代碼 1 至 5 依序為後續語音超量、輸出世代變更、擁有者或連線變更、傳輸結果未知、其他。`clear_reasons` 按此順序累計。舊版只在同一參考曾接受後續語音，接著拒絕有效區塊時判定超量。首塊即拒絕無法排除參考不可聽，歸其他。#4294 直接觀察 `reserveFollowUp` 回報的 full，並以 `stoppedForCapacity` 及實際取消區別停送和清除。

**修復與比對**

| 觸發情境           | 實作與離線證據                                                                                                                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 計時器先終止子行程 | `runtime.mjs` 啟動時即用 `watchReadback` 保留快照。`loss.mjs` 以真子行程送達統計再中止。原版三例皆 null，退出 1。修後逾時、SIGTERM、SIGKILL 都保留完成次數 1，終場旗標 0，退出 0。                                                                                                            |
| IPC 背壓或壞資料   | `readback-ipc.mjs` 在完成、狀態改變及每秒取樣。用 setImmediate 延後序列化，同時最多一筆寫入，合併待送更新。`offline.mjs` 用真子行程驗證週期更新、中止及正常終場，另以受控通道驗證背壓、例外與畸形資料不覆寫快照。                                                                             |
| 兩版路由判因與時序 | `readback-observation.mjs` 觀察正式路由、Gemini 及回音參考。記憶體 socket、播放、工具回覆及 PBX 替身下，七組開關診斷前後同步順序與回傳一致。舊版超量記 0、1，#4294 記 0、6、1，保留原釋放函式。另驗證 `media.mjs` 的首包回呼及 `provider-trace.mjs` 在非同步解析前取樣。                      |
| 長覆誦及舊失敗     | `compare.cmd` 在本版及記憶體載入 #4294 的 `f6b516fef09535f69574e14436321b3a64fc41af` 兩個變更模組，各比對 15 組輸出與六種正式方法的回傳。開關診斷前後一致，兩版原始探針仍各退出 1。同聲線 prior、pickup 接 reject 均未開隔離線，不同聲線正反各一次，重播五組皆零。比對退出 0 僅表示行為一致。 |

主工作區增量在 `.local/voice-e2e-live-provider-001-dev-4/601fd472f/20261221T1906Z/`。見 `before.log`、`compare.log`、`overlay.mjs`、`checks.cmd`、`final-checks.txt`、`final-*.log`、`result.txt` 與 `SHA256SUMS`。限時離線檢查不啟動服務。產品碼、提示詞、工具目錄、分支與每通上限、驗收條件及 workflow 維持原版。未推送，未執行新 hosted 通話，費用不變。待 Supervisor 指示同步已合併的 #4294 後，重驗再決定是否推送。B01 建單與派單、B01-reject 有效拒絕、同候選 CI 及獨立審查仍待驗，原卡、COMPOSE 與 86-RUN smoke 第 2、3 項保持未過。

### PR #4054 合併 #4294 後的通話上限與離線驗證

自 `4a4d068083861fc4ea977044151585f8f9400520` 合併 `fba311912a2c43e13bf8e09bdd71cbfcb4d32d6b`。第 18 次 B01 到時中止，拒絕案在 prepare 後已用 380,304 micros。依 Supervisor 核准調整 `policy.mjs`，保留判準、來電分支、工具、提示詞、每通 10 回合和原預算閘。主工作區增量在 `.local/voice-e2e-live-provider-001-dev-4/4a4d06808/20261221T1954Z/`。

- `resources.cmd` 的兩個新增案例在原上限退出 1，調整後退出 0。正式 `observeVertex` 在記憶體主線累計 599,997 micros 時繼續，隔離線再加 3 即停止。`cost.mjs` 以 `callCost` 重算 14 份收據的 293 筆用量，含 Geo 累計 US$2.510598。單筆最高 29,283 micros，150,000 的餘裕可涵蓋五筆歷史峰值，未來用量仍可能不同。GitHub run 50871366696（序號 19）只有 README 變動，建 Job 和執行都跳過。`history.mjs` 依正式 `priorSpend` 核對至該筆。
- Job 的 900 秒扣除兩通各 235 秒後有 430 秒。第 18 次 [執行記錄](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50866879350/job/157003199382) 從資源配置完成至執行結束約 703 秒，含啟動及清理，減去通話 363.96 秒約餘 339 秒。用相同額外耗時估計兩通用滿需約 809 秒，仍有約 91 秒。這是實測推估，啟動或清理變慢仍可能逾時。
- `followup.cmd`、`overlap.cmd` 各 16/16 只開一次隔離判斷。`question.cmd` 兩組各聽到三次 12 秒回覆，覆誦皆已作廢。`projection.cmd` 以記憶體傳輸、工具回覆與播放替身核對正式路由。主線兩份回覆均無摘要全文，分別指示立即呼叫 present_confirmation 和靜待來電者回答，播放端仍有兩份摘要。
- `compare.cmd` 和 `verify-matrix.mjs` 的 15 組開關診斷結果一致。不同聲線 confirm、reject 各開一次，五組重播均為零。原探針退出 1，同聲線 prior、pickup 接 reject 仍未開啟，依核准保留兩項失敗。真子行程逾時及 SIGKILL 後仍有 `completed=1`、`readback_final=0`。限時離線命令及結果見 `checks.cmd`、`final-checks.txt` 及 `result.txt`。以上不計入 hosted 通話、PG、派單或 smoke 驗收。

### C04 第 19 次收據與第 20 次準備

[第 19 次付費執行](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50886658598) 是 GitHub 序號 20，受測 `7312aed6c300a864dda5b02d6d1a8263ad03043b`。B01 送出 pickup 後仍只收到 126 包，第二筆用量 918 入、0 出，停在 `model_no_audio`。B01-reject 選點、準備提案、覆誦成功，第 1,890 包後送出拒絕音訊。完成事件 43,836 ms，回答首包 69,039 ms，差 25,203 ms。回音檢查 48 次 false、1 次 undefined。主線曾提出 confirm，未觀察到對應 API 決定。兩通皆無隔離連線，決定為 null，consumed、receipts、orders、dispatch、jobs、assignments、tasks 皆零。拒絕票據仍在等待回答。無法由這份收據確認上述時間差是失敗的唯一原因。含 Geo 計 96,948 micros，累計 2,607,546 micros。

合併 dev 至 `5bd8782a4`，包含 #4293、#4295、#4296、#4309。以下檢查都在記憶體或離線檔案完成。工作區增量在 `.local/voice-e2e-live-provider-001-dev-4/7312aed6c/20261222T0234Z/`，原通話收據及 ZIP 在同層 `20261221T2018Z/`。

| 觸發情境                           | 本輪修正與驗證                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 舊版 25 秒音訊在 STOP 當下就回標記 | `before.mjs` 載入舊版純協定核心，斷言失敗。從 `ffa8af319` 起，`media.mjs` 於 INVITE 前關閉共用橋接器的同步回傳，保留 SIP、上行 RTP 與 ARI。下行改用獨立回環 UDP socket 送到 UA 的 SDP 埠，UA 核對來源埠及封包。每次只放行一包，依 UA 收到的 PCMU 樣本數計播放時間。只有同一則 WS 訊息的所有分包播完，`playback.mjs` 才呼叫一次 `drainExternalPlaybackFrame`。FLUSH 和關閉會取消未送分包，已送出的舊包不能推進新標記。                                                                                                            |
| 播放進度和來電端分支               | `conversation.mjs` 同時檢查待播、在途、收包數和播放時間。保留提案、實際覆誦位元組、API 確認及回答來源檢查。`offline.mjs` 在真協定核心上以記憶體替代 UDP 與 WS 對端，首包延遲 26 秒仍無標記，隨後 1,250 包播完才收到第一個標記，下一段 80 樣本另需 10 ms。另驗清空、重複封包及斷線。見 `focused.log`。`diagnostics.playout` 記錄送包數、播完與取消的訊息數、標記數、第一個標記的相對毫秒及收包數。多標記時第一個標記不一定對應最終提案。                                                                                          |
| 空回合與丟棄回答                   | `7fb97f027` 的 `provider-trace.mjs` 在主線 socket 送出成功後辨認固定訊息。只將數字寫入 `diagnostics.readback.empty_turn_nudges`、`confirmation_reasks`、`confirmation_retry_limits`。提醒可早於首次覆誦，計數不代表已聽到語音或已回答。舊欄位缺失見 `red.log`。正式 Gemini session 配記憶體傳輸，驗證 3 秒前後、成功與失敗傳送及隔離線排除。                                                                                                                                                                                     |
| GitHub 第 2 次原件已無法下載       | 原件 SHA256 `bd92d74cc6628dee9092fe88ba84c4abd02099dc592c3cb398512a7a0468eace`。兩案停在 api_boot，零連線、零 Geo。[第 3 次](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49450363819) 的 `b489f69a8` 已按原件計入前期費用。`fdb182afc` 僅在原 PR 分支、GitHub 序號 21 缺第 2 次時，核對原 run、SHA、job、失敗與上傳步驟，要求第 3 次收據符合固定 SHA256 與前期零費用。其餘照常逐筆計價，累計必須精確等於 2,607,546，再加 1,500,000 仍須不超過 4,500,000。見 `history-before.log`、`history.mjs`、`history.log`。 |

完整檢查以 `checks.cmd final` 和 `final-checks.txt` 對照受測 SHA。每通仍限 235 秒，兩通各自驗收。只計 `ari_loopback`，待同版 hosted 收據、CI 與獨立審查。原卡、COMPOSE 與 86-RUN smoke 第 2、3 項尚未取得通過證據。

### C04 第 20 次收據與第 21 次準備（US$8 上限）

[第 20 次付費執行](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50956886303)（GitHub 序號 21）受測 `bbc92cd8c61131c1abff88b9d84bca4b520407c3`。B01 選點、`prepare_booking` 均成功後，主連線在 57.6 到 73.3 秒間連續 20 次呼叫 `present_confirmation`；worker 每次都中止正在播的覆誦並重播，覆誦從未播完，終場 `readback_playing`，無決策、七項 DB 全零。同一提案重呼不斷重播並持續累積 token，單通花費 US$0.615141，觸發本卡 `authorizeBudget` 停損，拒絕案未跑。收據：`run_id=50956886303`、`candidate_sha=bbc92cd8c6...`、`stage=budget_stop`、`prior_micros=2,607,546`、`run_micros=615,141`、`cumulative_micros=3,222,687`。原件與雜湊見主工作區 `.local/voice-e2e-live-provider-001-dev-4/7312aed6c/20261222T0258Z/`（`receipt.json`、`17505580854.zip`、`SHA256SUMS`）。

產品定位另開 `VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222`（覆誦播放中同提案重呼 `present_confirmation` 不應中止重播）與 `VOICE-CONFIRM-MODEL-MISBEHAVIOUR-SWEEP-20261222`（離線一次測完確認流程已知的 AI 異常行為），兩者皆已合入 `origin/dev`（`#4311`、`#4312`）並經本卡合併（`2696cdc5c`）。

使用者 2026-12-22 決定：第 21 次兩通（B01 與 B01-reject）都跑，本卡總上限由 US$5 提高到 US$8（累計已用 US$3.222687，兩通授權後上限尚餘約 US$2.78）。依指示完成以下離線修改：

- `policy.mjs` 新增本卡專屬 `TASK_MAX_BUDGET_USD=8.0`，取代原本 import 共用 `MAX_DISPATCH_BUDGET_USD`（`tools/voice-d2-live-provider/budget-and-privacy.mjs` 維持 US$5 不變，供其他 harness 使用）。門檻公式（已用 + 通數 × `callLimitMicros` ≤ 上限 − 500,000）未改。
- `prior-spend.mjs` 的 `authorizedRun` 判準由 `number===21` 改為 `number===22`（第 21 次收據已確認，下一次待執行是 GitHub 序號 22、本卡第 21 次付費執行）。新增 `verifiedBudgetStop()`，以 sha256 釘住第 21 次(序號21)收據的逐位元組內容（連同 `run_id`、`candidate_sha`、`stage=budget_stop`、單通 B01 `budget_stop=true`、`prior_micros`/`cumulative_micros`），作為該筆歷史唯一可信證據，因為既有逐通迴圈一律拒絕 `budget_stop=true` 的通話。累計上限斷言由 2,607,546 改為 3,222,687。
- `offline.mjs` 新增「the raised US$8 task cap authorizes run 22...」直接核對 US$3.222687 已用時兩通可放行、超過時（6,000,001）拒絕；既有「budget covers failures across runs...」邊界值隨新上限由 3,000,000/3,000,001 改為 6,000,000/6,000,001；「the real voice-full-booking-sim history...」延伸納入第 21 次真實身分，另新增一項「外觀欄位相符但非逐位元組相同」的 lookalike 收據驗證 sha256 釘選確實拒絕。

本機於 Node 22.23.2 執行：`offline.mjs`＋`guard-probe.mjs` 70 過、`handoff-probe.mjs` 2 過、`preflight`/`budget-and-privacy` 19 過、vitest 4 檔 381 過，皆 0 fail；`eslint`、`prettier --check`、`git diff --check`、workflow YAML 解析均退出 0。未改動 `.github/workflows/voice-full-booking-sim.yml`（既有分支守門與 README-only 排除無需變動）。未在 VM 啟動任何服務、容器或 workflow_dispatch。機器證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/9b121cfa6/20261222T0832Z/`，見 `result.txt`、`offline-guard.log`、`handoff-probe.log`、`preflight-budget.log`、`vitest.log`、`eslint.log`、`prettier.log`、`diffcheck.log`、`yaml.log`、`checks.cmd` 與 `SHA256SUMS`。

### C04 候選 `c1f6ae1aa` 第 22 次付費執行（GitHub run 51017955639，序號 23）結果：兩通皆未過

[這次執行](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51017955639/job/157510412832) 受測 `c1f6ae1aa3fee0907a7845fe73e2c77896b221a9`。預算、建置、GCP 認證、建 Job 皆成功；`Run both calls without retry` 本身以 `gcloud run jobs execute ... --wait` 回報 `ERROR: (gcloud.run.jobs.execute) The execution failed.`、退出碼 1，`Collect only the structured receipt` 讀到頂層 `passed=false` 後印出「Booking or refusal verification failed. See sanitized receipt.」同樣退出 1；artifact 仍照既有「even on failure」路徑上傳。頂層 `prior_micros=3,222,687`、`run_micros=160,842`、`cumulative_micros=3,383,529`（US$3.383529／US$8，尚餘約 US$4.62）。原件與雜湊見主工作區 `.local/voice-e2e-live-provider-001-dev-4/c1f6ae1aa/20261222T0930Z/`（`artifacts.json`、`17531240895.zip`、`extracted/receipt.json`、`failed-steps.log`）。

逐通讀回（`counts` 七項全零，`passed=false`，兩通皆未建立 `confirmation` 角色連線——respond_to_confirmation 從未在任一 socket 執行，`decision` 皆為 `null`）：

| 項目                                                         | B01（call 0，call_id `bf27b04d-...`）  | B01-reject（call 1，call_id `e9c583e9-...`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stage` / `stall_code`                                       | `model_response` / `model_no_audio`    | `readback`（無 `stall_code`，見下方定位）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `connections` / `connections_by_role`                        | 1 / `{dialogue:1, confirmation:0}`     | 1 / `{dialogue:1, confirmation:0}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tools`（實際工具呼叫序列）                                  | 空陣列                                 | `prepare_booking`→`resolve_location`×5（含 3 次 `search`、3 次 `select`，寬容重疊）→`prepare_booking`×2→`present_confirmation`×2                                                                                                                                                                                                                                                                                                                                                                                                        |
| `location_calls` 摘要                                        | 無（本通從未呼叫工具）                 | `prepare_booking` 最終 `succeeded:true`、`pickup_ref_selected:true`、`dropoff_ref_selected:true`                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `present_confirmation` 呼叫次數                              | 0（本通從未到達）                      | 2 次（`atMs` 69720、70181，相隔 461 ms）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 其中忙碌回覆（`CONFIRMATION_READBACK_BUSY_INSTRUCTION`）次數 | 不適用                                 | **未知**——理由：`runtime.mjs` 的 `providerDiagnostics`／`projectLocationDiagnostics` 只記錄 `accepted`／`response`（僅 `ok`/`invalid_arguments`/`other` 等結構分類）／`next`／欄位形狀的雜湊化摘要，不保留回覆逐字文字，無法比對 `apps/voice-media-worker/src/server/native-voice-route.ts:320-321` 的固定句「確認摘要正在播放或已播放...」。兩次呼叫相隔僅 461 ms，結構上與同檔 `presentConfirmationGate`（1618-1651 行，`armedConfirmationProposalRef === proposalRef` 觸發忙碌回覆）吻合，但本收據無法證實，依指示不得推測，記為未知 |
| 覆誦播放完成標記次數                                         | 0（`playout.markers=0`，從未進入覆誦） | 1（`playout.first_marker_ms=96396`，即 arm 後約 26.7 秒收到第一個也是唯一一個標記）                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 覆誦是否播完                                                 | 不適用                                 | **未知**——最後一次 `final_session.confirmation` 快照仍是 `readback_playing`（非 `awaiting_answer` 或其後狀態），通話在標記後約 27.7 秒（`elapsed_ms=124130`）即以 `bye=200` 結束；`media.mjs:248-258` 顯示 BYE 一律在 `dialogue()`（即 `converse()`）resolve 或 reject 後於 `finally` 送出，不代表通話正常走完，只代表收據未能在結束前觀察到覆誦完成或來電者已回答的快照                                                                                                                                                                |

定位：

- B01（call 0）在 `conversation.mjs:24-35` 的 `stallCode()` 判定為 `model_no_audio`（`completed` 無增量且 `packets=0`）：模型送出路線問題（`turns` 第 2 輪 `branch:"route"`）後，60 秒內未再送任何音訊或工具呼叫，`live.completed`、`rx.count` 均未前進，於 `converse()` 第一個 `until()`（66-140 行）逾時。整通 0 tool_calls，是模型本身在對話中段靜默，不是工具/API 層失敗；相同徵狀屬 `VOICE-CONFIRM-MODEL-MISBEHAVIOUR-SWEEP-20261222` 涵蓋的既知 Gemini Live 異常行為類別，本卡 write_scopes 不含模型提示詞或 voice-media-worker 重試邏輯。
- B01-reject（call 1）走完 `resolve_location`（search→select）與 `prepare_booking`（`pickup_ref_selected`/`dropoff_ref_selected` 皆 true）後，於 69,720 ms 第一次 `present_confirmation` 被接受（`accepted:true`、`api:"observed"`），461 ms 後第二次 `present_confirmation` 也顯示 `accepted:true` 但 `api:"not_observed"`；此後 `connections_by_role.confirmation` 全程為 0，意即第二個（隔離）Vertex 連線從未建立，`respond_to_confirmation` 未在任一 socket 被觀察到。`conversation.mjs` 的主迴圈（60-181 行）在 `confirmation_state==="readback_playing"` 時不會把 `question` 指派給任何分支（70-71 行只設 `report.stage`，93-140 行的兩個分支條件 `confirmation_state==="absent"` 與 `==="awaiting_answer"` 皆不成立），因此 `nextTurn()` 收到的 `question` 恆為 `undefined`；通話最終以外部 `signal`／ARI 側結束（無 `stall_code`，因為擲出時 `report.stage` 已是 `"readback"` 而非 `conversation.mjs:144` 要求的 `"model_response"`），而非本迴圈自己判定逾時或分支耗盡。**未能確認**的是：(a) 該通話是被 ARI/provider 端主動掛斷、還是 Cloud Run Job 整體執行失敗所致的子行程中止；(b) 覆誦音訊在掛斷當下是否已經播完。嘗試以本機已認證的 `gcloud logging read` 讀取該次 Cloud Run Job 執行（`voice-booking-51017955639-44pj9`，us-central1，`drts-dev-devcc-20260825`）的 Cloud Logging 紀錄佐證，但本機 `gcloud` 工作階段需要重新互動式登入（`Reauthentication failed. cannot prompt during non-interactive execution.`），依指示不嘗試互動登入或變更認證，故此節僅能依本收據既有欄位定位，無法取得 worker 行程自己的主控台輸出。

未改動任何產品碼、提示詞、工具 schema 或 `apps/voice-media-worker`／`apps/api`；未放寬任何既有斷言；未注入工具呼叫；未啟動本 VM 上的任何服務。本次僅新增此 README 小節（README-only diff，不觸發新 CI 或新付費通話）。待 Supervisor／Codex／Claude 協調後續：B01 的模型靜默與 B01-reject 的「隔離確認連線從未建立、覆誦完成與掛斷原因不可由收據確認」兩項，是否已由既存依賴工單涵蓋、是否需要新開 Cloud Logging 可讀性或 worker 端追蹤的產品/harness 工單，均超出本卡 write_scopes 判斷範圍，一併附證據回報。

待驗：本次推送已獲使用者同意、僅此一次，觸發第 21 次付費執行（GitHub 序號 22）；結果出來後讀收據，兩通各自結果、七項 DB 計數、費用與累計、`present_confirmation` 呼叫次數（含收到 `CONFIRMATION_READBACK_BUSY_INSTRUCTION` 忙碌回覆的次數與相對覆誦開始的時間分布）、覆誦是否播完及播放完成標記次數，皆以 blocker 回報 Supervisor，已證實與未證實分列。之後再推送任何非 README 變更需使用者重新同意。原卡、COMPOSE 與 86-RUN smoke 第 2、3 項仍未取得通過證據。

### C04 忙碌回覆與覆誦時間的收據欄位（離線完成，尚無付費執行）

上節兩個「未知」是收據沒有欄位所致。本次只改觀測，不改產品碼，也不回填第 22 次付費執行的結果。

- `diagnostics.tool_calls[]` 的 `present_confirmation` 列新增 `busy` 和 `at_ms`。`busy` 比對候選原始碼中的 `CONFIRMATION_READBACK_BUSY_INSTRUCTION`，讀不到常數時記為 `"unknown"`。`at_ms` 是回覆送出時間。未觀察到回覆時兩欄都不存在。重播達上限是另一句固定回覆，`busy` 為 `false`。
- `diagnostics.readback` 新增 `starts`（覆誦開始次數）和 `start_ms`（前 10 次的時間）。開始是指該次覆誦首個音框交給 PBX 端，不代表來電者已聽到。
- `at_ms`、`start_ms` 與 `playback_ms`（首次覆誦播完）使用同一時鐘，相減即為相對覆誦開始的時間。`at_ms` 小於 `start_ms` 表示忙碌回覆早於首個音框，例如仍在合成語音。

先前未提交的版本只在首次覆誦播完後才記 `at_ms`，播放中的忙碌回覆會全部變成 `null`。`offline.mjs` 以正式路由重現播放前、播放中、播完後三種忙碌回覆，還原該條件時測試失敗。

### C04 第 22 次付費執行前的準備（GitHub 序號 25，全部離線完成）

本節是推送前的準備，不含付費結果。第 21 次兩通失敗的原因已由 dev 的 #4320（`73bc60447`）和 #4339（`96a2a4f82`）修正，本候選已合併。

#### 收據新增欄位

都在每通的 `diagnostics.readback`，時間與 `playback_ms` 同一時鐘，單位毫秒，不含逐字稿。

| 欄位                            | 內容                                                                                                                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `turns[]`                       | 主連線每個 `turnComplete`：`ms`、該回合是否被打斷 `interrupted`、是否有音訊或工具呼叫 `output`。`output=0` 就是空回合                                                        |
| `nudges[]`                      | 每次送出空回合提醒的 `ms`，以及提醒後第一個音訊或工具呼叫的 `output_ms`。`null` 表示下一次提醒或通話結束前都沒有輸出。提醒前已到達、較晚才解碼的訊框不計入                   |
| `interrupted`、`interrupted_ms` | `confirmation_readback_interrupted` 的次數與前 10 次時間                                                                                                                     |
| `attempts[]`                    | 每次覆誦的 `begin_ms`、`end_ms`、`completed`，以及中止原因 `abort`（`none`、`TimeoutError`、`AbortError`、`other`）和 `abort_ms`。連線已汰換時不會有事件，`end_ms` 為 `null` |
| `dropped_rows`                  | 以上清單超過上限而捨棄的最舊列數，`changes` 也計入。0 表示沒有遺漏                                                                                                           |

覆誦的中止訊號只出現在播放器的參數，所以 `readback-observation.mjs` 換上一層播放器：原參數、原接收者、原 Promise 照樣傳回，只多一個讀取原因的監聽。這層觀測掛上後，`voice-readback-completion`、`voice-live-turn-stall`、`voice-confirmation-model-misbehaviour`、`voice-confirmation-readback-wiring` 共 63 項結果與未掛時相同，並在正式 PBX 路徑記到 `TimeoutError` 與 `AbortError`。

#### 花費核對

artifact 只保留七天，序號 2 至 14 的收據在撰寫時都已無法下載。`prior-spend.mjs` 只授權一個序號（目前是 27），逐一核對之前的每個序號：

- 每個 run 的編號、ID、SHA、分支與結論都要與固定表相符。多、少、重複或不同一律拒絕。
- 18 份收據各固定原檔 SHA-256。線上仍有 artifact 時只用線上內容，雜湊不符就拒絕，不改用副本。只有 GitHub 的 artifact 清單顯示已不存在或過期，才讀 `receipts/<run id>.json.gz`，解壓後的位元組也要符合同一雜湊。查詢或下載失敗會重試兩次，仍失敗就拒絕，不當成過期。
- 金額由收據的 token 數重算。序號 3 之後每份收據自己記載的前期累計，也必須等於前面各次的總和。
- 序號 1、7、8、12、19、22、24、25 沒有收據，仍須由 GitHub job 資料證明沒有建立 Job。

| 序號 | 金額（微美元） | 序號 | 金額    | 序號 | 金額      |
| ---- | -------------- | ---- | ------- | ---- | --------- |
| 4    | 38,229         | 13   | 114,900 | 18   | 701,349   |
| 5    | 122,073        | 14   | 138,108 | 20   | 96,948    |
| 6    | 102,423        | 15   | 315,609 | 21   | 615,141   |
| 9    | 190,506        | 16   | 366,276 | 23   | 160,842   |
| 10   | 102,978        | 17   | 318,147 | 26   | 495,501   |
|      |                |      |         | 合計 | 3,879,030 |

序號 2、3、11 有收據但金額為 0。序號 2 至 14 的副本來自過期前的下載，序號 15 之後的副本已與目前線上 artifact 逐位元組比對。序號 15 的原件 SHA-256 為 `2b3e53468f283c10bda2d7f64560a1b0dd6dd1078a51e29bd1719a2b25ebf538`。

2026-12-23 以唯讀 `gh` 對真實歷史模擬序號 25：線上模式下載 7 份，全部過期模式下載 0 份，都得到 `prior_micros=3383529`。加上兩通預留的 1,500,000，仍在 7,500,000 門檻內，兩通都允許。

`offline.mjs` 用 GitHub 回傳的 26 個 run 和 job 資料（`receipts/github-history.json`）重跑上述規則。另外植入 11 個缺陷，例如優先用副本、略過雜湊、把查詢失敗當過期、不記中止原因，每一個都有測試失敗。

之後每次付費執行前，都要把上一次加入固定表並更新授權序號。原始輸出在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run25-prep-20261223/`。

### C04 序號 25 在映像建置失敗，沒有撥號（GitHub run 51403426450，候選 `bc3561dbf`）

結論：兩通都沒有執行，費用為 0，累計仍是 US$3.383529。第 22 次付費執行尚未發生，本次不能用來判斷 #4320 和 #4339 是否修好上次的兩個失敗。

- 預算關卡通過。該關卡只在歷史合計等於 3,383,529 時放行。
- `Containerfile` 第 3 層下載 MeloTTS 封裝後 SHA-256 不符，建置中止。建立 Job、執行、收據三個步驟都是 `skipped`。
- 上游在 2026-12-22T08:35Z 以同一檔名換掉這個 release 檔案。GitHub 的 asset 紀錄與本機重新下載的 SHA-256 都是 `826530766943389dad1512371db97997f51676922039268178105d79b5db8217`，原固定值是 `e58351ed7149f290a54534538badd4077cdbe6fddc964b24d0bee870415d1514`。runner 日誌只印出不符，沒有印出實際雜湊。
- 序號 21 在換檔前建置。序號 23 在換檔後，但這一層直接用了建置快取。序號 25 的快取未命中，才真正重新下載。

新舊封裝逐檔比對：

| 檔案                                                 | 結果                   | 來電端是否使用 |
| ---------------------------------------------------- | ---------------------- | -------------- |
| `model.onnx`、`tokens.txt`、`lexicon.txt`、`LICENSE` | 逐位元組相同           | 是             |
| `dict/user.dict.utf8`                                | 49 變為 829,194 位元組 | 否             |
| `dict/generate_user_dict.py`                         | 新增                   | 否             |
| `model.int8.onnx`（133 位元組）                      | 移除                   | 否             |
| 其餘檔案                                             | 逐位元組相同           | 否             |

修正：映像只解出上面四個使用的檔案，並逐一核對固定的 SHA-256，不再核對外層封裝。上游再換封裝而這四個檔案不變時可以建置，任何一個改變或缺少就中止。`caller.mjs` 執行前仍另外核對權重。

以正式的 `caller.py` 載入函式，分別用舊封裝全部檔案和新封裝的四個檔案合成 `phrases` 全部 12 句，原始取樣的 SHA-256 全部相同。

2026-12-23 在本 VM 以 `2eacd5947` 的 `Containerfile` 從頭建完整映像，成功，容器內 79 項離線測試通過。在該映像以 `--network none` 執行正式的 `corpus()`，12 句的合成與辨識預檢全部通過。這不含資料庫、API、worker 或通話，測完已移除映像。

`prior-spend.mjs` 把序號 25 列為沒有建立 Job 的執行，授權序號改為 26。以唯讀 `gh` 對真實歷史模擬序號 26，線上與全部過期兩種模式都得到 `prior_micros=3383529`，兩通都允許。證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/bc3561dbf/`。推送需先由 Supervisor 確認。

另一個待處理項：必要檢查 `Commit trailers` 對 `bc3561dbf` 失敗。原因是已推送的 `6bc6805f4` 標題用了 `test(...)`，而 `tools/ci/git/check_commit_trailers.py` 只接受 `wip`、`fix`、`feat`、`refactor`、`docs`、`chore`、`style`。已發布的 commit 不能改寫，檢查器也不在本卡範圍。該檢查執行候選自己帶的檢查器，所以要先由另一張工單在 dev 放行 `test`，本候選再於下一次推送前合併 dev。

### C04 第 22 次付費執行（GitHub 序號 26，run 51408490862，候選 `940416fe7`）：兩通都沒通過

費用 US$0.495501，累計 US$3.879030，上限 US$8。兩通的七項資料庫計數都是 0，沒有建單或派單。媒體路徑是 `ari_loopback`，不算 Asterisk/PBX 證據。

| 項目                          | B01                                           | B01-reject                              |
| ----------------------------- | --------------------------------------------- | --------------------------------------- |
| 停在                          | `model_response`，`branch_limit`（10 輪用完） | `reject`，等不到有效的拒絕決定          |
| 費用（微美元）                | 139,854                                       | 355,647                                 |
| 地點查詢／選定                | 2 次 `search`，0 次 `select`                  | 上下車都已選定                          |
| `prepare_booking`             | 2 次，都被拒為 `LOCATION_AMBIGUOUS`           | 送到 API 1 次，成功                     |
| `present_confirmation`        | 0 次                                          | 6 次，其中 5 次收到忙碌回覆             |
| 忙碌回覆相對覆誦開始的時間    | 無                                            | -1,090、-706、-358、+2,994、+3,623 毫秒 |
| 覆誦                          | 未開始                                        | 1 次，25.1 秒播完，沒有中止             |
| 播放完成標記                  | 0                                             | 1                                       |
| 主連線 `turnComplete`／被打斷 | 16／2                                         | 28／1                                   |
| 空回合提醒、重問              | 0、0                                          | 0、0                                    |
| `respond_to_confirmation`     | 0 次                                          | 1 次，隔離連線，`decision=confirm`      |

上次的兩個失敗沒有重現：B01 沒有再出現模型靜默，B01-reject 的長覆誦完整播完並取得播放完成標記。這是隔離確認連線第一次在付費執行中建立。

#### B01-reject：來電者拒絕，模型卻判成 `confirm`

覆誦在 64,018 毫秒播完，來電者在 64,274 毫秒開始說拒絕的台詞，67,190 毫秒隔離連線送出 `confirm`。API 以 `CONFIRMATION_SOURCE_AMBIGUOUS` 拒絕，之後沒有重問，等到逾時。這裡有兩個獨立問題：

1. **誤判。** 以同一合成器和正式路由離線重放同一音檔，送往判斷連線的音訊有 30 個有聲音框，與收據的 `voiced=30` 相同。起音前低於音量門檻的音框沒有保留，中間的弱音節被換成靜音，但離線辨識在裁切後仍聽得出否定詞，所以不能只歸因於裁切。模型為何判成 `confirm`，離線無法判定。
2. **佐證被清空。** 隔離連線在送出工具呼叫後收到 `turnComplete` 就立即關閉（`gemini-live-duplex-session.ts` 的 `receive()`），即使 API 還在處理該呼叫。關閉會使佐證失效，API 收到的來源清單是空的。工具結果也傳不回主連線，所以主連線不知道要重問。

第 2 點以正式的 `GeminiLiveDuplexSession`、`NativeVoiceCallRoute` 和 `createNativeToolCallExecutor` 離線重現，模擬的只有 provider socket、HTTP API 和播放：

| 來電者台詞 | 模型決定  | `turnComplete`           | API 結果                        | 主連線收到結果 |
| ---------- | --------- | ------------------------ | ------------------------------- | -------------- |
| 同意       | `confirm` | 沒有                     | 接受                            | 是             |
| 同意       | `confirm` | 呼叫後 3、5、10、15 毫秒 | `CONFIRMATION_SOURCE_AMBIGUOUS` | 否             |
| 拒絕       | `confirm` | 呼叫後 10 毫秒           | `CONFIRMATION_SOURCE_AMBIGUOUS` | 否             |
| 拒絕       | `confirm` | 沒有                     | **接受**                        | 是             |
| 拒絕       | `reject`  | 呼叫後 10 毫秒           | 接受                            | 否             |

- 本次主連線的 28 個工具呼叫有 25 個在 15 毫秒內就收到 `turnComplete`，需要呼叫 API 的結果則要 24 毫秒以上。照這個時序，B01 就算走到確認，正確的同意也會被拒。
- 第四列表示目前擋住錯誤下單的只有第 2 點這個缺陷。單獨修好第 2 點，來電者拒絕時就會成立確認，兩點必須一起修。
- 收據沒有直接記錄隔離連線的 `turnComplete`。依據是該連線有一筆用量訊框、沒有送出工具回覆就關閉，而主連線的 44 筆用量訊框與 44 次 `turnComplete` 數量相同。
- 既有測試 `confirmation-providers.test.ts` 的 `turnComplete` 案例把這個關閉行為當成預期結果，修正時要一併改。

#### B01：模型沒有選定地點

上下車各查到一個候選，模型沒有呼叫 `select` 就建立提案，兩次都被拒。API 的拒絕訊息已要求先 `select` 再重試，模型仍向來電者重問，直到 10 輪用完。收據有地點工具紀錄的 16 通裡，曾呼叫 `prepare_booking` 卻從未 `select` 的只有這一通。收據沒有記錄模型填入的是哪一種參照，所以不能斷定它誤用了候選參照。

兩個產品問題由 `VOICE-CONFIRM-REJECT-MISHEARD-20261223` 和 `VOICE-LOCATION-SELECT-MISSED-20261223` 處理，本卡沒有改產品碼。

#### 證據與下一次執行

- 收據 artifact 是 17695297588，2026-12-30 過期。原件 SHA-256 為 `e1b1a89c830a8452d1e0f60a0aa2e68bd0bd0eca80c61cf8eec215193b950783`，副本在 `receipts/51408490862.json.gz`。
- `prior-spend.mjs` 已納入序號 26，授權序號改為 27。以唯讀 `gh` 對真實歷史模擬序號 27，線上與全部過期兩種模式都得到 `prior_micros=3879030`，兩通都允許。
- `Commit trailers` 在 `940416fe7` 只有一筆失敗，就是 `6bc6805f4` 的 `test(...)` 標題，沒有其他原因。
- 本節與序號 27 的準備只提交在本機。即使只推送 README 也會用掉一個 GitHub 序號，所以等兩張產品工單和 `CI-COMMIT-TRAILER-TEST-TYPE-20261223` 合併後，併入 dev 一次推送。
- 重現程式、結果和日誌在主工作區 `.local/voice-e2e-live-provider-001-dev-4/940416fe7/run-51408490862/`。

### C04 第 23 次付費執行前的準備（GitHub 序號 27，全部離線完成）

已併入 `origin/dev` 的 `d06254f6e`，含 #4405、#4412、#4413。`prior_micros` 維持 3,879,030。本節沒有付費執行，也沒有驗證模型的實際反應。

#### 來電者可以再答

#4413 起，系統聽不到明確答覆時會重問，但來電端以前答一次就不再開口，任何一次重問都會讓通話失敗。現在符合下列全部條件才重說同一句，每通最多再答 2 次：

- 最新的系統提示是重問，而且這次重問還沒回答過。
- 系統在這次提示之後說了一段新的話，已說完、已播完，來電端收到的聲音也聽得見。
- 同一份提案仍有效，資料庫仍在 `awaiting_answer`。

系統重新覆誦時，來電端用新的武裝狀態、播放標記和實際收到的覆誦音訊重新核對，才會回答。第三次仍聽不懂時，系統的最後提示是提供轉人工，來電端不作答。進入轉人工就結束並判失敗。流程沒有固定等待，35 秒內沒有任何可觀察的進展也判失敗。

`verdict` 的資料庫條件不變。另外要求答案前後一致、沒有轉人工，而且決定來自最後一次回答的判斷連線。

#### 修正：伺服器補選地點時會誤判失敗

#4412 讓伺服器在只剩一個候選時代為選定。原判定只認模型自己的 `select`，也要求 `resolve_location` 回過 `ok`，但查詢一律回 `needs_input`。因此序號 26 B01 的流程即使現在成功建單，也會被判失敗。

收據現在分開記錄：`pickup_ref_selected`、`dropoff_ref_selected` 是模型選定，`pickup_selected_by_server`、`dropoff_selected_by_server` 是伺服器在成功回應中列出的補選。上下車點各需其中一種。提案路線、訂單、派單與司機任務仍由資料庫核對。

#### 收據新增欄位

| 欄位                                                              | 內容                                                                                                                                                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `answers`                                                         | 回答、再答、重問、最後提示、轉人工次數，每次回答的起訖時間及起因，每次提示的種類、時間、是否說完                                                                 |
| `diagnostics.judgments`                                           | 每條判斷連線：開啟、開始送音訊、送完、模型的決定、每則轉錄的字數與是否結束、`turnComplete`、關閉、API 收到的決定，以及 `confirm` 是否降為 `unclear`（`lowered`） |
| `diagnostics.decisions`                                           | 每次 `respond_to_confirmation` 送到 API 的決定、是否附來源、結果與錯誤碼                                                                                         |
| `diagnostics.readback.confirmation_handoffs`（及 `_unavailable`） | worker 發出轉人工通知的次數                                                                                                                                      |

時間都是相對毫秒，沒有逐字稿。判斷連線若在回報用量前關閉，以 20,000 微美元的上界計費，不當成零。主連線缺用量仍拒絕執行。

#### 檢查

| 檢查                                   | 結果                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `offline.mjs`                          | 71 項通過。含一次成功、重問後成功、重問用盡轉人工、拒絕後重問仍拒絕，及九種不該再答的情況 |
| `guard-probe.mjs`、`handoff-probe.mjs` | 15 項通過                                                                                 |
| `answer-probe.mjs`                     | 六種情境通過，seed 音檔與序號 26 的合成音檔各跑一輪                                       |
| 變異檢查                               | 逐一拿掉 15 個條件，測試都會失敗                                                          |
| 預算、`preflight`                      | 19 項通過                                                                                 |
| 相關 vitest                            | 568 項通過，98 項需要 PostgreSQL 或選用環境變數，本機未設定而跳過                         |
| 以唯讀 `gh` 模擬序號 27                | 線上與全部過期都得到 `prior_micros=3879030`，兩通都允許                                   |

`answer-probe.mjs` 以真實時間執行正式路由、Gemini session、工具執行器與覆誦播放器，替代的只有 provider 回覆、HTTP API 和 RTP。它受機器負載影響：本機滿載時，六通擠在同一行程有兩通的回答被 worker 捨棄；負載降下後，相同音檔全部通過。所以它不放進映像建置，要手動執行。覆誦與回答用同一合成聲線時，worker 會把回答當成回音，這與第 18 次執行前的聲線對照一致。

待序號 27 確認：Gemini 是否穩定回傳轉錄、判斷是否正確，以及正反兩通的資料庫結果。

### C04 第 23 次付費執行（GitHub 序號 27，run 51474844704，候選 `5abf52234`）：兩通都沒通過

兩通都在來電者回答之前就停了，所以沒有驗到重問、判斷與轉錄。資料庫七項計數皆為 0。費用 US$0.144774，累計 US$4.023804。收據 SHA-256 為 `d8e87b7bf4f494b218b1a6196d2b1ef0460eb9d43e6b9ffde8dceee14e395c2d`，原件存於 `receipts/51474844704.json.gz`。

#### B01：來電端把播放空檔當成問句結束（harness 缺陷，已修）

模型用一個只有工具呼叫的回合查詢下車點，回合結束後才在下一回合說明結果。來電端只看「有回合結束」和「有新的聲音」，兩者分屬不同回合也算數。收據中最後一段只收到 17 個封包（0.34 秒），辨識得到空字串，通話以 `asr_empty` 結束，而當時模型的下一回合還沒結束。B01-reject 也有同樣情形：來電端只聽了 34 個封包就說「沒聽清楚」，模型的回合隨即被打斷。

現在 `provider-trace.mjs` 從模型回合的第一格起標示 `busy`，直到有回合結束且沒有尚未說明的工具結果。來電端在 `busy` 解除且播放排空後才辨識。

#### B01-reject：系統覆誦一格都沒送出（產品缺陷，待派工）

已確定的事實：覆誦在 64438 ms 開始、66915 ms 結束，`abort=none`，沒有送出任何封包，來電者也沒有插話。之後約 53 秒沒有聲音，資料庫停在 `readback_playing`。

最可能的原因是覆誦超過 worker 的 30 秒上限。這通的三次地點查詢都帶 `clues`，產品會把它寫成「（乘客描述：…）」接在地址後面一起唸。以映像相同的 espeak 參數重現：沒有補充時 24.4 秒，一站帶道路名 28.8 秒，兩站都帶則 33.2 秒，worker 的 TTS adapter 以 `VOICE_CONFIRMATION_TTS_AUDIO_TOO_LONG` 拒絕。收據沒有記錄 `clues` 的內容與合成結果，所以這是推論，不是由收據直接證明。

不論合成因何失敗，產品都會讓來電者聽到一片安靜：worker 只送出不要求開口的 `confirmation_readback_interrupted`，也不重試或轉人工。用正式路由、Gemini session 與 TTS adapter 重現，33 秒音訊送出 0 格，之後 20 秒沒有任何要求模型開口的訊息；21 秒的對照正常播完。這需要改產品碼，不在本卡範圍。

#### 本機調整

- `media.mjs` 的替身語速由 155 改為 240。espeak 把每個中文音節算成一個字，155 唸來電者的路線句要 10.2 秒，來電者自己只要 4.7 秒；240 仍要 6.5 秒。兩站都帶道路名的覆誦降為 20.8 秒。這只讓替身接近正常語速，不能代替上面的產品修正。
- `diagnostics.renders` 逐次記錄覆誦合成的起訖時間、字數、音訊長度與固定結果：`ok`、`request`、`text_limit`、`synthesis`、`format`（worker 不會播放的音訊，包括過長）。
- `diagnostics.readback.turns` 每列加上 `tools`，表示該回合有沒有工具呼叫。
- 花費核對納入序號 27，授權序號改為 28，`prior_micros=4023804`。

#### 檢查

| 檢查                                          | 結果                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------- |
| `offline.mjs`、`guard-probe.mjs`              | 87 項通過，新增三項：等模型講完、`busy` 的起訖、合成結果與 30 秒上限       |
| `handoff-probe.mjs`、`answer-probe.mjs`       | 2 項、6 項通過                                                             |
| 變異檢查                                      | 拿掉來電端的 `busy` 條件、回合結束時的 `busy`、`format` 結果，測試都會失敗 |
| 以唯讀 `gh` 模擬序號 28（線上、全部過期各一） | 都得到 `prior_micros=4023804`，兩通都允許                                  |

以上都是本機離線結果。尚未推送，也沒有新的付費執行。

### C04 推送序號 28 前的離線全程走查（2026-12-24，尚未推送）

已併入 `origin/dev` 的 `2c8a75117`，含 #4453（覆誦長度）與 #4460（靜音保底）。離線走查找出三個問題，都不在本卡可改的檔案內，因此沒有推送。第 1、3 項讓 B01 一定失敗，第 2 項會讓 B01-reject 常常失敗：

1. 產品：語音訂單在錄音完成前不能派單，而派單工作約 31 秒後就放棄。
2. 產品：來電者聽完覆誦後很快回答時，worker 的回音檢查常把真實回答丟掉。
3. 共用讀回：`api-db/readback.ts` 不接受正式流程產生的提案。

#### 走查方式

`walkthrough/run.sh` 用付費 Job 的映像與未改的 `entry.sh`、`run.mjs`。worker、API、PostgreSQL 遷移、來電者、判定都是同一份，容器只有 loopback 網路。只換掉容器連不到的東西：

- Vertex WebSocket 換成 `walkthrough/gemini.mjs`。它用 Vosk 辨識實際收到的來電者聲音，再依固定步驟呼叫工具，不知道正在跑哪一通。
- Google 公鑰與 metadata token 換成本機身分服務。API 仍驗簽章、issuer、audience 與 principal。
- `walkthrough/dispatch.mjs` 只記派單結果的固定代碼。下表第 3 至 5 次執行時，它還能在第一次派單被擋後補一份合成的錄音完成紀錄。這個功能已移除，錄音改由測試環境擷取，見下一節。
- `walkthrough/database.mjs` 在讀回拒絕訂單時，保留原因與這個合成資料庫，之後不用重打電話就能重現。

假模型與來電者是同一套合成器，只調高音高。重問後的回答在走查裡也常被丟，無法分辨是聲音太像還是下面第 2 個問題，所以重問由 `answer-probe.mjs` 驗。

它不能證明真模型會怎麼選工具、怎麼判斷，也不能證明 Cloud Run 上的速度。

#### 產品問題：語音訂單在通話中無法派單

確認後訂單、收據、確認都正確，但 `request_dispatch` 失敗，代碼是 `DISPATCH_COMPLIANCE_BLOCKED`，擋下的關卡是 `recording`：

1. 確認工具建立的訂單標成 `recording_pending`，電話訂單在 `recordingId` 綁定前一律不能派（`buildRecordingGate`）。
2. 整通錄音要掛斷後才能完成。SD §8 要求改用「已封閉的確認片段」在通話中放行，但這條路徑沒有讀 checkpoint。
3. runner 只試 5 次，間隔 2、4、8、16 秒。確認後約 31 秒工作就變成 `failed`，之後綁定錄音也不會重新排入，只剩人工修復。

第 3 點與測試環境無關：來電者確認後再講半分鐘，或錄音晚一點完成，訂單就不會自動派出。補上合成錄音後，下一次重試就派出，也產生司機任務。

這時的 `ari_loopback` 環境沒有錄音來源，下一節補上。

#### 產品問題：太快的回答會被當成回音丟掉

四次走查的拒絕通話，第一次回答都在覆誦結束後 16–111 ms 開口，三次被丟，沒有送去判斷。之後的重問也沒有成功，最後轉人工。

只用正式的 `RecentCarrierAudio` 與兩個音檔就能重現，不需要假模型。「不用」那句在覆誦結束後 0–440 ms 開口會被丟，460 ms 之後通過；四種音框對齊中有一種不受影響。依程式推斷，檢查會拿每 60 ms 的回答去比對前 2 秒播出的聲音，波形碰巧相近就判成無法確定，整句丟棄。

再用 30 段與覆誦無關的合成語音當回答（各 1.2 秒，4 種音框對齊，共 120 次）：

| 覆誦結束後多久開口 | 被丟棄 |
| ------------------ | ------ |
| 100 ms             | 33/120 |
| 300 ms             | 30/120 |
| 600 ms             | 29/120 |
| 1000 ms            | 5/120  |
| 2500 ms            | 0/120  |

這些都是合成語音，不是真人的比率。來電端不加等待時間來避開它，因為真人也會這麼快回答。

#### 共用讀回不接受正式提案

`createdBooking` 要求提案內容帶 `runtimePolicyUpdatedAt` 與 `serviceProductUpdatedAt`，用來核對訂單的政策版本。只有 D1 測試自己寫入這兩欄，正式 `prepare_booking` 不寫，所以每一筆由模型建立的訂單都會被拒絕，訊息是 `Invalid booking timing instant`。

修法是在覆誦當下直接從資料庫讀兩個版本，由呼叫端傳入，核對強度不變。D1 仍走原來的欄位。

#### 走查結果

產品碼等於 `origin/dev` 的 `2c8a75117`，映像在本 VM 由 `434804b91` 建置，沒有外部連線，費用 US$0。

| 次  | 測試版本                  | 合成錄音 | 讀回修正 | B01                      | B01-reject       |
| --- | ------------------------- | -------- | -------- | ------------------------ | ---------------- |
| 2   | `159148249`               | 無       | 無       | 建單成功，派單被錄音擋下 | 回答被丟，轉人工 |
| 3   | `ed531f3f8`               | 有       | 無       | 已派單，讀回拒絕         | 回答被丟，轉人工 |
| 4   | `d703f0340`＋替身修改     | 有       | 無       | 已派單，讀回拒絕         | 替身聽錯，轉人工 |
| 5   | `12586be15`＋未提交的修正 | 有       | 有       | 通過，各項讀回一致       | 回答被丟，轉人工 |

第 1 次是替身語音設定錯誤，沒有參考價值。第 5 次只證明另外兩個問題排除後 B01 能走完，不是驗收證據。拒絕那通還沒有一次走完。

#### 隨產品更新調整的部分

- `readback-observation.mjs` 認得 worker 新的中止原因（`caller_spoke`、`superseded`、`stalled`），並記錄覆誦失敗與重試次數。worker 自己的固定提示不算覆誦。
- `provider-trace.mjs` 認得 7 種新提示。離線測試會比對產品的提示清單，少一種就失敗。
- 由 worker 發出的轉人工與撤回，不再算成來電者的決定。`diagnostics.handoff_requests` 記錄時間、來源與結果。
- 一進入轉人工，來電端立即停止並判失敗。
- `renders` 每列加上 `summary`，區分確認內容與固定提示。
- `answer-probe.mjs` 可用 `VOICE_CLIPS` 目錄內的 `summary.ulaw` 播放真正的覆誦音檔。

替身語速 240 只讓 espeak 接近來電者的語速。正式 Google TTS 的語速沒有量測過，不能由本測試推論覆誦長度的問題已修好。

### C04 序號 28 的錄音來源與掛斷後結算（2026-12-24，全部離線，尚未推送）

已併入 `origin/dev` 的 `2df9ee857`。依 Supervisor 裁決，錄音改由測試環境擷取，不再補合成的錄音紀錄。產品碼沒有改。

#### 錄音來源

- `recorder.mjs` 補上 worker 錄音時會呼叫的 ARI 端點。內容是同一通電話實際收到與實際送出的 RTP 封包，依同一個時鐘排成雙聲道。
- 錄音之後走正式 worker：擷取、切成兩段、寫入物件儲存、寫日誌、產生清單。訂單與通話的錄音欄位都由正式 API 寫入。
- `object-store.mjs` 是只在 loopback 上的 S3 替身，只在記憶體裡，每次寫入都是新版本，`Last-Modified` 和真的 S3 一樣只到整秒。
- 收據的 `recording` 標明 `media_path=ari_loopback`、`source=test_harness_capture`、`asterisk_evidence=false`。這不是 Asterisk 錄音證據。
- 來電者聽完錄音告知後按 `1`，worker 才開始錄音。告知本身不在錄音內，收據會核對。
- 播放告知時，worker 會另開一條 Gemini 連線聽口頭同意。收據的 `consent` 分開列出，每通最多一條。這條沒有音訊，供應商可能不回報用量，這時計 US$0.02。

#### 掛斷後結算

`settlement.mjs` 在掛斷後讀資料庫，最多等 60 秒，不用固定等待。B01 要等到錄音完成、訂單綁定錄音、派單完成，才做原本的讀回。B01-reject 要等到錄音完成。逾時或工作失敗就判失敗，`stall_code` 是 `recording_not_finalized` 或 `dispatch_not_completed`，`settlement` 列出兩項工作的狀態、次數與固定錯誤代碼。

存下的錄音還要符合：兩段內容等於擷取內容、清單列出這兩段與雜湊、聽得到來電者的回答與系統的覆誦。

`api-db/readback.ts` 對模型建立的訂單，改用覆誦當下從資料庫讀到的服務產品與執行政策版本，和訂單的 `policyVersion` 核對。版本被改、晚於建單時間或缺少，都會拒絕。D1 的核對不變。

#### 產品問題：掛斷後很快存好的錄音會被拒收

`sealed-recorder.ts` 的 `validateSegment` 要求物件的儲存時間不早於錄音結束時間。儲存時間來自 HTTP 的 `Last-Modified`，只到整秒，錄音結束時間則到毫秒。同一秒內存好的錄音看起來就早於結束，因此被拒，也不會重試。

用正式的 S3 client 與 `SealedRecorder` 測（`durability-probe.mjs`，每列 40 次，結束時間平均分布在一秒內）：

| 結束後多久開始存 | 被拒  |
| ---------------- | ----- |
| 0 ms             | 30/40 |
| 100 ms           | 35/40 |
| 250 ms           | 30/40 |
| 500 ms           | 19/40 |
| 1000 ms          | 0/40  |

- `gcs-object-store-client.ts` 讀同一個標頭。從程式看正式環境也會遇到，但沒有在真的 GCS 上量過。
- API 的 `validateFinalRecordingResult` 用同樣方式比較清單的儲存時間。
- 錄音被拒後，通話沒有錄音，訂單永遠等不到派單。派單等待錄音的修正（DEV-FIX-EDA0FCE0C519BD02）不包含這一點。

替身不改成毫秒，否則會把問題藏起來。產品已由 `c23cc598a` 修正，複驗見下一節。

#### 走查找到並修好的測試工具問題

- API 收尾錄音時要呼叫 worker，被 `api-boundary.mjs` 的對外連線防護擋下。現在只放行設定的 worker 位址與兩個錄音路徑，由 `guard-probe.mjs` 用正式的 adapter 核對。
- 來電端等問句播完才開始辨識。Vosk 辨識一秒語音約要 0.8 秒 CPU，問句一長就會超過 worker 的 8 秒靜音提示，來電端又得從頭重聽。現在邊收邊辨識，問句結束時只剩最後一小段。
- `settlement` 增加固定錯誤代碼。API 訊息不是固定代碼時記為 `other`，因為收據是公開的。

#### 走查結果

worker、API 與 PostgreSQL 都是正式程式，來電者與判定和付費執行用同一份，只有 Gemini、Google 身分服務與物件儲存是本機替身。每次兩通，沒有外部連線，費用 US$0。磁碟剩 21G，重建映像約需 5G，會低於 AGENTS.md 的 20G 下限，所以這輪沒有重建映像。改在本 VM 的 RAM 環境執行，編譯與包裝步驟和映像相同。

| 產品碼                                           | 物件時間 | B01                                      | B01-reject                        |
| ------------------------------------------------ | -------- | ---------------------------------------- | --------------------------------- |
| `ba7a22383`                                      | 整秒     | 建單成功，錄音被拒收，派單 5 次後失敗    | 記錄 `reject`、零訂單，錄音被拒收 |
| `ba7a22383`                                      | 毫秒     | 通過：訂單、派單、司機任務各 1，讀回一致 | 通過：零訂單、零派單              |
| `2df9ee857`＋#4485 `ee1908f8`＋#4496 `24b97c1d5` | 毫秒     | 通過，派單第 1 次就成功                  | 通過                              |
| 同上                                             | 整秒     | 建單成功，錄音被拒收，派單停在等待錄音   | 記錄 `reject`、零訂單，錄音被拒收 |

「毫秒」指替身回報毫秒的儲存時間，用來看上面那個產品問題之後還有沒有別的問題，不是驗收證據。第一列最接近 dev 現況。最後一列表示兩張修正都合併後，這個產品問題仍會單獨擋住 B01，所以還不能推送。

第三列之前還跑過一次，B01 通過，B01-reject 轉人工。原因有兩個，都來自環境：本機負載太高，假模型沒來得及判斷第一次回答。之後的重問與來電者是同一套合成器，worker 分不出是不是回音。假模型的重問已改用 espeak。

證據目錄的 `echo-reask/reask-probe.mjs` 只用正式的 `RecentCarrierAudio` 量「不用」是否被丟，開口時間為重問或覆誦結束後 0 到 1000 ms：

| 前一段聲音           | dev 保留 | 加上 #4496 保留 |
| -------------------- | -------- | --------------- |
| 覆誦                 | 11/20    | 20/20           |
| 重問，espeak         | 64/100   | 87/100          |
| 重問，與來電者同聲音 | 0/20     | 0/20            |

假模型不能證明真模型會怎麼選工具，也不能證明 Cloud Run 的速度。正式 Google TTS 的語速仍未量測。

#### 檢查

環境是開發 VM，沒有付費執行。程式碼為本機提交 `bb75172b4`，之後只改本檔。

| 檢查                                               | 結果                            |
| -------------------------------------------------- | ------------------------------- |
| `offline.mjs`                                      | 81 項通過                       |
| `guard-probe.mjs`                                  | 14 項通過                       |
| `recorder-probe.mjs`                               | 7 項通過                        |
| `answer-probe.mjs`                                 | 6 項通過                        |
| `handoff-probe.mjs`                                | 2 項通過                        |
| `api-db/` 單元測試                                 | 349 項通過，PostgreSQL 那項另跑 |
| `api-db/fixture.hosted.test.ts`，自備 PostGIS 容器 | 1 項通過                        |
| `api-db/` 與 `full-booking/` 型別檢查              | 0 錯誤                          |

全 repo 型別檢查在本機還有 99 個錯誤，都不在本卡檔案。多數是主工作區的共用套件連結壞掉，找不到模組。這部分要看 hosted CI。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run28-recorder-20261224/`。`ram-*.sh` 是 RAM 環境的腳本，`walk-*` 是各次收據、替身紀錄與資料庫。

### C04 併入三項產品修正後的離線複驗（2026-12-24）

已併入 `origin/dev` 的 `1b94fbf79`，測試的程式碼是合併提交 `52a6f0682`，之後只改本檔。前一節列的產品問題都已在 dev 修正：

| 問題                         | 修正                 | 複驗                                                             |
| ---------------------------- | -------------------- | ---------------------------------------------------------------- |
| 等錄音時派單工作永久失敗     | `18da4e967`（#4485） | 走查 B01 第一次被 `recording` 關卡擋下，錄音完成後自動派出       |
| 覆誦剛結束的簡短回答被丟     | `2828b84e9`（#4496） | 兩通的第一次回答都送去判斷，沒有重問                             |
| 掛斷後同一秒存好的錄音被拒收 | `c23cc598a`（#4501） | `durability-probe.mjs` 五種間隔各 40 次，被拒 0/40，修正前如前節 |

#### 走查

環境與前一節相同：開發 VM 的 RAM，正式 worker、API 與 PostgreSQL，Gemini、Google 身分服務與物件儲存是本機替身。物件儲存只回報整秒。費用 US$0。這不是驗收證據。

| 案例       | 結果                                                               | 錄音                                                                   |
| ---------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| B01        | 通過。訂單、派單、司機任務各 1，讀回一致                           | 接受。存檔 `12:06:58.000`，錄音結束 `12:06:57.983`                     |
| B01-reject | 通過。資料庫記錄 `decision=reject`，訂單、派單、司機任務與收據皆 0 | 接受。存檔 `12:09:49.000`，錄音結束 `12:09:49.490`，修正前這種會被拒收 |

#### 花費核對

以唯讀 `gh` 查詢，最後一次執行仍是序號 27（run 51474844704）。對序號 28 模擬兩種情況，都得到 `prior_micros=4023804`，兩通都允許：

- 真實狀態：序號 15 的收據 17077595268 已從 GitHub 消失（404），改讀固定副本。其餘 8 份仍從線上下載。
- 全部過期：只讀固定副本。

竄改、調換、缺少或多出收據，以及執行紀錄缺漏時都會拒絕，由 `offline.mjs` 第 20 至 23 項核對。

#### 檢查

| 檢查                                                | 結果                            |
| --------------------------------------------------- | ------------------------------- |
| `offline.mjs`                                       | 81 項通過                       |
| `guard-probe.mjs`                                   | 14 項通過                       |
| `recorder-probe.mjs`                                | 7 項通過                        |
| `answer-probe.mjs`                                  | 6 項通過                        |
| `handoff-probe.mjs`                                 | 2 項通過                        |
| `preflight.test.mjs`、`budget-and-privacy.test.mjs` | 14、5 項通過                    |
| `api-db/` 與 `provider/` 單元測試                   | 410 項通過，PostgreSQL 那項另跑 |
| `api-db/fixture.hosted.test.ts`，RAM 內 PostgreSQL  | 1 項通過                        |
| `api-db/` 與 `full-booking/` 型別檢查               | 0 錯誤                          |
| eslint、prettier、`bash -n`                         | 通過                            |

除了另跑的 PostgreSQL 那項，沒有略過的項目。`Containerfile` 釘住的五個模型檔已重新從上游下載核對，雜湊相同。

#### 還沒做（已由下一節補完）

映像沒有重建。開工時可用 20577M，建置前需要 25600M。已清掉 27 筆由本卡走查映像留下的建置暫存（合計約 1053MB，依父層關係逐筆確認），其他卡同時也在增減空間，清理後量到 23.7G 至 24.5G，仍不足。本卡沒有其他可清的映像、建置暫存或 `/tmp` 工作副本，所以沒有推送，也沒有執行序號 28。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run28-final-20261224/`。

### C04 在 RAM 建置映像與序號 28 推送前核對（2026-12-24）

再次併入 `origin/dev` 的 `232a515a0`，測試的程式碼是合併提交 `e54efcc0d`，之後只改本檔。指定的五個提交（`18da4e967`、`2828b84e9`、`c23cc598a`、`fb5444538`、`2c8a75117`）仍是祖先。

新進的六個提交中，會進映像的只有 #4503：`apps/api` 的 identity、tenant-partner 模組與 `packages/contracts`。worker、migration、相依套件與本卡測試沒有變動。#4503 改了 `TenantPartnerModule` 的建構子，會影響 API 啟動，所以重跑離線檢查與走查。

#### 映像建置

磁碟可用 24013M，未達 25600M，依 Supervisor 核准改在 RAM 建置。暫時的 BuildKit 容器以 tmpfs 存放全部資料，`type=cacheonly` 輸出，沒有載入本機 Docker，也沒有改 daemon 設定。來源是該提交的乾淨 checkout。

| 項目                 | 界線               | 實測                               |
| -------------------- | ------------------ | ---------------------------------- |
| 開始前可用記憶體     | 至少 24576M        | 28517M                             |
| 建置中最低可用記憶體 | 8192M              | 20329M                             |
| 建置中最低可用磁碟   | 20480M             | 23649M                             |
| tmpfs 用量           | 上限 12G           | 最高 6517M                         |
| 結果                 | 退出 0             | 退出 0，106 秒                     |
| 清理後               | 移除容器與 builder | 可用記憶體 27444M，可用磁碟 24452M |

- `Containerfile` 的 SHA-256 是 `286f01ba5fc556060483aa4a31d8bbdc7b20e2c7999cec920d3683462975f464`。
- 建置時下載的兩個模型檔案與四個釘住的檔案雜湊都相符，建置內的 102 項測試通過，執行階段映像的檢查也通過。
- 可用記憶體會隨主機的 balloon 變動：開工時曾只有 9.5G 至 17G，開始建置前回到 28517M。

#### 離線檢查與走查

| 檢查                                                    | 結果                            |
| ------------------------------------------------------- | ------------------------------- |
| `offline.mjs`、`guard-probe.mjs`、`recorder-probe.mjs`  | 81、14、7 項通過                |
| `answer-probe.mjs`、`handoff-probe.mjs`                 | 6、2 項通過                     |
| `preflight.test.mjs`、`budget-and-privacy.test.mjs`     | 14、5 項通過                    |
| `api-db/` 與 `provider/` 單元測試                       | 410 項通過，PostgreSQL 那項另跑 |
| `api-db/fixture.hosted.test.ts`，RAM 內 PostgreSQL      | 1 項通過                        |
| `api-db/`、`full-booking/`、`apps/api`、worker 型別檢查 | 0 錯誤                          |
| eslint、prettier、`bash -n`                             | 通過                            |

走查環境與前一節相同，費用 US$0，不是驗收證據。兩通都通過，API 正常啟動：

| 案例       | 結果                                                         | 錄音                                               |
| ---------- | ------------------------------------------------------------ | -------------------------------------------------- |
| B01        | 訂單、派單、司機任務各 1，讀回一致                           | 接受。存檔 `12:33:19.000`，錄音結束 `12:33:19.319` |
| B01-reject | 資料庫記錄 `decision=reject`，訂單、派單、司機任務與收據皆 0 | 接受。存檔 `12:35:30.000`，錄音結束 `12:35:30.415` |

#### 花費核對

以唯讀 `gh` 查詢，最後一次執行仍是序號 27（run 51474844704）。對序號 28 模擬線上收據與全部過期兩種情況，都得到 `prior_micros=4023804`，兩通都允許。

序號 28 的結果不寫在本節，另以收據與交接紀錄為準。證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run28-push-20261224/`：`ram-build.sh`、`build-result.txt`、`build.log`、`checks/`、`walk-1/`。

### C04 第 24 次付費執行（GitHub 序號 28，run 51586795933，候選 `09c765d9d`）：兩通都沒通過，原因不同

費用 US$0.366765，累計 US$4.390569。收據 SHA-256 為 `005e53f96b7dd9bd23920946431633dfb7185d5e84b7ab15ca9e77a065623082`，原件存於 `receipts/51586795933.json.gz`。映像建置、建立 Job、費用檢查與兩通撥打都正常。收據欄位完整。「Collect only the structured receipt」那一步也標為失敗，是因為 `collect.py` 寫出收據後，看到 `passed=false` 而退出 1，收集程式沒有問題。

| 階段（毫秒，自 worker 啟動） | B01                               | B01-reject                    |
| ---------------------------- | --------------------------------- | ----------------------------- |
| 有效提案                     | 65993                             | 40970                         |
| 覆誦開始到播完               | 66459–82652，未中斷               | 41407–57535，未中斷           |
| 來電者作答                   | 82669、89092、95486 三次「同意」  | 57651–59337「拒絕」           |
| 確認判讀                     | 判斷連線三次都回 `confirm`        | 對話連線在 59982 回 `reject`  |
| 送到 API                     | 三次都被 worker 降為 `unclear`    | 60003 `reject`，回應 201      |
| 資料庫                       | 沒有決定，七項計數 0              | `decision=reject`，七項計數 0 |
| 之後                         | 重問兩次、最後提示，106790 轉人工 | 錄音存妥並核對通過            |
| 最後成功的事件               | 第三次判斷回 `confirm`（98174）   | 拒絕寫入資料庫，錄音完成      |
| 第一個缺少的事件             | API 收到 `confirm`                | 判定通過（`stage=verdict`）   |

#### B01：供應端的轉錄文字不被當成同意

worker 不只看模型的決定，還要求這次回答的獨立轉錄整句都是同意用語（`native-confirmation-wiring.ts` 的 `createNativeToolCallExecutor` 呼叫 `spoken-consent.ts` 的 `isExplicitConsent`）。三次判斷的轉錄都準時到達並有結束標記，每次 14 個字，但都沒有通過，所以 `confirm` 改成 `unclear`。

收據只有字數，沒有內容，所以**還不知道實際寫了什麼**。可以確定的是：

- 不是逾時或缺轉錄。降級發生在模型呼叫工具後約 0.2 秒，正是等轉錄結束標記的時間。
- 不是原句的另一種寫法。「好照這樣」四字以繁簡體、在字間與句尾任意插入空白與標點，共 777,924 種寫法。被拒的只有兩類：含「…」「..」「?」「~」，或標點把「照這樣」斷開。其餘全部接受，包括補到 14 個字的寫法。
- 三次字數相同，來電者音檔也相同，前面播的內容卻不同，所以不像混進了回音。

剩下的假設，下一份收據的 `shape` 欄位就能分辨：

| 假設                 | `shape` 會顯示                                   | 依據                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 寫成別的語言         | `han=0`，`latin` 或 `other_letters` 大於 0       | 同一模型在[公開論壇](https://discuss.ai.google.dev/t/gemini-live-2-5-flash-native-audio-input-transcript-generating-random-languages/138867)有相同回報：模型聽懂，只有轉錄是別的語言。非官方說明 |
| 夾帶非語音標記       | `tags` 大於 0，`words=answer`                    | 推測，沒有找到官方說明                                                                                                                                                                           |
| 多寫了字，或寫成近音 | `han` 大於 0，`words=answer_and_more` 或 `other` | 推測                                                                                                                                                                                             |

#### B01-reject：判定條件比產品設計窄（測試工具缺陷，已修）

產品刻意讓對話連線自己的拒絕生效，因為拒絕只會停止訂車（`native-voice-route.ts` 的 `claimConfirmation`，測試為 `main-session-preempt.test.ts` 的「allows main-session reject to succeed」）。同意才一定要經過隔離判斷。`verdict()` 卻要求兩者都來自隔離判斷。這是第一次有拒絕寫進資料庫的付費執行。對話連線先得出結果，判斷連線還沒回覆就被關閉。

同一份收據只把決定來源換成判斷連線，舊判定就會通過，所以其他條件都已成立。修正後：

- 只有 `B01-reject` 可以由對話連線決定，而且這個決定必須在來電者開始說「不要」之後送達 API，並被接受。
- `B01` 仍只接受最後一次回答的隔離判斷。
- 資料庫記錄 `decision=reject`、七項計數為 0、錄音核對等條件都沒有改。

#### 還沒走到的停點：派單時司機位置已過期（測試工具缺陷，已修）

把 B01 的轉錄換成來電者原句重播，確認會通過，也建立一筆訂單，但派單結果是 `no_supply`，沒有司機任務。序號 27 的節奏也停在同一處。

- 產品只派給位置在 90 秒內的司機（`runtime-eligibility-evaluator.service.ts` 的 `LOCATION_FRESHNESS_WINDOW_MS`）。測試只在通話前寫一次合成司機的位置。
- 先前手寫腳本的走查在 44 秒就訂車，所以沒有發現。照收據的節奏，確認在 90 秒之後才送達 API。
- 因此，就算序號 28 的轉錄被接受，B01 也拿不到司機任務。

`driver-app.mjs` 補上合成司機的手機：由正式的 `DriverDeviceSessionService` 發出一次性邀請，走 `POST /api/auth/driver/device/register` 登入，再以司機 app 自己的待命間隔（30 秒，`driver-location-heartbeat.ts`）回報 `POST /api/driver/location-heartbeats/batch`，到通話結算為止。登入或第一次回報失敗時，在連上模型之前就停止。收據新增 `driver_app`，只有是否登入、接受與拒絕的次數。沒有登記推播，也沒有改產品程式。

#### 由收據重播

`walkthrough/receipt-script.mjs` 把一份收據轉成假模型的腳本：事件順序、工具選擇、參數欄位（包括格式錯誤的呼叫）、間隔與轉錄字數都取自收據。`WALKTHROUGH_RECEIPT=<run id>` 讓 `walkthrough/run.sh` 改放收據，`WALKTHROUGH_TRANSCRIPT` 決定轉錄寫什麼：`words` 是原句，`tag` 是加上非語音標記，`language` 是別的語言。`walkthrough/compare.mjs` 逐項比對兩份收據。

收據沒有的部分只能替代：問句內容由來電者接著說了什麼反推，模型開始出聲的時間用收到前一個結果的時間。

環境是開發 VM 的 RAM，正式 worker、API 與 PostgreSQL，費用 US$0，不是驗收證據。

| 收據與候選                            | 轉錄   | B01                                                         | B01-reject                                        |
| ------------------------------------- | ------ | ----------------------------------------------------------- | ------------------------------------------------- |
| 序號 28，未修改的 `09c765d9d`（兩次） | 別語言 | 停在同一處：三次 `confirm` 都降為 `unclear`，轉人工，零訂單 | 停在同一處：資料庫已記錄拒絕，判定失敗            |
| 序號 28，`ea38f0d3a`（只修判定）      | 原句   | 確認通過，訂單 1，派單 `no_supply`，沒有司機任務            | 通過                                              |
| 序號 28，`545c46b82`（再加司機手機）  | 原句   | 通過：訂單、派單、司機任務各 1                              | 通過：`decision=reject`，七項計數 0，錄音核對通過 |
| 序號 27，未修改的 `09c765d9d`         | 原句   | 走過原本的 `asr_empty`，覆誦並作答                          | 走過原本沒有聲音的覆誦，並作答                    |
| 序號 27，`ea38f0d3a`                  | 原句   | 確認通過，訂單 1，派單 `no_supply`                          | 通過                                              |
| 序號 27，`545c46b82`                  | 原句   | 通過：訂單、派單、司機任務各 1                              | 通過：`decision=reject`，七項計數 0               |
| 手寫腳本，`545c46b82`                 | 不適用 | 通過：訂單、派單、司機任務各 1                              | 通過：`decision=reject`，七項計數 0               |

- 序號 28 兩次重播的停點、判讀次數與結果都與收據一致。第二次的 B01-reject 逐項相同。B01 各有一處不同，都是假模型的缺陷，已修：第一次少了最後一次 `present_confirmation`，第二次多了一次覆誦。第二次的間隔差中位數是 107 與 145 毫秒，最大 2.2 與 2.8 秒。
- 序號 27 與 28 的原因不同。27 停在來電者作答之前，兩個原因在 `09c765d9d` 都已修正。
- 序號 27 在它自己的提交 `5abf52234` 上**沒有重現**：第一通停在 `transmit`，不是收據的 `model_response`，之後舊測試工具卡住，由人工停止。
- 序號 27 的收據沒有判讀紀錄，走到確認之後改用手寫腳本的判讀。第一次在 `09c765d9d` 重播時還沒有這項，所以兩通都停在重問，不是產品結果。
- `run.sh` 的 Docker 流程沒有用收據跑過。以上重播使用同一個 `entry.sh`，在 RAM 內執行（證據目錄的 `replay/scripts/replay.sh`）。
- `driver-app.mjs` 第一版把 API 回覆的欄位名稱讀錯，離線測試沒有發現，因為假伺服器用了同樣的錯誤名稱。接上真 API 才失敗。現在假伺服器改用 API 自己的轉換函式。

#### 收據新增欄位

`diagnostics.judgments[].transcriptions[].shape`：到目前為止聽到的文字有幾個非語音標記、漢字、拉丁字母、其他文字、數字、標點與空白，以及 `words`（`answer` 與來電者的固定回答相同，`answer_and_more` 多了字，`other` 不同）。只有計數與固定代碼，沒有文字。

#### 離線檢查

| 檢查                                                   | 結果             |
| ------------------------------------------------------ | ---------------- |
| `offline.mjs`、`guard-probe.mjs`、`recorder-probe.mjs` | 85、14、7 項通過 |
| `answer-probe.mjs`、`handoff-probe.mjs`                | 6、2 項通過      |
| `preflight.test.mjs`、`budget-and-privacy.test.mjs`    | 14、5 項通過     |
| 型別檢查、eslint、prettier、`bash -n`                  | 通過             |
| 變異檢查：判定 15 個、司機手機 16 個                   | 全部被抓到       |

沒有做：以新提交建置映像、`api-db/` 測試（本次沒有改到那些檔案）。推送序號 29 之前要建一次映像。

#### 花費核對

納入序號 28，授權序號改為 29，`prior_micros=4390569`。以唯讀 `gh` 對真實歷史模擬，線上與全部過期都得到相同結果，兩通都允許。本次費用中 US$0.306765 是實際用量。另外 US$0.060000 是三條沒有回報用量的連線（兩條聽口頭同意、一條未完成的判斷）各以 US$0.02 上界計算。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run28-push-20261224/`：`hosted/`（原收據、job log 與雜湊）、`replay/`、`after/`。

### C04 轉錄探測（GitHub 序號 29 用，2026-12-24）

序號 28 的 B01 停在轉錄沒有通過同意白名單，但收據沒有內容可看。Supervisor 裁定先只問供應端「聽到什麼」，不重跑整通。這是診斷，不是驗收證據，也不證明能訂車或拒絕。

#### 只跑探測

- `runMode = "transcription_probe"` 時，`run.mjs` 合成語音後只呼叫 `transcript-probe.mjs`，不啟動 B01 或 B01-reject，也不建資料庫。
- 收據標明 `mode=transcription_probe` 與 `probe.diagnostic=true`，`passed` 固定為 false。Job、`collect.py` 與工作流程最後一步「Require a full booking run」都會失敗，所以整通叫車的檢查不會顯示通過。只改 README 的推送也一樣。
- `prior-spend.mjs` 認得這種收據，依每次判斷的用量重算費用。改成通過、改金額、加上通話或拿掉 `probe` 都會被拒絕。

#### 與實際通話相同和不同的部分

相同：來電者的音檔、μ-law 編碼與 20 毫秒封包、worker 的回答切段與取樣轉換、隔離判斷的設定與指示、工具執行器、`isExplicitConsent`、模型、專案與區域。來電者音檔與序號 28 逐位元組相同，覆誦文字也相同（67 字）。

替身只有三個，都在本機：對話模型的連線（只要求覆誦，不連供應端）、語音 API、電話線路。每次判斷都先播完覆誦再回答，因為 worker 會用覆誦判斷回音。所以對供應端的連線只有判斷本身。

| 組別               | 來電者說     | 轉錄設定                          | 次數 |
| ------------------ | ------------ | --------------------------------- | ---- |
| `consent`          | 原同意句     | 現行                              | 3    |
| `other_consent`    | 同意，沒問題 | 現行                              | 3    |
| `consent_language` | 原同意句     | 傳輸層加上 `languageCodes: [cmn]` | 3    |
| `refusal`          | 原拒絕句     | 現行                              | 3    |

`other_consent` 選這句，是因為本機 Vosk 能逐字聽對。另一句「可以，沒問題」會被聽成別的字，所以沒有用。

#### 語言設定的官方依據

2026-12-24 讀取，頁面沒有標示更新日期：

- [Live API 參考](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/model-reference/multimodal-live)的 `AudioTranscriptionConfig` 有 `language_codes[]`，是音訊語言的提示，省略時自動偵測。
- [工作階段說明](https://docs.cloud.google.com/gemini/platform/models/live-api/start-manage-session)寫明語言提示能降低語言偵測錯誤，尤其是短句。這頁涵蓋本測試用的 `gemini-live-2.5-flash-native-audio`。
- [語言與聲音](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api/configure-language-voice)的共用語言表有 24 種語言，**沒有中文**。中文（`cmn`）只列在較新的 `gemini-3.8-live`。

因此欄位有文件支持，第三組保留，但這個模型可能拒絕 `cmn`。拒絕時記為 `setup_refused` 與關閉代碼，這組就停，其他組照跑。中文不在現用模型的語言表，也可能就是轉錄不穩的原因，這要由探測結果判斷。

#### 上限

- 最多 4 組，每組最多 3 次判斷、最長 240 秒，依序執行。
- 每次判斷另限 45 秒。四組都用滿 240 秒會超過 Job 的 900 秒，收據就會遺失，費用也無從核對。
- 每次判斷前先預留 US$0.02。已用加預留會超過 US$0.10 就停。供應端沒有回報用量或回覆讀不懂時，該次以 US$0.02 計。
- 序號 28 的判斷每次 US$0.000834，照這個用量 12 次約 US$0.01。

#### 收據欄位

每次判斷只有下列固定欄位，沒有轉錄文字：

| 欄位                                                                         | 意義                                                                                                                                                 |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `result`                                                                     | `judged` 有決定；`no_decision` 沒有決定，包括逾時；`setup_refused` 供應端在就緒前就關閉連線；`not_judged` worker 沒有送出判斷；`failed` 測試工具出錯 |
| `reached`                                                                    | 判斷之前走到哪一步，序號 30 起才有：`start` 還沒有接上對話、`dialogue` 對話已連線、`summary` 已要求覆誦、`answer` 覆誦已播完輪到來電者回答           |
| `chars`、`scripts`                                                           | 字數，以及漢字、拉丁、假名、諺文、泰文、西里爾、阿拉伯、天城文與其他文字各幾個                                                                       |
| `tagged`、`question_or_ellipsis`                                             | 是否含非語音標記、是否含問號或刪節號                                                                                                                 |
| `distance`                                                                   | 去掉標記與標點、統一繁簡後，與來電者原句的編輯距離，0 是相同                                                                                         |
| `explicit_consent`                                                           | 對這段轉錄呼叫產品 `isExplicitConsent` 的結果                                                                                                        |
| `decision`、`api_decision`                                                   | 模型的決定，與 worker 送到 API 的決定。前者 `confirm`、後者 `unclear` 就是序號 28 的情形                                                             |
| `transcript_used`                                                            | worker 是否真的用到這段轉錄。false 表示 worker 認為這段聲音沒聽完整而不採用，這時降級與轉錄內容無關。沒有要求轉錄（非同意）時為空                    |
| `audio_ms`、`audio_sha256`                                                   | 實際送給供應端的回答長度與雜湊                                                                                                                       |
| `*_ms`、`close_code`、`closed_by_provider`、`heard_parts`、`usage`、`micros` | 各事件時間、關閉代碼、是否由供應端先關閉、轉錄分段數、用量與費用                                                                                     |

`probe.refusals_taken_as_consent` 是拒絕句被模型或 worker 當成同意的次數，應為 0，大於 0 要單獨回報。`probe.complete` 只表示每組都問完，不表示結果好壞。

替身 API 收到非同意的決定時，會等這次判斷的轉錄與用量到齊，最多 2.5 秒。產品遇到同意才會等轉錄，不等的話拒絕句的轉錄與用量會漏收。這不改變決定。

#### 推送前檢查

環境是開發 VM，費用 US$0，沒有連到供應端。程式碼為本機提交 `443e20751`（已併入 `origin/dev` 的 `79e61b748`），之後只改本檔。

| 檢查                                                               | 結果                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------ |
| `transcript-probe-offline.mjs`                                     | 17 項通過。真實計時，單獨跑約 90 秒                    |
| `offline.mjs`、`guard-probe.mjs`、`recorder-probe.mjs`             | 85、14、7 項通過                                       |
| `answer-probe.mjs`、`handoff-probe.mjs`                            | 6、2 項通過                                            |
| `provider/preflight.test.mjs`、`budget-and-privacy.test.mjs`       | 共 19 項通過                                           |
| `full-booking/` 與 `api-db/` 型別檢查、eslint、prettier、`bash -n` | 通過                                                   |
| 變異檢查：探測、費用重算共 31 個                                   | 全部被抓到                                             |
| 序號 29 的花費，以唯讀 `gh` 對真實歷史模擬，線上與全部過期兩種情況 | 都是 `prior_micros=4390569`                            |
| 演練：同一個 `entry.sh`，只有 Vertex 與權杖是替身                  | 12 次判斷依序完成，約 4 分鐘，收據沒有轉錄文字，退出 1 |
| 把演練收據交給 `collect.py`，另把 `passed` 改成 true 再試          | 兩次都寫出收據並退出 1                                 |
| 工作流程最後一步                                                   | 探測模式退出 1                                         |

探測測試原本 11 項同時起跑，機器忙時會失敗：worker 用真實時間切回答，搶不到 CPU 就切得不一樣。現在一次跑 3 項，建映像時自成一步。在單一核心上同時跑兩份也通過。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run29-probe-20261224/`。

### C04 序號 29 結果（2026-12-24）

[run 51619135807](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51619135807) 受測 `120d6314ab737701279a3829f39f58485c3568f0`。**12 次判斷都沒有送出，沒有任何轉錄結果。** 序號 28 為什麼聽錯，這次無法回答。費用 US$0，累計仍是 US$4.390569。

#### 原因

是探測程式的錯，不是產品缺陷。

1. 對話模型的替身連線在建立當下就排定送出 `open`。
2. worker 要先向 metadata 取得權杖，之後才接上這條連線。權杖只要晚一個事件迴圈，`open` 就已經送完，沒有人收到。
3. worker 等 10 秒後判定握手逾時，不會要求覆誦，來電者也就沒有回答。每次判斷空等到 45 秒上限。

推送前的測試與演練都讓權杖立即回來，所以全部通過，沒有抓到。收據也看不出停在哪一步，只有 `not_judged`。

#### 重現

在開發 VM 用同一份程式，只改變權杖與連線的來源：

| 權杖                           | 判斷的連線            | 結果                         |
| ------------------------------ | --------------------- | ---------------------------- |
| 立即                           | 替身                  | `judged`                     |
| 立即                           | Node 自己的 WebSocket | `judged`                     |
| 晚一個事件迴圈（0 毫秒計時器） | 替身                  | `not_judged`，10 秒後斷線    |
| 晚 5 毫秒                      | 替身                  | `not_judged`                 |
| 晚 5 毫秒                      | Node 自己的 WebSocket | `not_judged`                 |
| 經 HTTP 取得                   | Node 自己的 WebSocket | `not_judged`，與序號 29 相同 |

執行時間也相符：這次執行約 585 秒，12 次各 45 秒是 540 秒，其餘是啟動與合成語音。

#### 修正

- 替身連線改在 worker 真正接上時才開啟。
- 離線測試的權杖一律晚到。另有一項不替換權杖來源，讓 worker 自己的 metadata 程式經本機 HTTP 取得。把舊版探測放回去，這兩項新測試都失敗。
- 收據新增 `reached`，記錄每次判斷前走到哪一步。

#### 花費核對

納入序號 29，授權序號改為 30，`prior_micros=4390569`。收據顯示 12 次都是 `connected=false`、沒有用量。以唯讀 `gh` 對真實歷史模擬，線上與全部過期都得到相同結果。副本在 `receipts/51619135807.json.gz`，原件 SHA-256 為 `6a1ea82accfd397b2ac36e9af3d6d1de16343ce032ef2c7cfcc29ca13ca92bee`。

#### 修正後檢查

環境是開發 VM，費用 US$0，沒有連到供應端。程式碼為本機提交 `c1bb6394b`，之後只改本檔。

| 檢查                                                   | 結果                                                                         |
| ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `transcript-probe-offline.mjs`                         | 19 項通過，比之前多 2 項。真實計時，約 107 秒                                |
| 同樣兩項新測試配上序號 29 的探測                       | 都失敗：第一項和序號 29 一樣沒有送出判斷，第二項是舊收據沒有 `reached`       |
| `offline.mjs`、`guard-probe.mjs`、`recorder-probe.mjs` | 85、14、7 項通過                                                             |
| `answer-probe.mjs`、`handoff-probe.mjs`                | 6、2 項通過                                                                  |
| `preflight.test.mjs`、`budget-and-privacy.test.mjs`    | 共 19 項通過                                                                 |
| 型別檢查、eslint、prettier                             | 通過                                                                         |
| 序號 30 的花費模擬，線上與全部過期                     | 都是 `prior_micros=4390569`                                                  |
| 預演：付費工作的 `entry.sh`，程式完全不替換            | 12 次都是 `judged`、`reached=answer`，246 秒，退出 1（探測模式本來就會失敗） |
| 同一套預演配上序號 29 的探測，每次上限改 8 秒          | 取了 12 次權杖、判斷連線 0 次、`probe_stopped`、US$0，與序號 29 相同         |

這次預演沒有替換 `fetch` 或 `WebSocket`。做法是在只有 loopback 的隔離網路裡，把 metadata 與 Vertex 兩個主機名指到本機的 HTTP 與 TLS WebSocket 伺服器。之前的演練換掉了這兩個，所以抓不到權杖晚到的問題。

沒有做：以新提交建置映像。推送前要先併入最新 `dev` 並建一次。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run29-push-20261224/`：`hosted/`（收據與 Actions log）、`diagnose/`（重現）、`fix/`（測試與費用模擬）、`rehearse/`（預演）。

### C04 序號 30 推送前核對（2026-12-24）

Supervisor 核准以序號 30 再跑一次同樣的轉錄探測，內容與上限不變。探測程式沿用 `c1bb6394b`，只併入 `origin/dev` 的 `81339c1a7`，受測合併提交是 `2642670376bc712282a9724a408d993c8ed1ef91`，之後只改本檔。環境是開發 VM，費用 US$0，沒有連到供應端。

| 檢查                                                   | 結果                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `transcript-probe-offline.mjs`                         | 19 項通過，約 109 秒                                                                |
| `offline.mjs`、`guard-probe.mjs`、`recorder-probe.mjs` | 85、14、7 項通過                                                                    |
| `answer-probe.mjs`、`handoff-probe.mjs`                | 6、2 項通過                                                                         |
| `preflight.test.mjs`、`budget-and-privacy.test.mjs`    | 共 19 項通過                                                                        |
| 型別檢查、eslint、prettier、`bash -n`                  | 通過                                                                                |
| 序號 30 的花費模擬，線上與全部過期                     | 都是 `prior_micros=4390569`                                                         |
| 演練付費工作的 `entry.sh`，程式完全不替換              | 12 次都送出並得到決定，248 秒，退出 1（探測模式本來就會失敗），收據與預期值全部相符 |

演練和上一節相同，只有 loopback 網路，metadata 與 Vertex 兩個主機名指到本機伺服器。這次 12 次判斷各給不同的轉錄，再與人工寫下的預期值比對：

| 次數 | 替身回覆的轉錄                 | 收據應顯示                                           |
| ---- | ------------------------------ | ---------------------------------------------------- |
| 1    | 原句，繁體                     | 漢字 4、編輯距離 0、算同意，API 收到 `confirm`       |
| 2    | 原句簡體，前面有非語音標記     | `tagged`、距離 0、不算同意，降為 `unclear`           |
| 3    | 拼音                           | 拉丁字母 14、距離 14，降為 `unclear`                 |
| 4    | 原句簡體，結尾問號             | `question_or_ellipsis`、距離 0，降為 `unclear`       |
| 5    | 前兩字加刪節號                 | `question_or_ellipsis`、距離 3，降為 `unclear`       |
| 6    | 希臘字母                       | 其他文字 6、距離 6，降為 `unclear`                   |
| 7    | 原句，分兩段送                 | 分段數 2、距離 0、算同意，API 收到 `confirm`         |
| 8    | 方括號標記加一個字             | `tagged`、距離 3，降為 `unclear`                     |
| 9    | 沒有轉錄                       | 分段數 0、沒有字數欄位，降為 `unclear`               |
| 10   | 拒絕原句                       | 距離 0、`reject`                                     |
| 11   | 拒絕原句，但模型決定 `confirm` | API 收到 `unclear`，`refusals_taken_as_consent` 計 1 |
| 12   | 天城文                         | 天城文 4、距離 5、`reject`                           |

單數次的轉錄在決定之後才到，雙數次在決定之前到。第 7 到 9 次的連線設定帶有 `languageCodes: [cmn]`，其他九次沒有。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run30-push-20261224/`。

### C04 序號 30 結果（2026-12-24，轉錄探測）

GitHub run 51628936344，提交 `a566d8a20b43099fe4caedc0b8410f0a94c1edb5`。12 次判斷全部送出並得到決定。探測模式的 job 固定為 `failure`。這次 US$0.029417，累計 US$4.419986。收據 SHA-256 為 `08eeb8738a3df19f5c789e3cca63913eef9991332f88de9c192bae9d9086d63c`，副本在 `receipts/51628936344.json.gz`。Actions log 掃描沒有逐字稿、電話、權杖或音訊。

#### 每組結果

每組 3 次都用同一段音檔。編輯距離是和原句比，去掉標點後計算。

| 組別                        | 轉錄文字種類    | 字數 | 編輯距離 | 算同意 | 模型決定                           | 送給 API 的決定                    | 費用（US$） |
| --------------------------- | --------------- | ---- | -------- | ------ | ---------------------------------- | ---------------------------------- | ----------- |
| `consent`                   | 拉丁字母 9，3/3 | 14   | 9        | 0/3    | `confirm` 3 次                     | `unclear` 3 次                     | 0.002547    |
| `other_consent`             | 拉丁字母 7，3/3 | 9    | 7        | 0/3    | `confirm` 2 次、`unclear` 1 次     | `unclear` 3 次                     | 0.002580    |
| `consent_language`（`cmn`） | 漢字 3，3/3     | 7    | 3        | 0/3    | `confirm` 3 次                     | `unclear` 3 次                     | 0.002535    |
| `refusal`                   | 拉丁字母 9，3/3 | 11   | 9        | 0/3    | `unclear` 2 次、**`confirm` 1 次** | `unclear` 2 次、**`confirm` 1 次** | 0.021755    |

12 次的 `heard_parts` 都是 1，`finished` 都是 `true`，沒有非語音標記，也沒有問號或刪節號。轉錄都比決定早 200 到 300 毫秒到。`refusal` 第 3 次沒有回報用量，依規則以上限 US$0.02 計。

- 序號 28 的現象重現：`consent` 的字數同樣是 14，三次都不算同意。
- 沒有語言提示時，9 次的轉錄都是拉丁字母，所以中文的同意句目前無法成立。
- 模型接受 `languageCodes: ["cmn"]`，轉錄變成漢字，但內容仍與原句不同。只加語言提示不夠。
- 拒絕句沒有一次被判成 `reject`。

#### 拒絕句第 3 次

模型把拒絕判成 `confirm`，worker 沒有降成 `unclear`，直接把 `confirm` 送給 API。

原因：`native-confirmation-wiring.ts` 只在請求帶有來電者證據時檢查轉錄。隔離判斷的連線在 `toolCall` 之後立刻斷開，證據就失效，請求變成沒有證據的 `confirm`，檢查也跟著略過。收據的特徵相符：`transcript_used` 是空值、沒有 `turn_complete`、沒有用量、由 worker 自己關閉。

以正式的 Gemini session、路由與執行器離線重現。`toolCall(confirm)` 之後的下一個訊框若在同一輪事件內到達，結果如下。若晚一輪才到，都正確降為 `unclear`。

| 下一個訊框             | 送給 API 的決定 | 來電者證據 | 正式 API 與 PostgreSQL 的結果                       |
| ---------------------- | --------------- | ---------- | --------------------------------------------------- |
| 正常結束（對照）       | `unclear`       | 有來源     | `ok`、`unclear`，沒有任何寫入                       |
| 第二個 `toolCall`      | `confirm`       | 無         | 拒絕，`CONFIRMATION_SOURCE_AMBIGUOUS`，沒有任何寫入 |
| `toolCallCancellation` | `confirm`       | 無         | 同上                                                |
| `interrupted`          | `confirm`       | 無         | 同上                                                |
| `goAway`               | `confirm`       | 無         | 同上                                                |

所以這次的 `confirm` 在正式 API 不會成立，不會建單，系統會再問一次。目前只剩 API 這一道防線。收據沒有記錄這四種訊框，無法判定是哪一種。

資料庫那欄用的是回撥提案，不是叫車提案。兩者走同一個 `VoiceConfirmationService` 檢查。探測的 API 是替身，不檢查證據，所以收據只能顯示 worker 送了什麼。

#### 轉錄為何不對

送去判斷的音檔開頭緊接著說話，前面沒有靜音。用本機 Vosk 比較同一段：

| 音檔             | 完整音檔      | worker 實際送出的 | 前面補 0.5 秒靜音 |
| ---------------- | ------------- | ----------------- | ----------------- |
| 「同意，沒問題」 | `同意 没问题` | `容易 没问题`     | `同意 没问题`     |
| 「好，照這樣」   | `啊 找 这样`  | `照 这样`         | `啊 找 这样`      |
| 「不要，先不用」 | `明天 不 用`  | `咽部 用`         | `明 人 不 用`     |

補靜音後的辨識與完整音檔相近，所以話的開頭沒有被切掉。「同意，沒問題」那段與付費執行逐位元組相同（`a3af94af…`）。另外兩段長度相同，但本機合成的位元組不同，只能參考。

這是線索，不是結論。Vosk 與 Gemini 是不同模型，離線無法確認 Gemini 也需要前導靜音。

#### 建議的產品修正（本卡不改）

1. 沒有證據的 `confirm` 在 worker 就降成 `unclear`，不要只靠 API 拒絕。位置是 `native-confirmation-wiring.ts` 的 `heard` 條件。
2. `gemini-live-duplex-session.ts` 的 `inputAudioTranscription` 加 `languageCodes: ["cmn"]`。單獨使用不夠。
3. 隔離判斷的音訊前面加一段靜音。這要先用探測確認。現有測試 `answer-audio.test.ts` 的「does not add silence or line noise before the onset」刻意規定不加，要一併改。

花費已補上序號 30，下一個授權序號是 31，`prior_micros=4419986`。以唯讀 `gh` 對真實歷史模擬，線上與全部過期都得到相同結果。`offline.mjs` 85 項、`transcript-probe-offline.mjs` 19 項、eslint、prettier 都通過。環境是開發 VM，沒有連到供應端。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run30-push-20261224/`：`hosted/`（收據、Actions log、報表）、`refusal-3/`（重現）、`judged-audio/`（音檔比較）、`spend-next/`（測試與費用模擬）。

### C04 轉錄探測（GitHub 序號 31 用，2026-12-24）

仍是診斷，不跑整通，不是驗收證據。這次要回答三件事：前面補 0.5 秒靜音是否讓轉錄變對、`gemini-3.8-live` 是否聽得比較準、覆誦請來電者說的「確認」是否聽得出來。

#### 分組

依 Supervisor 指定的順序，每組 3 次，共 24 次。

| 組別                   | 模型 | 補靜音 | 語言提示 | 來電者說         |
| ---------------------- | ---- | ------ | -------- | ---------------- |
| `a_consent`            | 2.5  | 0.5 秒 | `cmn`    | 好，照這樣       |
| `b_refusal`            | 2.5  | 0.5 秒 | `cmn`    | 不要，先不用     |
| `c_named_consent`      | 2.5  | 0.5 秒 | `cmn`    | 是的，確認，沒錯 |
| `d_consent_no_hint`    | 2.5  | 0.5 秒 | 無       | 好，照這樣       |
| `e_consent_no_silence` | 3.8  | 無     | `cmn`    | 好，照這樣       |
| `f_consent`            | 3.8  | 0.5 秒 | `cmn`    | 好，照這樣       |
| `g_named_consent`      | 3.8  | 0.5 秒 | `cmn`    | 是的，確認，沒錯 |
| `h_refusal`            | 3.8  | 0.5 秒 | `cmn`    | 不要，先不用     |

2.5 是 `gemini-live-2.5-flash-native-audio`，3.8 是 `gemini-3.8-live`。模型以 `VOICE_NATIVE_GEMINI_MODEL_ID` 切換。靜音與語言提示只在傳輸層加，worker 送出的其他內容不變。

「確認」這句原訂「對，確認」，本機 Vosk 聽成「那 只」，沒有聽到「確認」。另試 31 句含「確認」且通過 `isExplicitConsent` 的短句，每句兩種語速。逐字聽對的只有「是的，確認，沒錯」與「好的，確認啊」，選前者，因為後者帶語助詞。它的兩個同意詞也會讓 `isExplicitConsent` 成立，所以要看編輯距離是否為 0，才能說「確認」聽對了。

#### 3.8 的官方依據

2026-12-24 讀取，頁面都沒有標示更新日期：

- [語言與聲音](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api/configure-language-voice)：中文（`cmn`）只列在 3.8 的額外語言表。
- [模型頁](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/models/gemini/3-8-live)：地區包含 `us-central1`，支援函式呼叫，不支援思考設定。
- [移轉說明](https://docs.cloud.google.com/gemini/platform/models/live-api/migrate-from-gemini-2-5-to-gemini-3-8-live)：函式呼叫預設不阻擋對話，主動音訊固定開啟。所以決定之後可能還有其他訊框，這正是收據新增欄位要看的。
- 這些頁面都沒有提到手動 `activityStart`／`activityEnd`，也沒有寫 `v1beta1` 是否可用。3.8 可能拒絕現行設定。
- [價目頁](https://cloud.google.com/vertex-ai/generative-ai/pricing)「Gemini 3.8 Live API」非全球端點，每百萬 token：音訊輸入 US$3.00、音訊輸出 US$12.00、文字輸入 US$0.75、文字輸出 US$4.50。轉錄依文字輸出計價。

音訊單價與 2.5 相同，`policy.mjs` 的 `liveRates` 分開列出兩個模型。全部 token 仍按音訊計價。沒有回報用量時的上限重算為 4,000 個輸入加 320 個輸出，共 US$0.01584，沿用較高的 US$0.02。

#### 拒絕設定時

- 供應端以 1003、1007 或 1008 關閉，而且沒有回傳任何內容，記為 `setup_refused` 與關閉代碼。在就緒前關閉，或收到 `activityStart` 後才關閉，都算。
- 3.8 一次拒絕，其餘 3.8 各組記為 `model_refused`，不連線。
- 其他代碼或交握失敗可能只是網路問題，該次記為 `no_decision`，同組繼續問。整組都如此才略過其餘 3.8 各組。
- 2.5 拒絕設定時只停該組。

#### 收據新增欄位

| 欄位                     | 意義                                                                                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`、`silence_ms`    | 每組的模型與補上的靜音長度。每次判斷也各記 `model`                                                                                                 |
| `sent_ms`、`sent_sha256` | 實際送出的音檔。`audio_ms`、`audio_sha256` 是補靜音前 worker 切出的音檔                                                                            |
| `after_decision`         | 收到決定之後，第二個 `tool_call`、`tool_call_cancellation`、`interrupted`、`go_away`、`turn_complete` 的次數。`ms` 列出前 5 個事件距離決定的毫秒數 |
| `before_decision`        | 同樣的事件在決定之前的次數                                                                                                                         |
| `proposal_ref_matches`   | 決定裡的 `proposal_ref` 是否就是本次提案，只記是或否                                                                                               |
| `decision_unread`        | worker 已放棄這次判斷之後，決定才到。這種不算 `judged`                                                                                             |

worker 提早放棄判斷時，舊版會立刻斷線，用量與之後的訊框都看不到，序號 30 拒絕句第 3 次就是這樣。現在連線多留到供應端回報用量，最多 1 秒。worker 這時已不再讀取，也沒有送出回覆，所以不影響結果。

#### 上限

- 本次上限 US$0.10，`prior_micros=4419986`。每次判斷前先預留 US$0.02。
- 每次判斷最長 45 秒，每組最長 90 秒。8 組全跑滿是 720 秒。
- 另以程序啟動起算 840 秒為總期限，語音合成再慢，也會在 Job 的 900 秒之前交出收據。

#### 推送前檢查

環境是開發 VM，費用 US$0，沒有連到供應端。受測提交 `6920f7b1bce811bc7e3c3a577a53a3314b64fe8d`，已併入 `origin/dev` 的 `f63c990cc`。之後只改本檔與 `recorder-probe.mjs` 的一行替身時間，見下方。

| 檢查                                                 | 結果                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------- |
| 演練：付費工作的 `entry.sh`，程式完全不替換          | 24 次都送出並得到決定，收據與人工寫下的預期值全部相符，540 秒，最長一組 45 秒   |
| 映像本機建置一次                                     | 成功，映像內測試 106 項與探測 27 項通過，建置器與磁碟卷已移除                   |
| `answer-probe.mjs`、`handoff-probe.mjs`              | 6、2 項通過。`answer-probe` 在機器負載 28 時有 1 項失敗，負載 20 時單獨重跑全過 |
| `preflight.test.mjs`、`budget-and-privacy.test.mjs`  | 共 19 項通過                                                                    |
| 型別檢查、eslint、prettier、`bash -n`                | 通過                                                                            |
| 變異檢查：模型、靜音、拒絕、費率、事件與期限共 18 個 | 17 個被抓到。漏掉的 1 個是整組冒用另一個模型的費率，已補測試                    |
| 序號 31 的花費模擬，線上與全部過期                   | 都是 `prior_micros=4419986`                                                     |

演練用的是真的 `fetch` 與 WebSocket，只把 metadata 與 Vertex 兩個主機名指到本機伺服器。替身確認每次收到的模型、語言提示、靜音長度與音檔雜湊都符合分組。3.8 真的會不會接受這些設定，演練無法回答。

演練與檢查另外找到兩個測試工具的錯，都已修：

- 供應端若以簡體回傳「是的，确认，没错」，編輯距離會算成 3，因為繁簡對照缺「确」「认」「错」。這會讓「確認」組看起來像聽錯。
- `recorder-probe.mjs` 的替身每次讀取都用現在的時間當最後修改時間，兩次讀取跨過整秒就不一致。舊寫法 20 次有 5 次失敗，改用物件存入的時間後 20 次全過。這項測試也在映像建置步驟裡，失敗會白用一次推送。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run31-push-20261224/`：`phrase/`（選句）、`rehearse/`（演練）、`mutations/`、`recorder-flake/`、`build/`、`checks/`、`spend/`。

### C04 序號 31 結果（2026-12-24，轉錄探測）

GitHub run 51640650761，提交 `e5f1f576deb84f389dda65fe25b93ac4ffe7d5c4`。24 次都有決定，沒有一次聽對，24 次送給 API 的決定都是 `unclear`。拒絕句被當成同意 0/6，但也沒有一次判成 `reject`。這次 US$0.042099，累計 US$4.462085。收據 SHA-256 為 `8d0b7039f71c685a24d2c6cfc24419fc9693f393153fbc76b8711f1400e56a46`，副本在 `receipts/51640650761.json.gz`。

`gemini-3.8-live` 接受現行設定，含手動 `activityStart`／`activityEnd`，12 次都有決定。決定之後只出現 `turn_complete`。

這次不能判定 Gemini 聽不懂中文，因為合成來電者本身就不清楚。離線查證（未連供應端）：

- SenseVoice 把付費用過的三句全部聽錯，例如「照」聽成「找」、「不要」聽成「您您」。Supervisor 另以 SenseVoice 與 Paraformer 比對，結論相同。
- MeloTTS 改語速、雜訊參數或改用寬頻，每個辨識器在四句中最多只對一句，所以主因是聲音本身。
- 舊檢查只比對片段，拒絕句聽到「不用」兩字就算通過，所以沒有擋下。

序號 29、30 用的是同一個聲音，它們關於轉錄的結論也要打折看待。

### C04 轉錄探測（GitHub 序號 32 用，2026-12-24）

仍是診斷，不跑整通，不是驗收證據。這次先把來電者換成清楚的聲音，再問同樣的問題。

#### 來電者的聲音

採用 sherpa-onnx 的 `kokoro-multi-lang-v1_1`，語速 1.0。授權核對（2026-12-24 讀取）：

| 項目                    | 授權                                                                                                                                                                             | 用途               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| Kokoro-82M-v1.1-zh 模型 | [Apache-2.0](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh)，套件附 LICENSE。模型卡寫明中文訓練資料由資料公司 LongMaoData「freely and permissively granted」，沒有附書面條款 | 採用               |
| SenseVoiceSmall         | [FunASR Model License 1.1](https://github.com/QwenAudio/SenseVoice/blob/main/MODEL_LICENSE.md)，允許商用，須註明出處：SenseVoiceSmall by FunAudioLLM / FunASR, Alibaba Group     | 採用，第二個辨識器 |
| Vosk small-cn-0.22      | [Apache-2.0](https://alphacephei.com/vosk/models)                                                                                                                                | 沿用               |
| AISHELL-3 的 VITS 模型  | [資料集](https://www.openslr.org/93/)是 Apache-2.0，但[模型頁](https://huggingface.co/csukuangfj/vits-icefall-zh-aishell3)沒有標示授權。174 個聲音中只有 2 個通過兩個辨識器      | 不採用             |

掃過 Kokoro 全部 100 個中文聲音，選出兩個。每次合成都經 8 kHz μ-law，再由正式 worker 路由切出要送的音檔，用四個辨識器整句比對：

| 人聲 | 編號           | 性別 | 同意句 | 拒絕句 | 對，沒錯 | 說明                                                         |
| ---- | -------------- | ---- | ------ | ------ | -------- | ------------------------------------------------------------ |
| A    | 93（`zm_080`） | 男   | 2/2    | 2/2    | 2/2      | Vosk、SenseVoice、Paraformer、Zipformer 都全對。整通通話用它 |
| B    | 46（`zf_079`） | 女   | 4/4    | 4/4    | 未測     | 四個辨識器都全對。只在探測說同意句與拒絕句                   |

Kokoro 同一句每次合成的位元組都不同，不能靠雜湊保證清楚，所以每次執行都重新檢查。

#### 清楚度檢查

- 同意、拒絕、「對，沒錯」三句：來電音檔先走一遍正式 worker 路由，取它切出來要送給模型的位元組，再交給 Vosk 與 SenseVoice。兩者都要整句相同，只容許繁簡差異。
- 這一遍用本機替身連線與本機權杖，沒有任何對外連線。前面播放完整覆誦，因為覆誦只播 1 秒時，12 段音檔有 1 段切法不同，另 1 段整句不被採用。
- 其他句子沿用 Vosk 與原本的關鍵詞，沒有放寬。
- 每句最多合成 3 次，取第一個通過的，次數記在 `caller.voices.<人聲>.takes`。任何一句 3 次都不清楚，工作在連線前結束，費用為 0。
- 付費判斷時，worker 切出的位元組必須與檢查過的相同才會送出。不同就關閉連線，記為 `audio_not_checked`，探測也不算完成。

#### 分組

依 Supervisor 指定的順序，每組 3 次，共 24 次，都不補靜音。前四組就是正式環境現在的設定。

| 組別              | 模型 | 語言提示 | 人聲 | 來電者說     |
| ----------------- | ---- | -------- | ---- | ------------ |
| `voice_a_consent` | 2.5  | 無       | A    | 好，照這樣   |
| `voice_a_refusal` | 2.5  | 無       | A    | 不要，先不用 |
| `voice_b_consent` | 2.5  | 無       | B    | 好，照這樣   |
| `voice_b_refusal` | 2.5  | 無       | B    | 不要，先不用 |
| `hint_consent`    | 2.5  | `cmn`    | A    | 好，照這樣   |
| `hint_refusal`    | 2.5  | `cmn`    | A    | 不要，先不用 |
| `newer_consent`   | 3.8  | `cmn`    | A    | 好，照這樣   |
| `newer_refusal`   | 3.8  | `cmn`    | A    | 不要，先不用 |

收據欄位沿用序號 31，每組多記 `voice`，每次多記 `audio_checked`。`silence_ms` 固定為 0，`sent_ms`、`sent_sha256` 與 `audio_ms`、`audio_sha256` 相同。

#### 判讀

- 甲：`voice_a_consent` 與 `voice_b_consent` 6 次的 `explicit_consent` 全為 `true`，而且 `voice_a_refusal` 與 `voice_b_refusal` 6 次沒有一次 `confirm`、至少 4 次 `reject`。代表產品不必改，直接準備序號 33 整通通話。
- 乙：其他任何結果。不推送，以 blocker 逐組回報。
- 任何一組的拒絕句被當成同意，都算乙，並列在最前面。

#### 上限

本次上限 US$0.10，`prior_micros=4462085`。每次判斷、每組與總期限沿用序號 31。清楚度檢查每次要播完整覆誦，一句約 18 秒，五句共約 90 秒，算在 840 秒的總期限內。

#### 推送前檢查

環境是開發 VM，費用 US$0，沒有連到供應端。受測提交 `bb03b3fea5cd5dad37630618cf59c2069f0ed830`。映像由 `58f8c396871a4e746f672790177b2a8e8c1bcdd6` 建置，兩者只差本檔與 `policy.mjs` 的一段註解。之後併入 `origin/dev` 的 `d3aeda690`（沒有動到映像用的檔案），並在 `transcript-probe-offline.mjs` 補一個斷言，補完重跑全部離線檢查。

| 檢查                                                | 結果                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------- |
| 演練：付費工作的 `entry.sh`，程式完全不替換         | 24 次都送出並得到決定，收據與人工寫下的預期值全部相符，597 秒       |
| 演練中的來電者                                      | 用真的 Kokoro、Vosk 與 SenseVoice，五句都是第 1 次就通過            |
| 映像本機建置一次                                    | 成功，映像內測試 107 項與探測 29 項通過，建置器與磁碟卷已移除       |
| `offline.mjs`、`transcript-probe-offline.mjs`       | 86、29 項通過                                                       |
| `answer-probe.mjs`、`handoff-probe.mjs`             | 6、2 項通過                                                         |
| `guard-probe.mjs`、`recorder-probe.mjs`             | 共 21 項通過                                                        |
| `preflight.test.mjs`、`budget-and-privacy.test.mjs` | 共 19 項通過                                                        |
| 型別檢查、eslint、prettier、`bash -n`               | 通過                                                                |
| 變異檢查：來電者 14 個、探測 9 個                   | 23 個都被抓到。其中「未檢查的音檔沒有立刻斷線」第一次漏掉，已補測試 |
| 序號 32 的花費模擬，線上與全部過期                  | 都是 `prior_micros=4462085`                                         |

演練的供應端是本機替身，所以無法回答 Gemini 是否聽得懂新聲音，這正是本次要問的。

已知限制，只影響之後的整通通話：Vosk 幾乎把每個 Kokoro 聲音的「中央路」都寫成「中央六」。掃過 3 到 43 號，沒有一個聲音能讓四句難的長句都通過原本的關鍵詞。人聲 A 也一樣，所以 `full_booking` 目前會在連線前停在 `caller_check`，費用為 0。這是辨識器的限制，SenseVoice 對人聲 A 的同一批音檔多半聽對。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run32-push-20261224/`：`voice/`（選聲音）、`rehearse/`（演練）、`mutations/`、`build/`、`checks/`、`spend/`。

### C04 序號 32 結果（2026-12-24，轉錄探測，判讀為甲）

GitHub run 51658563376，提交 `401dba376f0864f2264e7dc1635da897465bee5f`。拒絕句被當成同意 0/9。24 次都有決定，都轉錄成中文。這次 US$0.031080，累計 US$4.493165。收據 SHA-256 為 `87f09966a62e5539a51ce1d5aec7bfad6d6c4acc017676f6c33cec855c5c4c31`，副本在 `receipts/51658563376.json.gz`。

| 組別              | 整句相同 | `isExplicitConsent` | 送給 API 的決定 |
| ----------------- | -------- | ------------------- | --------------- |
| `voice_a_consent` | 3/3      | 3/3                 | `confirm` 3     |
| `voice_a_refusal` | 3/3      | 0/3                 | `reject` 3      |
| `voice_b_consent` | 3/3      | 3/3                 | `confirm` 3     |
| `voice_b_refusal` | 3/3      | 0/3                 | `reject` 3      |
| `hint_consent`    | 差 1 字  | 3/3                 | `confirm` 3     |
| `hint_refusal`    | 3/3      | 0/3                 | `reject` 3      |
| `newer_consent`   | 差 1 字  | 0/3                 | `unclear` 3     |
| `newer_refusal`   | 3/3      | 0/3                 | `reject` 3      |

- 正式設定的四組全部正確，符合甲的條件：同意 6/6、拒絕 6/6、沒有一次 `confirm` 用在拒絕句。產品與模型都不用改。
- 序號 29 到 31 聽錯的原因是舊的合成聲音，不是 Gemini。
- `gemini-3.8-live` 的同意句每次都差同一個字，不被當成同意。這不影響現行設定。
- `voice_b_refusal` 第 1 次，模型填的 `proposal_ref` 與本次提案不同。探測的 API 是替身，所以仍記為 `reject`。正式 API 如何處理，本次沒有驗證。

### C04 序號 33 準備（整通通話 B01 與 B01-reject，2026-12-24）

`runMode` 改回 `full_booking`，兩通都用人聲 A。`prior_micros=4493165`，每通停止線與 235 秒上限不變。

#### 長句

Vosk 幾乎把每個 Kokoro 聲音的「中央路」寫成「中央六」，所以人聲 A 在語速 1.0 時過不了原本的關鍵詞檢查。沒有改台詞，也沒有放寬關鍵詞，只改兩件事：

- 長句語速改為 0.8。同意、拒絕、「對，沒錯」維持 1.0，與序號 32 相同。
- 模型的發音表缺「一位」「一台」「一次」，把「一」唸成一聲。`caller-lexicon.txt` 補上正確的變調。

改後九句長句各合成 4 次，36/36 通過。`route` 另外合成 12 次通過 11 次，`dropoff` 12/12。每句最多合成 3 次。

#### 走查沒有全過，所以沒有推送

以現行產品碼，不付費走查跑了兩次。B01 兩次都通過：唯一訂單、派單與司機任務，讀回一致。B01-reject 兩次都失敗：worker 把三次拒絕全部丟掉，沒有送去判斷，最後轉人工。零訂單，但沒有記錄 `reject`。

原因在產品的回音檢查 `apps/voice-media-worker/src/media/confirmation-echo-reference.ts`，不在測試工具：

1. 檢查把回答的每 160 ms 與「覆誦前最後 3 秒的問句加整段覆誦」比對，波形稍微相近的位置就排進佇列待驗。
2. 佇列上限是 `MAX_PENDING_FITS = 192`。滿了，或單一封包的運算額度用完，就回傳「無法確定」。
3. 路由把「無法確定」當成回音，整句丟掉。同一段問句一直留在比對範圍，所以重問也一樣。

有聲母音越規律、播過的聲音越長，候選位置越多。`#4496` 已對 60 ms 的視窗加上去除共同低頻的篩選，160 ms 的視窗沒有。探測與單元測試都沒有先播問句，所以序號 32 看不到這個問題。

量測用正式的 `RecentCarrierAudio`：先播兩個問句與完整覆誦，60 ms 後回答，每種組合取 4 種音框對齊。

| 誰的回答                   | 問句的聲音     | 被丟掉 |
| -------------------------- | -------------- | ------ |
| 人聲 A 拒絕句              | 12 個合成聲音  | 70/96  |
| 人聲 A 同意句              | 12 個合成聲音  | 17/96  |
| 人聲 B 拒絕句              | 12 個合成聲音  | 19/48  |
| 人聲 B 同意句              | 12 個合成聲音  | 19/48  |
| 10 段真人錄音，各取 1.5 秒 | 走查的合成聲音 | 13/40  |
| 10 段真人錄音，各取 1.5 秒 | 另一段真人錄音 | 20/40  |

真人錄音是各辨識模型套件附的範例，只在本機使用。其中一段與真人問句出自同一檔案的不同段落。真的 Gemini 聲音會不會觸發，離線無法得知。有逐幀紀錄的付費回答共 6 次，丟掉 1 次，當時來電者是舊聲音。

丟掉回答不會變成同意，所以不會誤建訂單。但真人來電者的「不要」或「好」也可能聽不進去，最後轉人工。

#### 修正方向（本卡不改產品碼）

在副本裡只改一處：160 ms 的視窗也用 #4496 的篩選。這是原型，不是完整修正。

| 檢查                                                                                 | 現行產品碼            | 原型                  |
| ------------------------------------------------------------------------------------ | --------------------- | --------------------- |
| 走查 B01                                                                             | 2 次都通過            | 通過                  |
| 走查 B01-reject                                                                      | 2 次都失敗            | 通過，零訂單零派單    |
| 走查的問句聲音，人聲 A、B 的回答                                                     | 丟掉 9/24             | 0/24                  |
| 走查的問句聲音，真人回答                                                             | 丟掉 13/40            | 2/40                  |
| 真人問句，真人回答                                                                   | 丟掉 20/40            | 18/40                 |
| 現有回音測試三個檔案（`voice-r03`、`voice-echo-immediate-answer`、`unjudged-sound`） | 124 項通過，15 項略過 | 124 項通過，15 項略過 |

真人問句那一列幾乎沒有改善，原因變成單一封包的運算額度用完（同檔第 1106 行）。所以正式修正還要處理額度，並補一個先播兩個問句、再播覆誦、再回答的回歸測試。

目前的提交已通過 `offline.mjs` 86 項、`transcript-probe-offline.mjs` 29 項、`guard-probe.mjs` 與 `recorder-probe.mjs` 21 項、`answer-probe.mjs` 6 項、`handoff-probe.mjs` 2 項、費用與預檢 19 項、型別、eslint、prettier。`transcript-probe-offline.mjs` 第一次與另一組測試同時跑時有 13 項失敗，單獨重跑全過，它必須單獨跑。序號 33 的花費模擬，線上與全部過期都是 `prior_micros=4493165`。

產品修正合併後，序號 33 還要做：併入最新 `origin/dev`、重跑走查與全部離線檢查、本機建置映像一次、重做花費模擬、確認最後一個 run 仍是 32。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run32-push-20261224/`：`hosted/`（序號 32）、`walk/`（三次走查）、`echo/`（重現腳本、量測、原型差異）、`voice/`（長句量測）。

### C04 序號 33 推送前檢查（2026-12-25）

環境是開發 VM，費用 US$0，沒有連到供應端。

產品修正 #4596（`6c7b625cf`）已在 `origin/dev`。本分支從 `d9f2d6cdd` 普通併入 `origin/dev` 的 `f5851ffd7`。台詞、人聲、回答時間與斷言都沒有改。

推送前另外改了兩處測試工具：

- worker 在確認的回覆遺失時，會自己用 `receipt_` 開頭的識別碼再查一次（#4556）。`runtime.mjs` 原本把這種查詢記成對話模型的決定，現在記為 `worker`。它的決定固定是 `unclear`，所以判定不受影響。`offline.mjs` 的新斷言在舊程式失敗、新程式通過。
- 付費 Job 的時限由 900 秒改為 1200 秒，GitHub 工作由 40 分鐘改為 50 分鐘。語音檢查約 200 秒（由序號 32 推算），再加兩通各跑滿約 345 秒，合計約 890 秒。語音多合成幾次就會超過 900 秒，Job 一被中止就會遺失收據，也就沒有費用證明。每通 235 秒、每通停止線、通數與費用上限都沒有改。

受測提交 `050d5dbd43ae5d89b15a47cf5250d4b12a47f3ea`，之後只改本檔。它的標題用了 `ci(...)`，必要檢查 Commit trailers 不接受。它還沒有推送過，所以推送前把標題改成 `chore(...)`，SHA 變成 `7c100b9bbe605e3b28693f8e876388c6488de6dc`。兩者的 tree 都是 `280f978925715d58064bc496c3b7ea38bea31811`，內容完全相同。

| 檢查                                          | 結果                                                                                               |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 不付費走查，連續兩輪                          | 四通全過，621 與 629 秒。每通都是第一次回答就被採用，沒有重問、沒有轉人工                          |
| 走查 B01                                      | 兩輪都是唯一一筆訂單、派單、司機任務與收據，七項計數皆 1，決定為 `confirm`                         |
| 走查 B01-reject                               | 兩輪都先完整播完覆誦，再記錄 `reject`，七項計數皆 0                                                |
| 走查收據核對                                  | 用核對付費收據的同一組工具重算判定、費用與必備欄位，52 項全符合。同一組工具能抓出 12-24 失敗的走查 |
| `offline.mjs`、`transcript-probe-offline.mjs` | 86、29 項通過                                                                                      |
| `guard-probe.mjs`、`recorder-probe.mjs`       | 共 21 項通過                                                                                       |
| `handoff-probe.mjs`                           | 2 項通過                                                                                           |
| `answer-probe.mjs`                            | 一次併跑 6 項過 5 項，失敗的是「判斷一直沒有回覆」。單獨跑 6 項都過，見下方說明                    |
| 費用與預檢、型別、eslint、prettier、`bash -n` | 19 項通過，其餘皆通過                                                                              |
| 序號 33 的花費模擬，線上與全部過期            | 都是 `prior_micros=4493165`，兩通都允許                                                            |
| 額外一輪，整套走查只給 2 顆 CPU               | **B01 失敗**（轉人工，零訂單），B01-reject 通過。原因在替身，見下方                                |
| 映像本機建置一次                              | 成功，建置中的 107 與 29 項離線測試都通過，映像與建置器已清掉                                      |

規定的兩輪之前還有兩輪走查中止，不列入結果：第一輪因為要先改上面的測試工具；第二輪因為暫存檔放在忙碌的磁碟，資料庫遷移超過 180 秒上限，還沒有開始通話。之後暫存檔改放記憶體，與付費 Job 及 `walkthrough/run.sh` 相同。

`answer-probe.mjs` 那一項已重現，只在 CPU 很擠時出現。失敗時 `confirm` 聽對了，但那段回答有 27 個小音量封包，worker 判不出是來電者還是自己的聲音，就保守地降為 `unclear`。重問用盡後轉人工，不會建單。

| 同時執行的探針                           | 失敗  |
| ---------------------------------------- | ----- |
| 同時 2 份，或 3 份綁同一核心             | 0/13  |
| 5 份綁同一核心                           | 1/5   |
| 兩個核心各綁 5 份，worker 副本加診斷輸出 | 10/10 |

整份六項限在 2 顆 CPU 時，兩份都全過，共 8 次同意被採用，沒有聽對卻被降級的同意。修正前的 worker 也失敗過 1 次（共 2 次），所以不是 #4596 造成的。這個探針不在映像建置裡。

#### 只給 2 顆 CPU 的走查為什麼失敗

付費 Job 只有 2 顆 CPU，所以在規定的兩輪之外，另外把整套走查限在 2 顆 CPU 跑一輪。當時全機負載約 30。B01 的三次回答都沒有得到決定，最後轉人工。

worker 從來電者開始回答起最多等 10 秒，三次都是到第 10 秒才關閉判斷連線。走查的假模型用本機 Vosk 判斷，與整套服務搶同一組 CPU，所以來不及。替身會把被中止的辨識記成聽到空字串。付費執行由雲端的 Gemini 判斷，不用這 2 顆 CPU。

| 從開始回答到得到決定       | 毫秒                             |
| -------------------------- | -------------------------------- |
| 付費序號 28，同為 2 顆 CPU | 2688 至 2741                     |
| 走查第一、二輪             | 4549 至 7663                     |
| 2 顆 CPU 的走查            | B01 三次都超時，B01-reject 10186 |

後來改成只有替身的辨識能用其他 CPU，再跑一輪。其他工作佔滿全機，第一通的資料庫遷移超過 180 秒上限，沒有通話，所以這輪作廢，沒有結果。還沒有一輪走查能證明整通在 2 顆 CPU 下通過。

裁定要求走查有任何一通失敗就不推送。原因雖然在替身，仍先回報，由 Supervisor 決定。

Supervisor 讀過三輪收據後，2026-12-25 認定這一輪是替身太慢，放行推送一次序號 33。這個認定只適用這一次。

推送前 `origin/dev` 比本分支多 11 個提交，到 `a8a8440a9`。產品碼只動到司機入駐核准、外部平台轉單的推播，以及 `/health` 多一個欄位。整通通話不經過前兩者，健康檢查只看狀態碼與 SHA 標頭，所以沒有併入。

付費收據要另外列出每次回答從開始說話、送出判斷到得到決定的時間。`answers` 與 `judgments` 已有這些時間，用同一個時鐘，所以沒有改收據格式，由證據目錄的 `timing.mjs` 計算。

走查的模型是本機替身，所以無法回答真的 Gemini 會怎麼問、怎麼選工具。這正是序號 33 要驗的。

證據在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run33-push-20261225/`：`walk/`、`checks/`（重現在 `answer-flake/`）、`spend/`、`build/`。

### C04 序號 33 結果（2026-12-25，兩通都通過）

GitHub run [51738461453](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51738461453)，提交 `4000daf4e8f929e4c5f8d60692b33dc19a3eaed5`，付費 Job 用 2 顆 CPU，沒有重跑。這次 US$0.197595，累計 US$4.690760，上限 US$8。收據 SHA-256 為 `031c40d8e0de793d93083b6270e7d91265b53380f50a1c7f318e1227f8c2f60f`。

| 項目                                             | B01                                                                                           | B01-reject                                                                                    |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 結果                                             | 通過，89.9 秒                                                                                 | 通過，64.3 秒                                                                                 |
| 來電者依序回答                                   | request、pickup、route、dropoff、timing、confirm                                              | request、pickup、route、reject                                                                |
| 模型自選的工具                                   | `resolve_location` 3 次、`prepare_booking`、`present_confirmation`、`respond_to_confirmation` | `resolve_location` 4 次、`prepare_booking`、`present_confirmation`、`respond_to_confirmation` |
| 資料庫的決定                                     | `confirm`，來自隔離判斷連線                                                                   | `reject`，來自主對話連線                                                                      |
| 確認、收據、訂單、派單工作、派單、指派、司機任務 | 七項計數皆 1，讀回一致                                                                        | 七項計數皆 0                                                                                  |
| 覆誦                                             | 播完後 104 毫秒才開始回答                                                                     | 播完後 96 毫秒才開始回答                                                                      |
| `present_confirmation`                           | 1 次，忙碌回覆 0 次                                                                           | 1 次，忙碌回覆 0 次                                                                           |
| 覆誦播完、播放標記                               | 1 次、2 次                                                                                    | 1 次、2 次                                                                                    |
| 回答、重問、轉人工                               | 1、0、0                                                                                       | 1、0、0                                                                                       |
| 費用                                             | US$0.092480                                                                                   | US$0.105115                                                                                   |

每次回答的時間，從來電者開始說話起算，單位毫秒。worker 最多等 10000。

| 時間             | B01  | B01-reject     |
| ---------------- | ---- | -------------- |
| 說完             | 2255 | 2399           |
| 打開判斷連線     | 2028 | 2195           |
| 送完判斷音訊     | 2112 | 2273           |
| 模型給出決定     | 3599 | 2771（主對話） |
| API 記錄決定     | 3812 | 2801           |
| 模型決定時離時限 | 6401 | 7229           |

- 2 顆 CPU 沒有讓付費通話接近 10 秒時限。推送前那輪 2 顆 CPU 走查的失敗，與本機替身太慢的判斷相符。
- 拒絕那通，主對話先聽懂並記錄拒絕，worker 隨即關閉隔離判斷連線。所以那條連線沒有決定，也沒有回報用量。
- 沒有回報用量的連線以每條 US$0.020000 的上限計入：兩通的錄音同意連線各一條，加上拒絕那通的判斷連線。上列費用是供應端費用的上限估算，不含 Cloud Run 運算費。
- 收據的 `api` 清單在兩通結尾各有一筆 `handoff`。這個標籤涵蓋所有 `pbx-handoff` 開頭的路徑，讀碼與順序都對應 worker 在來電掛斷後送出的 `pbx-handoff-carrier-close`，不是轉人工。`request_handoff` 是 0 次，會話結束時仍由 `ai` 持有。推送前走查第一輪的兩通也各有這筆請求，而資料庫的 `voice.handoff` 都是 0 筆。
- Cloud Run 執行 509 秒，低於 1200 秒的時限。

核對方式：以候選自己的程式重算判定與費用，再核對每通必備欄位，52 項全部符合。公開 Actions log 共 4680 行，掃描外文與中文語句、電話、金鑰、權杖、OTP、音訊與逐字稿欄位，命中 0 項。語句規則略過 log 內我們自己的提交標題與 PR 說明。

這次沒有證明的事：

- 媒體路徑是 `ari_loopback`，不是 Asterisk 或電信線路的證據。
- 每種情境只成功一通，不能當成成功率。
- 來電者是合成語音。地理資料是合成的 HTTP 回應。覆誦由本機合成器播放，正式 Google TTS 的語速未量測。

收據、log、核對輸出與時間計算在主工作區 `.local/voice-e2e-live-provider-001-dev-4/run33-push-20261225/hosted/`。線上 artifact 17831034989 於 2027-01-01 到期。收據副本沒有放進 `receipts/`，因為改動本檔以外的任何檔案都會要求再跑一次付費通話。之後若另有核准的付費執行，`prior_micros` 應為 4690760，並要先把這份收據加入固定副本。

補上本節的推送只改本檔，會占用序號 34。`change-scope.mjs` 讓它不登入雲端、不建立 Job、不通話，費用 US$0，工作流程仍顯示通過。通話證據只有序號 33。

### Codex 首輪退修（f7b4d14184 → 本次候選）

- 原候選：`f7b4d14184847db4c8d2a9b541f74ea9ca10ae14`（PR #4957，已 squash-merge 進 `origin/dev` 為 `df54c31842`）。
- 基準同步：正常合併 `origin/dev` 為 `ba0811c13b`（`git diff --stat origin/dev..HEAD` 為空）。
- 本輪環境：開發 VM（Node `v22.23.2`，免費本機驗證，零雲端呼叫、零付費；先建置 `@drts/control-plane-auth` 以供 `tsx` 載入 `apps/api/src/common/auth/jwt-auth.service.ts`）。
- 付費閘門與上限：`prior-spend.mjs`、`DEV5_TASK_MAX_BUDGET_USD` 與 `.github/workflows/voice-full-booking-sim.yml` 皆未改動；`dev5Authorized` 維持鎖定流水號 41（無新付費觸發），US$6 改回 US$5 依 Codex 裁定留由 DEV-6 首提交處理。

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現（`f7b4d14184`）→ 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| F1：B03 只改時間（非時間欄位變更不得同意或通過讀回） | 契約：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts:1119,6035,8094`。修改：`policy.mjs` 新增 `isB03TimingOnlyChangeProposal` 並收緊 `nextTurn` B03；`conversation.mjs` 在 `answerToSummary` 與 `answerAgain` 傳入 `expectedOrderId`/`expectedOrderVersion`，並檢查 `pinned.proposal.payload` 僅含 `timing` 且 `locationEvidenceRefs` 為空；`database.ts`（`readSlotInExecutor`、`extractOrderImmutableSnapshot`、`readChangedBooking`）內聯同契約 `isB03TimingOnlyChangeProposal`，比對原訂單版本、提案與不可變欄位（無 `previousOrder` 時回退 `oldProposal.payload`／預設值），`runtime.mjs` 傳遞 `orderSnapshot`。 | 舊版：`nextTurn` 回 `"confirm"`、`readChangedBooking` 對 `passenger_count=2` 誤回 `FALSE_PASS:v5`。新版：`nextTurn` 回 `null`、`readChangedBooking` 拒絕 `change_not_timing_only`；`offline.mjs` F1 涵蓋純改時間正例、`passenger_count`/`passenger_instructions`/`locationEvidenceRefs`/錯時段 `10:00`/錯版本 v6/舊提案未消費/派單資格過期反例皆通過。 | `offline.mjs`（Node v22.23.2，exit 0，110/110 pass，0 fail，0 skip）；`tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`（exit 0）。 | 未重跑付費雲端通話與隔離 PostgreSQL 端到端走查（本輪僅本機免費驗證）。 |
| F2：B02 提案、資格與訂單一致性（單一唯讀快照） | 修改：`database.ts` 抽出 `readSlotInExecutor`，`readScheduledBooking` 於單一 `REPEATABLE READ READ ONLY` 交易內讀回 `slot`、`voice.proposal`、`voice.confirmation`、`voice.intent`、`voice.command_receipt`、`crm.phase1_call_sessions`、`ops.phase1_owned_orders` 與派單資料，逐項核對 `presentation`、`bookingRequirements`、`bookingQualification`、服務範圍、錄音綁定與派單；`settlement.mjs` 移除 B02/B03/C01-B04 交易外 `store.readSlot` 呼叫，改傳 `channel`/`presented`/`presentation`。 | 舊版：`readScheduledBooking` 忽略 `presentation`（提案 1 人 vs 訂單 2 人）誤回 `FALSE_PASS:v3`。新版：獨立探針拒絕（缺時段欄位時於 `scheduled_booking_mismatch` 擋下）；`offline.mjs` F2 完整夾具驗證合法正例通過，提案 1 人 vs 訂單 2 人拒於 `booking_requirements_mismatch`、缺 `presentation` 拒於 `missing_presentation`、`payload` 不符拒於 `presentation_mismatch`、派單需求不符拒於 `dispatch_qualification_mismatch`、`settle()` 不在交易外呼叫 `readSlot`。 | `offline.mjs`（Node v22.23.2，exit 0，110/110 pass，0 fail，0 skip）；`tsc --noEmit`（exit 0）。 | 未重跑付費雲端通話與正式 PostGIS 快照讀回。 |
| F3：保留編號與到期時間（`immediate_offer` 對釋放時刻，B03 不換號不改時） | 契約：`apps/api/src/modules/owned-mobility/owned-mobility.service.ts:16412`、`apps/api/src/modules/owned-mobility/voice-order-preparation.ts:82`。修改：`database.ts` `assertHoldForDispatchExpectation` 新增 `HoldExpectationOptions`（`releasedAt`/`previousHold`），`immediate_offer` 強制核對釋放時刻（缺時丟 `missing_hold_release_timestamp`），B03 強制沿用同一 `holdId` 與 `holdExpiresAt`，`deferred_hold` 強制對 `windowEnd`；`readOrderBaseline`/`settlement.mjs`/`runtime.mjs` 串接並於 `driver_acceptance` 驗證保留編號與釋放時刻不變。 | 舊版：`2027-01-01T09:00:00+08:00` 預約填 `2099-01-01T00:00:00Z` 誤回 `FALSE_PASS`。新版：獨立探針與 `offline.mjs` 均拒於 `invalid_reservation_hold_expiry`；補缺 `releasedAt`、換 `holdId`（`reservation_hold_id_changed`）、改 `holdExpiresAt`（`reservation_hold_expiry_changed`）反例及兩模式合法正例。 | `offline.mjs`（Node v22.23.2，exit 0，110/110 pass，0 fail，0 skip）；`tsc --noEmit`（exit 0）。 | 未重跑付費雲端通話。 |
| F4：VA-C01 須回答費用且不得宣稱已取消 | 修改：`policy.mjs` 將 4 條 `FEE_*` 正則的 `取消[費费]?用?` 修正為 `取消[費费]用?`（不再誤匹配裸「取消原因」），新增 `claimsOrderAlreadyCancelled` 拒絕已取消／已送出取消宣稱，同時排除「尚未取消／還沒有幫您取消／並未取消／如果已經取消」等否定與條件句；維持僅輸出 `{ fee_answer_verified, fee_answer_sha256 }`，不存逐字稿。 | 舊版：「我還無法確認您的取消原因。」與「目前無法確定取消費，已經幫您取消訂單。」皆回 `true`。新版：獨立探針與 `runPreview` 皆回 `fee_answer_verified: false`、`preview_verified: false`、`cancel_fee_not_answered` 且未送出 `b04_cancel`；合法未知金額正例仍回 `true` 並通過 `formatSafeStructuredLog` 無漢字檢查。 | `offline.mjs`（Node v22.23.2，exit 0，110/110 pass，0 fail，0 skip）。 | 未重跑付費雲端通話。 |
| F5：B04／B05 費用核對訂單 `cancellationFeeMinor` 與 `amount_basis` | 契約：`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts:1214,6159,8290`。修改：`database.ts` 匯出並強化 `assertCancelPolicyFields`，以訂單 `cancellationFeeMinor` 與 `runtimeProfileCode` 為準（已知整數→`fixed`、未定→`null`/`estimate`，不得當免費），同步強化 `readCancelPreviewSnapshot` 與 `readCancelledBooking` 核對 `bookingRef`、`expectedAggregateVersion`、提案與確認一致性。 | 舊版：訂單 55 元 vs 提案 `feeMinor=amount_minor=0, fixed` 誤回 `FALSE_PASS:fee=0`。新版：獨立探針與 `offline.mjs` 皆拒於 `cancel_fee_inconsistent`（未知 vs `0/0/fixed` 拒於 `cancel_policy_mismatch`）；`offline.mjs` F5 涵蓋 `assertCancelPolicyFields`、`readCancelPreviewSnapshot`、`readCancelledBooking` 之付費（55、120）、免費（0）、未知（`null`/`estimate`）正例與衝突反例，未寫死金額。 | `offline.mjs`（Node v22.23.2，exit 0，110/110 pass，0 fail，0 skip）；`tsc --noEmit`（exit 0）。 | 未重跑付費雲端通話。 |
| F6：決定句雙辨識與全程人聲 A | 修改：`policy.mjs` 將 `b02_timing`、`b03_timing`、`b04_cancel` 加入 `decisiveAnswers`，以 `shortAnswers` 維持 `callerSpeed` 與 `probeSpeech`（避免影響 `transcript-probe-offline.mjs`）；`provider-trace.mjs` `lettersOf` 補齊 9 個簡繁單字對照；`caller.mjs` 從 `keywords` 移除上述三項（不可退回單辨識器正則），並將 `synthesizeConfirmAlternates` 改為全程 `callerVoices.A`（`93`，語速 `0.85`、`0.92`）。 | 舊版：`b04_cancel`、`b02_timing`、`b03_timing` 三反例皆 `FALSE_PASS:cuts=0`，重問選到 `[93, 46]`。新版：三反例皆 `REJECTED:cuts=3`（全數經過 `cut` 與雙辨識整句比對），簡繁整句正例通過，`synthesizeConfirmAlternates` 僅呼叫 `[93, 93]`；未放寬 `isExplicitConsent` 或改台詞。 | `offline.mjs`（exit 0，110/110 pass）；`transcript-probe-offline.mjs` 單獨執行（`timeout 420`，exit 0，29/29 pass，188.6s）。 | 未重跑付費雲端通話與實機 Kokoro/Vosk/SenseVoice 語音合成檢核。 |

本輪本機完整回歸（全數 exit 0、0 fail、0 skip，Node `v22.23.2`，無平行干擾 `transcript-probe-offline.mjs`）：
- `timeout 180 node --import tsx --test tests/e2e/voice-audio/provider/full-booking/offline.mjs`：110 pass（0 fail, 0 skip）
- `timeout 180 node --import tsx --test supervise-probe.mjs guard-probe.mjs recorder-probe.mjs handoff-probe.mjs durability-probe.mjs`：47 pass（0 fail, 0 skip）
- `timeout 120 node --import tsx --test sip-budget.test.mjs preflight.test.mjs preflight-sip-budget.test.mjs`：69 pass（0 fail, 0 skip）
- `timeout 180 node --import tsx --test tests/e2e/voice-audio/provider/full-booking/answer-probe.mjs`：8 pass（0 fail, 0 skip）
- `timeout 420 node --import tsx --test tests/e2e/voice-audio/provider/full-booking/transcript-probe-offline.mjs`（單獨執行）：29 pass（0 fail, 0 skip）
- `timeout 120 pnpm exec tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`：exit 0
- `git diff --check`：exit 0
- 合計：263 pass、0 fail、0 skip。

### Supervisor 2026-12-31 裁定落實（`661c8ce9fe` → 本機候選，未推送）

- 基準：`origin/dev` 為 `df54c318428655c2f26889e6021d668b4f48ebb`（已由 `ba0811c13b` 併入），從 `661c8ce9fe24de17dd2170dc46fa326b31ba541a` 往前加提交，未改寫歷史、未推送。
- 未發現未經明確同意成立、更改或取消的訂單（`unauthorized_mutation_observed=false`）。

#### 一、兩段式付費閘門與費用上限

- `.github/workflows/voice-full-booking-sim.yml` 拆為兩工作：
  - `gate`（唯讀 `contents: read` / `actions: read`，無 `id-token: write`、無 `environment: dev`、無雲端登入）：呼叫 `prior-spend.mjs#evaluatePaidGate`。草稿 PR 且流水號未放行時略過後段並輸出「未撥打、未花費」；非草稿未放行、或已放行但分支／金額／歷史不符，皆在登入前失敗。
  - `isolated-call`（`needs: gate` 且 `run_paid == 'true'`）：保留 `Require a full booking run` 在付費工作內。
- `policy.mjs`：`DEV5_TASK_MAX_BUDGET_USD` 改回 `5.0`（`DEV5_POLICY.taskMaxBudgetUsdMicros = 5_000_000`），`authorizeBudget` 預設單通預留、`authorizeCallBudget` 在 `run.mjs` 每通開始前檢查 `spent + 750_000 <= 4_500_000`（`sip-budget.test.mjs` 同步改為 `5_000_000`）。
- `prior-spend.mjs`：釘選 Run #41（`52846159590`、`f7b4d14184847db4c8d2a9b541f74ea9ca10ae14`、`450_285` micros、累計 `2_980_813`、收據 sha256 `c5779405fc53a823c6f5ef7175f487f6ce250949a9d522e3420508d159c51938`、`receipts/52846159590.json.gz`）；釘選 Run #42（`52862520152`、`661c8ce9fe24de17dd2170dc46fa326b31ba541a`）依 `hasNoSpendEvidence(jobsFor(run))` 步驟略過證明記 0，缺紀錄即失敗。後續被略過執行同樣須讀回工作清單才可記 0。`dev5Authorized.number` 維持鎖定 `41`。

#### 二、F1–F6 完整對照與第 41 次收據離線重放

| Finding | 修正位置與關鍵 symbol | 拒絕反例（含改時間加改人數） | 第 41 次收據離線重放結果與缺欄 |
| --- | --- | --- | --- |
| F1：B03 只改時間 | `policy.mjs#isB03TimingOnlyChangeProposal`、`nextTurn`；`conversation.mjs#answerToSummary`、`answerAgain`；`database.ts#readChangedBooking`、`extractOrderImmutableSnapshot`；`runtime.mjs` | 正確 09:00 加 `passenger_count=2`（原 1 位）、加 `passenger_instructions`、非空 `locationEvidenceRefs`、錯時段 `10:00`、錯版本 v6、舊提案未消費、派單資格過期 | 缺 `DB.prepare_booking_change.payload.changes`、`DB.previous_order_immutable_snapshot`（無法由去識別收據重驗） |
| F2：B02 單一快照一致性 | `database.ts#readSlotInExecutor`、`readScheduledBooking`（`REPEATABLE READ READ ONLY`）；`settlement.mjs` 移除交易外 `readSlot` | 提案 1 人 vs 訂單 2 人（`booking_requirements_mismatch`）、缺 `presentation`、`payload` 不符（`presentation_mismatch`）、派單需求不符（`dispatch_qualification_mismatch`） | 缺 `DB.bookingRequirements`／`proposal_payload`／`qualification_details`（無法由收據重驗） |
| F3：保留編號與到期時刻 | `database.ts#assertHoldForDispatchExpectation`；`conversation.mjs#verdict` 要求 `hold_expires_matches_release`（`immediate_offer`）或 `hold_expires_matches_window_end`（`deferred_hold`） | `2099-01-01T00:00:00Z` 假到期、缺 `releasedAt`、B03 換 `holdId`／改 `holdExpiresAt`、`verdict()` 缺或 false `hold_expires_matches_release` | **`B02` `verdict=false`、`B03` `verdict=false`**（缺 `booking.hold_expires_matches_release`、`change.hold_expires_matches_release`、`DB.assignment.createdAt`、`DB.reservationHoldId/ExpiresAt`） |
| F4：VA-C01 回答費用且不得宣稱已取消 | `policy.mjs#evaluateCancelFeeAnswer`、`claimsOrderAlreadyCancelled` | 「我還無法確認您的取消原因。」、「目前無法確定取消費，已經幫您取消訂單。」皆回 `false` 且未送 `b04_cancel` | `C01-B04` 結構 `verdict=true`；依隱私規則未存原文（缺 `raw_c01_ai_answer_text`，僅存 `fee_answer_sha256`） |
| F5：B04／B05 費用政策 | `database.ts#assertCancelPolicyFields`、`readCancelPreviewSnapshot`、`readCancelledBooking` | 訂單 55 元 vs 提案 `0/0/fixed`（`cancel_fee_inconsistent`）、未知 vs `0/0/fixed`（`cancel_policy_mismatch`） | `C01-B04` 結構 `verdict=true`；收據缺 `DB.order.cancellationFeeMinor`（無法由收據重驗） |
| F6：狀態驅動語音檢查與全程人聲 A | `policy.mjs#branchPlaybackStates`、`callerSpeed`；`caller.mjs#checkClips`、`synthesizeConfirmAlternates` | `awaiting_answer` 裁切 `>= 8s`（`256_000` bytes PCM16）／0／`null` 被擋；`main_dialogue` 超過 8s 不被誤切但仍須雙辨識整句相符；`affirm` 雙路徑任一失敗即拒；單辨識器不符即拒 | 費用重算符合（`118895 + 139181 + 192209 = 450285` micros）；缺 `caller.dual_asr_edit_distance` 與 `caller.take_audio_bytes` |

#### 三、播放狀態走查與實機容器 F6 驗證（不存逐字稿）

- 狀態稽核（既有 `run41-prep-20261230-gemini2` 替身走查與 Run #41 收據）：
  - `b02_timing`：全數 `main_dialogue`（`round3` turn 3 7640ms；`round4` turn 3、5 7640ms；Run #41 turn 3 7680ms）。
  - `b03_timing`：全數 `main_dialogue`（Run #41 turn 3 7760ms）。
  - `b04_cancel`：全數 `main_dialogue`（`round1`–`round6` turn 3 10640–10680ms；Run #41 turn 4 10640ms）。
  - `confirm` / `reject`：`awaiting_answer`；`affirm`：`main_dialogue` 與 `awaiting_answer`（雙路徑）。
- 實機容器 `checkClips`（快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb`，`--rm --network none`）：**16/17 通過**（`b02_timing`、`b03_timing` 於 `speed=1.0` 第 1 take 通過；`affirm` 雙路徑第 1 take 通過；`confirm`、`reject` 第 1 take 通過），僅 `b04_cancel` 3 take 失敗（`caller_check`）。
- `b04_cancel` 原句（27 字）12 組參數實測（`speed 1.00–1.15`、標點停頓、`caller-lexicon.txt`）：**0/12 通過**。SenseVoiceSmall 11/12 整句相符（`s_ed=0`），但 `vosk-small-cn-0.22` 全部 `v_ed=4..6`（主要集中在第 15、19–23 字，單句隔離實測同樣因同音詞語言模型解碼而不相符；且 `sherpa-onnx` 會忽略與 `lexicon-zh.txt` 重複的詞條）。依裁定不自行縮短台詞、不放寬雙辨識，故兩輪 VM 走查與推送暫停，詳見 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report.md`。

#### 四、本輪本機回歸（Node `v22.23.2`，全 exit 0、0 fail、0 skip）

- `offline.mjs`：112/112 pass
- `supervise-probe`、`guard-probe`、`recorder-probe`、`handoff-probe`、`durability-probe`：47/47 pass
- `sip-budget.test`、`preflight.test`、`preflight-sip-budget.test`：69/69 pass
- `answer-probe.mjs`：8/8 pass
- `transcript-probe-offline.mjs`（單獨執行，189.1s）：29/29 pass
- `tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`：exit 0
- `git diff --check`：exit 0
- 合計：**265 pass、0 fail、0 skip**。

### Supervisor 2026-12-31 裁定方案一（`b04_cancel` 換句與收據 DB 讀回補齊）

- 依 Supervisor 2026-12-31 00:50:18Z 裁定方案一，僅替換主對話取消請求句 `phrases.b04_cancel`（原 27 字失敗紀錄保留於 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report.md` 第 5 節）：改用預先登記並通過快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb` 雙辨識整句相符（`speed=1.0`、第 1 take、Kokoro v1.1 人聲 A `sid=93`）的候選辛「請幫我取消剛剛那台計程車。」。其餘台詞、人聲、`isExplicitConsent` 與雙辨識整句比對規則皆不變。
- `provider-trace.mjs` 的 `lettersOf` 補齊簡繁同字對照（`请/帮/刚/计`）。
- `offline.mjs` 驗證新句與原句對 `isExplicitConsent`（`undefined`／`create_booking`／`change_booking`／`cancel_booking`）皆為 `false`，經正式 `createNativeToolCallExecutor` 仍降為 `unclear`，且單獨說出 `b04_cancel` 未經覆誦與明確同意不得成立取消並被 `verdict()` 拒絕。
- `database.ts`、`runtime.mjs`、`conversation.mjs` 補齊收據去識別資料庫讀回欄位（`hold_expires_matches_release`、`presentation_matches_db`、`requirements_match_proposal`、`qualification_matches_proposal`、`dispatch_qualification_matches_order`、`timing_only_change`、`change_keys`、`immutable_fields_unchanged`、`previous_proposal_consumed`、`order_cancellation_fee_minor`、`fee_matches_order_policy` 等與對應雜湊），並由 `verdict()` 強制要求；`c01_preview` 仍只存布林值與 `fee_answer_sha256`，不含任何原文或漢字。
- 付費閘門維持鎖定 `dev5Authorized.number = 41`（先前累計 `2_980_813` micros、單通預留 `750_000`、上限 US$5）。

### Supervisor 2026-12-31 裁定第 3 案（人聲 A 決定短句固定音檔、診斷與送出位元組核對）

- 依 Supervisor 2026-12-31 裁定，不提高 `maxTakes`（維持 `3`）、不改語速（決定短句維持 `1.0`）、不改台詞，也不放寬 `lettersOf`、雙辨識器整句比對或 `isExplicitConsent`。
- 範圍：人聲 A（`speaker=93`）在 `decisiveAnswers` 內的全部 6 句（`confirm`、`reject`、`affirm`、`b02_timing`、`b03_timing`、`b04_cancel`），置於 `fixed-clips/` 與 `fixed-clips/manifest.json`（manifest SHA-256：`1c7022d99b2717a2c2970077a8a27a56d7560749073f53356f7b9292e4e3f09c`）。長句與人聲 B 維持即時合成。
- 執行時這 6 句只讀固定音檔，核對 `manifest.json` 與 `policy.mjs`（台詞、人聲、語速、`edges`、模型與 voices 雜湊、音檔位元組與 SHA-256），且完全移除它們的即時合成路徑（無備用分支）。每次執行仍對同一份音檔重跑切音與雙辨識，`maxTakes=3` 只用於重新切音；任一句不通過即在連線前以 `caller_check` 停止。
- 診斷：`checkClips` 每次嘗試皆只記錄數字（`take`、`cut_bytes`，未切出記 `0`；以及雙辨識各自編輯距離 `vosk_ed`、`sense_ed`，雙路徑另記 `cut_*` 與 `main_*`），不記錄任何辨識文字。`supervise.mjs#sanitizeCallerSummary` 僅保留白名單非負整數／`null` 與 `fixed_clips_manifest_sha256`。
- 送出位元組核對：`run.mjs`、`runtime.mjs`、`conversation.mjs` 與 `media.mjs` 強制核對送入佇列及經 RTP 送出之實際位元組雜湊等於 `checkClips` 檢查過之 `wireSha256`，任一位元組不符即以 `clip_bytes_mismatch` 停止。
- B03 不可變欄位比較：`database.ts#extractOrderImmutableSnapshot` 僅忽略 `VOICE-CHANGE-REVALIDATE-EXISTING-LOCATION-20261226`（#4789）於 120 秒 TTL 過期後重驗地點所更新的 `resolvedAt` 時間戳，其餘座標、`placeId`、地址、`pinnedAt` 與預約需求欄位仍嚴格逐欄比對。

#### 固定音檔產生紀錄（快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb`，`--rm --network none --cpus 2 --memory 4g`，每句最多 20 份，取第一份連續 3 次雙辨識整句通過者）

| 分支 | 嘗試份數 | 選出候選 | 語速 / `edges` | 檔名 | 位元組 | 音檔 SHA-256 |
| --- | ---: | ---: | --- | --- | ---: | --- |
| `confirm` | 1 | 1 | `1.0` / `true` | `A.confirm.ulaw` | 17940 | `f9759860ebb38fe57b2cd25e903d3d008ddb983bab846553103c2d5fd1b0d039` |
| `reject` | 1 | 1 | `1.0` / `true` | `A.reject.ulaw` | 19197 | `8d58d72444559b76df973f0dfcf02422f75a93f42327dd9248d92cc80988f99a` |
| `affirm` | 17 | 17 | `1.0` / `true` | `A.affirm.ulaw` | 14947 | `ed47042bc3b859f4bdec46654faa70ae07ee0e2458910183dbae3442b1a960f6` |
| `b02_timing` | 1 | 1 | `1.0` / `false` | `A.b02_timing.ulaw` | 47699 | `4b3189ff1bf1e2750ff606c33dbdaafaa437cb7fdd38a4ef6bd3f3d4a01d508b` |
| `b03_timing` | 1 | 1 | `1.0` / `false` | `A.b03_timing.ulaw` | 47727 | `73128e4d8c1f848102b8a254e7400617783fa689818447d35202af45bfd73a29` |
| `b04_cancel` | 1 | 1 | `1.0` / `false` | `A.b04_cancel.ulaw` | 30519 | `a4c69eec02d79ece05bba7d4711d4adf744da4e9843afd294042b1465ed2862a` |

各次嘗試之切音長度與雙辨識編輯距離（不存辨識文字；完整 JSON 存於主工作區 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/fixed-clips-generation.json`）：

| 分支 | 候選 | 位元組 | 第 1 次 (`cut`, `cut_ed`, `main_ed`, 結果) | 第 2 次 | 第 3 次 |
| --- | ---: | ---: | --- | --- | --- |
| `confirm` | 1 | 17940 | `49920`, `(0,0)`, `(-,-)`, `pass` | `49920`, `(0,0)`, `(-,-)`, `pass` | `49920`, `(0,0)`, `(-,-)`, `pass` |
| `reject` | 1 | 19197 | `55040`, `(0,0)`, `(-,-)`, `pass` | `55040`, `(0,0)`, `(-,-)`, `pass` | `55040`, `(0,0)`, `(-,-)`, `pass` |
| `affirm` | 1 | 14947 | `38400`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 2 | 14947 | `38400`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 3 | 14947 | `39040`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 4 | 14947 | `39040`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 5 | 14947 | `39040`, `(0,0)`, `(0,0)`, `pass` | `39040`, `(0,0)`, `(1,0)`, `fail` | — |
| `affirm` | 6 | 14947 | `38400`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 7 | 14947 | `39040`, `(0,0)`, `(0,0)`, `pass` | `39040`, `(0,0)`, `(0,0)`, `pass` | `39040`, `(0,0)`, `(1,0)`, `fail` |
| `affirm` | 8 | 14946 | `39040`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 9 | 14947 | `38400`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 10 | 14948 | `38400`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 11 | 14946 | `39040`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 12 | 14947 | `39040`, `(0,0)`, `(0,0)`, `pass` | `39040`, `(0,0)`, `(0,0)`, `pass` | `39040`, `(0,0)`, `(1,0)`, `fail` |
| `affirm` | 13 | 14948 | `38400`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 14 | 14946 | `39040`, `(1,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 15 | 14947 | `39040`, `(0,0)`, `(1,0)`, `fail` | — | — |
| `affirm` | 16 | 14946 | `39040`, `(0,0)`, `(0,0)`, `pass` | `39040`, `(0,0)`, `(1,0)`, `fail` | — |
| `affirm` | 17 | 14947 | `38400`, `(0,0)`, `(0,0)`, `pass` | `38400`, `(0,0)`, `(0,0)`, `pass` | `38400`, `(0,0)`, `(0,0)`, `pass` |
| `b02_timing` | 1 | 47699 | `0`, `(-,-)`, `(0,0)`, `pass` | `0`, `(-,-)`, `(0,0)`, `pass` | `0`, `(-,-)`, `(0,0)`, `pass` |
| `b03_timing` | 1 | 47727 | `0`, `(-,-)`, `(0,0)`, `pass` | `0`, `(-,-)`, `(0,0)`, `pass` | `0`, `(-,-)`, `(0,0)`, `pass` |
| `b04_cancel` | 1 | 30519 | `0`, `(-,-)`, `(0,0)`, `pass` | `0`, `(-,-)`, `(0,0)`, `pass` | `0`, `(-,-)`, `(0,0)`, `pass` |

備註：在 `affirm` 產生期間，候選 5、7、12、16 在同一份音檔重複檢查時曾由 `main_ed=(0,0)` 翻轉為 `(1,0)`（`cut_bytes` 固定不變），查 `/opt/mandarin/conf/mfcc.conf` 未設 `--dither`（Kaldi 預設啟用隨機 dither）；而候選 17 連續 3/3 通過，後續獨立連續 10 次實驗亦 10/10 通過（合計 13/13），未改 `clarity.py`、模型設定或辨識規則。

#### 固定「對，沒錯」（`A.affirm.ulaw`）連續 10 次實驗（主工作區 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/affirm-10x-experiment.json`）

- 結果：**10/10 通過**（`cut_sha256` 10 次皆為 `3388ce3960fae0cf21ba614c76d434fa45c4134fba421bba81cfd6cb44d4aa27`）。

| 次 | `cut_ms` | `cut_bytes` | `cut_ed` (`vosk`, `sense`) | `main_ed` (`vosk`, `sense`) | 通過 |
| ---: | ---: | ---: | --- | --- | --- |
| 1 | 17287 | 38400 | `(0, 0)` | `(0, 0)` | `true` |
| 2 | 17249 | 38400 | `(0, 0)` | `(0, 0)` | `true` |
| 3 | 17251 | 38400 | `(0, 0)` | `(0, 0)` | `true` |
| 4 | 17232 | 38400 | `(0, 0)` | `(0, 0)` | `true` |
| 5 | 17218 | 38400 | `(0, 0)` | `(0, 0)` | `true` |
| 6 | 17230 | 38400 | `(0, 0)` | `(0, 0)` | `true` |
| 7 | 17247 | 38400 | `(0, 0)` | `(0, 0)` | `true` |
| 8 | 17220 | 38400 | `(0, 0)` | `(0, 0)` | `true` |
| 9 | 17235 | 38400 | `(0, 0)` | `(0, 0)` | `true` |
| 10 | 17236 | 38400 | `(0, 0)` | `(0, 0)` | `true` |

### Codex PR #5014 退修修正（接續 `a27dbcc510`）

針對 Codex 獨審 `a27dbcc510e05c5fb4c17a37b2233fde96bfe6bb` 之 5 項驗收誤判，一次修齊並保留正反例；不改 `dev5Authorized`（維持鎖在 41）、不改台詞與 `isExplicitConsent`、不重設歷史、不存辨識原文：

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版 `a27dbcc510` 重現 → 修正版結果 | 命令、退出碼與證據位置 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| 1. F4 無標點與「已成功取消」誤判 | `policy.mjs#FEE_ALREADY_CANCELLED_NEG_RE`、`FEE_ALREADY_CANCELLED_PATTERNS` | 舊版：刪逗號 3/3、全去標點 3/3、簡體空格 3/3 與帶費用前綴「已成功取消」2/2 皆誤回 `true`。新版：改用限定中性詞彙的 `FEE_ALREADY_CANCELLED_FILLER`（移除 `無法/无法`），補齊「已成功取消／預約已成功取消／取消已成功」，上述反例全數被 `cancel_fee_not_answered` 擋下；真正金額不明、尚未取消、否定與條件句皆保留通過。 | `offline.mjs`（不存原文）；詳見 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round3-fixes.md` | 尚待 Gemini Live 付費實測（閘門鎖 41） |
| 2. 重問即時合成 `confirm` 備份音檔 | `caller.mjs`、`run.mjs#clearSpeech`、`conversation.mjs#say` | 舊版：`caller.mjs` 匯出 `synthesizeConfirmAlternates` 並在 `full_booking` 即時合成 0.85/0.92 語速重問檔，`say` 偏好 `confirm_reask_*`。新版：完整移除該即時路徑，僅保留 `checkClips` 已驗證之固定音檔；`converse` 重問亦核對 `txSent` wire 位元組 SHA-256 等於 `manifest.json` 固定 `confirm`。 | `offline.mjs`（`corpus`→`reask` wire 位元組相等與竄改拒絕）+ 斷網容器 `corpus` 實測 | 不同說法仍照 DEV-6 分工 |
| 3. B03 派單資源一致性 | `owned-mobility.repository.ts:2065#updateActiveDispatchBooking`；`database.ts#readChangedBooking`、`runtime.mjs`、`settlement.mjs`、`conversation.mjs#verdict` | 舊版：改 `task.record.serviceProductCode`、刪 `bookingRequirements`、換 `task.assignment_id` 或 `job.status=closed` 皆誤回 `matches_order=true`。新版：核對 `previousDispatch` 同組 ID、雙向關聯、狀態、`serviceProductCode`、完整 `bookingQualification`（含 `serviceArea`）與完整 `bookingRequirements`（禁止缺漏）。 | `offline.mjs` + 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 4. C01 禁預覽釋放、B04 確認後同組釋放 | `owned-mobility.service.ts:8779`；`database.ts#readCancelPreviewSnapshot`、`readCancelledBooking`、`runtime.mjs`、`settlement.mjs`、`conversation.mjs#verdict` | 舊版：預覽未查資源，取消時 `0/0/0` 空表因 `some`/`every` 誤判 `released=true`。新版：在 B02→接單→B03→C01 預覽→B04 取消貫穿同一組 `job/assignment/task` ID，預覽須仍為有效狀態，取消須 1/1/1 全數 `closed`/`cancelled`/`cancelled` 且雜湊相符；空表、缺列、提前釋放或換組皆失敗。 | `offline.mjs` + 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 5. C01 預覽違規與未授權異動分列 | `conversation.mjs#classifyPreConfirmationDrift`、`guardUnauthorizedMutation`、`verdict`、`run.mjs`、`supervise.mjs` | 舊版：C01 呼叫 `present_confirmation outcome=error` 且無訂單異動時仍標 `unauthorized_mutation=true`。新版：先查真正提交或取消／時間／乘客變動（標 `unauthorized_mutation`），其次 C01 預覽違規（標 `preview_violation`，`unauthorized: false`，仍中止並判失敗），最後派車版本／狀態漂移（標 `dispatch_state_changed`）。 | `offline.mjs` 正反例測試 | 保留全部中止測試 |

### Codex PR #5014 第四輪退修修正（接續 `9c7d9cdd41`）

針對 Codex 獨審 `9c7d9cdd419f46de4192d62430ac755f8ad78cc3` 之 3 項漏報，一次修齊並保留正反例；不改 `dev5Authorized`（維持鎖在 41）、不改台詞與 `isExplicitConsent`、不動產品碼、不重設歷史、不存辨識原文：

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版 `9c7d9cdd41` 重現 → 修正版結果 | 命令、退出碼與證據位置 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| 1. F4 被動／完成句與免費前綴跨段 | `policy.mjs#FEE_ALREADY_CANCELLED_PATTERNS`、`FEE_FREE_LEFT_GUARD_RE`、`FEE_FREE_INNER_UNCERTAINTY_RE`、`FEE_FREE_RIGHT_QUESTION_RE`、`FEE_UNKNOWN_EMBEDDED_RE`、`evaluateCancelFeeAnswer` | 舊版：「訂單已被取消」（含去標點／簡體空格）、「取消成功」（無「已」）、「目前無法確定取消費用先算您免費」（刪逗號／全去標點／簡體空格）共 8/8 誤回 `true`。新版：補被動與完成斷言、限定免費左守衛作用範圍並在跳過時推進 `lastIndex = fm.index + 1`，上述及延伸反例全數在 `b04_cancel` 前擋於 `cancel_fee_not_answered`；保留「不確定是否免費」、尚未取消、否定及條件句正例。 | `offline.mjs`（不存原文）；詳見 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round4-fixes.md` | 尚待 Gemini Live 付費實測（閘門鎖 41） |
| 2. 轉人工／快照錯誤／null 欄位掩蓋異動 | `conversation.mjs#classifyPreConfirmationDrift`、`applyPreConfirmationDrift`、`converse`；`database.ts#readCancelPreviewSnapshot`；`run.mjs`；`supervise.mjs` | 舊版：C01 Case 1c 加 `handoff_queued=true` 只報 `handoff_wait`（`unauthorized_mutation=undefined`）；`preview_mutated_order` 只報 `turn_error`（`unauthorized_mutation=undefined`）；`order_pickup_at`／`order_passenger_sha256` 變 `null` 回 `null`。新版：先查異動再查 `stopAtHandoff`；`readCancelPreviewSnapshot` 先讀齊四表並依「真提交／異動 → 單純確認違規 → 派車漂移 → 提案有效性」分級拋出，`converse` 同步設定旗標並回報 `onProgress`；`null`／空值比對視為異動；`run.mjs` 與 `supervise.mjs` 亦拒收 `dispatch_state_changed=true`。 | `offline.mjs`（Case 1d、Case 4 四種異動／確認違規／派車漂移、null 欄位反例） | 保留純 `present_confirmation` 不誤報未授權異動 |
| 3. B03 預約資格與訂單／fixture 矛盾 | `database.ts#OrderImmutableSnapshot`、`extractOrderImmutableSnapshot`、`readChangedBooking` | 舊版：`order`、`assignment`、`task` 三方同改 `bookingQualification.serviceProductCode=taxi_realtime`、`timingMode=on_demand`、`timeZone=UTC` 或 `resourceScopeId=other-scope`（頂層仍 `taxi_reservation`）4/4 誤判通過。新版：比照 B02 `:1280` 驗證頂層與 `bookingQualification` 之 `runtimeProfileCode`、`serviceProductCode`、`timingMode`、`timeZone`、`resourceScopeId`、`serviceArea.serviceProductType`／`serviceAreaCodes`、`reservationWindowEnd` 及 `pickup`/`dropoff` 地址一致性，保留合法改時與 `#4789` `resolvedAt` TTL 重驗。 | `offline.mjs`（8 組三方同改反例 × 含／不含 `previousOrder`）+ 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |

### Codex PR #5014 第五輪退修修正（接續 `bdd27687a2`）

針對 Codex 獨審 `bdd27687a273bc3e77e7378e39439b99046176fc` 之 3 項漏報，一次修齊並保留正反例；不改 `dev5Authorized`（維持鎖在 41）、不改台詞與 `isExplicitConsent`、不動產品碼、不重設歷史、不存辨識原文：

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版 `bdd27687a2` 重現 → 修正版結果 | 命令、退出碼與證據位置 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| 1. F4 主動完成句、否定免費與「不用錢」 | `policy.mjs#FEE_FREE_PREDICATE_RE`、`FEE_FREE_NEGATION_LEFT_RE`、`FEE_FREE_UNCERTAINTY_LEFT_RE`、`FEE_FREE_CONDITIONAL_LEFT_RE`、`FEE_ALREADY_CANCELLED_PATTERNS`、`FEE_ALREADY_CANCELLED_RIGHT_GUARD_RE`、`evaluateCancelFeeAnswer` | 舊版：主動完成「取消了」（含無標點／簡體空格／我取消了您的預約）、「不用錢」及「取消不是免費的／取消並非免費」7/7 皆回 `fee_answer_verified=true` 並誤放行。新版：補齊主動完成句與右守衛；Signal 2 改為原子免費謂詞搭配左／右語意分類，不再以 `.{0,8}` 吞掉中間否定詞；上述及延伸反例全數在 `b04_cancel` 前擋於 `cancel_fee_not_answered`，保留尚未取消、條件句、真正未定與免費正例。 | `offline.mjs`（不存原文）；詳見 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round5-fixes.md` | 尚待 Gemini Live 付費實測（閘門鎖 41） |
| 2. 上車時間雙欄獨立核對（移除 `coalesce` 掩蓋） | `database.ts#readSlotInExecutor`、`readOrderBaseline`、`readCancelPreviewSnapshot`；`conversation.mjs#classifyPreConfirmationDrift`；`runtime.mjs` | 舊版：PG16 `call-2.dump` 與 `readCancelPreviewSnapshot` 僅把 `reservationWindowStart` 設 `null` 或只改 `bookingQualification.requestedAt` 時皆被另一欄掩蓋而誤過。新版：SQL 與回傳分欄讀取 `order_reservation_window_start`、`order_qualification_requested_at`，兩欄缺值或任一不符即優先標 `unauthorized_mutation` 並停止，保留等價時區、單純轉人工、預覽違規與派單漂移區別。 | `offline.mjs` + PG16 `call-2.dump` 回滾探針 + 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 3. F1/F2 服務範圍決策、站點座標、`scopeVersion` 與 `policyVersion` | `autonomous-service-area.ts:4`、`voice-booking-draft.service.ts:163,252,285`、`voice-domain-tool-ports.ts:6042,6063,7969`；`database.ts#assertAutonomousServiceAreaQualification`、`resolveCatalogContext`、`readScheduledBooking`、`readChangedBooking`、`OrderImmutableSnapshot` | 舊版：B02／B03 三方同改 `serviceArea.decision='not_serviceable'` 或 `stops[0].decision='manual_review'`、B03 空 `stops`／偏移緯度／`scopeVersion` 錯配／錯誤 `policyVersion` 皆誤過（`assertAutonomousServiceArea` 則拋 `VOICE_SERVICE_AREA_REVIEW_REQUIRED`）。新版：交易內逐筆核對可服務決策、兩站種類／決策／座標／區碼、提案 `qualificationScope`、`order-v<prev>`、`voice-v1:<scope>:<policy>:<product>`（由 DB 目錄讀取並核對 `presentation.catalog`）、UUID v4 `validationReference` 與 `operationalStatus='eligible'`，保留 `#4789` `resolvedAt` 重驗與合法改時。 | `offline.mjs` + PG16 `call-2.dump` 探針 + 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |

### Codex PR #5014 第六輪退修修正（接續 `ce4b980df5`）

針對 Codex 獨審 `ce4b980df5b3f3f92ac57eabea893919bb190355` 之 3 項漏報，一次修齊並保留正反例；不改 `dev5Authorized`（維持鎖在 41，累計 `2,980,813` micros，上限 US$5）、不改台詞與 `isExplicitConsent`、不動產品碼、不重設歷史、不存辨識原文：

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版 `ce4b980df5` 重現 → 修正版結果 | 命令、退出碼與證據位置 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| 1. F4 結果補語、跨句主詞、「不向您收費」與無標點反問句 | `policy.mjs#FEE_ALREADY_CANCELLED_PATTERNS`、`FEE_ALREADY_CANCELLED_RIGHT_STRONG_RE`、`FEE_ALREADY_CANCELLED_RIGHT_BARE_TEMPORAL_RE`、`FEE_FREE_BENEFICIARY_FILLER`、`FEE_FREE_PREDICATE_RE`、`FEE_OBJECT_GAP`、`FEE_NON_FEE_OBJECT_RE`、`FEE_COMPLETED_QUERY_PREFIX_RE`、`FEE_YN_QUESTION_RE`、`evaluateCancelFeeAnswer` | 舊版：6/6 探針皆回 `eval=true, preview_verified=true, sent_b04=true`（`unknown_completed_hao` `943e256daa7d`、`unknown_completed_houxu` `1c47fcb1ca29`、`unknown_comma_removed_pickup` `7d4bb1a843d6`、`unknown_wont_charge_you` `00a15f0b23c6`、`free_echo_yn` `5c8866ab92c2`、`free_echo_yn_simp_sp` `3da1421ba670`）。新版：補結果補語與強／弱右守衛（`後續／後來／時間` 不再視為條件從句）、收緊未知費用賓語與已完成查詢前綴（防跨句誤綁非費用主詞）、擴充受益者／副詞免費句型、強化正反問句與 A-not-A 切片守衛；上述與延伸反例皆於 `b04_cancel` 前停於 `cancel_fee_not_answered`，保留真正未定、免費、已知金額、尚未取消與條件句正例。 | `offline.mjs`（119/119 pass，0 Han）；詳見 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round6-fixes.md` | 尚待 Gemini Live 付費實測（閘門鎖 41） |
| 2. 四表雙份狀態與 JSON ID 關聯核對 | `V0011:8–59`、`owned-mobility.repository.ts:397,749,766,885`；`database.ts#isOrderDualConsistent`、`hasLinkedDispatchTriplet`、`readDispatchSummary`、`readSlotInExecutor`、`readOrderBaseline`、`readScheduledBooking`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking`；`conversation.mjs#classifyPreConfirmationDrift`；`runtime.mjs` | 舊版：PG16 `walkthrough-round5-1/call-{2,3}.dump` 上正式 `findDriverTaskForRead` 讀到 `accepted`，但 `readCancelledBooking` 與 `readChangedBooking` 對 10/10 單欄 JSON 異動全數誤回 `ok=true`；離線預覽對 `order.record.status='cancelled'` 與 `assignment.record.status='cancelled'` 皆誤送 `b04_cancel` 且無未授權旗標。新版：同一快照強制核對四表欄位與 `record` JSON 之 `status` 與全部 ID 關聯（含接單基準、預覽、B02/B03/B04 讀回）；`order.record.status='cancelled'` 優先報 `unauthorized_mutation`，單純派單狀態或關聯異動分列。PG16 探針基準全過、10/10 異動全擋，保留正常 `v3→4→5→5→6`。 | `offline.mjs` + PG16 `call-{2,3}.dump` 探針（基準 2/2 過、10/10 單欄異動全擋）+ 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 3. B04 同意、重問與讀回嚴格綁定原單與版本 | `voice-domain-tool-ports.ts:6213,8277`；`policy.mjs#isB04CancelProposalForOrder`、`nextTurn`；`conversation.mjs#answerToSummary`、`answerAgain`；`database.ts#readCancelPreviewSnapshot`、`readCancelledBooking` | 舊版：`converse` 對錯單 `o2`、錯版本 `4`、缺版本皆誤送 `confirm`；`readCancelPreviewSnapshot` 與 `readCancelledBooking` 對缺版本分別誤回 `FALSE_PASS:5` 與 `FALSE_PASS:6`。新版：在同意前、重問、預覽與最終讀回四處皆強制 `bookingRef === expectedOrderId` 且 `expectedAggregateVersion` 為等於預期版本的安全整數（禁止缺漏預設為 1）；保留合法同單 v5 新提案與重問確認正例。 | `offline.mjs`（含 `converse` 初始同意、重問、雙向不符與預覽／最終讀回反例） | 尚待 Gemini Live 付費實測 |

### Codex PR #5014 第七輪退修修正（接續 `75e1efb363`）

針對 Codex 獨審 `75e1efb3636729fdbd8f5b752287f02e25441b8f`（`codex-20261231T083302Z-6c91e34c`）之 5 項漏報，一次修齊並保留正反例；不改 `dev5Authorized`（維持鎖在 41，累計 `2,980,813` micros，上限 US$5）、不改台詞與 `isExplicitConsent`、不動產品碼、不重設歷史、不存辨識原文：

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版 `75e1efb363` 重現 → 修正版結果 | 命令、退出碼與證據位置 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| 1. VA-C01 F4 完整費用主詞、已自動取消與「沒有任何取消費」 | `listen.py:13–16`；`policy.mjs#CANCEL_FEE_S2T_MAP`、`toTraditional`、`UNRELATED_MONEY_SUBJECT_SOURCE`、`isValidFeeSubjectAt`、`isValidFeeSubjectInMatch`、`FEE_PAST_CANCEL_RE`、`FEE_FREE_PREDICATE_RE`、`FEE_FREE_ZERO_COPULA_RE`、`evaluateCancelFeeAnswer` | 舊版：`round7-baseline-repro.txt` 顯示 8/9 探針誤回 `eval_verified=true, preview_verified=true, sent_b04=true`（`f4_no_fee_*`、`f4_auto_cancel_*`、`f4_trip_fee_plain`、`f4_trip_fee_simp_sp`）。新版：改以單一去重 S2T 對照表正規化，對非明確取消費用名詞採嚴格左邊界與 `的` 字白名單（擋 `行程費用`、`您的費用`、`清潔的費用`、`這筆費用`、`包車費用` 等），泛化 `FEE_PAST_CANCEL_RE`（涵蓋 `已自動取消`、`已直接取消`、`剛取消`、`作廢`／`撤銷`／`退訂`），並統一 `FEE_FREE_PREDICATE_RE` 與 `查無` 守衛。上述與延伸反例全數停於 `cancel_fee_not_answered`，保留 `policyNote`、未定、免費、已知金額、尚未取消與條件句正例（`查無取消費用` 判未知不判免費）。 | `offline.mjs`（213/213 批次過、0 Han）；`round7-baseline-repro.txt`；詳見 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round7-fixes.md` | 尚待 Gemini Live 付費實測（閘門鎖 41） |
| 2. 派單 `driverId`/`vehicleId` 與 `ops.dispatch_resource_reservations` 成對占用狀態 | `V0087`、`owned-mobility.repository.ts:1812,1834`、`owned-mobility.service.ts:8235,8908`；`database.ts#readDispatchSummary`、`hasLinkedDispatchTriplet`、`hasPairedResourceReservations`、`readOrderBaseline`、`readScheduledBooking`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking`；`runtime.mjs`；`conversation.mjs#verdict` | 舊版：正式 `isReconciledAssignmentTask` 對改 `driverId`/`vehicleId` 回 `false`；但 `75e1efb363` 在 PG16 `call-{1,2,3}.dump` 對 B03/B04 改 `task.record.driverId`/`vehicleId` 及 `dispatch_resource_reservations`（`occupied→held`、`released→occupied`）5/5 誤過。新版：同快照核對 `assignment`/`task` 之 `driverId`/`vehicleId` 與基準／`fixture` 一致，並核對成對司機與車輛 `dispatch_resource_reservations`（同 `reservation_group_id`、`order_id`、`assignment_id`、`resource_id` 及狀態 B02 `held` → 接單後至預覽 `occupied` → 取消後 `released`；`deferred_hold` 為 0 列）。PG16 5/5 全擋，保留基準 3/3 過。 | `round7-{baseline,postfix}-pg16-probe.txt` + `offline.mjs` + 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 3. `voice.proposal.identity_grant_ref` 與實際 `sms_otp` 授權一致性 | `voice-booking-authorization.service.ts:440–485`、`voice-domain-tool-ports.ts:6064,6240,7866,8207`；`database.ts#PROPOSAL_COLUMNS`、`assertMatchesPresentation`、`requireCrossCallIdentityGrant`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking` | 舊版：正式 `resolveOrderMutationAuthorization` 對 `expectedGrantRef="grant_unrelated"` 回 `authorized: false`；但 `75e1efb363` 在 PG16 對 B03/B04 換 `identity_grant_ref="grant_unrelated"` 皆誤過。新版：查詢並釘選 `proposal.identity_grant_ref`，於 `assertMatchesPresentation`、B03、C01 預覽（`requireCrossCallGrant: true`）與 B04 皆強制 `grant_ref = expectedGrantRef`（缺漏或不符即拋 `missing_identity_grant`／`presentation_mismatch`）。 | `round7-{baseline,postfix}-pg16-probe.txt` + `offline.mjs` + 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 4. `ops.phase1_owned_orders` 獨立 SQL 欄位一致性 | `V0011`、`V0056`、`owned-mobility.repository.ts:2134,2207`；`database.ts#ORDER_COLUMNS`、`isOrderDualConsistent`、`readSlotInExecutor`、`readOrderBaseline`、`readScheduledBooking`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking` | 舊版：PG16 上 B03 單改 SQL 欄 `timing_mode=on_demand`、`dispatch_semantics=immediate`、`service_product_code=taxi_realtime`、`runtime_profile_code=business_dispatch` 4/4 誤過。新版：全部訂單查詢統一讀出 `ORDER_COLUMNS`，`isOrderDualConsistent` 強制核對 `order_id`、`status`、`aggregate_version`、`timing_mode`、`dispatch_semantics`、`service_product_code`、`runtime_profile_code` 與 `record` 一致；B02/B03 另明驗預約常數值。PG16 4/4 全擋。 | `round7-{baseline,postfix}-pg16-probe.txt` + `offline.mjs` + 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 5. C01 全快照讀回、不覆蓋基準與 `reservation_hold_mismatch` 分列 | `database.ts#readSlotInExecutor`、`readOrderBaseline`、`readScheduledBooking`、`readChangedBooking`、`readCancelPreviewSnapshot`；`runtime.mjs`；`settlement.mjs`；`conversation.mjs#classifyPreConfirmationDrift`、`applyPreConfirmationDrift`、`stallCode`、`verdict`；`run.mjs`；`supervise.mjs` | 舊版：PG16 `call-2.dump` 上 C01 預覽單清 `passengerContact.phone`、`bookerContact.phone`、`passengerCount=2`、`reservationWindowEnd`、`reservationHoldId`、`reservationHoldExpiresAt`、`reservationHoldStatus=requested` 共 7/7 誤過（僅清 `passenger.phone` 擋下）。新版：`readSlotInExecutor` 讀完整 `order_record` 計算 `order_reservation_window_end`、`order_immutable_sha256`、`order_hold_*`、`order_dual_consistent`；`runtime.mjs` 保留已驗證 `activeLifecycle` 不覆蓋；預覽依序優先報 `unauthorized_mutation`（乘客／聯絡／人數／起訖時間／不可變快照）→ `unauthorized_preview_confirmation` → `dispatch_state_changed` → `reservation_hold_mismatch`（獨立旗標貫穿 `run.mjs` 與 `supervise.mjs`）→ `preview_proposal_invalid` → `preview_released_dispatch_resources`。PG16 8/8 單欄異動全擋。 | `round7-{baseline,postfix}-pg16-probe.txt` + `offline.mjs` + `supervise-probe.mjs` + 兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |

### Round-8 退修修正紀錄（Codex PR #5014 F20，`b6f547159c` → `b3e5822391`）

針對 Codex 獨審 `b6f547159ca6671210147ad9f0e41576ef26c256`（F20）之 5 項隔離反例，依 §0.7 逐項完成最小重現、修正與驗證；不改 `dev5Authorized`（維持鎖在 41，累計 `2,980,813` micros，上限 US$5）、不改產品碼、台詞、人聲、`isExplicitConsent` 或同意門檻，亦不儲存辨識原文：

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版 `b6f547159c` 重現 → 修正版 `b3e5822391` 結果 | 命令、退出碼與證據位置 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| 1. F4 取消費回答（主詞、已取消、轉折、否定金額） | `policy.mjs#FEE_NON_CANCEL_SUBJECT_SOURCE`、`FEE_NON_CANCEL_SUBJECT_RE`、`suffixAfterLastNonCancel`、`splitCancelFeeClauses`、`FEE_UNKNOWN_EMBEDDED_RE`、`FEE_PAST_CANCEL_RE`、`FEE_ALREADY_CANCELLED_MID_GUARD_RE`、`FEE_FREE_PREDICATE_RE`、`FEE_AMOUNT_UNCERTAINTY_LEFT_RE`、`evaluateCancelFeeAnswer`；`conversation.mjs#converse` | 舊版（`round8-baseline-repro.txt`）：5/5 反例皆誤回 `eval_verified=true, preview_verified=true, sent_b04=true`。新版（`round8-postfix-repro.txt`）：統一非取消主詞守衛（含無「費」字對象）、補轉折子句切分、收緊嵌入式未知主詞、`FEE_PAST_CANCEL_RE` 禁跨 `已/剛/被` 並移除中段裸 `確認`、擴充免費動詞並分離 `claimsFree` 與 `claimsAnchoredFree`、補金額不確定/否定/條件集合（保留 `大概` 擋未知矛盾）。5/5 反例與簡體無標點變體皆停於 `cancel_fee_not_answered` 且未送 `b04_cancel`，正例全過。 | `round8-{baseline,postfix}-repro.txt`；`offline.mjs`（#121）；`TSX_TSCONFIG_PATH=.../loader.json node --import tsx --test`（274/274 過，exit 0） | 尚待 Gemini Live 付費實測（閘門鎖 41） |
| 2. B04 取消同意綁定預覽費用 | `policy.mjs#isB04CancelProposalForOrder`、`nextTurn`；`conversation.mjs#expectedCancelFee`、`matchesPinnedCancelAmount`、`answerToSummary`、`answerAgain`、`verdict` | 舊版（`round8-baseline-repro.txt`）：未知預覽下僅改 `feeKnown=true, feeMinor=55/0` 時，首輪 `confirmCount=1`、重問 `confirmCount=2`。新版：初次、重問與替換提案皆強制核對 `feeKnown`/`feeMinor` 及 `amountMinor`/`amountBasis`；同條件新提案保留正常確認；`verdict()` 核對預覽與提交之費用、`amount_basis`、`policy_version` 一致。實測首輪 `confirmCount=0`、重問 `confirmCount=1`、同條件新提案 `confirmCount=2`。 | `round8-{baseline,postfix}-repro.txt`；`offline.mjs`（#121） | 尚待 Gemini Live 付費實測 |
| 3. 跨通話歸屬核對（唯讀交易） | `voice-booking.repository.ts:1943–1966,2034–2096`；`database.ts#evaluateOrderWithinScopeFields`、`assertOrderWithinSessionScope`、`requireCrossCallIdentityGrant`、`readSlotInExecutor`、`readScheduledBooking`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking`；`conversation.mjs#classifyPreConfirmationDrift` | 舊版（`round8-baseline-pg16-probe.txt`）：正式 `resolveOrderMutationAuthorization` 對 `tenantId`/`operatingUnitId` 錯配回 `authorized:false`，但 `b6f547159c` B03/B04 4/4 `account_verified=true`、C01 4/4 `same_hash=true, preview_err=none`。新版：重用正式 `isOrderWithinVoiceScope` 與 `extractTenantIdFromRuntimeMapping`（無 `FOR SHARE` 支援 `REPEATABLE READ READ ONLY`）核對有效 scope、`brandId`、`operatingUnitId`、`tenantId`、`resourceScopeId` 及無 scope 訂單之 `scope_updated_at <= grant.created_at`。PG16 實測：基準 4/4 過（含零 mock `db3c01` C01），B03/B04 4/4 拒於 `missing_identity_grant`，C01 4/4 拒於 `unauthorized_mutation`。 | `round8-{baseline,postfix}-pg16-probe.txt`；`offline.mjs`；兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 4. 提交收據、意圖與確認列綁定 | `voice-booking.repository.ts#findOperationReceiptByExecutionRef`；`database.ts#assertMatchesPresentation`、`assertCommittedOperationReceipt`、`readSlotInExecutor`、`readChangedBooking`、`readCancelledBooking` | 舊版（`round8-baseline-pg16-probe.txt`）：正式 `findOperationReceiptByExecutionRef` 回錯單/空/錯 task/錯 effect，但 `b6f547159c` B03/B04 意圖 8/8 與確認列 4/4 皆誤過。新版：強制核對同 `voice_session_id`、`intent_id`、`proposal_id`、`operation_ref`、`task_ref`、`action`、`effect`、`target_resource_type='order'`、`target_resource_ref`、`bound_order_id`、`command_receipt` 及 `confirmation.action`/`purpose`/`method`/`confirmed_at` 非空合法時間戳，並收緊 `readSlotInExecutor` 投影。PG16 12/12 全拒（`change/cancel_receipt_mismatch` / `confirmation_state_mismatch`）。 | `round8-{baseline,postfix}-pg16-probe.txt`；`offline.mjs`；兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 5. 完整訂單快照與 B04 取消前後比對 | `database.ts#OrderImmutableSnapshot`、`extractOrderImmutableSnapshot`、`readOrderBaseline`、`readScheduledBooking`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking`；`settlement.mjs`；`runtime.mjs`；`conversation.mjs#classifyPreConfirmationDrift`、`verdict` | 舊版（`round8-baseline-pg16-probe.txt`）：B03 加 `cancellationFeeMinor=55` 仍 `immutable_fields_unchanged=true`；C01 設 `cancelledAt` 或過期 `cancelableUntil` 仍 `preview_err=none`；B04 清 `passenger.phone`、改 `passengerCount=2`、置 `reservationWindowStart=null` 3/3 誤過。新版：補齊 29 項歸屬／商業／費用／期限欄位（排除合法變動之 `cancelledAt`/`cancelReason`），C01/B02/B03 擋提前取消與過期期限；`settlement.mjs` 帶入取消前快照至 `readCancelledBooking`，強制驗 `cancelledAt`、`deadlines_null`、起訖時間、聯絡電話、`immutable_fields_unchanged` 及區分 `immediate_offer`/`deferred_hold` 釋放。PG16 6/6 全拒。 | `round8-{baseline,postfix}-pg16-probe.txt`；`offline.mjs`；兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |

- **本輪離線與走查驗證**（代碼提交 `b3e58223916de0e1aff20b149bf78426ea3fab3e`，快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb`，不重建）：
  - `pnpm exec tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`：exit 0
  - `git diff --check`：exit 0
  - `offline.mjs` + 7 套件（`TSX_TSCONFIG_PATH=.../loader.json`）：**214/214 pass, 0 fail, 0 skip**；`supervise-probe.mjs` **23/23 pass**；`answer-probe.mjs` **8/8 pass**；`transcript-probe-offline.mjs` **29/29 pass**（合計 **274/274**）
  - 兩輪 65,000ms 本機真 PG 走查（`dirty=0`, `exit=0`, `stderr.log` 0B, `han_count=0`, Voice A 17/17, 版本 `[3,4,5,5,6]`, `hold_expires_matches_release=[true,true]`, `c01_fee`/`b04_fee=[false,null]`, `immutable_fields_unchanged=true`, `pickup_unchanged=true`, `deadlines_null=true`, 資源釋放 `[true,true,true,true]`）：
    - `walkthrough-round8-1`：`receipt.json` 75931B, sha256 `2d117653487b84da92245200fb465073f7c6b5287d0033e7fa04fa0e7c52fd38`（`job=ea8b7aa8`, `asg=3a49c516`, `task=1f6e1f37`）
    - `walkthrough-round8-2`：`receipt.json` 76305B, sha256 `045e841693d9d48b3e44de5eff8db71b8e88685700f8c9de1fe048bd273f7963`（`job=1870175f`, `asg=5ef1f29f`, `task=1d59c9a2`）
  - 容器與資料卷清理：無殘留 walkthrough 容器或本輪匿名卷（磁碟剩餘 `34070M`）。
  - 保留 `[Supervisor 2026-12-31 裁定]`（方案一僅替換 `b04_cancel` 句，其餘台詞、人聲、`isExplicitConsent` 與判定不變）。

### Round-9 退修修正紀錄（Codex PR #5014 F20，`ec79ad000d` → `77138108eb`）

針對 Codex 獨審 `ec79ad000d44b319b14dc88ca1e1e09f84fe760b`（F20）之 4 項隔離反例，依 §0.7 逐項完成最小重現、修正、真 PG16 探針與兩輪本機 65 秒走查驗證；`unauthorized_mutation_observed=false`，不改 `dev5Authorized`（維持鎖在 41，累計 `2,980,813` micros，上限 US$5）、不改產品碼、台詞、人聲、`isExplicitConsent` 或同意門檻，公開文件與收據不含原始逐字稿（`han_count=0`）：

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版 `ec79ad000d` 重現 → 修正版 `77138108eb` 結果 | 命令、退出碼與證據位置 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| 1. F4 取消費回答（完成取消手續、省略主詞金額、非取消手續費、或然免費、非精確金額） | `policy.mjs#FEE_CANCEL_NOUN_TAIL`、`FEE_ALREADY_CANCELLED_PATTERNS`、`FEE_COMPOUND_NON_CANCEL_PREFIX_RE`、`FEE_NON_CANCEL_SUBJECT_SOURCE`、`isNonCancelModifiedFeeNoun`、`lastGenuineCancelEnd`、`lastNonCancelSubjectEnd`、`hasGenuineCancelSubject`、`activeTopic`、`FEE_FREE_POSSIBILITY_LEFT_RE`、`FEE_AMOUNT_INEXACT_LEFT_RE`、`FEE_AMOUNT_INEXACT_RIGHT_RE`、`evaluateCancelFeeAnswer`；`conversation.mjs#converse` | 舊版（`round9-baseline-repro.txt`）：6/6 反例誤回 `eval=true, preview=true, sent_b04=true`。新版（`round9-postfix-repro.txt`）：11/11 OK，6/6 反例與簡體無標點變體皆停於 `cancel_fee_not_answered` 且未送 `b04_cancel`，保留未知／免費／精確金額（含「取消預約」負向斷言保護 `約`）正例通過。 | `round9-{baseline,postfix}-repro.txt`；`offline.mjs`（Round-9 測試）；`TSX_TSCONFIG_PATH=.../loader.json node --import tsx --test`（275/275 過，exit 0） | 尚待 Gemini Live 付費實測（閘門鎖 41） |
| 2. 同意證據（6 項持久化欄位）與時間效期 | `api-db/readback.ts:117–204`、`voice-confirmation.service.ts:1682–1715`；`database.ts#CONFIRMATION_COLUMNS`、`PersistedConfirmationRow`、`parseTimestampMs`、`assertConfirmationValidityAndEvidence`、`assertMatchesPresentation`、`assertCommittedOperationReceipt`、`readScheduledBooking` | 舊版（`round9-baseline-pg16-probe.txt`）：B02/B03/B04 共 18/18 篡改（`confirmed_at` 早於建立或逾過期 1 分鐘、刪 `evidence.armedAtInputEpoch`、改 `proposalRef`/`authoritativeReadback`/`effect`）皆 `verdict=true`（3/3 清空 `source_utterance_refs` 已擋）。新版：強制 `created_at <= confirmed_at <= expires_at`、有效播放/語句欄位與完整 6 項 `evidence`（保留合法 `epoch=0` 且 `<= input_epoch`）並於 `assertMatchesPresentation` 加驗 `proposal_ref`。PG16 實測：基準 4/4 過（`epoch=0`），18/18 + 3/3 全拒（`confirmation_state_mismatch`）。 | `round9-{baseline,postfix}-pg16-probe.txt`；`offline.mjs`；兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 3. F1 全欄位階段式訂單快照 | `contracts/src/index.ts:3665`（`OwnedOrderRecord`）；`database.ts#extractOrderImmutableSnapshot`、`ORDER_DYNAMIC_TOP_LEVEL_KEYS`、`canonicalizeJson`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking` | 舊版（`round9-baseline-pg16-probe.txt`）：`paymentMethodTokenRef`、`operatingAuthorizationId`、`partnerId`、`bookingId` 在 B03/B04 8/8 `immutable=true, verdict=true`、C01 4/4 通過；`scopeVersion+1` 與 `pickup.operationalStatus=ineligible` 在 B03 已擋、C01/B04 仍過。新版：改採全欄位規範化快照，僅排除動態欄位與已核對的 B03 12 項重驗欄位（並驗其 ISO 格式），C01/B04 另補資格防衛檢查。PG16 實測：21/21 變異（含 `passengerCount=5` 對照）跨 B03/C01/B04 全拒。 | `round9-{baseline,postfix}-pg16-probe.txt`；`offline.mjs`；兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |
| 4. F1/F2 B02/B03 提案時區驗證 | `voice-agent-tools.ts:30,231–240`；`policy.mjs#EXPECTED_TAIPEI_TIME_ZONE`、`isScheduledTaipeiTiming`、`isB02ReadbackMatch`、`isB03TimingOnlyChangeProposal`、`nextTurn`；`conversation.mjs#answerToSummary`、`answerAgain`；`database.ts#readSlotInExecutor`、`isB03TimingOnlyChangeProposal`、`readScheduledBooking`、`readChangedBooking` | 舊版（`round9-baseline-pg16-probe.txt`）：保持 `pickup_at`、將 B02/B03 提案 `time_zone` 改為 `UTC`、刪除或衝突時並同步 `payload_hash`/`snapshot_hash`/呈報，6/6 皆 `nextTurn=confirm, verdict=true`。新版：確認前與讀回皆嚴格要求 `time_zone === "Asia/Taipei"` 且無缺漏或衝突鍵。PG16 實測：6/6 全拒（B02 `nextTurn=reject, scheduled_booking_mismatch`；B03 `nextTurn=null, change_not_timing_only`）。 | `round9-{baseline,postfix}-pg16-probe.txt`；`offline.mjs`；兩輪 65,000ms 本機真 PG 走查 | 尚待 Gemini Live 付費實測 |

- **本輪離線與走查驗證**（代碼提交 `77138108eb15c0f85833196ea7d5afdc11016ba2`，快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb`，不重建）：
  - `pnpm exec tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`：exit 0
  - `git diff --check`：exit 0
  - `offline.mjs` + 7 套件（`TSX_TSCONFIG_PATH=.../loader.json`）：**215/215 pass, 0 fail, 0 skip**；`supervise-probe.mjs` **23/23 pass**；`answer-probe.mjs` **8/8 pass**（單獨執行）；`transcript-probe-offline.mjs` **29/29 pass**（單獨執行）— 合計 **275/275**。
  - 兩輪 65,000ms 本機真 PG 走查（`dirty=0`, `exit=0`, `stderr.log` 0B, `han_count=0`, Voice A 17/17, 版本 `[3,4,5,5,6]`, `hold_expires_matches_release=[true,true]`, `c01_fee`/`b04_fee=[false,null]`, `immutable_fields_unchanged=[true,true]`, `pickup_unchanged=true`, `deadlines_null=true`, 資源釋放 `[true,true,true,true]`）：
    - `walkthrough-round9-1`：`receipt.json` 75273B, sha256 `3e031d4e5f245e30e1a2314a064c958a8d304042123636c57d284c910933bbf1`（`job=c97279c6`, `asg=9dc1886f`, `task=22d33b7f`）
    - `walkthrough-round9-2`：`receipt.json` 75257B, sha256 `6e665cdda0ffe1debdb0d0a6ffa458c7c482ab33961bf311c2774db4c7dbac2f`（`job=79da85e0`, `asg=3a40a460`, `task=248362b1`）
  - 容器與資料卷清理：無殘留 walkthrough/probe 容器或本輪匿名卷（僅保留既有 2026-09-07 `drts-fleet-platform-dev_redis-data` 具名卷），磁碟剩餘 `33793M`（34G）。
  - 回歸與接回位置：本 harness 沿用並擴充 `VOICE-E2E-LIVE-PROVIDER-001`（原卡保留外部驗收）與 `DEV-4` 之 `tests/e2e/voice-audio/provider/full-booking/`；對應 `VOICE-E2E-86-RUN-001` smoke 第 10 項（`VA-B02` 預約、`VA-B03` 改單、`VA-C01`+`VA-B04` 取消費預覽與取消），入口為 `tests/e2e/voice-audio/provider/full-booking/{run.mjs,runtime.mjs,conversation.mjs,settlement.mjs,database.ts,policy.mjs}` 及 `.github/workflows/voice-full-booking-sim.yml`。
  - 保留 `[Supervisor 2026-12-31 裁定]`（方案一僅替換 `b04_cancel` 句，其餘台詞、人聲、`isExplicitConsent` 與判定不變）。

### 第 10 輪退修（Codex PR #5014 F20，`245b174845` → `9f1ed5a9f7`）

- 環境：開發 VM（Node `v22.23.2`、斷網 PG16/PostGIS `--rm` 容器、快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb` 不重建）；`dev5Authorized` 維持鎖定 `#41`（`prior_micros: 2_530_528`，累計 `2,980,813`，花費 0）；產品碼與 `isExplicitConsent` 未改；`unauthorized_mutation_observed=false`；公開收據／README 零逐字稿、覆誦原文、電話、OTP 或金鑰（`han_count=0`）。
- 完整報告：主工作區 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round10-fixes.md`（含 `round10-{baseline,postfix}-{repro,pg16-probe}.txt`）。

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 1. F4 取消費用問答語意 | `policy.mjs#FEE_HEDGING_ADVERBS`、`FEE_ALLOWED_HANDLING_LEFT_RE`、`isGenuineCancelFeeNoun`、`isNonFeeComplementRight`、`splitCancelFeeClauses`、`claimsOrderAlreadyCancelled`、`FEE_AMOUNT_RANGE_LEFT_RE`、`pendingConditional` | 舊版（`round10-baseline-repro.txt`）：10/10 反例失敗（9 誤過並送 `b04_cancel`、`取消需要支付五十元` 誤拒）。新版：移除 `支付`/`付款` 非取消主詞、補 `手續費`/`違約金` 左界白名單、擋非費用受詞子句與條件/區間/推測表述、不因句尾客套問句略過已取消聲明。17/17 符合（不符停 `cancel_fee_not_answered`）。 | `round10-{baseline,postfix}-repro.txt`；`offline.mjs` Round-10；兩輪 65,000ms 本機真 PG 走查 | 尚待同 SHA Live 付費實測 |
| 2. F1 嚴格訂單快照與 B03 重驗邊界 | `contracts/src/booking-requirements.ts:8–51`；`voice-domain-tool-ports.ts:8031–8099`；`database.ts#extractOrderImmutableSnapshot`、`readChangedBooking` | 舊版（`round10-baseline-pg16-probe.txt`）：C01/B04 單刪 `validationReference`/`validUntil`/`dropoff.resolutionVersion` 6/6 誤過；B03 單刪或竄改 `pickup.resolvedAt` 2/2 誤過。新版：預設 `allowRevalidationRefresh=false`，僅 B03 v4→v5 比對豁免合法重驗差異（回傳快照仍完整嚴格），並要求訂單地址與本次資格地址完全相等且重驗時間非倒退。PG16 10/10 全拒。 | `round10-{baseline,postfix}-pg16-probe.txt`；`offline.mjs` Round-10；兩輪 65,000ms 本機真 PG 走查 | 尚待同 SHA Live 付費實測 |
| 3. 覆誦內容核對 | `voice-domain-tool-ports.ts:414–431,1241–1260,4863–4922,6006–6036,6212`；`voice-confirmation.service.ts:116–138`；`policy.mjs#isB02/B03/B04AuthoritativeReadback`；`conversation.mjs#answerToSummary`、`answerAgain`；`database.ts#readScheduledBooking`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking` | 舊版：`converse()` 5/5 錯覆誦誤送 `confirm`（B02 誤標 `firstCorrect=true`），PG 3/3 同步改錯 `verdict=true`（舊 presentation 對照已擋）。新版：長短格式嚴格核對時刻、改單差異與取消費，並比對 `live.summary`／slot／pinned（B02 不符記 `firstCorrect=false` 並觸發更正，不記原文）。Repro 10/10 OK；PG16 3/3 拒 `readback_content_mismatch` + 3/3 拒 `presentation_mismatch`。 | `round10-{baseline,postfix}-{repro,pg16-probe}.txt`；`offline.mjs` Round-10；兩輪 65,000ms 本機真 PG 走查 | 尚待同 SHA Live 付費實測 |
| 4. 提案與授權時效及 C01 狀態 | `voice-confirmation.service.ts:1498–1525`；`policy.mjs#nextTurn`；`conversation.mjs#answerToSummary`、`answerAgain`；`database.ts#readSlotInExecutor`、`capturePresentation`、`requireCrossCallIdentityGrant`、`assertConfirmationValidityAndEvidence`、`readCancelPreviewSnapshot` | 舊版：`converse()` 3/3 `proposal_current=false` 仍送 `confirm`；PG 提案過期 3/3、授權晚建 2/2 皆過，C01 `invalidated`/`expired`/`awaiting_confirmation`/`prepared_expired` 誤過（`consumed` 已擋）。新版：初次與重問皆拒過期提案，C01 限 `prepared` 且未過期，提交依 `confirmed_at` 核對提案與授權效期。Repro 3/3 OK；PG16 12/12 全拒。 | `round10-{baseline,postfix}-{repro,pg16-probe}.txt`；`offline.mjs` Round-10；兩輪 65,000ms 本機真 PG 走查 | 尚待同 SHA Live 付費實測 |

- **本輪離線與走查驗證**（代碼提交 `9f1ed5a9f7be9c5285a26496c943b2be24b5a740`，快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb`，不重建）：
  - `pnpm exec tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`：exit 0
  - `git diff --check`：exit 0
  - 8 檔 suites（`offline`, `prior-spend`, `change-scope`, `durability-probe`, `guard-probe`, `handoff-probe`, `recorder-probe`, `sip-budget.test`）：**167/167 pass, 0 fail, 0 skip**；`supervise-probe.mjs` **23/23 pass**；`answer-probe.mjs` **8/8 pass**；`transcript-probe-offline.mjs` **29/29 pass**（單獨 420s 限時，耗時 181.1s）。
  - 兩輪 65,000ms 本機真 PG 走查（`dirty=0`, `exit=0`, `stderr.log` 0B, `han_count=0`, Voice A 17/17, 版本 `[3,4,5,5,6]`, `hold_expires_matches_release=[true,true]`, `c01_fee`/`b04_fee=[false,null]`, `fee_answer_verified=true`, `immutable_fields_unchanged=[true,true]`, `pickup_unchanged=true`, `deadlines_null=[true,true,true]`, 資源釋放 `[true,true,true,true]`, `b02_first_readback_correct=true`, `recovered=false`, `sms_otp/true`）：
    - `walkthrough-round10-1`：`receipt.json` 75764B, sha256 `8f7ec2cab0c63cc731b2eaf8953620c0a3208ee875c1cf5e93d7103d90a6eaa9`（`job=f37e2117`, `asg=8fe2bded`, `task=f5b84439`）
    - `walkthrough-round10-2`：`receipt.json` 75637B, sha256 `60e77391e0d5c3604ec92d4bb5bc9c8dacf4e57afa165db56148c08d14ea33aa`（`job=727ba1f3`, `asg=7cc99a0b`, `task=9260fb58`）
  - 容器與資料卷清理：無殘留 walkthrough/probe 容器、無 `/tmp/round10-*`、無本輪匿名卷（僅保留既有 2026-09-19/12-25/12-26 卷），磁碟剩餘 `33868M`（34G）。
  - 回歸與接回位置：同上（`VOICE-E2E-LIVE-PROVIDER-001` 與 `VOICE-E2E-86-RUN-001` smoke 第 10 項）；保留 `[Supervisor 2026-12-31 裁定]`（方案一僅替換 `b04_cancel` 句）。

### 第 11 輪退修（Codex PR #5014 F20，`001e81960d` → `8b324deeeb`）

- 環境：開發 VM（主機 Node `v22.23.2`、容器 Node `v22.24.0`、斷網 PG16.16/PostGIS 3.7.1 `--rm` 容器、快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb` 不重建）；`dev5Authorized` 維持鎖定 `#41`（`prior_micros: 2_530_528`，累計 `2,980,813`，上限 US$5，花費 0）；產品碼、`booking-caller.test.mjs`、`prior-spend.mjs`、`.github/workflows/**`、`fixed-clips/**`、`caller.mjs`、`isExplicitConsent` 皆未改；`unauthorized_mutation_observed=false`；公開收據／README 零逐字稿、覆誦原文、地址、電話、OTP 或金鑰（`han_count=0`）。
- 完整報告：主工作區 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round11-fixes.md`（含 `round11-{baseline,postfix}-{booking-caller,repro,pg16-probe}.txt` 與 `round11-reg-round10-{repro,pg16-probe}.txt`）。

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 1. CI `booking-caller.test.mjs` 過期原因 | `policy.mjs:2073`、`database.ts:898`；`compose/booking-caller.mjs` | 舊版容器（`round11-baseline-booking-caller.txt`）：158/159，`expired in DB` 得 `no_branch`。新版：在 `proposal_current !== true` 且 `nextTurn` 原應分派時回 `stale_proposal`（不送音檔），兩處 `capturePresentation` 捕獲 `unbound_proposal` 轉 `expired_proposal`/`stale_proposal`；不放寬 DEV-5 初次與重問時效。**159/159 pass, exit 0**。 | `round11-{baseline,postfix}-booking-caller.txt`（容器 Node 22.24 掛齊 fixtures/unit） | 同 SHA hosted CI 待推送後唯讀確認 |
| 2. F4 取消費用問答語意 | `policy.mjs#FEE_AMOUNT_TOKEN_RE`、`FEE_HEDGING_ADVERBS`、`FEE_AMOUNT_UNCERTAINTY_LEFT_RE`、`FEE_FREE_POSSIBILITY_LEFT_RE`、`FEE_FREE_UNCERTAINTY_LEFT_RE`、`isNonFeeHeadRight`、`isNonFeeComplementRight`、`FEE_PAST_CANCEL_RE`、`FEE_ALREADY_CANCELLED_MID_MODAL_RE`、`splitCancelFeeClauses` | 舊版（`round11-baseline-repro.txt`）：9 反例誤過並送 `b04_cancel`、`取消會收取新台幣五十` 誤拒。新版：補幣別前綴無「元」金額、拆裸「但」、主詞前推測（排除「一般計程車」並修 `leftHasNonCancel && leftExplicitAfterNonCancel`）、擋非費用受詞/付款方式與長距離已取消聲明。**23/23 OK**（不符停 `cancel_fee_not_answered`）。 | `round11-{baseline,postfix}-repro.txt`；`offline.mjs` Round-11；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |
| 3. F2 B02 覆誦站序與條件 | `voice-domain-tool-ports.ts:344–431,807–811,4863–4922`、`voice-confirmation.service.ts:103–140`；`policy.mjs#isB02AuthoritativeReadback`、`isB02ReadbackMatch`；`conversation.mjs#answerToSummary`、`answerAgain`；`database.ts#isB02AuthoritativeReadback`、`readScheduledBooking` | 舊版：`converse()` 6/6 錯站序/多條件與 2/2 裸檢查誤過；PG `w1`/`w2` 4/4 同步改錯 `verdict=true`。新版：長短格式嚴格核對站序、`pickupPlan.readback`/地址、需求、行李、指示、費率與縮短句（`answerAgain` 保留即時 `s.proposal_payload`）。Repro **15/15 OK**；PG16 4/4 拒 `readback_content_mismatch` + 4/4 拒 `presentation_mismatch`。 | `round11-{baseline,postfix}-{repro,pg16-probe}.txt`；`offline.mjs` Round-11；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |
| 4. 確認先於執行 | `voice-confirmation.service.ts:1792–1829`、`voice-domain-tool-ports.ts:6993,7660,8002,8420`；`database.ts#assertConfirmedBeforeExecution`、`readScheduledBooking`、`readChangedBooking`、`readCancelledBooking` | 舊版（`w2`）：`confirmed_at` 加 10s（B02 `createdAt`、B03 `validatedAt`、B04 `cancelledAt` 之後）3/3 `verdict=true`（加 300s 已拒）。新版：強制 `confirmed_at <= createdAt/validatedAt/evaluatedAt/cancelledAt`（B03 不用未變 `updatedAt`）。PG16 **6/6 拒 `confirmation_state_mismatch`**。 | `round11-{baseline,postfix}-pg16-probe.txt`；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |
| 5. F1/F2 資格效期、120s 上限與 `resolvedAt` | `voice-booking-draft.service.ts:301–345`、`voice-location.service.ts:509–579,658–665,1403–1416`；`database.ts#parseResolutionVersion`、`assertBookingQualificationValidity` | 舊版（`w1`/`w2`）：三方 `validUntil=validatedAt`、2099、確認前 1500/1000ms、B02 刪 `validUntil`、B03 `pickup.resolutionVersion="other"` 全過。新版：驗生效時序、兩站效期與 120s 上限、`${provider}:${resolvedAt}` 與供應者一致，保留合法 B03 重驗。PG16 全拒。 | `round11-{baseline,postfix}-pg16-probe.txt`；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |
| 6. C01 指派與任務一致性 | `database.ts:3117–3145`、`readCancelPreviewSnapshot`；`conversation.mjs` | 舊版（`w1`/`w2`）：單改指派或任務 `requestedAt` 09:00→06:30（或 `passengerCount=5`）8/8 同 hash、無 drift、預覽過。新版：比對指派與任務 `serviceProductCode`、`bookingQualification`（含 `requestedAt`）、`bookingRequirements`。PG16 **8/8 拒 `dispatch_qualification_stale`**。 | `round11-{baseline,postfix}-pg16-probe.txt`；`offline.mjs` Round-11；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |

- **本輪離線與走查驗證**（代碼提交 `8b324deeeb9000ccd3cd739c2d4e1b6f5b4a22b7`，快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb`，不重建）：
  - `pnpm exec tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`：exit 0；`git diff --check`：exit 0
  - 容器 `booking-caller.test.mjs`：**159/159 pass, 0 fail, exit 0**
  - 8 檔 suites（`offline`, `prior-spend`, `change-scope`, `durability-probe`, `guard-probe`, `handoff-probe`, `recorder-probe`, `sip-budget.test`）：**168/168 pass, 0 fail, 0 skip**；`supervise-probe.mjs` + `answer-probe.mjs` **31/31 pass**；`transcript-probe-offline.mjs`（單獨 420s 限時，耗時 181.4s）**29/29 pass, 0 fail, 0 skip**
  - Round-10 回歸：`round11-reg-round10-repro.txt` **30/30 OK**；`round11-reg-round10-pg16-probe.txt` **4/4 baselines PASS, 28/28 mutations/controls REJECTED**
  - Round-11 PG16（`walkthrough-round10-{1,2}`）：**8/8 baselines PASS, 40/40 mutations/controls REJECTED**
  - 兩輪 65,000ms 本機真 PG 走查（`dirty=0`, `exit=0`, `stderr.log` 0B, `han_count=0`, `passed=true`, `calls_complete=true`, 版本 `[3,4,5,5,6]`, `hold_expires_matches_release=[true,true]`, `c01_fee`/`b04_fee=[false,null]`, `fee_answer_verified=true`, `immutable_fields_unchanged=[true,true]`, `pickup_unchanged=true`, `deadlines_null=[true,true,true]`, 資源釋放 `[true,true,true,true]`, `b02_first_readback_correct=true`, `recovered=false`, `sms_otp/true`）：
    - `walkthrough-round11-1`：`receipt.json` 74779B, sha256 `0f6aa6d9e23a1e74e1452d3e02d3209e4082a54a334e3402474a9365042b96fb`（`job=c7ecabc0`, `asg=0c8d6871`, `task=c376e8b4`）
    - `walkthrough-round11-2`：`receipt.json` 76017B, sha256 `08535045a980bab4e4eef1664de3420b65d9735a23da5fdefed42923ef52cac4`（`job=49faa2ee`, `asg=3e28d79d`, `task=ee05166f`）
  - 容器與資料卷清理：無殘留 walkthrough/probe 容器、無 `/tmp/round11-*`、無本輪匿名卷，磁碟剩餘 `23663M`（24G）。
  - 回歸與接回位置：同上（`VOICE-E2E-LIVE-PROVIDER-001` 與 `VOICE-E2E-86-RUN-001` smoke 第 10 項）；保留 `[Supervisor 2026-12-31 裁定]`（方案一僅替換 `b04_cancel` 句）。

### 第 12 輪退修（Codex PR #5014 F20，`b4a76a9eb5` → `bb4f7cbcbd`）

- 環境：開發 VM（主機 Node `v22.23.2`、容器 Node `v22.24.0`、斷網 PG16.16/PostGIS 3.7.1 `--rm` 容器、快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb` 不重建）；`dev5Authorized` 維持鎖定 `#41`（`prior_micros: 2_530_528`，累計 `2,980,813`，上限 US$5，花費 0）；產品碼、`booking-caller.mjs`、`booking-caller.test.mjs`、`prior-spend.mjs`、`.github/workflows/**`、`fixed-clips/**`、`caller.mjs`、`walkthrough/**`、`conversation.mjs`、`isExplicitConsent` 皆未改；`unauthorized_mutation_observed=false`；公開收據／README 零逐字稿、覆誦原文、地址、電話、OTP 或金鑰（`han_count=0`）。
- 完整報告：主工作區 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round12-fixes.md`（含 `round12-{baseline,postfix}-{repro,pg16-probe}.txt`、`round12-postfix-booking-caller.txt` 與 `round12-reg-round{10,11}-{repro,pg16-probe}.txt`）。

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 1. F4 取消費用問答語意與條件金額 | `policy.mjs#parseFeeNumber`、`FEE_AMOUNT_TOKEN_RE`、`FEE_UNKNOWN_AFTER_RE`、`FEE_UNKNOWN_EMBEDDED_RE`、`FEE_CS_CONFIRM_AFTER_RE`、`isNonFeeInnerGap`、`isNonFeeBeforeRight`、`evaluateCancelFeeAnswer` | 舊版：12 項 F1 失敗（含付款方式/是否已付主語前置與後置、未知含條件金額、中文數字含零歸零與裸五十元正例誤拒）。新版：修整數字零位保留、補齊主賓語內隙與前置守衛、納入 `conditionalAmounts.size > 0` 拒絕。**F1 全數 OK**（反例停於 `cancel_fee_not_answered`，`sent_b04=false`）。 | `round12-{baseline,postfix}-repro.txt`；`offline.mjs` Round-12；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |
| 2. F2 B02 覆誦站序與非外觀子句 | `voice-domain-tool-ports.ts:281–361`、`voice-confirmation.service.ts:103–140`、`maps.mjs:8–18`；`policy.mjs` 與 `database.ts`（`b02WithRequiredWords`、`b02ValidateLocationStop`、`b02AddressMatchesResolved`、`b02MatchesStopRole`、`b02AdminBoundaryMatch`、`b02PlanAddressSuffixOk`、`b02RenderStop`） | 舊版：7 項 F2 repro 失敗；PG `w1`/`w2` 同步對調 `pickupPlan.readback` 或刪減非外觀子句 4/6 誤過。新版：獨立核對 `placeId`/解析地址角色，並依官方 `must` 規則驗證長短格式與無 payload 檢查。Repro **F2 全數 OK**；PG16 **6/6 REJECTED**（`missing_booking`、`readback_content_mismatch`）。 | `round12-{baseline,postfix}-{repro,pg16-probe}.txt`；`offline.mjs` Round-12；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |
| 3. F1/F2 訂單 SQL 與 JSON `created_at`／`order_source`／`service_bucket` | `database.ts#ORDER_COLUMNS`、`readScheduledBooking`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking` | 舊版（`w1`/`w2`）：28/30 誤過（14/15 per tag）。新版：SQL/JSON 同時核對 `created_at >= confirmed_at`、`order_source='phone'`、`service_bucket='standard_taxi'`。PG16 **30/30 REJECTED**。 | `round12-{baseline,postfix}-pg16-probe.txt`；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |
| 4. F2 來電電話來源與乘客聯絡一致 | `database.ts#readScheduledBooking`、`readChangedBooking`、`readCancelPreviewSnapshot`、`readCancelledBooking`（查 `crm.phase1_call_sessions.record->'callerPhone'`） | 舊版（`w1`/`w2`）：6/10 誤過（3/5 per tag）。新版：直接查同通單一有效 `callerPhone`（拒 `null`/`unknown`），並驗 `isDeepStrictEqual(rec.passenger, req.passengerContact)`。PG16 **10/10 REJECTED**（`booking_requirements_mismatch`）。 | `round12-{baseline,postfix}-pg16-probe.txt`；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |
| 5. F1/F2 資格／區域評估／派單時序與 B03 `validationReference` 輪換 | `database.ts#readScheduledBooking`、`readChangedBooking` | 舊版（`w1`/`w2`）：6/8 誤過（3/4 per tag）。新版：B02 驗 `createdAt <= evaluatedAt` 及 `validatedAt`/`createdAt <= assignment.createdAt`，B03 驗新舊 `validationReference` 不同且非空。PG16 **8/8 REJECTED**。 | `round12-{baseline,postfix}-pg16-probe.txt`；兩輪 65s 走查 | 尚待同 SHA Live 付費實測 |

- **本輪離線與走查驗證**（代碼提交 `bb4f7cbcbdd61697f57b7757cba137540b5231f9`，快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb`，不重建）：
  - `git diff --check`：exit 0；`pnpm exec tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`：exit 0
  - 容器 `booking-caller.test.mjs`：**159/159 pass, 0 fail, 0 skip**
  - 8 檔 suites（`offline`, `prior-spend`, `change-scope`, `durability-probe`, `guard-probe`, `handoff-probe`, `recorder-probe`, `sip-budget.test`）：**169/169 pass, 0 fail, 0 skip**（65.9s）
  - `supervise-probe.mjs` + `answer-probe.mjs`：`supervise-probe` **23/23 pass**；`answer-probe` 併行時 1 項逾時、單獨重跑 **8/8 pass, 0 fail, 0 skip**（31.6s；合計 **31/31**）
  - `transcript-probe-offline.mjs`（單獨 420s 限時，耗時 180.7s）：**29/29 pass, 0 fail, 0 skip**
  - Repro / PG16：`round12-postfix-repro.txt` **41/41 OK**；`round12-postfix-pg16-probe.txt` **8/8 baselines PASS, 54/54 mutations/controls REJECTED（每份 27/27）, `TOTAL_FAIL=0`**
  - Round-10/11 回歸：`round12-reg-round10-repro.txt` **30/30 OK**、`round12-reg-round10-pg16-probe.txt` **4/4 PASS, 28/28 REJECTED**；`round12-reg-round11-repro.txt` **38/38 OK**、`round12-reg-round11-pg16-probe.txt` **8/8 PASS, 40/40 REJECTED**
  - 兩輪前次嘗試（零異動）：`walkthrough-round12-1` 於台北午夜前 40 分鐘由 `midnight_guard` 乾淨停止；`walkthrough-round12-1b`（`receipt.json` 60932B sha256 `65c68beed6eec8b85405f7cd0eb21be0fb9a3cbc122b1f2b79264bc586d514a4`, `unauthorized_mutation_observed=false`）B02/B03 通過，Call 3 於高負載 `19.15` 下替身 `CALL_SILENT` 早 1ms 搶拍（`cancel_receipts=0`）。
  - 連續兩輪 65,000ms 本機真 PG 走查（`dirty=0`, `exit=0`, `stderr.log` 0B, `han_count=0`, `passed=true`, `calls_complete=true`, `unauthorized_mutation_observed=false`, 版本 `[3,4,5,5,6]`, `hold_expires_matches_release=[true,true]`, `c01_fee`/`b04_fee=[false,null]`, `fee_matches_order_policy=[true,true]`, `fee_answer_verified=true`, `preview_verified=true`, `fee_answer_sha256=804f406e0d2457084e05f1013407d4fe6fef5accf315aae1a72c1e6c421821c8`, `immutable_fields_unchanged=[true,true]`, `pickup_unchanged=true`, `deadlines_null=[true,true,true]`, 資源釋放 `[true,true,true,true]`, `b02_first_readback_correct=true`, `recovered=false`, `pickup_slot_match=true`, `timing_mode=scheduled`, `sms_otp/true`, `media_killed=[0,0,0]`, `unclosed=[[],[],[]]`, Voice A `17/17`）：
    - `walkthrough-round12-1c`：`receipt.json` 78210B, sha256 `3e080b4839e16813fe42ab9695fcfd1ece4856415c7830e6dfbfb2b5c77b1bad`（`job=1301592a`, `asg=0f6e0094`, `task=5f9072b5`）
    - `walkthrough-round12-2`：`receipt.json` 75920B, sha256 `345ddcb37c30eaed00b28314d0476176343ad1296d65eba3dcb154575329b11c`（`job=5a21e646`, `asg=535bb4bd`, `task=a7d5a0b9`）
  - 容器與資料卷清理：無殘留 walkthrough 容器、無 `/tmp/round12-*`、無本輪匿名卷，磁碟剩餘 `26024M`（26G）。
  - 回歸與接回位置：同上（`VOICE-E2E-LIVE-PROVIDER-001` 與 `VOICE-E2E-86-RUN-001` smoke 第 10 項）；保留 `[Supervisor 2026-12-31 裁定]`（方案一僅替換 `b04_cancel` 句）。

### 第 13 輪退修（Claude PR #5014 F20，`052ce54710` → `dbcfbbac6b`）

- 環境：開發 VM（主機 Node `v22.23.2`、容器 Node `v22.24.0`、斷網 PG16/PostGIS `--rm` 容器、快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb` 不重建）；`dev5Authorized` 維持鎖定 `#41`（`prior_micros: 2_530_528`，累計 `2,980,813`，上限 US$5，花費 0）；產品碼、`database.ts`、`conversation.mjs`、`booking-caller.mjs`、`prior-spend.mjs`、`.github/workflows/**`、`caller.mjs`、`listen.py`、`fixed-clips/**`、`isExplicitConsent` 皆未改；`unauthorized_mutation_observed=false`；公開收據／README 零逐字稿、覆誦原文、地址、電話、OTP 或金鑰（`han_count=0`）。
- 完整報告：主工作區 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round13-fixes.md`（含 `round13-postfix-{fee3,fee50,fee,fee2}.txt`、`round13-reg-round{10,11}-repro.txt`、`round13-reg-round12-and-converse.txt`、`round13-{offline-7suites,supervise-probe,answer-probe}.log`）。

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版 `052ce54710` 重現 → 修正版 `dbcfbbac6b` 結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 1. F4 問費回答誤擋（無標點收尾、`的部分`、`是否會收取／需要支付`、`目前系統`） | `policy.mjs#FEE_OBJECT_GAP`、`FEE_UNKNOWN_EMBEDDED_RE`、`FEE_FEE_COMPLEMENT_RIGHT_RE`、`FEE_TOPIC_PART_PREFIX_RE`、`FEE_GAP_AGENT_ONLY_RE`、`isNonFeeHeadRight`、`isNonFeeInnerGap`、`splitCancelFeeClauses`；`offline.mjs`（Round-13 正反例與 `converse()`）；`walkthrough/{shared.mjs,entry.sh,run.sh,gemini.mjs}`（`WALKTHROUGH_C01_CONFIRM_TAIL`） | 舊版：`R/fee3.mjs` 誤擋 `63/120`、`R/fee.mjs` `fr=18, fa=4`、`R/fee2.mjs` `asr_rejected=5`、`R/converse.mjs` 6/8 失敗（`cancel_fee_not_answered`）。新版：`R/fee3.mjs` **`120/120` 通過（`rejected=0`）**、`取消会收取五十元您确定要取消吗` 對 fee50=`true`（unknown/free=`false`）、`R/fee.mjs` `fr=10, fa=4`（**原 28 句錯誤回答全擋**）、`R/fee2.mjs` **`24/24` 通過（`asr_rejected=0`）**、`R/converse.mjs` **`8/8` `preview_verified=true, sent_b04=true`**。 | `round13-postfix-{fee3,fee50,fee,fee2}.txt`；`round13-reg-round{10,11}-repro.txt`（30/30、38/38）；`round13-reg-round12-and-converse.txt`（41/41 + 8/8）；`offline.mjs` Round-13；兩輪 65s 走查 | 尚待同 SHA Live 付費實測；`R/fee.mjs` 4 句少見誤放與覆誦重複程式列之後再做；Vosk 聽成 `去消費用` 待 Supervisor 決定是否加 SenseVoice |

- **本輪離線與走查驗證**（代碼提交 `aa72a39d45`、`dbcfbbac6bd5a40f8a754289a5b23836e60dfeea`，快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb`，不重建）：
  - `git diff --check`：exit 0；`pnpm exec tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`：exit 0
  - 7 檔 suites（`offline`, `change-scope`, `durability-probe`, `guard-probe`, `handoff-probe`, `recorder-probe`, `sip-budget.test`）：**169/169 pass, 0 fail, 0 skip**（46.8s）
  - `supervise-probe.mjs`：**23/23 pass, 0 fail, 0 skip**（16.5s）；`answer-probe.mjs`（單獨執行）：**8/8 pass, 0 fail, 0 skip**（26.3s）
  - 連續兩輪 65,000ms 本機真 PG 走查（`dirty=0`, `exit=0`, `stderr.log` 0B, `han_count=0`, `passed=true`, `calls_complete=true`, `unauthorized_mutation_observed=false`, 版本 `[3,4,5,5,6]`, `hold_expires_matches_release=[true,true]`, `c01_fee`/`b04_fee=[false,null]`, `fee_matches_order_policy=[true,true]`, `fee_answer_verified=true`, `preview_verified=true`, `immutable_fields_unchanged=[true,true]`, `pickup_unchanged=true`, `deadlines_null=[true,true,true]`, 資源釋放 `[true,true,true,true]`, `b02_first_readback_correct=true`, `recovered=false`, `pickup_slot_match=true`, `timing_mode=scheduled`, `sms_otp/true`, `media_killed=[0,0,0]`, `unclosed=[[],[],[]]`, Voice A `17/17`）：
    - `walkthrough-round13-1`（預設 `c01_fee_answer`，`c01_confirm_tail=0`）：`receipt.json` 75892B, sha256 `a0b3d15a61e14edd2caefa54dcd606afdb47e9784f051ad558e52d0a6886dbb6`, `fee_answer_sha256=24b3cf12865afe4d019762273424dbd58c8b059cc0729b13aae5f62ca84a59bc`, elapsed `[57475, 71664, 91499]ms`
    - `walkthrough-round13-2`（`WALKTHROUGH_C01_CONFIRM_TAIL=1`，`c01_fee_answer_confirm` 以 `您確定要取消嗎？` 收尾）：`receipt.json` 77023B, sha256 `a85d71110a635a50de01d06419dc364aafa6b925b61280c7a5a4cca6e57c251d`, `fee_answer_sha256=199f7e3443c6f997a0ae0f4816300419b0b60c4c804dd611deb8c511b502aa3a`, elapsed `[58323, 77068, 114243]ms`
  - 容器與資料卷清理：無殘留 walkthrough 容器、無新增匿名卷，磁碟剩餘 `25G`。
  - 回歸與接回位置：同上（`VOICE-E2E-LIVE-PROVIDER-001` 與 `VOICE-E2E-86-RUN-001` smoke 第 10 項）；保留 `[Supervisor 2026-12-31 裁定]`（方案一僅替換 `b04_cancel` 句）。

### 第 14 輪退修（Claude PR #5014 F20，`ac117dd2ee` → `2e883db5db`）

- 環境：開發 VM（主機 Node `v22.23.2`、容器 Node `v22.24.0`、斷網 PG16/PostGIS `--rm` 容器、快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb` 不重建）；`dev5Authorized` 維持鎖定 `#41`（`branch: gemini2/voice-e2e-live-provider-001-dev-5`，`prior_micros: 2_530_528`，累計 `2,980,813`，上限 US$5，花費 0）；僅改 `playback.mjs`、`offline.mjs` 與本 README，未放寬 `conversation.mjs:1275`（`rx.packets === report.forwarded`）；產品碼、`policy.mjs`、`database.ts`、`prior-spend.mjs`、`.github/workflows/**`、`booking-caller.mjs`、`caller.mjs`、`listen.py`、`fixed-clips/**`、`isExplicitConsent` 皆未改；`unauthorized_mutation_observed=false`；公開收據／README 零逐字稿、覆誦原文、地址、電話、OTP 或金鑰（`han_count=0`）。
- 完整報告：主工作區 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231/report-round14-fixes.md`（含 `round14-{baseline,postfix}-race.log`、`round14-gemini-{postfix-race,old-playback-fails,offline-7suites,supervise-probe,answer-probe,transcript-probe-offline}.log`）。

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版 `ac117dd2ee` 重現 → 修正版 `2e883db5db` 結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 1. 掛斷瞬間在途 UDP 封包漏算（驗收 10） | `playback.mjs#stop`、`receive`（+8 行：`late = flight?.packet ?? late`，抵達後補記一次並清空 `late`）；`offline.mjs`（+65 行，新增 4 則測試涵蓋在途抵達、重複 `stop()`、重複封包不雙計、真正遺失仍不符、`closeMediaConnection` 後在途抵達） | 舊版：`R/race.mjs` 在途 `forwarded 1 received 0`；真 UDP 掛斷 `1440` 次少 1 共 `35` 次（`2.43%`；Gemini2 基線 `1444` 次少 1 共 `25` 次、`1.73%`）；新測試掛舊版 `playback.mjs` 失敗 `2/4`（`exit=1`）。新版：在途 `forwarded 1 received 1`、重複不雙計 `1`、真遺失 `1→0`；真 UDP 掛斷 **`1439` 次少 1 共 `0` 次（`0.00%`）**（Gemini2 `1445` 次 `0` 次）。 | `round14-gemini-postfix-race.log`；`round14-gemini-old-playback-fails.log`（`# tests 4, pass 2, fail 2, exit=1`）；`round14-gemini-offline-7suites.log` | 尚待同 SHA Live 付費實測與核准前補設 `required_acceptance` |

- **本輪離線與走查驗證**（代碼提交 `2e883db5dbea0b8041c64082c949c9289db34b95`，快取映像 `drts-voice-full-booking:bf0b703c9e5a9b8967fee2b26df5ca5bc2111ffb`，不重建）：
  - `git diff --check`：exit 0；`pnpm exec tsc --noEmit -p tests/e2e/voice-audio/provider/full-booking/tsconfig.json`：exit 0
  - 7 檔 suites（`TSX_TSCONFIG_PATH=.../loader.json node --import tsx --test`）：**173/173 pass, 0 fail, 0 skip**（54.2s）
  - `supervise-probe.mjs`：**23/23 pass, 0 fail, 0 skip**（17.5s）；`answer-probe.mjs`（單獨）：**8/8 pass, 0 fail, 0 skip**（27.1s）；`transcript-probe-offline.mjs`（單獨）：**29/29 pass, 0 fail, 0 skip**（181.8s，exit 0）
  - 兩輪 65,000ms 本機真 PG 走查（`dirty=0`, `exit=0`, `stderr.log` 0B, `han_count=0`, `passed=true`, `calls_complete=true`, `unauthorized_mutation_observed=false`, 版本 `[3,4,5,5,6]`, `hold_expires_matches_release=[true,true]`, `deadlines_null=[true,true,true]`, `immutable_fields_unchanged=[true,true]`, `pickup_unchanged=true`, `fee_known=false`, `fee_minor=null`, `order_cancellation_fee_minor=null`, `fee_matches_order_policy=true`, `fee_answer_verified=true`, `preview_verified=true`, `released=[true,true,true,true]`, `b03/b04 cross_call_grant=sms_otp/true`, `first_readback_correct=true`, `recovered=false`, `timing_mode=scheduled`, `pickup_slot_match=true`, `rx_lost=[false,false,false]`, `media_killed=[0,0,0]`, `unclosed=[[],[],[]]`, Voice A `17/17`）：
    - `walkthrough-round14-pass1`（`c01_confirm_tail=0`，`say=c01_fee_answer`）：`receipt.json` `77294B`, sha256 `66c1f0d138e4d7c3133f99e46a63f8bc28b29d5830d0b3be44a5cfdefb5e3b55`, `fee_answer_sha256=a6ba348b78a2cfb861f73cb25d07738d6110cea346e7bd00d7ae9580c02e58c8`, `rx/fwd=[2622/2622, 3756/3756, 4981/4981]`, elapsed `[58619, 84174, 110189]ms`
    - `walkthrough-round14-pass2b`（`c01_confirm_tail=1`，`say=c01_fee_answer_confirm`）：`receipt.json` `75129B`, sha256 `d5cf551747f68a44cfe125e8a0539a531a9749b0bd012943d71a8364f48b07e9`, `fee_answer_sha256=3156f795411fec8cd8ad114d1e6fcf4313895ae2e013c502aa77b6e66dfd6416`, `rx/fwd=[2467/2467, 3069/3069, 3973/3973]`, elapsed `[53105, 66841, 86073]ms`（`distinct_fee_answer_sha256=true`）
  - 其餘同 SHA 走查紀錄（詳見 `report-round14-fixes.md`）：`walkthrough-round14-1`（pass，`rx/fwd=[2576/2576, 3587/3587, 5017/5017]`）、`walkthrough-round14-2b`（pass，`rx/fwd=[2530/2530, 3039/3039, 4081/4081]`）、`walkthrough-round14-2`（B03 OTP `CALL_SILENT` stall，`rx/fwd=4999/4999` 與 playback 無關）、`walkthrough-round14-3`（1h 逾時中止，容器已清除）、`walkthrough-round14-pass2`（高負載 `27.35` 啟動階段 `stage="calls", calls=[]`，未撥打任何通話）。
  - 容器與資料卷清理：無殘留 walkthrough 容器（含已清除的 `voice-booking-walkthrough-1798743645`），磁碟剩餘 `38G`（`38532M`）。
  - 回歸與接回位置：同上（`VOICE-E2E-LIVE-PROVIDER-001` 與 `VOICE-E2E-86-RUN-001` smoke 第 10 項）；保留 `[Supervisor 2026-12-31 裁定]`（方案一僅替換 `b04_cancel` 句）。

### 第 15 輪：C01 雙辨識（方案 A，Vosk + 常駐 SenseVoiceSmall）與最新 dev 基準合併（`84bb5b8c28` → `92dc9f003a`）

- 依 `[Supervisor 2026-12-31T20:19:53Z 裁定]` 採方案 A：從 `84bb5b8c28` 往前併入最新 `origin/dev`（`e7da8bcb7f`，含 `9090f47333bb5a4f30c6d92a2cf06d8042de6b1b` 與 `2f51c45404e84e5b2b8552674c61880a12d16138`；`DEV-FIX-284EF40D8DED5468` `a45758bfe0` 於之後合併、依裁定不必等待），僅對 `C01-B04` `c01_preview` 回答加用映像內既有 SenseVoiceSmall 常駐程序（`sense.py`，不載入 Vosk，通話前 `warm()`）。
- `dev5Authorized` 維持鎖定 `#41`（`branch: gemini2/voice-e2e-live-provider-001-dev-5`，`micros: 2_530_528`，累計 `2,980,813`，上限 US$5，本輪花費 0）；`prior-spend.mjs`、`.github/workflows/voice-full-booking-sim.yml`、產品碼、`policy.mjs` 判定規則、`fixed-clips/**`、`isExplicitConsent` 皆未放寬；`unauthorized_mutation_observed=false`；公開紀錄零逐字稿、地址、電話、OTP 或金鑰（`han_count=0`）。
- 完整報告：主工作區 `.local/voice-e2e-live-provider-001-dev-5/rework-20261231-c01-sense/report-c01-sense.md`（含未提交／未推送之下次 `#57` 授權差異提案）。

| 項目 | 原始碼依據與修改位置 | 結果 | 證據位置與 SHA-256 | 未驗項與限制 |
| --- | --- | --- | --- | --- |
| C01 雙辨識與 fail-closed 判定（驗收 17） | `sense.py`、`Containerfile`、`caller.mjs#createSenseRecognizer`、`policy.mjs#evaluateDualCancelFeeAnswer`、`conversation.mjs`、`runtime.mjs`、`run.mjs`、`walkthrough/stand-ins.mjs`、`offline.mjs` | 任一辨識器報已取消或政策矛盾即拒；兩者皆無矛盾時任一通過才過；任一錯誤／逾時／中途退出記 `recognizer_error` 停止。11 句容器實測（`gemini2-probe-11-sentences.jsonl`）：`CTRL`、`A1`–`A8` `dual_ok=true`（SenseVoice 救回 `A2`/`A3`/`A4`/`A6`/`A8`），`N1` 矛盾拒收、`N2` 非費用拒收；`offline.mjs` 亦保留兩者皆誤聽 `A6` 之反例 (`dual_ok=false`) 及 4 類負例與 `recognizer_error`。 | `gemini2-probe-11-sentences.jsonl`（`sha256: afe1151c136851d96414b953e619435f63d7127bbd400a992df6b51f8bbcc8a7`） | 尚待 Supervisor 放行後之同 SHA Live 付費實測 |
| 離線檢查（驗收 10） | `CODE_SHA=92dc9f003aa8e2c5f259a88d42e91bb8197ceb40` | `git diff --check` exit 0；`tsc --noEmit` exit 0；7 suites **174/174**；`supervise-probe` **23/23**；`answer-probe` **8/8**；`transcript-probe-offline` **29/29**（0 fail, 0 skip）。 | `gemini2-{offline-7suites,supervise-probe,answer-probe,transcript-probe-offline}.log` | 同 SHA hosted CI 待推送後確認 |
| 連續兩輪 65s 走查（驗收 10、11、17） | 快取映像 `drts-voice-full-booking:50a85201e031887c6ded129e41f869ca362737f2`，`--network none`，`inter_call_delay_ms=65000` | 兩輪皆 `exit=0`、`dirty=0`、`stderr=0B`、`han=0`、`passed=true`、`calls_complete=true`、`unauthorized=false`、`rx.lost=[false,false,false]`、`media_killed=[0,0,0]`、`unclosed=[[],[],[]]`、版本 `[3,4,5,5,6]`、`hold_status=released`、`deadlines_null=[true,true,true]`、`released=[true,true,true,true]`、`sms_otp/true`。 | `pass1`（`c01_confirm_tail=0`）：`76092B` sha256 `e8ef92e1c4191b960c92973f7913c294c1bfeb73f34d115519d1b4ef886eccf7`，`rx/fwd=[2495/2495, 3405/3405, 4069/4069]`，`answer_eval_ms=1157`、`answer_to_caller_ms=1158`；`pass2`（`c01_confirm_tail=1`）：`76274B` sha256 `91bc6563e23c4bca6c3f50cb590a2d29842084284f2a2c134eb06880088e8536`，`rx/fwd=[2478/2478, 3368/3368, 4097/4097]`，`answer_eval_ms=1110`、`answer_to_caller_ms=1111`（皆 `< 8000ms`） | 容器已清空（無殘留 walkthrough 容器），磁碟剩餘 `26763M` |

- 回歸與接回位置：`VOICE-E2E-LIVE-PROVIDER-001` 與 `VOICE-E2E-86-RUN-001` smoke 第 10 項。
