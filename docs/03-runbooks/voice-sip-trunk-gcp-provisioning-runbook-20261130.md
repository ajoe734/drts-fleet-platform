# DRTS SIP Trunk 與 GCP Asterisk PBX 部署 Runbook

- 文件代號：UV-RUN-20261130-002
- 狀態：Planning / 未執行
- 架構依據：[UV-ADR-20261130-001](../02-architecture/voice-native-sip-gcp-architecture-20261130.md)
- 本文件不含真實電話號碼、IP、帳密或秘密值；步驟需有部署授權才執行。

## 1. 向電信商取得 SIP handoff specification

在開防火牆前，取得書面資料：

| 項目 | 必須確認 |
|---|---|
| DID | 測試/正式號碼、被叫號碼格式、CLI/ANI |
| SIP peer | FQDN/IP、UDP/TCP/TLS、port、REGISTER 或 IP-auth |
| Authentication | digest 帳密（如 REGISTER）、來源 IP allowlist |
| Media | RTP/SRTP、Carrier media CIDR、UDP port range |
| Codec | PCMU/PCMA、ptime、SDP 協商規則 |
| NAT/SBC | SBC、NAT traversal、symmetric RTP、keepalive/OPTIONS |
| DTMF | RFC4733 telephone-event 或 SIP INFO |
| Capacity | concurrent channels、CPS、超量行為 |
| Transfer | SIP REFER、re-INVITE、PSTN transfer 限制 |
| Resilience | secondary destination、故障切換、維護通知 |
| Billing | 月租、通道費、通話費、設定費、最低合約 |

若 Carrier 交付私網、IP-VPN 或專線，須重新設計 VPC/Cloud VPN/Interconnect 路徑，不可套用 public SIP 範本。不得僅因電信商口頭說「有 SIP」就開放全網埠。

## 2. GCP 資源規劃

| 資源 | 建議名稱 | 說明 |
|---|---|---|
| GCE VM | drts-voice-pbx-test-01 | Asterisk + Gateway 試點 |
| Static IP | drts-voice-pbx-test-ip | Carrier SIP destination |
| DNS | voice-test.<owned-domain> | 指向保留 IP |
| Service Account | drts-voice-gateway | 最小權限 API/GCS |
| Artifact Registry | drts-voice | Gateway image |
| GCS bucket | drts-voice-recordings-test | 私有測試錄音 |
| Secret Manager | drts-voice-sip-* / drts-voice-provider-* | 環境獨立 secrets |

命名是建議值，建立前必須檢查既有資源，禁止覆蓋同名資源。

### 2.1 試點 sizing（假設，非容量承諾）

- Ubuntu 24.04 LTS。
- 一般用途 E2/N2，起始 2 vCPU / 8 GiB RAM。
- 30–50 GB balanced persistent disk；錄音不長期留在 boot disk。
- 固定 regional external IP。
- 單 zone 僅供測試 DID/受控 pilot；正式 HA 至少跨兩 zone。
- 不需 GPU。

容量須用真實 concurrent calls、transcoding、recording、RTP packet rate、CPU、memory、network 與 provider rate limit 壓測決定。

## 3. 防火牆原則

下表是依 Carrier 規格調整的 protocol，不是對全網開放：

| Direction | Port/protocol | Source | 用途 |
|---|---|---|---|
| Ingress | SIP TLS TCP 5061（或 Carrier 指定） | Carrier signalling CIDR | SIP |
| Ingress | SIP UDP/TCP 5060（僅必要時） | Carrier signalling CIDR | 未支援 TLS 時的例外 |
| Ingress | UDP RTP range（例：20000–20999） | Carrier media CIDR | RTP/SRTP |
| Local only | ARI endpoint | localhost/private | PBX control |
| Local only | chan_websocket | localhost/private | PBX↔Gateway media |
| Egress | TCP 443 | Provider/API/GCP endpoints | API/模型/GCS |
| Admin | IAP/OS Login | 授權管理來源 | SSH |

RTP range 必須與 Asterisk rtp.conf 及 Carrier media range 一致。AMI/ARI/SSH/Gateway admin 不可暴露公網。

## 4. Asterisk 安裝與設定

選用 Asterisk 22 受維護 patch release，部署時 pin package/repository 版本；不要把特定 patch number 寫死成永遠最新。安裝前確認實際 build 含所需模組：

- res_pjsip / chan_pjsip
- res_ari / res_ari_channels / res_ari_bridges
- chan_websocket 與 websocket media support
- app_stasis
- res_rtp_asterisk
- app_mixmonitor（若採 Asterisk 錄音）
- ulaw/alaw codec（依 Carrier 協商）

PJSIP endpoint/transport 要依 handoff spec 設定 external signalling/media address、local_net、symmetric RTP、force_rport、rewrite_contact 等 NAT 行為。需要錄音/AI 媒體的 call path 設 `direct_media=no`，避免媒體繞過 PBX。REGISTER 或 IP-auth 擇一依 Carrier 規格設定。

