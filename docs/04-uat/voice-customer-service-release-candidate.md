# 連續 LLM 語音客服：凍結驗收候選 F 選取規則與 Manifest

- 日期：2026-12-08，Asia/Taipei。
- 任務：`VCS-CLEANUP-001`。本文件只定義候選 F 的選取規則與待填 manifest 格式；**實際 merge SHA 與各項 manifest 值由 Supervisor 在本任務候選實際合併進 `dev` 之後填入**，不在本文件自行先填尚未產生的自身 SHA。
- 用途：`VCS-DBQA-001`、`VCS-INTEGRATION-001`、`VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001`、`VCS-RELEASE-001` 目前均為 `blocked`，等待本文件記錄的候選 F 才能開始其各自的 hosted 驗收；這些任務只驗 F，不得另造資料或假驗。

## 1. 候選 F 的選取規則

1. F 是 `VCS-CLEANUP-001` 這次候選實際合併進 `dev` 後的 **完整 merge SHA**（40 字元），不是 PR 分支 head、不是 squash 前的 commit，也不是本 worktree 當前尚未合併的 HEAD。
2. 合併前必須滿足：
   - 本候選通過既有 reviewer（`Claude2`）核准同一 `REVIEWED_SHA`；
   - GitHub bus 記錄的對應 CI 全綠；
   - [cleanup-evidence.md](../03-runbooks/voice-customer-service-cleanup-evidence.md) 第 7 節 VA-A03 判讀為 `passed`（若合併時的實際 SHA 與 evidence 文件查核時的 SHA 不同，須先依該文件第 3 節方法對新 SHA 重跑全 repo reference 掃描，確認結論不變，再視為 F 的有效前提）。
