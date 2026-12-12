# Voice E2E Audio Simulation：實作任務拆解與平行執行計畫

- 日期：2026-12-12（Asia/Taipei）
- 狀態：**Proposed task pack**；需 Supervisor 登錄既有 task board 後才算正式派工。
- 目標規格：[E2E Audio Simulation Harness](../02-architecture/voice-e2e-audio-simulation-harness-20261212.md)
- 驗收依據：[86 案目標驗收](../04-uat/target-voice-customer-service-acceptance.md)、[評測協定](../04-uat/voice-customer-service-evaluation-protocol.md)。
- 相關既有工作：#3813、#3821（PBX package）、#3752（live provider harness）、#3814（offline replay prep）、#3817（PostgreSQL journey/geo probes）、#3820（handoff DB probes）、#3818（caller utterance evidence）。這些成果應先讀取並重用，不重新開發。

## 1. 目標與硬性原則

建立一個測試專用 harness，讓 86 個 VA 案例可在有適用條件時透過真實 SIP/RTP/Asterisk/Worker/Live Provider/DRTS API/DB 驗證。此工作不修改正式客服產品架構，亦不把真 PSTN 設為 D2 前置條件。

- 唯一驗收案例來源仍是 `tests/fixtures/voice-customer-service/cases-86.json`。
- 不複製或另建第二份 86 案案例清單；新增 manifest 只描述 audio assets、SIP profile、scenario adapter 及 evidence refs。
- 不把 expected_tools 注入實際執行；只從真實 provider/worker event 收集 tool trace。
- 不把 synthetic audio 標成 human audio；不把 mock provider 算成 live model pass。
- 不得直接從 Runner 呼叫 Worker class 來冒充 SIP E2E。
- 不得把 Asterisk dialplan Playback 乘客 WAV 誤認成 caller RTP injection。
- 不觸碰營運司機、正式乘客、真實 PSP 或未核准外撥。
- 各任務只寫自己的隔離檔案；Asterisk main config、Worker main、API controller、shared contracts、CI workflow 等共用入口由單一 COMPOSE owner 控制。
- 先做小型技術 spike 再選 SIP UA；不得預設某個工具已存在或功能完全符合。

## 2. 具名任務拆分

以下 ID 是建議的新任務 ID；正式執行前 Supervisor 必須檢查 task board 是否已有同 ID/相同責任，若衝突則依既有 control plane supersede/reuse，不可重複派工。

| 任務 ID | 工作 | 可平行 | 交付物 |
|---|---|---|---|
| `VOICE-E2E-REGISTER-001` | 登錄與既有任務/資源核對 | Bootstrap | 正式 task board entries、owners/reviewers、write scopes、外部授權狀態 |
| `VOICE-E2E-SIP-UA-SPIKE-001` | SIPp/PJSUA/baresip 能力比較及最小 RTP injection/capture spike | REGISTER 後 | 可重跑比較報告、選型、實際 SIP/RTP trace、雙向音訊證據 |
| `VOICE-E2E-CORPUS-001` | 音訊素材格式與 provenance manifest | REGISTER 後 | audio manifest schema、synthetic WAV seed、真人音訊受控儲存流程 |
| `VOICE-E2E-ASTERISK-001` | 隔離 Asterisk runtime 啟動/設定/ARI/Bridge/ExternalMedia smoke | SIP UA SPIKE + REGISTER | 可重現 isolated runtime、health/readiness、channel/bridge trace |
| `VOICE-E2E-RTP-001` | RTP injection/capture、雙向錄音、codec/framing/故障注入 | SIP UA SPIKE + CORPUS | RTP media driver、WAV reconstruction、packet/jitter/loss evidence |
| `VOICE-E2E-SCENARIO-001` | cases-86 adapter、turn scheduler、event wait、call lifecycle | CORPUS + SIP UA SPIKE | 讀既有 86 案、產生 SIP call timeline；不執行 expected tool injection |
| `VOICE-E2E-EVIDENCE-001` | evidence bundle、hash、trace correlation、report schema | REGISTER 後 | per-call immutable manifest、validator、artifact layout |
| `VOICE-E2E-API-DB-001` | 隔離 API/PG/PostGIS seed/readback/dispatch verification | REGISTER 後 | run-scoped fixture/cleanup、正式 DB receipts/readbacks、dispatch verification adapter |
| `VOICE-E2E-LIVE-PROVIDER-001` | 接入 #3752 hosted live provider harness 至 Asterisk/Worker route | ASTERISK + RTP + SCENARIO interfaces | 真 OpenAI/Gemini session、tool trace、provider usage/cost evidence |
| `VOICE-E2E-FAULT-001` | 掛斷、插話、RTP loss、provider/API timeout、worker restart | RTP + SCENARIO + API/DB | 可重複故障劇本及恢復驗證 |
| `VOICE-E2E-CASE-MAP-001` | 86 案 D2/D1/D3 evidence mapping、優先序與 blocker | REGISTER 後 | 每個 VA case 的 audio asset requirement、SIP need、provider、DB、Geo、human evaluator、D3-only distinction |
| `VOICE-E2E-CI-001` | PR offline replay CI + hosted scheduled/manual D2 workflow | EVIDENCE + SCENARIO + API/DB interfaces | no-skip discovery、cost guard、artifact upload、secret redaction |
| `VOICE-E2E-COMPOSE-001` | 統一 harness 啟動入口、環境 profile、worker/API/Asterisk wiring | 上述 leaf contracts/components ready | 唯一測試入口、隔離 profile、readiness、teardown |
| `VOICE-E2E-86-RUN-001` | 在凍結候選執行適用的 86 案 D1/D2，建立逐案 readback | COMPOSE + CI + CASE MAP + 外部授權 | 逐案結果；不得以 D1/D2 代替明列 D3/D4 的案例 |
| `VOICE-E2E-REPORT-001` | 獨立審查、缺陷歸因、回歸與報告 | 86 RUN | 固定 SHA 的結果、失敗分類、修復 task、reviewer signoff |

