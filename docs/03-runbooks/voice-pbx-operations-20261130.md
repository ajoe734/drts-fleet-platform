# DRTS Native SIP/PBX — Operations Runbook (Health, Drain, Failover, Rollback)

- 文件代號：UV-RUN-20261130-003
- 狀態：Planning / 未執行 — 本文件不授權建立、修改或刪除任何 GCP 資源，也不授權撥打、接聽或導向任何真實電話。所有步驟需另有部署授權才能在受控環境執行。
- Task：`UV-PBX-004`
- 架構依據：[UV-ADR-20261130-001](../02-architecture/voice-native-sip-gcp-architecture-20261130.md) §7 / §8
- 關聯 runbook：[voice-sip-trunk-gcp-provisioning-runbook-20261130.md](voice-sip-trunk-gcp-provisioning-runbook-20261130.md) §8 — 本文件把該節的監控/drain/故障摘要展開為可執行程序。
- 執行入口：`docs/03-runbooks/voice-native-sip-gcp-execution-tasks-20261130.md#uv-pbx-004`
- 實作依據（已合併至 `dev` 的既有行為，本文件不重複實作，只記錄操作程序）：
  - `apps/voice-media-worker/src/pbx/pbx-gateway.ts`（readiness、drain、ARI reconnect backoff）
  - `apps/voice-media-worker/src/server/media-worker-server.ts`（`/health`、`/ready`、`/metrics`、`/drain` HTTP 端點）
  - `apps/api/src/modules/voice-booking/voice-pbx-admission.service.ts`（全域 `voice.admissionStopped` kill switch）
  - `UV-PBX-003-CALLBACK-CONSENT`（真人轉接未接後的客戶回撥同意與派工）
  - `apps/voice-media-worker/src/recording/*`（immutable manifest、durable settlement）

本文件不含真實電話號碼、IP、帳密或秘密值。

---

## 1. Health 與 Readiness

Worker 對外僅暴露 loopback/private 的內部 HTTP 控制面（`x-drts-internal-key` 驗證），不得公開。

| Endpoint | 語意 | 失敗時 body 範例 |
|---|---|---|
| `GET /health`（別名 `/healthz`） | Liveness：process 本身是否存活，與 ARI 連線狀態無關。 | 不會回 503；process 掛掉時連線本身會失敗。 |
| `GET /ready`（別名 `/readyz`） | Readiness：是否可以接受新的 carrier 呼叫。 | `503 { "ready": false, "reason": "pbx_event_stream_unavailable" }` 或 `503 { "ready": false, "reason": "draining" }` |
| `GET /metrics`（別名 `/status`） | 當前通話與 PBX gateway 狀態快照（JSON）。 | — |
| `POST /drain` | 進入 drain 狀態；立即拒絕新 carrier 呼入，existing 呼叫不受影響。 | `202 Accepted`（重覆呼叫為 idempotent） |

**Readiness 與 liveness 分離**：ARI WebSocket 短暫斷線時，`/health` 仍回 200（process 存活），`/ready` 立即回 503（`pbx_event_stream_unavailable`），Carrier/負載平衡層應依 `/ready` 決定是否把新來電導向此節點，不可只看 `/health`。

**重連退避**：ARI transport 斷線後，gateway 以 250ms 起始、每次失敗倍增（250ms → 500ms → 1s → …）重連；重連前的舊 socket 事件（stale open/close/error）不得影響目前 active socket 的 readiness，`stop()` 必須取消所有排程中的重連計時器。驗證見 `tests/unit/voice-native-sip-gcp/uv-pbx-004.test.ts`「recovers ARI readiness with bounded reconnect backoff」案例。

**既有通話在重連期間保持存活**：ARI 短暫斷線不得掛斷進行中的 carrier 呼叫、ExternalMedia 音訊或已啟動的錄音；只有重連後的 active socket 收到的真實 `StasisEnd` 才能結束通話，舊 socket 補發的事件必須被忽略（防止偽造事件）。驗證見同檔案「keeps active calls, ExternalMedia audio, and attached recordings intact across ARI reconnect」案例。

## 2. 指標（Metrics）

`GET /metrics` 回傳目前快照，至少包含：

```json
{
  "pbx": {
    "ariConnected": true,
    "activeCarrierCalls": 0,
    "draining": false,
    "pendingCarrierWork": false
  },
  "drainTimeoutMs": 30000
}
```

