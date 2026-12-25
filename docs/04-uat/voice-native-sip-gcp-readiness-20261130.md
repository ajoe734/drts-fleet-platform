# DRTS 原生語音 SIP／GCP 準備度：Carrier 問卷、既有 UV 對照與唯讀盤點

- 文件代號：UV-READY-20261130-001
- 任務：`UV-DESIGN-001`；日期：2026-11-30
- 狀態：唯讀盤點與待回覆問卷；本文件不代表已聯絡電信商、已取得任何授權或已建立任何 GCP 資源。
- 依據：[原生語音 SIP／GCP 目標架構 UV-ADR-20261130-001](../02-architecture/voice-native-sip-gcp-architecture-20261130.md)、[架構審查 UV-REVIEW-20261130-001](voice-native-sip-gcp-architecture-review-20261130.md)、[實作拆解 UV-PLAN-20261130-004](../03-runbooks/voice-native-sip-gcp-implementation-plan-20261130.md)、[部署 Runbook UV-RUN-20261130-002](../03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md)、PR #3502（固定基線 `abcf338b646fece884647c396a51e9271786ce1e`）。
- SD 對應修訂：[UV-SD-001 v0.3](../02-architecture/phase1-unattended-voice-booking-sd-20260906.md)。
- 禁止事項：本文件不執行任何 Carrier 聯絡、電話採購、GCP 資源建立或付費模型開通。外部 handoff 證據由 `UV-LIVE-001`／`UV-LIVE-002` 收證；本任務僅準備問卷與唯讀盤點。

## 1. Carrier handoff 問卷（全部未知，待電信商書面回覆）

以下項目尚未取得電信商任何回覆；表中「現況」一律是「未知／待取得」，不得以範例值、一般業界慣例或舊文件推測值替代實際回覆。問卷項目與驗收要求對齊 `docs/04-uat/voice-native-sip-gcp-architecture-review-20261130.md` §3 及 `docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md` §1。

| 項目            | 必須取得的內容                                              | 現況 |
| --------------- | ----------------------------------------------------------- | ---- |
| DID             | 測試／正式號碼、被叫號碼格式、CLI/ANI 呈現方式              | 未知 |
| SIP peer        | FQDN/IP、UDP/TCP/TLS、port                                  | 未知 |
| Auth 模式       | IP-auth 或 REGISTER；若 REGISTER 則 digest 帳密發放方式     | 未知 |
| TLS/SRTP        | 是否支援 SIP TLS、SRTP profile；若僅 RTP 需書面風險接受     | 未知 |
| 信令 CIDR       | Carrier SIP signalling 來源網段（防火牆 allowlist 依據）    | 未知 |
| 媒體 CIDR       | Carrier RTP/SRTP 媒體來源網段                               | 未知 |
| Codec／ptime    | PCMU/PCMA 等 codec、SDP 協商規則、ptime                     | 未知 |
| DTMF            | RFC4733 telephone-event 或 SIP INFO                         | 未知 |
| 並發與 CPS      | concurrent channels 上限、CPS（call per second）、超量行為  | 未知 |
| 轉接            | 是否支援 SIP REFER／re-INVITE、PSTN transfer 限制           | 未知 |
| Secondary route | 備援 SIP destination、故障切換與維護通知方式                | 未知 |
| CDR             | CDR 交付格式、時間基準、保存期間                            | 未知 |
| 費率            | 月租、通道費、通話費、設定費、最低合約                      | 未知 |
| NAT/SBC         | 是否經 SBC、NAT traversal、symmetric RTP、keepalive/OPTIONS | 未知 |

在上述全部取得書面確認前，`docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md` §10「待填資料」維持 placeholder；本文件不代填任何數值，也不建議任何預設 CIDR 或 port 範圍作為實際配置依據。

## 2. 新任務對既有 UV-EXEC 對照

下表取自已登錄機器真值 `tools/task-dispatch/manifests/voice-native-sip-gcp-20261130.json` 的 `aligns_with` 欄位（非本任務新造），列出本波新任務（UV-PBX-\*／UV-NATIVE-\*／UV-REC-\*／UV-RAG-\*／UV-LIVE-\*）對應的既有 `UV-EXEC-*` 任務，以及這些既有任務原有的外部門檻分類。本任務不修改 manifest 或任何既有任務的歷史狀態。

