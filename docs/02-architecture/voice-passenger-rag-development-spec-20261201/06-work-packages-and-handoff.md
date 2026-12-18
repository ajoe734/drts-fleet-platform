# 06｜工作分解、任務對照與 Codex 交接

本頁把 [01–05](README.md) 轉成實作順序、檔案責任與交付條件。這些階段是工程分解，**不是新 task board，也不是重新分配既有任務**。盤點固定於 `75b908d7cb138d1c428877c3e2abe161fa3a4538`；正式任務狀態、後續合併的程式及實測結果仍須在施工時讀回。

本版新增文件的正式審查狀態為 **pending**。同一模型家族的代理協作、內容檢查或自我檢查不等於正式跨家族審查；不得沿用原設計的 reviewer 名稱代簽本版。

## 1. 實作時固定的契約

為避免不同 owner 各自實作出不相容版本，以下事項以本套文件為單一規格，調整時需同步契約、範例、測試及驗收對照：

| 項目 | 本版固定要求 |
| --- | --- |
| 工具 | `search_service_knowledge`；模型 arguments 只有 strict `{query}`，上限 500 字元；scope 從可信 session/context 取得 |
| 結果 | `passenger-knowledge-result.v1`；僅 `grounded`、`no_answer`、`conflict`、`out_of_scope` 四種 status；基礎設施／授權錯誤走 execution error |
| 結果大小 | 最多 6 筆 evidence，總 evidence text 最多 4,000 Unicode 字元；單次播出選一個完整核准 answer unit |
| 檢索分層 | PostgreSQL FTS＋版本化中文分詞；lexical 不依賴 embedding 表；pgvector 先 `vector_exact`，再以 RRF 組成 `hybrid` |
| 候選設定 | lexical 40、vector 40、RRF 常數 60、最終最多 6；是需量測的起始值，不是實績；ANN/reranker 預設不啟用 |
| Embedding | profile/dimension/input hash 固定；1536 維雲端 baseline 與 1024 維 OSS 對照分開；同維度不代表可混用 |
| 權威狀態 | `partition_head`、active release、corpus epoch、scope/mapping/route 版本、revocation 與 policy time 以 primary DB／既有權威來源為準 |
| 核發交易 | evidence 與 playback permit 各自在同 partition-head 鎖／CAS 交易內重驗並持久化，與 publish/revoke 有可證明先後序；不能 read-unlock-issue |
| Evidence 期限 | 最多 30 秒，不跨來源有效期／必要條件變更；既有 session、lease、input/media epoch 失效即拒絕 |
| 政策播報 | 第一版播放經聽校的 immutable answer-unit 音訊，核對文字／音訊 hash、GCS generation、語言與 codec；不是每通電話人工核准 |
| Playback permit | worker-only；綁定 task、session/lease、answer unit、epoch/generation；預設取得後 2 秒內開始，單一完整單元最長 15 秒，`stopBy` 不超過 evidence／來源界線 |
| 原生語音 | native audio 是理解與一般對話主路徑；文字 query/JSON/evidence 是工具資料；`validated_native` 政策播報預設關閉 |
| 交易 | RAG、answer unit 完播、PBX marker 皆不是乘客確認；地址、價格、訂單、派遣、ETA、建單依既有權威工具與 durable receipt |

詳細欄位及狀態相依關係見 [04](04-api-and-native-voice.md)，SQL 與發布規則見 [02](02-data-and-ingestion.md)，演算法見 [03](03-retrieval-and-answer-policy.md)。本頁不另創近似欄位、第五種 status 或另一組 top-k。

## 2. 既有任務的精確盤點

舊 [unattended voice manifest](../../../tools/task-dispatch/manifests/unattended-voice-booking-20260906.json) 有 **29 張任務**，ID 為 `UV-EXEC-001` 至 `UV-EXEC-029`，對應 **32 個不同 FR、48 個不同 AC**。「32」不是任務數。

新 [native voice manifest](../../../tools/task-dispatch/manifests/voice-native-sip-gcp-20261130.json) 有 **17 張規格：15 張 repo 工程、2 張外部工作**。其中 `UV-RAG-001..004` 與 `UV-PBX-001` 已在版本庫定義。Manifest 的 `initial_status` 是初始化規格，不能拿來宣稱 canonical task 目前 backlog、完成或尚未登錄。

