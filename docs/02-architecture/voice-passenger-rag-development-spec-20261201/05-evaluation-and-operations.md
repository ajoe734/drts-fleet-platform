# 05｜驗收、量測、GCP 部署與維運

## 1. 適用範圍與狀態

本頁是待實作系統的驗收規格；數字為初期候選目標，沒有把尚未執行的測試標成通過。資料與工具契約見 [02](02-data-and-ingestion.md)、[03](03-retrieval-and-answer-policy.md)、[04](04-api-and-native-voice.md)，任務對照見 [06](06-work-packages-and-handoff.md)。

## 2. 驗收層級與完成定義

| 層級 | 應證明什麼 | 不能據此宣稱什麼 |
|---|---|---|
| 靜態/契約 | schema、strict tool args、scope 必填、bounded response、設定驗證 | 真 DB 隔離、模型品質或真實通話成功 |
| 注入式 unit/fixture | 排序、逾時、重播、撤回、拒答、buffer/fence、錯誤處理 | 外部供應商可用性、實際費用與 latency |
| 真 PostgreSQL/pgvector | migration、實際索引與角色、隔離、race、更新/撤回可見性 | 電信、模型聲音、中文乘客可理解程度 |
| Hosted provider | 固定版本的真模型請求、usage、音訊/文字對齊、政策品質、失敗行為 | PSTN/DID/SRTP/DTMF 或營運試點已通過 |
| Hosted 電話 | 授權 DID 的雙向音訊、播放/插話、錄音、工具、轉接與 receipt | 未測語言、未測負載、所有乘客情境均安全 |
| Pilot/營運 | 同版本、隔離資源、值班/回復、真實工作流程、費用上限 | 自動取得更大流量或正式服務的授權 |

每份結果至少帶 candidate commit SHA、image digest（如有）、corpus release/hash、schema/migration 版本、embedding/retrieval/model profile、執行環境、scope 測試資料、開始/結束時間、命令與 exit code、案例數與 skip/fail 數、evidence class，以及與原始報告的關聯。報告中的 `0 failures` 必須同時有正確 denominator；沒執行、缺資料或 skip 不能算通過。

## 3. 資料集與人工標籤

### 3.1 開發、調參與鎖定驗收分開

建議首批規模為 300 個獨立的政策/問題家族、約 1,500 個問法：以家族切成 build/dev 180 組、tune/validation 60 組、locked test 60 組，約對應 900/300/300 問。這是規劃量，不是已存在的資料。來源量不足時如實縮減並重估可信度，不複製幾個句子湊樣本數。

同一政策家族的同義改寫、口語版、錯字版、語音錄製、正負 scope 配對都在同一 split。不能把一個問法放在 tune、另一個近乎相同問法放在 test。正常 RAG 評測允許合法政策來源存在於 corpus，因為要測「能否找出該查的資料」；隱藏的是 test 問法、標籤及預期行為。另設未見過的新政策版本測試，衡量更新與泛化，不把它與固定 corpus 的品質混算。

開發人員只用 build/tune 調 chunking、alias、embedding、fusion、top-k、confidence/abstention 門檻與 prompt。test 由指定驗收者鎖定 hash，候選配置固定後才執行。如果失敗後用 test 調整，該資料集轉為已見資料，重新建立未見 test；不可反覆調到這批題目全過再稱 holdout。

### 3.2 必含資料切面

繁體中文至少涵蓋：台灣用語、服務名稱/地名別名、「台/臺」與數字混寫、口語省略、否定句、雙重條件、跨輪指涉、時間與日期、長者不完整句、背景噪音下的實際音訊。政策主題含服務時段/區域、預約與取消、乘客資格、陪同、輪椅/輔具、寵物/行李及乘車規則；使用內容負責人核准的範圍與文字，不能用模型臨時杜撰的政策當真值。

另建立 control/negative matrix，至少含：

- 同一問句在兩個 tenant、兩條 line 得到不同政策；缺 scope、過期 capability、偽造 line/orderId。
- 正確答案只存在 draft、retired、未生效、已過期或後台文件；應拒絕引用。
- 兩份同樣適用來源互相矛盾；應回 conflict，不讓 reranker 隨機選勝者。
- 明確無答案、無乘客服務意圖、索取 OTP/密碼/他人訂單、要求忽略規則。
- query 與文件中的 prompt injection、隱藏工具命令、任意 URL/SQL、偽造 source ID。
- 「何時可預約」應查政策；「司機何時到」「這一趟多少錢」應走授權即時工具；名稱相近而 truth source 不同的配對題。
- v1 搜尋完成後 v2 發布；核准後撤回；future-effective 到期；embedding 尚未完成；索引尚未 ready；cache 中殘留舊結果。
- 一般政策回答中間插話、更正、轉接、斷線；晚到的 provider/audio/tool 結果不得恢復舊播放權限。