| 新任務          | 對齊既有 UV-EXEC                                                | 既有任務原責任（摘自 `docs/03-runbooks/unattended-voice-booking-execution-tasks-20260906.md`） |
| --------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `UV-DESIGN-001` | 008, 009, 010, 011, 012, 014, 015, 017, 023, 026, 027, 028, 029 | 本任務；見下列各列                                                                             |
| `UV-PBX-001`    | 008, 023                                                        | CTI adapter／媒體 worker 骨架；獨立媒體部署與回退                                              |
| `UV-PBX-002`    | 007, 008, 012                                                   | Session 狀態機／持久化控制權；CTI adapter；對話引擎與工具閘道                                  |
| `UV-PBX-003`    | 017                                                             | 真人轉接 coordinator 與排隊控制權移交                                                          |
| `UV-PBX-004`    | 023, 029                                                        | 獨立媒體部署與回退；UAT／小量營運開通與回退驗證（外部驗收 gate）                               |
| `UV-NATIVE-001` | 011, 012, 026                                                   | TWM 語音 adapter 與語言路由；對話引擎與工具閘道；原生語音候選公平對照 adapter                  |
| `UV-NATIVE-002` | 008, 009, 011, 012, 026                                         | 同上 + 本地停播／媒體控制權 fence                                                              |
| `UV-NATIVE-003` | 009, 012, 014, 015                                              | 媒體控制權 fence；對話引擎；回讀確認；原子建單與 receipt                                       |
| `UV-NATIVE-004` | 025, 026, 028                                                   | 情境追溯與比較評測 harness；候選 adapter；真實 PSTN／語言／轉接／容量驗證（外部驗收 gate）     |
| `UV-REC-001`    | 010, 023                                                        | 雙向錄音與不可變 checkpoint；獨立媒體部署與回退                                                |
| `UV-REC-002`    | 010, 014, 015                                                   | 錄音 checkpoint；回讀確認；原子建單與 receipt                                                  |
| `UV-RAG-001`    | 012, 024                                                        | 對話引擎與工具閘道；真實 PostgreSQL 兩實例競態與故障驗收                                       |
| `UV-RAG-002`    | 007, 012, 024                                                   | Session 狀態機；對話引擎；PostgreSQL 競態驗收                                                  |
| `UV-RAG-003`    | 012, 014, 017, 024                                              | 對話引擎；回讀確認；真人轉接；PostgreSQL 競態驗收                                              |
| `UV-RAG-004`    | 024, 025                                                        | PostgreSQL 競態驗收；情境追溯與比較評測 harness                                                |
| `UV-LIVE-001`   | 027, 028                                                        | 唯讀盤點供應商與營運準備證據；真實 PSTN 驗收（外部驗收 gate）                                  |
| `UV-LIVE-002`   | 023, 028, 029                                                   | 獨立媒體部署；真實 PSTN 驗收；UAT／小量營運開通（兩者皆外部驗收 gate）                         |

**外部門檻不變**：`UV-EXEC-028`（真實 PSTN、逐語言、轉接與容量驗證）與 `UV-EXEC-029`（UAT、小量營運開通與回退驗證）維持原「外部驗收 gate」分類；本次對齊不新增、不替換、不放寬這兩項的 `required_acceptance` 或驗收證據來源，取得證據仍須走 `UV-LIVE-001`／`UV-LIVE-002` 的授權與實測流程。`UV-EXEC-027`（唯讀盤點供應商與營運準備證據）維持可唯讀先行的分類；§1 的 Carrier 問卷與下方 §3 的 GCP 盤點是其延伸證據，不是取代。

## 3. GCP 唯讀盤點

### 3.1 現行 shared dev 部署目標設定值（GitHub 變數，已核對）

以下為 GitHub Actions 部署變數的設定值，代表目前部署管線指向的目標；這些值與實際執行中的 Cloud Run revision、Cloud SQL 執行狀態是否完全一致，因 §3.3 的 `gcloud` reauth 失敗而未能唯讀核對，不應等同於機器真值的雲端資源現況。

| 項目                            | 值（設定值）                                                       | 來源命令                             |
| ------------------------------- | ------------------------------------------------------------------ | ------------------------------------ |
| DEV_GCP_PROJECT_ID              | `drts-dev-devcc-20260825`                                          | `gh variable get DEV_GCP_PROJECT_ID` |
| DEV_GCP_REGION                  | `us-central1`                                                      | `gh variable get DEV_GCP_REGION`     |
| DEV_GCP_API_SERVICE             | `drts-dev-api`（Cloud Run）                                        | `gh variable list`                   |
| DEV_GCP_CLOUDSQL_INSTANCE       | `drts-dev-devcc-20260825:us-central1:drts-dev-db`                  | `gh variable list`                   |
| DEV_GCP_RUNTIME_SERVICE_ACCOUNT | `drts-dev-runtime@drts-dev-devcc-20260825.iam.gserviceaccount.com` | `gh variable list`                   |