| ID | 原固定交付 | 正式依賴 | 本版增加／細化的內容 |
| --- | --- | --- | --- |
| `UV-RAG-001` | Passenger corpus、審批版本、可信 scope/日期過濾、中文 lexical/alias | 無 | 版本化 FTS、完整 ingestion、answer units/audio、exact vector/hybrid、release/head/outbox、管理操作；原 acceptance 尚未涵蓋全部新增工程 |
| `UV-RAG-002` | 唯讀 knowledge tool、可信 call scope、bounded evidence/audit | `UV-RAG-001`、`UV-PBX-002` | 固定四狀態契約、durable context resolver、issuer/worker 全接線、evidence repository、playback authorization；controller 可寫範圍需補 |
| `UV-RAG-003` | intent/capability router、播報前 evidence guard、安全回覆／轉人工 | `UV-RAG-002`、`UV-NATIVE-003` | 核准 answer-unit 音訊、最終 sink fence、permit、撤回/語言/條件變更、正常 composition 驗證 |
| `UV-RAG-004` | 中文 holdout、precision/recall、安全量測、是否增補向量 | `UV-RAG-003` | 三種檢索模式、分層模型/profile、split/hash、真 PG/pgvector、音訊及發布競態、品質/成本/latency 對照 |

`UV-RAG-001` 原規格明寫未有量測不加向量服務，`UV-RAG-004` 原規格以同一 holdout 再提出向量需求。本版使用者接受的 **pgvector/hybrid 是要實作的目標**，lexical baseline 仍要保留；向量啟用乘客流量由評測決定。不能藉「等評測」略過 vector adapter，也不能直接覆寫原任務 hash 來擴張既有 acceptance。

下游 `UV-PBX-004` 依賴 `UV-RAG-003`，`UV-NATIVE-004` 依賴 `UV-RAG-004`；`UV-LIVE-002` 依賴 `UV-LIVE-001`、`UV-PBX-004`、`UV-NATIVE-004`。本頁不刪除正式依賴；corpus/契約可先獨立驗證，電話整合仍需原依賴完成。

### 2.1 四張任務的原始 write_scopes

以下逐項抄錄固定 manifest 的範圍，用來辨認缺口；列出的新路徑不表示已存在。

**UV-RAG-001**

- `apps/api/src/modules/voice-passenger-knowledge/`
- `infra/migrations/`
- `tests/unit/voice-native-sip-gcp/uv-rag-001.test.ts`

**UV-RAG-002**

- `apps/api/src/modules/voice-booking/voice-tool-gateway.service.ts`
- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `apps/api/src/modules/voice-booking/voice-booking.module.ts`
- `apps/api/src/modules/voice-booking/voice-policy.service.ts`
- `apps/api/src/modules/voice-passenger-knowledge/`
- `packages/contracts/src/unattended-voice.ts`
- `tests/unit/voice-native-sip-gcp/uv-rag-002.test.ts`
- `packages/contracts/src/voice-dialogue.ts`
- `apps/api/src/common/auth/voice-capability.service.ts`

**UV-RAG-003**

- `apps/voice-media-worker/src/dialogue/intent-routing/`
- `apps/voice-media-worker/src/dialogue/reply-guard.ts`
- `apps/voice-media-worker/src/dialogue/dialogue-engine.ts`
- `apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts`
- `apps/voice-media-worker/src/server/`
- `tests/unit/voice-native-sip-gcp/uv-rag-003.test.ts`
- `packages/contracts/src/voice-dialogue.ts`

**UV-RAG-004**

- `tests/fixtures/unattended-voice/passenger-rag-holdout.json`
- `operations/verification/unattended-voice-rag-eval.mjs`
- `docs/04-uat/unattended-voice-passenger-rag-holdout.md`
- `tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts`

### 2.2 新增範圍應交 supervisor 對齊

