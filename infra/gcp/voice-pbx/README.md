# DRTS Voice PBX pilot — Asterisk / GCE IaC (offline validation only)

- 架構依據：[UV-ADR-20261130-001](../../../docs/02-architecture/voice-native-sip-gcp-architecture-20261130.md)
- 部署程序依據：[voice-sip-trunk-gcp-provisioning-runbook-20261130.md](../../../docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md)
- 狀態：Planning / 未執行。本目錄的程式碼與範本僅做**離線設定渲染與 fail-closed 靜態驗證**；不會呼叫
  `gcloud`、Terraform 或任何 API，也不會建立、修改或覆寫任何真實 GCP 或電信商資源。

## 內容

- `templates/*.template` — Asterisk（`pjsip.conf` / `extensions.conf` / `ari.conf` / `http.conf` /
  `rtp.conf`）與 GCE 資源計畫（instance / firewall / service account / Secret Manager / reserved IP
  與 DNS）範本，以及 Asterisk 版本/模組 pin 清單與媒體（codec/ptime/DTMF）契約範本，使用
  `{{TOKEN}}` 占位符。所有 CIDR、IP、project id 範例值皆取自 RFC 5737／RFC 3849 文件保留區段或明確
  標記為合成值，不代表任何已核准的真實電信商或 GCP 資源。
- `lib/types.ts` — 試點設定的型別定義，包含 TLS 憑證/金鑰/信任鏈設定、carrier 專屬 registrar URI、
  ptime、以及 GCE VPC/subnetwork/DNS 欄位。
- `lib/constants.ts` — 允許的 codec／ptime／DTMF、服務帳號角色允許清單（allowlist，非僅黑名單）、
  RFC1918 私有網段定義、IAP 管理網段、Secret Manager 參照格式、Asterisk 版本/模組 pin 等
  fail-closed 門檻值。
- `lib/validate.ts` — 在渲染前驗證設定；任何空值、萬用或零長度前綴 CIDR（例如 `0.0.0.0/0` 或
  `203.0.113.1/0`）、admin CIDR 未完整落在單一 RFC1918 區段內、公開 ARI/WebSocket bind address、
  不在允許清單的 codec/ptime/DTMF、非 Secret Manager 參照的秘密欄位、不在允許清單的服務帳號角色、
  register 模式缺少 registrar URI 或 registrar URI 指向本機位址、TLS 傳輸缺少憑證/金鑰/信任鏈設定
  等情況，回傳非空的錯誤清單並阻擋渲染（fail closed）。
- `lib/render.ts` — 純字串樣板替換；只有在驗證通過後才會被呼叫。
- `lib/index.ts` — `renderVoicePbxPilot(config)` 協調驗證與渲染，回傳
  `{ ok: true, files }` 或 `{ ok: false, errors }`。
- `fixtures/` — 合成的正向試點設定與各類負向（fail-closed）設定，供
  `tests/unit/voice-native-sip-gcp/uv-pbx-001.test.ts` 使用。
- `lib/paired-recording-producer.ts` / `lib/paired-recording-contract.ts` —
  UV-REC-002-PBX-PAIRED-SOURCE：`DRTS_PAIRED_RECORDING()` provider 的離線
  TypeScript 參考模型（同腿雙向 capture 的 sample cursor／digest／consent／
  gap／retransmit 狀態機），以及 SHA-pinned 重現的 worker 端 wire contract
  （對應 sibling branch commit `16f368d055c1eb1ce9493106c78a892e26313ceb`
  的 apps/voice-media-worker 錄音模組；該 commit 尚未合併，其路徑在本樹
  不存在，故以此處重現取代直接 import，避免文件引用一個目前樹中不存在的
  路徑）。驗證見
  `tests/unit/voice-native-sip-gcp/uv-rec-002-pbx-paired-source.test.ts`。
- `asterisk-modules/` — 上述參考模型 1:1 移植成的真實可安裝 Asterisk C
  module 原始碼（`func_drts_paired_recording.c` / `format_drts_paired.c`）
  與固定 22.12.0 官方 tar／SHA-256、含上下文 pilot patch 及來源完整性檢查。
  已用既有 sysroot 離線編譯關鍵 upstream 對象與兩個自製 `.so`，並執行原生 C fixture；
  未安裝、載入、啟動或部署。PJSIP／其餘必要模組目前為來源核對證據；完整 image 與
  live SIP/RTP/ARI 驗收仍待授權環境。重跑步驟、證據與回退見
  [asterisk-modules/README.md](asterisk-modules/README.md)。

## Asterisk 節點身分