依上述設定值，Cloud Run API 與 Cloud SQL 目前同在 `us-central1`；兩者區域一致，但該區域與台灣電信商的地理 RTT 未實測，§7（UV-ADR-20261130-001）要求「依工具 RTT、錄音位置及資料政策共同決定，不先假設 asia-east1 最佳」同樣適用於沿用 `us-central1`——本盤點只記錄部署設定現況，不代表已完成語音延遲下的區域決策，也不代表已唯讀核對實際雲端資源。歷史上曾存在的 `nodal-alloy-503700-s3` 為已停用的舊專案，不是現行 shared dev 目標。

### 3.2 GCE 專用 PBX 網段（存在性未知，未能唯讀驗證）

截至本次盤點，現行 `gh variable list` 未列出任何 GCE VM、static IP 或 Asterisk 相關資源變數；這只代表部署管線尚未把此類資源登錄為 GitHub 變數，不是 GCP 專案內實際資源的唯讀核對結果——§3.3 的 `gcloud compute instances/networks/addresses list` 因 reauth 失敗未能執行，無法確認是否已存在同名或其他 GCE 資源。`docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md` §2 的建議資源名稱（`drts-voice-pbx-test-01` 等）是尚未部署的規劃值；是否已有對應或其他 GCE 資源目前**未知**，不得假設不存在，也不得假設已存在。本任務未建立、也未嘗試建立任何 GCE 資源。

### 3.3 IAM／進一步唯讀查詢的缺口

嘗試以現有 `gcloud` 設定（`account=admin@dev.cctech-support.com`, `project=drts-dev-devcc-20260825`）執行 `gcloud run services describe`、`gcloud sql instances describe`、`gcloud compute instances/networks/addresses list` 均失敗，錯誤為 `Reauthentication failed. cannot prompt during non-interactive execution`（需要互動式 `gcloud auth login`，本 worker sandbox 無 TTY，不應在腳本中代為輸入帳密）。因此：

- 無法在本次盤點內以 `gcloud` 唯讀核對 Cloud Run API 修訂版、Cloud SQL 實際運行區域／版本，或確認是否已存在同名 GCE 資源；§3.1 的區域資訊改以 `gh variable` 內容為準，屬次要來源，非 `gcloud` 直接核對。
- 專用 PBX 網段（VPC/subnet/firewall）、GCE 服務帳號最小權限範圍、Secret Manager 既有 secret 清單均未能唯讀驗證；不得假設不存在，也不得假設已存在。
- 這是具體缺口，記錄於下表，不以此推定 IAM 已開放或已封鎖；需要可互動或預先授權的服務帳號憑證才能續查。

## 4. 未知項與缺口彙總

| 類別          | 未知／缺口                                                                                                                                                                      | 影響                                                               | 需要什麼才能解除                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Carrier       | §1 全部 14 項                                                                                                                                                                   | 無法設定防火牆 CIDR、PJSIP endpoint、dialplan 或費用估算           | 電信商書面 SIP handoff 文件                                                          |
| GCP 區域      | Cloud Run/Cloud SQL 現為 `us-central1`，語音延遲未實測                                                                                                                          | 可能需要改變部署區域或接受既有延遲                                 | 針對台灣電信商的實測 RTT／PoC                                                        |
| GCP IAM／資源 | `gcloud` 唯讀查詢因 reauth 失敗未能執行                                                                                                                                         | 無法核對既有 Cloud Run revision、Cloud SQL 版本、VPC/防火牆現況    | 具互動能力或預授權的憑證來源，於授權環境重跑 §3.3 命令                               |
| GCE 專用網段  | 是否已存在 GCE VM／static IP／firewall **未知**（`gh variable list` 無登錄變數僅代表未部署於部署管線，§3.3 的 `gcloud` 唯讀查詢因 reauth 失敗未能執行，不得假設不存在或已存在） | 無法進行 Asterisk 安裝或 Carrier 對接                              | 部署授權 + §1 的 Carrier CIDR + 具互動能力或預授權憑證重跑 §3.3 的 `gcloud` 唯讀查詢 |
| Asterisk 版本 | 僅建議 pin「Asterisk 22 受維護 patch release」，未核對實際可用 build 模組                                                                                                       | 無法確認 `chan_websocket`/ARI ExternalMedia 模組是否存在於目標映像 | 在授權環境安裝後以 `asterisk -V` 與模組清單核對                                      |
| PBX sizing    | 2 vCPU/8 GiB 僅試點假設                                                                                                                                                         | 無法保證真實並發容量                                               | 真實並發／transcoding／錄音壓測                                                      |
| 原生 provider | OpenAI Realtime 現有 adapter 為 fixture，非 live                                                                                                                                | 無法評估台客語實測表現                                             | Provider API key、費用上限與 `UV-EXEC-026`／`UV-NATIVE-001` 落地                     |

