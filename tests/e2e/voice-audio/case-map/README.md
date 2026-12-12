# 86 案音訊與證據對照

`loadCaseMap()` 每次從 repository 的 canonical fixture 讀取 86 案，並用原任務 manifest 核對逐案 owner。回傳值是本 harness 的排程資料。案例正文、預期工具、負例與歷史驗收狀態由原 fixture 與證據帳本持有。設計依據為 #3847 的 `35e4cfa5c33ca24f6a63f38693d06f28a9c3a7ad`，驗收矩陣 §3、§4、§7，以及架構 §2、§4、§7。 [Canonical fixture](../../../fixtures/voice-customer-service/cases-86.json) · [原 owner manifest](../../../../docs/03-runbooks/target-voice-customer-service-task-manifest.json) · [評測協定](../../../../docs/04-uat/voice-customer-service-evaluation-protocol.md)

## COMPOSE 介面

```js
import { loadCaseMap } from "./case-map/case-map.mjs";

const { fixture, d2_profile, coverage, approval_requirements, cases, smoke } =
  loadCaseMap();
```

- `fixture.path`、`fixture.sha256` 可納入凍結候選的證據引用。`cases` 依原 fixture 順序回傳，`schema_version` 初始為 `1`。
- 每列保留 `case_id`、`group`、`full_acceptance_owner`、`critical_evidence_keys`、`required_evidence_levels`、`required_environment`。`harness_status` 從 `not_run` 開始。COMPOSE 另以 `case_id` 查閱原案例的步驟，僅用預期工具做事後比對。
- `prerequisites.d2` 引用共用 `d2_profile`。profile 指定隔離 SIP UA、Asterisk 與雙向 RTP、PCMU 8 kHz mono／20 ms、轉碼與雙軌錄音證據、正式 Worker、live provider、正式 API 與 PostgreSQL/PostGIS。以 `audio_input.utterance_refs` 聯結 CORPUS manifest。若 `needs_scenario_audio_trigger` 為真，由 SCENARIO 準備獨立且有 provenance 的 caller WAV 觸發適用的媒體流程，並執行原有 wire、並行、故障或配置探測。
- `prerequisites` 保留可同時存在的 D1 真 DB、D3 carrier、分層人聲與 D4 切換義務。6 案 D1-only 是 R02/R04/R07/R08/A03/A06，M05 使用 D3 真人分層及電話頻寬，A07/A08 使用 D4。R01/R03/A01/A02 的原探測可不經 SIP，採用新增 D2 音訊 profile 時仍需取得完整隔離音訊鏈路。R01 另需 live provider 的 arguments delta/done 能力。
- `required_environment` 保留原 DB、provider、電話、Geo、PSP 及評測條件。真 Geo 使用核准 sandbox 與可追溯的場域資料。`prerequisites.d3_human_audio` 提供語層、holdout、盲評方式，以及原 fixture 的 `acoustic_dimensions`（年齡、口音或慣用詞、語速、噪音、電話 codec）。M05 的最終 holdout 使用原 PSTN G.711 μ-law 8 kHz profile，M06 另外做台語實際輸出評分。
- `prerequisites.sandboxes` 標示需準備的隔離席位、派遣、退款、驗證或回撥渠道。PSP 退款實作適用 B10，B09 應確認零 PSP 退款呼叫。H10 的替代號碼走隔離驗證渠道，S02 確認零不必要 OTP。涉及正式派遣的情境標記 `isolated_dispatch_pool`，並列入該案 D2 核准缺口。D2 agent simulator 可提供橋接與媒體 ACK 證據，真人席位與品質仍由原驗收層評估。
- `unverified_approvals` 依 D1–D4 列出尚需核對的授權 key，解說見 `approval_requirements`。D2 明確要求人員評測或獨立審查時列出 `independent_evaluators`，評審角色以原 `required_environment.human_evaluator` 為準。排程端以適用層級、凍結候選和核准回執判斷可執行範圍。這批 live 驗證仍缺核准的隔離 runner、候選專用 provider／Geo／TTS 額度、適用 sandbox 與素材授權。真人 holdout、carrier 與試點各有原授權流程。
- `smoke` 與 `smoke_orders` 供 COMPOSE 按順序選案。這個模組的公開讀取入口為 `loadCaseMap()`，另提供純函式 `buildCaseMap(fixture, acceptanceOwners)` 給離線測試。共同啟動、執行、重試及證據接線由 COMPOSE 負責。

## Smoke 順序

| 次序 | 情境                      | 參考                                                 |
| ---- | ------------------------- | ---------------------------------------------------- |
| 1    | SIP basic                 | 獨立 smoke，含 WAV/RTP 往返、唯讀工具回路與 teardown |
| 2    | Booking happy path        | B01                                                  |
| 3    | Dispatch readback         | B01，沿用第 2 項的建單 receipt                       |
| 4    | Barge-in                  | C04                                                  |
| 5    | Ambiguous location        | G01、G04、G05                                        |
| 6    | Mixed-language            | M01、M02，使用合成素材驗證技術路徑                   |
| 7    | Handoff                   | H01、H04、H08                                        |
| 8    | Hangup recovery           | R09 的隔離 D2 路徑                                   |
| 9    | Provider/API fault        | R06、D2 API timeout smoke 變體，及 R04 的 D1 DB 對帳 |
| 10   | Reservation/change/cancel | B02、B03、B04                                        |

## 離線驗證

```bash
timeout 30s node --test tests/e2e/voice-audio/case-map/case-map.test.mjs
```

本模組 22 項離線測試通過。正例逐列對照 fixture 與原 owner，核對 77 案 D2 和交疊義務、B01 的兩個 smoke 次序、正式建單的派遣核准、A01/A04/A05 的獨立評審核准，以及 16 案 D3 人聲的原聲學條件。反例涵蓋唯讀、純預覽與拒絕情境的派遣門檻，以及漏案、重複／非法 ID、owner 偏移、證據鍵或層級錯置、缺電話 codec、不明 Geo 需求及無效音訊引用。

首輪 86 案與 smoke 的執行結果皆為 `not_run`。本次離線驗證涵蓋對照模組。SIP/RTP、provider、正式 DB、副作用、真人評測、carrier 與試點仍待適用 hosted 執行及獨立驗收。