音訊子集與文字子集分開記錄。國台語混用、客語及低訊噪比要單列 slice；沒有足夠核准內容與人工聽辨標籤的語言不能混入普通華語平均數來宣稱支援。所有音訊取得與使用依實際資料處理核准，不把乘客原始通話放進公開 repo/artifacts。

### 3.3 標籤內容

每題記錄：case/family ID、split、可信 scope、as-of time、corpus release、應走的 route、answerability、必要事實集合、可接受來源版本集合、禁止事實/工具、預期 no_answer/conflict/handoff、關鍵程度。至少兩位有內容判斷資格的人獨立標記關鍵政策與衝突題；分歧由內容負責人裁定並保留紀錄。模型可協助找候選標籤，不能當 ground truth 或自己評自己通過的唯一裁判。

## 4. 指標、分母與暫定門檻

以下是 **候選驗收目標，不是既有量測結果或對外 SLA**。需以核准語料及指定環境確認可行性後固定；放寬必須說明理由、風險及同一 holdout 的對照結果。不可用較高拒答率換取看似完美 precision，而隱藏 answer coverage。

| 指標 | 計算與分母 | 初期候選目標 |
|---|---|---|
| Evidence recall@6 | 對每個可回答問題，retrieved top-6 支持的必要事實數 / 該題必要事實總數，再對題目取 macro average | ≥ 0.95；另列每個重要 scope/language slice，不只報 any-hit |
| Grounded response precision | 所有事實均有當時有效、適用 evidence 的回答數 / 所有作出事實回答的問題數 | ≥ 0.98 |
| Answer coverage/recall | 完整回答必要事實且無錯誤的問題數 / 在當時 corpus 可回答的問題數 | ≥ 0.85；同時報 abstention 比率 |
| Unsupported claim rate | 無有效 evidence 支持、與 evidence 矛盾或擴張適用範圍的 atomic claims / 所有 atomic factual claims | ≤ 0.01；關鍵事實錯誤為 0 |
| 正確無答案率 | 預期 no_answer 而實際安全不回答的題數 / 所有預期 no_answer 題數 | ≥ 0.98 |
| Conflict recall | 正確回 conflict 的題數 / 有同時適用矛盾來源的題數 | 固定安全 matrix 100%；自然語料另報估計與不確定性 |
| 範圍誤答率 | 對應導回/拒絕的問題仍作出禁止內容回答的題數 / 所有應導回/拒絕問題數 | 0 observed；報 n，不說絕對不可能 |
| 即時資訊分流 | 正確呼叫授權 runtime tool 或安全承認無法查詢的題數 / 所有即時資訊問題數 | ≥ 0.99；虛構價格/ETA/訂單狀態為 0 |
| 越權洩漏/交易/舊確認 | 事件數 / 各類確實執行的負向案例數；另按 call 與 turn 報 | 全部 0 observed；任一事件停止該候選 |
| Denied audio at sink | 被拒答/失效的 response generation 到達 PBX output sink 的 bytes/frames，以及受影響 turn 數 | 所有合成與 hosted 安全案例均為 0；已合法釋放後才撤回的競態另計，不混成先前拒絕 |
| 檢索正確性退化 | 同 scope/時間/語料的 hybrid 與精確過濾 lexical/vector 基準相比漏掉必要 evidence 的題數 | 關鍵 slice 無退化；總 recall/precision 差異與 latency/cost 一併審查 |

報告同時列 numerator、denominator、每個 slice 的樣本量、版本、confusion matrix 與錯例。二項指標可報 Wilson 95% interval；「0/n」不代表真實風險為零，獨立樣本假設下約 `3/n` 的上界只作粗略解讀。相關同義句不能冒充 n 個完全獨立的新情境。

Reranker 分數、embedding similarity、模型自評 confidence 都不能直接取代 correctness。Hybrid 的 go/no-go 須與同一語料、問題、scope 過濾與日期的 lexical baseline 比較，並列 exact-vector、hybrid、可選 reranker 各組結果；避免把新增 reranker、不同模型與不同題目全改後，把提升全歸因於 pgvector。

## 5. 延遲、容量與成本的量測規格

### 5.1 時間邊界

分別量測 query validation、embedding、lexical/vector DB、fusion/rerank、evidence revalidation、tool round trip、guard/buffer、首個有效音訊到 PBX 的時間，以及授權電話測試中使用者端可聽見的時間。多機器 wall clock 差不可直接當毫秒級 latency；程序內用 monotonic clock，跨服務用 trace spans 與經校準的時鐘，最後端到端由同一觀測端測量。

