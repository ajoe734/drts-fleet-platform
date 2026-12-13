# DRTS 原生語音 / SIP / GCP 架構審查紀錄

- Review ID：UV-REVIEW-20261130-001
- 日期：2026-11-30
- 審查基線：dev @ 99cbd71fd0f74755993d2138b49846de9f4543d7
- 對象：本波原生語音、Asterisk/SIP trunk、GCP、Passenger RAG 設計文件
- 結論：**Conditional pass for design direction; not approved for production provisioning or task-board activation.**

## 1. 審查結論

可接受的目標方向為 native speech-to-speech primary、DRTS 後端保有業務真值、Passenger RAG 僅提供核准政策知識。GCE/Asterisk 作為自有 PBX 的營運目標拓樸合理，但 Provider-direct SIP 仍應保留為隔離 PoC 對照；在 carrier handoff 與真實音訊驗收前，不宣稱 PBX 是唯一可行方案。

本次文件不得被解讀為已完成 GCP provisioning、SIP trunk 開通、live provider adapter、GCS 錄音或正式建單。

## 2. 必須保留的架構約束

1. 原生語音模型只負責語音理解、自然回應與提出工具請求；不能直接寫資料庫或決定交易結果。
2. 地址、服務資格、價格、訂單、派遣、ETA 都由 DRTS 權威服務提供。
3. Passenger RAG 與 Platform Admin Assistant corpus 隔離；只檢索核准、有效、scope 匹配的乘客服務資料。
4. RAG 不回答即時車況、個人訂單、費用計算或派遣結果。
5. 建單需有明確乘客確認，確認 token 綁定 draft version；更正/插話使舊確認失效。
6. generated/sent/played/recorded 分開記錄；PBX playback marker 不等於乘客理解或同意。
7. 真人接手需實際 SIP leg 接通後才移交控制權。
8. 正常叫車不增加逐單真人批准；真人只處理例外。
9. SIP/RTP 僅允許 carrier 公布來源網段；ARI/AMI/admin 不公開；所有 secrets 存 Secret Manager。
10. Fixture、mock、sandbox、live PSTN、pilot 證據分開。

## 3. 必須在實作前釐清

| 項目 | 審查要求 |
|---|---|
| Carrier handoff | 書面確認 DID、SIP peer、IP-auth/REGISTER、TLS/SRTP、signalling/media CIDR、codec、ptime、DTMF、並發、CPS、transfer、secondary route |
| GCP region | 唯讀盤點現有 API/Cloud SQL region；依工具 RTT、錄音位置及資料政策共同決定，不先假設 asia-east1 最佳 |
| PBX sizing | 2 vCPU/8 GiB 僅試點假設；以真實並發、transcoding、錄音、RTP packet rate 壓測 |
| Asterisk release | pin 受維護 patch release；驗證 chan_websocket/ARI ExternalMedia 實際模組與版本，不把單一版本號當永遠最新 |
| GCS evidence | 實作 GCS adapter、generation precondition、hash、retention、segment sealing/readback；S3 adapter 不算 GCS 完成 |
| Provider | OpenAI Realtime fixture 不算 live adapter；需真實 session/audio/tool/cancel/truncate/usage/error evidence |
| Task IDs | UV-PBX-001、UV-RAG-001 目前是提案名稱，正式註冊前先做全 board ID conflict check |

## 4. CI / Git 程序審查

原 PR #3500 的 CI 曾有 Commit trailers job failure：四個提交都缺少 repo 要求的 `<TASK-ID>: <summary>` subject 及 `Task-ID`、`LLM-Agent`、`Reviewer` trailers。重建提交時必須遵守 `docs/ops/branch-strategy.md`，不可略過檢查。

## 5. 正式任務登錄限制

既有 `tools/task-dispatch/dispatch-unattended-voice-booking-20260906.py` 是原 UV-EXEC-001..032 wave 的專用 dispatcher，驗證固定 FR/AC coverage；不可把新 PBX/RAG task 直接塞進原 wave 並假裝符合其 coverage contract。

正式登錄應建立獨立 manifest/dispatcher，先驗證：
- ID 未存在於 active 或 archived task board；
- 所有依賴均存在且無 cycle；
- owner/reviewer lane 合規且跨 family；
- acceptance/test commands/artifacts 完整；
- external gates 明確 blocked，不讓缺少 Carrier/GCP/provider credentials 阻擋 repo-only 工作；
- source commit 已合併 dev，dispatcher 在 canonical status root 原子 materialize；
- materialize 後回讀並驗證 task spec hash/source commit。

此執行環境可讀寫 GitHub，但未取得 dev VM 的 canonical `ai-status.json`/task-board runtime 操作通道。因此此文件合併前後都不能聲稱已完成 canonical task-board materialization。

## 6. Go / No-go

- **Go**：繼續文件審查、repo-only adapter/contract/fixture/RAG schema/IaC code preparation。
- **No-go**：GCP 資源建立、電話採購/開通、provider billing、live PSTN、production booking，直到各自獲得授權與驗收證據。
