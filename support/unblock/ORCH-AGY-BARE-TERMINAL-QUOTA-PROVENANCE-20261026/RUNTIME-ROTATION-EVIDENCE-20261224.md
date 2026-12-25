# Gemini 槽額度輪替真實紀錄唯讀核對報告（2026-12-24）

Task：`ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV-3`

Parent：`ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026`（保留原交付 candidate `19534ba2c83ef768019d4a961bfe8acf6cb9aa55`／merge `22b51a04f52409c92ba1cab5989bd35ab51e1f4e`／PR #3034 與已登錄驗收鍵 `reviewed_original_bare_terminal_quota_provenance_fix`；本卡不改原卡或其候選，不代簽驗收）

關聯已合併子卡修正：

- PR #4310（`1199c21bb9aa14bbb11a5641e7f3b8102090900f`）：`ORCH-GEMINI-QUOTA-MESSAGE-CLASSIFY-20261222`（新增 `GROUP_QUOTA_EXHAUSTED_PATTERN` 與 `group_quota_exhausted` 授權檢查）
- PR #4314（`a05e3e4f2c14c8d45095b8f75e29f29d932c0388`）：`ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV`（對齊 `authorized=` 傳遞邊界）
- PR #4364（`e2f6b39adf2181d7907ba5383e8dd7cd3c40ddf4`）：`ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV-2`（保存訊號來源、授權值與 run 識別碼至證據檔／冷卻／暫停紀錄與活動日誌）

| 欄位            | 值                                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Owner           | `Gemini2`                                                                                                                   |
| Reviewer        | `Claude2`                                                                                                                   |
| Base `dev` SHA  | `70d08b13d84db03a95fff1b8ed2be704e88c6e91`                                                                                  |
| Task Branch     | `gemini2/orch-agy-bare-terminal-quota-provenance-20261026-dev-3`                                                            |
| 查核環境與時間  | 本機開發機正式狀態根目錄唯讀查核（`2026-12-24T18:50Z`–`18:56Z` UTC）                                                        |
| 執行中派工器    | Supervisor PID `3019031`（啟動於 `2026-12-24T02:19:16Z`），載入版本 `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf` |
| 基準時間門檻    | `2026-12-24T02:33:20Z`                                                                                                      |
| 寫入範圍 / 界線 | 僅本報告文件；未改程式、未改或清除冷卻與暫停、未呼叫供應商或製造額度錯誤、未讀取憑證、未操作服務                            |

> **去識別化聲明**：本文件僅記載去識別化欄位、路徑（repo 相對路徑）、行數、位元組數、結構化分類結果與 SHA-256 雜湊；不含憑證、帳號、主機名稱、本機使用者路徑、CLI 保留路徑或完整終端輸出。

---

## 步驟 1：`.orchestrator/antigravity-rotation.json` 原始欄位核對

> `read_rotation_cooldown_provenance`（`.artifacts/releases/orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf/tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py:3337-3359`）僅回傳 `provider`、`slot`、`until`、`worker_run_id`、`evidence_ref`、`signal_source`、`provider_pause_authorized`，**不回傳** `recorded_at`、`task_id`、`queue_event_id`。因此以下直接讀取原始 JSON 檔案欄位，並對照該函式讀回結果。

### 1.1 目前最新快照（`2026-12-24T18:55:10Z`）

- 檔案：`.orchestrator/antigravity-rotation.json`
- SHA-256：`7bf177a54231c72c94936a30be56a5982c8b29c61faec8187f657d5d3a3eb24e`

| 鍵與槽位        | 模型池名稱                 | `worker_run_id`                    | `task_id`               | `queue_event_id`                | `signal_source`         | `provider_pause_authorized` | `recorded_at`          | 冷卻到期 `*_until`（epoch / UTC）                   | `evidence_ref`                                                 |
| --------------- | -------------------------- | ---------------------------------- | ----------------------- | ------------------------------- | ----------------------- | --------------------------- | ---------------------- | --------------------------------------------------- | -------------------------------------------------------------- |
| `gemini.gemini` | `gemini-pro-orchestrator`  | `gemini-20261224T185501Z-52bb719e` | `SR-LIVE-DOC-001-DEV-5` | `evt-20261224T185500Z-3daef43f` | `group_quota_exhausted` | `true`                      | `2026-12-24T18:55:04Z` | `1798139404.884156` / `2026-12-24T19:10:04.884156Z` | `.orchestrator/evidence/gemini-20261224T185501Z-52bb719e.json` |
| `gemini.claude` | `claude-sonnet-5-5-medium` | `gemini-20261224T185506Z-41d6d032` | `SR-LIVE-DOC-001-DEV-5` | `evt-20261224T185500Z-3daef43f` | `group_quota_exhausted` | `true`                      | `2026-12-24T18:55:10Z` | `1798139409.220401` / `2026-12-24T19:10:09.220401Z` | `.orchestrator/evidence/gemini-20261224T185506Z-41d6d032.json` |

同步核對現役 `.orchestrator/state.json` 之 `provider_pauses["gemini"]`（雙池冷卻當下之有效整槽暫停紀錄）：