| 新增／漏列範圍 | 為何需要 | 對齊方式 |
| --- | --- | --- |
| `apps/api/src/modules/voice-booking/voice-booking.controller.ts` | 現有 controller 手動建立 domain ports；只改 module 不會接上新 runtime | 補工具接線 owner 的正式 scope，並測 controller→gateway→port |
| Voice-specific resolver/runtime/playback controller 新檔 | 核心 knowledge module 不反向 import VoiceBookingModule；session authority 在 voice 層解析 | 明列新增檔名與 DI owner，防止循環依賴／無呼叫端 service |
| `apps/api/src/app.module.ts`、API RBAC/error catalog、DTO/API client/OpenAPI 實際路徑 | 管理 API/module 的啟用、權限與契約不能只藏在模組內 | 先查既有註冊方式；需要變更的精確路徑再寫入正式 scope |
| `apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts` | 有獨立的五工具表，必須和 canonical schema 同步 | 與 `UV-NATIVE-001/004` 的 provider owner 協作，不平行覆寫 |
| `apps/voice-media-worker/src/language/language-router.ts` | 語言 aliases、核准 locale 與當次選擇 revision | 與 native/language owner 約定單一變更歸屬 |
| API/worker package manifest、`pnpm-lock.yaml`、ingestion entrypoint/映像 | 中文分詞/parser/embedding client、獨立 job 部署與建置 | 僅新增實際需要的依賴；鎖版本、binary/license/SBOM；不可借其他任務 scope 偷改 |
| 管理應用的新知識頁與 API client | 04 要求的匯入、預覽、審核、發布/readback、撤回/audit | 由 supervisor 決定使用既有管理應用的確切 routes/owner；不是只交 SQL 指令 |
| 新 hosted DB suite、split fixtures、CI job | 真 pgvector/role/transaction/索引行為超出四個 unit 檔 | 為驗證工程明列寫入路徑、隔離 DB、權限與證據 |
| GCP job/IAM/secret/部署與監控設定 | API 既有 workflow 不自動建立 ingestion job 或 knowledge 權限 | 與 infra/deploy owner 對齊；外部操作另依已確認授權 |

這些是具體缺口，不是要求使用者再批准已接受的設計。Supervisor 應讀 canonical task 的狀態、candidate SHA、既有完成證據，依正式程序登錄規格差異：未完成工作接續原依賴；已完成／封存工作保留歷史，以可追溯的後續規格承接新增內容。不要重用封存 ID、另開平行任務板或手改 canonical JSON。

## 3. 分階段實作與驗收證據

階段編號只表示建議施工順序。可以在固定契約後平行進行獨立模組，但同一檔案／migration 編號／task lifecycle 由單一 owner 協調。只有 repo 工程與注入式測試可在此 VM 進行；需要 PostgreSQL、Asterisk、產品 server 或電話的驗證放在授權環境。

| 階段 | 主要實作 | 檔案映射 | 進入下一階段的證據 |
| --- | --- | --- | --- |
| 0：基線與差異登記 | 重讀最新 dev/AGENTS/canonical board，確認本版與已完成工作差異、scope 與依賴、migration 編號、runtime constraints | 本套規格、原 manifest/dispatcher 只讀；正式變更紀錄按 supervisor 流程 | baseline/candidate SHA、task/spec hash 對照、准許檔案清單、未解 blocker；不靠猜測寫 done |
| 1：契約與 authority | strict proposal/result/error/scope、四狀態、schema/examples、durable KnowledgeScopeResolver、API/worker capability | contracts；API voice auth/domain ports；knowledge module 的 types；新增 voice runtime/resolver | unknown fields/偽造 scope/跨 session/缺 mapping/舊 epoch 負向測試；型別通過；authority 無 fixture fallback |
| 2：資料與 ingestion | 獨立 schema、不可變來源/chunks/answer units、lexical/embedding profile、GCS generation/hash、job lease/idempotency、parser/分詞 | 新 `infra/migrations/V<next>__*.sql`；`voice-passenger-knowledge/{knowledge.repository.ts,knowledge-ingestion.service.ts,parsers/,chunker.ts,lexical-normalizer.ts,embedding-port.ts,embeddings/}`；新增 job entrypoint | 真 migration/role 證據另列；unit 測 partial write/crash/retry、掃描文件 needs_correction、例外/否定不被切掉；不同 profile 不混用 |
| 3：管理與原子發布 | 受控管理 API/UI、審批/音訊 QA、release preflight/publish/revoke/rollback、outbox/audit、evidence/permit 持久資料 | `knowledge-publication.service.ts`、`knowledge-admin.controller.ts`、`knowledge.module.ts`；核准的管理 UI/client；schema repositories | draft 不可查；來源/音訊/索引未全 ready 不發布；相同 idempotency readback；兩實例 head 競爭與 revoke/rollback 不復活舊內容 |
| 4：lexical/vector/hybrid | 三種模式與 exact baseline、可信 SQL filters、RRF/去重、answer-unit eligibility、同交易 evidence issuance、快取 | `hybrid-retriever.ts`、`evidence-policy.service.ts`、repository/embedding adapters；evaluator 基礎 | 相同 scope/時間/profile 下可重跑；lexical 不 JOIN embedding；最終≤6、≤4,000 字元；overscope 高相似資料不能入 evidence；query deadline/cancel 有效 |
| 5：真實工具接線 | controller→gateway→domain port→knowledge；capability issuer/worker；status→action 與 prompt/context | 04 列出的現有 controller/module/tool ports/capability；worker coordinator/engine；native shared gate | Nest composition 與正常 worker 入口測試；每輪總工具預算及去重；零任意 URL/SQL/交易；late result 不影響現行 turn |
| 6：受控政策音訊 | playback authorization、head transaction、immutable asset readback、staging/fence、generation/lease/deadline、barge-in/revoke/flush | 新 voice playback controller/runtime；worker `server/voice-api-client.ts`、composition、media/output；與 native/PBX/recording owners 協作 | 觀察正常 output sink；拒絕音訊 zero bytes、wrong hash/locale/generation 不播；revoke/grant 前後序；GCS/flush failure 安全；模型 transcript 不能放行政策音訊 |
| 7：評測與正式整合 | locked holdout、三模式 ablation、真 PG/pgvector race/plan、hosted provider/音訊、負載/費用 | RAG004 fixtures/evaluator/UAT；新增 hosted integration suite；既有 voice regression | [05](05-evaluation-and-operations.md) 的分母、slice、品質/latency/成本證據；fixture、DB、模型、PSTN 分類；同一 candidate/config/corpus identity |
| 8：受控 rollout 與營運 | GCP readback、immutable publish、job/DB permissions、shadow/allowlist、kill/drain、回退/撤回演練 | 既有 API workflow 及正式增加的 infra/job/monitoring；PBX/GCS 遵原架構 | 實際 revision/digest、schema/corpus/profile readback；停止新 permit/舊 queue；保留 receipt；不復活 revoked content；外部 gate 符合原 UV-LIVE/028/029 |

