# 開發團隊書面回覆：DRTS 全專案進度複核 — 2026-12-13

- **回覆對象**：[ChatGPT 全專案進度複核（PR #3885）](project-progress-review-20261213.md)（合併至 `dev` commit [`5a490d70af7a6a806a659bff38db4214f9cb4505`](https://github.com/ajoe734/drts-fleet-platform/commit/5a490d70af7a6a806a659bff38db4214f9cb4505)）
- **原審查程式基線**：[`a9fe501a14bc84e17fd06f0c7728892095e9c16d`](https://github.com/ajoe734/drts-fleet-platform/commit/a9fe501a14bc84e17fd06f0c7728892095e9c16d)
- **本回覆對帳基準**：2026-12-13 21:35 Asia/Taipei（`2026-12-13T13:35Z`）；對照本機即時任務看板與 GitHub 即時 PR／workflow 狀態（`dev` 在合併 #3885 前進至 `0507bedda1b3e77cf6dc67336a71b087a8b34fad`，合併後為 `5a490d70af7a6a806a659bff38db4214f9cb4505`）
- **相關文件**：[全專案整合與驗收執行計畫](../03-runbooks/project-convergence-plan-20261213.md)、[證據快照 JSON](evidence/project-progress-review-20261213.json)、[SIP/WAV 驗收矩陣](voice-e2e-audio-simulation-acceptance-20261212.md)
- **誠實邊界聲明**：本文件為技術回覆與既有任務／證據對帳紀錄；除已明確標註合入或實測項目外，**不宣稱**尚未合併／尚在執行的任務已完成、不宣稱已啟動受控 VM runtime，也不代表全 86 案 D2/D3/D4 驗收通過。

---

## 1. PRG-01–PRG-13 與補充缺口總覽對照

| 編號 | 決議 | 對應既有看板 Task ID | Owner / Reviewer | 看板狀態（21:35 TPE） | 關聯 PR / 固定 SHA |
| --- | --- | --- | --- | --- | --- |
| `PRG-01` | 接受 | `VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210` | `Codex` / `Codex2` | `in_progress` | [#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818) (`f8243cf8fc`) |
| `PRG-02` | 接受（已合入） | `VOICE-R03-QUALIFICATION-REQUALIFY-20261210` | `Codex` / `Gemini` | `done` | [#3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804) merged (`0c84d3253`) |
| `PRG-03` | 接受（PR 已開） | `VOICE-R03-HISTORY-ORDER-AUTH-20261210` | `Gemini` / `Codex2` | `in_progress` | [#3886](https://github.com/ajoe734/drts-fleet-platform/pull/3886) (`45133aaa0b`) |
| `PRG-04` | 接受（排隊待寫） | `VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210` | `Codex2` / `Claude2` | `todo` | 排在 HISTORY 合併後取得單一寫入權 |
| `PRG-05` | 接受 | `ENTERPRISE-EMBED-S2-FLOW-20261209`、`PARTNER-BOOKING-PUBLIC-AND-PROGRAM-REAL-FLOWS-20261209`、`PARTNER-BOOKING-CANCEL-20261209` | `Codex2` / `Codex`·`Gemini`；`Codex` / `Claude2` | 前兩項 `in_progress`；Cancel `done` | [#3881](https://github.com/ajoe734/drts-fleet-platform/pull/3881) (`c6b4112b9b`)、[#3873](https://github.com/ajoe734/drts-fleet-platform/pull/3873) (`433171d344`)、[#3784](https://github.com/ajoe734/drts-fleet-platform/pull/3784) merged (`d4548d1991`) |
| `PRG-06` | 接受 | `VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212` | `Codex` / `Gemini2` | `backlog` | 依正式 route 實作與斷線回歸 |
| `PRG-07` | 接受 | `VOICE-E2E-*` 15 原卡 + `VOICE-E2E-LIVE-PROVIDER-001-DEV`、`VOICE-E2E-SIP-UA-SPIKE-001-DEV` | 依原卡分工（`Codex` / `Codex2` / `Pi`） | 5 `done`、2 `in_progress`、2 `blocked`、8 `backlog` | [#3851](https://github.com/ajoe734/drts-fleet-platform/pull/3851)/[#3853](https://github.com/ajoe734/drts-fleet-platform/pull/3853)/[#3854](https://github.com/ajoe734/drts-fleet-platform/pull/3854)/[#3855](https://github.com/ajoe734/drts-fleet-platform/pull/3855)/[#3863](https://github.com/ajoe734/drts-fleet-platform/pull/3863)/[#3866](https://github.com/ajoe734/drts-fleet-platform/pull/3866) merged；[#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850) (`087da476a1`)、[#3893](https://github.com/ajoe734/drts-fleet-platform/pull/3893) (`cfdefb1668`) open；[#3847](https://github.com/ajoe734/drts-fleet-platform/pull/3847) closed |
| `PRG-08` | 接受 | `VCS-LANGGEOQA-001`、`VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211`、`VOICE-R03-GEO-PORTS-WIRING-20261211`、`VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211` | `Claude2` / `Claude`；`Codex` / `Claude2` | `blocked` / `backlog` / `todo`；Google Destinations `done` | [#3756](https://github.com/ajoe734/drts-fleet-platform/pull/3756) merged |
| `PRG-09` | 接受 | `DRIVER-PLATFORM-BINDING-STATES-20261209`、`DRIVER-AUTO-ACCEPT-RADIUS-IN-DISPATCH-20261209` | `Gemini` / `Codex2`；`Codex` / `Codex2` | `integrating` / `blocked` | [#3875](https://github.com/ajoe734/drts-fleet-platform/pull/3875) (`0823514891`)、[#3882](https://github.com/ajoe734/drts-fleet-platform/pull/3882) (`7e79cb4128`) |
| `PRG-10` | 部分補充並接受 | `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211`、`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`、`VCS-RELEASE-001` | `Codex2` / `Claude2`；`Gemini2` / `Claude2`；`Claude` / `Claude2` | `todo` / `acceptance` / `blocked` | 維持 workflow/發布落後結論，補充 GCP Vertex AI 與 worker `/ready` 已實測就緒 |
| `PRG-11` | 接受 | `VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211` | `Claude2` / `Claude` | `backlog` | 排在 R03 `voice-booking` 修改完成後執行 |
| `PRG-12` | 接受 | `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV`、`SR-LIVE-DRIVER-001-DEV`、`SR-LIVE-DOC-001-DEV`、`SR-LIVE-FORWARD-001-DEV` 等 | 依各域獨立線原卡 | 分別推進中（Forward `done`） | [#3895](https://github.com/ajoe734/drts-fleet-platform/pull/3895)、[#3894](https://github.com/ajoe734/drts-fleet-platform/pull/3894)、[#3891](https://github.com/ajoe734/drts-fleet-platform/pull/3891)、[#3888](https://github.com/ajoe734/drts-fleet-platform/pull/3888) merged |
| `PRG-13` | 接受並補註細節 | 本回覆與原 `VCS-CLEANUP-001` / `VOICE-E2E-*` | — | 已更新 9 張 `VOICE-E2E-*` 規格指針 | PR #3885 merged (`5a490d70af`) |
| `PRG-ADD-01` | 補充既有 R03 缺口 | `VOICE-R03-NATURAL-RECORDING-CONSENT-20261210` | `Claude2` / `Claude` | `backlog` | [native-voice-route.ts](../../apps/voice-media-worker/src/server/native-voice-route.ts)、[server.ts](../../apps/voice-media-worker/src/server.ts) |

---

## 2. 逐項書面回覆（依審查報告 §7 格式）

### PRG-01｜P0：確認來源與當次 readback 的關聯尚待候選合併
- **Finding**：PRG-01；**接受**。
- **原任務與 owner**：`VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210`（owner `Codex`，reviewer `Codex2`，PR [#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818)）。
- **技術回覆**：確認基線 [`a9fe501a14bc`](project-progress-review-20261213.md) 下 `apps/voice-media-worker/src/server/native-voice-route.ts` 的確認來源綁定仍待 [#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818) 整合；接受已接線確認播放器本身不列為缺失，但「當次 readback 完成後來自目前 caller leg 的新回答」仍必須合併並在同候選驗證。
- **修復／反證**：由 `Codex` 沿 `codex/voice-r03-confirm-utterance-verified-20261212`（PR [#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818)）維護，覆蓋正／負向 `sourceUtteranceRefs`、過期 `proposal`／錯誤 `generation` 與 barge-in 後舊同意失效。
- **機器證據**：PR [#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818) 目前為 `OPEN`，最新 head 已更新至 `f8243cf8fc9c500f8a2a8a49faadcb608c51a1f9`。
- **交付狀態**：`implemented`（PR open 審查／整合中），尚未 `merged`、`deployed`，亦未完成 D2 實機音訊收證。
- **殘餘限制**：仍須獨立 review 通過、合入 `dev`、納入後續資格整合版本與真音訊閉環驗證。

### PRG-02｜P0：建單／改單資格應使用正式規則，不能寫死成功參數
- **Finding**：PRG-02；**接受（已於基線後合入 `dev`）**。
- **原任務與 owner**：`VOICE-R03-QUALIFICATION-REQUALIFY-20261210`（owner `Codex`，reviewer `Gemini`，PR [#3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804)）。
- **技術回覆**：在基線 `a9fe501a14bc` 時確未合入 `dev`，該時間點判斷成立。補充最新進展：PR [#3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804) 已於 `2026-12-13T11:07:53Z` squash merge 進 `dev`（merge SHA `0c84d3253`），並已將 `VoiceBookingDraftService.qualifyResolved` 接上正式建單／改單，拒絕過期 scope、未確認上車點與缺失 dispatch commands。
- **修復／反證**：候選 `4465d49a7e2261851388782b8893aea567b47c70`（PR [#3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804)）通過 `Gemini` 同代獨立審查。
- **機器證據**：CI run `49095140625`、`integration` run [`49095140701`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49095140701/job/151022429180)（7 files、81 passed、0 skipped）與 `ci-integ` job `151035394155` 成功；看板 `VOICE-R03-QUALIFICATION-REQUALIFY-20261210` 狀態已轉為 `done`。
- **交付狀態**：`implemented` + `merged` + `CI passed` + `D1 verified`（`dev` merge `0c84d3253`）；尚未進入 `shared-dev` 新部署，也尚未取得 `D2` 真 provider 通話驗證。
- **殘餘限制**：須與 PRG-01 (#3818)、PRG-03 (#3886)、PRG-04 等在後續統一凍結候選同版重測並部署。

### PRG-03｜P0：新來電驗證成功，仍無法自然取得自己的歷史訂單
- **Finding**：PRG-03；**接受（已開出修復 PR）**。
- **原任務與 owner**：`VOICE-R03-HISTORY-ORDER-AUTH-20261210`（owner `Gemini`，reviewer `Codex2`，PR [#3886](https://github.com/ajoe734/drts-fleet-platform/pull/3886)）。
- **技術回覆**：複核 [`voice-domain-tool-ports.ts`](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts) 與 [`voice-booking-authorization.service.ts`](../../apps/api/src/modules/voice-booking/voice-booking-authorization.service.ts)，基線確實在 `handleBeginIdentityVerification`／`handleCompleteIdentityVerification` 將初始 `context.authorizedOrderIds` 原樣回填 `allowedResourceRefs`，導致初始無資源的全新 voice session 驗證後仍無法查詢歷史訂單；且 `voice_otp`／`callback_otp`／`agent_assisted` 渠道不可混同已完成之 SMS OTP 冒稱通過。
- **修復／反證**：`Gemini` 已在分支 `gemini/voice-r03-history-order-auth-20261210`（PR [#3886](https://github.com/ajoe734/drts-fleet-platform/pull/3886)）實作身分驗證後依品牌與所有權解析歷史訂單（不採 ANI 推定、不升級 `callback_contact` grant），排在 `VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210` 前取得 `voice-domain-tool-ports.ts` 單一寫入權。
- **機器證據**：PR [#3886](https://github.com/ajoe734/drts-fleet-platform/pull/3886) 於 `2026-12-13T11:28:16Z` 建立，head SHA 為 `45133aaa0bb0f63b471e5c642ffce155352d715d`；正在等待 CI 與獨立審核。
- **交付狀態**：`implemented`（PR #3886 `in_progress`），尚未 `merged`、`deployed` 或在凍結版本完成 `D1`/`D2`。
- **殘餘限制**：須以全新無預設 `authorizedOrderIds` 之 session 跑通正式 gateway＋PG 正反向驗收，且不可用 stub OTP 代替真實授權解析。

### PRG-04｜P0：回撥 proposal 選 B，durable task 仍可能綁既有 A
- **Finding**：PRG-04；**接受**。
- **原任務與 owner**：`VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210`（owner `Codex2`，reviewer `Claude2`）。
- **技術回覆**：複核 [`voice-domain-tool-ports.ts`](../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)、[`voice-callback.service.ts`](../../apps/api/src/modules/voice-booking/voice-callback.service.ts) 與 [`w7-r03-handoff-recovery.integration.test.ts`](../../tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts)，確認基線 `prepare_callback` 雖已保留選定目標 B（未退回「ANI 優先於 B」），但確認後尚未在同一交易完成 B 的 `callbackRecipient` revision／consent 綁定；既有 VA-H10 整合測試亦確實在測試前置自行呼叫 `updateContactRole` 補齊狀態。
- **修復／反證**：看板任務已設為 `todo`，明確規定須待上游 `VOICE-R03-HISTORY-ORDER-AUTH-20261210`（PR #3886）合併且與 `REBOOK-PREFLIGHT` 協調後，再由 `Codex2` 單一寫入 `voice-domain-tool-ports.ts` 補齊同交易 contact binding、併發衝突偵測及不靠測試前置作弊的 PG 驗證。
- **機器證據**：`ai-status.json` 依賴鏈 `VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210` (`todo`) `depends_on: ['VOICE-R03-HISTORY-ORDER-AUTH-20261210']`。
- **交付狀態**：`todo`（等待單一寫入順位），尚未實作／合併／驗證。
- **殘餘限制**：未合併前，`A→B` 回撥切換與無預置 consent 的首次回撥不得宣告通過。

### PRG-05｜P0：企業／合作方案正式入口仍有樣板成功
- **Finding**：PRG-05；**接受**。
- **原任務與 owner**：
  - `ENTERPRISE-EMBED-S2-FLOW-20261209`（owner `Codex2`，reviewer `Codex`，PR [#3881](https://github.com/ajoe734/drts-fleet-platform/pull/3881)）
  - `PARTNER-BOOKING-PUBLIC-AND-PROGRAM-REAL-FLOWS-20261209`（owner `Codex2`，reviewer `Gemini`，PR [#3873](https://github.com/ajoe734/drts-fleet-platform/pull/3873)）
  - 已完成相關項：`PARTNER-BOOKING-CANCEL-20261209`（[#3784](https://github.com/ajoe734/drts-fleet-platform/pull/3784) 已 `done`）、企業 S1 receipt（[#3865](https://github.com/ajoe734/drts-fleet-platform/pull/3865) 已合併）。
- **技術回覆**：確認基線 `ent-embed-screens.tsx` 仍存在 `handoff-ok` 與 `EB-7K2E1D` 樣板成功，Partner program/site 亦有導頁式成功問題，維持沿既有 PR [#3881](https://github.com/ajoe734/drts-fleet-platform/pull/3881) 與 [#3873](https://github.com/ajoe734/drts-fleet-platform/pull/3873) 收斂而不新造第二套入口。
- **修復／反證**：#3881 已推進至第二輪修正候選 `c6b4112b9b65cb75a9cb98...`；#3873 候選 `433171d344c2827384be8a6d19305037c20db15d` 已獲 `Gemini` 核准並解決先前 `57P01` PG 清理干擾後重測。
- **機器證據**：PR [#3784](https://github.com/ajoe734/drts-fleet-platform/pull/3784) 已合併至 `dev`（`d4548d1991f341ac516d3f28eef6c23a616d583b`）；PR [#3881](https://github.com/ajoe734/drts-fleet-platform/pull/3881)（head `c6b4112b9b`）與 [#3873](https://github.com/ajoe734/drts-fleet-platform/pull/3873)（head `433171d344`）目前為 `OPEN`。
- **交付狀態**：#3784/#3865 `merged`；#3881/#3873 `in_progress`（待完成審查與合入），尚未對 `shared-dev` 新部署進行全路徑驗收。
- **殘餘限制**：真實 App handoff 尚未有端到端證據之環境仍須維持誠實停用或標記未驗。

### PRG-06｜P1：provider reconnect 只存在 adapter／評比 caller，正式路徑未接
- **Finding**：PRG-06；**接受**。
- **原任務與 owner**：`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`（owner `Codex`，reviewer `Gemini2`；相關協同卡 `VOICE-W7-PROVIDER-TURN-BINDING-20261212`、`VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212`、`VOICE-W7-HANDOFF-PENDING-PROOF-20261212`）。
- **技術回覆**：複核 [`native-voice-route.ts`](../../apps/voice-media-worker/src/server/native-voice-route.ts#L820-L835)，`case "ended":` 確實僅做清除且明示不嘗試重連；全 `apps/voice-media-worker/src/` 下 `.reconnect(` 只出現在 `comparison-collector.ts`。同意 VA-R06 須由產品層補齊有界重連、session snapshot／generation／receipt 恢復與失敗轉正式 handoff。
- **修復／反證**：維持由既有任務 `VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212` 按正式 `native-voice-route` 接回，不由測試 harness 代呼重連。
- **機器證據**：基線靜態稽核確認無誤；目前看板為 `backlog`。
- **交付狀態**：`backlog`（尚未實作與 D2 真斷線驗證）。
- **殘餘限制**：在產品重連修復合入前，VA-R06 僅能維持既有 fail-closed 行為，不可記為通過。

### PRG-07｜P1：有 Asterisk 套件和元件，但缺可核對的完整音訊叫車鏈
- **Finding**：PRG-07；**接受**。
- **原任務與 owner**：保留原 15 張 `VOICE-E2E-*` 任務卡及既有關聯開發執行卡（`VOICE-E2E-LIVE-PROVIDER-001-DEV` PR [#3893](https://github.com/ajoe734/drts-fleet-platform/pull/3893)、`VOICE-E2E-SIP-UA-SPIKE-001-DEV` PR [#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850)）。
- **技術回覆**：確認四個 Wave A leaf（[#3851](https://github.com/ajoe734/drts-fleet-platform/pull/3851)、[#3853](https://github.com/ajoe734/drts-fleet-platform/pull/3853)、[#3854](https://github.com/ajoe734/drts-fleet-platform/pull/3854)、[#3855](https://github.com/ajoe734/drts-fleet-platform/pull/3855)）與 [#3863](https://github.com/ajoe734/drts-fleet-platform/pull/3863)、[#3866](https://github.com/ajoe734/drts-fleet-platform/pull/3866) 已合併；另為避免剩餘 9 張未完成 `VOICE-E2E-*` 卡片持續指向已關閉的 PR [#3847](https://github.com/ajoe734/drts-fleet-platform/pull/3847)（`35e4cfa5c3`），已於合併 PR #3885（`5a490d70af7a6a806a659bff38db4214f9cb4505`）後，透過 `ai-status.sh note` 將該 9 張卡的規格指針更新對齊已合併 PR #3885 校正版三份文件（保留既有 card-specific 重用指令與原始 `backlog`/`blocked` 狀態）。
- **修復／反證**：依[整合計畫](../03-runbooks/project-convergence-plan-20261213.md)推進「最小雙向 RTP + 停用返回音訊負向對照 → 單一真實叫車閉環 (M2) → 10 smoke (M3) → 77 案 D2 義務與 86 案矩陣 (M4)」，並沿用 `VOICE-E2E-EVIDENCE-001` 將新產出 deterministic profile 統一為 `media_only_deterministic`。
- **機器證據**：PR #3850（`087da476a1`）與 PR #3893（`cfdefb1668`）目前為 `OPEN`；#3847 已 `CLOSED`；PR #3885 已於 `5a490d70af7a6a806a659bff38db4214f9cb4505` 合併進 `dev`。
- **交付狀態**：Wave A 元件與 D1 預檢 `merged`；hosted `D2_sip_audio_live_provider` 完整叫車閉環尚待實測。
- **殘餘限制**：目前尚無同一 Call-ID 下完整 `WAV → SIP/RTP → Asterisk → Worker → live provider → API/PG/dispatch → 回程 RTP/WAV` 通過紀錄。

### PRG-08｜P1：國台語與模糊地址是資料／對話品質驗證，不是加分類器
- **Finding**：PRG-08；**接受**。
- **原任務與 owner**：`VCS-LANGGEOQA-001`（owner `Claude2`，reviewer `Claude`）、`VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211`（`backlog`，owner `Codex`，reviewer `Claude2`）、`VOICE-R03-GEO-PORTS-WIRING-20261211`（`todo`，owner `Codex`，reviewer `Claude2`）；已合入項 `VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211`（[#3756](https://github.com/ajoe734/drts-fleet-platform/pull/3756) `done`）。
- **技術回覆**：同意不退回數字 IVR／意圖分類器，繼續重用 native speech session 與 `VoiceLocationService` 進行跨輪位置消歧與 pickup revision 綁定，同時依循 Geo 寫入順序待 PRG-04 (`CALLBACK`) 合併後解鎖 `VOICE-R03-GEO-PORTS-WIRING-20261211`。
- **修復／反證**：產品端依既有 R03 Geo 任務收斂；真人分層 130 筆語料與雙盲評分由外部採集平行準備，不以 synthetic 混語冒充真人品質結論。
- **機器證據**：corpus manifest 目前為 `2` 段合成國語＋`1` 段噪音、真人 final holdout `0/130`；PR #3756 已 `merged`。
- **交付狀態**：Google destinations `merged`/`done`；Geo ports 接線與真人語料 `backlog`/`todo`/`blocked`。
- **殘餘限制**：仍缺 130 筆合規去識別真人國台語／混語 holdout、母語雙盲評審及真路段可停靠 pickup 實測。

### PRG-09｜P1：司機偏好、綁定與各入口的履約一致性仍待收斂
- **Finding**：PRG-09；**接受**。
- **原任務與 owner**：`DRIVER-PLATFORM-BINDING-STATES-20261209`（owner `Gemini`，reviewer `Codex2`，PR [#3875](https://github.com/ajoe734/drts-fleet-platform/pull/3875)）、`DRIVER-AUTO-ACCEPT-RADIUS-IN-DISPATCH-20261209`（owner `Codex`，reviewer `Codex2`，PR [#3882](https://github.com/ajoe734/drts-fleet-platform/pull/3882)）。
- **技術回覆**：確認接單半徑與逐平台 auto-accept 尚未連貫到統一派單候選與跨端驗證，須沿兩支既有 PR 完成整合，並維持人工指派／預約與自動媒合規則分離。
- **修復／反證**：PR #3875（head `0823514891`）目前已進看板 `integrating`；PR #3882（head `7e79cb4128`）等待 `owned-mobility.service.ts` 單一寫入協調後合入。
- **機器證據**：PR [#3875](https://github.com/ajoe734/drts-fleet-platform/pull/3875) 與 PR [#3882](https://github.com/ajoe734/drts-fleet-platform/pull/3882) 目前均為 `OPEN`。
- **交付狀態**：#3875 `integrating`，#3882 `blocked`（等待單一寫入順序），尚未完成同版跨角色實測。
- **殘餘限制**：合入並部署後，仍須在同一 `orderId` 驗證乘客／Driver／Ops／帳務一致。

### PRG-10｜P1：部署、候選與可執行工作流落後最新碼
- **Finding**：PRG-10；**部分補充並接受**。
- **原任務與 owner**：`VOICE-R03-F4-CANDIDATE-REFREEZE-20261211`（`todo`，owner `Codex2`）、`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`（`acceptance`，owner `Gemini2`）、`VCS-RELEASE-001`（`blocked`，owner `Claude`）。
- **技術回覆**：完全接受報告關於「`dev` 程式碼超前於 `publish/v2026.12.10.0`（`2e8270f6c3`）與 F3（`0fe49a4774`）、`main`（`35cf3d43d0b`）尚未註冊 `voice-d2-live-provider-probe.yml`（API 查詢 404）」之結論，同意須由新候選完整通過 publish／deploy／promote／SHA 讀回才可計入環境部署信用。**補充實測現場前提**（免除重做 GCP 基礎設定之疑慮）：GCP 專案 `drts-dev-devcc-20260825` 於 2026-12-11 已實際完成 `aiplatform.googleapis.com` 啟用、`drts-dev-runtime@drts-dev-devcc-20260825.iam.gserviceaccount.com` 無條件綁定 `roles/aiplatform.user`，且 Secret Manager 已建立 `drts-dev-voice-media-internal-key`。
- **修復／反證**：2026-12-11 實測 Cloud Run `drts-dev-voice-media-worker-00011-crx` 帶認證請求 `/ready` 回傳 `HTTP 200`（`{"ready":true,"activeSessions":0,"maxConcurrentSessions":100}`），環境設定載入 `VOICE_NATIVE_ROUTE_ENABLED=true`、`VOICE_NATIVE_GEMINI_MODEL_ID=gemini-live-2.5-flash-native-audio` 與 `VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN=true`。
- **機器證據**：`gcloud services list`、`gcloud projects get-iam-policy`、`gcloud secrets list` 與 `/ready` 實測紀錄；目前 GitHub Actions workflow API 查詢 `voice-d2-live-provider-probe.yml` 仍回傳 HTTP 404（待正常升版進 `main`）。
- **交付狀態**：GCP Vertex AI 與 worker runtime 權限就緒；最新 `dev` 程式碼尚未透過新 `publish/v*` 成功重部署，D2 workflow 尚未在預設分支註冊。
- **殘餘限制**：在 admin image 修復版通過 `nightly-publish` + `deploy-dev` + `hourly-promote` 前，不將 `2e8270f6c3` 之後的程式碼計為已部署／可手動派發。

### PRG-11｜P2：單一 HTTP 入口已達成，內部重複實作與測試目標仍需整理
- **Finding**：PRG-11；**接受**。
- **原任務與 owner**：`VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211`（`backlog`，owner `Claude2`，reviewer `Claude`）。
- **技術回覆**：於基線 `a9fe501a14bc` 複核六個工廠函式（`createVoiceBookingCreateToolPort`、`createVoiceBookingChangeToolPort`、`createVoiceBookingQueryToolPort`、`createVoiceRefundToolPort`、`createVoiceCallbackToolPort`、`createVoiceIdentityToolPort`），確認在 `apps/` 與 `packages/` 下均無任何非測試 caller；三大服務檔行數（20,902 / 18,150 / 6,796）亦吻合。同意依現有依賴順序，待全部 `voice-booking` R03 修改合併後，再檢視移植有效斷言與移除孤立工廠／重複測試，保留真正有 caller 的 `VoiceHandoffToolPorts` 與正式 service。
- **修復／反證**：由 `VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211` 依 `depends_on` 順序執行。
- **機器證據**：`git grep` 對六個 factory 符號之基線掃描均僅命中各自定義檔與 `tests/unit/voice-customer-service/{book,change,query,refund,callback,auth}.test.ts`。
- **交付狀態**：`backlog`（排程等待上游 `voice-booking` 任務完成後開始）。
- **殘餘限制**：在移除前不可丟失僅存在孤立測試中的邊界保護與負向測試案例。

### PRG-12｜P1/P2：原生裝置、財務、外部介接與 Phase 2 分別驗收
- **Finding**：PRG-12；**接受**。
- **原任務與 owner**：依各條驗收線既有關聯卡執行，含 `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV`（[#3895](https://github.com/ajoe734/drts-fleet-platform/pull/3895)）、`SR-LIVE-DRIVER-001-DEV`（[#3894](https://github.com/ajoe734/drts-fleet-platform/pull/3894)）、`SR-LIVE-DOC-001-DEV`（[#3891](https://github.com/ajoe734/drts-fleet-platform/pull/3891)）、`SR-LIVE-FORWARD-001-DEV`（[#3888](https://github.com/ajoe734/drts-fleet-platform/pull/3888)）、`PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123-UNBLOCK-PLANNING-DECISION`（[#3884](https://github.com/ajoe734/drts-fleet-platform/pull/3884)）。
- **技術回覆**：同意 Web hosted 證據與原生 App 真機、PSP 模擬與真實沙盒、自營閉環與外部 Forwarder／Phase 2 AV 各自獨立取證，不交叉借用信用，也不拿外部等待阻擋自營閉環驗證。
- **修復／反證**：`SR-LIVE-FORWARD-001-DEV` (#3888) 與 `PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-...` (#3884) 已合入 `dev`；其餘 `-DEV` 離線檢查／契約回歸 PR 審查中。
- **機器證據**：PR #3888 merged（`6424595b5`）、PR #3884 merged（`7edcd587e`）；PR #3891 / #3894 / #3895 目前為 `OPEN`。
- **交付狀態**：各線分頭推進離線契約與證據整備，真機／真實 PSP／實車階段仍待實機執行。
- **殘餘限制**：真機 APK/IPA 與外部電商／金流沙盒／實車均需獨立環境與授權憑證。

### PRG-13｜P2：當前文件與實際進度不一致
- **Finding**：PRG-13；**接受，並補充本輪快照微調註記**。
- **原任務與 owner**：由各文件／收尾任務維護統一的 current pointer 與歷史紀錄對照；本回覆文件即為本輪補充節點。
- **技術回覆**：確認基線 `README.md`、`phase1_service_contracts_v1.md` 與 `tests/integration/voice-customer-service/w7-handoff-recovery/README.md` 確實存在過期描述；另補充三個針對 [PR #3885 證據快照](evidence/project-progress-review-20261213.json) 與基線說明的細節註記以利後續自動化解析：
  1. `evidence/project-progress-review-20261213.json` 的 `findings[].related_prs` 混用了 `null`、單一字串（`"3804"`）與逗號分隔字串（`"3881,3873"`），後續產出建議統一為字串陣列（如 `[]`、`["3804"]`、`["3881", "3873"]`）並補全所有關聯 PR。
  2. 審查報告第 2 節所述「19 個 workspace app」對應基線 `a9fe501a14bc` 下含 `package.json` 的 19 個 app；`apps/` 目錄共 20 個子目錄，其中已退休的 `apps/assisted-entry-web` 不含 `package.json`。
  3. PR #3885 提交後，另已開啟 `VOICE-W7-REBOOK-PREFLIGHT-20261212` PR [#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)（head `dcf85f3108`）推進換車跨產品預檢修復。
- **修復／反證**：維持保留歷史日期與失效證據原文不改寫，僅透過明確 current pointer、本回覆文件與已更新之 `ai-status.json` 任務指針消除新舊版本落差。
- **機器證據**：PR #3885 已合併（`5a490d70af`）；9 張未完成 `VOICE-E2E-*` 卡片已完成對齊更新。
- **交付狀態**：`merged`（PR #3885）+ 看板指針同步完成；本回覆隨同 PR 送審合入。
- **殘餘限制**：`README.md`、`phase1_service_contracts_v1.md` 等歷史文件尚未在本次一併改寫，留待 `VCS-RELEASE-001`／文件 owner 依收尾規格補上統一 current banner。

### PRG-ADD-01（補充既有 R03 缺口）｜自然語音錄音同意尚未接入正式入口
- **Finding**：PRG-ADD-01（補充項目，來自即時看板 R03 追蹤清單）。
- **原任務與 owner**：`VOICE-R03-NATURAL-RECORDING-CONSENT-20261210`（`backlog`，owner `Claude2`，reviewer `Claude`，`depends_on: ['VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210']`）。
- **技術回覆**：PRG-01–PRG-13 未點列此項既有 R03 任務。現況 [`apps/voice-media-worker/src/server.ts`](../../apps/voice-media-worker/src/server.ts#L255) 目前僅接 DTMF 的 `attachPbxRecordingConsent`，`createNaturalRecordingConsentRecorder`（`pbx-recording-consent.ts`）尚未在正式 `native-voice-route.ts`／`server.ts` 路徑呼叫，僅見於單元測試。此項為 `VOICE-R03-F4-CANDIDATE-REFREEZE-20261211` 的明列前置依賴，補記於此以確保後續 F4 凍結前不遺漏。
- **修復／反證**：排在 `VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210`（PR #3818）之後取得 `native-voice-route.ts` 寫入權，完成正式自然錄音同意接線與單元／整合驗證。
- **機器證據**：看板任務 `VOICE-R03-NATURAL-RECORDING-CONSENT-20261210` 現為 `backlog`。
- **交付狀態**：`backlog`（排隊等待 PR #3818 合併後開始）。
- **殘餘限制**：在接入並驗證自然錄音同意前，F4 凍結依賴尚未齊備，M4 真人錄音合規鏈亦需同步驗證同意證據。