- `kind`: `quota`
- `scope`: `lane`（`lane_id`: `gemini`）
- `paused_at`: `2026-12-24T18:55:09Z`
- `resume_at`: `1798139404.221413`（`2026-12-24T19:10:04.221413Z`）
- `resume_at_source`: `reset_seconds`
- `worker_run_id`: `gemini-20261224T185506Z-41d6d032`
- `signal_source`: `group_quota_exhausted`
- `provider_pause_authorized`: `true`
- `evidence_ref`: `.orchestrator/evidence/gemini-20261224T185506Z-41d6d032.json`

對照 `read_rotation_cooldown_provenance` 讀回結果：

- `("gemini", "gemini")`：`until=1798139404.884156`、`worker_run_id="gemini-20261224T185501Z-52bb719e"`、`evidence_ref=".orchestrator/evidence/gemini-20261224T185501Z-52bb719e.json"`、`signal_source="group_quota_exhausted"`、`provider_pause_authorized=true`。
- `("gemini", "claude")`：`until=1798139409.220401`、`worker_run_id="gemini-20261224T185506Z-41d6d032"`、`evidence_ref=".orchestrator/evidence/gemini-20261224T185506Z-41d6d032.json"`、`signal_source="group_quota_exhausted"`、`provider_pause_authorized=true`。

### 1.2 前一輪對照快照（本卡開立 `18:41:21Z` 時之紀錄）

本卡開立查核初期讀回、後於 `18:55:04Z` 被最新輪替覆寫前之快照（原檔案 SHA-256：`0259bca559e6aa5701a4273a48551fa6b996f7179977354a2cf07c97514db1e9`）：

| 鍵與槽位        | 模型池名稱                 | `worker_run_id`                    | `task_id`             | `queue_event_id`                | `signal_source`         | `provider_pause_authorized` | `recorded_at`          | 冷卻到期 `*_until`（epoch / UTC）                   | `evidence_ref`                                                 |
| --------------- | -------------------------- | ---------------------------------- | --------------------- | ------------------------------- | ----------------------- | --------------------------- | ---------------------- | --------------------------------------------------- | -------------------------------------------------------------- |
| `gemini.gemini` | `gemini-pro-orchestrator`  | `gemini-20261224T180715Z-99eaeb52` | `PWD-LOGIN-012-DEV-3` | `evt-20261224T180427Z-7e965b05` | `group_quota_exhausted` | `true`                      | `2026-12-24T18:07:26Z` | `1798136546.373367` / `2026-12-24T18:22:26.373367Z` | `.orchestrator/evidence/gemini-20261224T180715Z-99eaeb52.json` |
| `gemini.claude` | `claude-sonnet-5-5-medium` | `gemini-20261224T180726Z-4b4b0dfd` | `PWD-LOGIN-012-DEV-3` | `evt-20261224T180427Z-7e965b05` | `group_quota_exhausted` | `true`                      | `2026-12-24T18:07:34Z` | `1798136552.268192` / `2026-12-24T18:22:32.268192Z` | `.orchestrator/evidence/gemini-20261224T180726Z-4b4b0dfd.json` |

### 1.3 `gemini2` 鍵（兩次快照完全相同，不併入通過判定）

