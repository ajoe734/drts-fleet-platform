# 正式 inventory audience／agency 規劃判定與接辦路由

- Helper：`PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123-UNBLOCK-PLANNING-DECISION`，owner／reviewer：Codex2／Codex。
- Parent：`PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123`，owner／reviewer：Codex2／Gemini2。
- 本輪：2026-11-30 UTC；讀取基準及 fetch 後 origin/dev：`3cc2583f7bd574a5f92fc4a6cd40b62bba9b02c6`。
- 範圍：本文件及 `PHASE1_OPEN_QUESTIONS.md` 對應條目；本輪 evidence root：`/home/lupin/workspace/drts-fleet-platform/.local/prod-inventory-audience-unblock-planning-20261130/`。
- **交付狀態：規劃與精確 Supervisor 請求已備妥；parent next 與 helper blocked disposition 寫入遭 dispatch guard 拒絕。正式 CLI 讀回成功前，helper 等待 Supervisor，不 handoff／合併。**

## 判定與契約邊界

沒有缺少的新產品選擇，也未核准 scope cut。選擇本 helper acceptance 允許的 **explicit follow-up**：Supervisor 將正式盤點的授權／來源差額接回既有發布及入口工作，再由原 owner 驗收。父卡不應因本規劃交付自動恢復為 todo，也不能將 fixture 或 partial inventory 當成實際 audience／agency 驗收。