- `ariConnected`：PBX ARI WebSocket 目前是否連通（readiness 的主要輸入）。
- `activeCarrierCalls`：目前掛載在本節點的真實 carrier 通話數（不含已結束但尚未封口的錄音）。
- `draining`：本節點是否已呼叫 `/drain` 進入排空狀態。
- `pendingCarrierWork`：是否仍有尚未結清的 carrier 相關工作（錄音封口、retired handoff、尚未確認關閉的呼叫），drain 必須等待此值轉為 `false` 或逾時。

**秘密與個資防護**：`/metrics`、`/health`、`/ready` 回應與其底層日誌不得包含 ARI 使用者名稱、密碼、PBX 主機位址或任何通話識別碼/個資；`uv-pbx-004.test.ts` 以 `JSON.stringify(...).not.toMatch(/fixture-(password|user|pbx)/)` 的方式對 fixture 固定字串做負向驗證，上線前須以同等方式對正式設定值（ARI username/password/host）做等價檢查，不得僅信任開發環境通過。

目前 `/metrics` 僅為節點內部 JSON 快照，尚未串接 Cloud Monitoring 自訂指標管線；§3 的告警規則書寫為該指標管線上線後的目標規格，上線前須先建立「JSON 快照 → Cloud Logging 結構化日誌 → log-based metric」或等效轉送，本文件不自動建立該管線。

## 3. 告警（Alerting）

規則定義於 `infra/monitoring/voice-pbx-native-alerts.yaml`（offline spec，與既有 `infra/monitoring/voice-alerts.yaml` 格式一致，皆非自動部署；需另行 `apply` 到 Cloud Monitoring/Alertmanager 才會生效）。

| Alert | 觸發條件 | 嚴重度 | 對應程序 |
|---|---|---|---|
| `VoicePbxAriDisconnectedSustained` | `ariConnected=false` 持續 ≥2 分鐘 | critical | §5 失活節點判定與備援路由 |
| `VoicePbxNodeUnreachable` | 節點 liveness/uptime check 連續失敗 | critical | §5 失活節點判定與備援路由 |
| `VoicePbxDrainDeadlineExceeded` | drain 逾時且 `pendingCarrierWork=true` | critical | §4 Drain 逾時處置 |
| `VoicePbxActiveCallsStuckDuringDrain` | `draining=true` 且 `activeCarrierCalls>0` 超過 drain 逾時門檻 | high | §4 Drain 逾時處置 |
| `VoicePbxKillSwitchEngaged` | 全域 `voice.admissionStopped` 旗標轉為 `true` | high（資訊性，非故障） | §6 全域 kill switch |

每條規則的 `runbook_url` 指回本文件對應章節錨點，不依賴 `docs/03-runbooks/voice-alert-response.md`（該檔屬 `UV-EXEC-022` 任務的 write scope，本任務不修改）。

## 4. Drain 程序（計畫性維護/部署前）

```bash
# 1. 確認目前狀態（loopback-only，需本機或 IAP tunnel 存取）
curl -sS -H "x-drts-internal-key: $INTERNAL_KEY" http://127.0.0.1:<port>/ready
curl -sS -H "x-drts-internal-key: $INTERNAL_KEY" http://127.0.0.1:<port>/metrics

# 2. 要求排空（idempotent，可重送）
curl -sS -X POST -H "x-drts-internal-key: $INTERNAL_KEY" http://127.0.0.1:<port>/drain

# 3. 觀察直到 pendingCarrierWork=false 或逾時（drainTimeoutMs，預設見 worker 設定）
watch -n2 'curl -sS -H "x-drts-internal-key: $INTERNAL_KEY" http://127.0.0.1:<port>/metrics'
```

- Drain 生效後，新的 carrier `StasisStart` 立即被拒絕並主動 `hangupChannel`，`admitCall` 不會被呼叫；既有已掛載的呼叫、ExternalMedia 音訊與已啟動錄音不受影響，必須自然結束或由人工轉接/掛斷結束。
- Worker 的 `drain()` 等待 `pendingCarrierWork` 轉為 `false`（含 drain controller 本身的 pending 工作、retired handoff、carrier closures 與呼叫端傳入的 `hasPendingPersistence()`，例如尚未確認寫入 GCS 的錄音片段）。逾時時回傳 `timedOut: true`，並記錄一次性日誌 `"[voice-media-worker] Graceful drain reached its deadline"`（`{ mediaTimedOut, pbxTimedOut }`），不得重複洗版。
- **逾時後不可直接丟棄通話**：依 §8 轉人工或建立回撥；不可對仍在通話中的乘客靜默掛斷。
- 完成 drain 且 `activeCarrierCalls=0` 後才可安全重啟/替換該節點的 image。

## 5. 失活節點判定與備援路由（Failover / 二次路由）

