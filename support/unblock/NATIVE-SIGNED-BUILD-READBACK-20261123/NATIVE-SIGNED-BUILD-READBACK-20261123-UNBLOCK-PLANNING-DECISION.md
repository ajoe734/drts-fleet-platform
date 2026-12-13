# NATIVE-SIGNED-BUILD-READBACK-20261123：規劃決策與執行路由

- Task：`NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-PLANNING-DECISION`
- Owner / Reviewer：`Codex` / `Claude`
- 決策日期：2026-12-11；核對 base：`19ca4f89aacc8f58c5c67232233a5166bb3cd66a`（當時 `origin/dev`）。
- 本文件是本 helper 的 canonical 規劃交付，經同 SHA review／CI／merge 後生效；不授予原生簽署、真機或商店驗收。

## 決策 PD-01：選定路徑 A 與固定補證目標

採用[既有診斷的路徑 A](NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-MANUAL-UNBLOCK.md)：先修正式檢核器，再讀回已存在的新版司機雙平台成品。這次將原先的二選一建議收斂為下列固定規劃，不再交給母任務 owner 重複掃描或自行猜測候選。

| 範圍                       | 決策                                                                                                                                                                                      | 驗收界線                                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 原 11/22 司機目標          | 保留兩筆 `ERRORED`／`UNKNOWN_ERROR`、`Install dependencies`、無成品的歷史結論；不再要求其產出不存在的簽署包                                                                               | 缺原 phase log，不能把 generic error 宣稱為已定位 package-manager 根因；舊目標不獲簽署驗收                             |
| 後續司機補證目標           | 選定 **2026-12-01 `fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2`** 的既有 Android／iOS `preview` 對；app identifier 為 `com.cctechsupport.drts.driver`，版本 `0.1.0 (1)`                      | 這是規劃選定，須由 Supervisor 寫入母任務規格與原卡候選欄位後才能執行；不是 `native_build_candidate` acceptance receipt |
| Android 對應               | [run 46738410254](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46738410254)，`115174640` bytes，SHA-256 `45a5a1d5afa867fa278fcd60071898a1548425bd18709dc1a99e7dc24700ea59` | 既有報告記錄的 `FINISHED` metadata／檔案 hash，尚缺受控 exact-ID 與正式簽署／manifest 回證                             |
| iOS 對應                   | [run 46738416641](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46738416641)，`16276811` bytes，SHA-256 `a3e151e306b3b3ecf179b63c7eb91c70173dbd45672c372ab7eb5491e04ee7fa`  | 尚缺正式 IPA CMS／CodeDirectory／manifest／entitlements 回證                                                           |
| 11/27 司機對與臨時分支讀回 | 僅留歷史比較；不作這次目標，也不把未合併的臨時檢核器結果當作正式收據                                                                                                                      | 若 12/01 包已無法取回，發布主控回報具體失敗，再由 Supervisor 記錄新決策；不可靜默換包或自動重建                        |
| 乘客範圍                   | 保留原規格的 11/22 `configured-preview` Android／iOS 品牌對與原報告的 exact-ID／簽章證據，不換成 12/03 包                                                                                 | production iOS build 5 僅留獨立歷史回證；不得代替原預覽對、推播或商店驗收。原 owner／reviewer 判定證據時效與不足項     |

不採用路徑 B 的直接結清／supersede 母任務方式。母任務 `actual_eas_builds_read_back_with_artifact_identity` 名稱及所需簽署、來源、manifest、entitlements 證據維持；規格更新須把「舊目標終態」與「本決策的新補證目標」分別列出，保留原 revision，不能覆蓋歷史或把本文件當 receipt。

## 依據與本輪核對