父卡 collector 候選 `4d786d150e4f4b4ae60e3d72595cdff2e819decf`、generation `dc5650fb167d4634811f59cb83a24fa0` 已有同 SHA Gemini2 review／green CI，並由 [PR #3362](https://github.com/ajoe734/drts-fleet-platform/pull/3362) 合併為 `1c48a4ef3d98beafaf1ab6c1c567651908f34717`。本輪正式 task slice 與 GitHub PR readback 一致，保留這些證據，不為外部缺證據重開 source。

依賴 `PROD-REVIEWED-RELEASE-INVENTORY-EXECUTION-20261123` 現為 done（Pi／Codex2）。其原契約明許完整或部分 artifact；已核准的 partial report 不等於父卡較嚴格的 `protected_inventory_can_report_actual_backend_resource_id_and_agency_service`。原執行卡不重開、不再派相同身份重試 403。

### 正式依據與實際程式路徑

| 依據                                                                                                                                                       | 本次採用的界線                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AI_COLLABORATION_GUIDE.md` §0.5、§0.7、§2、§5                                                                                                             | 保留 machine truth、原 owner／reviewer 及 finding；額外修補先協調 scope；helper 不取代產品驗收。                                                                                                                            |
| `phase1_prd_detailed_v1.md` §1.2、§1.3、§12；`phase1_system_analysis_v1.md` §11.1、§11.3                                                                   | 不變更角色、最小權限與稽核要求；PRD 不提供實際部署參數，不能自行猜服務名或降低驗收。                                                                                                                                        |
| `phase1_service_contracts_v1.md` §1；`phase1_migration_plan_v1.md` §1、§3.1                                                                                | Infra 參數不由服務契約發明；本 helper 不涉及 API、schema 或 migration 調整。                                                                                                                                                |
| 父卡 task_spec_ref：`.local/system-release-20261123/PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123-execution-prerequisite.json`；正式 CLI 單卡 slice          | 已明定 projectNumber、uint64 字串、唯一 backend／NEG／observed service 連結、agency input 與實際 protected 證據；無待裁定的產品語意。                                                                                       |
| `.github/workflows/production-readonly-inventory.yml` job env、pre-auth guard、production auth／collection                                                 | 已傳入 `PROD_GCP_AGENCY_PORTAL_SERVICE`；沿既有 production 人工核准及 immutable release ref。僅本輪規劃不構成新 dispatch／部署授權。                                                                                        |
| `operations/verification/production-readonly-inventory/collector.cjs`：`collect`、`observedServiceResource`、`runIdentity`、`trafficIdentity`、`serialize` | `collect` 保留 HTTP 403／404 與 schema 拒絕結果；IAP projection 須唯一 backend／NEG 且有 observed Run service；`serialize` 再核對 audience 與跨 record 唯一性。agency 是獨立 non-IAP host，不要求新增 agency IAP audience。 |
| `operations/verification/production-readonly-inventory/README.md`；`operations/verification/production-readonly-inventory/api-contracts.json`              | GET-only、有界非機密 metadata、固定 diagnosis 及獨立 serializer；不以放寬 image／identity schema 解決實際缺證據。                                                                                                           |
| `tools/development-orchestrator/skills/candidate-lifecycle.md` unblock disposition；`docs/ops/branch-strategy.md` §11                                      | 合併前須持久化 blocked parent disposition；普通 commit／push／PR；不得用 handoff 的短暫 env 取代 merge 時所需 metadata。                                                                                                    |

## 原 finding 與本輪證據

本輪重讀原 verification 的全部五個 finding，僅摘錄當前證據；未改寫原檔或刪除既有 observations。正式 [run 46259948343](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46259948343) attempt 1 的 definition／expected product SHA 為 `a75db6b9c21a06a29765dae5d46f7538168dea5b`。本輪 GitHub readback 仍是 completed／failure；原 accepted report 記錄人工核准、guard／WIF 成功、partial artifact upload 成功、48 requests、24 observed／26 blocked／14 unverified。本輪不重新呼叫 Google API，也不宣稱已做新的完整 readiness 掃描。

| Finding／觸發情境                                                            | 實際依據與本輪結果                                                                                                                                                | 接辦及恢復條件                                                                                                                                                |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F-BACKEND-ID：發布需要 numeric backend audience                              | 原 metadata 的 Project.name 是 projects/405416046689；load-balancer 的 global backendServices GET 是 PERMISSION_DENIED／403。實際 backend id 與 audience 未核實。 | 原發布／inventory 協調者 Pi 與 SR-LIVE-ENTRY-001 owner Codex 提供既有授權可讀的確切 backend metadata；id 保留 uint64 字串，不能拿名稱／OAuth client ID 代替。 |
| F-AMBIGUOUS-LINK：唯一 backend→NEG→service                                   | serverless-negs GET 同為 403；api、bank-console-web 是 MALFORMED_METADATA／IMAGE_CONTRACT，沒有合格 observed service 可完成 join。                                | 一併交回精確 regional NEG group、cloudRun.service 與合格 observed API／bank service；多重、缺欄或矛盾仍 unverified。                                          |
| F-AGENCY-INPUT：workflow 傳值不證明服務存在                                  | job env 已傳既有 agency variable；被選定的 services/agency-portal-web GET 為 MISSING／404。這只證明該名稱讀取失敗，不證明其他名稱不存在。                         | 原 topology／部署 owner 核實選定的真實 service 與來源；交 agency Run service、revision、policy metadata。不猜別名、不寫未核實 DNS／OAuth。                    |
| F-REAL-EVIDENCE：fixture 不算正式盤點                                        | 原 metadata 有 0 個 observed IAP records；accepted partial report 與原 verification hashes 已記錄；沒有以 unit tests 提領正式 acceptance credit。                 | 等效 protected inventory 或原維運者已核實且可追溯的等效證據；保留 run／attempt／來源 SHA／artifact hash，沿正式 collector／serializer 核對。                  |
| protected_inventory_can_report_actual_backend_resource_id_and_agency_service | 仍未滿足；原 execution 卡的兩個 partial inventory keys 不移植為本 key。                                                                                           | 原 owner Codex2 收到上列新證據後，交原 reviewer Gemini2 核對同一候選的 acceptance；本 helper 不記 credit。                                                    |

## 具體 follow-up 與恢復 gate

1. **Supervisor 協調原發布線。** Pi 保留原盤點／發布協調 lane；既有 SR-LIVE-ENTRY-001（Codex／Claude2，blocked）負責將確切 backendServices、regional networkEndpointGroups 的讀取差額與實際入口來源對齊。先查既有授權身份／已驗 metadata 是否可用；需要額外權限時列明缺少的具體資源與既有授權差額，交原維運流程處理。本 helper 不授權 IAM 寫入、切換身份或重試同 identity 403。
2. **核實 agency 選定與 image 拒絕邊界。** 從原 topology／部署來源證明選定的 agency service，不能從 404 猜替代名。對 API／bank 的 IMAGE_CONTRACT，交出固定安全診斷下的最小可重現資料形狀與正式 validator 路徑；此 category 本身不能判定是現況部署或 collector 缺陷。若證實 source defect，由原 reviewer 決定 reopen；Supervisor 先核對 write_scopes／並行衝突，再由原 owner 修補，超出原 scope 時先記錄正確 producer。不得放寬契約、輸出 raw metadata／secret 或在本 helper 修改產品。
3. **保留既有正式驗收工作。** SR-ACCEPT-001（現任 Codex／Codex2，todo）繼續保留 audience／agency 與其他正式證據缺口；Chairman 已於 2026-11-30T05:03:36Z 將 owner 由 Claude 改派 Codex，reviewer 不變。其目前依賴／驗收交接 next 不由本 helper 覆蓋，未解除依賴或授權立即 dispatch。registry、secret-version、public-entry-config、IAP／effective IAM、runtime provenance、restore 與完整角色旅程等原缺口仍由原任務處理，不以本規劃縮減。
4. **有新實證才恢復父卡驗收。** 新證據須有 project405416046689、實際 backend numeric id 字串、`/projects/<number>/global/backendServices/<id>` audience、唯一 backend／NEG／observed API／bank service，以及 agency Run／revision／policy metadata。原 owner 核對原 collector／serializer及證據版本、hash、run／attempt後交 Gemini2。僅來源真的變更或等效已驗證資料交回時才 dispatch；不重開 partial 執行卡、不另造 release ref、不以 dev metadata 冒 production。

這些是原 parent 及既有任務的接辦路由，不宣稱新 producer 已建立或擴 scope 已批准。正式新工作若需登記，由 Supervisor 先寫入 machine truth。產品／部署／PG／browser／外部接受條件均未由本 helper 驗證；本 VM 未啟動產品、preview、browser test server 或 Docker。

## 受 guard 保護的狀態協調

本輪以真實 `AI_NAME=Codex2` 與指定 release CLI 執行兩項必要寫入，均 exit 1；拒絕前後兩份 task slices 相同：

| 正式命令                                          | 原始拒絕                                                           | 尚未滿足                                   |
| ------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------ |
| note parent，寫入 1229 字 parent_next             | Dispatched worker cannot mutate a different task                   | parent next 尚未更新。                     |
| assign helper Codex2 Codex，附 TASK_METADATA_JSON | Dispatched workers must use their assigned task lifecycle commands | helper 的 blocked disposition 尚未持久化。 |

原始 argv、退出碼、stdout／stderr、前後 slices 與本輪來源 receipts 在 evidence root 的 `planning-evidence.json`。初次請求 `supervisor-request.json` 保留不覆寫；最新精確請求為 `supervisor-request-20261130T052147Z.json`，修正現任 SR-ACCEPT-001 owner 並保留其 next，包含前置候選／角色、parent_next 及以下 helper metadata：

```json
{
  "resolved_parent_status": "blocked",
  "resolved_parent_waiting_for": "Pi",
  "resolved_parent_next": "<supervisor-request-20261130T052147Z.json 的 parent_next 原文>"
}
```

Pi 是目前 parent.waiting_for 及原發布盤點協調 lane；不是重開 Pi 已完成的 partial inventory 任務。實際 source／入口接辦責任如上；Supervisor 協調成功也不直接授予本 key。勿人工寫 resolved_parent_at，該時間由正式 merge／completion transaction 記錄。

以下交由 **genuine、非 dispatched-worker 的 Supervisor context** 執行。先讀最新 slices，核對 request 的角色／candidate／generation 仍一致、parent 仍 blocked；若已前進，重核差額而非盲目重放。此 worker 不移除 fence、不冒用 Supervisor，也不直接寫 status／activity／摘要檔。

```bash
CLI=/home/lupin/workspace/drts-fleet-platform/.artifacts/releases/orchestrator-3d94cf013c41/tools/development-orchestrator/bin/ai-status.sh
REQUEST=/home/lupin/workspace/drts-fleet-platform/.local/prod-inventory-audience-unblock-planning-20261130/supervisor-request-20261130T052147Z.json
PARENT=PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123
HELPER=PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123-UNBLOCK-PLANNING-DECISION
TASK_METADATA_JSON=$(jq -c '.helper_metadata' "$REQUEST") \
  AI_NAME=Supervisor "$CLI" assign "$HELPER" Codex2 Codex
AI_NAME=Supervisor "$CLI" note "$PARENT" "$(jq -r '.parent_next' "$REQUEST")"
"$CLI" show "$PARENT" | jq '{id,status,waiting_for,next,candidate_sha,candidate_generation,reviewed_sha,merge_sha}'
"$CLI" show "$HELPER" | jq '{id,status,resolved_parent_status,resolved_parent_waiting_for,resolved_parent_next}'
```

**上述寫入並讀回成功前，不 handoff／合併。** 成功後 owner 核對本機、普通 push 的遠端及 PR head 一致，使用完整 CANDIDATE_SHA／CANDIDATE_BRANCH／PR_URL 交指定 reviewer Codex。helper 的 merge 仍保持 parent blocked／Pi；只有剩餘 blocker 真正解決後，Supervisor 依新實證走原 lifecycle 恢復驗收。

### 2026-11-30 05:21Z 續接差額

重讀正式單卡 slice 後修正上列 SR-ACCEPT-001 路由；原 parent 仍 blocked／Pi，candidate／generation／review／merge 及五份來源 size／hash 未變。parent next 與 helper 三項 disposition 仍未持久化；本 worker 不重試已拒絕的跨卡 note／assign，也不移除 dispatch fence。等待 genuine Supervisor 的兩項正式寫入是本 helper 的具體 blocker。`blocker` 的 waiting-for 不接受未登記的 Supervisor（exit 1：Unknown agent: Supervisor，task 未變）；改以真實 Codex2 身分呼叫允許的 own-task `system-block` 記錄 blocked，next 明列 Supervisor 協調請求，不另造 waiting_for lane。成功 readback 後才由原 owner 續作 ready／handoff。

原 prepared SHA `d3e25749fd59657c02887a57ed6c4e7cd80c236d` 的 CI run46357451062 已 completed／success（19 success、1 skipped），integration trunk run46357451080 亦 completed／success（含 skips）。這些是原 SHA 的 hosted 結果，不適用於本次追加路由修正的新 SHA，亦不構成 production audience／agency acceptance。本次只執行相稱的文件檢查；命令、退出碼、新 SHA、普通 push／PR equality 與狀態讀回另存 `continuation-20261130T052147Z.json`，不覆寫原 `checks.json`／`publication.json`。

## §0.7 驗收與驗證表

| Finding／驗收項                                           | 原始碼依據與修改位置                                                                              | 舊版 → 本次結果                                                                                              | 命令、退出碼、版本與證據                                                                                       | 未驗項及限制                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Resolve or route missing decision；Record the decision    | 正式 parent spec、collector 上列 symbols；本文件與 Open Questions                                 | 籠統 planning 標籤 → 定位三項外部來源／授權差額，保留五 findings；文件變更無行為修補，舊／新動態重現不適用。 | 正式 CLI show、gh pr view 3362、gh run view 46259948343 均 exit 0；planning-evidence.json 記錄原始版本與結果。 | 無新產品批准、正式 audience 或 agency 驗收。                                           |
| scope cut or explicit follow-up needed by parent          | 本文接辦路由與恢復 gate                                                                           | 無 scope cut；明確路由至 Supervisor、Pi、既有入口／正式驗收任務。                                            | 原 metadata 靜態核對：0 observed IAP，403／404／IMAGE_CONTRACT；原始 hash 見下。                               | 讀取授權、agency 選定、image 拒絕定位及真實 evidence 待交付。                          |
| Update parent with concrete next；safe helper disposition | 正式 release 的 TaskBoardCommandExecutor.\_guard_worker_command、unblock_parent_resolution_fields | 兩次必要寫入均 exit 1，被 guard 拒絕；兩份 task slice 不變。                                                 | planning-evidence.json 的 guarded_writes；supervisor-request.json 是精確協調請求。                             | **PENDING**：genuine Supervisor 寫入與 readback 是 handoff 前置條件。                  |
| Produce task-scoped commit／push／PR evidence             | 指定 helper branch；僅兩份規劃文件                                                                | anchor／正式 commit 及普通 push／PR 依本輪 publication receipt。                                             | evidence root 的 checks.json、publication.json 記錄命令、完整 SHA、remote／PR equality。                       | reviewer、hosted CI／merge 尚待；本輪不呼叫 done。                                     |
| 原 parent 五 findings／required_acceptance                | 沿用原 verification、accepted report、原生 metadata                                               | 已合併 source credit 保留；正式 key 仍未滿足。                                                               | 本輪只做內容／引用／格式／diff／trailers 與 shell syntax 核對，結果依 checks.json。                            | 未重跑產品 unit suites、serializer 或外部 inventory；文件 scope 無此需要，不宣稱通過。 |

### 原始證據 inventory（不複製舊檔）

本輪出版沿指定 helper branch 與 [draft PR #3486](https://github.com/ajoe734/drts-fleet-platform/pull/3486)。已普通推送 anchor `626159fd8c118b3c73e5a3223dff0907483bd77a`；anchor 的 Prettier、正式 diff-scoped canonical consistency（0 findings）、diff、commit trailers、本文 bash syntax、五份來源 size／hash 及精確 disposition／next 一致性核對均已結束並通過，詳見 `checks-anchor.json`。最終文件 head 的同組檢查與本機／remote／PR equality 分別記錄於 `checks.json`、`publication.json`；以這兩份 receipt 的完整 SHA 為準。PR 保持 draft，尚無 locked helper candidate；hosted CI 與獨立 review 不以 anchor 的本機通過代替。Supervisor 成功落盤前，不將 PR 改 ready、不 handoff／合併。

以下路徑均相對 canonical machine-truth root `/home/lupin/workspace/drts-fleet-platform`；本輪僅保存路徑、size、hash 及必要摘錄，未複製既有大檔或 repo。

| 來源                                                                                                     |  bytes | SHA256                                                           |
| -------------------------------------------------------------------------------------------------------- | -----: | ---------------------------------------------------------------- |
| `.local/system-release-20261123/PROD-INVENTORY-AUDIENCE-AND-AGENCY-20261123-execution-prerequisite.json` |   4052 | 019edc92e731a54d5867fa57a33450d29893ca0b9ad2a94af171da79f7283d96 |
| `.local/system-release-20261123/prod-reviewed-protected-cloud-inventory.json`                            |  68484 | 6f43094a6e006e5619340587685357061ee91903a0f635655fc7665006676293 |
| `.local/system-release-20261123/prod-inventory-audience/verification.json`                               | 291843 | 66ffae71fab17ef8c39f7ebe37b30cac6bd3e493e4e5b42cd7c9730d602b651b |
| `.local/system-release-20261123/prod-inventory-audience/acceptance-readiness-20261129T164736Z.json`      |  14013 | ea0dd15dbc3cc7ea1943e4abdaf9b736285b0735efc59757e1ef186d51ff9f98 |
| `.local/completion-20261129/round3/prod-metadata.json`                                                   |  17986 | dc8bd03ed4425e8313db1d6b50224b64807cdcac63a3ed68e03f654aaf247051 |
