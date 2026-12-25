# DRTS 原生語音 SIP／GCP 準備度：Carrier 問卷、既有 UV 對照與唯讀盤點

- 文件代號：UV-READY-20261130-001
- 任務：`UV-DESIGN-001`；日期：2026-11-30
- 更新：2026-12-25 由開發分卡 `UV-LIVE-001-DEV`（Owner：`Claude`、Reviewer：`Gemini2`）補做專用 PBX 與錄音資源的唯讀盤點，更新第 3、4 節並新增第 4.1、5.2、6.1 節，供原卡 `UV-LIVE-001` 接回。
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

### 3.1 現行 shared dev 部署目標（設定值與直接讀回）

下表是 GitHub Actions 部署變數的設定值，2026-11-30 讀取。

| 項目                            | 值（設定值）                                      | 來源命令                             |
| ------------------------------- | ------------------------------------------------- | ------------------------------------ |
| DEV_GCP_PROJECT_ID              | `drts-dev-devcc-20260825`                         | `gh variable get DEV_GCP_PROJECT_ID` |
| DEV_GCP_REGION                  | `us-central1`                                     | `gh variable get DEV_GCP_REGION`     |
| DEV_GCP_API_SERVICE             | `drts-dev-api`（Cloud Run）                       | `gh variable list`                   |
| DEV_GCP_CLOUDSQL_INSTANCE       | `drts-dev-devcc-20260825:us-central1:drts-dev-db` | `gh variable list`                   |
| DEV_GCP_RUNTIME_SERVICE_ACCOUNT | `drts-dev-runtime`（只列名稱，完整帳號不入版控）  | `gh variable list`                   |

**API 與 Cloud SQL 的實際區域已有直接讀回，兩者都在 `us-central1`。** 本卡引用既有收據，沒有重做：

- **收據**：run `51699797975` 的 `readonly-dev-metadata` 工作，成品 `17814738177`。`snapshot.json` 的 SHA-256 為 `fc15192123d7b390a25f9b262df7eef3fbdfe0a43eaa5126b1b48e4d11ab0b18`，2026-12-25 在本機重算相符。
- **讀回時間與版本**：2026-12-25T01:15:07Z 至 01:16:03Z，執行版本 `1e57a54869ea6a17f5418d46a9ce986a2087b65e`。
- **內容**：`drts-dev-api` 在 `us-central1`，修訂 `drts-dev-api-00394-jhf` 承接 100% 流量。`drts-dev-db` 在 `us-central1`，狀態 `RUNNABLE`。完整說明見[共享 dev 證據報告](evidence/shared-dev-release-workflow-repair-20261123.md)第 7.2、7.3 與 7.5 節。

這份收據只涵蓋 API 與 Cloud SQL，**不代表 PBX 或錄音的區域已確認**。`us-central1` 與台灣電信商之間的 RTT 也還沒實測。§7（UV-ADR-20261130-001）要求依工具 RTT、錄音位置及資料政策共同決定區域，這項決策尚未完成。歷史上的 `nodal-alloy-503700-s3` 是已停用的舊專案，不是現行 shared dev 目標。

### 3.2 專用 PBX 與錄音資源（2026-12-25 直接讀回：三項規劃資源都不存在）

盤點時間為 2026-12-25T06:04:22Z 至 06:05:37Z，專案固定為 `drts-dev-devcc-20260825`，基準為 `origin/dev` 的 `eeafdcdff5af3cc5097370389a8fbc3f94bb9c87`。開工前查過本文件、上述收據與 `.local/voice-native-sip-gcp-20261130/`，沒有同範圍的直接讀回。

部署手冊[第 2 節](../03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md)的規劃名稱對照如下：

| 規劃資源                     | 類型     | 結果       | 區域 | 依據                                   |
| ---------------------------- | -------- | ---------- | ---- | -------------------------------------- |
| `drts-voice-pbx-test-01`     | GCE 主機 | **不存在** | 無   | 主機清單讀取成功，全專案 0 台          |
| `drts-voice-pbx-test-ip`     | 固定 IP  | **不存在** | 無   | 固定 IP 清單讀取成功，2 筆都不是此名稱 |
| `drts-voice-recordings-test` | 儲存貯體 | **不存在** | 無   | 貯體清單讀取成功，3 個都不是此名稱     |

專案內實際有的資源：