1. [AI_COLLABORATION_GUIDE.md §0.7](../../../AI_COLLABORATION_GUIDE.md) 要求實際來源、逐項證據、同候選交接；[candidate lifecycle](../../../tools/development-orchestrator/skills/candidate-lifecycle.md) 要求 helper 留有後續工作時記錄 `resolved_parent_status: blocked`。
2. 母任務 CLI 單卡於本輪為 `blocked`、owner `Codex2`、reviewer `Claude`、generation `c73f29d1e19c47c38291b1a3388b7d58`、`acceptance_evidence=null`。舊 task spec 的 reviewer `Gemini` 是歷史資料，路由以目前 CLI 為準。
3. 已審母任務報告 `/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/native-signed-builds.json`：`251511` bytes，SHA-256 `043842c62002d50343bdbe87598081abd41be97ea3b03eaa4ae800f70151121c`，revision `0fdd1befc29e4181aea2a70eb4aadd19`。本輪讀取 `acceptance_matrix`、`remaining_blockers`、`handoff_recommendation`、`dispatch_readback_20261211`，未修改或複製報告。
4. 原規格 `/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/NATIVE-SIGNED-BUILD-READBACK-20261123-driver-readback-input.json`：`3306` bytes，SHA-256 `28506ea4a10e06aeb1034ec0793aade394b84898628ada47244482af44ba5e51`。兩筆原司機 UUID 為 `cb4b7f81-90bd-481e-970a-fbb1009582c0`／`3f4d1b8b-9811-4d03-ab31-e7554de30bff`；其終態由已留存官方 run `45183984274` 證明。lookup 相依單卡目前 `show` 回 `Task not found`（exit 1）；既有診斷記載其已封存，不能把查無單卡當作新的成功回證。
5. [inspect-artifacts.py / `inspect_ios`](../../../operations/verification/native-existing-builds/inspect-artifacts.py) 第 934–938 行仍以 `profile_entitlements.get(k) == v` 比對；本輪原始碼 SHA-256 `ed2f41e78890e47716ba226be17e67f859095eab1334b7f6547d83c594d45aa1`。母報告保留 [run 46430855680](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46430855680) 的實際 associated-domains mismatch：profile 是字串 `"*"`，簽署值是陣列。本輪僅重跑該正式 AST 表達式的靜態定位，未重新驗 IPA 簽章。
6. [lookup.cjs / `compareBuildViewMetadata`、`downloadAndInspectArtifact`、`lookupExistingBuilds`](../../../operations/verification/native-existing-builds/lookup.cjs) 是正式呼叫路徑；`downstreamCardBindings` 區分終態讀回與簽署驗證。`FINISHED` metadata 不等於簽署成功。[build-driver-ios.yml](../../../.github/workflows/build-driver-ios.yml) 提供 `mode=lookup-existing`、兩個 build UUID 與 `expected_source_sha`；[build-passenger-native.yml](../../../.github/workflows/build-passenger-native.yml) 未提供此讀回入口，因此本決策不擴張為新版乘客讀回實作。
7. `git merge-base --is-ancestor fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2 HEAD` exit 0，並讀取該 SHA 的 `apps/driver-app/app.json` 核對 identifier／版本／associatedDomains。祖先關係只確認來源可追溯，不代表與目前後端等價。
8. [司機外部閘門](../../../docs/03-runbooks/system-remediation-20260906/SR-LIVE-DRIVER-001.md) 與[乘客發布 runbook](../../../docs/03-runbooks/passenger-app-native-release-runbook.md) 保留真機、背景／離線／SOS、push、後端綁定及商店交付的獨立要求。

## 明確 follow-up F-01：正式 inspector 最小修復

此項是**待 Supervisor 登記／協調的必要修復**，尚未建立新 task。目前 dispatch 僅允許本 helper 的 lifecycle commands，不能 `assign` 或跨 task 寫入；不得在本卡順手修改工具。

