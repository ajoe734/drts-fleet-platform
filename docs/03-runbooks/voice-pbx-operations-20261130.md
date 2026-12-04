# Voice PBX 排空、備援與回退

適用於 [PR #3502 的 SIP/GCE 架構](../02-architecture/voice-native-sip-gcp-architecture-20261130.md) 與 [電信商佈建規格](voice-sip-trunk-gcp-provisioning-runbook-20261130.md)。本文件定義 UV-PBX-004 的操作順序和驗收證據。真實 SIP、供應商、GCP 和啟用告警需走 UV-LIVE-001／002 的隔離環境和具名授權。

## Alerts and drain

Gateway 的 `/health` 是程序 liveness。設定 PBX 後，`/ready` 在 ARI 已連線且 Worker 可受理時才回 200。排空或 ARI 斷線時回 503。將私網 Prometheus 目標設為 `voice-pbx-gateway`，透過 `/metrics/prometheus` 抓取資料。每個目標有獨立的 `instance`，保留來源節點以供比對。對外維持現有 ARI、Gateway 及 metrics 網路邊界。

| 訊號 | 判斷與處理 |
| --- | --- |
| `VoicePbxAriDisconnected` | Gateway 可抓取但 ARI 持續中斷 1 分鐘，排空時不觸發。查該節點的 Asterisk、ARI 認證與網路，並獨立探測備援節點。 |
| `VoicePbxGatewayUnreachable` | 指定私網目標連續 1 分鐘抓取失敗。區分程序故障與監控網路故障。計畫性關閉前按該次變更窗口暫停該節點告警，保留備援告警。 |
| `drts_voice_pbx_active_carrier_calls` | 目前 Gateway 所追蹤的 SIP 通話數。節點失聯時，保留最後一次樣本與電信商 CDR，待對帳。 |
| `drts_voice_pbx_pending_carrier_work` | 顯示 ARI 或通話清理仍有工作。錄音是否落盤、封存與可讀，另從錄音 journal 及 immutable manifest 核對。 |

1. 值班人員先確認備援節點的 `/ready`、Carrier OPTIONS、同一條線的 DNIS／scope、雙向 RTP、DTMF 與媒體 codec，再由有權限的電信商負責人只切換**新呼入**。同一節點的切換與回退應串行執行。
2. 以既有管理授權呼叫來源 Gateway 的 `POST /drain`。202 代表開始排空。核對來源 `/ready` 503，備援正常受理。來源排空期間仍可處理已授權的錄音封存、checkpoint 和重送。保留通話直到真正掛斷與 durable closure，等待有上限。
3. 記錄 drain 結果與未完成的通話和交易。看到 active=0 之後，也要收集錄音或命令 receipt。排空超時、節點失聯或缺錄時，交給值班人員核對。禁止將不完整的來源錄音封成完整 manifest。

## Failover and recovery

| 情境 | 新呼入 | 已有通話、錄音或交易 | 演練證據 |
| --- | --- | --- | --- |
| Primary PBX 或 ARI 失效 | 電信商將核准的測試線切去另一個可用 zone。備援探測失敗時走核准的人工線。 | 既有 SIP/RTP leg 可能中斷。核對 CDR、ARI 時序、journal、命令 receipt，交人工處理未決項。 | 切換前後新呼入各落一台，既有 leg 沒有被當成新通話重建，雙向媒體與掛斷可追溯。 |
| 模型或 provider 不可用 | 保留獲准的真人路由。 | 已送交易先查既有 action key 和 durable receipt。未知時保留待人工核對。 | 注入 provider disconnect 和 timeout，驗有 receipt 時只回既有結果。 |
| 儲存、hash 或錄音封存失敗 | 受影響的自動交易改走核准人工流程。 | 匹配原 recording/session scope 與 generation。只有完整且讀回吻合的證據得進交易確認。 | 重播儲存故障與錯誤 generation，確認缺證據時無最終 manifest 或成功播報。 |
| 緊急停用路由 | 由人員移除新呼入的自動路由，保留人工入口。 | 已提交的交易循原 receipt 對帳，事後清查漏答的通話。 | 啟用控制後送全新的 carrier call ID，預期不發 admission token 或建立自動 session。多 API 副本必須得到同樣決策。 |

使用 `planVoicePbxFailover` 驗證兩個獨立 zone、不同 SIP/RTP 位址、各自的靜態位址與 DNS 資源名稱、相符媒體契約及固定的回退版本。備援與回退都使用事前批准的映像 digest、Asterisk 版本／來源 hash、設定版本、路由版本與線路 scope。復原時仍讓新呼入停在已驗證的節點，在受影響節點確認 `/ready`、Carrier OPTIONS、測試通話雙向媒體、已記錄的交易 receipt 與錄音讀回，再由當班核准逐步移回新呼入。回退時保留原通話 journal、錄音物件與 receipt，按事故單記錄版本、UTC 時間、操作者、決策和結果。

需要回撥時使用現有人工工作台，沿用原有 session、resource scope 與已驗證客戶同意。以原 `Idempotency-Key` 送出 `POST /api/voice/sessions/:sessionId/callbacks`。若回應遺失，使用 `GET /api/voice/callback-receipts?actionKey=<URL-encoded key>` 查詢，將 `<voiceSessionId>:create_callback:<original-idempotency-key>` 整段作為 `actionKey` 編碼後傳入。保留原 key 查明建立結果，確保同一回撥只建立一次。未取得客戶同意、權限或 receipt 時，保留人工待辦。事故證據只引用內部 case ID、指標與授權證據索引。電話號碼、錄音內容、認證資料與原始 consent 留在各自受控系統。

## Offline verification

- 在含相同基準版的隔離 worktree 執行 `timeout 180s pnpm exec vitest run tests/unit/voice-native-sip-gcp/uv-pbx-004.test.ts`、Worker typecheck 和 `git diff --check`。
- 執行 `promtool check rules infra/monitoring/voice-pbx-alerts.yaml` 與 `promtool test rules infra/monitoring/voice-pbx-alerts.test.yaml`，核對穩定 1 分鐘才告警、排空抑制 ARI 告警，以及不同監控目標不串用。
- `uv-pbx-004.test.ts` 以兩個獨立 Gateway 的 ARI fixture 驗證主節點排空會拒絕新事件，備援在 readiness 通過後才接收新呼入。兩邊的錄音與通話狀態仍各自管理。電信商實際切換與媒體證據留在核准後的 hosted 演練。
- `uv-native-003.test.ts` 驗證缺少有效 provider 完成事件時不送建單，以及只播報已匹配的 durable receipt。`uv-exec-015.test.ts` 重播提交確認逾時／結果不明後的查詢流程，驗證重用同一 receipt。
- `uv-rec-002.test.ts` 注入儲存讀取故障，驗證不寫入最終封存紀錄也不產生 finalized 事件。`uv-pbx-003-callback.test.ts` 驗證同意與 receipt 原子寫入、寫入失敗回復，以及接手後重播已接受的回撥。
- 離線證據記錄 ARI transport、HTTP readiness、drain 與 immutable recording fixture 的真實執行路徑。需要電信商或雲端的證據，引用外部驗收項和具名核准後的實驗紀錄。
