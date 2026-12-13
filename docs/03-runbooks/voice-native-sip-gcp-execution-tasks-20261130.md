# 原生語音叫車、SIP 與 GCP 執行任務

> **2026-12-07 目標設計更新：** 本文的「工作包所依據的對話、工具、確認與轉接設計」不再作為新版語音客服的設計依據。
> 已確認方向見 [SD-DP-20261207-001](../01-decisions/SD-DP-20261207-001-llm-voice-customer-service.md)，完整設計由[目標架構](../02-architecture/target-voice-customer-service-architecture.md)統一導覽。
> 本文保留為原設計／原驗收的追溯；仍適用的 PBX、交易、去重、資料歸屬與稽核基礎繼續沿用。新文件不表示新版已實作或部署，原有通過紀錄也不等於新目標驗收通過。

本波涵蓋 15 項可在版本庫內完成的工作及 2 項需外部授權的工作。各項的負責人、跨模型家族審查人、依賴、可寫範圍、驗收、測試指令與證據交付均以任務清單為準。實際派工狀態由 supervisor 的正式任務板管理。[任務清單](../../tools/task-dispatch/manifests/voice-native-sip-gcp-20261130.json)

依據 PR #3502 的固定版本 `abcf338b646fece884647c396a51e9271786ce1e`。架構審查有條件同意設計方向，外部資源、試點與正式服務須取得各自的授權。[架構](https://github.com/ajoe734/drts-fleet-platform/blob/abcf338b646fece884647c396a51e9271786ce1e/docs/02-architecture/voice-native-sip-gcp-architecture-20261130.md) · [對話治理](https://github.com/ajoe734/drts-fleet-platform/blob/abcf338b646fece884647c396a51e9271786ce1e/docs/02-architecture/voice-rag-and-dialogue-governance-20261130.md) · [實作計畫](https://github.com/ajoe734/drts-fleet-platform/blob/abcf338b646fece884647c396a51e9271786ce1e/docs/03-runbooks/voice-native-sip-gcp-implementation-plan-20261130.md) · [建置手冊](https://github.com/ajoe734/drts-fleet-platform/blob/abcf338b646fece884647c396a51e9271786ce1e/docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md) · [審查紀錄](https://github.com/ajoe734/drts-fleet-platform/blob/abcf338b646fece884647c396a51e9271786ce1e/docs/04-uat/voice-native-sip-gcp-architecture-review-20261130.md)