## 3. 平行作業安排與檔案所有權

### Wave A：可立即平行（REGISTER 完成後）

1. SIP-UA-SPIKE：只新增 `tests/e2e/voice-audio/sip-ua-spike/**` 與 spike report。
2. CORPUS：只新增 `tests/fixtures/voice-audio-e2e/**` 的 schema/合成音訊 manifest；真人音訊只放受控 storage。
3. EVIDENCE：只新增 `tests/e2e/voice-audio/evidence/**`。
4. API-DB：只新增 `tests/e2e/voice-audio/api-db/**`，重用正式 migrations/repositories/services。
5. CASE-MAP：只新增 `tests/e2e/voice-audio/case-map/**`，引用既有 86 VA IDs。
6. 先盤點 #3752/#3814/#3817/#3820/#3818 的可重用介面，禁止另造相同功能。

### Wave B：介面凍結後平行

- ASTERISK：`tests/e2e/voice-audio/asterisk/**`、隔離測試設定；不可修改 production PBX module source。
- RTP：`tests/e2e/voice-audio/rtp/**`；只依 spike 確認的 UA driver contract。
- SCENARIO：`tests/e2e/voice-audio/scenario/**`；只讀 cases-86.json，不碰共用 fixture。
- LIVE-PROVIDER：`tests/e2e/voice-audio/provider/**`；重用 #3752，不碰 provider production adapter。
- FAULT：`tests/e2e/voice-audio/faults/**`；使用明確 fault profile，不改正式服務。
- CI：`tests/e2e/voice-audio/ci/**` 與專用 workflow proposal；真正修改共用 `.github/workflows/ci-integ.yml` 由 COMPOSE 協調。

### Wave C：整合與執行

- COMPOSE 是唯一可修改測試入口、環境 profile、Worker/API/Asterisk composition 的 writer。
- CI 只有在所有 artifact/schema/interface ready 後才接入。
- 86-RUN 綁定一個凍結候選 SHA、DB schema、image digest、provider/model/profile、fixture/audio manifest 版本。
- REPORT 獨立審查，不修改被驗證候選。

寫入範圍重疊時必須由 Supervisor 重排任務，不能靠 agent 自行解決衝突或各自新增 alias。

## 4. 建議優先順序

### P0：先讓音訊真正走過 Asterisk

1. SIP UA spike：選出能雙向媒體、動態插話與 RTP capture 的 UA。
2. Asterisk isolated runtime：啟動 #3821 package，證明 module load、PJSIP endpoint、ARI、Stasis、Bridge、ExternalMedia 正常。
3. RTP WAV injection/capture：證明 caller WAV 真正由 RTP 進入 Asterisk，AI 回音訊由 RTP 回到 UA。
4. 正式 Worker main composition：使用當前 dev 的正式 `main()`，不能 test-only composition。
5. 首個 live-provider smoke：一通不做交易的對話，驗證音訊雙向與工具回路。