試點拓樸為單 zone、單節點（見 `infra/gcp/voice-pbx/templates/gce-instance.yaml.template` 的 `pilotSizingAssumptions.singleZonePilotOnly: true`）；正式 HA 需至少跨兩 zone 節點與 Carrier primary/secondary SIP 目的地（架構文件 §7）。本文件只定義「節點失活後如何判定與切換」的操作程序，不建立第二個節點——建立方式就是對第二個 zone/靜態 IP 重新套用既有 `gce-instance.yaml.template` 與 `reserved-ip-and-dns.yaml.template`（更換 `{{ZONE}}`/`{{STATIC_IP_*}}`），並 pin 與 primary 相同的 image digest（見 §7）。

**判定**：`VoicePbxAriDisconnectedSustained` 或 `VoicePbxNodeUnreachable` 任一持續觸發，視為節點失活候選，需人工核實（排除網路暫斷）後才執行以下程序：

1. 若節點 process 仍可連線：呼叫 §4 的 `POST /drain`，讓既有通話自然收斂；若 process 已不可連線，既有通話已隨節點中斷（SIP/RTP session 不保證跨節點遷移，架構文件 §7 明述），直接進入步驟 3。
2. 通知 Carrier（或切換 DNS/SIP 目的地到 secondary，依電信商交付規格，見 `voice-sip-trunk-gcp-provisioning-runbook-20261130.md` §1「Resilience: secondary destination」欄位），讓**新**來電改路由到已就緒的 secondary 節點；原節點不再接受新 `StasisStart`。
3. 對原節點上任何未能透過步驟 1 自然結束、也沒有被 Carrier 重新導向的既有通話：
   - 若可轉接：導向已授權真人座席（沿用現有 ARI 真人 SIP transfer 路徑）。
   - 若不可轉接（節點已不可連線）：乘客通話中斷，必須透過 `UV-PBX-003-CALLBACK-CONSENT` 既有的回撥同意與派工流程建立回撥工單，不得視為「通話正常結束」。
4. secondary 節點必須先通過 §1 的 `/ready` 檢查（`ariConnected=true`、未在 drain）才能視為已就緒；不得只因為程序啟動就假設其能接新呼叫。
5. 事件結束後複查：原節點 `activeCarrierCalls` 是否確實歸零、是否有任何通話既沒有正常結束也沒有建立回撥（缺口必須手動補建回撥工單）。

**明確邊界**：本程序不做「既有 SIP/RTP session 無縫遷移到 secondary」——架構文件已明述這不可保證；凡是節點失活時仍在進行中的通話，結果只有「人工轉接」或「客戶回撥」兩種，不存在第三種靜默恢復路徑。

## 6. 全域 Kill Switch（重用既有機制）

本任務重用既有的 `voice.admissionStopped` 功能旗標（`apps/api/src/modules/voice-booking/voice-pbx-admission.service.ts`）；本文件不新增第二套開關，避免兩套 kill switch 互相矛盾。

- 啟用後，**所有**節點的新 AI call admission 立即停止（跨 API replica 一致，見 `tests/unit/voice-native-sip-gcp/uv-pbx-004-admission-kill-switch.test.ts`），既有已授權真人或已在進行中的通話不受影響，不因旗標翻轉而被掛斷。
- 與 §4 的單節點 drain 不同：kill switch 是服務層級（全艦隊）即時生效，drain 是單節點排空、允許既有通話自然結束；兩者可同時使用（例如：先全域 kill switch 擋新呼叫，再逐節點 drain 以便滾動更新)。
- 停用/啟用紀錄不得包含通話識別碼或自由文字停用原因進入結構化日誌（見上述測試「does not log call identifiers or the free-form stop reason」）。
- 停用期間的新呼入，依既有安全回撥設計轉真人或建立回撥，不得由 AI 繼續受理建單。

## 7. 備份與回復驗證（Backup / Restore）

| 資產 | 備份機制 | 回復驗證 |
|---|---|---|
| Gateway/Asterisk image | Artifact Registry，部署時 pin digest（不用 `latest` tag） | 回復時以**完全相同 digest** 重新部署，部署後先跑 §1 readiness smoke test 再接受流量 |
| Asterisk/Gateway 設定（pjsip/extensions/ari/rtp/http.conf 等） | 由 `infra/gcp/voice-pbx/templates/*.template` 以版本控制的設定值離線 render 產生，非可變動手改 | 回復時重新 render 相同版本的設定輸入並比對 diff 為空後才套用 |
| 錄音 | GCS private bucket + immutable manifest（見 `apps/voice-media-worker/src/recording/immutable-manifest.ts`） | 以 manifest 內的 checksum/generation 重新讀回並核對 hash，不得只信任檔案存在 |
| 交易/通話狀態 | Cloud SQL（既有 DRTS API 擁有） | 依既有 DRTS API 的 DB 備份/還原程序；Gateway 本身不直連業務表 |
| Secrets（SIP/provider credentials） | Secret Manager，版本化 | 回復時以 Secret Manager 版本號取用，不得寫回 repo/image/log |

