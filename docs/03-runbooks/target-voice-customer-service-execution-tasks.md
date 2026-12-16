# 持續對話式語音客服：Agent 平行開發與任務規格

> **目前執行補充（2026-12-15）：** 本文與原 JSON 保留最初 33 卡的定義快照，勿依其中舊 factory／test 路徑重新建立已淘汰實作。
> 已刪檔案、正式 caller 回歸與新的修復／驗收範圍見[具體工作說明](project-remediation-work-items-20261215.md)、[補充 JSON](project-remediation-task-supplement-20261215.json)及[清理映射](../04-uat/voice-factory-cleanup-verification-20261215.md)。既有任務由現行 Supervisor 核對後更新 metadata，不重跑此波舊註冊器，也不重設原任務歷史。

- 日期：2026-12-07，Asia/Taipei。設計來源 PR：[#3623](https://github.com/ajoe734/drts-fleet-platform/pull/3623)；該 PR 已合併，本任務包以接續 PR 交付。登錄來源必須是包含本文件及 JSON 的實際審查版本，不能只用原設計 SHA。
- 適用：[完整目標架構](../02-architecture/target-voice-customer-service-architecture.md)、[工具契約](../02-architecture/target-voice-dialogue-and-tool-contracts.md)、[混語與地理](../02-architecture/target-voice-multilingual-and-conversational-geo.md)、[53 項程式盤點](voice-architecture-inventory-and-selective-refactoring.md)、[86 項驗收](../04-uat/target-voice-customer-service-acceptance.md)。
- 任務定義：[task manifest JSON](target-voice-customer-service-task-manifest.json)。JSON 保存 ID、完整硬依賴、檔案範圍、交付、驗收與責任對照；本文說明排程、整合及逐項 brief。兩者在同一 PR 一起維護。
- **本次狀態：工作規格已拆分，尚未在本 checkout 登錄或啟動實作。** 此處沒有 active `ai-status.json`，不能拿 GitHub 文件冒充 supervisor 已派工；任務初始狀態是登錄規格，不是當前機器狀態。

## 1. 拆解原則與交付範圍

原 W0–W7 保留作里程碑。本文件將其拆成 **33 個具名任務**，每項有 owner/reviewer 能力角色、完整 `depends_on`、唯一可寫範圍、可檢查成果及驗收責任。契約完成後先放行互不重疊的工程線，資料/確認/授權到位後再放行真正依賴它們的交易工具；不要求整個 W1 完成才做 W2/W3。

平行以真正的依賴和寫入範圍決定。每個 ready task 可立即派出，不等同一展示批次的其他任務全部完成。共享檔案只有一位當前 writer；API、worker 及 UI 的正式消費切換由同一 COMPOSE 任務負責，避免各 agent 各加一套入口。

本計畫重用原交易、PBX、錄音、RAG、Geo 與 task control plane。小型 adapter 位於現有模組，不為19個工具各建服務、各建資料庫或另建排程器。新增路徑均在 JSON 的 `planned_new_paths` 明列，代表待建立，不宣稱已有程式。

## 2. 已查證的排程器限制

| 現行事實 | 本波使用方式 |
| --- | --- |
| `depends_on` 預設等前置 `done`；缺失 dependency 可能按 archived 視為滿足 | 登錄前驗全圖 ID、cycle，整波原子登錄；不能用不存在的 ID 假裝阻擋派工 |
| 沒有已確認的 `begin_after`／`merge_after` 兩層派工欄位 | JSON 只有 `depends_on` 作硬相依；完整產品驗收放下游任務，葉子不等整合再完成，避免循環 |
| 現有 integration trunk 是 `dev`，沒有 per-task integration branch | 沿用各 task 分支/PR → dev；不新增長期 voice trunk、不修改全域 branch routing |
| `write_scopes` 是候選/工具寫入邊界，ready dispatch 未提供跨任務檔案鎖 | Supervisor 登錄與派工前核對本表，分派不交疊範圍；交接所有權必須先更新原 task metadata |
| `assign` 可接 `TASK_METADATA_JSON`，但逐筆 shell loop 不是整波原子 | REGISTER 重用既有 transaction 寫入模式，先整波驗證後一次提交；不把新 manifest 直接餵給硬編 PR #3502 的舊 dispatcher |

原始碼依據：[`dispatch_policy.py`](../../tools/development-orchestrator/control_plane/domain/dispatch_policy.py)、[`task_board_commands.py`](../../tools/development-orchestrator/control_plane/usecases/task_board_commands.py)、[`ai_status.py`](../../tools/development-orchestrator/bin/ai_status.py)、[既有 wave materializer](../../tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py)、[branch strategy](../ops/branch-strategy.md)、[AI collaboration guide](../../AI_COLLABORATION_GUIDE.md)。本計畫沒有改動這些排程機制。

## 3. 既有任務板接手方法

1. Supervisor 先讀原設計 PR #3623，以及本接續任務包實際已審查/合入 SHA、本文、JSON、最新 dev 與 active status root。設計基準 SHA 和本 task pack 的來源 SHA 分開記錄；只含原設計而沒有這33項任務的 SHA 不可拿來登錄。
2. 以既有 `assign`＋`TASK_METADATA_JSON` 登錄唯一 bootstrap `VCS-REGISTER-001`，選目前可用且符合原 eligibility 的 owner/reviewer；兩者不可是同一 agent。不可捏造這台 checkout 的空任務板取代正式 board。
3. REGISTER owner 交薄 wave adapter 與測試，候選合併後由 Supervisor/operator 在 active status root 執行 apply/verify，透過同一 `TaskBoardCommandExecutor` transaction 原子登錄其餘32項；現有 REGISTER entry 保留，不自我重設。驗 manifest/source/依賴/路徑、現存同 ID 及舊 UV 任務衝突。失敗整波不寫；派工 worker 不得清除 ORCH fence 或冒充 Supervisor 執行。
4. 對仍在執行、交審或已完成的 UV 任務，按實際 candidate/成果決定重用、補修或具名取代，不能同時派兩位 agent 修改同一功能，也不能把舊任務一律刪除。變更走現有任務流程。
5. 一次寫入真實 owner/reviewer、`depends_on`、`task_spec_ref`、`write_scopes`、`required_acceptance` 等既有欄位；本文的能力角色、展示批次、reuse/remove、VA trace 是規格資訊，不是新增的 runtime 欄位。外部工作只有所需條件有證據後才解除其 gate。
6. 使用正常 sync 更新 `current-work.md`／唯讀鏡像；再由現有 supervisor 派工。仍走 `backlog/todo → in_progress → review → integrating → acceptance → done`；同一候選 SHA 審查與 CI，不另創任務狀態。

REGISTER 是可執行的第一份任務規格；**本次沒有新增 materializer 程式，也沒有宣稱新 JSON 已被現有 dispatcher 自動載入**。原子登錄需使用目前運作的 control plane，不是把 JSON commit 視為任務已派出。

## 4. 可平行開工的安排

展示批次只說明可用寬度，不是新增 barrier。實際以每項 JSON 的依賴立即放行。

| 條件 | 可同時做的工作 | 不必等待 |
| --- | --- | --- |
| REGISTER 完成 | CONTRACT、READINESS、EVAL | 外部線路/語料齊備才開始契約設計 |
| CONTRACT 完成 | STATE、OPENAI、GEMINI、TRANSPORT、AUDIO、LANGUAGE、RAG、PBX、RECORDING、UI，共10條工程線 | 其他 provider 或 PBX 全部完成 |
| STATE 完成 | AUTH、CONFIRM、HANDOFF、GEO；前述其餘獨立工程線繼續 | 所有媒體元件完成 |
| AUTH/CONFIRM 等必要前置各自完成 | ORDERCORE、QUERY、CASE、CALLBACK 依各自條件開始；REFUND 在 CASE 後 | 整個 W3 同時完成 |
| ORDERCORE 和 GEO 完成 | BOOK、CHANGE 平行 | 案件、退款、語言評測完成 |
| 所有正式組件具備 | COMPOSE 統一接線，接著 CLEANUP 凍結 F | 真電話驗收先通過才准組裝（避免循環） |
| F 凍結與對應條件具備 | DBQA 與 INTEGRATION 並行；之後 JOURNEYQA、TELEPHONY、LANGGEOQA 三線並行 | 另一條驗收的無關外部缺口 |
| 全部必要證據收齊 | RELEASE 協調切換/回復與完整服務收證 | 無；這是完整發布門檻 |

```mermaid
flowchart TD
    R["登錄既有任務板"] --> C["契約與 typed ports"]
    R --> E["環境證據與評測資料"]
    C --> D["資料、確認、授權"]
    C --> M["原生語音、媒體、UI"]
    D --> B["業務工具與 Geo"]
    D --> H["排隊與回撥"]
    B --> I["單一 COMPOSE 接線"]
    H --> I
    M --> I
    I --> F["清理並凍結候選 F"]
    E --> F
    F --> Q["DB 與 provider 驗證"]
    Q --> J["業務旅程驗收"]
    Q --> P["真電話人工接手"]
    Q --> L["混語與地點驗收"]
    J --> X["協調切換與回復"]
    P --> X
    L --> X
```

理論上可同時 ready 的任務數不代表現行已啟動的 agent 數。實際並行上限取「可用 owner 槽、reviewer 吞吐量、獨占檔案及測試資源」的最小值。不要為此擅自修改全域配額或角色限制。

有4個可用工作槽時，可先配置1個核心/整合 owner、2個獨立模組 owner、1個 reviewer；有更多槽則增加不重疊的模組 owner，仍保留審查容量。這是資源配置建議，具名指派由當前 task board 決定，reviewer 不修改 candidate。先排能解鎖後續工作的 CONTRACT、STATE、AUTH/CONFIRM、ORDERCORE；其次選最長且獨立的 provider/PBX/Geo，避免只堆積待審 PR。

## 5. 共用檔案與交接規則

| 共用範圍 | 第一位 writer | 後續使用/交接 |
| --- | --- | --- |
| contracts、registry、native duplex/types、private typed ports | CONTRACT | 模組唯讀；COMPOSE 在前置全部 done 後處理 caller/export 收尾；不私改 schema |
| session/booking/checkpoint repositories、state、order fence、本波 migration | STATE | 先交安全 additive primitives；COMPOSE 在 STATE done 後接手已編號 cutover migration 與 caller 切換，其他 agent 不各造表或搶 migration 編號 |
| confirmation/evidence/command admission | CONFIRM | domain 提供 effect handler，AUDIO/RECORDING 提供可信事件；不能各有一套確認器 |
| OwnedMobility/MultiTaxi service/repository | ORDERCORE | BOOK/CHANGE/QUERY 只用既定接口；既有業務入口仍保留合法責任 |
| PassengerBooking service/repository | BOOK | QUERY 優先重用既有讀方法；需要 shared delta 交 BOOK，不同檔案雙寫 |
| handoff service/queue/repository | HANDOFF | CALLBACK 消費協調 primitive；不等待含真電話驗收的大包 |
| PBX gateway/Stasis/handoff worker | PBX | AUDIO/RECORDING 只送事件需求，不直接改 gateway |
| API controller/module/domain-tool-ports/gateway、worker main/native-route/coordinator/client/confirmation-controller、UI page/API-client barrel | COMPOSE | 各組件交 constructor/port/schema/event 接線表；只有一位整合 owner 改正式入口 |
| callcenter service/link-order、assist service/repository/module 的正式資料投影 | COMPOSE | 使用 task-scoped fence 及 canonical 多工作收據；清除單 linkedOrderId/submittedOrderId 權威，不把錯誤後端藏在新 UI 後面 |
| 語料 fixtures | EVAL | LANGUAGE/各 component 唯讀使用；專屬測試各寫各的檔 |
| 大型跨模組測試、舊 classifier 目錄/舊 policy caller | COMPOSE → CLEANUP | 明確相依完成後才轉移；數字選語相關舊測試先由 LANGUAGE 同步修；不得兩位 agent 同時改同檔不同函式 |
| CI workflows、root package unit 指令、partition regression | COMPOSE | 沿原 integration/PostGIS job 接新 suite；unit 排除與 hosted 明確 discovery/count/no-skip 必須同時核對 |
| package/lockfile、正式配置/發布所需共享變更 | COMPOSE 協調既有 release owner | leaf 提供最小 delta；超 scope 先更新原 task，不能自行改全域配置 |

同一檔案出現在兩個任務，只能是 DAG 已排序的所有權交接。本包已檢查平行任務沒有相交寫入範圍；實作擴充 scope 時重做此檢查。主要檔案之外的 caller/test 仍必須盤到：由 Supervisor 配給原 task 或 COMPOSE，不能以不在原清單為由漏修。

### 可合併的葉子與正式切換

葉子任務交可編譯、具明確 contract 的真實元件，驗自己的正式 class/repository；不註冊暫時 endpoint、不加入 production fixture、不保留 legacy/v2 兩個入口。尚在使用的正式 caller 若會因 signature 改變而壞掉，該消費端切換交 COMPOSE 同一候選處理。

如果無法在保留現有 caller 行為下獨立合併，Supervisor 調整原任務邊界、依賴與 scopes，將必須一起修改的部分留給同一整合候選；不得為了讓各 PR 都綠而加 compatibility wrapper、第二套業務引擎或關掉必要檢查。

`dev` 合併與發布是不同事件，但現有 nightly publish 可能選取 dev。登錄與每次整合前必須核對真實發布設定；未完成的新正式主線不得被意外選為 live 版本。若現有發布機制不能暫停受影響發布，先保留候選及明確整合限制，不假造本 repo 已支援 per-task publish gate。

## 6. 逐項任務 brief

下表硬依賴均為完整 task ID（JSON 可直接解析），能力角色會在正式登錄時對應到當前可用的具名 agent。完整 `write_scopes`、`planned_new_paths`、命令和交接欄位以 JSON 為準；每張 brief 同時列出交付與完成判準。

### VCS-REGISTER-001

**接入既有任務板、核對舊任務與原子登錄本波**

- 工作包：W0；owner 能力：`supervisor_registration`；獨立 reviewer：`independent_supervisor_registration`。
- 硬依賴：無；由既有 Supervisor bootstrap。
- 交付：Owner 交付沿用 TaskBoardCommandExecutor 的薄 wave adapter 與測試；先驗全圖與 write scopes，一次交易登錄其餘任務。 核對 active status root、最新 dev、PR #3623 已審查來源及舊 UV 任務；把已有有效成果連到新任務，不重派同一責任。 Owner 候選合併後，由 Supervisor/operator 在 active status root 執行 apply/verify，再記原子登錄驗收；保留既有任務歷史與 canonical sync。
- 完成判準：依賴缺 ID、cycle、不同 task 同 ID、scope 衝突或 stale source 拒絕整波寫入；同內容重跑不重設已開工/已完成狀態。 不建立第二 scheduler/status file，不修改全域 dependency_done_statuses、lane eligibility 或 branch routing。 bootstrap 任務由既有 assign/TASK_METADATA_JSON 正式登錄；adapter 登錄其餘任務時跳過自身，依既有 lifecycle 完成後才放行。 派工 worker 不自行 apply、不清除 ORCH_DISPATCH fence、不冒充 Supervisor；原子登錄驗收由有權 operator 記錄。
- 重用：重用現有 voice-native wave 的 transaction/materializer 模式與正常 sync；僅新增薄 wave adapter。
- 清理：新 wave 啟動前處理仍可派出的衝突舊任務；由 Supervisor 依實際狀態記 supersession/reassign，不能刪歷史或強制中斷候選。
- 既有可寫範圍：本任務只規畫新增檔，完整路徑見 JSON。
- 預計新增：`dispatch-voice-llm-redesign-20261207.py`、`test_voice_llm_redesign_materializer.py`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-CONTRACT-001

**凍結唯一工具 registry、事件與所有模組的 typed ports**

- 工作包：W1；owner 能力：`contracts`；獨立 reviewer：`independent_contracts`。
- 硬依賴：`VCS-REGISTER-001`。
- 交付：19 工具與結果、prepared effect、task/action/proposal/receipt、scope/contact、Geo typed delta、handoff/recording/UI 投影以一份 schema 為準。 凍結 transport、結果回送、input utterance、application event、scheduler ownership 與 domain/persistence ports；列 caller impact 與 schema hash。 提供可獨立編譯的純型別/schema 邊界，供各模組開工；不註冊新的正式 route 或第二個引擎。
- 完成判準：所有目標工具存在且 provider 格式只由 registry 產生；權限資料不能從模型參數自證。 型別變更不靠私有複製 schema 或 legacy/v2 alias 過關；正式 caller 的破壞性切換交 COMPOSE 同一 PR。 CONFIRM/AUDIO、STATE/HANDOFF/CALLBACK、BOOK/GEO、UI/API 的介面都已具名交接，無待猜測的泛型 JSON。
- 重用：既有 Zod/contracts 和 native transport abstraction。
- 清理：交 COMPOSE 刪除舊 intent 主路由欄位和重複 catalog；持久 voice.intent 不屬刪除對象。
- 盤點責任：I01、I02、N04、N05。
- VA 追溯：VA-A02、VA-C07、VA-G03、VA-S03；葉子不是完整語音驗收結論。
- 既有可寫範圍：`packages/contracts/src/voice-dialogue.ts`；`packages/contracts/src/unattended-voice.ts`；`packages/contracts/src/voice-callback-operations.ts`；`packages/contracts/src/index.ts`；`apps/voice-media-worker/src/providers/native-voice/duplex-transport.ts`；`apps/voice-media-worker/src/providers/native-voice/types.ts`。
- 預計新增：`voice-agent-tools.ts`、`voice-customer-service-ports.ts`、`contract.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-READINESS-001

**並行核對現行環境、產品與外部資料證據**

- 工作包：W0/W7；owner 能力：`readiness`；獨立 reviewer：`independent_readiness`。
- 硬依賴：`VCS-REGISTER-001`。
- 交付：取得可讀的 deployed SHA、provider/profile、SIP/PBX/席位、Geo 資料及產品範圍；未取得的項目逐項標 unknown。 核對退款政策/PSP full-partial 能力、市話可用驗證、語言評測人員、呼叫/金額成本與現行授權邊界。 為後續 DBQA、INTEGRATION、JOURNEYQA、TELEPHONY、LANGGEOQA、RELEASE 分別列具體外部條件，不把一個缺口設成全專案 blocker。
- 完成判準：只報有來源和時間的現況，舊 readiness 報告不能代替 live 設定。 可完成證據盤點而保留未知項；這不等於解除任何下游真實驗收 gate。
- 重用：既有部署、carrier、PBX、營運資料和 E 類清單。
- 清理：不得再以舊 fixture pass 或歷史缺憑證紀錄推論當前 live 狀態。
- 既有可寫範圍：本任務只規畫新增檔，完整路徑見 JSON。
- 預計新增：`voice-customer-service-current-readiness.md`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-EVAL-001

**準備 86 案例資料、分層語料與統一證據格式**

- 工作包：W7；owner 能力：`evaluation_design`；獨立 reviewer：`independent_evaluation_design`。
- 硬依賴：`VCS-REGISTER-001`。
- 交付：逐案例定義可重跑輸入、預期效果、負例、來源、分層標註與需要的環境；每案唯一的完整驗收責任見 manifest。 定義完整 cohort 分母、台語理解/輸出分評、關鍵欄位/誤確認/任務完成率及時間量測；真資料未取得不填成真人音訊。 測試資料只供測試使用，不建立假正式 provider、假工具 executor 或另一驗收儀表板。
- 完成判準：86 ID 全覆蓋且無重複/漏案；情境描述不是測試 pass。 資料來源、授權、未完成標註與合成/真人屬性可識別；各 component 自有測試可引用，不互改共用 fixture。
- 重用：既有 target acceptance 與合法歷史 fixture。
- 清理：修掉以乾淨語音/成功子群縮小分母的舊評估假設。
- 既有可寫範圍：本任務只規畫新增檔，完整路徑見 JSON。
- 預計新增：`voice-customer-service`、`voice-customer-service-evaluation-protocol.md`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-STATE-001

**多工作 persistence、session/CAS 與前向 migration**

- 工作包：W2；owner 能力：`persistence`；獨立 reviewer：`independent_persistence`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：先交可先行部署的 additive task/action/resource schema、per-action 去重、receipt/event checkpoint、confirmation slot、handoff/grant/location 所需持久 primitives。 新增可先行 migration、歷史回填與對帳查詢；不修改 V0082/V0086/V0088 歷史檔。破壞性 cutover migration 預留編號與規格，交 COMPOSE 接手。 所有新 migration 編號先由本任務統一配置；純 DB 結構/primitive 接縫不反向依賴功能 adapters，不提前 drop 既有 ON CONFLICT caller 所需約束。
- 完成判準：正式 schema/repository 的多 task/action primitive、同 action 去重、CAS/回填守恆需有 hosted DB 證據；最終 ops.orders 同通兩單留 COMPOSE/DBQA 驗，不要求葉子提前拆約束。 舊 caller 還使用的破壞性 signature/constraint 切換在 COMPOSE 統一處理；不得新增永久相容 reader。 scope 是本波新 migration 的分配權，不授權重寫任何歷史 migration。
- 重用：voice.intent、CAS、snapshot crypto、receipts/outbox及歷史資料。
- 清理：單一 active create、LIMIT 1 作整通權威；最終 caller 清零由 COMPOSE/CLEANUP 驗收。
- 盤點責任：I07、I12、I13、I14、I17、I18。
- VA 追溯：VA-L04、VA-L05、VA-L09、VA-A06、VA-R02、VA-R07、VA-R08、VA-R09；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/voice-booking/voice-session.service.ts`；`apps/api/src/modules/voice-booking/voice-session.repository.ts`；`apps/api/src/modules/voice-booking/voice-booking.repository.ts`；`apps/api/src/modules/voice-booking/voice-checkpoint.repository.ts`；`apps/api/src/modules/voice-booking/voice-order-fence.ts`；`apps/api/src/observability/voice-booking-metrics.service.ts`；`apps/voice-media-worker/src/dialogue/dialogue-state.ts`；`apps/voice-media-worker/src/dialogue/dialogue-persist-port.ts`；`infra/migrations/`。
- 預計新增：`state.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-AUTH-001

**語音身分、代理 grant 與 callback contact**

- 工作包：W2/W3；owner 能力：`voice_authority`；獨立 reviewer：`independent_voice_authority`。
- 硬依賴：`VCS-STATE-001`。
- 交付：begin/complete_identity_verification 與目的受限 grant；聯絡驗證、代理授權、當通 receipt 所有權分清。 callback-only contact_ref、claimed contact 驗證、到期/撤銷；ANI 不自動給歷史訂單/退款權限。
- 完成判準：合法正向、他人資源拒絕、callback-only 不可越權與到期均測正式 service。 保留既有 login/link 用途與可用非 SMS 方法；不假造市話收到 SMS。
- 重用：既有 OTP challenge/expiry/attempt、contact sealing、receipt ownership。
- 清理：模型 verified=true/verifiedPhone 當授權真值的用法。
- 盤點責任：I15、N16、D12。
- VA 追溯：VA-S01、VA-S02、VA-S05、VA-H10、VA-C11；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/voice-booking/voice-booking-authorization.service.ts`；`apps/api/src/modules/voice-booking/voice-contact.service.ts`；`apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts`；`apps/api/src/modules/passenger-app/otp/passenger-otp.repository.ts`；`apps/api/src/common/auth/voice-capability.service.ts`；`apps/api/src/common/auth/voice-capability.guard.ts`。
- 預計新增：`voice-identity-tool-ports.ts`、`auth.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-CONFIRM-001

**自然語音確認、證據與 action command 受理**

- 工作包：W2；owner 能力：`confirmation`；獨立 reviewer：`independent_confirmation`。
- 硬依賴：`VCS-STATE-001`。
- 交付：prepare/present/respond 分開；唯一 active slot、播放完成與真實回答綁定；原 action 的 accepted/unknown/receipt 恢復。 同一 LLM 語意 decision；runtime 提供可信來源，effect handler 走共同受理與交易邊界。
- 完成判準：正常回答開始說話不能清掉 slot；回讀中更正、背景人聲、過期 proposal、purpose 混用均有正反例。 測正式 class/repository/command，真音訊與跨域完整 VA 由下游 QA 收證，不反向等 COMPOSE done。
- 重用：既有 confirmation locks、播放證據、期限、單次消耗及 command runner。
- 清理：固定確認句 regex、DTMF=1 作唯一證據與僅 create effect 的假設；保留可選輔助按鍵。
- 盤點責任：I16、I18。
- VA 追溯：VA-C01、VA-C02、VA-C03、VA-C04、VA-C05、VA-C06、VA-C07、VA-C08、VA-C09、VA-C10、VA-C11、VA-C12、VA-R07；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/voice-booking/voice-confirmation.service.ts`；`apps/api/src/modules/voice-booking/voice-evidence.service.ts`；`apps/api/src/modules/voice-booking/voice-booking-command.service.ts`；`apps/api/src/modules/voice-booking/voice-booking-command-access.ts`；`apps/api/src/modules/voice-booking/voice-command-runner.service.ts`。
- 預計新增：`confirm.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-ORDERCORE-001

**重用 OwnedMobility/MultiTaxi 正式交易接縫**

- 工作包：W3；owner 能力：`order_transactions`；獨立 reviewer：`independent_order_transactions`。
- 硬依賴：`VCS-AUTH-001`、`VCS-CONFIRM-001`。
- 交付：同一 owner 抽出產品有界的 prepare/commit；更新、取消與建單保留資源、quota、outbox 與原交易。 交易內重新核 grant/proposal/admission、order/assignment/fee/policy version；供 BOOK/CHANGE 單向使用。
- 完成判準：正式 persistence path 正向、版本競態與既有 tenant/passenger/multi-taxi 回歸。 不使用 system bypass、不假扮 tenant、不把普通計程車全塞 multi-taxi。
- 重用：現有 cancelOwnedOrder、updateTenantBooking、trusted passenger commit。
- 清理：具有治理寫入的 prepare 當純查詢；重複自造交易/資源 repository。
- 盤點責任：D03、D07、D08。
- VA 追溯：VA-B01、VA-B02、VA-B03、VA-B04、VA-B05、VA-B11、VA-C09、VA-R07、VA-A05；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/owned-mobility/owned-mobility.service.ts`；`apps/api/src/modules/owned-mobility/owned-mobility.repository.ts`；`apps/api/src/modules/owned-mobility/voice-order-preparation.ts`；`apps/api/src/modules/owned-mobility/voice-booking-qualification.ts`；`apps/api/src/modules/multi-taxi/multi-taxi.service.ts`；`apps/api/src/modules/multi-taxi/multi-taxi.repository.ts`。
- 預計新增：`ordercore.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-BOOK-001

**即時與預約建單、產品規則及正式收據**

- 工作包：W3；owner 能力：`booking`；獨立 reviewer：`independent_booking`。
- 硬依賴：`VCS-ORDERCORE-001`、`VCS-GEO-001`。
- 交付：prepare_booking、Asia/Taipei 排程時間、運能/輪椅/行李、有效 pickup 與 fare snapshot。 自然確認後走共同正式交易；去回程各 task/action，建單與司機接單狀態分開。
- 完成判準：prepare 不建單/不自動回讀；預約成功、逾時回查、兩單獨立與產品不適用有正式路徑證據。 共用 PassengerBookingService 的查詢需求統一由本 owner 納入，QUERY 不雙寫。
- 重用：既有 draft/qualified location、scheduled snapshot、passenger booking。
- 清理：voice draft 僅 on_demand、prepare 即確認/提交的耦合。
- 盤點責任：D04、D05。
- VA 追溯：VA-B01、VA-B02、VA-L01、VA-L04、VA-C01、VA-C09、VA-G09、VA-R02；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/voice-booking/voice-booking-draft.service.ts`；`apps/api/src/modules/passenger-app/booking/passenger-booking.service.ts`；`apps/api/src/modules/passenger-app/booking/passenger-booking.repository.ts`。
- 預計新增：`voice-booking-create-tools.ts`、`book.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-QUERY-001

**查單、車況、費用與操作收據的公開投影**

- 工作包：W3；owner 能力：`booking_queries`；獨立 reviewer：`independent_booking_queries`。
- 硬依賴：`VCS-AUTH-001`。
- 交付：list_bookings/get_booking/get_operation_status 使用既有 passenger 讀方法與權威 receipt。 多候選指代、資料時間/版本、pending/unknown、最小公開欄位及晚到結果規則。
- 完成判準：查詢不得變更訂單；驗證當通/跨通合法範圍、兩單指代與拒絕越權。 只讀 PassengerBookingService；缺方法交 BOOK owner，需新增硬依賴時由 Supervisor 更新原 task。
- 重用：getRideList/getRide/assertRideOwner、dispatch projection 與 receipts。
- 清理：單一 linkedOrderId 作整通唯一查詢、用 RAG 冒充即時訂單狀態。
- 盤點責任：D06。
- VA 追溯：VA-B06、VA-L06、VA-L08、VA-H04、VA-R04、VA-R08、VA-S01；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/voice-booking/voice-dispatch-projection.service.ts`；`apps/api/src/modules/voice-booking/voice-booking-result-delivery.ts`。
- 預計新增：`voice-booking-query-tools.ts`、`query.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-CHANGE-001

**修改與取消工具，替換 mock policy**

- 工作包：W3；owner 能力：`booking_changes`；獨立 reviewer：`independent_booking_changes`。
- 硬依賴：`VCS-ORDERCORE-001`、`VCS-GEO-001`。
- 交付：prepare_booking_change/cancellation 各自有 typed diff、費用/政策/資源版本與確切 effect。 修改/取消走 ORDERCORE 真 transaction；取消重訂需明確多效果與補償，不能暗中先取消。 盤點 mockActiveOrders、硬編碼費用與舊測試期待；仍被 gateway 引用的刪除交 COMPOSE 同時完成。
- 完成判準：問取消費不取消；合法取消釋放資源，版本改變重驗，非法改單不假扮 tenant。 無 memory cancel 成功、50 元固定費用或 amend 類別自動轉人；完整主線驗收下游負責。
- 重用：ORDERCORE 的 locks/CAS/cutoff/fee/resource 邊界。
- 清理：取消 scaffold、硬編碼50元、只測 mock 變更的假完成。
- 盤點責任：D02。
- VA 追溯：VA-B03、VA-B04、VA-B05、VA-B11、VA-L02、VA-L03、VA-L07、VA-C01、VA-C09；葉子不是完整語音驗收結論。
- 既有可寫範圍：voice-booking 模組下的 `voice-operation-policy.service.ts`（該檔已於 #3625 的舊層退役中移除，此處保留原卡定義）；`tests/unit/uv-exec-020.test.ts`。
- 預計新增：`voice-booking-change-tools.ts`、`change.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-CASE-001

**客訴/遺失物建案、補件與乘客可見進度**

- 工作包：W3；owner 能力：`customer_cases`；獨立 reviewer：`independent_customer_cases`。
- 硬依賴：`VCS-AUTH-001`、`VCS-CONFIRM-001`。
- 交付：prepare_customer_case/get_customer_case；create/append、voice source、timeline、booking/case 關聯與乘客可見投影。 提供給 REFUND 的送審案件 primitive；依賴單向，不等退款實作。
- 完成判準：正式 intake 去重、公開讀取、補件與未授權拒絕；ForOps 私密調查不洩入模型。 建案成功不能顯示問題已解決/遺失物已找回；類型由 LLM 對話填寫。
- 重用：既有 CRM/intake/timeline/ownership。
- 清理：客訴/遺失物類型強制 PBX 轉接；電話案件關聯由 COMPOSE 保留。
- 盤點責任：D09。
- VA 追溯：VA-B07、VA-B08、VA-L05、VA-R02、VA-S01、VA-S03；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/complaint/complaint.service.ts`；`apps/api/src/modules/complaint/complaint.repository.ts`；`apps/api/src/modules/complaint/passenger-complaint-intake.ts`；`apps/api/src/modules/passenger-app/complaint/passenger-complaint.service.ts`。
- 預計新增：`voice-customer-case-tools.ts`、`case.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-REFUND-001

**退款條件、政策受限退款與送審**

- 工作包：W3；owner 能力：`refunds`；獨立 reviewer：`independent_refunds`。
- 硬依賴：`VCS-CASE-001`。
- 交付：prepare_refund 的 eligible_auto/review_required/ineligible；自動退款及送審分開 effect。 原付款/可退餘額/政策版本、PSP idempotency、unknown 讀回、case link；full/partial 依真能力。
- 完成判準：正式命令測合法與越權、重複、PSP 不明；模擬僅限 PSP 邊界且記錄。 未核政策不自造；voice 不取得 platform_admin，送審收據不能冒稱退款完成。
- 重用：既有 refund journal/PSP/readback，保留管理端合法入口。
- 清理：把全額退款既有實作當任意部分退款或把案件成功當退款成功。
- 盤點責任：D11。
- VA 追溯：VA-B09、VA-B10、VA-B12、VA-C09、VA-R04、VA-S01、VA-S03；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/passenger-app/payment/payment-refund.service.ts`；`apps/api/src/modules/passenger-app/payment/payment-refund.repository.ts`。
- 預計新增：`voice-refund-tools.ts`、`refund.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-HANDOFF-001

**人工排隊、撤回、takeover 與回撥協調 primitive**

- 工作包：W5；owner 能力：`handoff_backend`；獨立 reviewer：`independent_handoff_backend`。
- 硬依賴：`VCS-STATE-001`。
- 交付：request/get/cancel_handoff、waiting/read-control、takeover/lease rebind、attempt 與 callback replacement 協調 port。 排隊和人工控制權分離；準備、接通中、media ack、失敗與恢復用既有證據鏈。
- 完成判準：取消-vs-claim/takeover 及同 attempt 新 lease 的正式 state/transaction probe。 對外 connected 必須有 media activation 證據；本包不把測試 ack 當真 PBX 已接通。
- 重用：durable queue、claim locks、prepared proof/owner verify 及既有 handoff ports。
- 清理：enqueue 就移交控制權、固定類別轉人工；控制器接線由 COMPOSE。
- 盤點責任：N09、N13。
- VA 追溯：VA-H01、VA-H02、VA-H03、VA-H04、VA-H05、VA-H06、VA-H11、VA-H12；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/voice-booking/voice-handoff.service.ts`；`apps/api/src/modules/voice-booking/voice-handoff-tool-ports.ts`；`apps/api/src/modules/callcenter/voice-handoff-queue.service.ts`；`apps/api/src/modules/callcenter/voice-handoff-queue.repository.ts`。
- 預計新增：`handoff.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-CALLBACK-001

**自然確認回撥、contact binding 與取代排隊**

- 工作包：W3/W5；owner 能力：`callbacks`；獨立 reviewer：`independent_callbacks`。
- 硬依賴：`VCS-AUTH-001`、`VCS-CONFIRM-001`、`VCS-HANDOFF-001`。
- 交付：prepare_callback/schedule effect、sealed contact、時段/工作摘要、receipt。 waiting 中僅允許 callback_contact 所需例外；同一協調 transaction 撤回原 handoff 並防 takeover race。
- 完成判準：正式 callback persistence 的原 ANI/另指定號碼、同意 purpose、重送與取代等候結果唯一。 不依賴完整 PBX/真電話任務完成；H10/H11 真媒體聯合驗收由 TELEPHONY 收證。
- 重用：createCallbackDurable/createPbxCallback、DB receipt/contact binding。
- 清理：強制 digit1/coordinator-only 假設；保留已有 callback 基礎而非重寫。
- 盤點責任：D13。
- VA 追溯：VA-H10、VA-H11、VA-C11、VA-S01、VA-R02、VA-R04；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/voice-booking/voice-callback.service.ts`；`apps/api/src/modules/voice-booking/voice-callback.controller.ts`。
- 預計新增：`voice-callback-tools.ts`、`callback.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-OPENAI-001

**OpenAI 原生會話、工具結果與事件協定**

- 工作包：W1；owner 能力：`openai_provider`；獨立 reviewer：`independent_openai_provider`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：同一 session/call ID 結果回送、application event、完整 arguments 執行時機、response 排程接口。 input source 與 transcript 開關解耦；barge-in/truncate/reconnect 正確映射。
- 完成判準：正式 adapter 的事件 replay 驗結果僅回一次、舊 generation 拒絕、晚到收據保留。 引用執行當時官方協定；replay 不充當 live provider/PSTN pass。
- 重用：既有 audio/cancel/truncate/reconnect adapter。
- 清理：依 transcript 才生成輸入因果、另開文字 LLM 補工具結果。
- 盤點責任：N06。
- VA 追溯：VA-L08、VA-R01、VA-R02、VA-R03、VA-R05、VA-R06、VA-M08；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts`。
- 預計新增：`openai.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-GEMINI-001

**Gemini 原生會話與相同內部工具契約**

- 工作包：W1；owner 能力：`gemini_provider`；獨立 reviewer：`independent_gemini_provider`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：重用 sendToolResponse/generation fencing，映射統一工具結果、application event 與停止播放語意。 保留供應商實際差異；可選 profile 只在有對應能力證據後開放。
- 完成判準：正式 adapter 同 call ID、重連/重送與工具結果 replay；不得虛構 provider 支援同名 truncate。 同一 registry，沒有私有舊工具清單或另一服務入口；未選為發布 profile 不冒稱已 live 驗收。
- 重用：現有 sendToolResponse 及 collector 已驗證的接口。
- 清理：工具結果只在 comparison collector 生效、正式介面缺失的落差。
- 盤點責任：N07。
- VA 追溯：VA-L08、VA-R02、VA-R03、VA-R05、VA-R06、VA-M08；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts`。
- 預計新增：`gemini.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-TRANSPORT-001

**正式 WebSocket transport 與連線配置**

- 工作包：W1；owner 能力：`native_network`；獨立 reviewer：`independent_native_network`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：從既有 hosted WebSocket 提取可共用網路責任；headers、frame、timeout、close、generation/音訊格式。 提供正式 factory 所需 constructor/config，benchmark admission 仍留評測責任。
- 完成判準：測正式 transport 的成功/中斷/錯誤事件；缺配置回不可用而非 fixture。 不複製第二套網路實作；package/lock 或 env 變動交 COMPOSE 協調。
- 重用：既有 native WebSocket code，抽取後原 collector 也用同一基礎。
- 清理：main 只能依測試注入取得 transport 的假設。
- 盤點責任：N08。
- VA 追溯：VA-A04、VA-R06、VA-M08；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket.ts`。
- 預計新增：`native-network-transport.ts`、`transport.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-AUDIO-001

**播放、插話與關鍵回讀的媒體邊界**

- 工作包：W1/W2；owner 能力：`voice_playback`；獨立 reviewer：`independent_voice_playback`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：普通 native 音訊和關鍵 readback 分工；精確已播位置、停止/清 queue 與輸出 owner fence。 完整回讀後正常回答、回讀中更正、晚到舊音訊與 accepted receipt 分開處理。
- 完成判準：正式播放元件事件序列覆蓋 C04/C05 差別；speech-start 不無條件刪確認。 沒有全域禁止模型說有來源費用/ETA；provider 和 PBX 邊界可用事件 fixtures，真聽感下游驗。
- 重用：playback generation、owner fence、重要摘要 renderer。
- 清理：全域 commitment keyword 封鎖與所有 native audio 丟棄分支由 COMPOSE 清除。
- 盤點責任：I09。
- VA 追溯：VA-C02、VA-C03、VA-C04、VA-C05、VA-C06、VA-C08、VA-C10、VA-C12、VA-H09、VA-R05；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/voice-media-worker/src/media/output-fence.ts`；`apps/voice-media-worker/src/media/audio-codec.ts`；`apps/voice-media-worker/src/server/native-booking-output.ts`；`apps/voice-media-worker/src/server/pbx-booking-readback.ts`；`apps/voice-media-worker/src/server/pbx-booking-completion.ts`；`apps/voice-media-worker/src/server/pbx-booking-readback-evidence.ts`。
- 預計新增：`audio.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-GEO-001

**對話式位置、typed 更正與產品上車資格**

- 工作包：W4；owner 能力：`conversational_geo`；獨立 reviewer：`independent_conversational_geo`。
- 硬依賴：`VCS-STATE-001`。
- 交付：search/refine/select、task/field/location_task 綁定、clue set/remove/reject、revision CAS 與 proposal 失效。 路口/地標/對街/入口、stable identity 重查、可信 pickup；一般計程車與自駕產品分別驗證。
- 完成判準：正式 Geo service 的候選更正、過期重查、跨工作拒絕與無門牌定位。 不造座標、不把 POI 中心當可上車、不假設 ANI 有 GPS；實際 provider/道路/ODD 資料另驗。
- 重用：provider/entrance/source/freshness/stable place re-resolution。
- 清理：只放寬 exact gate 或在後端另加語意分類器猜 clue；worker transcript gate 由 COMPOSE 移除。
- 盤點責任：N19。
- VA 追溯：VA-G01、VA-G02、VA-G03、VA-G04、VA-G05、VA-G06、VA-G07、VA-G08、VA-G09、VA-G10、VA-G11、VA-C09；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/geo/voice-location.service.ts`；`apps/api/src/modules/geo/geo.service.ts`；`apps/api/src/modules/geo/geo.provider.ts`；`apps/api/src/modules/geo/google-geo.provider.ts`；`apps/api/src/modules/geo/geo.module.ts`。
- 預計新增：`voice-location-revision.repository.ts`、`geo.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-LANGUAGE-001

**混語偏好、能力 profile 與評測 collector**

- 工作包：W4；owner 能力：`mixed_language`；獨立 reviewer：`independent_mixed_language`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：國台語/英文專名偏好、原始說法/轉錄異文/正規化分清；台語理解與輸出分別有 capability evidence。 collector 沿同一正式 adapter/registry，保留完整 cohort 分母、錯誤/未測與 provider/profile 資訊。
- 完成判準：自然切語不清工作，不要求數字選語；無台語輸出證據時自然提供已可用的回答語言。 與 EVAL 的資料分工：本任務只改 collector/runtime 邏輯，fixtures 唯一由 EVAL owner 寫。
- 重用：既有 reply capability 概念與 collector。
- 清理：核實無 caller 的數字選語 class/exports/tests；不能據 class 存在稱線上播 IVR。
- 盤點責任：N18。
- VA 追溯：VA-M01、VA-M02、VA-M03、VA-M04、VA-M05、VA-M06、VA-M07、VA-M08、VA-G10；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/voice-media-worker/src/language/language-router.ts`；`apps/voice-media-worker/src/providers/native-voice/comparison-collector.ts`；`tests/unit/uv-exec-011.test.ts`；`tests/unit/callcenter-ai-assist-20261111/voice-dialogue-rules.test.ts`。
- 預計新增：`language.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-RAG-001

**既有乘客知識工具與混語查詢**

- 工作包：W3/W4；owner 能力：`passenger_knowledge`；獨立 reviewer：`independent_passenger_knowledge`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：沿原 retrieval/repository/scope filter 擴混語 query/alias，保留來源、有效期、核准與乘客可見範圍。 可在訂車/改單/確認前插問；只提供知識，車況/費用真值仍由各 domain。
- 完成判準：正式 retrieval 既有來源控制與跨品牌/過期拒絕正反例；混語 alias 不放寬範圍。 不新增 FAQ 引擎或向量服務；自主工具接線與前置 policy router 清除由 COMPOSE。
- 重用：已接線的 RAG 與 lexical search。
- 清理：依預測 intent 才允許 knowledge tool 的主線限制。
- 盤點責任：N17。
- VA 追溯：VA-L02、VA-S03、VA-S04、VA-M01、VA-M08；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/voice-passenger-knowledge/`。
- 預計新增：`rag.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-PBX-001

**人工媒體接手、proof/activation 與恢復**

- 工作包：W5；owner 能力：`pbx_media`；獨立 reviewer：`independent_pbx_media`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：沿 prepared ARI proof → owner commit → verify → activate/recovery；同 attempt rebind 與 durable activation ack。 排隊不提前 fence AI，已接手阻斷舊 audio/command；提供錄音與播放的單一媒體事件接口。
- 完成判準：正式 PBX 元件以 ARI 邊界 replay 測失敗/失聯/late reply；connected 不等於 reserve 或 DB owner。 共用 VoiceApiClient 接線由 COMPOSE；不得在本包另造 HTTP client 或音訊入口。
- 重用：已存在 bridge proof、activation、lost-reply recovery。
- 清理：排隊立即接管或準備 bridge 就播已接通。
- 盤點責任：N10、N11。
- VA 追溯：VA-H06、VA-H07、VA-H08、VA-H09、VA-H12、VA-R05；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/voice-media-worker/src/pbx/pbx-gateway.ts`；`apps/voice-media-worker/src/pbx/stasis-call-controller.ts`；`apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts`；`apps/voice-media-worker/src/handoff/handoff-audio-coordinator.ts`；`apps/voice-media-worker/src/handoff/pbx-agent-leg.ts`。
- 預計新增：`pbx.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-RECORDING-001

**錄音延續、目的別同意與證據閉合**

- 工作包：W2/W5；owner 能力：`recording_evidence`；獨立 reviewer：`independent_recording_evidence`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：沿既有 directional/paired capture、checkpoint/coverage/closure；對接自然同意、readback/utterance 的可信證據。 插話/重連/人工接手、單邊缺失與晚到 closure 可恢復；歷史錄音可讀。
- 完成判準：正式 recording source 的序列/閉合/來源測試；不得把錄音同意當訂單確認。 不改 PBX gateway/main/shared evidence service；所需接線交 PBX/COMPOSE/CONFIRM 唯一 owner。
- 重用：已接入 main 的 continuation/source/object-store 能力。
- 清理：舊 factory 註解造成的未接線誤判及重複錄音入口。
- 盤點責任：N14、N15。
- VA 追溯：VA-C04、VA-C05、VA-C06、VA-C07、VA-C11、VA-R07、VA-R09、VA-A05；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/voice-media-worker/src/recording/`；`apps/voice-media-worker/src/server/pbx-recording-attachment.ts`；`apps/voice-media-worker/src/server/pbx-recording-consent.ts`；`apps/api/src/modules/voice-booking/voice-media-recording.adapter.ts`；`apps/api/src/modules/voice-booking/voice-recording-context.ts`。
- 預計新增：`recording.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-UI-001

**客服多工作、收據、排隊與回撥畫面**

- 工作包：W5；owner 能力：`callcenter_ui`；獨立 reviewer：`independent_callcenter_ui`。
- 硬依賴：`VCS-CONTRACT-001`。
- 交付：重用原客服頁的多 task/action/receipt 呈現、真人手改保護、queue/connecting/connected 與回撥互斥狀態。 元件依 canonical projection 開發；page.tsx/API client 的正式消費切換交 COMPOSE 同步完成。
- 完成判準：對正式元件做 bounded unit/interaction 測試，fixture 只在測試；不啟動本 VM browser server。 成功以收據和媒體狀態為準；模型摘要不覆寫人工輸入、不作執行真值。
- 重用：現有 AI assist、客服 queue、callback 頁及手改保護。
- 清理：只有 linkedOrderId/單筆 submittedOrderId 的整通 UI 假設。
- 盤點責任：U01、U02、U03。
- VA 追溯：VA-L04、VA-L05、VA-H04、VA-H07、VA-H08、VA-H09、VA-H10、VA-H11、VA-R08；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/ops-console-web/app/callcenter/ai-assist.ts`；`apps/ops-console-web/app/callcenter/ai-assist-panel.tsx`；`apps/ops-console-web/app/callcenter/use-ai-assist.ts`；`apps/ops-console-web/app/callcenter/translations.ts`；`apps/ops-console-web/app/callcenter/voice-callbacks/intent.ts`；`apps/ops-console-web/app/callcenter/voice-callbacks/translations.ts`。
- 預計新增：`ui.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-COMPOSE-001

**單一正式 API/worker/UI 接線與語意路由切換**

- 工作包：W1/W6；owner 能力：`formal_composition`；獨立 reviewer：`independent_formal_composition`。
- 硬依賴：`VCS-AUTH-001`、`VCS-CONFIRM-001`、`VCS-ORDERCORE-001`、`VCS-BOOK-001`、`VCS-QUERY-001`、`VCS-CHANGE-001`、`VCS-CASE-001`、`VCS-REFUND-001`、`VCS-CALLBACK-001`、`VCS-OPENAI-001`、`VCS-GEMINI-001`、`VCS-TRANSPORT-001`、`VCS-AUDIO-001`、`VCS-GEO-001`、`VCS-LANGUAGE-001`、`VCS-RAG-001`、`VCS-HANDOFF-001`、`VCS-PBX-001`、`VCS-RECORDING-001`、`VCS-UI-001`。
- 交付：一個 owner 同步改 POST tool-executions、executeToolCall、gateway/DI、worker main/native session/結果回送、播放、handoff 事件與客服 page/client。 將各 leaf 接入同一 registry、session、scheduler；刪 regex/intent routing、固定類別轉人、voice-dialogue-provider 的 transcript 字面 gate、假 terminal 及誤名 handoffs 通用 route；同步 worker confirmation controller 的 template/digit 硬限制與 provider barrel。 正式 callcenter link-order 及 assist service/repository/module 改用 task-scoped fence、canonical task/action/receipt 投影，移除整通 linkedOrderId 不同就拒絕與單 submittedOrderId 權威；保留真人既有可編輯工作流，不另造客服後端。 接手 STATE 已分配編號的 cutover migration，移除舊 call 唯一約束並同步 repository/授權/metrics/state 全部讀寫端；保留 action 唯一性與歷史收據。 整理既有大型跨模組測試與新增正式 composition/integration harness；測正式 constructor/entry，external 才可替身。 沿 ci-integ.yml 現有 integration/PostGIS/UV_BOOKING_TEST_DATABASE_URL 接 hosted DB suite、JSON artifact、預期案例數及零 skip gate；同步 package.json、ci.yml/ci-integ.yml 的 unit command-level excludes 及 partition coverage，避免新 suite 落入一般 unit 或被全域排除。 統一供應商選擇與 capability，未配置的能力回明確 unavailable；全部19工具有真 handler，不以 capability flag 冒稱已完成。
- 完成判準：唯一正式入口，provider tool result 回原 session；不靠測試注入才能啟動、不使用 fixture fallback。 API/worker/schema/UI 破壞性消費同步在此候選更新，不新增 alias/永久雙路；已合併 leaf 由原 owner 處理需修正的核心邏輯。 所有借用 scope 只在前置 owner done 後轉移；contracts 僅做已凍結介面的 caller/export 收尾，語意變動需原 owner delta review。 CI 接線使用既有 job family，不另造測試排程器；新 hosted suite 必須實際被 discovery，不能以零案例或全部 skip 交付。
- 重用：已有 main/PBX/recording/domain/receipt/RAG/Geo，整合各 leaf 的正式元件。
- 清理：多層分類器、誤名 generic handoff endpoint、重複 catalog、全域禁說/丟音訊、舊模型主線。
- 盤點責任：I03、I04、I05、I06、I08、I10、I11、N01、N02、N03、N05、N12、D01、D10。
- VA 追溯：VA-A01、VA-A02、VA-A04、VA-A05、VA-L01、VA-L02、VA-L03、VA-L04、VA-L05、VA-L08、VA-L09、VA-R01、VA-R03、VA-R05、VA-R06、VA-H12、VA-M08；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/api/src/modules/voice-booking/voice-booking.controller.ts`；`apps/api/src/modules/voice-booking/voice-booking.module.ts`；`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`；`apps/api/src/modules/voice-booking/voice-tool-gateway.service.ts`；`apps/api/src/modules/callcenter/callcenter.controller.ts`；`apps/api/src/modules/passenger-app/passenger-app.module.ts`；`apps/api/src/modules/owned-mobility/owned-mobility.module.ts`；`apps/api/src/modules/multi-taxi/multi-taxi.module.ts`；`packages/api-client/src/index.ts`；`apps/voice-media-worker/src/server.ts`；`apps/voice-media-worker/src/server/native-voice-route.ts`；`apps/voice-media-worker/src/server/native-dialogue-input.ts`；`apps/voice-media-worker/src/server/voice-api-client.ts`；`apps/voice-media-worker/src/server/session-composer.ts`；`apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts`；`apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts`；`apps/voice-media-worker/src/dialogue/dialogue-engine.ts`；`apps/voice-media-worker/src/dialogue/reply-guard.ts`；`apps/voice-media-worker/src/dialogue/intent-routing/`；`apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts`；`apps/voice-media-worker/src/providers/native-voice/native-voice-adapter.ts`；`apps/voice-media-worker/src/index.ts`；`apps/ops-console-web/app/callcenter/page.tsx`；`apps/ops-console-web/app/callcenter/voice-callbacks/page.tsx`；`apps/voice-media-worker/package.json`；`pnpm-lock.yaml`；`tests/unit/voice-native-sip-gcp/`；`packages/contracts/src/voice-dialogue.ts`；`packages/contracts/src/unattended-voice.ts`；`packages/contracts/src/index.ts`；voice-booking 模組下的 `voice-operation-policy.service.ts`（已於 #3625 移除）；`infra/migrations/`；`apps/api/src/modules/voice-booking/voice-session.service.ts`；`apps/api/src/modules/voice-booking/voice-session.repository.ts`；`apps/api/src/modules/voice-booking/voice-booking.repository.ts`；`apps/api/src/modules/voice-booking/voice-order-fence.ts`；`apps/api/src/modules/voice-booking/voice-booking-authorization.service.ts`；`apps/api/src/observability/voice-booking-metrics.service.ts`；`apps/voice-media-worker/src/dialogue/dialogue-state.ts`；`apps/voice-media-worker/src/dialogue/dialogue-persist-port.ts`；`apps/voice-media-worker/src/dialogue/voice-dialogue-provider.ts`；`package.json`；`vitest.config.ts`；`.github/workflows/ci.yml`；`.github/workflows/ci-integ.yml`；`tools/ci/test_workflow_unit_partitioning.py`；`tests/unit/callcenter-ai-assist-20261111/voice-dialogue-rules.test.ts`；`apps/voice-media-worker/src/dialogue/confirmation/confirmation-controller.ts`；`apps/voice-media-worker/src/providers/native-voice/index.ts`；`apps/api/src/modules/callcenter/callcenter.service.ts`；`apps/api/src/modules/callcenter/callcenter.module.ts`；`apps/api/src/modules/callcenter-assist/callcenter-assist.service.ts`；`apps/api/src/modules/callcenter-assist/callcenter-assist.repository.ts`；`apps/api/src/modules/callcenter-assist/callcenter-assist.module.ts`；`apps/api/src/modules/callcenter-assist/assist-voice-draft.ts`。
- 預計新增：`voice-customer-service`、`compose.test.ts`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-CLEANUP-001

**逐項清理舊 caller/設定/測試並凍結驗收候選**

- 工作包：W6；owner 能力：`architecture_cleanup`；獨立 reviewer：`independent_architecture_cleanup`。
- 硬依賴：`VCS-COMPOSE-001`、`VCS-EVAL-001`。
- 交付：53 項 inventory 逐條對照實際 caller、移除結果與保留理由；回收舊 route/alias/flag/env/export/test 的相反期待。 架構清理後，以本任務實際 merge SHA 為發布驗收候選 F；merge 後由 Supervisor 在原 task evidence 記 full SHA/schema/config/profile/migration manifest，後續驗收全部綁 F。repo 文件只寫選取規則及 manifest，不自填尚未產生的自身 SHA。 env/部署變數若需要刪改，先向既有 release owner 提交實際引用清單與 scope delta，不擅自改雲端。
- 完成判準：全 repo reference 與正式 route trace 證明沒有多入口；格式驗證 regex、持久 voice.intent 和其他產品合法入口保留。 先凍結 F 再做外部驗收；發現產品缺陷由原 owner 修原 task，重凍結 F2 並標明舊證據失效範圍。
- 重用：現有檔案分類、canonical checks 與 caller tracing。
- 清理：所有 D 類相依與無 caller 碼；不能只留 TODO 說以後再刪。
- VA 追溯：VA-A03；葉子不是完整語音驗收結論。
- 既有可寫範圍：`apps/voice-media-worker/src/dialogue/intent-routing/`；`tests/unit/uv-exec-011.test.ts`；`tests/unit/uv-exec-020.test.ts`；`tests/unit/voice-native-sip-gcp/`。
- 預計新增：`voice-customer-service-cleanup-evidence.md`、`voice-customer-service-release-candidate.md`；**這些尚未存在**，完整可寫路徑及目錄歸屬以本任務 JSON 的 `planned_new_paths` 為準，不作現行原碼引用。

### VCS-DBQA-001

**凍結候選的真 DB migration/競態/收據驗證**

- 工作包：W7；owner 能力：`database_acceptance`；獨立 reviewer：`independent_database_acceptance`。
- 硬依賴：`VCS-CLEANUP-001`、`VCS-READINESS-001`。
- 交付：使用 F 正式 migration/schema/repository 做 hosted dry run、回填守恆、多單/per-action 去重、crash barrier 與 unknown 對帳。 獨立資料 namespace；產出 run/job/artifact 與資料版本證據。
- 完成判準：不得另造表或複製 SQL 假驗；本 VM 不啟 PG/Compose。 只驗 F；驗證任務不修產品碼、不空 commit；問題交原 owner。 本任務指派的必需案例須在同一 F 通過才可 record assigned_cases_passed_on_f；failed/blocked/not_run 的報告可交審但不構成完成，保留 acceptance/blocker。RELEASE 另須全86案例所需層級通過。
- 重用：既有授權 hosted workflow/正式 migrations。
- 清理：
- VA 追溯：VA-R02、VA-R04、VA-R07、VA-R08、VA-A06；葉子不是完整語音驗收結論。
- 既有可寫範圍：不改產品/repo 檔；在既有受控 artifact 位置保存驗證證據與 hash。

### VCS-INTEGRATION-001

**真 provider 與正式入口整合驗證**

- 工作包：W7；owner 能力：`native_integration_acceptance`；獨立 reviewer：`independent_native_integration_acceptance`。
- 硬依賴：`VCS-CLEANUP-001`、`VCS-READINESS-001`。
- 交付：使用 F 的正式 main/config/API 驗真 native provider、同 session 工具回送、並行唯讀結果、async/重連。 驗正式 registry/handler/route、實際選用 profile 與不依轉錄的 input 來源；未選 provider 記未開放。
- 完成判準：不以注入假 factory/文字 LLM 補路徑取代正式 main。 與 DBQA 可並行，分開資源與證據；付費 provider 動作遵循已授權環境與額度。 本任務指派的必需案例須在同一 F 通過才可 record assigned_cases_passed_on_f；failed/blocked/not_run 的報告可交審但不構成完成，保留 acceptance/blocker。RELEASE 另須全86案例所需層級通過。
- 重用：既有授權 provider/hosted 執行及正式 composition harness。
- 清理：
- VA 追溯：VA-R01、VA-R03、VA-R05、VA-R06、VA-A01、VA-A02、VA-A04、VA-A05；葉子不是完整語音驗收結論。
- 既有可寫範圍：不改產品/repo 檔；在既有受控 artifact 位置保存驗證證據與 hash。

### VCS-JOURNEYQA-001

**真語音業務旅程、多工作與自然確認驗收**

- 工作包：W7；owner 能力：`service_journey_acceptance`；獨立 reviewer：`independent_service_journey_acceptance`。
- 硬依賴：`VCS-DBQA-001`、`VCS-INTEGRATION-001`、`VCS-EVAL-001`。
- 交付：在 F 跑 L/B/C/S 全組：叫車/預約/查改取消/案件/退款/回撥所需語音確認、多工作、指代、否定與權限。 使用真 domain/音訊/收據，保留成功/拒絕/不明結果；與其他 QA 分配獨立測試電話及資料。
- 完成判準：正常成功及具體拒絕都需真證據；模擬 PSP 或未核政策限制不能被隱藏成自動退款 pass。 C04/C05、C11 的播放/錄音/回撥 purpose 結果收完整證據；不能只拿後端單元檢查。 本任務指派的必需案例須在同一 F 通過才可 record assigned_cases_passed_on_f；failed/blocked/not_run 的報告可交審但不構成完成，保留 acceptance/blocker。RELEASE 另須全86案例所需層級通過。
- 重用：同一正式工具、已有 cohort/授權測試帳號/電話。
- 清理：
- VA 追溯：VA-L01、VA-L02、VA-L03、VA-L04、VA-L05、VA-L06、VA-L07、VA-L08、VA-L09、VA-B01、VA-B02、VA-B03、VA-B04、VA-B05、VA-B06、VA-B07、VA-B08、VA-B09、VA-B10、VA-B11、VA-B12、VA-C01、VA-C02、VA-C03、VA-C04、VA-C05、VA-C06、VA-C07、VA-C08、VA-C09、VA-C10、VA-C11、VA-C12、VA-S01、VA-S02、VA-S03、VA-S04、VA-S05；葉子不是完整語音驗收結論。
- 既有可寫範圍：不改產品/repo 檔；在既有受控 artifact 位置保存驗證證據與 hash。

### VCS-TELEPHONY-001

**真 SIP/PBX 人工承接、回撥與掛斷驗收**

- 工作包：W7；owner 能力：`telephony_acceptance`；獨立 reviewer：`independent_telephony_acceptance`。
- 硬依賴：`VCS-DBQA-001`、`VCS-INTEGRATION-001`、`VCS-EVAL-001`。
- 交付：在 F 跑 H 全組與 R09：要求/自主轉人、否定、排隊撤回/claim race、activation 失敗、雙向可聽、回撥取代、pending/掛斷收據。 每次保留 carrier/PBX/agent seat/attempt/lease/proof/activation 與錄音 evidence。
- 完成判準：queue accepted/DB human owner 都不等於雙向接通。 與 JOURNEYQA/LANGGEOQA 只有取得不同線路/席位/資料 namespace 才同時跑；資源不足只序列該共享資源。 本任務指派的必需案例須在同一 F 通過才可 record assigned_cases_passed_on_f；failed/blocked/not_run 的報告可交審但不構成完成，保留 acceptance/blocker。RELEASE 另須全86案例所需層級通過。
- 重用：既有 SIP/PBX/席位、錄音與交接證據鏈。
- 清理：
- VA 追溯：VA-H01、VA-H02、VA-H03、VA-H04、VA-H05、VA-H06、VA-H07、VA-H08、VA-H09、VA-H10、VA-H11、VA-H12、VA-R09；葉子不是完整語音驗收結論。
- 既有可寫範圍：不改產品/repo 檔；在既有受控 artifact 位置保存驗證證據與 hash。

### VCS-LANGGEOQA-001

**國台語/混語與模糊上車位置的真人分層驗收**

- 工作包：W7；owner 能力：`language_geo_acceptance`；獨立 reviewer：`independent_language_geo_acceptance`。
- 硬依賴：`VCS-DBQA-001`、`VCS-INTEGRATION-001`、`VCS-EVAL-001`。
- 交付：在 F 跑 M/G 全組：不同口音/年齡/噪音、台語理解/輸出、路口便當店/對街/後門、無手機、跨 task 候選。 可信 provider/道路/入口/產品 ODD 及真人標註；完整 cohort 分母及失敗案例公開。
- 完成判準：理解、輸出、關鍵回讀、地點與可上車資格分開統計。 synthetic/replay/真人及資料缺失清楚標記；不能從好聽 demo 推論所有電話可用。 本任務指派的必需案例須在同一 F 通過才可 record assigned_cases_passed_on_f；failed/blocked/not_run 的報告可交審但不構成完成，保留 acceptance/blocker。RELEASE 另須全86案例所需層級通過。
- 重用：EVAL 語料協定、LANGUAGE collector 及 GEO 正式路徑。
- 清理：
- VA 追溯：VA-M01、VA-M02、VA-M03、VA-M04、VA-M05、VA-M06、VA-M07、VA-M08、VA-G01、VA-G02、VA-G03、VA-G04、VA-G05、VA-G06、VA-G07、VA-G08、VA-G09、VA-G10、VA-G11；葉子不是完整語音驗收結論。
- 既有可寫範圍：不改產品/repo 檔；在既有受控 artifact 位置保存驗證證據與 hash。

### VCS-RELEASE-001

**協調切換、回復演練與完整服務收證**

- 工作包：W6/W7；owner 能力：`release_acceptance`；獨立 reviewer：`independent_release_acceptance`。
- 硬依賴：`VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001`。
- 交付：彙整86案於同一 F 的狀態與未滿足條件，確認所有必要能力及營運門檻；部分通過不能宣布完整上線。 在既有授權發布流程暫停新 AI 進線、drain/人工接手、對帳 accepted 操作，部署一致版本並核對唯一入口後恢復。 回復/故障演練與真 cohort 容量、延遲、成本；僅用已驗證可讀新資料的完整版本回復。
- 完成判準：VA-A07/A08 真時序及資料不變量；不復活 classifier/legacy route、不重建一通一單索引。 記實際 deployed SHA、run、設定/profile/資料版本及與 F 的關係；產品 bytes 變動需重新凍結/驗證。 依現有發布授權與門檻執行；本規畫不是新的部署授權，也不新增排程/服務。 本任務指派的必需案例須在同一 F 通過才可 record assigned_cases_passed_on_f；failed/blocked/not_run 的報告可交審但不構成完成，保留 acceptance/blocker。RELEASE 另須全86案例所需層級通過。
- 重用：既有 deploy-dev/發布/監控/營運承接流程。
- 清理：
- VA 追溯：VA-A07、VA-A08；葉子不是完整語音驗收結論。
- 既有可寫範圍：不改產品/repo 檔；在既有受控 artifact 位置保存驗證證據與 hash。

## 7. 53 項盤點與19工具沒有漏分工

盤點行的 owner 負責交付其處置；COMPOSE 負責正式 caller 接通，CLEANUP 對全部53項確認相依閉合。N05 分 registry 定義及 provider catalog 切換；I18 分 metrics 與 confirmation evidence。多個 owner 對應的是具名不同責任/先後交接，不是平行雙寫同一檔。

| 盤點 ID | 實作責任 |
| --- | --- |
| I01 | VCS-CONTRACT-001 |
| I02 | VCS-CONTRACT-001 |
| I03 | VCS-COMPOSE-001 |
| I04 | VCS-COMPOSE-001 |
| I05 | VCS-COMPOSE-001 |
| I06 | VCS-COMPOSE-001 |
| I07 | VCS-STATE-001 |
| I08 | VCS-COMPOSE-001 |
| I09 | VCS-AUDIO-001 |
| I10 | VCS-COMPOSE-001 |
| I11 | VCS-COMPOSE-001 |
| I12 | VCS-STATE-001 |
| I13 | VCS-STATE-001 |
| I14 | VCS-STATE-001 |
| I15 | VCS-AUTH-001 |
| I16 | VCS-CONFIRM-001 |
| I17 | VCS-STATE-001 |
| I18 | VCS-STATE-001、VCS-CONFIRM-001 |
| N01 | VCS-COMPOSE-001 |
| N02 | VCS-COMPOSE-001 |
| N03 | VCS-COMPOSE-001 |
| N04 | VCS-CONTRACT-001 |
| N05 | VCS-CONTRACT-001、VCS-COMPOSE-001 |
| N06 | VCS-OPENAI-001 |
| N07 | VCS-GEMINI-001 |
| N08 | VCS-TRANSPORT-001 |
| N09 | VCS-HANDOFF-001 |
| N10 | VCS-PBX-001 |
| N11 | VCS-PBX-001 |
| N12 | VCS-COMPOSE-001 |
| N13 | VCS-HANDOFF-001 |
| N14 | VCS-RECORDING-001 |
| N15 | VCS-RECORDING-001 |
| N16 | VCS-AUTH-001 |
| N17 | VCS-RAG-001 |
| N18 | VCS-LANGUAGE-001 |
| N19 | VCS-GEO-001 |
| D01 | VCS-COMPOSE-001 |
| D02 | VCS-CHANGE-001 |
| D03 | VCS-ORDERCORE-001 |
| D04 | VCS-BOOK-001 |
| D05 | VCS-BOOK-001 |
| D06 | VCS-QUERY-001 |
| D07 | VCS-ORDERCORE-001 |
| D08 | VCS-ORDERCORE-001 |
| D09 | VCS-CASE-001 |
| D10 | VCS-COMPOSE-001 |
| D11 | VCS-REFUND-001 |
| D12 | VCS-AUTH-001 |
| D13 | VCS-CALLBACK-001 |
| U01 | VCS-UI-001 |
| U02 | VCS-UI-001 |
| U03 | VCS-UI-001 |

| 工具 | 功能 owner；正式接線統一為 COMPOSE |
| --- | --- |
| `resolve_location` | VCS-GEO-001 |
| `search_service_knowledge` | VCS-RAG-001 |
| `begin_identity_verification` | VCS-AUTH-001 |
| `complete_identity_verification` | VCS-AUTH-001 |
| `list_bookings` | VCS-QUERY-001 |
| `get_booking` | VCS-QUERY-001 |
| `get_operation_status` | VCS-QUERY-001 |
| `prepare_booking` | VCS-BOOK-001 |
| `prepare_booking_change` | VCS-CHANGE-001 |
| `prepare_booking_cancellation` | VCS-CHANGE-001 |
| `present_confirmation` | VCS-CONFIRM-001 |
| `respond_to_confirmation` | VCS-CONFIRM-001 |
| `prepare_customer_case` | VCS-CASE-001 |
| `get_customer_case` | VCS-CASE-001 |
| `prepare_refund` | VCS-REFUND-001 |
| `request_handoff` | VCS-HANDOFF-001 |
| `get_handoff_status` | VCS-HANDOFF-001 |
| `cancel_handoff` | VCS-HANDOFF-001 |
| `prepare_callback` | VCS-CALLBACK-001 |

## 8. 驗收責任、同一候選與外部資源

每個 VA 有一位完整驗收責任者，component owner 可以提供證據但不自行改成整體 pass。JSON 的 `acceptance_case_owners` 逐案列出86個 ID。

| 完整驗收 owner | 案例範圍 | 件數 |
| --- | --- | ---: |
| DBQA | R02/R04/R07/R08、A06 | 5 |
| INTEGRATION | R01/R03/R05/R06、A01/A02/A04/A05 | 8 |
| JOURNEYQA | L01–L09、B01–B12、C01–C12、S01–S05 | 38 |
| TELEPHONY | H01–H12、R09 | 13 |
| LANGGEOQA | M01–M08、G01–G11 | 19 |
| CLEANUP | A03 | 1 |
| RELEASE | A07/A08 | 2 |

STATE/CONFIRM/ORDERCORE 等更改資料或交易的 component 仍須完成自己的正式 DB/既有 caller 回歸；不能用「DBQA 以後會做」省略它們原本必要的 candidate gate。下游 DBQA 重點是整合候選 F 的全體不變量；兩者責任不同，不互相循環依賴。

CLEANUP 的實際 merge SHA 定義為 F；merge 後在原 task evidence 記 full source SHA、schema/config/profile、migration/環境與測試資料版本，repo 文件不預填自身最終 SHA。驗證任務只產生對應 F 的受控 evidence，不改產品、不為報告製造空 PR；既有 noncanonical lifecycle 的 candidate=not_applicable 不影響 evidence 必須引用 F 實值及設定 hash。

DBQA/INTEGRATION/JOURNEYQA/TELEPHONY/LANGGEOQA 必須將其指派的必需案例在同一 F 跑通，才可記錄 `assigned_cases_passed_on_f` 並完成依賴；只有 failed/blocked/not_run 報告不等於驗收完成。READINESS 可以交未知項而完成盤點，但不能因此解除後續外部 gate。RELEASE 必須核對全86案例所需層級，partial/未執行不能冒整體通過。

若產品修正，交原 owner 原任務處理，重新凍結 F2，原 reviewer 按既有流程重開受影響驗收並列必要重驗項；不拿 F 的綠燈冒稱 F2 通過。

真電話並行需各自 call/session/task/action/資料 namespace，不能同時搶同一號碼、同一訂單、同一退款、同一客服席位或重載同一 PBX。依實際 carrier CPS/並發、模型 session/額度及 reviewer 能力分配；資料/媒體資源不足只排隊該資源，不把全部工程線擋住。

## 9. 給接手 agent 的共用指令

先讀 `AGENTS.md`、`AI_COLLABORATION_GUIDE.md`、本文件、manifest 及你的 `task_spec_ref`。核對 active task board 的 owner/reviewer、依賴、來源 SHA 和實際 scopes，從最新可用基準建立隔離 task worktree。沿原模組實作、重用已核對能力，只改自己的檔案。缺共享變更就向該 owner 提出具體 delta，由 Supervisor 更新原 task；不要自建第二入口、私有 registry 或新的兼容層。

按任務範圍做真實可重現的正反例及必要回歸。所有長檢查設 timeout；本 VM 不跑產品/DB/PBX/browser test server。`test_commands` 內具體的 unit 檔是待實作的命名範圍，不代表現在檔案存在；需要 hosted 的描述是執行規格，不得貼成本機 shell 命令。實際命令、退出碼、candidate SHA、證據與未驗項寫回原 task artifact。

交接先核對已推送 candidate 與 PR head 一致，再走既有 handoff；reviewer 唯讀審同一 SHA，CI/merge/acceptance 使用原流程。葉子的 `done` 只表示本任務交付，不表示語音客服整體完成；完整能力以本文件§8及 target acceptance 的證據判定。

## 10. 本次文件更新的驗證

本次核對33個唯一 ID、全部依賴存在且無循環、平行任務寫入範圍不重疊、53項盤點與19工具均有 owner、86案例各有且只有一位完整驗收責任者，以及 task anchors/JSON/相對連結。這些是任務規格檢查，不是產品驗收。沒有啟動 supervisor、修改 machine task board、派出產品實作、啟動服務或部署。