### P1：接完整業務旅程

6. 先跑簡單即時叫車，驗證 confirmation、booking receipt、dispatch job、driver task、assistant audio。
7. 再跑預約、查詢、修改、取消、多單。
8. 再跑 RAG、客訴、遺失物、退款送審、回撥。
9. 最後跑 handoff_wait、agent SIP endpoint answer、雙向 bridge、media ACK、call teardown/recovery。

### P2：混語、地點與故障矩陣

10. 國語/台語/同句混語/跨輪切換，先 synthetic audio 做管線驗證，再使用有授權真人音訊做 D2 語言評測。
11. 交叉路口、POI 旁/對面/巷口/入口、乘客更正；真 Geo provider + 真場域資料 + 產品接送資格。
12. RTP loss/jitter、barge-in、provider disconnect、API timeout、worker restart、掛斷後 reconciliation。

### P3：完整 86 案與發布

13. 對 86 VA IDs 執行 D1/D2；每案按自身要求保留 D3/D4 blocker，不得為了 86/86 強迫全部用同一證據層。
14. 修正所有 P0/P1 fail，重凍結候選。
15. 完成獨立 reviewer、成本對帳、回復演練及 release signoff。

## 5. 完成判準

- `SIP-UA-SPIKE`：實際 SIP dialog + caller RTP injection + assistant RTP capture；具 PCAP/trace 與 WAV hash。
- `ASTERISK`：固定 Asterisk package 啟動，正式 module load、PJSIP endpoint、ARI/Stasis/Bridge/ExternalMedia 成功；cleanup 後無 orphan channel/bridge。
- `RTP`：雙向音訊可重建、codec/sample rate/timestamp 正確，barge-in 能停止舊播放，packet metrics 可讀。
- `SCENARIO`：讀取既有 86 cases；每步由實際音訊與事件驅動；expected_tools 只做事後比較。
- `LIVE-PROVIDER`：至少一個真 provider 由正式 worker route 建立 session、收發 audio、執行工具並回送結果；provider/model/usage 有實際證據。
- `API-DB`：真 PostgreSQL/PostGIS、正式 migrations/repositories/domain services，readback receipt/dispatch task；run-scoped isolation/cleanup。
- `HANDOFF`：agent SIP endpoint 真正接聽，PBX 雙向音訊、媒體 ACK、lease/owner 更新；無 agent 時不得宣稱 human connected。
- `LANGGEO`：語音管線與語言評測分開；真實地理候選及停靠資格有來源；真人語料有 consent/provenance。
- `CI`：PR CI 執行 no-server deterministic audio/RTP tests；D2 hosted workflow 具 cost ceiling、no-skip、artifact upload；D3 不在一般 PR CI。
- `REPORT`：每案 SHA、實際證據層級、pass/fail/blocked/not_run、artifact、reviewer；所有失敗有 owner/task。

## 6. 風險與禁止事項

1. 不可用 Asterisk dialplan Playback 冒充 caller RTP injection。
2. 不可用 mock/fixture provider 冒充 live LLM。
3. 不可只驗 API JSON 或 transcript 而不驗 assistant RTP output。
4. 不可把 86 案所有案例都強制要求 PSTN；依 case 的 D1/D2/D3/D4 證據要求執行。
5. 不可把 synthetic TTS audio 當真人語音評測。
6. 不可把 agent simulator 接通寫成真人客服品質通過。
7. 不可讓測試觸及正式乘客、正式司機、正式 PSP 或未核准外撥。
8. 不可為了 CI 綠燈排除失敗案例或降低 evidence level。
9. 不可讓新 harness 成為第二套 production voice entrypoint；它只能作為測試控制面。
10. 所有正式產品缺陷回到原 VCS owner/task；harness 缺陷由本任務群修正。

## 7. 登錄要求

本文件的任務 ID 是建議規格，**尚未代表正式 task board 已建立任務**。Supervisor 必須：
- 讀取目前 active task board 與 #3502/#3752/#3814/#3817/#3818/#3820/#3821 等任務狀態。
- 對已完成/進行中的成果建立 reuse mapping，不重複派工。
- 原子登錄無衝突任務、owner/reviewer、depends_on、write_scopes、acceptance keys。
- 確認每個 owner/reviewer 不違反現有角色/配額。
- 若新任務 ID 已存在，沿用或 supersede 原任務，不建立重複任務。
- task board 登錄前，不得宣稱 agent 已派出或開始執行。
