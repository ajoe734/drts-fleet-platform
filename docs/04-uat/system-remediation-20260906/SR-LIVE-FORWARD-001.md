# SR-LIVE-FORWARD-001 第三方轉單驗收

> 本文件由 **SR-LIVE-FORWARD-001-DEV** 提交離線規格候選，供原卡 **SR-LIVE-FORWARD-001** 接回；不代表原卡的外部驗收完成。依[原卡執行規格](../../03-runbooks/system-remediation-20260906/SR-LIVE-FORWARD-001.md)，四項 live gate 仍待取得真實證據。原卡 owner 應在本文件合併後以候選 SHA 唯讀核對，再決定何時進行授權驗收。

目前待驗。先核對簽約供應商、授權隔離 sandbox、契約版本、回呼與簽章規格、候選實際註冊的 adapter。若只有 SandboxAdapter 或介面仍標示 configuration_required，停止外送。不得用本機 acknowledged 值代替供應商簽署回執。

每個案例分別建立隔離測試單，記錄基準與候選完整 SHA、部署 SHA、執行命令與結果、UTC 時間、資源代號、去識別訂單關聯碼。由授權執行方提供雙向驗簽結果及受控回執索引，不附金鑰、原始標頭或訂單內容。

| 案例 | 核對順序 | 最終判定 |
| --- | --- | --- |
| 接受並完成 | 收單回呼、accept、平台確認、complete、重新讀取 | 平台確認與完成回執皆可關聯，鏡像與平台一致，未建立自營派車；`accept_pending` 不算已確認，`completed` 原生狀態映射 `completed_synced` |
| 拒絕 | 收單、廣播、單一司機 reject、供應商拒絕回執、重新讀取 | 該司機退出候選且無後續承接；訂單可維持 `broadcasted` 供其他司機接受，不能把局部 `rejected` 誤寫成訂單終態 |
| 平台取消 | 建立鏡像、收到已驗簽取消回呼、重新讀取 | `cancelled_by_platform` 與平台一致，保留取消原因代碼；若任務已活躍，核對司機可見性及任務關閉，不套用自有單取消政策 |
| 搶單失敗 | 本地接受後平台判定 `lost_race`、重新讀取 | 保留平台權威快照與外部勝者關聯，關閉司機任務，未誤判為本地成功或建立自有行程 |

逐案核對回呼和外送的驗簽判定、供應商終態、持久化回讀與清理紀錄。對重複回呼、先取消後完成及多平台競態，記錄平台提供的事件序號／時間與實際鏡像結果；若有逆序覆寫，列為差異待修，不宣稱已通過。缺回執、重讀不一致或版本不同均保留待驗，交獨立審查。若契約缺少必要動作，記下具體差異，勿在驗收卡修改共用 adapter。

## 離線案例與正式契約對照（SR-LIVE-FORWARD-001-DEV）