入話送入 `Stasis(drts-voice)`。ARI Controller 建立 bridge 與 ExternalMedia channel；Gateway 經 Asterisk WebSocket media transport 雙向收送音訊。ARI control 與 media websocket 僅限本機/private network。每通綁定 PBX uniqueid/linkedid、DRTS callId、provider sessionId，重複事件不得重建交易。

SIP dialplan、PJSIP endpoint、SDP、codec、SRTP profile 不可直接使用未經 Carrier 驗證的範例設定。

## 5. GCP 建置順序（須另有授權）

1. 確認 project、region、billing、VPC/subnet、organization policy。
2. 唯讀檢查既有 VM/IP/firewall，避免覆蓋資源。
3. 建立 static external IP。
4. 建立專用 service account，最小權限，不使用預設 Editor。
5. 建立 Secret Manager secret；由授權管理者安全輸入 SIP/provider credentials。
6. 建立 Ubuntu VM，啟用 OS Login、Shielded VM、安全更新策略。
7. 建立 Carrier CIDR allowlist firewall。
8. 安裝 Asterisk，設定 PJSIP、ARI、dialplan、RTP range、systemd hardening。
9. 部署 DRTS Voice Gateway container；systemd/Docker Compose 管理 restart/health/drain。
10. 設 DNS，與 Carrier 設定 SIP destination/peer。
11. 用 test DID 驗證 INVITE/200 OK/ACK/BYE、雙向 RTP、DTMF、掛斷、OPTIONS qualify。
12. 接 native provider，驗證真實 session、音訊回送、barge-in、cancel/truncate。
13. 接 DRTS API workload identity；驗證 call/line scope。
14. 接 GCS 錄音與 manifest finalize。
15. 驗證真人 SIP transfer、busy/no-answer、provider outage、PBX restart 與 callback。

## 6. 身分、秘密與 API

- Gateway service account 只授予指定 API 與 bucket 的必要權限。
- 透過 metadata server/workload identity 取得短效 token；不得把 service account JSON key 放 image/repo。
- 若 Cloud Run API 要求 IAM auth，Gateway 取得 audience 指向 API service URL 的 Google ID token；API 仍需驗證 call capability/line scope。
- SIP digest password、provider API key、TLS private key 存 Secret Manager。
- 不在 env dump、systemd unit、Docker image、shell history、Asterisk verbose log 印秘密。
- Provider outbound 使用 TLS 並驗證憑證。

## 7. 錄音與 GCS

錄音告知、同意、保存期間、刪除及法律保留先由法務/個資政策核准。測試與正式 bucket 分開；private bucket、uniform bucket-level access、public access prevention、audit logging、retention policy。

雙向錄音應標明方向、時間基準、codec、callId、segment sequence。建單前 proof segment 必須封口、上傳、讀回 generation/version 並驗 hash，才可產生 confirmation evidence。整通錄音於掛斷後 finalize。現有 S3 adapter 不等於 GCS 已接通；必須新增 GCS adapter 並驗 generation precondition、讀回與錯誤恢復。

## 8. 監控、drain 與故障

監控 SIP response、OPTIONS/registration、RTP loss/jitter、one-way audio、codec mismatch、active channels、ARI/WebSocket disconnect、provider first-audio/tool latency、barge-in stop latency、tool authorization deny、duplicate receipt、handoff failure、recording finalize/hash failure。

部署先停止新通話進入該節點，等待 active calls 結束；超時依政策轉人工或建立 callback，不可直接丟棄通話。單節點故障時 Carrier 將新來電導至備援；既有 SIP/RTP session 不保證遷移，須明訂掛斷/回撥補救。命令結果未知時先查 receipt，不可盲目重送。

## 9. 外部驗收 Gate

| Gate | 證據 | 未通過 |
|---|---|---|
| Carrier connectivity | 成功 INVITE/ACK/BYE、CDR | 不接 live callers |
| Media | 雙向 RTP/SRTP、codec、DTMF | 不開 AI |
| Native voice | 真實 provider session、插話與取消 | 保持 fixture |
| Business tools | scope、資格、draft、confirmation、receipt | 不開建單 |
| Evidence | 錄音片段、hash/generation、manifest | 不接受無證據訂單 |
| Handoff | 真正 SIP transfer 成功/失敗路徑 | 僅安全回撥 |
| Resilience | provider/PBX/network failure、recovery | 不進 pilot |
| Capacity | 真實並發壓測與成本 | 限制通道數 |

## 10. 待填資料（不填秘密）

- GCP project / region / zone：
- VPC / subnet：
- Carrier / test DID：
- SIP peer FQDN/IP：
- Signalling CIDR / media CIDR：
- Signalling transport / port：
- RTP port range：
- Codec / ptime / SRTP profile：
- Auth mode（IP-auth / REGISTER）：
- Concurrent channels / CPS：
- Transfer target / SIP URI：
- Secondary destination：
- Recording policy approval reference：