- 建議 task ID：`NATIVE-IOS-ASSOCIATED-DOMAINS-INSPECTOR-FIX-20261211`；建議 owner `Codex`、reviewer `Claude`，由 Supervisor 核對既有平行工作後確定，不新增平行 agent。
- `task_class=implementation`、`mutates_canonical=true`；`source_task=NATIVE-SIGNED-BUILD-READBACK-20261123`；`task_spec_ref` 指向本文件；`write_scopes` 限於 `operations/verification/native-existing-builds/inspect-artifacts.py` 與 `tests/unit/native-existing-builds/lookup.test.ts`。
- 修正邊界：僅針對 `com.apple.developer.associated-domains` 的 provisioning 授權集合語意處理合法 wildcard string／array；其他 entitlement（team、application identifier、APNs、get-task-allow）保留嚴格匹配。缺 key、錯型別、未授權網域及不符的其他 entitlement 仍須拒絕。具體 wildcard 格式由原 owner 核對權威規則，不能把所有字串當 glob 或整段跳過檢查。
- 最小回歸沿用現有 `lookup.test.ts` 生成的簽署 IPA fixture，實際呼叫正式 inspector／lookup 路徑：合法 `"*"`、`["*"]`、相等網域陣列通過；不相符網域、缺值／錯型別、team／app ID／APNs mismatch、被篡改簽章拒絕。測試可用本機生成的 fixture certificate，須清楚標為 crypto parser 回歸，不能代替 Apple 實際成品驗收。
- 舊候選須重現 wildcard 失敗，新候選須通過正負向回歸；範圍相稱的 lint／typecheck 與 `timeout 180s pnpm exec vitest run tests/unit/native-existing-builds/lookup.test.ts` 均須結束並記錄結果，再正常 commit／push／review／CI／merge。
- 本 helper 不把靜態 AST probe 宣稱為上述完整回歸，也不把修復合併宣稱為 signed artifact acceptance。

## Supervisor 的具體交易與母任務下一步

**本 PR 先保持 draft。** 在 operator context 完成以下 1–3 並讀回機器真值後才能解除 draft／合併；此 gate 是為遵守既有 helper lifecycle，避免診斷文件合併後再次把仍受阻的母任務轉 `todo`。

1. 以 active release `ai-status.sh show` 重讀本 helper／母任務及任何已存在的 inspector 修復卡，核對 owner、reviewer、generation、report hash。若後續已有新收據或目標決策，先處理差異，不用本 snapshot 蓋回。
2. 用同一 release CLI 的 `assign` 保留本 helper `Codex`／`Claude`，透過 `TASK_METADATA_JSON` 寫入以下 disposition（不要手改狀態 JSON；`resolved_parent_at` 留給 merge transaction）：

   ```json
   {
     "resolved_parent_status": "blocked",
     "resolved_parent_waiting_for": "Codex",
     "resolved_parent_next": "PD-01 已選路徑 A：以既有 12/01 fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2 司機 Android/iOS preview 對補證（runs 46738410254/46738416641），不重建。原 11/22 司機兩 ID 維持 ERRORED、無成品且不給 acceptance；乘客保留原 11/22 configured-preview exact-ID 範圍及既有簽章證據，production build5 僅作獨立歷史證據。Supervisor 先登記/協調 F-01 associated-domains inspector 最小修復與正負回歸，正常 review/CI/merge，再把 PD-01 目標及歷史/新目標分離寫入本卡規格；發布主控用受控帳號取得所選對 exact IDs，從修復後不可變已審 SHA 派發 lookup-existing，交官方 redacted signature/manifest/entitlements receipt、來源/profile/版本與對應檔案 hash。新回證到齊再恢復 Codex2 更新原報告交 Claude 審查；actual_eas_builds_read_back_with_artifact_identity 仍未滿足。真機、背景/離線/SOS/push、後端綁定與商店閘門保留；receipt 前勿重派空掃描。決策與 F-01 規格見 support/unblock/NATIVE-SIGNED-BUILD-READBACK-20261123/NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-PLANNING-DECISION.md。"
   }
   ```

