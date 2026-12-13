# NATIVE-SIGNED-BUILD-READBACK-20261123：manual unblock 診斷

- Helper：`NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-MANUAL-UNBLOCK`
- Owner / reviewer：`Gemini` / `Gemini2`
- 查核日期：2026-12-09 UTC（`14:35Z`）
- 查核 source：`4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5`（本輪 worktree HEAD / `origin/dev`）
- 交付範圍：本文件；未修改產品、原生簽章檢核腳本、workflow、父任務報告或控制平面。

## 結論與剩餘阻礙

父任務 `NATIVE-SIGNED-BUILD-READBACK-20261123`（`mutates_canonical=false`、`task_class=verification`、
`owner=Codex2`、`reviewer=Claude`、`registered_by=Codex`、`source_task=SR-LIVE-DRIVER-001`）的唯
一前置相依 `NATIVE-EXISTING-EAS-HOSTED-BUILD-LOOKUP-20261123` 已完成並封存於 `archived_task_ids`
（`dependency_is_satisfied` 為 `true`）。父任務於 `2026-11-29T12:48:57Z` 由 Supervisor 從
`acceptance` 轉為 `blocked`，保留其已審非正規報告
`/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/native-signed-builds.json`
（`211713` bytes，SHA-256 `e68540cf9f47aaefe34af12a268aa3f36c689a2bd2c3c21dc6c61ea9ae8a7ffe`，
`report_revision_id=7d9351ecf0de46a6921ac516910ba819`，`candidate_generation=c0c3c167dd7f49ca85bce06b82828e6b`，
`candidate_sha=not_applicable`）。

本輪於 `2026-12-09T14:35Z` 獨立重核任務板、既有 `.local` 回證雜湊、GitHub Actions runs
（含 11/29 之後至 12/09 的所有 Driver／Passenger EAS runs）、live repo variables 與
`operations/verification/native-existing-builds/` 原始碼，確認父任務持續受阻於以下四項具體原因，
且**在 `origin/dev` 上新發現一項會使現行 `lookup-existing` 無法驗證 11/25 後司機 iOS 簽署成品的
檢核工具缺陷**：