| 清單       | 筆數 | 名稱、區域與狀態                                                                                                                                                                                   |
| ---------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主機       | 0    | 無                                                                                                                                                                                                 |
| 固定 IP    | 2    | `drts-dev-egress-ip-2`（`us-central1`，`IN_USE`）；`serverless-ipv4-cloudrun-1798078220421259597`（`us-central1`，`RESERVED`）                                                                     |
| 網路       | 1    | `drts-dev-egress-vpc`（全域資源，本次未取狀態）                                                                                                                                                    |
| 子網路     | 1    | `drts-dev-egress-us-central1`（`us-central1`，屬於 `drts-dev-egress-vpc`，本次未取狀態）                                                                                                           |
| 防火牆規則 | 0    | 無                                                                                                                                                                                                 |
| 儲存貯體   | 3    | `drts-dev-devcc-20260825-dev-archive`（`ASIA-EAST1`）；`drts-dev-devcc-20260825-document-artifacts`（`US-CENTRAL1`）；`drts-dev-devcc-20260825-remittance-proofs`（`US-CENTRAL1`）。清單沒有狀態欄 |

**為什麼 0 筆可以寫成不存在**：同一批清單另加 `--log-http` 重跑一次。六項都回 HTTP 200，沒有下一頁，也沒有回報讀不到的位置。主機清單涵蓋 176 個區域範圍，每個都明確回報沒有結果。權限不足或部分失敗不會得到這種回應。

**適用範圍**：結果只代表上述時間的這個專案。其他專案沒有查；若日後決定改用別的專案放 PBX 或錄音，須另做讀回。資源尚未建立，所以 **PBX 與錄音的區域仍未決定**，不能從 API、Cloud SQL 或現有貯體的區域推定。本卡沒有建立或修改任何資源。

### 3.3 唯讀查詢的現況與未查範圍

2026-11-30 的 `gcloud` 查詢因需要重新登入而全部失敗。2026-12-25 用本機當時已啟用的設定重跑，沒有登入或切換帳號，七個清單指令的退出碼都是 0，也沒有權限錯誤。

- **服務啟用狀態**：專案共啟用 59 項服務。Compute（`compute.googleapis.com`）與 Storage（`storage.googleapis.com`）都已啟用，所以兩者的清單都有查，沒有略過項目。
- **仍然未知**：PBX 規劃用的服務帳號 `drts-voice-gateway` 與其權限、Artifact Registry 的 `drts-voice`、Secret Manager 的 `drts-voice-sip-*` 與 `drts-voice-provider-*`、DNS 紀錄。這些不在本卡的查詢範圍，**沒有查，不能寫成存在或不存在**。
- **IAM**：清單讀得到，只表示目前身分有列出這些資源的權限，不代表已核准或具備建立資源的權限。

## 4. 未知項與缺口彙總

| 類別          | 未知／缺口                                                                                                                                         | 影響                                                               | 需要什麼才能解除                                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Carrier       | §1 全部 14 項                                                                                                                                      | 無法設定防火牆 CIDR、PJSIP endpoint、dialplan 或費用估算           | 電信商書面 SIP handoff 文件                                      |
| GCP 區域      | API 與 Cloud SQL 已確認在 `us-central1`（§3.1 收據）。語音延遲未實測；PBX 與錄音區域未決定                                                         | 可能需要改變部署區域或接受既有延遲                                 | 針對台灣電信商的實測 RTT／PoC，以及具名負責人確認 PBX 與錄音區域 |
| GCP IAM／資源 | 主機、固定 IP、網路、子網路、防火牆與貯體已讀回（§3.2）。服務帳號、Artifact Registry、Secret Manager 與 DNS 尚未查詢                               | 建置前無法確認這四類有無同名資源                                   | 授權建置時，依部署手冊第 5 節先做唯讀檢查                        |
| GCE 專用網段  | 專案內沒有 GCE 主機、防火牆規則或 PBX 專用固定 IP；唯一的網路與子網路是 `drts-dev-egress-vpc` 與 `drts-dev-egress-us-central1`（§3.2，2026-12-25） | 須先建立資源，才能安裝 Asterisk 或與 Carrier 對接                  | 部署授權 + §1 的 Carrier CIDR                                    |
| 錄音貯體      | `drts-voice-recordings-test` 不存在（§3.2，2026-12-25）                                                                                            | 沒有專用的測試錄音存放位置                                         | 錄音政策核准 + 錄音區域確認 + 部署授權                           |
| Asterisk 版本 | 僅建議 pin「Asterisk 22 受維護 patch release」，未核對實際可用 build 模組                                                                          | 無法確認 `chan_websocket`/ARI ExternalMedia 模組是否存在於目標映像 | 在授權環境安裝後以 `asterisk -V` 與模組清單核對                  |
| PBX sizing    | 2 vCPU/8 GiB 僅試點假設                                                                                                                            | 無法保證真實並發容量                                               | 真實並發／transcoding／錄音壓測                                  |
| 原生 provider | OpenAI Realtime 現有 adapter 為 fixture，非 live                                                                                                   | 無法評估台客語實測表現                                             | Provider API key、費用上限與 `UV-EXEC-026`／`UV-NATIVE-001` 落地 |