核對 `origin/dev` `ac93db6790552c5824975bfa0c8cf758d948f7f7` 後，沿用既有 line scope、session capability、建單確認、durable receipt、媒體 fence、錄音 journal、轉接協調與 workload identity。該基線的 OpenAI Realtime 供應商為 fixture，CTI sandbox 尚待 PBX 接線，錄音模組已提供 S3 adapter。評測器的 live 模式會中止，Passenger RAG、GCE/Asterisk 與 GCS 組態仍待實作。Cloud Run 語音 worker 範本存在，部署 workflow 尚無該服務的部署接線。[比對基線](https://github.com/ajoe734/drts-fleet-platform/commit/ac93db6790552c5824975bfa0c8cf758d948f7f7)

## 設計基線與可先行的工程

### UV-DESIGN-001

更新 SD v0.3，確立雙向原生音訊為主要路徑與原任務追溯。交付電信商 handoff 問卷、已具讀取權限的 API／Cloud SQL 地區與權限盤點，以及 GCE 選址、Asterisk 版本與測試條件的待確認資料。

### UV-PBX-001

準備固定 Asterisk patch 版本的 PJSIP、Stasis、ARI、RTP 與 TLS/SRTP 組態，以及 GCE、固定 IP、DNS、最小權限 service account、Secret Manager 與來源網段限制的 IaC。使用合成參數做離線組態驗證。

### UV-NATIVE-001

新增雙向原生音訊介面與 OpenAI Realtime WebSocket transport，涵蓋 session 生命週期、音訊幀、工具提議、cancel/truncate、usage、錯誤與重連。以注入的 transport 驗證實際協定事件與失敗行為。

### UV-REC-001

在現有錄音儲存介面加入 GCS adapter。驗證私有儲存組態、generation precondition、指定版本與 hash 讀回、重試及碰撞處理。

### UV-RAG-001

建立獨立的 Passenger corpus、審批與版本紀錄。以可信 scope、有效時間與通過審批狀態預先過濾，再做中文 lexical／alias 檢索，輸出來源版本與可引用證據。

## 通話接線與業務驗證

### UV-PBX-002

接上 ARI 事件及 ExternalMedia，將受信任的 trunk/DID 組合映射至現有 call session 與 line capability。涵蓋媒體雙向傳送、codec/ptime、DTMF、call/channel 關聯、流量控制、重播拒絕與清理。

### UV-PBX-003

把真人例外轉接接至 Asterisk SIP leg。測試客服接通才移交控制權、忙線／未接／中途掛斷、既有 callback 分流及重複事件。

### UV-PBX-004

交付 PBX 與 Gateway 的健康檢查、通話與媒體指標、告警、drain、備援路由與復原演練規格。重用全域停用控制、確認在途交易 receipt，並以 fixture 驗證安全回撥。

### UV-NATIVE-002

將原生音訊接至 worker 的執行入口，保留逐字稿旁路。插話時推進 media generation，先發出本地及 PBX 停播，再取消模型回應並依可信位置截斷。分別記錄 generated、sent、played 與 recorded。

### UV-NATIVE-003

將地址、時間、費用、readback、派遣及交易結果綁定後端事實及輸出檢查。沿用 draft version、當次乘客確認及 durable receipt，驗證插話／更正使舊確認失效、交易結果不明時查 receipt，以及相同請求重試的建單唯一性。

### UV-NATIVE-004

補 Gemini Live 對照 transport，並擴充現有評測器，讓獲授權的 hosted 測試能採集真實證據。準備相同音訊、工具及政策下的 OpenAI／Gemini 評測與 provider-direct SIP 對照規格。本任務以 fixture 驗證評測程式與外部門檻，供應商比較成績取自後續實測。

### UV-REC-002

接上 PBX 雙向錄音、可信通話終止事件及 GCS。先驗證同意與建單前片段的封口、generation 和 hash 讀回，再提供 confirmation evidence。通話結束後封存完整 immutable manifest。

### UV-RAG-002

在 voice tool gateway 加入唯讀 `search_service_knowledge`。從經驗證的 call session 取得知識範圍，處理有依據、無答案、來源衝突及超出範圍，限制返回的文件欄位。

### UV-RAG-003

接上 intent/capability router 與音訊輸出 guard，核對政策回答的 evidence、來源版本與適用範圍，並透過 DRTS API 查即時車況、訂單與費用。非法存取、敏感資料、無依據政策及錯誤交易承諾改走安全回應。

### UV-RAG-004

交付可重跑的中文 holdout、grounded precision/recall 及安全指標。驗證過期政策、跨 line、衝突、無依據、注入與即時車況分流，並用結果決定向量檢索需求。

## 外部條件與實測

### UV-LIVE-001

等待書面 carrier handoff、測試 DID／客服分機、隔離派遣資源、GCP 目標及授權、模型帳號及費用上限，以及錄音告知、保存、刪除與資料處理核准。交付可稽核的去識別授權參考與準備證據。

### UV-LIVE-002

取得各項授權後，由指定操作人在受控的 GCP 測試環境建置及接線。整理同一候選 SHA 的 SIP/RTP/DTMF、模型、工具、錄音、真人轉接與回退證據，提供給原有 `UV-EXEC-028` 真實 PSTN 驗收及 `UV-EXEC-029` 營運試點。原有兩項任務的驗收與營運授權條件繼續有效。`UV-EXEC-027` 的歷史盤點可作參考，供應商與營運準備仍須取得具體證據。[原 PSTN 驗收](../04-uat/unattended-voice-live-telephony-evidence.md) · [原試點驗收](../04-uat/unattended-voice-pilot-acceptance.md)

## 任務登錄與 worker 執行

先在 GitHub 確認 PR #3502 的設計文件已合併至 `dev`。派工清單、runbook 與獨立 dispatcher 也必須有已合併至 `dev` 的完整提交 SHA。兩者就緒後，從已含派工規格的隔離 worktree 執行下列命令。將 `spec_sha` 設為派工規格的合併提交，將 `status_root` 設為 supervisor 的正式狀態根目錄，保持該根目錄的 checkout 與本地變更原狀。dispatcher 以正式任務板交易登錄並檢查既有任務 ID、依賴、任務規格 hash 與來源提交。

```bash
git fetch origin dev refs/pull/3502/head
python3 tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py --dry-run
python3 tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py --apply --source-ref "$spec_sha" --status-root "$status_root"
python3 tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py --verify --source-ref "$spec_sha" --status-root "$status_root"
```

- VM 上僅執行 supervisor、auto worker、Git worktree、離線組態與 repo 級受 timeout 約束的型別、lint、單元及合約測試。產品開發伺服器、預覽、瀏覽器測試伺服器、產品資料庫、Asterisk 與 Docker Compose 需使用授權環境。需要執行環境的工作依實際條件記錄 blocker。
- 同一候選 SHA 的測試與審查證據要能追溯到實際變更。測試清單採明確檔案或目錄並驗證有執行案例。fixture、mock、sandbox、真實 PSTN 與 pilot 依各自證據記錄。
- GCP 建置、啟用付費模型、開通或撥打電話、試點門檻及營運切換由相應授權及核准證據控制。所有憑證、金鑰及原始通話個資留在授權系統。