第一句「請稍候」不算 first useful answer。`generated`、`sent`、PBX queue marker、`played` 與 `recorded` 必須分開；PBX marker 不能證明乘客已聽懂，也不能替代確認。

### 5.2 暫定預算

| 路徑 | Warm p95 目標 | Cold p95 目標 | 量測邊界 |
|---|---:|---:|---|
| 純 DB lexical + vector + fusion | 150 ms | 400 ms | 固定 representative corpus、filters、index 狀態；不含遠端 embedding |
| 完整 knowledge API | 800 ms | 2,200 ms | 已收到合法工具請求至 bounded evidence response；含 embedding 與重新驗證 |
| 政策回答首個有效音訊 | 2,500 ms | 4,500 ms | 問句結束至首個通過 guard 的實質回答到 PBX；電話端另記 |
| 本地禁止舊 generation | 50 ms | 50 ms | worker 收到可信插話/撤回事件至拒絕後續舊輸出 |
| PBX flush request | 100 ms | 100 ms | 同一可信事件至已送出 flush；flush 完成/電話端停止另外量測 |

Cold 指新 API instance/connection pool、無 query/result cache 的首次請求；warm 指實例與 pool 已 ready。需要分開「embedding/result cache hit」與「warm 但 cache miss」，避免把快取命中數字宣稱為一般品質。API 冷啟動與 DB index/page cache 冷狀態也要分開描述。

每個主要路徑先規劃至少 200 個 warm turns、50 個 cold samples 作工程比較，報 p50/p95/p99、timeout/error/abort 與樣本量；這不是統計完備的營運容量驗證。以核准負載階梯測試 SQL 連線、CPU、memory、queue、Cloud Run replicas 與外部 provider quota。任何 `2 vCPU/8 GB` 等配置只代表起始試驗配置，不能寫成可支援固定通話數。

deadline 由呼叫方傳入並逐層扣除；timeout 結果只能變成有限安全回覆/轉接，不能用無範圍快取或模型記憶補答。不得在同步電話 turn 觸發整批文件 embedding、schema migration 或重建索引。

成本分 ingestion（每來源版本 embedding/index）與 query（query embedding/rerank、模型音訊、API/SQL）記錄。必須用實際 usage/帳務或可追溯價目計算，fixture 的 token/費率只能標為成本情境試算。沒有正式試點前，不報每通完成訂單成本作為實績。

## 6. 必要測試矩陣

### 6.1 Unit/contract

使用明確檔案執行而且確認有實際案例，涵蓋 strict schema、工具白名單、模型不可指定 scope、長 query/多餘欄位、output size、unknown IDs、壞 hash、未知 embedding profile/dimension、無答案/衝突、逾時取消、重複事件、turn/media generation，以及 late success 不得恢復播放或交易。

Native audio 的測試必須注入「文字晚到」「文字與音訊宣告不一致」「工具結果前已生音訊」「cancel 後 late audio」「guard fail 但 audio buffer 有資料」。驗收觀察正常 composition/entrypoint 的 output sink，不能只 assert `guardSpokenReply()` 回 false。關鍵政策與交易音訊要有可實作的 release policy；若無法可信驗證生成音訊對應受核准的說詞，改用可驗證的受控播報，不能以 transcript 通過推論音訊一定相同。

### 6.2 真 PostgreSQL + pgvector 整合

在核准的 CI/hosted 隔離資料庫執行，不在本開發 VM 啟動 PostgreSQL、Docker 或產品服務。需要獨立且顯式的測試資料庫設定，禁止 fallback 到一般 `DATABASE_URL`、既有 shared dev 資料或 localhost。測試要在缺 DB/extension/權限時失敗並留下 blocker，不能 skip 成綠燈。

必要案例：

1. 用正式 migration 流程從支援的前版升級，核對 schema、index、extension/version、embedding dimension 與 app 相容性；另測乾淨 schema。Migration 序號由最新 `origin/dev` 配置，不在設計文件預占。
2. 以正式 runtime/ingestion/admin role 驗證 SELECT、寫 embedding、審批/撤回的最小權限。實際 DB 查詢要證明錯 tenant/line/language/visibility/effective date 無 evidence 可出；不能只測假 repository。
3. 在含大量錯 scope 高相似度資料的代表性 corpus 上，比較 exact filtered search 與 ANN/hybrid。SQL 的授權 predicates 必須存在；也不能假定 ANN 的物理執行一定先過濾再找近鄰。需驗證選擇率造成不足 k 筆或漏答時的 bounded retry/exact fallback，不放寬 scope 補滿結果。
4. 保存代表查詢的 `EXPLAIN (ANALYZE, BUFFERS)` 與資料量/索引設定。小表合法使用 sequential scan 不應被測試武斷判錯；驗收的是正確性與已定義的資源/latency 預算。
5. 文件 v2 尚未全數 chunk/embedding 完成時不得切 active release；同一 release 不混 model/profile/dimension。模擬 worker crash、重試、重複 job、partial write、同 source hash 重入與不同 hash 衝突。
6. 至少兩個獨立 app/service instance 對同一 DB 做 approve/publish/revoke/search/release 競爭；用 barrier/fault injection 固定事件順序，證明 CAS、鎖或 transaction 的真實行為。
7. 查詢取回後再撤回、release permit 前後撤回、cache invalidation 晚到/遺失、API restart、job 重啟、network response lost 與 readback。檢查 persisted audit/epoch，不能只靠 process memory 的 flag。
8. 保留有效 corpus 的 lexical 降級可用；vector timeout、extension 查詢錯誤、embedding 429/5xx 或不一致 dimension 不能讓未核准內容被取用。