1. **原指定 11/22 兩筆司機 EAS 建置已確認永久 `ERRORED`、不存在簽署成品**：
   - 依任務規格 `NATIVE-SIGNED-BUILD-READBACK-20261123-driver-readback-input.json`，本卡目標包含
     11/22 13:34 司機兩筆建置 `cb4b7f81-90bd-481e-970a-fbb1009582c0`（Android）與
     `3f4d1b8b-9811-4d03-ab31-e7554de30bff`（iOS），來源 SHA `0e722795dec202e960e504a8fa67526fc567ed0f`
     （canonical GitHub repo 查無此 commit）。
   - 官方 hosted `lookup-existing` run
     [45183984274](https://github.com/ajoe734/drts-fleet-platform/actions/runs/45183984274)（2026-11-23T13:26:44Z，
     HEAD `e3e837d46c52`，artifact `14823482754` 尚未過期至 `2026-12-23T13:40:39Z`，本地收據 `8540` bytes，
     SHA-256 `acc3e1c77ee23ecf6aa8acff99aaf28b6da86887d121c6a13e0a9477297d2d18`）已證實兩筆司機建置均於
     `Install dependencies` 終止為 `ERRORED`／`UNKNOWN_ERROR`，無任何簽署 APK／IPA（`signedArtifactsVerified=false`）。
   - 兩個原指定 11/22 乘客品牌包（`19adfe69-6f4e-4a5a-bf25-c0259f6172ee`、`ddbdb3bd-d276-4d62-be6f-8bdd0c327f7c`，
     歷史 `c0821992` 同樣不在 canonical repo）僅保留既有限度 manifest／簽章證據；另一筆乘客 production iOS build 5
     （`9e3f82c1`）雖保留已驗收收據雜湊，但原 GitHub artifact 已不在清單。
   - 由於 `cb4b7f81`／`3f4d1b8b` 永遠無法產出簽署成品，重複掃描或重派 `Codex2` 無法在未變更目標候選前滿足
     `actual_eas_builds_read_back_with_artifact_identity`。

2. **11/29 之後雖已有較新的司機與乘客 EAS `FINISHED` 建置及 11/30 臨時簽章讀回，但仍缺受控 exact-ID 收據與候選綁定**：
   - **11/27 司機預覽雙平台（`47a20f0103163a0065c855b464b32e1997fa8b0d`，PR #3454，為 `origin/dev` 祖先）與 11/30 臨時讀回**：
     - Run [45951249035](https://github.com/ajoe734/drts-fleet-platform/actions/runs/45951249035)（Android preview，
       `115077595` bytes，SHA-256 `9900875cd08db95e8e661c8cc16b73503fea335e5e98d48eff38c3bfae323926`）與
       [45951252382](https://github.com/ajoe734/drts-fleet-platform/actions/runs/45951252382)（iOS preview，
       `16134192` bytes，SHA-256 `7891e7e843c2f895d44a505caf3c16ec6e66a2ac107e11aae03a64e3dea72524`）均 `FINISHED`。
     - 2026-11-30 未合併臨時分支 `codex/driver-preview-signature-readback-20261130` 執行了
       [46430855680](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46430855680)（Android 通過，指紋
       `E2:D5:59:AD:8E:D5:97:96:99:C9:6B:A4:B4:B4:7D:36:C6:0B:1C:C0:AD:F4:73:D9:4A:69:48:01:72:49:F5:9F`，
       後寫入 repo variable `DEV_DRIVER_ONBOARDING_ANDROID_CERT_FINGERPRINTS`；iOS 於 `inspect-artifacts.py` 失敗）
       與 [46433020409](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46433020409)（SHA `1ac3330e4165`，
       僅在臨時分支修補後 iOS 通過，回報 `applicationIdentifier=2DACZBWJCS.com.cctechsupport.drts.driver`、
       `activatesForConfiguredDomain=true`）。
     - 上述兩次臨時 run 皆**未合併進 `dev`**、**未上傳 redacted `driver-existing-builds-receipt.json` artifact**、
       **未記錄精確 EAS build UUID 與完整 manifest／entitlements／CodeDirectory 收據**，也未綁定至父任務。
   - **12/01 更新版司機預覽雙平台（`fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2`，PR #3531，為 `origin/dev` 祖先）**：
     - Run [46738410254](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46738410254)（Android preview，
       `0.1.0 (1)`，`115174640` bytes，SHA-256 `45a5a1d5afa867fa278fcd60071898a1548425bd18709dc1a99e7dc24700ea59`）與
       [46738416641](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46738416641)（iOS preview，
       `0.1.0 (1)`，`16276811` bytes，SHA-256 `a3e151e306b3b3ecf179b63c7eb91c70173dbd45672c372ab7eb5491e04ee7fa`）
       均於 `2026-12-01T20:30Z` `FINISHED`。
     - 由於 [build-driver-ios.yml](../../../.github/workflows/build-driver-ios.yml) 第 397 行在 `mode=build`
       刻意遮蔽 UUID（run [46427492823](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46427492823)
       確認 `internal_distribution_build_privacy=PUBLIC`，公開 build ID 等同暴露內部安裝頁），此對新包同樣沒有
       exact-ID 與 `lookup-existing` 收據。
   - **12/03 乘客 `configured-preview` iOS 建置**：
     - [build-passenger-native.yml](../../../.github/workflows/build-passenger-native.yml) runs
       [47034471430](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47034471430)（`b7ac4eadc2d7`）與
       [47039777776](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47039777776)（`2202030fba60`）
       皆 `FINISHED` 並上傳遮蔽 build ID 的收據，但該 workflow 本身未實作 `lookup-existing` 簽章檢核模式。
   - 自 `45183984274`（11/23）以來，**官方 `mode=lookup-existing` 執行次數為 `0`**；自 `2026-11-29T12:49:16Z` 以來，
     `.local/system-release-20261123/` 下新增之司機／EAS／簽署回讀收據為 `0` 份。

3. **新發現之 canonical 工具缺陷：`inspect-artifacts.py` 會在所有 PR #3444 之後的司機 iOS 建置上失敗**：
   - [operations/verification/native-existing-builds/inspect-artifacts.py](../../../operations/verification/native-existing-builds/inspect-artifacts.py)
     第 934–938 行（自 `7bf389d30`／PR #3372 以來未更新）以嚴格相等比對所有簽署 entitlements：
     `profile_entitlements.get(k) == v`。
   - 然而自 PR #3444（`47bdf6796`，11/25）為 [apps/driver-app/app.json](../../../apps/driver-app/app.json) 開啟
     `Associated Domains`（`applinks:api.smarttransport.tw`，12/04 run
     [47398516238](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47398516238) 確認 `associated_domains=on`）
     後，Apple provisioning profile 將 `com.apple.developer.associated-domains` 編碼為萬用字元字串 `"*"`，而簽署主程式
     entitlements 編碼為陣列 `["applinks:api.smarttransport.tw"]`。
   - Run `46430855680` 的實際失敗日誌已直接重現此缺陷：
     `ARTIFACT_INSPECTION_FAILED: Signed executable entitlements do not match provisioning profile {"mismatched_entitlement_names": ["com.apple.developer.associated-domains"], "associated_domains_profile_value_type": "str", "associated_domains_wildcard_string": true, "signed_activation_domain_present": true}`。
   - **實務影響**：若未先以獨立 canonical 修復任務更新 `inspect-artifacts.py`（並補對應單元測試）以正確支援 Apple
     provisioning profile 的 `com.apple.developer.associated-domains` 萬用字元規則，即使發布主控取得 11/27
     （`47a20f01`）或 12/01（`fe90a581`）的精確 UUID 並執行 `build-driver-ios.yml` `mode=lookup-existing`，
     iOS 成品簽章檢核仍會在第 937–938 行直接失敗。

4. **授權、隔離圍欄與下游外部閘門邊界**：
   - 本 VM 無具 `ajoe734` 專案 `READ` 權限的本機 EAS session（歷史 `wangfuguei` 帳號查四筆建置皆回 `UNAUTHORIZED_ERROR`）。
     受控憑證（`secrets.EXPO_TOKEN`、`vars.DRIVER_APP_EAS_PROJECT_ID=7f8583f8-a32d-49b8-973d-ddd34ac9b71c`、
     `vars.PASSENGER_APP_EAS_PROJECT_ID=6d044e38-3c4a-4dce-890f-db368f13b37d`、`vars.APPLE_TEAM_ID=2DACZBWJCS`）僅存在於
     GitHub Actions，必須由原發布主控（`Codex`）／Supervisor 決定是否派發受控 `lookup-existing`，不得由 worker 任意重建或反查被刻意隱藏之 build ID。
   - 本 worker 受 `ORCH_DISPATCH_ROLE=owner`／`ORCH_DISPATCH_TASK_ID=NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-MANUAL-UNBLOCK`
     圍欄約束，無法跨任務修改父任務或下游原卡狀態。
   - 下游原卡 `SR-LIVE-DRIVER-001`（`blocked`、`waiting_for=Codex`、`last_update=2026-11-29T14:57:06Z`，已有真機交接表
     `.local/completion-20261129/round3/DRIVER-DEVICE-HANDOFF.md`）與 `PAX-NATIVE-STORE-20261009`（`blocked`、`waiting_for=Codex`、
     `last_update=2026-11-23T10:59:52Z`）仍各自保留真機授權、背景／離線／SOS、推播與商店送審閘門，不可由建置讀回單獨替代。

## 保留的父任務證據與候選身分

| 欄位                    | 本輪讀回                                                                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 父任務 status / owner   | `blocked` / `Codex2`（`reviewer=Claude`，`registered_by=Codex`，`source_task=SR-LIVE-DRIVER-001`，`external_gate=false`）                                                                             |
| Non-canonical 身分      | `mutates_canonical=false`，`candidate_sha=not_applicable`，`reviewed_sha=not_applicable`，`merge_sha=not_applicable`                                                                                  |
| Candidate generation    | `c0c3c167dd7f49ca85bce06b82828e6b`（`candidate_review_handoff.reviewer=Gemini`）                                                                                                                      |
| 前置相依                | `NATIVE-EXISTING-EAS-HOSTED-BUILD-LOOKUP-20261123`（已於 `archived_task_ids` 封存，官方 run `45183984274`）                                                                                           |
| 既有報告路徑與雜湊      | `.local/system-release-20261123/native-signed-builds.json`（`211713` bytes，SHA-256 `e68540cf9f47aaefe34af12a268aa3f36c689a2bd2c3c21dc6c61ea9ae8a7ffe`，revision `7d9351ecf0de46a6921ac516910ba819`） |
| Required acceptance key | `actual_eas_builds_read_back_with_artifact_identity`（未滿足，`required_acceptance_satisfied=false`）                                                                                                 |

此 helper 的文件候選不能取代父任務的非正規報告與 generation，也不應授予 `actual_eas_builds_read_back_with_artifact_identity`
或任何 `SR-LIVE-DRIVER-001`／`PAX-NATIVE-STORE-20261009` 驗收鍵。

## 精確呼叫路徑與原始碼依據

1. [build-driver-ios.yml](../../../.github/workflows/build-driver-ios.yml) 第 51–65、90–92、206–224 行：
   `mode=lookup-existing` 已接受任意 `android_build_id`、`ios_build_id`、`expected_source_sha` 輸入，執行
   `node operations/verification/native-existing-builds/lookup.cjs guard` 與 `lookup` 並上傳遮蔽收據
   `driver-eas-existing-builds-receipt-${{ github.run_id }}-${{ github.run_attempt }}`。
2. [build-driver-ios.yml](../../../.github/workflows/build-driver-ios.yml) 第 378–465 行：
   `mode=build` 刻意遮蔽 EAS build UUID 與 URL（避免公開 repo 暴露 `internal_distribution_build_privacy=PUBLIC`
   的內部安裝連結），僅於日誌輸出 platform／status／profile／version／commit／`artifact_bytes`／`artifact_sha256`。
3. [operations/verification/native-existing-builds/lookup.cjs](../../../operations/verification/native-existing-builds/lookup.cjs)
   第 24–69、148–198、928–980、1028–1055 行：
   `guardConfig` 僅對 `KNOWN_DRIVER_BUILDS` 內的四筆舊 ID 強制核對已知平台，對新傳入的合法 UUID 與 40 碼 SHA 均放行；
   `lookupExistingBuilds` 在建置 `FINISHED` 時呼叫 `downloadAndInspectArtifact`，並輸出 `downstreamCardBindings["NATIVE-SIGNED-BUILD-READBACK-20261123"]`。
4. [operations/verification/native-existing-builds/inspect-artifacts.py](../../../operations/verification/native-existing-builds/inspect-artifacts.py)
   第 934–938 行：
   iOS 檢核以 `profile_entitlements.get(k) == v` 嚴格比對，尚未處理 Apple provisioning profile 的萬用字元字串
   `com.apple.developer.associated-domains = "*"`（對照 [apps/driver-app/app.json](../../../apps/driver-app/app.json)
   之 `applinks:api.smarttransport.tw`）。
5. [build-passenger-native.yml](../../../.github/workflows/build-passenger-native.yml) 第 9–30、104–181 行：
   僅支援 `workflow_dispatch` 建置並輸出遮蔽 build ID 的收據，未提供 `lookup-existing` 簽章檢核入口。
6. [operations/verification/native-existing-builds/README.md](../../../operations/verification/native-existing-builds/README.md) 與
   [docs/03-runbooks/system-remediation-20260906/SR-LIVE-DRIVER-001.md](../../../docs/03-runbooks/system-remediation-20260906/SR-LIVE-DRIVER-001.md)：
   保留司機原生候選建置與真機外部驗收的分離規則。
7. [tools/development-orchestrator/bin/ai_status.py](../../../tools/development-orchestrator/bin/ai_status.py) 第 1158–1245 行與
   [tools/development-orchestrator/control_plane/usecases/task_board_commands.py](../../../tools/development-orchestrator/control_plane/usecases/task_board_commands.py)
   第 83–86 行：
   說明 unblock helper 合併時的 `apply_unblock_parent_resolution` 預設行為（未設 `resolved_parent_status` 會將仍受阻之父任務誤轉 `todo`）
   及 worker 跨任務隔離圍欄。

## 逐項驗收與未驗項（`AI_COLLABORATION_GUIDE.md` §0.7）

| Finding／驗收項                                | 原始碼依據與修改位置                                                                                                                                    | 舊版重現 → 本輪結果                                                                                                                                                                          | 命令、退出碼、執行版本與證據位置                                                                                                                                                               | 未驗項與具體限制                                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 診斷 dependency-ready 父任務仍 blocked         | 父任務 `depends_on` 已封存於 `archived_task_ids`；`native-signed-builds.json`；`45183984274` 收據；11/30–12/04 EAS runs；`inspect-artifacts.py:934-938` | 確認 11/22 兩筆司機建置永久 `ERRORED`；補齊 11/30 臨時簽章讀回、12/01 司機新預覽對、12/03 乘客建置現況，並精確定位 `inspect-artifacts.py:934-938` 萬用字元 entitlement 缺陷（`46430855680`） | `ai-status.sh show`、`gh run list`、`gh run view --log`、`gh api .../actions/variables`、`sha256sum`（全 exit 0；紀錄於 `.local` delta JSON）                                                  | 尚未執行新的受控 `lookup-existing` run，亦未取得 11/27 或 12/01 精確 build UUID 與 redacted 收據                                          |
| 核對保留證據完整性與無新增本地回證             | `.local/system-release-20261123/native-signed-builds.json` 等 6 份保留檔                                                                                | 6 份保留檔大小與 SHA-256 與 11/29 紀錄完全一致；11/29T12:49:16Z 後無新司機／EAS 簽署回讀收據                                                                                                 | `find -newermt`、`stat`、`sha256sum`、`df -h /`（99G 可用，全 exit 0）                                                                                                                         | 僅核對保留證據與公開 GitHub run metadata；不重複下載簽署包，亦不宣告 `actual_eas_builds_read_back_with_artifact_identity` 通過            |
| 僅做 task-scoped unblock 文件與 commit/push/PR | 本文件（`support/unblock/NATIVE-SIGNED-BUILD-READBACK-20261123/NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-MANUAL-UNBLOCK.md`）                       | 僅新增本文件，未動產品碼、`inspect-artifacts.py`、workflow、父任務報告或控制平面                                                                                                             | Commit 前完成 Prettier、`git diff --check`、`check_staged_generated_files.py`、`check-repo-classification.mjs`、`check_canonical_consistency.py --ci`、`check_commit_trailers.py`（全 exit 0） | Hosted CI（`ci.yml`／`ci-integ.yml`）由 push/PR 觸發，handoff 時列 pending；文件合併不授予任何原生簽署或真機驗收                          |
| 更新父任務具體下一步並保留 blocked disposition | `tools/development-orchestrator/bin/ai_status.py:1158-1245`；`tools/development-orchestrator/control_plane/usecases/task_board_commands.py:83-86`       | 本 worker 受 `ORCH_DISPATCH_TASK_ID` 圍欄約束，不得跨任務寫入父任務；下方提供完整 `TASK_METADATA_JSON` 與兩條具體解阻路徑                                                                    | `env` 核對與 active release 原始碼讀取（exit 0）                                                                                                                                               | Supervisor 必須於本 helper 合併前落盤 `resolved_parent_status: blocked`，否則 `apply_unblock_parent_resolution` 會把父任務預設改為 `todo` |

本輪僅新增診斷文件與 `.local` 增量紀錄，未觸發任何 EAS 建置或送審、未修改既有簽章工具或 workflow、未啟動本機產品服務，亦未宣稱
`actual_eas_builds_read_back_with_artifact_identity` 已通過。

## Supervisor 可執行的下一步（merge 前置與實際解阻路徑）

### 1. 本 helper 合併前必做（防止父任務誤轉 `todo`）

1. 在 operator context 讀回父任務 `NATIVE-SIGNED-BUILD-READBACK-20261123` 與本 helper，確認父任務維持
   `mutates_canonical=false`、`candidate_generation=c0c3c167dd7f49ca85bce06b82828e6b` 且無新受控 `lookup-existing` 收據。
2. 在本 helper **merge 前**，用 release CLI 的 `assign`（保留 `Gemini` / `Gemini2`）於 `TASK_METADATA_JSON`
   寫入下方三個欄位（`resolved_parent_at` 留給 merge transaction 自動寫入），並以父任務 `note` 同步寫入同一個
   `resolved_parent_next`（若實際負責發布主控之代理非 `Codex`，由 Supervisor 調整 `resolved_parent_waiting_for`；
   勿留空，否則 `ai_status.py:1192-1193` 會退回 `parent.owner` 即 `Codex2`）：

   ```json
   {
     "resolved_parent_status": "blocked",
     "resolved_parent_waiting_for": "Codex",
     "resolved_parent_next": "actual_eas_builds_read_back_with_artifact_identity 仍受阻於目標候選決策與工具前置，勿重派 Codex2 空掃描。原指定 11/22 司機建置 cb4b7f81-90bd-481e-970a-fbb1009582c0 / 3f4d1b8b-9811-4d03-ab31-e7554de30bff 已由官方 run 45183984274 證實雙雙 ERRORED（Install dependencies）無簽署成品；保留既有報告 .local/system-release-20261123/native-signed-builds.json（SHA256 e68540cf9f47aaefe34af12a268aa3f36c689a2bd2c3c21dc6c61ea9ae8a7ffe，generation c0c3c167dd7f49ca85bce06b82828e6b）。11/29 後雖已有 11/27（47a20f01，runs 45951249035/45951252382）與 12/01（fe90a581，runs 46738410254/46738416641）FINISHED 司機預覽對及 12/03 乘客 configured-preview iOS，但 build mode 刻意遮蔽 UUID（internal_distribution_build_privacy=PUBLIC）且未執行 lookup-existing；此外 origin/dev 的 operations/verification/native-existing-builds/inspect-artifacts.py:934-938 尚不支援 Apple provisioning profile 的 com.apple.developer.associated-domains 萬用字元字串 '*'，會令任何 PR #3444 後的司機 iOS lookup-existing 失敗（見 run 46430855680）。解阻步驟（二擇一）：(A 建議) 先另立窄範圍 canonical 修復任務修補 inspect-artifacts.py:934-938 並加單元測試，再由發布主控（Codex）選定目標 FINISHED 司機雙平台版本（例如 12/01 fe90a581 或 11/27 47a20f01）並以受控 exact-ID 派發 build-driver-ios.yml mode=lookup-existing（同步明示乘客端是否沿用既有簽署回證或補受控讀回），產出 redacted receipt 後更新本卡目標規格並恢復 Codex2 彙整送審；或 (B) 若原 11/22 失敗建置的讀回範圍不再擴大，由 Supervisor 以明確處置記錄結清原 11/22 讀回並改於 SR-LIVE-DRIVER-001／PAX-NATIVE-STORE-20261009 追蹤新候選與真機／商店閘門。詳見 support/unblock/NATIVE-SIGNED-BUILD-READBACK-20261123/NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-MANUAL-UNBLOCK.md。"
   }
   ```

3. 讀回確認 `resolved_parent_*` metadata 與父任務 `note` 已落盤後，再解除本 helper PR 的 draft gate 並完成
   review/merge。文件合併只交付診斷，不授予父任務或原卡任何 acceptance。

### 2. 實際清除父任務阻礙的兩條具體路徑（二擇一）

- **路徑 A（建議：選定既有 FINISHED 司機新候選並以受控 `lookup-existing` 補齊完整簽署回證）**：
  1. **先修 canonical 檢核器缺陷**：Supervisor 另立獨立窄範圍修復任務（`write_scopes` 包含
     `operations/verification/native-existing-builds/inspect-artifacts.py` 與
     `tests/unit/native-existing-builds/lookup.test.ts`），修補第 934–938 行使 iOS entitlement 一致性檢核支援
     Apple provisioning profile 的 `com.apple.developer.associated-domains` 萬用字元（`"*"` 或 `["*"]`）
     匹配已簽署網域陣列（如 `["applinks:api.smarttransport.tw"]`），補上正／負向單元測試並走正常 review／CI／merge。
  2. **發布主控選定並綁定目標候選**：由原發布主控（`Codex`）決定以哪一對已存在於 `origin/dev` 祖先鏈上的
     `FINISHED` 司機雙平台建置取代永久失敗的 11/22 IDs（例如較新的 12/01 `fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2`
     runs `46738410254`／`46738416641`，或 11/27 `47a20f0103163a0065c855b464b32e1997fa8b0d` runs
     `45951249035`／`45951252382`；無需盲目重建）。同時明示乘客端是否沿用既留存的 11/22 品牌包與 production iOS build 5
     回證，或對 12/03 乘客包另補受控簽署讀回。
  3. **派發官方 `lookup-existing`**：待步驟 1 合併至 `dev` 後，由發布主控使用授權帳號讀取該目標對的精確
     Android／iOS EAS build UUID，從不可變已審 SHA 觸發 `build-driver-ios.yml`（`mode=lookup-existing`、
     `android_build_id`、`ios_build_id`、`expected_source_sha`），取得官方 `driver-existing-builds-receipt.json`
     artifact（含完整 APK v2／IPA CMS／CodeDirectory／manifest／entitlements 且無秘密與下載連結）。
  4. **恢復父任務彙整與獨立審查**：Supervisor 將官方 receipt 路徑與已核准的候選更新寫入父任務規格／`read_dependencies`
     後，再喚醒 `Codex2` 沿原 `.local/system-release-20261123/native-signed-builds.json` 產出新 revision 並交獨立
     reviewer（`Claude`／`Gemini`）審查及走正規 `record-acceptance`。下游 `SR-LIVE-DRIVER-001` 與
     `PAX-NATIVE-STORE-20261009` 仍維持各自真機、背景／離線／SOS、推播與商店閘門。

- **路徑 B（明確處置原 11/22 失敗建置範圍，避免跨版本變更原驗證卡定義）**：
  1. 若 Supervisor／原發布主控判定 `NATIVE-SIGNED-BUILD-READBACK-20261123` 的任務定義嚴格鎖定於 11/22 四筆指定建置
     （其中司機兩筆已由官方 `45183984274` 證實永久 `ERRORED`、無成品），則維持 `actual_eas_builds_read_back_with_artifact_identity`
     不給通過，改由 Supervisor 以顯式決策記錄該舊目標不可達成（superseded／closed-by-decision），並將新版本司機／乘客簽署成品
     回證（仍須先完成上述步驟 1 之 `inspect-artifacts.py` 修復）歸併至新立的目標版本讀回卡或直接由 `SR-LIVE-DRIVER-001`
     真機交接前置程序（`.local/completion-20261129/round3/DRIVER-DEVICE-HANDOFF.md`）承接。

## 本輪 delta 與既有證據引用（未複製舊檔，路徑皆相對 canonical root）

本輪增量證據：
`/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/native-signed-build-readback-unblock-manual-20261209.json`
（`9206` bytes，SHA-256 `30f401eeb71d4ebaa5d38b2abc458af7cb33b688e3c8d1ff7916be3f30267add`）。

| 既有證據（相對 `/home/lupin/workspace/drts-fleet-platform`）                                                                 |  bytes | SHA-256                                                            |
| ---------------------------------------------------------------------------------------------------------------------------- | -----: | ------------------------------------------------------------------ |
| `.local/system-release-20261123/native-signed-builds.json`                                                                   | 211713 | `e68540cf9f47aaefe34af12a268aa3f36c689a2bd2c3c21dc6c61ea9ae8a7ffe` |
| `.local/system-release-20261123/NATIVE-SIGNED-BUILD-READBACK-20261123-driver-readback-input.json`                            |   3306 | `28506ea4a10e06aeb1034ec0793aade394b84898628ada47244482af44ba5e51` |
| `.local/system-release-20261123/hosted-driver-eas-existing-builds-receipt-45183984274-1/driver-existing-builds-receipt.json` |   8540 | `acc3e1c77ee23ecf6aa8acff99aaf28b6da86887d121c6a13e0a9477297d2d18` |
| `.local/system-release-20261123/native-existing-eas-hosted-acceptance-45183984274.json`                                      |   8622 | `9d7ee28d535a3498cdda9d2176e8c28fc54840ddc696943390060c632c40988f` |
| `.local/completion-20261129/execution.md`                                                                                    |   6425 | `b609cf2bc92832857f34cadc0d88c14c1201f7d7fb5f122df5f62ca0ae1222fa` |
| `.local/completion-20261129/round3/DRIVER-DEVICE-HANDOFF.md`                                                                 |   3438 | `8b157ea895700ea3397204b1d77ab020dc849d3bd835a1d523120324ca42ba0c` |

所有本輪主動啟動的本機檢查均須完成並讀回結果後才 handoff；由 push/PR 觸發的 hosted CI 另列 pending。
PR draft 僅用於上述未落盤的 Supervisor `resolved_parent_*` 前置門檻，不代表父任務或原卡已獲補證。