| 鍵與槽位         | `*_until`（epoch / UTC）                       | `*_provenance` 欄位狀態          | `read_rotation_cooldown_provenance` 讀回                                                       | 判定                                                                                                                                                   |
| ---------------- | ---------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gemini2.gemini` | `1797946779.0` / `2026-12-22T13:39:39.000000Z` | **缺漏**（DEV-2 上線前遺留紀錄） | `worker_run_id`、`evidence_ref`、`signal_source`、`provider_pause_authorized` 均為 `"unknown"` | **不符合**（已過期且早於基準時間、來源不明）                                                                                                           |
| `gemini2.claude` | `1798216030.0` / `2026-12-25T16:27:10.000000Z` | **缺漏**（DEV-2 上線前遺留紀錄） | `worker_run_id`、`evidence_ref`、`signal_source`、`provider_pause_authorized` 均為 `"unknown"` | **不符合**（缺少 `worker_run_id`、`task_id`、`queue_event_id`、`recorded_at`、`evidence_ref`、`signal_source`、`provider_pause_authorized`，來源不明） |

---

## 步驟 2：同一 run 證據檔與終端輸出形式核對

> 為符合去識別化規範且不複製完整終端輸出（單行日誌全長僅 39–40 位元組），下表僅記載檔名、長度、行數、SHA-256 及結構化解析結果，不貼出原始終端字串。

| `worker_run_id`                    | 證據檔路徑與 SHA-256                                                                                                                | `created_at`           | `kind`           | `signal_source`         | `authorized` | `payload_path` | 對應日誌檔（repo 相對路徑）、大小與行數                                                | 日誌 SHA-256                                                       | 結構化形式與捕獲群組                                                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------- | ----------------------- | ------------ | -------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `gemini-20261224T185501Z-52bb719e` | `.orchestrator/evidence/gemini-20261224T185501Z-52bb719e.json` (`af32ae1587503a06fb13c3f0050de791b388213b29653c3b90cbe97d13928b9f`) | `2026-12-24T18:55:04Z` | `quota/terminal` | `group_quota_exhausted` | `true`       | `null`         | `.orchestrator/logs/20261224T185501939602Z-gemini-gemini-01b392.log`（39 bytes，1 行） | `33a542604950764da1fb5110cd415d1eff6be0e5ab50478bed6dc2be76d9ec43` | 單行純文字裸群組額度耗盡訊息，匹配 `GROUP_QUOTA_EXHAUSTED_PATTERN`（群組 `gemini`），無 `Error:` 前綴、無 JSON 外殼  |
| `gemini-20261224T185506Z-41d6d032` | `.orchestrator/evidence/gemini-20261224T185506Z-41d6d032.json` (`09b25b312b1631ab8979a5a2dcf1329a911b7a77b3727a344927d675bb3b7ebe`) | `2026-12-24T18:55:09Z` | `quota/terminal` | `group_quota_exhausted` | `true`       | `null`         | `.orchestrator/logs/20261224T185506150125Z-gemini-gemini-f3bab6.log`（40 bytes，1 行） | `cef5c4978c1bdf66791d9e408d287ae4f2aa0009367a90d732fb9d66ec45beea` | 單行純文字裸群組額度耗盡訊息，匹配 `GROUP_QUOTA_EXHAUSTED_PATTERN`（群組 `partner`），無 `Error:` 前綴、無 JSON 外殼 |
| `gemini-20261224T180715Z-99eaeb52` | `.orchestrator/evidence/gemini-20261224T180715Z-99eaeb52.json` (`766243050f28e32b48de585e70a3520e4b92341755af0e81a0b2fcd605faa48f`) | `2026-12-24T18:07:26Z` | `quota/terminal` | `group_quota_exhausted` | `true`       | `null`         | `.orchestrator/logs/20261224T180715767513Z-gemini-gemini-93b52d.log`（39 bytes，1 行） | `33a542604950764da1fb5110cd415d1eff6be0e5ab50478bed6dc2be76d9ec43` | 單行純文字裸群組額度耗盡訊息，匹配 `GROUP_QUOTA_EXHAUSTED_PATTERN`（群組 `gemini`），無 `Error:` 前綴、無 JSON 外殼  |
| `gemini-20261224T180726Z-4b4b0dfd` | `.orchestrator/evidence/gemini-20261224T180726Z-4b4b0dfd.json` (`c9cde54547d98bcb52156b969fadae63543b0072ea4d303d7d777d93cfc4b013`) | `2026-12-24T18:07:32Z` | `quota/terminal` | `group_quota_exhausted` | `true`       | `null`         | `.orchestrator/logs/20261224T180726638197Z-gemini-gemini-3d46af.log`（40 bytes，1 行） | `cef5c4978c1bdf66791d9e408d287ae4f2aa0009367a90d732fb9d66ec45beea` | 單行純文字裸群組額度耗盡訊息，匹配 `GROUP_QUOTA_EXHAUSTED_PATTERN`（群組 `partner`），無 `Error:` 前綴、無 JSON 外殼 |

以現役 release `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf` 唯讀重放正式偵測與分類函式：

- `detect_failure_signal_in_lines(lines, mode="antigravity")` -> `source="group_quota_exhausted"`、`provider_pause_authorized=True`
- `classify_failure(..., authorized=True)` -> `FailureDecision(kind=FailureKind.QUOTA_TERMINAL, transient=False, label="quota/terminal")`

### 訊息形式四向區分

| 形式                                                                        | 典型特徵                                                                                                                                 | 本輪 `>= 2026-12-24T02:33:20Z` 真實紀錄觀測結果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 裸群組額度終端輸出（`group_quota_exhausted`）                            | 全檔僅單一非空行、匹配 `GROUP_QUOTA_EXHAUSTED_PATTERN`、無 `Error:` 前綴、無 JSON 外殼、屬 `quota_terminal`（PR #4310/#4314/#4364 路徑） | **有觀測到**：上述 4 筆（及門檻後至 `18:56Z` 全量 `59` 筆已授權裸群組額度回執，其中 `57` 筆產生輪替活動事件、`2` 筆因記憶體准入門檻改走 900 秒 `kind=capacity` 暫停分支）皆屬此類，無容量不足／429／503 關鍵字                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 2. 一般容量不足（`capacity`）                                               | HTTP 429／503、`RESOURCE_EXHAUSTED`、`rate limit`、`at capacity` 等（`transient=True`）                                                  | **無真實輪替紀錄**：另查 `.orchestrator/evidence/wrk-123.json` 與 `wrk-124.json`（`2026-12-24T17:14:01Z`、`task_id=null`、`log_path=null`、`kind=capacity/unavailable` 與 `capacity/429`）屬合成測試檔，明確排除                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 3. 帶 `Error:` 前綴的訊息（`raw_process_line`）                             | 以 `Error: Individual quota reached...` 等前綴開頭之純文字錯誤行                                                                         | **無**（上述 4 筆皆無任何 `Error:` 前綴）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 4. JSON stream 裸終端額度（`antigravity_stream_result_error`，原 PR #3034） | `{"event":"result","result":{"status":"ERROR","error":"Individual quota reached..."}}`                                                   | **基準時間後未觀測到（`0` 筆）**：真實舊證據檔不含 `signal_source` 欄位，直接搜尋 `antigravity_stream_result_error` 只會命中合成檔 `wrk-123.json`／`wrk-124.json`；須於 `.orchestrator/evidence/` 搜尋 `Individual quota reached` 後再看對應日誌末行。真實最新紀錄為 `2026-12-14T15:46:48Z`（`gemini-20261214T154640Z-164c3547`），當天 `gemini` 槽共 `4` 筆（`gemini-20261214T154454Z-86e3eb0d`、`gemini-20261214T152828Z-97ffa4cd`、`gemini-20261214T154634Z-9943e0ff`、`gemini-20261214T154640Z-164c3547`，日誌末行皆為 `result/ERROR`，重放得 `antigravity_stream_result_error` / `authorized=true`）；`2026-12-12` 的 2 筆屬 `gemini2`。另掃 `2026-12-23`/`24` 的 `375` 份 `gemini*`/`gemini2*` 日誌，`result/ERROR` 額度錯誤亦為 `0` 筆 |

---

## 步驟 3：同一 `queue_event_id` 活動紀錄、模型池切換與無重複派工核對

### 3.1 最新事件 `evt-20261224T185500Z-3daef43f`（任務 `SR-LIVE-DOC-001-DEV-5`）

來源：`ai-activity-log.jsonl`

| 行號     | 時間（UTC）            | 事件類型                          | `worker_run_id`                    | `parent_run_id`                    | `--model`                  | release                                                 | 備註                                                                                                                                                 |
| -------- | ---------------------- | --------------------------------- | ---------------------------------- | ---------------------------------- | -------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `L17256` | `2026-12-24T18:55:00Z` | `wake_queued`                     | `null`                             | `null`                             | —                          | —                                                       | `target_agent=Gemini`，`review_ready_dispatch`                                                                                                       |
| `L17257` | `2026-12-24T18:55:02Z` | `worker_started`                  | `gemini-20261224T185501Z-52bb719e` | `null`                             | `gemini-pro-orchestrator`  | `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf` | 主池 `gemini`                                                                                                                                        |
| `L17258` | `2026-12-24T18:55:06Z` | `antigravity_rotation_redispatch` | `gemini-20261224T185506Z-41d6d032` | `gemini-20261224T185501Z-52bb719e` | `claude-sonnet-5-5-medium` | `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf` | 切換至備援池 `claude`                                                                                                                                |
| `L17259` | `2026-12-24T18:55:09Z` | `reassign`                        | —                                  | —                                  | —                          | —                                                       | 審查者 `Gemini -> Claude2`                                                                                                                           |
| `L17260` | `2026-12-24T18:55:10Z` | `task_reassigned`                 | `gemini-20261224T185506Z-41d6d032` | —                                  | —                          | —                                                       | `from_reviewer=Gemini`、`to_reviewer=Claude2`                                                                                                        |
| `L17261` | `2026-12-24T18:55:10Z` | `antigravity_rotation_paused`     | `gemini-20261224T185506Z-41d6d032` | `null`                             | —                          | —                                                       | `rotation_slot=claude`、`pause_scope=gemini`、`signal_source=group_quota_exhausted`、`provider_pause_authorized=true`，暫停 `895s`（至 `19:10:04Z`） |

### 3.2 前輪對照事件 `evt-20261224T180427Z-7e965b05`（任務 `PWD-LOGIN-012-DEV-3`）

| 行號     | 時間（UTC）            | 事件類型                          | `worker_run_id`                    | `parent_run_id`                    | `--model`                  | release                                                 | 備註                                                                                                                                                 |
| -------- | ---------------------- | --------------------------------- | ---------------------------------- | ---------------------------------- | -------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `L17072` | `2026-12-24T18:04:27Z` | `wake_queued`                     | `null`                             | `null`                             | —                          | —                                                       | `target_agent=Gemini`，`owned_in_progress_dispatch`                                                                                                  |
| `L17073` | `2026-12-24T18:04:28Z` | `worker_dispatch_deferred`        | `null`                             | `null`                             | —                          | —                                                       | 記憶體準入門檻暫緩                                                                                                                                   |
| `L17083` | `2026-12-24T18:07:15Z` | `worker_started`                  | `gemini-20261224T180715Z-99eaeb52` | `null`                             | `gemini-pro-orchestrator`  | `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf` | 主池 `gemini`                                                                                                                                        |
| `L17086` | `2026-12-24T18:07:26Z` | `antigravity_rotation_redispatch` | `gemini-20261224T180726Z-4b4b0dfd` | `gemini-20261224T180715Z-99eaeb52` | `claude-sonnet-5-5-medium` | `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf` | 切換至備援池 `claude`                                                                                                                                |
| `L17088` | `2026-12-24T18:07:32Z` | `reassign`                        | —                                  | —                                  | —                          | —                                                       | 負責人 `Gemini -> Gemini2`                                                                                                                           |
| `L17089` | `2026-12-24T18:07:34Z` | `task_reassigned`                 | `gemini-20261224T180726Z-4b4b0dfd` | —                                  | —                          | —                                                       | `from_owner=Gemini`、`to_owner=Gemini2`                                                                                                              |
| `L17090` | `2026-12-24T18:07:34Z` | `antigravity_rotation_paused`     | `gemini-20261224T180726Z-4b4b0dfd` | `null`                             | —                          | —                                                       | `rotation_slot=claude`、`pause_scope=gemini`、`signal_source=group_quota_exhausted`、`provider_pause_authorized=true`，暫停 `894s`（至 `18:22:26Z`） |

後續選派一致性驗證：

- `18:07:34Z` 至 `18:22:26Z` 暫停期間，`gemini` 槽獲派 `0` 次（下一次喚醒為 `18:55:00Z`）。
- 獨立帳號 `gemini2` 槽未受誤傷，於 `18:09:57Z` 正常接手 `PWD-LOGIN-012-DEV-3`（`worker_run_id=gemini2-20261224T180957Z-86ab35a1`，`--model gemini-pro-orchestrator`）。

### 3.3 重複派工檢查與未重派暫停分支

- `evt-20261224T185500Z-3daef43f` 與 `evt-20261224T180427Z-7e965b05` 各僅有 `1` 次 `worker_started`、`1` 次 `antigravity_rotation_redispatch`、`1` 次 `antigravity_rotation_paused`。
- 全量掃描 `2026-12-24T02:33:20Z` 至 `18:56Z` 之間共 **`49` 個有 `antigravity_rotation_*` 輪替事件的獨立 `queue_event_id`**，重複派工異常數（任一類型出現超過 `1` 次）為 **`0`**。
- **另列 `2` 筆因記憶體准入門檻未重派之已授權裸額度回執**（合上述 `49` 筆 `redispatch` + `8` 筆 `paused`，門檻後至 `18:56Z` 共 **`59` 筆**，而非 `57` 筆）：這 `2` 筆皆走既有 `maybe_rotate_antigravity_lane` 末段（`supervisor_runtime.py:3545-3566`）改為整槽暫停 900 秒（`kind=capacity`），未改用備援池、活動紀錄僅有 `worker_dispatch_deferred` 而無 `antigravity_rotation_*` 事件，且各自僅 `1` 次 `worker_started`、無重複派工（屬既有分支，不涉及程式修改）：

| `worker_run_id`                    | 證據時間（UTC）        | 任務                                                   | `queue_event_id`                | 證據檔 SHA-256                                                     | 日誌（大小／行數／SHA-256）                                                                                                                                | 活動紀錄行號                           | 結果                                                                                 |
| ---------------------------------- | ---------------------- | ------------------------------------------------------ | ------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------ |
| `gemini-20261224T023909Z-ba90251d` | `2026-12-24T02:44:42Z` | `DEV-FIX-0F4CD98381F6E0FB`                             | `evt-20261224T023900Z-4adcd3e4` | `44b2f05f0da9848dd604d80bbbe9be9e79db448e2b8871e26737afbedbe7e8c0` | `.orchestrator/logs/20261224T023909769623Z-gemini-gemini-e749e8.log`（39 bytes、1 行、`33a542604950764da1fb5110cd415d1eff6be0e5ab50478bed6dc2be76d9ec43`） | `L14449`／`L14452`／`L14461`           | 記憶體准入門檻未能重派；整槽暫停 900 秒（`kind=capacity`），無備援池切換、無重複派工 |
| `gemini-20261224T073008Z-449b4696` | `2026-12-24T07:30:17Z` | `ACCESS-REVIEW-REMEDIATION-ROLE-CHANGE-20261224-DEV-2` | `evt-20261224T072938Z-18891ad0` | `ed98d8d34a88b7d51207321eacb1061091f14a9b97df521a1e0e3698dc2ce8ce` | `.orchestrator/logs/20261224T073008855643Z-gemini-gemini-57195e.log`（39 bytes、1 行、`33a542604950764da1fb5110cd415d1eff6be0e5ab50478bed6dc2be76d9ec43`） | `L15216`／`L15217`／`L15219`／`L15220` | 記憶體准入門檻未能重派；整槽暫停 900 秒（`kind=capacity`），無備援池切換、無重複派工 |

（上述 2 份證據檔皆為 `kind=quota/terminal`、`signal_source=group_quota_exhausted`、`provider_pause_authorized=true`。）

---

## 步驟 4：基準時間 `2026-12-24T02:33:20Z` 篩選與派工器版本核對

### 4.1 符合基準時間之後（`>= 2026-12-24T02:33:20Z` 至查核時點 `18:56Z`）

- 已授權的裸群組額度回執（`.orchestrator/evidence/`）共 **`59` 筆**（非 `57` 筆）：
  - `49` 筆觸發 `antigravity_rotation_redispatch`（涵蓋 `49` 個有輪替事件之獨立 `queue_event_id`）
  - `8` 筆觸發 `antigravity_rotation_paused`（雙池冷卻）
  - `2` 筆因記憶體准入門檻未能重派，改走 `maybe_rotate_antigravity_lane` 末段（`supervisor_runtime.py:3545-3566`）整槽暫停 900 秒（`kind=capacity`），活動紀錄無 `antigravity_rotation_*` 事件（明細見步驟 3.3）
- 時間區間：輪替活動事件首筆 `2026-12-24T03:19:02Z`（`L14544`）至最新 `2026-12-24T18:55:10Z`（`L17261`）；若含上述 `2` 筆未重派之證據檔，首筆裸群組額度證據時間為 `2026-12-24T02:44:42Z`（`gemini-20261224T023909Z-ba90251d`）。
- 欄位來源核對（區分活動紀錄與證據檔）：
  - `ai-activity-log.jsonl` 的 `57` 筆輪替活動事件中，**僅 `8` 筆 `antigravity_rotation_paused` 事件本身帶有 `signal_source=group_quota_exhausted` 與 `provider_pause_authorized=true`**；**`49` 筆 `antigravity_rotation_redispatch` 活動事件不含這兩個欄位（亦不含 `kind`）**。
  - `kind=quota/terminal`、`signal_source=group_quota_exhausted`、`provider_pause_authorized=true` 的完整確認來源為**各對應 run 的證據檔**（`.orchestrator/evidence/<worker_run_id>.json`：對應 `49` 筆 `redispatch` 之 `parent_run_id` 與 `8` 筆 `paused` 之 `worker_run_id` 共 `57/57` 相符，加上步驟 3.3 所列 `2` 筆未重派 run，合計 `59/59` 相符）。
- 派工器版本確認：
  - 執行中 Supervisor PID `3019031` 於 `2026-12-24T02:19:16Z` 啟動，實際執行版本為 `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf`（目錄建立時間 `2026-12-24T00:51:53Z`）。
  - `L17083`、`L17086`、`L17257`、`L17258` 的 `--json-schema` 參數皆明確指向 `.artifacts/releases/orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf/tools/development-orchestrator/schemas/worker-result.schema.json`。
  - 祖先與原始碼確認：`4adc88e238574193fed5a7e6625c5a8f46acabdf` 包含 PR #4310（`1199c21b`）、PR #4314（`a05e3e4f`）、PR #4364（`e2f6b39a`，DEV-2），並保留原 PR #3034 之 `bare_quota_error` 判定（`control_plane/infra/worker_failure_detector.py:262-268`）。
  - 磁碟連結事實備註：`.artifacts/releases/active` 軟連結於 `2026-12-24T16:40:07Z` 改指向 `orchestrator-81339c1a712e13ca1dc0d22cbf5c2715eac1c2c2`，但 PID `3019031` 尚未重啟，因此 `18:07Z` 與 `18:55Z` 實際執行版本均為 `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf`。

### 4.2 較早事件與不符條件紀錄（另列，不併入判定）

- **早於 `2026-12-24T02:33:20Z` 的輪替事件**：共 `54` 筆（`53` 筆 `antigravity_rotation_paused` + `1` 筆 `antigravity_rotation_redispatch`，最新一筆為 `2026-12-24T02:02:11Z` `L14345`，執行於舊版 `orchestrator-30b10d7bfbb474adee36b897f7694a3a8d0f8eb8`），其中**連同 `53` 筆 `antigravity_rotation_paused` 事件本身亦缺乏 `signal_source` 與 `provider_pause_authorized` 欄位**（與門檻後 `8` 筆 `paused` 均帶此兩欄不同）。
- **`gemini2` 鍵遺留冷卻欄位**：`gemini_until`（`2026-12-22T13:39:39Z`，已過期）與 `claude_until`（`2026-12-25T16:27:10Z`），均缺乏 `*_provenance`。
- **非正式合成測試檔**：`.orchestrator/evidence/wrk-123.json` 與 `wrk-124.json`（`task_id=null`、`log_path=null`、`kind=capacity/*`）。

---

## 步驟 5：Gemini 槽上輪改用備援池的原因（冷卻 vs 設定變更）

**結論：確定為冷卻（model rotation cooldown）造成，非設定變更。**

1. **設定檔未變更**：
   - `.orchestrator/config.local.json`（最後修改時間 `2026-12-23T17:37:11Z`）維持 `providers.gemini.antigravity.model = "gemini-pro-orchestrator"`、`model_rotation.primary = "gemini-pro-orchestrator"`、`model_rotation.fallback = "claude-sonnet-5-5-medium"`、`cooldown_seconds = 900`、`enabled = true`。
   - `.orchestrator/config.json`（最後修改時間 `2026-12-23T03:51:34Z`）亦於 `2026-12-24` 全日未變更。
2. **選派邏輯一致**：`common.py:451-471`（`select_rotation_model`，由 `adapters/antigravity.py:210-214` 呼叫）固定在 `gemini_until <= now` 時選回主池 `gemini-pro-orchestrator`，僅於 `gemini_until > now` 且 `claude_until <= now` 時切換至備援池 `claude-sonnet-5-5-medium`。
3. **實跑行為印證**：每次 900 秒冷卻到期後（`17:13:35Z`、`17:30:24Z`、`17:49:12Z`、`18:07:15Z`、`18:55:02Z`），`gemini` 槽 `worker_started` 皆自動回復主池 `gemini-pro-orchestrator`；唯有在主池冷卻窗內（例如 `16:56:12Z` 輪替後 900 秒窗內的 `17:09:27Z`、`17:10:02Z` 直接起工，以及各次 `antigravity_rotation_redispatch`）才使用 `claude-sonnet-5-5-medium`。

---

## 逐項驗收判定與 §0.7 證據對照表

| Finding／驗收項                                                                            | 原始碼依據與核對對象                                                                                                           | 舊版／基準 → 本輪讀回結果                                                                                                                                                                                                                                                                                                                                                       | 命令、退出碼、執行版本與證據位置                                                                                                                                 | 未驗項與具體限制                                                                                                                |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1. 輪替紀錄完整欄位（`run`、任務、佇列事件、槽位、訊號來源、授權結果、記錄時間、冷卻到期） | `.orchestrator/antigravity-rotation.json`、`supervisor_runtime.py:3337-3359`                                                   | **符合（`gemini` 鍵）**／**不符合（`gemini2` 遺留鍵）**：`gemini` 兩槽欄位齊全（`18:55Z` 快照與 `18:07Z` 對照快照）；`gemini2` 無 `*_provenance`                                                                                                                                                                                                                                | 唯讀 JSON 讀取與 `read_rotation_cooldown_provenance`（exit 0，`orchestrator-4adc88e2`）；SHA-256 `7bf177a5...`、`0259bca5...`                                    | `gemini2` 鍵為 DEV-2 前遺留紀錄，不併入通過判定                                                                                 |
| 2. 證據檔確認裸額度訊息，區分容量不足與帶 `Error:` 前綴                                    | `.orchestrator/evidence/*.json`、`.orchestrator/logs/*.log`、`worker_failure_detector.py:262-268,406-409`                      | **符合（`group_quota_exhausted` 純文字裸額度形式）**：4 筆真實紀錄皆 `quota/terminal`、單行純文字、無 `Error:`、非 `capacity`                                                                                                                                                                                                                                                   | `detect_failure_signal_in_lines` 與 `classify_failure` 重放（exit 0，`orchestrator-4adc88e2`）；日誌 SHA-256 `33a54260...`、`cef5c497...`                        | **基準時間後未觀測到原 PR #3034 之 JSON stream `antigravity_stream_result_error` 子形式**；合成測試檔 `wrk-123/124.json` 已排除 |
| 3. 記錄時間晚於 `2026-12-24T02:33:20Z` 並核對派工器版本                                    | `ai-activity-log.jsonl`、Supervisor PID `3019031`、`--json-schema` release 路徑                                                | **符合**：`18:55:04Z`/`18:55:10Z` 及 `18:07:26Z`/`18:07:34Z` 均晚於門檻；版本為 `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf`                                                                                                                                                                                                                                         | `git merge-base --is-ancestor` 驗證 PR #4310/#4314/#4364（exit 0）；`ps` 核對 PID `3019031`；較早 `54` 筆（`30b10d7b`）已另列排除                                | 磁碟 `.artifacts/releases/active` 已於 `16:40Z` 切換至 `81339c1a`，但運行中進程未重啟，實跑版本仍為 `4adc88e2`                  |
| 4. 同一佇列事件重派改用另一模型池且無重複派工                                              | `ai-activity-log.jsonl`（`evt-20261224T185500Z-3daef43f`、`evt-20261224T180427Z-7e965b05`）、`supervisor_runtime.py:3545-3566` | **符合（有輪替事件之 `49` 個佇列事件）／另列 `2` 筆未重派分支**：`18:55Z` 與 `18:07Z` 皆為 `gemini-pro-orchestrator -> claude-sonnet-5-5-medium -> antigravity_rotation_paused`；`49` 個有 `antigravity_rotation_*` 輪替事件之獨立 `queue_event_id` 異常 `0`；另 `2` 筆（`ba90251d`、`449b4696`）因記憶體准入門檻未重派而走 `kind=capacity` 900s 暫停，無備援池切換、無重複派工 | Python 唯讀全量掃描 `ai-activity-log.jsonl` 與 `.orchestrator/evidence/`（exit 0）；`18:07:34Z`–`18:22:26Z` `gemini` 暫停期間獲派 `0` 次，`gemini2` 正常獨立運作 | `pause_scope=gemini`（`scope=lane`）為正常雙池冷卻路徑；上述 `2` 筆未重派屬既有分支，不涉及程式修改                             |
| 5. 確認備援池切換原因為冷卻或設定變更                                                      | `.orchestrator/config.local.json`、`.orchestrator/config.json`、`common.py:451-471`、`adapters/antigravity.py:210-214`         | **符合（確認為冷卻造成）**：兩份設定檔於 `2026-12-24` 未變更；冷卻到期皆自動回復主池                                                                                                                                                                                                                                                                                            | `stat` 與唯讀 JSON 欄位檢查（exit 0）；對照 `17:13Z`–`18:55Z` 起工模型序列                                                                                       | 無                                                                                                                              |
| 6. 去識別化欄位與雜湊（無憑證、帳號或完整終端輸出）                                        | 本報告檔案                                                                                                                     | **符合**：僅含去識別化欄位、結構化形式描述與 SHA-256，不含完整終端行、憑證、帳號、主機名或使用者路徑                                                                                                                                                                                                                                                                            | 提交前靜態 regex 掃描與 `prettier --check`、`git diff --check`（exit 0）                                                                                         | 無                                                                                                                              |
| 7. 同一提交完成 Claude2 獨審及 CI 後合併 `dev`                                             | 本卡 branch 與 PR #4552                                                                                                        | **待驗**：已依 Claude2 獨審 `5706d0700` 完成 F1–F4 文件修訂，待重交 `Claude2` 複審                                                                                                                                                                                                                                                                                              | 本機修訂並驗證後推新候選，交接後由 GitHub bus 觸發完整 hosted CI                                                                                                 | 尚待 Claude2 獨立複審、hosted CI 通過與合併 `dev`                                                                               |
| 退修 F1（前候選 `5706d0700`）：四向表第 4 列 JSON stream 最新紀錄日期與查法                | `.local/review-ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV-3-5706d070/REVIEW.md`、四向表第 4 列                       | 舊版誤記 `2026-12-12` 且搜 `antigravity_stream_result_error` → 修正為 `2026-12-14T15:46:48Z`（當天 `gemini` 4 筆）並改搜 `Individual quota reached` 後核對日誌末行                                                                                                                                                                                                              | 唯讀重掃 `.orchestrator/evidence/`（exit 0）；保留「門檻後 0 筆」結論                                                                                            | 純文件修訂，無未驗項                                                                                                            |
| 退修 F2（前候選 `5706d0700`）：門檻後回執筆數漏列 `2` 筆記憶體准入未重派                   | `.local/review-ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV-3-5706d070/REVIEW.md`、步驟 2/3.3/4.1 與驗收第 4 項        | 舊版計 `57` 筆 → 修正為 `59` 筆，補列 `ba90251d` 與 `449b4696`（`kind=capacity` 900s 暫停、無備援切換、無重複派工），並將異常 `0` 限定於 `49` 個有輪替事件之佇列事件                                                                                                                                                                                                            | 唯讀核對證據檔與日誌雜湊、活動紀錄行號與 `supervisor_runtime.py:3545-3566`（exit 0）                                                                             | 既有分支，不改程式                                                                                                              |
| 退修 F3（前候選 `5706d0700`）：步驟 4.1 欄位來源寫錯                                       | `.local/review-ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV-3-5706d070/REVIEW.md`、步驟 4.1 與 4.2                     | 舊版籠統寫全部事件皆含兩欄 → 釐清僅 `8` 筆 `paused` 活動事件帶 `signal_source`/`provider_pause_authorized`，`49` 筆 `redispatch` 來源為證據檔（`57/57`、加未重派 `59/59`）；4.2 同步說明舊版 `53` 筆 `paused` 亦缺此兩欄                                                                                                                                                        | 唯讀掃描 `ai-activity-log.jsonl` 與 `.orchestrator/evidence/`（exit 0）                                                                                          | 純文件修訂，無未驗項                                                                                                            |
| 退修 F4（前候選 `5706d0700`）：最終判定未引用原卡現行條文                                  | `.local/review-ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV-3-5706d070/REVIEW.md`、最終判定節                          | 舊版未引用原卡現行 `next` → 引用 `2026-12-23T18:11:56Z` 兩句原文並明寫 Supervisor 另行裁定前原卡驗收仍未滿足                                                                                                                                                                                                                                                                    | `ai-status.sh show ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026`（exit 0）                                                                                   | 待 Supervisor 另行裁定                                                                                                          |

---

## 最終判定建議與接回原卡說明

1. **逐項核對結論**：`gemini` 槽於 `2026-12-24T18:55Z`（`evt-20261224T185500Z-3daef43f`）及 `18:07Z`（`evt-20261224T180427Z-7e965b05`）的兩組真實輪替紀錄，均符合「真實裸額度終端回執、`provider_pause_authorized=true`、晚於 `2026-12-24T02:33:20Z`、執行於含 PR #4310/#4314/#4364 之 `orchestrator-4adc88e238574193fed5a7e6625c5a8f46acabdf`、同一 `queue_event_id` 切換備援池且無重複派工、雙池冷卻後正確暫停 `gemini` 槽並改派他槽、冷卻而非設定變更」之全部條件。
2. **對 `existing_supervisor_bare_terminal_quota_pause_verified` 的判定與建議**：
   - 原卡 `ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026` 現行 `next`（`2026-12-23T18:11:56Z`）明確記載：「這個事件與歷史裸終端回執需分別核對」、「保留來源鍵，等待符合原契約的真實裸終端事件及選派回證」。
   - **現行結論：在 Supervisor 另行裁定前，原卡驗收仍未滿足**（門檻 `2026-12-24T02:33:20Z` 後尚未自然觀測到原契約 PR #3034 之 JSON stream `antigravity_stream_result_error` 真實回執，且上述兩句現行條文仍要求分別核對並保留來源鍵）。
   - **建議與裁定權歸屬**：若 Supervisor 另行裁定將純文字裸群組額度路徑（PR #4310/#4314/#4364）納入補齊依據，本報告提供之 `18:55Z`（及 `18:07Z`）真實事件**建議可補齊** `existing_supervisor_bare_terminal_quota_pause_verified`；另須留意門檻後 `59` 筆回執中有 `2` 筆（`ba90251d`、`449b4696`）因記憶體准入門檻未重派而走既有 `kind=capacity` 900 秒暫停分支。依原卡說明「不得將正常雙池冷卻直接判為身分遺失」，本次 `pause_scope=gemini`（`scope=lane`）屬正常輪替行為，未發現新程式缺陷；最終裁定權歸屬 Supervisor。
3. **接回原卡位置**：本卡完成 Claude2 獨審、CI 與合併 `dev` 後，將合併 SHA 與上述逐項判定回報原卡 `ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026`；原卡兩筆阻塞由 Supervisor 依上述裁定另行處理，本卡不代簽驗收。