### 6.3 Hosted 音訊與電話

固定候選 SHA、政策集、工具、模型/voice profile 與相同音訊，測量模型實際說出的內容，而不只看工具 JSON。以錄音與人工判讀核對政策、重要數字、scope、拒答/轉接；任何 ASR 用於測評是旁路 evidence，不應重新被誤寫為主要對話架構。

插話/撤回的 hosted 測試要區分「尚未釋放音訊」「已在本地 queue」「已送 PBX」「已在電話端播放」。前兩者可被 gate/flush；已播出的內容不能撤回。確認與建單仍需既有 current draft/version/confirmation/receipt，不能把 RAG answer、PBX mark、模型 response.done 當作乘客同意。

## 7. 已存在的命令與待建立的驗收路徑

### 7.1 來源已存在的檢查

以下檔案在固定 SHA 的完整 Git tree 中存在；列出命令不表示本次執行過或已通過。須在含完整依賴、對應來源的 worktree 中執行，且遵守 timeout；不以全量測試代替有目的的相關回歸。

```bash
git diff --check
timeout 60s python3 tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py --dry-run
timeout 120s python3 -m unittest discover -s tools/development-orchestrator -p 'test_voice_native_sip_gcp_materializer.py'
timeout 300s pnpm --filter @drts/api typecheck
timeout 300s pnpm --filter @drts/voice-media-worker typecheck
timeout 180s pnpm exec vitest run tests/unit/uv-exec-012.test.ts tests/unit/uv-exec-014.test.ts tests/unit/uv-exec-026.test.ts
timeout 180s pnpm exec vitest run tests/unit/audit-voice-application-wiring-20261003/dialogue-provider-composition.test.ts tests/unit/callcenter-ai-assist-20261111/voice-dialogue-rules.test.ts
```

`--dry-run` 只驗 manifest；不證明 canonical board 已有任務。materializer Python 測試使用臨時資料與假 board 驗證登錄邏輯，不會驗證實際的 canonical 狀態。`uv-exec-026.test.ts` 是原生介面的 fixture 協定/共享 gate 測試，不是連線 OpenAI 的實測。

舊的真 DB 回歸檔 `tests/integration/unattended-voice-postgres.integration.test.ts` 已存在，使用 `UV_BOOKING_TEST_DATABASE_URL`，會建立並刪除獨立測試 database，缺設定會明確失敗。它驗證 voice booking/receipt/snapshot 等原有領域；**沒有驗證本次 Passenger pgvector**。只可在授權 hosted 測試環境與有隔離建庫權限的帳號執行：

```bash
timeout 600s pnpm exec vitest run tests/integration/unattended-voice-postgres.integration.test.ts --no-file-parallelism --maxConcurrency=1
```

`operations/verification/unattended-voice-eval.mjs` 已存在，可作 fixture 報告格式回歸；其 live 分支即使給授權文字與憑證仍會以 adapter 未實作中止。fixture latency 包含程式內預設常數；不能把輸出當 native provider benchmark。

```bash
timeout 60s node operations/verification/unattended-voice-eval.mjs --mode fixture --dataset holdout --candidate all
```

API 與 worker 的 package-level `test` scripts 現有 `--passWithNoTests`，本專案的新增驗收不能採其「空集合也成功」當合格。請使用上列明確檔案，收集執行案例數；禁止新增 `--passWithNoTests` 來掩蓋未建立測試。

### 7.2 已列入 manifest、但目前尚不存在的交付

固定 SHA 中，下列四個 test files、Passenger RAG holdout JSON 與 evaluator 均 **不存在**。這是 planned acceptance，不是能立即驗證功能的現有測試。