### 3.1 每階段必備的交付格式

每個 candidate 附一份短交付紀錄，至少包含：

- task ID／正式規格版本、baseline SHA、candidate SHA、實際改動檔案與未改的依賴。
- requirements→實作函式／契約→測試案例→證據的對照，不只列檔名。
- 實際命令、exit code、test count、fail/skip/not_run，及執行環境。空集合成功不是完成。
- corpus/release manifest、source/answer/audio hashes、schema、lexical/embedding/retrieval/model profile 的 identity。
- 失敗／競態測試的事件順序、預期拒絕點、實際 DB readback 或 output sink 觀測。
- 尚未完成的外部條件、已確認授權範圍、具體 blocker 與下一個責任人；沒有外部環境就標 not_run。
- 回退方式、相容性與剩餘風險；正式審查紀錄需出自實際 reviewer。

「套件安裝成功」「TypeScript 編譯通過」「存在一個 retrieval class」不能替代已接線、真正的 DB 隔離或政策語音驗收。使用者要的是能正確、受控回答的電話服務，不是可獨立展示的 RAG demo。

## 4. 固定來源與 task hash 的保護

[新 dispatcher](../../../tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py) 的 `verify_source()` 除確認 source commit 已合入最新 `origin/dev`，還有兩種 blob 比較：

1. dispatcher、manifest、上一波 dispatcher、`execution_ref` 的本地內容必須匹配 `--source-ref`。
2. 最新 `origin/dev` 的五份 `source_refs` 必須匹配 PR #3502 固定 head `abcf338b646fece884647c396a51e9271786ce1e`。

五份 pinned sources 為：

- `docs/02-architecture/voice-native-sip-gcp-architecture-20261130.md`
- `docs/02-architecture/voice-rag-and-dialogue-governance-20261130.md`
- `docs/03-runbooks/voice-native-sip-gcp-implementation-plan-20261130.md`
- `docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md`
- `docs/04-uat/voice-native-sip-gcp-architecture-review-20261130.md`

固定 execution ref 是 `docs/03-runbooks/voice-native-sip-gcp-execution-tasks-20261130.md`。`immutable_fields()` 把 source metadata＋完整 task JSON 形成 `task_spec_sha256`；`verify_materialized()` 又比對所有不可變欄位、`source_commit`，並拒絕 archived ID 重用。

因此在舊文件補一個 backlink，也可能讓後續 apply/verify 失敗；換新 source SHA 重跑則可能與既有任務的 source_commit 衝突。本套新文件只單向引用原文。實作人不得為繞過衝突而改 hash、清 task、放寬驗證器或重新初始化 board。