### 4.1 原卡仍待外部提供的六項具名授權

唯讀盤點不能代替授權。下列六項都仍待外部提供，**本卡不登錄其中任何一項，包括 `gcp_target_region_readback`**。該欄要求的是專用環境授權後的讀回，而專用 PBX 與錄音資源目前還沒建立。

| 原卡 `UV-LIVE-001` 驗收欄位         | 待提供的內容                               |
| ----------------------------------- | ------------------------------------------ |
| `carrier_handoff_ref`               | 電信商書面交接資料，即 §1 全部 14 項       |
| `gcp_target_region_readback`        | 專用專案、區域與隔離資源經授權後的讀回     |
| `voice_test_scope_approval_ref`     | 測試範圍、可測電話與時段的核准             |
| `provider_test_budget_approval_ref` | 模型測試帳號與費用上限的核准               |
| `recording_policy_approval_ref`     | 錄音告知、同意、保留、刪除與跨境處理的核准 |
| `agent_test_endpoint_approval_ref`  | 測試客服分機與轉接端點的核准               |

**接回位置**：合併後把完整合併 SHA 與第 3.2 節結果交回 `UV-LIVE-001`，收件索引在 `.local/voice-native-sip-gcp-20261130/uv-live-001/approval-intake-20261203.md`。

## 5. 驗證執行記錄（實際命令、退出碼）

以下是 2026-11-30 `UV-DESIGN-001` 的原始紀錄，在當時的 worker worktree（`claude/uv-design-001`，base `dev`）內執行，未變更任何雲端資源。命令與結果照原樣保留，只在 2026-12-25 遮蔽帳號信箱。其中 `gcloud` 失敗的項目，主機、網路與固定 IP 已由第 5.2 節的新結果取代，API 與 Cloud SQL 見第 3.1 節。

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
[core] account = <帳號信箱已遮蔽>; project = drts-dev-devcc-20260825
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

2026-11-30 當時未執行、也不授權在本 VM 執行：任何 Carrier 聯絡、`gcloud auth login`（需互動帳密，不在腳本中代輸入）、GCP 資源建立／變更命令、Asterisk／Docker Compose／產品開發或測試伺服器啟動。

### 5.1 退修修正記錄（2026-11-30，Codex2 reopen，REVIEWED_SHA=`d7970d17e8a8571f8cb11a629e0ad3dbd6ad9a5a`）

本節是當時的修正紀錄，提到的「未知」是 2026-11-30 的狀態；現況以第 3.2 節為準。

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

### 5.2 專用資源唯讀盤點（2026-12-25，`UV-LIVE-001-DEV`）

在本 VM 以已啟用的 `gcloud` 設定執行，並設定 `CLOUDSDK_CORE_DISABLE_PROMPTS=1`，所以不會接受任何啟用提示。輸出欄位不含 IP 位址。服務清單先跑，確認啟用後才同時執行其餘六項。

```text
$ timeout 60 gcloud services list --enabled --project=drts-dev-devcc-20260825 --format='csv[no-heading](config.name,state)'
59 筆；compute.googleapis.com 與 storage.googleapis.com 皆為 ENABLED
exit code: 0

$ timeout 60 gcloud compute instances list --project=drts-dev-devcc-20260825 --format='csv[no-heading](name,zone.basename(),status)'
0 筆
exit code: 0

$ timeout 60 gcloud compute addresses list --project=drts-dev-devcc-20260825 --format='csv[no-heading](name,region.basename(),status)'
2 筆
exit code: 0

$ timeout 60 gcloud compute networks list --project=drts-dev-devcc-20260825 --format='csv[no-heading](name)'
1 筆
exit code: 0

$ timeout 60 gcloud compute networks subnets list --project=drts-dev-devcc-20260825 --format='csv[no-heading](name,region.basename(),network.basename())'
1 筆
exit code: 0

$ timeout 60 gcloud compute firewall-rules list --project=drts-dev-devcc-20260825 --format='csv[no-heading](name,network.basename(),disabled)'
0 筆
exit code: 0

$ timeout 60 gcloud storage buckets list --project=drts-dev-devcc-20260825 --format='csv[no-heading](name,location,location_type)'
3 筆
exit code: 0
```

後六項另以 `--format='csv[no-heading](name)' --log-http` 各重跑一次，退出碼都是 0。`http-summary.py` 只保留路徑、HTTP 狀態、筆數與完整性標記，標頭、權杖與資源內容沒有存檔。六項的筆數與上面相同。