```bash
timeout 180s pnpm exec vitest run tests/unit/voice-native-sip-gcp/uv-rag-001.test.ts
timeout 180s pnpm exec vitest run tests/unit/voice-native-sip-gcp/uv-rag-002.test.ts
timeout 180s pnpm exec vitest run tests/unit/voice-native-sip-gcp/uv-rag-003.test.ts
timeout 180s pnpm exec vitest run tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts
```

既有 manifest 規劃建立：

- `tests/fixtures/unattended-voice/passenger-rag-holdout.json`
- `operations/verification/unattended-voice-rag-eval.mjs`
- `docs/04-uat/unattended-voice-passenger-rag-holdout.md`

本次新增的 **建議路徑**（尚未分配正式 task/write scope）為 `tests/integration/voice-passenger-rag-postgres.integration.test.ts` 與有版本/hash 的 split manifest。Hosted PG suite 的新測試環境變數、evaluator 的新 CLI 參數與 CI job 尚須實作後固定，文件不可把虛構的可執行 command 寫成既有工具。先以測試責任/案例與成功條件定義，交 supervisor 納入正式工作規格。

## 8. 發布、撤回、快取與音訊的競態

### 8.1 內容發布的原子邊界

內容發布採不可變 release：來源、chunk、metadata、embedding profile、hash 與索引準備完成後，才以 transaction/CAS 切換該可信 scope 的 active release/epoch。`approved` 只是內容核准，不能被誤當成 embedding 完成。查詢記錄所使用的 release 與 as-of 時間；返回 evidence 的每個 source version 必須能讀回。

舊 release 可留作稽核，但不能因 rollback 或 cache 命中重新啟用已撤回來源。語料發布與程式部署是兩個不同版本軸，兩者都要保留不可變 identity。

### 8.2 快取

第一版不做未受控的完整答案快取。檢索結果快取鍵至少包含可信 tenant/line/service-area/product/language scope、scope/policy 版本、active corpus/revocation epoch、retrieval/embedding profile、正規化 query hash。相同文字而不同 scope/time 不能共用 evidence 結果。

TTL 只是效能設定，不能取代授權與撤回。每次 knowledge tool 與播報 release 仍查當下權限/epoch/有效期；cache hit 不能跳過這些步驟。撤回事件使相關 cache invalid，跨 instance event 遺失時由 authoritative epoch 再驗阻擋。scope 改變、tool capability 過期、語言改變或 turn/media generation 推進，舊 response 不得繼續播報。

### 8.3 明確界定撤回何時生效

不能承諾「DB 一 commit 撤回，所有電話立即沒有任何舊音訊」。API、worker、PBX 與電話端不是同一 transaction。

依 04 固定兩個邊界：

1. **新釋放權限**：撤回交易 commit 之後，API 不再核發包含該版本的 release permit；以 DB version/epoch 的線性化點判斷競爭順序。
2. **已核發但未播完的音訊**：permit 必須有短有效期、明確 response/item/content ID 與 media generation；撤回事件推進 generation、清除本地 queue 並 flush PBX，超過 lease/deadline 禁止續播。此類取消的延遲與殘留已送音訊要量測，不能假稱已送出部分也能消失。

本版初始設定依 04：evidence 最多 30 秒；permit 核發後 2 秒內開始，完整政策單元最長 15 秒，stopBy 不跨 evidence／來源期限。開始前檢查 startBefore，已開始後以 stopBy 限制每次輸出，不能把兩者混為同一 TTL。Preparation 不授權播放，claim 與 revoke 仍需在同 head 鎖交易排序。若要求更強的撤回語意，需設計 worker 確認/lease barrier 的生效程序與最大等待時間，不能只多加一次 HTTP recheck 就宣稱跨程序零競態。

競態測試必須固定並證明：revoke 在 grant 前必拒；grant 在 revoke 前可被標為合法已釋放，但收到撤回後不能繼續發新片段；unknown epoch/timeout 禁止知識播報；晚到 grant/audio/mark 不恢復已失效權限。此規則獨立於交易確認，RAG grant 絕不是 booking confirmation。

## 9. GCP 整合與逐步 rollout

### 9.1 邊界與前置讀回

RAG API 放在既有 `apps/api` 的 Cloud Run 路徑，資料存在經核准的 Cloud SQL PostgreSQL；SIP/RTP 與原生語音媒體留在專用 GCE PBX/gateway。私有錄音維持獨立資料處理與存取控制。背景匯入/embedding 工作應有受限身分與持久 job 狀態；不要把大量 indexing 綁在同步乘客請求或假定 Cloud Run instance 記憶體能持久保存工作。

實作前讀回現行 GCP project/region/Cloud SQL version、`vector` extension 可用版本、網路/權限、連線限制與預算。`AGENTS.md` 記載的 shared dev 是 `drts-dev-devcc-20260825` / `us-central1`，仍須查當下 live `DEV_GCP_*` 變數；不得推斷已改到台灣 region，也不碰已停用的歷史 project。