3. 以母任務 `note` 寫入同一 `resolved_parent_next`；由 operator 登記 F-01（或綁定已存在的同範圍修復卡，避免重複 backlog）。本 helper 的 canonical handoff 同時路由這兩項 operator 交易；worker 不偽裝 Supervisor、不移除 dispatch 圍欄。將實際登記 task ID 與交易結果回填本 helper 的 CLI `note`，確認母任務仍 `blocked`、`waiting_for=Codex`、acceptance 未變，再解除 draft。這兩項目前**尚待 operator 寫入**，不是已完成的母任務更新。
4. F-01 合併後，Supervisor 更新母規格／read dependencies 並保留舊目標紀錄。發布主控提供 12/01 兩個 UUID 的受控對應，`expected_source_sha` 固定為 `fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2`；workflow 的執行 SHA 則是含已合併修復的另一個不可變完整 SHA。兩種 SHA 不能混用。
5. 目前建置頁有公開內部分發風險，不能把隱藏的新 UUID 填入公開 task、PR、Actions 輸入紀錄或會輸出 `targetBuildIds` 的公開 receipt。原發布主控須先核對已授權的私密 dispatch／artifact route 或分發可見性控制；若既有官方 workflow 無法保護這些資料，Supervisor 記錄具體 blocker 並另行登記最小路由修復，不能直接把受控資料送到公開 workflow。本文件不宣稱已有私密 route，不增加新建置或帳號切換授權。
6. 官方讀回須涵蓋兩平台 exact-ID 終態、source/profile/distribution/version/package、APK v2 與 IPA CMS／CodeDirectory／manifest／entitlements、檔案 bytes/hash（對照上表）；公開索引只保留非 capability 的證據引用，敏感對應放受控位置。保留失敗收據及零 URL／secret／UDID規則；相同版本號不代表相同成品。若 artifact 過期、取回被拒、hash 不符或 scope 不符，具體記錄 blocked，不改驗收標準。
7. 收據到齊才續派母 owner `Codex2` 沿原報告新增 revision、逐項指出 passenger retained evidence 的限制，交 `Claude` 查核；原卡 acceptance 由正規交易按證據決定。此 helper review／merge 只交付規劃，不能代填任何原卡 acceptance。

## 本卡驗收與證據表（§0.7）

| Finding／驗收項                                 | 原始碼依據與修改位置                                                                                                                               | 舊版 → 本輪結果                                                                 | 命令／結果與證據                                                                                                  | 未驗項與限制                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 缺 product/contract decision，母 owner 重複等待 | 母規格、報告 `handoff_recommendation/resolution_paths`；本文件 PD-01                                                                               | 原 A/B 建議 → 選 A、固定 12/01 雙平台及原乘客範圍，記錄 scope cut／失敗歷史     | 單卡 show、報告選取讀取、sha256sum、stat、git show、merge-base 均 exit 0；lookup 舊單卡 show exit 1（查無，另列） | 未重跑 EAS，未替代 required acceptance                                   |
| 正式 inspector wildcard 缺陷與必要 follow-up    | `inspect_ios`；`lookup.cjs` callers；既有簽署 fixture；本文件 F-01                                                                                 | 既有 hosted failure → 本輪確認正式 equality 仍拒絕 wildcard，界定修正／正負回歸 | 有時限 AST probe 與 evidence index 寫入下方 delta；只評估正式表達式，非 crypto 重驗                               | F-01 尚待 operator 登記／修復／review／CI／merge                         |
| 母任務具體下一步、避免 helper merge 誤 resume   | release `task_board_commands.py::_guard_worker_command`、`ai_status.py::command_assign/command_note/apply_unblock_parent_resolution`；上列 payload | 目前母卡仍 blocked → 提供可直接落盤的 disposition、note 與次序                  | 本 helper 用 active release start／progress／handoff；operator 交易為 draft gate                                  | worker 不能 assign／跨 task note；尚未寫入母卡，不宣稱完成               |
| task-scoped commit／push／PR                    | 僅本指定 artifact                                                                                                                                  | 本輪建立 planning candidate；完整 SHA／branch／PR 以 CLI handoff 為準           | Prettier、diff、staged generated guard、classification、canonical consistency、commit trailers 結果見 delta       | hosted CI 由 PR 觸發，handoff 時 pending；獨立 Claude review／merge 尚待 |
| 未放寬既有產品驗收                              | 原司機 gate／乘客 runbook、lookup `downstreamCardBindings`                                                                                         | 無簽署或 live credit；明示新 UUID 的公開 route 風險與受控補證要求               | 內容與引用核對；本輪未啟動產品 runtime、browser/E2E、DB、Compose 或部署                                           | 真機／SOS／push／商店均未執行，保持原卡追蹤                              |

本輪機器增量與命令結果記錄於 `/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/native-signed-build-readback-planning-decision-20261211.json`；只寫本輪小型 delta，舊檔僅記路徑、size、hash。初始 `df -h /` 為 97G 可用。本文為文件變更，行為回歸不適用；F-01 的實作回歸另外列為未完成，所有本輪啟動的檢查結束後才交審。