基準 `a9fe501a14bc84e17fd06f0c7728892095e9c16d` 的本檔尚不存在；取回專用工作區草稿 SHA256 `ea535a2d8139f7ff968aacd2fd20ed3f0fb0cf38accc151a95ceb896c5dde497` 並保留其原有規格，對照本分支基底 `0c84d3253a17231f8d0509260d324b53bef24c4`（`origin/dev`）。以下為**文件內容核對**，非舊版行為失敗後修正版通過的產品回歸；本卡未修改業務程式。正式語意見 [PRD §11.2](../../../phase1_prd_detailed_v1.md#112-forwarded-訂單狀態)、[Service Contracts §3.7](../../../phase1_service_contracts_v1.md#37-forwarder-service)、[SC-015～017 原文](../../../phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/02_acceptance_scenarios_gherkin.md#25-forwarder)。

| Finding／驗收項 | 原始碼依據與離線實測（本機測試為 stub，非供應商） | 缺少的正式證據／限制 |
| --- | --- | --- |
| SC-015 接受 | [forwarder.test.ts](../../../tests/unit/forwarder.test.ts) 呼叫 `ForwarderService.ingestExternalOrder` → `broadcastOrder` → `relayDriverAccept` → `syncNativeStatus(confirmed_by_platform)`；檢查 `accept_pending`、確認碼、鏡像與空的自有派車／任務列表。測試的 `createStubAdapter(UBER).accept` 固定 acknowledged；同步狀態由測試直接輸入。 | 真收單回呼、accept 外送簽署回執、平台確認與權威 readback 尚無；此案例**沒有**完工回執、正式雙向驗簽或 PG 回讀。 |
| 拒絕（C033） | [ForwarderService.rejectForwardedOrder](../../../apps/api/src/modules/forwarder/forwarder.service.ts) 本地移除 `candidateDriverIds`、訂單仍 `broadcasted`；[controller](../../../apps/api/src/modules/forwarder/forwarder.controller.ts) 提供司機 reject 入口。 | 上述 4 個 unit case **未測** reject；service 此路徑未呼叫 adapter `reject`。需供應商拒絕回執、候選司機移除後的持久化 readback 與未承接證據，不能拿本地動作當雙向回執。 |
| 完成（C033） | `ForwarderService.syncNativeStatus(nativeStatus: "completed")` 映射為 `completed_synced`；[adapter 介面](../../../apps/api/src/modules/forwarder/forwarder-adapter.interface.ts) 宣告 `complete`。 | 上述 4 個 unit case **未測** completed；service 此同步路徑未呼叫 adapter `complete`。需完成外送／回呼正式契約與簽署收據、平台完成終態與重讀；不可把介面存在當作已對接。 |
| SC-016 lost_race | 同一 unit 檔先本地 accept 後直接 `syncNativeStatus(lost_race)`，斷言狀態、外部勝者快照及無自有訂單；`closeDriverTasksOnTerminalState` 在 service 中呼叫 `cancelForwarderTasks`。 | 未以實際建立的 forwarded driver task 驗證任務關閉；無平台競態回執、真 webhook 驗簽、PG readback 或跨平台對帳。測試的 `acceptedDriverId` 仍留在鏡像並不表示成功承接。 |
| SC-017 平台取消 | 同一 unit 檔建立 LINE_TAXI 鏡像後直接 `syncNativeStatus(cancelled_by_platform)`，斷言取消原因快照與 adapter health `degraded`/`credential`。 | 未測真取消 callback、司機活躍任務可見／關閉、自有單取消政策隔離或重讀；必須以供應商權威狀態和簽署回執核對。 |
| 持久化／對帳邊界 | 第四個 unit case mock `ForwarderRepository.loadState/persistChanges`，驗證重載與 sync 寫入呼叫；`syncNativeStatus` 更新 `authoritativeSnapshot`，失敗時 service 另有 reconciliation/manual fallback 路徑。 | mock 不是正式 schema/PG 的讀回；沒有測重複／逆序 webhook、拒絕／完成回執或清理，均不得列通過。 |

**契約差異與寫入權**：`ForwarderModule` 目前只註冊 `GrabTaiwanAdapter`（`productionStatus: configuration_required`，accept/reject/complete 與 `verifyWebhook` 都拒絕，`MISSING_PROVIDER_CONTRACT`）及回傳 stub acknowledged／stub 驗證的 `SandboxAdapter`；單元測試額外注入 UBER stub，未證明正式 UBER adapter 已註冊。`ForwarderAdapterInterface` 雖含 accept/reject/complete/verifyWebhook，但沒有簽署收據的身份／序號／驗簽結果契約；`ForwarderService` 的 reject 是本地候選退出，complete 是原生狀態同步，不可擅稱對外 reject/complete 已實作。**DRIVER-PLATFORM-BINDING-STATES-20261209** 保留 adapter 唯一寫入權；其交付後由原卡 owner 對最終註冊、契約與候選部署 SHA 做唯讀重核，不在本文件卡修改 adapter。

**四項原卡 live gate（全部待供應商／授權執行方提供，不由本卡結案）**：`authorized_forwarder_sandbox`（簽約方、隔離資源與許可範圍）、`signed_ingress_egress_receipts`（各案例回呼及外送的雙向驗簽結果與受控 receipt index，尤其缺 reject/complete）、`cancel_lost_race_reconciliation`（兩個終態及逆序／重複事件對帳與持久化 readback）、`live_candidate_sha`（真部署來源完整 SHA、契約版本與受控執行紀錄）。無授權不呼叫供應商，不啟動本機服務；本候選文件 SHA 不能充作 live deployment SHA。原卡接回本文件及下列測試紀錄後仍保持外部 blocked，至四項有可取回證據才進行 live 驗收。

**本輪檢查（基底 `0c84d3253a17231f8d0509260d324b53bef24c4`）**：`timeout 180s pnpm exec vitest run tests/unit/forwarder.test.ts` → exit 0，Vitest v4.1.4，1 file / 4 tests passed，10.08s（本機 stub／mock 範圍如上；未跑 live、PG、browser）。相對路徑連結 8 筆以 Node `fs.existsSync` 核對，missing 0（exit 0）；`git diff --cached --check` → exit 0。候選 SHA、同版 CI 與 Codex2 獨立審查由本卡 handoff／candidate lifecycle 追蹤，未得結果不得標示通過。