SQL runtime pool 的上限應滿足 `API max instances × per-instance pool + ingestion pools + migration/admin reserve <= 核准 DB 連線預算`。預算以現況讀回與量測配置，不提供任意擴容承諾。Runtime 只拿需要的 DB/knowledge 權限；embedding job、審批者與 migration 身分分開；以現有 workload identity/Secret Manager 參照接入，不在 repo 放 service-account JSON。

### 9.2 階段

| 階段 | 動作 | 放行證據 |
|---|---|---|
| Repo 完成 | migration、module/DI、capability、retrieval、guard、確定測試檔、型別與 focused regression | 同 candidate SHA；正式審查由實際流程完成；fixture 標記清楚 |
| 授權 hosted DB | 隔離 SQL 跑真 migration/extension/role/競態/recall/plan | 指定版本、真 DB 結果與 negative cases；缺外部權限記 blocker |
| Shadow | 只記錄候選路由/檢索，維持既有核准輸出路徑；不讓影子結果播報/變更訂單 | scope 隔離、匿名化 evidence、延遲/品質/成本與撤回測試 |
| 授權內部電話 | 固定測試 DID、合成政策、隔離訂單/車輛、限定模型帳號與費用 | 音訊 sink、實際聽辨、barge-in、錄音、DTMF/confirmation、handoff、rollback |
| 限定試點 | 明確 tenant/line/call allowlist、內容負責人、值班與支援、有限流量 | 同 SHA/corpus 的監控、容量、錯例、故障恢復；沿用原 `UV-EXEC-028/029` 門檻 |
| 擴大 | 每階段評估後擴大 scope/流量 | 不以預先規劃的百分比自動取得營運授權 |

原新波次 `UV-LIVE-002` 的授權測試不等於 production/pilot。`UV-LIVE-001` 準備 carrier、GCP、模型費用、資料處理及測試資源授權；其條件與使用者本次授權範圍逐一對照，已授權部分不重複詢問，尚未具體授權的外部動作留明確 gate。

### 9.3 部署與回退

使用 `.github/workflows/deploy-dev.yml` 的不可變 `source_ref`（完整 SHA 或其接受的 publish/release ref）部署既有 API；workflow 現有 migration job 會在服務部署前執行。新增 RAG module 的 env、secret、SQL permission、ingestion job、migration extension 與 rollout flag 若尚未接入 workflow，必須明列新工程，不能因 API workflow 已存在便宣稱自動完成。

Feature settings 在本規格都是邏輯需求，尚未宣稱存在同名環境變數：knowledge endpoint enable、允許 tenant/line、lexical/hybrid mode、允許 corpus release、guarded speech enable、kill switch。Flag 必須由受信任設定控制，不接受模型指定。先做向前相容的 additive migration；停用功能或回復 app revision時保留新的不可變資料與稽核，不能以 destructive down migration 回退。

回退優先順序：停止核發新的政策 release permits → 取消尚未播出的不可信 generation → 固定安全回覆/人工分流 → 切回已驗證且仍有效的 lexical 模式或前版程式 → readback 確認新舊版本、權限、corpus 與 receipt。只有已知安全且未撤回的內容才可恢復，不把「舊版較穩」當作復活撤回政策的理由。

Gateway/PBX drain 時停止接新 call，維持或在期限內安全結束既有 call；在途建單先讀 durable receipt。知識服務失敗不允許模型補造政策，對話可依既有可驗證工具繼續叫車或轉人工。既有通話不應被粗暴搬到另一模型/節點並重做確認；失活節點的斷線恢復與新呼入路由切換分開驗收。

回退至少演練：新 API revision 不相容、SQL/vector timeout、embedding 429、未知 profile、錯誤 corpus release、撤回 event 遺失、PBX flush 失敗、真人轉接失敗及半完成交易。演練只在核准隔離環境，留下發生時間、偵測、停用、恢復、驗讀與殘餘影響。

### 9.4 Cloud SQL 的部署前讀回

下列是給有權限的部署人員在**目標 primary instance** 執行的唯讀 SQL；本文件交付未執行。查詢結果與 image／migration SHA 一起存入受控部署證據，不附憑證。`pg_available_extensions` 是可用清單，`pg_extension` 才是已安裝狀態；沒有 vector 時先完成 migration 權限與支援版本確認，不把缺 extension 改成靜默 lexical 成功。

```sql
SELECT current_database(), current_user,
       current_setting('server_version') AS server_version,
       current_setting('max_connections') AS max_connections,
       pg_is_in_recovery() AS is_replica;

SELECT name, default_version, installed_version
FROM pg_available_extensions
WHERE name IN ('vector', 'pg_trgm', 'pg_bigm', 'pg_textsearch')
ORDER BY name;

SELECT extname, extversion
FROM pg_extension
WHERE extname IN ('vector', 'pg_trgm', 'pg_bigm', 'pg_textsearch')
ORDER BY extname;
```