原始輸出在 `/home/lupin/workspace/drts-fleet-platform/.local/voice-native-sip-gcp-20261130/uv-live-001/inventory-20261225/`，不進版本庫。全部檔案的雜湊列在該目錄的 `SHA256SUMS`，其 SHA-256 為 `9efe6bc724b4838102422c2e28e14382202d26cd85fca369f82574da7b9b0274`。

| 項目                | 清單輸出 `.stdout` 的 SHA-256                                              | HTTP 摘要 `.http.jsonl` 的 SHA-256                                 |
| ------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 服務 `services`     | `9604076f9bac42c3d792635d375b45c74840df74efd6380b46afad49e24495bd`         | 未重跑                                                             |
| 主機 `instances`    | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`（空檔） | `4488873002910e8b85c8abf8778e08ab40861054242cbb9323ab1039123e348d` |
| 固定 IP `addresses` | `c820606f7b010ee7725615c4e2f543eb3ccf972843e00d03fd34da9935a2b6ef`         | `0836c395b0fc75a2e1c5e83d853474fce3f702d78054372663c20a4cfbe76e40` |
| 網路 `networks`     | `4728bb4b98c686f75c1bc093a80e15c5940ac9c95f979d269fe07fb3c5688e5b`         | `04c3b4c91485301dd12e95906e7b91bc4996b3c9c24c46e52e8bde00007d9422` |
| 子網路 `subnets`    | `43fecf4b4584bd11cdcaa65167c3f2919886fda25257d394f0d23b0a260a19ef`         | `23684a27a342e31dab7439d8203f8bb43127ccedb400bb073d6e325df1359f79` |
| 防火牆 `firewall`   | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`（空檔） | `11091611f0f5255ced528faee3472b401f5a07c581c78b03b35b2085fb06be72` |
| 貯體 `buckets`      | `d872f137a2ec7eb31ce024a9d3542ec2b56a49345034a50ac1af204d8d20db9d`         | `ae4ea053092d5283dd44c5cb88f1c16371f871bbff8da7c02ec4ccb2633d0603` |

## 6. 與驗收項目對照

| `required_acceptance`                 | 對應內容                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| `reviewed_candidate_sha`              | 本任務候選 commit（由 handoff 的 `CANDIDATE_SHA` 記錄，供 Reviewer 同 SHA 核對） |
| `design_delta_and_readiness_evidence` | SD v0.3 修訂（本文件 §0 連結）＋本文件 §1–§5 的問卷、對照表、GCP 盤點與命令證據  |

### 6.1 `UV-LIVE-001-DEV` 驗收對照（2026-12-25）

本卡是文件與唯讀查詢，沒有產品行為可重現，因此不列新舊版本對照。

| 驗收項                           | 位置       | 結果                                               | 未驗項與限制                   |
| -------------------------------- | ---------- | -------------------------------------------------- | ------------------------------ |
| 基準 SHA、盤點時間、既有讀回查核 | §3.2       | 已記錄；沒有同範圍的既有讀回                       | 無                             |
| 先讀已啟用的服務                 | §3.3、§5.2 | Compute 與 Storage 已啟用；沒有啟用任何服務        | 無                             |
| 六項清單的指令、退出碼與筆數     | §3.2、§5.2 | 六項都成功                                         | 無                             |
| 三個規劃名稱逐一判定             | §3.2       | 三項都不存在                                       | 只查 `drts-dev-devcc-20260825` |
| 不以空結果推定不存在             | §3.2、§5.2 | 0 筆的項目另有 HTTP 200 與完整性標記佐證           | 未查的項目維持未知（§3.3）     |
| API 與 Cloud SQL 引用收據        | §3.1       | 雜湊重算相符；已寫明不代表 PBX 或錄音區域          | 只代表收據當時的執行版本       |
| 只執行唯讀清單                   | §5.2       | 沒有登入、換帳號、讀機密或改資源                   | 無                             |
| 過期敘述更新、原紀錄保留         | §3、§4、§5 | 已更新；2026-11-30 紀錄保留並標日期                | 無                             |
| 不含外部 IP、帳號信箱或權杖      | 全文       | 掃描無命中；原有的兩處帳號信箱與一處服務帳號已遮蔽 | Git 歷史仍有舊版內容           |
| 六項授權待外部提供               | §4.1       | 已寫明；沒有登錄 `gcp_target_region_readback`      | 等待外部提供                   |
| 同版獨審與 CI                    | 候選流程   | 尚未完成                                           | 由 `Gemini2` 與候選 CI 記錄    |