Supervisor 的規格 reconcile 必須保留舊來源、原規格與完成證據，明列新增 acceptance/write scopes，依正式流程記錄新的來源與依賴。需要修改 dispatcher 契約時應是獨立、可審查、有 migration/回讀測試的工具變更，不能附帶在 Passenger RAG 實作中。

## 5. 實際檔案狀態與測試入口

固定基線尚無 `voice-passenger-knowledge` runtime、RAG schema，以及 `tests/unit/voice-native-sip-gcp/uv-rag-001.test.ts` 至 `uv-rag-004.test.ts`。既有 manifest 的這四個 unit 路徑、Passenger RAG holdout JSON/evaluator/UAT 文件是 **待交付**，不是已存在並通過的測試。

既有 `tests/unit/uv-exec-012.test.ts`、`uv-exec-014.test.ts`、`uv-exec-026.test.ts` 可作受影響路徑的回歸；026 是 fixture，不是 OpenAI 連線證據。舊 `tests/integration/unattended-voice-postgres.integration.test.ts` 驗 voice booking/receipt 等既有領域，不能充當新 pgvector suite。

命令、已存在／待建立路徑、hosted DB 前提及 evidence class 已集中在 [05 的測試入口](05-evaluation-and-operations.md#7-已存在的命令與待建立的驗收路徑)。每次實作先驗檔案存在、確認 selected test count，避免用 API/worker 現有 `--passWithNoTests` script 當驗收。

以下 repo 級只讀檢查可作進場檢查；它們不登錄任務、不部署，也不證明產品能力：

```bash
git status --short
git rev-parse HEAD
git diff --check
timeout 60s python3 tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py --dry-run
```

正式 task materialization/verification 不屬於產品實作 worker 的自行處置。`--dry-run` 僅驗 manifest，不是 canonical board readback；不要在交付紀錄把它寫成已註冊 17 張任務。

## 6. 可直接交給 Codex 的完整交接內容

以下交接文字供下一位實作人使用；其中 task ID、candidate/base SHA 與允許範圍由 supervisor 注入真實值。不得把文字中的角色欄位當成授權或偽造 agent/reviewer 身分。

> 目標：依 `docs/02-architecture/voice-passenger-rag-development-spec-20261201/README.md` 與 01–06，實作 DRTS Passenger RAG，主方案為 PostgreSQL FTS＋pgvector exact/hybrid、可信 session scope、受控內容發布、唯讀 knowledge tool、核准 answer-unit 音訊及既有交易權限。你目前只執行 supervisor 指派且已對齊新規格的工作包。
>
> 先讀根 `AGENTS.md`、正式 task/spec hash、canonical task 狀態與允許的 write_scopes，再讀本套文件。以當下最新 origin/dev 的已確認基線開始，保留固定 SHA 盤點與現況差異。若已有等價實作，先檢查其呼叫端與證據，做必要增補，不複製第二個模組或重開完成任務。遇到新規格超出 task scope，向 supervisor 提供具體檔案/acceptance delta，接續可完成部分；不要另建 board 或再要求使用者重複批准已接受的設計。
>
> 契約：工具 arguments 僅 strict query；四 status 與 reason/action 相依關係依 04；最多 6 evidence／4,000 Unicode 字元。新增能力須完成 issuer、worker、guard、controller、domain port、module DI、contract、native tool whitelist 的整條路徑。模型不能提供 tenant/line/product/date/URL/SQL 或擴大 scope。未知 context 不能當 wildcard；brand 不當 tenant；語言別名與核准語言分開。
>
> 檢索：lexical、vector_exact、hybrid 三模式都要實作；中文分詞/aliases 與文件、query 同 profile。Lexical 不依賴 embedding 表。Vector 不同 profile/dimension 不混用；exact 作正確集合對照，ANN/reranker 先關閉。RRF 只排名，不是 confidence。所有 SQL、reranker 輸入、cache/evidence 都維持可信 scope、release、有效時間及 revocation。基礎設施失敗是 execution error，不假裝沒有政策。
>
> 發布：來源、answer units、必要索引與聽校音訊 ready 後才發布 release；approve/indexed/released 是不同概念。Publish/revoke/rollback、evidence issuance、playback permit 各使用同一 partition-head 序列化邊界，重驗及持久化在同交易內；不留下 read-unlock-issue。交易後 readback、audit/outbox、idempotency 與 crash retry 必須可證明。舊 release rollback 不得復活 revoked content。
>
> 語音：native audio 維持主路徑；policy query 前生成的聲音不能追溯放行。第一版政策用核准 immutable audio asset，驗來源/文字/音訊 hash、generation/locale/codec；permit 是 worker-only。Evidence 最長30秒，permit 預設2秒內開始、完整單元最長15秒，受 expiry及來源界線限制。每次 queue write 檢查 owner、generation與截止時間。模型 transcript 不是波形內容證明，validated_native 預設關閉。插話/撤回/轉接清本地queue並flush PBX，已播音訊無法追回；量測新grant禁止與在途停止兩種邊界。RAG 不產生booking confirmation或交易承諾。
>
> 驗證：先跑精確檔案、受 timeout 約束的 unit/contract/typecheck；不得 `--passWithNoTests`、缺 DB skip成綠燈或以fixture報真實latency。真PG/pgvector須在授權隔離環境，用正式migration及role、兩instance競爭與readback；新的suite與配置先納入正式scope。語音測試走正常composition到sink，注入late audio、wrong epoch、bad hash、text/audio mismatch、revoke/permit race；觀察實際bytes與DB結果。依05分build/tune/locked test、case family隔離、人工標籤、top-6與分母；fixture/hosted DB/model/PSTN各自標記。
>
> 環境：此VM只做supervisor/worker、Git與repo級檢查，不啟動產品server、PostgreSQL、Asterisk、Docker Compose或browser/E2E server。既有API使用Cloud Run，SIP/RTP在專用GCE；背景ingestion獨立job，別阻塞即時通話。GCP/模型/電話動作按現有授權與外部gate執行；缺條件留下精確blocker，不自行假造live成功。不要把憑證存在或文件提案視為實際資源/費用授權。
>
> 保護既有規格：不改五份pinned source docs、舊execution ref、manifests、dispatchers、canonical task JSON或既有完成證據。需要規格修訂交supervisor正式reconcile，不篡改hash、不重用archived ID、不繞過驗證。新增依賴只改核准檔案，鎖定版本，留license/binary/SBOM與建置相容性證據。
>
> 交付：回報真實baseline/candidate SHA、改動與作用、測試命令/exit/count、requirements映射、corpus/schema/profile identities、hosted或fixture evidence class、未完成與風險、回退及下一步。PR清楚說明問題、修改及 resulting behavior。正式review狀態以實際流程為準；同家agent協作不宣稱cross-family，未完成審查標pending，不虛構簽名或審查人。

## 7. 施工前可查證與需取得的資料

這些資料分開追蹤，不以尚缺外部條件阻擋所有 repo 工程：

| 資料 | 責任與處理 | 缺少時的具體行為 |
| --- | --- | --- |
| canonical task 狀態、完成證據、可寫範圍 | supervisor 從正式 runtime 讀回 | 不猜 done/backlog；提出 spec delta，保留已完成成果 |
| tenant/brand/line/route/product/area 映射 | backend owner 核對既有 durable schema與權限 | 以合成負向案例開發resolver；runtime缺authority拒絕，不改全域搜尋 |
| 正式政策、有效期、條件、審核人與語言 | 內容負責人提交並核准 | synthetic fixtures可先開發；正式corpus不可由模型杜撰 |
| 聽校資產、locale/codec與保留規則 | 內容/語音owner建立可稽核QA與private storage | 政策不開放乘客音訊；不以provider transcript代替聽校 |
| 現行Cloud SQL版本/vector可用版本/連線與role | 授權infra owner做readback；不沿用過時project假設 | 真DB整合記not_run；unit與SQL契約仍可完成 |
| Embedding/model帳號、費用、資料處理 | 使用已確認授權；將profile與usage來源固定 | 可用注入式transport測協定，不產生虛構品質/成本實績 |
| Hosted DB/provider/DID/PBX及pilot範圍 | 依UV-LIVE-001/002與原028/029接續 | 不自行開通、打電話或升級營運；保持外部gate與具體blocker |
| 正式review與release | 實際候選SHA、審查流程及不可變部署來源 | 本文件狀態仍pending；不得借用原PR或同家review簽核 |

完成所有 repo 工作後，交付的應是可在授權環境重跑的候選與證據要求；外部環境完成後再補同一版本的實測。文件發布、程式合併、task完成、模型可用、真電話驗收及營運放行，各自都有獨立可查的證據。