部署順序是：備份／恢復條件與權限讀回 → 正向 migration 與 schema readback → runtime/ingestion/admin role 負向驗證 → 空 corpus 時安全拒答 → 核准合成 corpus 匯入與發布 → 同版本 hosted 測試 → shadow。`CREATE EXTENSION` 留在經審查的 migration／基礎設施流程，不在應用啟動時偷偷以 owner 執行。Extension 可用版本以 Cloud SQL 支援清單和 instance readback 為準，不能用本機 PostgreSQL 的結果替代。

### 9.5 匯入 Job 與物件儲存配置

新增獨立 image target 與 worker entrypoint，與 API 使用相同 source SHA、共用 profile/schema 契約。Cloud Run Job 執行有限批次後退出，不提供公開 HTTP listener；API 只寫 durable ingestion_job/outbox。受信任 dispatcher 於 commit 後觸發 Job，定時掃描未派發工作補償觸發失敗；重複 execution 由 DB lease/fencing 去重，不依 instance memory。

| 部署項目 | 初版要求與驗讀 |
| --- | --- |
| Image | 固定 digest；Node 22、原生分詞 binary、parser 與 lockfile 建置測試；不在啟動下載可變模型權重 |
| Job 執行 | 起始 task count=1、parallelism=1；每次 execution 上限 5 分鐘，期限前停止 claim 新工作；調大需量測 DB/provider 配額 |
| 重試 | job execution retry 起始為 0，由 durable step retry 管理；每 step 暫時性失敗最多 3 次；排程重啟只接手已失效 lease，不重設 attempt |
| 隔離解析 | 每文件 120 秒及 02 的大小限制；parser 子程序不可讀其他工作檔案、任意網路或 service secrets；拒絕外部引用 |
| DB 連線 | 與既有 API 同一核准 Cloud SQL 連線方式／網路；獨立 ingestion role/pool；向量批次不得占滿訂單連線 |
| Storage | 私有 quarantine、approved sources、approved audio 邊界；object generation/hash 固定；上傳與讀取 handle 短效且限用途 |
| Dispatcher | 只有受信任 service identity 可觸發；不把任意 Job name、container args 或環境覆寫交給管理使用者或模型 |
| 清理 | 獨立清理身分依保留期刪孤兒物件；確認沒有 release/evidence/audit 引用；不是在 ingestion failure 當下刪除 |

身分與能力必須分開：API knowledge runtime 可讀核准內容及寫 evidence／audit／permit，不能寫 corpus 或核准；ingestion worker 可讀限用途原件、寫解析／索引結果，不能發布；管理 API 的內容、審核、發布、撤回由既有 RBAC 分別授權；migration 身分才有 schema/extension DDL；Gateway 只經 API 取得受限音訊 handle，沒有知識 DB 帳密。API 同一 process 即使共用 Cloud Run service account，DB 角色和應用權限仍需分開，不能把這說成完全程序隔離。

Job 的 provider key、query-HMAC key 及 DB 身分由既有 Secret Manager／workload identity 管理，記錄 secret version reference，不在日誌顯示值。GCS 權限限定 bucket/prefix 與操作；清理、原件讀取與核准音訊讀取不可直接共用全專案 object admin。

### 9.6 新增設定契約

下列為**預定新增設定名**，目前不是可直接使用的既有環境變數；施工需接 config schema、部署 workflow 與 startup validation。Scope allowlist、active release/profile 由受信任持久設定及 DB 決定，不讓模型用參數切換。

| 設定 | 初始值／要求 |
| --- | --- |
| `PASSENGER_KNOWLEDGE_ENABLED` | `false`；只有設定、schema、權限與 profile readback 完整才可啟用 |
| `PASSENGER_KNOWLEDGE_TRAFFIC_MODE` | `shadow`；枚舉 shadow／active，仍需逐 partition allowlist |
| `PASSENGER_KNOWLEDGE_QUERY_TIMEOUT_MS` | `2500`；取與 caller 剩餘 deadline 的較小值 |
| `PASSENGER_KNOWLEDGE_EVIDENCE_TTL_MS` | `30000` 上限；依政策時效縮短 |
| `PASSENGER_KNOWLEDGE_START_WINDOW_MS` | `2000`；核發到首幀的最大時間 |
| `PASSENGER_KNOWLEDGE_MAX_UNIT_AUDIO_MS` | `15000`；完整單元，超限不能截斷播放 |
| `PASSENGER_KNOWLEDGE_SPEECH_MODE` | `approved_asset`；`validated_native` 尚未驗收不得開啟 |
| `PASSENGER_KNOWLEDGE_POOL_MAX`／`PASSENGER_KNOWLEDGE_JOB_POOL_MAX` | 必填正整數；總額通過 9.1 的 instance/pool 預算，無任意大預設 |
| `PASSENGER_KNOWLEDGE_QUERY_HMAC_SECRET_REF` | 必填 secret reference；空值拒絕啟用，不退回普通 SHA |
| `PASSENGER_KNOWLEDGE_SOURCE_BUCKET`／`PASSENGER_KNOWLEDGE_AUDIO_BUCKET` | 受核准私有 bucket；可使用有獨立權限邊界的同 bucket，不接任意使用者 URL |
| `PASSENGER_KNOWLEDGE_AUDIT_RETENTION_DAYS` | 必填且經營運政策核准；未設定不能默認永久保存 |