核准部署時，先確認各 PBX 的 Asterisk Entity ID 彼此獨立，依
[runbook §4](../../../docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md#4-asterisk-安裝與設定)
把 `renderVoicePbxPilot` 產生的 `asterisk-node-options.conf` 安裝在受控的**絕對**目錄，
於主設定 `asterisk.conf` 生效的 `[options]` 區段內（在下一個 category 之前）加入
`#include /絕對/受控/目錄/asterisk-node-options.conf`。不可改用同目錄的相對路徑：
即使用 `asterisk -C /非預設/目錄/asterisk.conf`，Asterisk 22.12.0 仍可能按預設設定
目錄解析 include，使整個主設定載入失敗。include 檔含 `[options](+)`，把
`systemname` 加入既有 options；不得去掉 include 或用空名稱繞過。節點名稱由 GCE
專案、zone 與 instance 名稱產生。啟動前確認檔案及非空名稱、Entity ID，啟動後
以該節點私人 ARI `/asterisk/info` 確認 `config.name` 與 `system.entity_id`；任何缺失
都停止切流，不以預設目錄或其他 PBX 的回覆代替。

Worker 要確認重啟前後的 Entity ID 與節點名稱相同、新啟動時間晚於原通道建立時間，
還要從此次啟動的 ARI 確認原通道已消失，才會關閉原通話與派工。

## 來電號碼的部署順序

模組清單含 `res_pjsip_caller_id.so`。換用以這份清單建置的 PBX 套件後，來電號碼會傳到 Worker 與 API。
API 收到號碼就要加密保存聯絡人，因此須依序執行：

1. 先為 API 設定 `VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION` 與 `VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY`，
   後者是 32 bytes 金鑰的標準 base64。兩者缺一，或金鑰格式不符，都視為未設定。
2. 確認新版 API 已帶著這兩項設定接收流量。
3. 最後才換用新的 PBX 套件。

順序顛倒時，凡是帶有來電號碼的通話，Worker 讀取通話（`GET /api/callcenter/voice/sessions/{id}`）都會得到
503 `VOICE_CONTACT_REVISION_ENCRYPTION_UNCONFIGURED`。語音供應商收不到來電音訊，也無法轉接真人，通話等於中斷。
這在隔離容器以新套件實測過，見 [Asterisk README](../../../tests/e2e/voice-audio/asterisk/README.md#the-callers-number)。退回時只換回舊套件，
金鑰要保留，否則已加密的資料無法讀取。

`deploy-dev.yml` 目前沒有設定這兩項。共用 dev 的 API 執行時是否已有金鑰，尚未查證。

號碼取自 INVITE 的 `From`。範本沒有開啟 `trust_id_inbound`，所以不採用 `P-Asserted-Identity` 與
`Remote-Party-ID`。範本也沒有開啟 `send_pai` 或 `send_rpid`，因此這個模組不會在撥出的 INVITE 加上這兩個標頭。

撥給席位的 INVITE 則會改變：`From` 由匿名變成乘客號碼，與 `send_pai`、`send_rpid` 無關。Worker 撥席位時帶入來電通道，
PBX 把來電身分複製到席位通道，再寫進 `From`。換用新套件後，乘客號碼會出現在席位端的 SIP 信令與封包。
實測結果與原始碼位置見 [SIP UA preflight README](../../../tests/e2e/voice-audio/sip-ua-preflight/README.md#模組清單更新為-45-個)。

以下由原始碼推論，尚未實測：席位端點若經外部線路，對方收到的 `From` 也是乘客號碼，除非該端點設了 `from_user`
（Asterisk 22.12.0 `res/res_pjsip_session.c:1759–1763`）。範本的 `carrier-trunk` 沒有設定 `from_user`。

## 秘密處理

所有範本中的密碼欄位渲染為固定字面字串 `${SECRET:<key>}`（例如 `${SECRET:ariPassword}`），
代表「部署自動化於佈署當下從 Secret Manager 讀取並就地替換，絕不落地於版本庫」。設定物件中
對應的欄位必須是符合 `projects/<project>/secrets/<name>/versions/<latest|N>` 格式的 Secret
Manager 參照；驗證器會拒絕任何看起來像明文密碼或空值的輸入。

## 試點 sizing 假設（非容量承諾）

Ubuntu 24.04 LTS、一般用途機型、30–50 GB balanced persistent disk、固定 regional external IP、
單 zone 僅供測試 DID／受控 pilot、不需 GPU（`gpuCount` 必須為 0）。實際容量須由真實並發通話、
RTP packet rate 與供應商速率限制壓測決定，本目錄不代表容量承諾。

## 如何使用

這些範本與驗證器提供給未來的授權部署步驟（參見 provisioning runbook §5）渲染用；本任務不執行
`gcloud` 建置步驟，也不產生真實憑證或連線到電信商/GCP。