3. F 一旦記錄，下方 DBQA/INTEGRATION/JOURNEYQA/TELEPHONY/LANGGEOQA/RELEASE 的 `assigned_cases_passed_on_f` 等驗收只對這一個 SHA 有效；candidate 交審後保持不變，任何後續修正（包含本任務自己的退修）都必須產生新 SHA，不得回改已記錄的 F。
4. 若凍結後發現產品缺陷（例如 [cleanup-evidence.md 第 6 節](../03-runbooks/voice-customer-service-cleanup-evidence.md#6-已知殘留產品缺口不阻擋本次凍結-f列入-f2-範圍提示) 列出的 F02／F04，或既有防回歸測試盲區修正後新發現的問題），由原 finding 對應的 owner 在其原 task 修正、產生新候選，Supervisor 依下方第 3 節格式重新記錄為 **F2**，並在第 4 節標明哪些已用 F 做的驗收因此失效、需要在 F2 重跑。

## 2. 候選 F 的 Manifest 欄位定義（待 Supervisor 填值）

| 欄位 | 內容規則 | 值（合併後填） |
| --- | --- | --- |
| `merge_sha` | `VCS-CLEANUP-001` 候選合併進 `dev` 的完整 40 字元 SHA | `527724b19293821ee38ed7005c2158102cbfa33c` |
| `merge_pr` | 對應 GitHub PR 編號與連結 | [#3686](https://github.com/ajoe734/drts-fleet-platform/pull/3686)（squash merge，headRefOid `a87f740bb3368433dbb677ae6892582f869940a6`，mergedAt 2026-12-08T22:48:41Z） |
| `dev_ancestor_check` | 確認該 SHA 是 `dev` 的 ancestor（`git merge-base --is-ancestor <sha> origin/dev`） | `git merge-base --is-ancestor 527724b19293821ee38ed7005c2158102cbfa33c origin/dev` → exit 0（即 `dev` 當前 head，squash merge 不保留 `a87f740bb` 為其 ancestor，故以 `merge_sha` 本身查核） |
| `schema_manifest` | 該 SHA 下 `infra/migrations/` 的最新檔名與其內容 sha256（本次查核時點為 `V0147__voice_continuous_llm_multi_task.sql`，若合併後仍是此檔，直接引用；若有新 migration，列出新增檔名） | `V0147__voice_continuous_llm_multi_task.sql`（合併後仍是最新檔，無新增 migration），sha256 `07cba50f186ddc5dac94201fceb2774db9ac3e9eb6c9156b690907ec37e7c46e` |
| `config_profile_manifest` | 該 SHA 下 voice-media-worker／API 實際讀取的 provider/transport 設定鍵名清單（不含秘密值，只列鍵名與來源，例如 `VOICE_REPLY_VERIFIED_LANGUAGES`、native transport/provider 選擇鍵），來源為 `apps/voice-media-worker/src/server.ts` 與 `dialogue-provider-composition.ts` 的實際讀取點 | `server.ts`：`VOICE_MEDIA_INTERNAL_KEY`、`VOICE_PBX_CALLBACK_NOTICE_DIR`、`VOICE_PBX_RECORDING_NOTICE_DIR`、`VOICE_DIALOGUE_PROVIDER_NAME`。`dialogue-provider-composition.ts`：`VOICE_DIALOGUE_PROVIDER_NAME`、`VOICE_NATIVE_PROVIDER`、`VOICE_NATIVE_GEMINI_ACCESS_TOKEN`、`VOICE_NATIVE_GEMINI_PROJECT`、`VOICE_NATIVE_GEMINI_LOCATION`、`VOICE_NATIVE_GEMINI_MODEL_ID`、`VOICE_NATIVE_GEMINI_VOICE`、`VOICE_NATIVE_REALTIME_API_KEY`、`OPENAI_API_KEY`、`VOICE_NATIVE_REALTIME_URL`、`VOICE_NATIVE_INPUT_TRANSCRIPTION_MODEL`。`language-router.ts`：`VOICE_REPLY_VERIFIED_LANGUAGES` |
| `runtime_manifest` | 該 SHA 下 `apps/voice-media-worker`、`apps/api`、`apps/ops-console-web` 的 build/version 識別（例如各自 `package.json` 版本與對應 CI run 編號） | 三者 `package.json` `version` 均為 `0.1.0`（未各自獨立 bump）。合併前候選 CI（gating）：`CI (integration trunk)` on `a87f740bb` → [run 48175932471](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48175932471/job/147865817068) success。合併後 trunk CI：`CI (integration trunk)` on `527724b19` → [run 48180324007](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48180324007)，記錄時仍 `in_progress`（merge 前已通過的候選 CI 已滿足凍結 F 的綠燈前提，見第 1 節第 2 點；此 trunk run 僅供後續任務另行核對 dev head 狀態，不做為本次凍結的前提條件） |
| `data_version` | 若 DBQA/INTEGRATION 執行前有額外回填或 dry run，記錄其資料版本標識 | 由後續驗收任務在執行時回填，本文件只預留欄位 |

## 3. 候選歷史

| 候選 | merge_sha | 狀態 | 備註 |
| --- | --- | --- | --- |
| F | `527724b19293821ee38ed7005c2158102cbfa33c` | **已凍結** | PR [#3686](https://github.com/ajoe734/drts-fleet-platform/pull/3686)，reviewer `Claude2` 於 2026-12-08T22:46:14Z approve `a87f740bb3368433dbb677ae6892582f869940a6`；候選 CI [run 48175932471](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48175932471/job/147865817068) success；[cleanup-evidence.md](../03-runbooks/voice-customer-service-cleanup-evidence.md) 第 7 節 VA-A03 = passed；squash merge 於 2026-12-08T22:48:41Z 進 `dev`。第 2 節 manifest 已填值 |

## 4. F2 失效範圍記錄（預留，目前無內容）

目前沒有任何已凍結的 F 需要被 F2 取代。若未來因第 1 節第 4 點觸發 F2，於此列出：F2 的 `merge_sha`、對應修正的原 finding、受影響而需重跑的驗收任務與已用 F 得出但失效的具體證據項目（不整批宣告「全部重驗」，只列實際受影響範圍）。

## 5. 依賴此 F 的下游任務

| 任務 | 目前狀態 | 需要 F 的理由 |
| --- | --- | --- |
| `VCS-DBQA-001` | blocked | 真 PG migration/schema/repository hosted dry run 須綁定單一候選 |
| `VCS-INTEGRATION-001` | blocked | native provider/registry/route 驗真須綁定單一候選 |
| `VCS-JOURNEYQA-001` | blocked | 38 個 L/B/C/S 案例的真旅程須綁定單一候選 |
| `VCS-TELEPHONY-001` | blocked | 13 個 H/R09 案例的真線路/席位證據須綁定單一候選 |
| `VCS-LANGGEOQA-001` | blocked | 19 個 M/G 案例的原音訊/地理驗證須綁定單一候選 |
| `VCS-RELEASE-001` | blocked | 86 案例彙整、部署與回復演練須綁定單一候選 |

這些任務各自的 `assigned_cases_passed_on_f` 只對上方第 3 節記錄的實際 `merge_sha` 有效；任一任務發現產品缺陷，依第 1 節第 4 點流程處理，不自行在此文件宣告通過。