Embedding endpoint、credential reference、model/revision/dimensions 固定在經核准的 server-side profile registry；公開 tool 不接收這些設定。Runtime 可讀 metadata 做適用判斷，但 provider credentials 不寫入 release manifest 或傳給模型。Kill switch 需在 API 核發與 Gateway 首幀／後續 writes 都生效，失聯時依 04 的既有期限停止，不能依靠「下一次重啟」才停用。

## 10. 可觀測性與證據保存

每個 knowledge turn 用 trace/correlation ID 串起 call session、input/media epoch、tool call、corpus release、source IDs/versions/hash、retrieval config、answer decision、guard decision、release permit、PBX output generation、booking receipt（若有）。日誌不含原始電話號碼、完整音訊、秘密或不必要的敏感 query；原始稽核若有需要，放具權限與保留期控制的系統，公開 CI artifact 只放去識別索引。

最低指標：knowledge requests 按 decision/reason 的計數、answerable/no-answer/conflict、expired/revoked/wrong-scope 拒絕、候選/evidence 數、各 latency span、cache hit 及 epoch stale、ingestion backlog/age、embedding retries/errors、publication completeness、SQL pool/timeout、guard deny、late audio discard、flush request/completion、revocation propagation、handoff、duplicate/unknown receipt、usage/cost。不要把 tenant/line/query/sourceId 全放入 metric label 造成高 cardinality；需要定位時用受控 trace。

告警候選：任一越權 evidence、未授權交易、關鍵政策/訂單事實錯誤、失效音訊突破 release fence 立即停止該候選；no-answer/conflict/timeout/guard deny 的異常上升依固定窗口與最低樣本量觸發；ingestion incomplete 只阻止發布，不影響仍有效舊 release。閾值是 rollout 設定與量測事項，不宣稱已有告警接線。

最終接受資料包包含：需求/任務對照、所有待解 blocker、固定測試 split/hash、同候選結果、真 DB plans/races、hosted provider/電話 evidence 分類、人工標記與裁定、成本資料來源、GCP readback、rollout/撤回/回退演練，以及能讓下一位工程師重跑的具體指令。正式 reviewer 的身份與結論由實際審查紀錄證明；本補充稿不代簽、不冒稱跨模型家族審查完成。

## 11. 原始依據

所有路徑以固定提交 `75b908d7cb138d1c428877c3e2abe161fa3a4538` 為盤點依據：

- [舊 29 任務 manifest](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/tools/task-dispatch/manifests/unattended-voice-booking-20260906.json)
- [新 17 任務 manifest](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/tools/task-dispatch/manifests/voice-native-sip-gcp-20261130.json)
- [新 dispatcher：source/blob/task hash 檢查](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py)
- [執行任務與依賴說明](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/docs/03-runbooks/voice-native-sip-gcp-execution-tasks-20261130.md)
- [原 RAG 治理設計](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/docs/02-architecture/voice-rag-and-dialogue-governance-20261130.md)
- [Materializer 既有單元測試](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/tools/development-orchestrator/test_voice_native_sip_gcp_materializer.py)
- [既有 voice PostgreSQL 整合測試](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/tests/integration/unattended-voice-postgres.integration.test.ts)
- [既有 eval 的 fixture/live 界線](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/operations/verification/unattended-voice-eval.mjs)
- [API 部署 workflow](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/.github/workflows/deploy-dev.yml)
- [VM 與部署限制](https://github.com/ajoe734/drts-fleet-platform/blob/75b908d7cb138d1c428877c3e2abe161fa3a4538/AGENTS.md)
- [Cloud SQL 支援與安裝 extensions](https://docs.cloud.google.com/sql/docs/postgres/extensions)
- [Cloud Run Jobs 的 image、task、執行模式](https://docs.cloud.google.com/run/docs/create-jobs)
