# D2 預檢如何讀回獨立證據

`VOICE-E2E-COMPOSE-001-DEV-46` 處理 F20 語音叫車的存取控制和計費安全。[工作流程](../../../../.github/workflows/voice-audio-e2e.yml) 只從乾淨、受保護的 main 執行 [run.mjs --d2-preflight](../run.mjs)。[讀取端](d2-sources.mjs) 先核對當次 GitHub 核准，再把 11 欄工作流程資料和唯讀函式交給 [preflightD2Control](d2-control.md)。通過只產生 `liveAuthorized: false`、`livePasses: 0` 的摘要。沒有付費、預留、簽發、外撥或部署步驟。

## 尚需的外部設定

以下是讀取契約。這次離線驗證沒有建立 bucket、配置權限、讀取真實 secret 或查詢遠端環境。依 2026-12-29 已有的查核紀錄，當時 main 尚缺這份工作流程，環境缺少分支限制。沒有證據顯示下列受控位置及權限已備妥。

1. main 須已有審查過的工作流程與控制程式。`voice-audio-d2` 只能有一條自訂部署規則，類型為 `branch` 且名稱為 `main`。只限受保護分支仍可能包含 dev。標籤、萬用字元、額外規則、缺欄或分頁都拒絕。
2. 唯一必要審核者及當次核准人須與 [d2-approval.json](d2-approval.json) 的帳號和數字 ID 一致。每次都須本人核准，代理不能代按。帳號紀錄無法證明實際操作人。首次執行以外一律拒絕。即使管理員可略過保護，也必須有對應環境 ID 的明確核准，且沒有拒絕紀錄。
3. 只在該環境配置 `VOICE_AUDIO_D2_GITHUB_TOKEN`，限讀本 repo 的 Actions runs、jobs、approvals、environment 和 deployment branch policies。工作流程只在預檢步驟將它交給 `GH_TOKEN`。另按下表八種角色各自配置 `VOICE_AUDIO_D2_<角色>_BUCKET` 與 `VOICE_AUDIO_D2_<角色>_TOKEN`。前者只填 bucket 名稱，後者為有效期涵蓋查核的獨立唯讀 OAuth access token，限該 bucket 的 `storage.objects.get`。這些設定只供定位和讀取，均不得放證據內容或 provider 金鑰。不可在 repo 或組織層級設同名值。
4. 每個來源須有不同的受控 bucket 和讀取身分。寫入端由相應權責方管理，特別是費用紀錄與 pins 必須分權，候選及預檢不得寫入。不得共用公開物件、候選檔案或七天到期的 Actions artifact。程式拒絕相同的 bucket 名稱或 token，無法僅憑字串證明 IAM 寫入權限分隔，實際授權範圍仍須由儲存管理方確認。

`source_configuration_missing` 列出未提供、格式錯誤或重複的步驟設定名稱。除 `GH_TOKEN` 外，步驟名稱在前面加上 `VOICE_AUDIO_` 即為環境 secret 名稱。`github_approval_or_main_policy_unverified` 表示當次 run、核准、環境、分支規則或 GitHub 讀權缺乏有效證據。`source_unavailable` 只列讀取失敗的角色，檢查物件是否齊全、權限、時效、快取和大小。其他拒絕沿用控制器及帳本的固定代碼。

## 儲存契約

沿用專案 [GCS JSON API](../../../../apps/api/src/common/google-cloud/google-cloud-object-client.ts) 的物件讀法。程式固定對 `storage.googleapis.com` 以 `alt=media` 取原件。只有環境設定能指定 bucket，不接受自訂 host、查詢參數、路徑或本機憑證。下表的 `R/` 表示 `runs/<GITHUB_RUN_ID>/1/`，來自通過 GitHub 核對的當次 ID。每個 JSON 物件均為 [manifestBytes](../evidence/format.mjs) 的完整位元組，含末尾換行。讀取端在開始讀時記錄 `readAt`，物件內不能自填。