## 5. 驗證執行記錄（實際命令、退出碼）

全部於本次 worker worktree（`claude/uv-design-001`，base `dev`）內執行，未變更任何雲端資源：

```text
$ git diff --check
(no output)
exit code: 0

$ gh variable get DEV_GCP_PROJECT_ID
drts-dev-devcc-20260825
exit code: 0

$ gh variable get DEV_GCP_REGION
us-central1
exit code: 0

$ gh variable list
(完整清單已核對 DEV_GCP_API_SERVICE、DEV_GCP_CLOUDSQL_INSTANCE、DEV_GCP_RUNTIME_SERVICE_ACCOUNT 等既有變數；未見任何 GCE/Asterisk/voice-pbx 相關變數)
exit code: 0

$ gcloud config list
[core] account = admin@dev.cctech-support.com; project = drts-dev-devcc-20260825
exit code: 0

$ gcloud run services describe drts-dev-api --region=us-central1 --project=drts-dev-devcc-20260825 ...
ERROR: (gcloud.run.services.describe) There was a problem refreshing your current auth tokens:
Reauthentication failed. cannot prompt during non-interactive execution.
exit code: 1

$ gcloud sql instances describe drts-dev-db --project=drts-dev-devcc-20260825 ...
ERROR: (gcloud.sql.instances.describe) Reauthentication failed. cannot prompt during non-interactive execution.
exit code: 1

$ gcloud compute instances list --project=drts-dev-devcc-20260825 ...
ERROR: (gcloud.compute.instances.list) Reauthentication failed. cannot prompt during non-interactive execution.
exit code: 1

$ gcloud compute networks list --project=drts-dev-devcc-20260825 ...
ERROR: (gcloud.compute.networks.list) Reauthentication failed. cannot prompt during non-interactive execution.
exit code: 1

$ gcloud compute addresses list --project=drts-dev-devcc-20260825 ...
ERROR: (gcloud.compute.addresses.list) Reauthentication failed. cannot prompt during non-interactive execution.
exit code: 1
```

未執行、也不授權在本 VM 執行：任何 Carrier 聯絡、`gcloud auth login`（需互動帳密，不在腳本中代輸入）、GCP 資源建立／變更命令、Asterisk／Docker Compose／產品開發或測試伺服器啟動。

### 5.1 退修修正記錄（Codex2 reopen，REVIEWED_SHA=`d7970d17e8a8571f8cb11a629e0ad3dbd6ad9a5a`）

- F1（GCP 未驗證不能寫成不存在）：§3.1 標題與段落改標為「部署目標設定值（GitHub 變數）」並註明未經 `gcloud` 唯讀核對；§3.2 標題與正文改為「存在性未知，未能唯讀驗證」，區分「`gh variable list` 無登錄」（部署管線未登錄）與「GCP 專案內實際資源是否存在」（因 §3.3 reauth 失敗未能查證）；§4 的「GCE 專用網段」列同步改為「未知」並保留不得假設不存在／已存在的措辭。
- F2（SD transcript 旁路規則）：修正落在 `docs/02-architecture/phase1-unattended-voice-booking-sd-20260906.md`（本文件唯讀引用），不在本文件 write_scopes 內改動盤點內容。
- 驗證命令（本輪於 worker worktree `claude/uv-design-001` 內執行）：

  ```text
  $ git diff --check
  (no output)
  exit code: 0

  $ timeout 45 gh variable get DEV_GCP_PROJECT_ID
  drts-dev-devcc-20260825
  exit code: 0

  $ timeout 45 gh variable get DEV_GCP_REGION
  us-central1
  exit code: 0
  ```

  兩項設定值與 §3.1 表格一致，與上一輪審查時相同，未變動。

## 6. 與驗收項目對照

| `required_acceptance`                 | 對應內容                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| `reviewed_candidate_sha`              | 本任務候選 commit（由 handoff 的 `CANDIDATE_SHA` 記錄，供 Reviewer 同 SHA 核對） |
| `design_delta_and_readiness_evidence` | SD v0.3 修訂（本文件 §0 連結）＋本文件 §1–§5 的問卷、對照表、GCP 盤點與命令證據  |