回復驗證的最低標準：回復後的節點必須先以 fixture/synthetic 呼叫（非真實 PSTN）通過 `/ready`、`/metrics`、`/drain` 三個端點的預期行為，才可視為可接受真實流量候選；真實 PSTN 驗收另需 `UV-LIVE-001`/`UV-LIVE-002` 授權證據。

## 8. Rollback 程序

1. 確認目前 image digest（`gcloud artifacts docker images list` 或等效指令，由具權限操作人執行；本文件不代為執行雲端變更）。
2. 依 §4 對目前節點執行 drain，等待 `activeCarrierCalls=0`。
3. 以**前一個已知良好的 image digest**（不可用 `latest`）重新部署節點。
4. 部署後先跑 §1 readiness 檢查與 §2 `/metrics` 快照，確認 `ariConnected=true`、`draining=false`、`pendingCarrierWork=false`。
5. 以 fixture/synthetic 呼叫驗證 SIP/RTP/DTMF 與工具授權路徑未隨 rollback 退化（沿用既有 pilot/測試 DID，不得使用真實乘客號碼）。
6. 確認無誤後才解除維護窗口並恢復 Carrier 路由；若 rollback 後仍異常，依 §5 判定為失活節點並走備援路由程序，不得反覆 rollback/roll-forward 造成通話中斷放大。

## 9. 復原演練規格（Recovery Drill Checklist）

供定期（離線、fixture 驅動）演練使用，不得在演練中撥打或接聽真實電話：

- [ ] ARI WebSocket 中斷重連：驗證 `/ready` 於斷線時立即轉 503、重連後恢復 200，既有通話/錄音/ExternalMedia 音訊不中斷（對應 `uv-pbx-004.test.ts`）。
- [ ] Drain 正常完成：`POST /drain` 後新呼入被拒絕並掛斷，既有通話結束後 `pendingCarrierWork` 轉 `false`，`worker.drain()` 回傳 `timedOut: false`。
- [ ] Drain 逾時：模擬錄音/儲存未結清（`hasPendingPersistence` 恆為真），驗證 `timedOut: true` 且僅記錄一次逾時日誌，不重複告警洗版。
- [ ] 全域 kill switch：啟用 `voice.admissionStopped` 後新呼入被拒、既有通話不受影響、停用記錄不含通話識別碼或自由文字原因。
- [ ] 失活節點客戶回撥：模擬節點不可連線情境下既有通話中斷，驗證回撥同意與派工流程（`UV-PBX-003-CALLBACK-CONSENT`）能被觸發且不會被誤判為正常通話結束。
- [ ] 秘密/個資防護：對 `/metrics`、`/health`、`/ready` 回應與其底層日誌做字串掃描，確認不含 ARI 帳密、PBX 主機位址或通話個資。
- [ ] Rollback 乾跑：在非生產環境以舊 image digest 重新部署並跑一輪上列檢查，確認回復路徑可用。

演練結果需記錄實際執行指令、退出碼與對應證據路徑（遵循 `docs/03-runbooks/voice-native-sip-gcp-implementation-plan-20261130.md` §5「每個任務必備交付」的證據分類），不得以文字宣告取代實測輸出。

## 10. 外部條件與禁止事項

- 本文件不授權建立/修改/刪除任何 GCP 資源、Secret、DNS 記錄或 Carrier 路由設定；所有「執行」步驟皆為範本，需另有具名授權與核准證據才能在受控環境操作。
- 本文件不授權撥打、接聽、轉接任何真實電話或使用真實乘客個資；演練與回復驗證僅限 fixture/synthetic 呼叫與既有測試 DID。
- VM 層級限制（見 `AGENTS.md`）：本機（開發/orchestrator 用機）禁止啟動產品開發伺服器、預覽/瀏覽器測試伺服器或 Docker Compose 基礎設施；本文件所有驗證步驟在此機器上僅能以離線 fixture/單元測試方式執行，實機演練需在已授權的 GCP 測試環境進行。
- 真實 PSTN 故障恢復與跨 zone failover 的現場驗收屬 `UV-LIVE-001`/`UV-LIVE-002` 外部條件，本文件的程序是其前置準備，不是替代驗收。