| 角色       | 物件                                  | 內容                                                                                                             |
| ---------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| PLAN       | `R/plan.json`                         | [readPlan](d2-control.md#呼叫與信任來源) 的鎖定版本與完整 provider 計畫                                          |
| GRANT      | `R/grant.json`                        | 獨立授權索引的 readGrant，含已核實身分、撤銷狀態及原件引用。撤銷須即時反映在這個物件                             |
| DEPLOYMENT | `R/deployment.json`                   | 實測部署的 readDeployment，含 19 欄、PBX build 和七項能力                                                        |
| RATES      | `R/rates.json`                        | 獨立費率的 readRates，須涵蓋整段執行時窗                                                                         |
| ARTIFACTS  | `R/artifacts.json`、`sha256/<digest>` | 完整索引 `{totalCount, rows: [controlledArtifact, ...]}`。逐筆取原始授權回執、PBX drts-build.json 與去識別 trace |
| RECORDS    | `records.json`                        | [完整歷史](d2-ledger.md#主控端呼叫) 的 `{totalCount, rows}`，涵蓋這張卡此前全部 D2 attempts                      |
| PINS       | `pins.json`                           | 同格式獨立保存的 run、attempt、job ID 與原紀錄雜湊。不可從剛讀回的紀錄推算                                       |
| RECEIPTS   | `sha256/<digest>`                     | 歷史紀錄引用的原始結算收據。缺結算金額或無引用保留全額，有引用但讀取失敗則停止                                   |

固定從受控引用驗證出的 64 位摘要組成物件鍵，不解析引用為 URL。首跑也須讀兩份明列空陣列的歷史清單。每份索引為單一完整快照，拒絕部分回應。GitHub 的 run 和 job 分頁由 [帳本](d2-ledger.md) 自行組合並重查，從不跟隨外部連結。工作流程保留該模組判定零費用的 job 與步驟名稱和順序。

每次 GET 最多 15 秒，禁止重導、快取、壓縮和部分回應。GCS 物件須設定 `Cache-Control: private, no-store`。GitHub 單頁最多 8 MiB，控制 JSON 單件最多 192 KiB。串流讀取時也執行[累計上限](d2-control.md#核准等候與容量)，原始材料 96 KiB、收據 16 KiB、最終輸入 192 KiB。從首次讀 GitHub 到最後一次預檢不超過五分鐘，HTTP Date 也受同一時限約束。對帳後再讀授權，若內容改變或撤銷即拒絕。正式 dispatch 仍會重查核准與分支限制，單次最多 US$5、累計最多 US$20。

## 離線回歸與交接

基線 `29210c3f6d90b977a9f3197e8aa894fc87cc1b8a` 仍要求單一 secret。測試 commit `329a8bf7e23ca9512598c67e350b7ead1f3e82c8` 對舊入口重現 `controller_evidence_missing`。新版 [CLI 測試](d2-control.test.mjs) 只把 HTTPS 傳輸導向 loopback HTTP，真正執行 reader、帳本、控制端與 dispatch。它核對等長 57,222 bytes 合成清單、費用、撤銷、版本、分支限制、缺件、截短、替換和輸出目錄。另以 VM 套件原件經同一 CLI 驗證。[傳輸測試](d2-sources.test.mjs) 只模擬 fetch 回應。

```sh
ci=tests/e2e/voice-audio/ci
timeout 180s node --test "$ci"/d2-*.test.mjs "$ci/hosted-plan.test.mjs" "$ci/../compose/entrypoint-integration.test.mjs" "$ci/../provider/preflight.test.mjs"
```

完整離線清單使用 [COMPOSE 接線](README.md#compose-接線)，保留 `MISSING_MODULES: COMPOSE`。依 #3885 及 #4072 C16，86 案和 77 項 D2 義務不變。開發 VM 的版本、指令、原件來源、雜湊、退出碼和計數留在 `.local/VOICE-E2E-COMPOSE-001-DEV-46/`。同一候選的獨立審查、CI 與 dev 合併由原卡流程收證。此處沒有 hosted、D2 live 或 D3 通過證據。
