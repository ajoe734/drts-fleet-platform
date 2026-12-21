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
- `prerequisites.sandboxes` 彙整各層所需的隔離席位、派遣、退款、驗證或回撥渠道。依執行層的 `unverified_approvals` 選用前置條件。PSP 退款實作適用 B10，B09 應確認零 PSP 退款呼叫。H10 的替代號碼走隔離驗證渠道，S02 確認零不必要 OTP。D2 agent simulator 可提供橋接與媒體 ACK 證據，真人席位與品質仍由原驗收層評估。
- R02、R04、R07 的 D1 真 DB 路徑使用 `prerequisites.d1_dispatch_outbox` 與 `isolated_dispatch_outbox_only` 核准。以專用且已套 migration 的 PostgreSQL/PostGIS 直接執行 command runner，保持派遣、通知與稽核發布消費者停用。收集交易與 outbox 讀回證據後，在消費者恢復前清理本 run 的建單與 outbox，並確認無待消費工作。若無法維持此隔離，這個 D1 profile 不可執行。
- 使用完整派遣流程的建單、改派、取消或 outbox 消費子案，在執行前須有 `isolated_dispatch_pool` 核准，涵蓋隔離測試司機／車輛、通知及清理。對照在適用的 D1 真 DB、D2 和 D3 列出這個核准，包括 M05 final holdout 的正式建單子案。M05 的電話 codec、獨立盲評與全體樣本分母仍依原要求。唯讀、純預覽與拒絕子案依本身的前置條件排程。
- `unverified_approvals` 依 D1–D4 列出尚需核對的授權 key，解說見 `approval_requirements`。D2 與 D3 明確要求人員評測或獨立審查時列出 `independent_evaluators`，評審角色以原 `required_environment.human_evaluator` 為準。排程端須核對回執涵蓋該執行層、凍結候選 SHA、目標環境與執行窗口。
- `unverified_approvals.d3` 直接列出 carrier 核准、隔離 runner、音訊來源、live provider 額度及 D3 場景適用的 Geo、派遣、席位、退款、OTP、回撥與評審條件。例如 B10 須核准 PSP sandbox，H10 須核准 OTP 及回撥隔離渠道，G09 須核准 Geo sandbox／場域資料與隔離派遣池。這些 D3 前置條件逐項核對該次執行的回執。M05 的 D3 真人分層另需核准同意與 holdout。試點依原 D4 授權流程。
- `smoke` 與 `smoke_orders` 供 COMPOSE 按順序選案。這個模組的公開讀取入口為 `loadCaseMap()`，另提供純函式 `buildCaseMap(fixture, acceptanceOwners)` 給離線測試。共同啟動、執行、重試及證據接線由 COMPOSE 負責。
- 第 9 項的 `smoke[8].d2_variants` 提供獨立的 commit 後 API timeout 變體。以 `reference_case_id` 查閱 R04 的對帳條件，依 `audio_input` 準備有 provenance 的獨立 caller WAV，並核對變體的 D2 profile 與 `unverified_approvals`，包括正式建單的隔離派遣池。變體初始為 `not_run`。R06 為原 D2 provider 斷線案，R04 保持原 D1 義務，從 `d1_support_case_ids` 引用。

## 混語與地點分層

`loadCaseMap()` 依[語料計畫](../../../fixtures/voice-customer-service/stratified-corpus-plan.json)的 `linked_va_cases` 將腳本索引放入既有的 `cases[].corpus_scripts`。每筆只含樣本 ID、分區、來源標籤和語言層。空陣列保留原案和全部層級義務。腳本可以涵蓋多案的部分情境，實際播放仍須依原案、輪次和分區驗證音訊。計畫的 `acoustic_target` 是採集目標，原案的聲學要求保持不變。

- M01、M02 分別核對同句混語與跨輪切換，M05 保留五層 `final_holdout` 模板。所有模板均為 `synthetic`，16 個 D3 人聲案仍須取得受控真人錄音和獨立評分。
- C04 的插話偏移對回原案的回讀事件。G01–G07 覆蓋路口、便當店旁、同名候選、對面、入口及無法過街。澄清位置後仍須正式 Geo 選取及營運資格驗證，才能取得可用的 `location_ref`。據點中心或查無候選時保留線索，禁止猜測座標或送單。
- `evidence_policy` 限制 ARI loopback 僅供診斷。D2 SIP 仍須以隔離 SIP UA、真 Asterisk、ARI bridge 和 ExternalMedia 的執行證據驗收。離線核對不給任何實測分數。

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

正例逐列核對 fixture 與原 owner、77 案 D2、交疊義務、D1 建單 outbox 隔離、適用層級的派遣及場景核准、smoke 第 9 項變體、獨立評審及 16 案 D3 人聲的原聲學條件。D3 反例涵蓋 B09 的退款送審、S02 的無 OTP 路徑、H01 的轉接等待、B06 的唯讀查詢，以及 G08 僅在 D2 核對 Geo。其他反例涵蓋唯讀、純預覽、拒絕子案、R08 的延遲讀回、R06 的既有收據恢復，以及漏案、重複／非法 ID、owner 偏移、證據鍵或層級錯置、缺電話 codec、不明 Geo 需求及無效音訊引用。

首輪 86 案與 smoke 的執行結果皆為 `not_run`。本次離線驗證涵蓋對照模組。SIP/RTP、provider、正式 DB、副作用、真人評測、carrier 與試點仍待適用 hosted 執行及獨立驗收。
