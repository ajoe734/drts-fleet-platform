# DRTS Supervisor 接續執行規格 — 2026-12-16

> **2026-12-20 後續複核：** 本頁是12/16歷史快照；目前進度與執行規格改讀[12/20最新版](project-supervisor-continuation-20261220.md)。#4070/#4074/#4075/#4080/#4086已有後續合併，以下舊候選失敗不可當成目前未修狀態。

- 撰寫、來源核對與文件整合：**ChatGPT**。日期依 Asia/Taipei。
- 本輪程式基準：`59c65d7c50be389d734a69ec584f69de7c1b943b`。最新 PR、CI、實際 checkout、artifact 分開見[證據報告](../04-uat/project-progress-verification-20261216.md)。
- 使用者已要求將結論寫進 GitHub，讓 Supervisor 繼續執行。下列是具體工作規格及採納要求；**本次未連上現場 runtime board，沒有偽造已指派、已啟動或已完成的收據**。
- 沿用[12/13 全專案 M0–M5](project-convergence-plan-20261213.md)、[原 15 張音訊卡](voice-e2e-audio-simulation-execution-plan-20261212.md)及[#3984 的 43 份詳細規格](https://github.com/ajoe734/drts-fleet-platform/blob/afd2d1879fbc5d1f44a6ff419ca62d198026dab6/docs/03-runbooks/project-remediation-work-items-20261215.md)。43 = 18 語音、15 音訊、10 平台；原始 39 份為歷史版本。
- **C01–C16 是本文件的接續指令索引，Vxx/Axx/Pxx 是舊規格索引，均不是新增任務 ID。** [JSON補充](project-supervisor-continuation-20261216.json)保留43項完整映射，不能當作第二看板或直接匯入器。

## 1. Supervisor 第一個動作：採納並讀回

1. 以現場 active release 提供的 `STATUS_CLI` 確認 canonical status root、執行模式及當前 task；查現行/歸檔原卡與既有後續修復卡，不重建相同 ID。沒有拿到 runtime 的本回合不代寫 ai-status.json。
2. 保留原 owner/reviewer、candidate generation、review/CI/merge 與 acceptance 歷史。對已有acceptance/done卡需要修碼時，沿原 reviewer 的 request-acceptance-review/reopen流程處理；不直接改status。
3. 用既有 `assign` + `TASK_METADATA_JSON` 只補核對過的規格metadata。`task_spec_ref` 接本節並保留原規格引用；`write_scopes` 與 `required_acceptance` 合併原值，不刪舊gate。各C項列出的路徑是建議範圍，不是自動取得的寫入權限。
4. `show` 讀回每張卡後才算採納。`note` 只記next/last_update/log，不能證明規格metadata已同步。GitHub bus沒有 `/assign` 或文件自動匯入命令；一般PR留言僅為交接。
5. 沿既有dispatch繼續工作，在採納收據記錄真正 dispatch/run ID。沒有派出記錄就報「規格已採納、待派工」，不能說agent已執行。

下列是**現場真正 Supervisor 的命令形狀**。變數都須來自剛讀回的同一張卡；本回合沒有執行這些命令，也不能用假身份繞過worker guard。

```bash
"$STATUS_CLI" list
"$STATUS_CLI" show "$TASK_ID"

# Supervisor context；RECONCILED_TASK_METADATA_JSON 僅含已核對的規格補充。
# 不放 status、owner/reviewer、candidate/review/CI/merge/acceptance evidence。
TASK_METADATA_JSON="$RECONCILED_TASK_METADATA_JSON" \
  "$STATUS_CLI" assign "$TASK_ID" "$TASK_OWNER" "$TASK_REVIEWER" "$TASK_TITLE"

"$STATUS_CLI" show "$TASK_ID"
"$STATUS_CLI" sync
```

採納收據至少記錄：本文件commit、active release SHA、status root身份、原task/後續卡映射、spec/scope/acceptance前後值、owner/reviewer、candidate/generation未被誤改的讀回、readback hash、真正dispatch/run ID。完整機器模板見同目錄JSON。沒有證據的值保持null/false。

控制平面依據：[AI collaboration](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/AI_COLLABORATION_GUIDE.md)、[assign/note/show](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/tools/development-orchestrator/bin/ai_status.py)、[transaction](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/tools/development-orchestrator/control_plane/usecases/task_board_commands.py)、[candidate lifecycle](https://github.com/ajoe734/drts-fleet-platform/blob/59c65d7c50be389d734a69ec584f69de7c1b943b/tools/development-orchestrator/skills/candidate-lifecycle.md)。

## 2. 優先度與平行作業

| 工作線 | 立即可做 | 同版最後驗收依賴 | 共用 writer |
| --- | --- | --- | --- |
| 正式建單 C02 | PG失敗定位、Geo/task/恢復修復 | C04實際叫車讀回 | domain/Geo/recovery與C07/C09/C10/C12協調 |
| 錄音 C03 | API同一issuer、正式PG正負案例 | 實際PBX authority/ack/finalize | admission/recording與C13協調 |
| 完整叫車 C04 | B01 no_branch定位、素材、receipt/CI整理 | 建單修復C02；錄音profile依C03 | full-booking/scenario owner |
| 真PBX C05 | 已合併runtime、雙向SIP/RTP與負向控制 | 最終業務閉環消費C04 | COMPOSE唯一writer；UA/RTP分開 |
| D2 C06、語言C14 | 觀測、fault、語料、案例評分 | recovery依C02；Audio-SIP依C05 | provider observer、corpus各獨立 |
| 候選收斂 C07/C08/C13 | 原PR審查、allocation、測試承接 | 各自同候選gate | 不重做已存在候選 |
| 全平台 C15 | 原P項/Driver候選/裝置與外部資源 | 各項自己的正式證據 | 各app/provider原owner |
| CI與總證據 C16 | 對帳、pipeline/版本指標 | 各成果適用acceptance | CI及release指標各一位writer |

相依欄位只限制所指的最後整合驗收，不是所有人都等前項done。不要為了併行新增第二套產品入口或第二份任務清單。清理PR審查、非語音任務與素材準備不必等待第一通成功。PSTN不是隔離SIP/WAV的前置條件。

## 3. 逐項接續指令

每項由現場Supervisor對回現有卡後，保留原詳細規格並採納下列差異。來源與候選狀態見本輪報告/evidence，執行前再刷新head；不能把此快照當即時owner/status。

## C01

**採納本次規格、對帳已合併成果與原 43 項**

- 優先度：P0。
- 接回原任務：`VOICE-E2E-REGISTER-001`、`VOICE-E2E-REPORT-001`、`SR-ACCEPT-001`。
- 原規格索引：A01、V04、V06、V10、V13。
- 已核對狀態：文件待現場 Supervisor 採納；本次未讀或寫 runtime board。

**唯讀核對範圍（不修改控制平面程式）**

- `tools/development-orchestrator/bin/ai_status.py`
- `tools/development-orchestrator/control_plane/usecases/task_board_commands.py`

**工作內容**

1. 用 active-release STATUS_CLI 讀現行單卡及歸檔索引；以原 task、PR、finding 對回既有開發／repair／acceptance 卡。Cxx/Vxx/Axx/Pxx 都不是新 task ID。
2. 將 #4071、#4057、#4062、#4055、#3968、#4059、#4063 等已合併成果標成重用基礎；留下原實際驗收義務。不要再把 #4032/#4051/#4069 等被取代 PR 當未開發阻礙。
3. 保留 task_spec_ref 原有規格入口與完整驗收；用本文件章節連回原規格。透過 assign + TASK_METADATA_JSON 更新經核對的 metadata，隨後 show 讀回。note 不能代替 metadata 更新。
4. 對已接受／已歸檔卡依既有 reviewer/reopen 或有來源的後續修復卡處理，不用同 ID 重新建卡，不修改候選歷史。

**正向驗收**

- 43 個既有文件索引均有 resolved canonical task 或明確未解 mapping；owner/reviewer/候選與原 gates 可讀回。
- 採納收據記錄實際文件 commit、active release、單卡讀回 hash；真正派出 worker 後另記 dispatch/run ID。

**拒絕/失敗驗收**

- 沒有收據時不能寫「已派工／已執行」；不能建立第二份 ai-status、第二個 dispatcher 或依 prose 自動覆寫任務。

**必要證據：** adoption receipt、單卡 metadata before/after 摘要與 hash、原卡/歸檔映射、未解項清單。

**並行與重用界線：** 由現場真正 Supervisor 操作現有交易。這裡的程式路徑僅供核對，不授權修改控制平面程式。

## C02

**修正省略 task_ref 的旅程綁定，補齊資格回歸與恢復投影**

- 優先度：P0。
- 接回原任務：`VOICE-PREPARE-BOOKING-TASK-BINDING-20261216`、`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`、`VOICE-R03-QUALIFICATION-REQUALIFY-20261210`。
- 原規格索引：V06、V07、V10。
- 已核對狀態：#4070 e94b849… 候選新增 PG 7/7 通過；完整 R03 為 244 pass / 1 fail，尚不能接受。
- 相關PR：[#4070](https://github.com/ajoe734/drts-fleet-platform/pull/4070)、[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)、[#3968](https://github.com/ajoe734/drts-fleet-platform/pull/3968)。

**修改/核對範圍**

- `apps/api/src/modules/geo/voice-location.service.ts`
- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `apps/voice-media-worker/src/server/native-provider-recovery.ts`
- `tests/integration/voice-customer-service/r03-qualification.integration.test.ts`
- `tests/unit/voice-w7-provider-recovery-20261212`

**工作內容**

1. 從 run 49787037130/job 153385876445 的 r03-qualification 失敗重現：on_demand→scheduled/out-of-area 案例在準備階段預期 ok 卻 rejected。先取正式錯誤與階段，不推定所有失敗同一根因。
2. 沿 #4070 的唯一未綁定有效 task 推導設計，讓同一旅程 pickup/dropoff/search/select/prepare 使用同一 task；多候選或已鎖定訂單不得猜配。
3. 對照 native-provider-recovery.ts recordLocation：省略 task_ref 的第二地點或重查不得被舊 prior/issued 條件丟棄；同時保留跨旅程隔離與版本檢查。
4. 與 #3887 共同核對 savePreparedProposal、資格快照與時間改動；完成合法新旅程正向後，重跑不合法改單負向。保留 session、scope、lease、expiry、版本與確認保護。

**正向驗收**

- 自然對話省略 task_ref 仍能完成一筆訂單；同一通兩筆不同旅程各自獨立。
- 原新增 7 案及完整適用 R03 PG gate 同候選通過、零 skip；重查/重選/斷線恢復保留正確地點與命令收據。

**拒絕/失敗驗收**

- 跨 session、跨旅程、過期地點、舊 resolution version、已綁定訂單的錯誤地點都拒絕；不得把資格測試改成接受非預期 rejected。

**必要證據：** 舊失敗與新成功的同義案例、完整 checkout/head/merge-ref SHA、PG run/job、恢復投影與業務讀回。

**並行與重用界線：** Geo/domain/recovery 與 C07、C09、C10、C12 共用檔案需單一 writer；測試與錯誤分析可平行。

## C03

**讓有效口頭錄音同意取得同一正式錄音授權**

- 優先度：P0。
- 接回原任務：`VOICE-R03-NATURAL-RECORDING-CONSENT-20261210`、`VCS-RECORDING-001`。
- 原規格索引：V05。
- 已核對狀態：#4071 已合併 Worker 捕捉；API readScopedRecordingConsent 仍只認 DTMF，屬已讀碼缺口。
- 相關PR：[#4071](https://github.com/ajoe734/drts-fleet-platform/pull/4071)。

**修改/核對範圍**

- `apps/api/src/modules/voice-booking/voice-pbx-admission.service.ts`
- `apps/voice-media-worker/src/server/pbx-recording-consent.ts`
- `tests/integration/voice-customer-service/r03-natural-recording-consent.integration.test.ts`

**工作內容**

1. 重用 #4071 的告知後 speech slot、可信 caller evidence、同視窗競爭與取消流程；不重新實作 Worker。
2. 追完 issueRecordingAuthority/verifyPairedRecordingDisclosure→readScopedRecordingConsent。除了 asterisk-dtmf 前綴，還有 digit/timingSource 專屬檢查；依已保存的 speech_llm evidence 支援同一 issuer，不能偽裝成按鍵事件。
3. 把有效口頭肯定 PG 案例改為要求實際有效 authority；現有 returned/issued 是否存在的相等比較允許兩者皆 undefined，不能當正向成功。
4. 在授權隔離 PBX 驗證 authority→啟動錄音→ack→停止/finalize，記錄拒絕時可繼續服務的正式政策。

**正向驗收**

- 完成告知後、同通/同 leg/同 media epoch 的有效口頭肯定真的產生可驗證 authority；DTMF 合法正向仍通過。
- PBX 實際依該 authority 啟停並有對應 receipt；錄音證據與業務確認用途分離。

**拒絕/失敗驗收**

- 拒絕、模糊、告知前回答、回音、過期或重播、錯誤 session/lease/leg/media epoch、callback 同意均不得授權錄音。

**必要證據：** 正式 API/PG 正負結果、notice/consent/authority 關聯、PBX ack/finalize 與受控音訊 artifact hash。

**並行與重用界線：** API scope 由 Supervisor 加回原卡或既有後續卡；與 C13 admission 清理協調，不能新增 speech 專屬第二 issuer。

## C04

**讓最新完整語音叫車正向與拒絕案例真正通過**

- 優先度：P0。
- 接回原任務：`VOICE-E2E-LIVE-PROVIDER-001-DEV-4`、`VOICE-E2E-LIVE-PROVIDER-001`、`VOICE-E2E-SCENARIO-001`、`VOICE-E2E-API-DB-001`、`VOICE-E2E-EVIDENCE-001`、`VOICE-E2E-CORPUS-001`。
- 原規格索引：A03、A06、A07、A08、A09。
- 已核對狀態：#4054 最新 39f44bd… run 49765085017 的兩通均 failed；正式 API/PG 已接通，media_path 仍是 ari_loopback。
- 相關PR：[#4054](https://github.com/ajoe734/drts-fleet-platform/pull/4054)、[#4070](https://github.com/ajoe734/drts-fleet-platform/pull/4070)。

**修改/核對範圍**

- `tests/e2e/voice-audio/provider/full-booking`
- `tests/e2e/voice-audio/scenario`
- `tests/e2e/voice-audio/api-db`
- `tests/e2e/voice-audio/evidence`

**工作內容**

1. 沿 #4054 原 branch/harness 修正並保留嚴格判準。B01 在 pickup search 後 no_branch；以安全的 provider/tool/audio 觀察定位是回覆、caller branch 或等待條件，不用擴大 timeout 掩蓋。
2. 接入 C02 修復後，讓 B01-reject 不再於三次 prepare_booking 收到 RESOURCE_NOT_ACCESSIBLE 而提早停止。針對同一症狀逐步定位，不以 PR 已合併代替實跑。
3. caller WAV 分支依真實回覆/事件選擇；expected tools 僅事後判讀。保留正式 controller/gateway/domain、真 PG、真 provider，外部 Geo fixture 明列。
4. 在既有授權 hosted 環境和既有額度內執行；先修確定缺陷再重跑，收據收集失敗也要保留原失敗、cleanup 及費用。共用 workflow 由 CI writer 處理。

**正向驗收**

- B01 同一通：LLM 自主找地點與選定→準備→可聽覆誦→該輪新自然確認→唯一 order/dispatch/driver task/receipt 可讀回。
- B01-reject 同樣到達有效提案與覆誦，再收到真正拒絕，業務副作用為零；兩通分開判定。

**拒絕/失敗驗收**

- 未到確認就停住且零訂單仍是失敗；不能由 harness 呼叫業務工具、預建訂單、注入同意或刪案例來補 pass。

**必要證據：** source/image/schema/provider/model/corpus/case SHA、caller/assistant 分軌與來源、工具/提案/決定/收據/DB關聯、費用與cleanup。

**並行與重用界線：** 原 DEV-4 owner 統整。full-booking 路徑目前在 #4054 候選而非本次 dev；先取該候選再修改。準備素材與caller分析不等待 C02。最終自然錄音驗收另依 C03，不把所有工作綁成一個 barrier。

**最後整合驗收依賴：** C02；前置分析/葉節點工作按上述界線平行。

## C05

**把已合併 Asterisk、RTP、COMPOSE 元件接成真 SIP/WAV 閉環**

- 優先度：P0。
- 接回原任務：`VOICE-E2E-ASTERISK-001`、`VOICE-E2E-SIP-UA-SPIKE-001`、`VOICE-E2E-RTP-001`、`VOICE-E2E-COMPOSE-001`。
- 原規格索引：A02、A04、A05、A13。
- 已核對狀態：#4057 程序控制、RTP 截止/量測與 COMPOSE 元件已存在；最新整通證據仍是 ARI loopback。
- 相關PR：[#4057](https://github.com/ajoe734/drts-fleet-platform/pull/4057)、[#4056](https://github.com/ajoe734/drts-fleet-platform/pull/4056)、[#4066](https://github.com/ajoe734/drts-fleet-platform/pull/4066)、[#4050](https://github.com/ajoe734/drts-fleet-platform/pull/4050)、[#4026](https://github.com/ajoe734/drts-fleet-platform/pull/4026)。

**修改/核對範圍**

- `tests/e2e/voice-audio/asterisk`
- `tests/e2e/voice-audio/rtp`
- `tests/e2e/voice-audio/compose`
- `tests/e2e/voice-audio/sip-ua-spike`
- `tests/e2e/voice-audio/sip-ua-preflight`

**工作內容**

1. 重用 #4057 runtime/readiness、既有 UA driver、RTP 分軌與 COMPOSE lifecycle/resource pins；不要重開 #4032 舊實作或另造第二個啟動腳本。
2. 先做真 Asterisk 最小雙向 SIP/RTP 正向，確認 outbound 有音訊，再做截斷返回音訊負向；維持同來源、隔離 namespace 與程序所有權。
3. 再將 C04 的正式 Worker/provider/API/PG 綁到真 Asterisk Stasis/Bridge/ExternalMedia，逐階段讀 readiness、媒體與業務證據。
4. 沿既有 COMPOSE 入口加 profile/adapter 並註明所有 synthetic 邊界；正常/故障/取消均回收本輪資源，不能停止其他輪或正式 PBX。

**正向驗收**

- 一通真 Asterisk SIP/WAV 經正式產品鏈到唯一建單/派單/司機任務並有 caller 回程音訊；來源版本一致。
- 插話後舊音訊殘留、截止延遲、loss/jitter、掛斷與cleanup 有實際捕捉及可重算量測。

**拒絕/失敗驗收**

- 無返回音訊負向只有在上游確有送出音訊時才有效；synthetic ARI/離線 fake process 不能取得真 Asterisk acceptance。

**必要證據：** Asterisk build/runtime/version、SIP事件、雙向RTP/WAV與hash、COMPOSE階段receipt、同通DB讀回、正負控制與cleanup。

**並行與重用界線：** COMPOSE/啟動契約一位 writer；ASTERISK、UA、RTP 可以獨立平行。最小媒體驗證不依賴 C04；最終業務閉環消費 C04 結果。PSTN 不是前置條件。

**最後整合驗收依賴：** C04；前置分析/葉節點工作按上述界線平行。

## C06

**補正式 provider 觀測與故障恢復證據，不跨連線拼接**

- 優先度：P1。
- 接回原任務：`VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212`、`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`、`VOICE-E2E-FAULT-001`、`VOICE-E2E-EVIDENCE-001`。
- 原規格索引：V04、V07、A07、A10。
- 已核對狀態：#4055 evaluator 已合併；#4065 為後續候選。R01 實際 provider observer 接線與不支援事件仍須逐項讀回。
- 相關PR：[#4055](https://github.com/ajoe734/drts-fleet-platform/pull/4055)、[#4065](https://github.com/ajoe734/drts-fleet-platform/pull/4065)、[#3968](https://github.com/ajoe734/drts-fleet-platform/pull/3968)。

**修改/核對範圍**

- `tests/d2/voice-customer-service`
- `tests/e2e/voice-audio/provider`
- `tests/e2e/voice-audio/faults`
- `tools/voice-d2-live-provider`
- `apps/voice-media-worker/src/server/native-provider-recovery.ts`

**工作內容**

1. 重用 #4055 同連線/同工具事件判讀與 #3968 產品恢復；核對 #4065 最新 candidate 的 C07 重播拒絕與新ID受理。
2. 把 observer 接到本次真正 live provider connection，保留 connection/session/turn/item/call/generation 來源；查 Gemini 未提供的 arguments.delta 是否屬該原義務的可支持事件，不用合成事件補齊。
3. 對真斷線、重連、多task、命令已成功但回覆遺失、舊世代輸出做故障注入；與 C02 recovery projection 修復一起驗。

**正向驗收**

- 同一工具的輸入、完成、結果屬同一權威連線及turn；重連後已完成命令以receipt對帳且不重做。
- 受支持的原D2義務有實際 provider 證據；其餘列 not_run/unsupported 與具體解法，不偷偷加 pass。

**拒絕/失敗驗收**

- 跨連線事件拼接、被拒 call ID 重播、矛盾派送證據、舊 generation/舊確認均拒絕。

**必要證據：** 真provider觀測bundle、故障時間線與對帳、每個D2義務結果、scope/version與raw artifact hash。

**並行與重用界線：** observer/harness owner 可先做接線與離線拒絕測試；產品 recovery 由 C02 共用writer處理。

**最後整合驗收依賴：** C02；前置分析/葉節點工作按上述界線平行。

## C07

**收斂跨產品重訂候選與取消後部分成功處理**

- 優先度：P1。
- 接回原任務：`VOICE-W7-REBOOK-PREFLIGHT-20261212`、`VOICE-W7-REBOOK-FOLLOWUP-20261212`、`VOICE-W7-REBOOK-PG-20261212`。
- 原規格索引：V08。
- 已核對狀態：#3887 最新 7b239b8… CI/integration 已成功，沿原 reviewer 收斂；不再寫成 PG 尚未執行。
- 相關PR：[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)、[#4044](https://github.com/ajoe734/drts-fleet-platform/pull/4044)、[#4052](https://github.com/ajoe734/drts-fleet-platform/pull/4052)。

**修改/核對範圍**

- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `apps/api/src/modules/voice-booking/voice-booking-draft.service.ts`
- `tests/integration/voice-customer-service/w7-r03-journey-geo.integration.test.ts`

**工作內容**

1. 先審原 #3887 exact head 與所有未解 finding；#4044 PG receipt、#4052 durable followup 已合併者直接重用。
2. 與 C02 協調 shared proposal/task binding 變更；前置可售性、資格與兩筆旅程不得互相套用。
3. 以真正先查新方案、分別說明取消與新訂單條件、各自確認的音訊旅程補驗；取消成功新訂單失敗必須能恢復追蹤並正確告知。

**正向驗收**

- 跨產品合法重訂有兩階段確認及可追溯操作receipt；部分成功、重送、重連後讀回一致。

**拒絕/失敗驗收**

- 不可售新方案不得先取消；不把一個同意跨用在兩個不同承諾；失敗不得謊稱整組成功或再次取消。

**必要證據：** 同候選review/CI/merge、正負PG案例、B11語音與業務readback、partial-success/followup receipt。

**並行與重用界線：** domain/proposal writer 與 C02 共用，其他agent可平行檢查PG及準備B11素材。

## C08

**完成轉人工原子性與實際接手閉環**

- 優先度：P1。
- 接回原任務：`VOICE-HANDOFF-ENQUEUE-ATOMICITY-20261215`、`VCS-HANDOFF-001`、`VCS-PBX-001`、`VCS-TELEPHONY-001`、`VCS-CALLBACK-001`。
- 原規格索引：V12。
- 已核對狀態：#4034 3f25a063… 真PG16/16與unit16/16已通過；CI仍有兩個migration allocation invariant失敗。
- 相關PR：[#4034](https://github.com/ajoe734/drts-fleet-platform/pull/4034)。

**修改/核對範圍**

- `apps/api/src/modules/voice-booking/voice-handoff.service.ts`
- `apps/api/src/modules/voice-booking/voice-handoff-tool-ports.ts`
- `apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts`
- `infra/migrations`
- `tests/integration/voice-customer-service/w7-r03-handoff-recovery.integration.test.ts`
- `docs/04-uat/system-remediation-20260906/schema-allocation.json`
- `tests/unit/system-remediation/sr-partner-notify-con-20260917/sr-partner-notify-con-20260917.test.ts`
- `tests/unit/system-remediation/sr-recovery-contracts-20260911/sr-recovery-contracts-20260911.test.ts`

**工作內容**

1. 依 repository 既有 schema allocation 規則處理 #4034 新 migration V0149 與保留配置 max148 不一致；核實正式分配，再修兩個 invariant，不能放寬range測試。
2. 保留長原因完整寫入、入列失敗回滾 session/control owner 與併發/replay PG保護。不得把過去某通500無SQLSTATE推定為已證實同一DB原因。
3. 由LLM自主 request_handoff 或客戶語意要求發起，經入列、排隊/撤回、座席接受、媒體接手與AI停止，另驗無座席回撥替代。

**正向驗收**

- 兩個allocation invariant與必要CI同候選通過；原16PG/16unit回歸保留。
- request_handoff→隊列→實際席位/媒體ack→owner切換都有同通receipt；取消排隊與callback替代可完成。

**拒絕/失敗驗收**

- 入列/轉接失敗不得留下半切換；不得雙重接手；客戶拒絕回撥不得建立callback。

**必要證據：** migration分配與CI結果、PG rollback/replay、真正席位接手/媒體ack、callback readback。

**並行與重用界線：** migration分配與其他schema writer協調；handoff/C11 callback交易邊界一位writer。

## C09

**讓查單參數在正式已授權資料集合內生效**

- 優先度：P1。
- 接回原任務：`VCS-QUERY-001`、`VCS-COMPOSE-001`。
- 原規格索引：V02。
- 已核對狀態：本次dev讀碼確認 handleListBookings 的 _args 尚未使用。
- 相關PR：[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)。

**修改/核對範圍**

- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `packages/contracts/src/voice-agent-tools.ts`
- `tests/unit/voice-customer-service`
- `tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts`

**工作內容**

1. 沿原正式查單service處理from/to/status/hint與穩定排序；先確定時區/日期邊界及可解指代，避免由模型自行挑未授權訂單。
2. 在 #3984 formal-domain-regression 的承接測試上補正式caller；保留舊expected-fail證據並於真正修復後改為正常正向斷言。

**正向驗收**

- 授權集合內日期、狀態、那筆/上一筆指代與排序正確；空集合明確可對話澄清。

**拒絕/失敗驗收**

- 跨帳戶/tenant/過期grant不讀；含糊hint不得默選錯單；測試不得把filter缺失當預期行為。

**必要證據：** 正式domain/PG篩選與時區測試、原red→新green、工具回覆與權限集合對照。

**並行與重用界線：** domain/contracts與C02/C10/C12單一writer；測試檔承接先與#3984owner對齊。

## C10

**讓身份驗證宣告、實際通道與授權一致，補市話流程**

- 優先度：P1。
- 接回原任務：`VCS-AUTH-001`、`VOICE-R03-HISTORY-ORDER-AUTH-20261210`。
- 原規格索引：V03。
- 已核對狀態：本次dev仍宣告四method，但正式begin一律phone OTP→sms.sendOtp。

**修改/核對範圍**

- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts`
- `packages/contracts/src/voice-agent-tools.ts`
- `tests/integration/voice-customer-service/r03-history-order-auth.integration.test.ts`

**工作內容**

1. 盤點既有SMS/語音/回撥/座席能力與原卡scope；讓工具可用method、真正delivery、challenge與grant一致，無法提供者回可恢復unavailable與有效替代。
2. 補市話可實際完成的正式驗證鏈；不以ANI直接授權歷史訂單，不把SMS送出標成voice_otp/callback_otp/agent_assisted成功。
3. 從全新session且無預先授權訂單開始，成功驗證後才解析scope內可讀訂單並進入查單/改單/取消。

**正向驗收**

- 手機與市話各有實際支持的驗證正向；method/delivery/grant一致且身份取得後能完成原自助業務。

**拒絕/失敗驗收**

- 錯誤OTP、重放、過期、跨用途/跨session拒絕；callback_contact不能升級booking_access；無可用method不得聲稱成功。

**必要證據：** provider delivery及驗證receipt、正式grant與查單readback、方法能力表與正負PG案例。

**並行與重用界線：** auth/domain/contracts同writer；method能力不能用新的意圖分類器或強制人工替代整體自助範圍。

## C11

**修正未指定回撥時間的投影與SLA語意**

- 優先度：P1。
- 接回原任務：`VCS-CALLBACK-001`、`VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210`。
- 原規格索引：V14。
- 已核對狀態：本次dev mapDbTaskRow仍把null due_at投影成1970-01-01。
- 相關PR：[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)、[#3966](https://github.com/ajoe734/drts-fleet-platform/pull/3966)。

**修改/核對範圍**

- `apps/api/src/modules/voice-booking/voice-callback.service.ts`
- `packages/contracts/src/voice-callback-operations.ts`
- `apps/ops-console-web/app/callcenter/voice-callbacks/page.tsx`
- `apps/ops-console-web/app/callcenter/page.tsx`
- `tests/unit/voice-customer-service`

**工作內容**

1. 依原產品規則定義未指定回撥時間與SLA，統一write/read projection/contracts/isSlaBreached/排序/顯示。
2. 重用#3966收件人版本與同意交易；新增正式durable service/PG讀回正反例，將#3984對應expected-fail於修復後改正常斷言。

**正向驗收**

- 有時間保持原值；null/未指定在API與Ops顯示相同語意，不變epoch、不因此顯示逾期。

**拒絕/失敗驗收**

- 過期對象/同意/修改版本仍拒絕；不能把1970列作「修正後預期」，不可降低原回撥交易義務。

**必要證據：** durable PG行與response、Ops顯示/排序/SLA驗證、recipient/consent regression。

**並行與重用界線：** callback與handoff取代交易交集由C08共同writer；Ops兩頁與contracts一併收斂。

## C12

**逐項承接後續審查的V15–V18，不以摘要覆蓋finding**

- 優先度：P1/P2。
- 接回原任務：`VCS-BOOK-001`、`VCS-CHANGE-001`、`VCS-HANDOFF-001`、`VCS-CONFIRM-001`、`VCS-REFUND-001`、`VCS-ORDERCORE-001`、`VOICE-R03-QUALIFICATION-REQUALIFY-20261210`、`VOICE-R03-CONFIRM-TX-DISPATCH-20261210`。
- 原規格索引：V15、V16、V17、V18。
- 已核對狀態：四項為#3984後續開發者複核補充；本輪不冒稱已重新動態重現所有四項。實作前對最新整合候選再核。
- 相關PR：[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)、[#3887](https://github.com/ajoe734/drts-fleet-platform/pull/3887)。

**修改/核對範圍**

- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
- `apps/api/src/modules/voice-booking/voice-booking-draft.service.ts`
- `apps/api/src/modules/voice-booking/voice-booking.repository.ts`
- `apps/api/src/modules/owned-mobility/owned-mobility.service.ts`
- `apps/api/src/modules/owned-mobility/owned-mobility.repository.ts`
- `tests/integration/voice-customer-service`

**工作內容**

1. V15：需專人產品的正式工具結果應給LLM可使用的handoff建議與原因，讓模型依語意選request_handoff；不自動把所有預約取消轉人工。
2. V16：確認後執行前重驗提案內容hash，逐一核對booking/change/refund等已列動作，重用canonical-json與正式proposal。
3. V17：正式資格guard已有者只補缺的正負回歸；缺資格或需求資料的改單不得繼續，不重寫已存在guard。
4. V18：confirm時重新確認最新order狀態與revision，改單不得修改已完成訂單；取消也補同樣競態與負向，沿正式交易保持原子性。

**正向驗收**

- 四finding各有最新SHA、正式caller與舊/新結果；已修項給反證，未修項提供實作與範圍。

**拒絕/失敗驗收**

- payload確認後變更、終態競態、缺資格不得產生副作用；不把handoff建議改為傳統意圖路由。

**必要證據：** 對應原V15–V18逐項表、正式domain/PG正負與並發結果、工具回覆/handoff建議證據。

**並行與重用界線：** 按原43項中V15–V18詳細規格承接，不另建四張重複卡；domain共享writer與C02/C07/C09/C10協調。

## C13

**合併既有清理候選，再完成embedded/legacy與退休入口清理**

- 優先度：P1/P2。
- 接回原任務：`VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211`、`VCS-CLEANUP-001`、`VCS-COMPOSE-001`、`SR-FLEET-DATA-001`、`REFERRAL-EMBED-MIGRATE-20260616`、`SYS-UI-005`。
- 原規格索引：V01、V09、P03、P04。
- 已核對狀態：#3984最新afd2d187… CI綠但未merge；基準dev仍含六個工廠與舊heuristic。
- 相關PR：[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)。

**修改/核對範圍**

- `apps/api/src/modules/voice-booking/voice-confirmation.service.ts`
- `apps/api/src/modules/voice-booking/voice-booking.repository.ts`
- `apps/voice-media-worker/src/server.ts`
- `apps/voice-media-worker/src/server/media-worker-server.ts`
- `apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts`
- `apps/passenger-web`
- `apps/concierge-portal-web`
- `apps/tenant-portal-web`
- `pnpm-workspace.yaml`
- `pnpm-lock.yaml`
- `playwright.config.ts`
- `.github/workflows/ci.yml`
- `.github/workflows/ci-integ.yml`

**工作內容**

1. 先沿#3984原review/merge完成六factory、heuristic、Channel複製資料與Fleet training stub的既有刪除；保留最新開發者43項規格與expected-fail修改，不重做第二個cleanup PR。
2. V09先把confirm/state/no-pbx/replay/DBQA測試移到正式service/repository，逐案保存有效拒絕/回放/持久化/交易；再刪createVoiceConfirmationPort/createVoiceStatePersistencePort等影子工廠。保留正式mapOperationReceiptRow。
3. 按symbol拆除server的fixture-only dialogue/coordinator/session composer與額外POST /sessions/WS接線；同檔composeNativeVoiceDuplexSessionFactory、admission、recording、drain等正式功能保留。fixture-only不等於已證明兩套production同時運行。
4. P04先把map/OIDC/lifecycle/idempotency測試移到現行正式caller，再刪三個退休app的可執行殼、workspace/lock/CI/playwright/i18n入口。保留退役404契約與短README。
5. P03保留真正Academy功能，後續只收斂Fleet dashboard/drivers訓練指標，不把訓練重報未開發。

**正向驗收**

- 每個被刪symbol有caller/import盤點與測試承接；正式鏈與原案例分母不減。
- 退休apps不再可啟動/建置或進CI，現行UI正常，退役URL仍符合404；rg找不到未遷移import。

**拒絕/失敗驗收**

- 不能因檔名含legacy/mock就整檔刪除，不能刪正式native factory、receipt mapper、有效回歸或退役保護；不新增v2/compat入口。

**必要證據：** 原PR最新head與merge、刪前/刪後caller表、承接測試對照、正式功能回歸、entry/workspace/CI inventory。

**並行與重用界線：** C13按API/Worker/退休UI切片給不同writer；共用server、contracts、lockfile與CI各一位writer。P04 canonical歸檔映射先由Supervisor解析。

## C14

**驗國台語混說與模糊地點，再完成原86案分層矩陣**

- 優先度：P1。
- 接回原任務：`VCS-LANGGEOQA-001`、`VCS-LANGUAGE-001`、`VCS-GEO-001`、`VCS-EVAL-001`、`VOICE-E2E-CORPUS-001`、`VOICE-E2E-CASE-MAP-001`、`VOICE-E2E-86-RUN-001`。
- 原規格索引：V11、A03、A11、A14。
- 已核對狀態：已有案例/語料/量測工具；本輪未取得完整同版86案與真人國台語品質通過證據。

**修改/核對範圍**

- `tests/fixtures/voice-customer-service/cases-86.json`
- `tests/fixtures/voice-customer-service/stratified-corpus-plan.json`
- `tests/fixtures/voice-audio-e2e`
- `tests/e2e/voice-audio/case-map`
- `apps/voice-media-worker/src/language/language-router.ts`

**工作內容**

1. 維持LLM持續多輪理解與工具選擇；國台語可混用、更正、插話、同通切換，不用數字選單或regex intent gate縮小服務範圍。
2. 補「XX與YY交叉口便當店旁邊」等候選查找、追問、方位/道路側、同名地標、停靠可行性及最後確認；來源不足時澄清，不能猜精確座標。
3. 沿原86案例與77個D2義務：先一通、10 smoke，再按D0–D4與D2-Audio-SIP逐案報告；speech synthetic與真人holdout分開。
4. 準備語料與雙語評分可平行；通過分母保持原manifest，不能把130定義檢查、單元測試數或只有語音包數當已跑案例。

**正向驗收**

- 同版每案有來源、模型/語言、音訊、語意正確性、工具決策與業務結果；原定品質門檻由原規格量測。
- 候選不唯一時自然追問，經使用者確認的可停靠上車點才進正式建單。

**拒絕/失敗驗收**

- 混語、低信心、地點歧義不得臆造結果或自動強制人工；未執行/失敗/skip分列，不補虛構百分比。

**必要證據：** case-map逐案run、corpus provenance/hash、真人標註與評分、原規格門檻、音訊和業務收據。

**並行與重用界線：** 語料、案例、地圖驗證可立即並行；最終Audio-SIP列只有C05真鏈證據才給credit，D3真人與席位義務保留原owner。

**最後整合驗收依賴：** C05；前置分析/葉節點工作按上述界線平行。

## C15

**承接全平台剩餘驗收，先收斂現有候選而非重開發**

- 優先度：P1/P2。
- 接回原任務：`ENTERPRISE-EMBED-S2-FLOW-20261209`、`PARTNER-BOOKING-PUBLIC-AND-PROGRAM-REAL-FLOWS-20261209`、`PARTNER-BOOKING-CANCEL-20261209`、`DRIVER-AUTO-ACCEPT-RADIUS-IN-DISPATCH-20261209`、`DRIVER-PLATFORM-BINDING-STATES-20261209`、`DRIVER-OPS-INSTRUCTION-AND-ACTION-RECEIPTS-20261209`、`SR-LIVE-DRIVER-001`、`NATIVE-SIGNED-BUILD-READBACK-20261123`、`SR-LIVE-FINANCE-001`、`SR-LIVE-FORWARD-001`、`BUREAU-R11-EXISTING-TRIP-RECORD-SOURCE-FOLLOWTHROUGH-20261025`、`BUREAU-R13-AGENCY-PORTAL-DEPLOY-WIRING-20261025`、`SR-LIVE-DOC-001`、`SR-LIVE-PUSH-001`、`SR-LIVE-MAIL-001`、`SR-ACCEPT-001`。
- 原規格索引：P01、P02、P05、P06、P07、P08、P09、P10。
- 已核對狀態：#4047 a353bb0… 最新CI/integration與已列journey工作流成功；其餘P項本輪是明確承接而非重新全量動態稽核。
- 相關PR：[#4047](https://github.com/ajoe734/drts-fleet-platform/pull/4047)。

**修改/核對範圍**

- `apps/enterprise-dispatch-web`
- `apps/partner-booking-web`
- `apps/driver-app`
- `apps/passenger-app`
- `apps/api/src/modules/billing-settlement`
- `apps/api/src/modules/forwarder`
- `apps/api/src/modules/agency-access`
- `docs/03-runbooks/system-remediation-20260906`
- `docs/04-uat/system-remediation-20260906`

**工作內容**

1. P01：企業embed與Partner公用/方案/取消，取最新修復merge與同一訂單UI→API→PG旅程；P02：接單半徑/auto-accept與binding實際派單、正負範圍。已完成者只補所缺驗收。
2. P05：#4047交原reviewer審查；真機以同版驗登入/背景定位/離線補送/推播/SOS/營運指示/動作receipt。PAX簽章build、3DS返回、store/連線按原卡證據，不能從web CI推定真機。
3. P06：PSP正式成功/失敗/webhook/重送/對帳與retry_capture；P07：Forwarder正式provider契約、平台權威receipt與回復。外部契約缺少時列精確交付，不把adapter stub算成功。
4. P08：Agency權威資料來源與實際部署後只讀查詢/授權/拒絕。P09：PDF檔案可取回、push/mail實際收件證據及重試去重。
5. P10：AV/ROC/Recorder按原Phase2任務找canonical ID、真設備介面與receipt；mock/in-memory不能算實車。先映射既有任務，不憑空定新ID或刪仍有價值的介面。

**正向驗收**

- 每個P項保留原詳細規格，逐一給最新task/owner/候選/已驗/待驗/外部交付；成功需UI/裝置/provider/DB/部署中適用的同版證據。

**拒絕/失敗驗收**

- 不得用所有PR合併或unit pass聲稱全平台完成；不能把語音阻礙變成所有非語音任務的依賴。

**必要證據：** 原P01–P10詳細規格的逐項接受證據、真機/provider/readback、精確缺件及後續owner。

**並行與重用界線：** 依原43項按獨立app/adapter平行；C13只處理P03/P04。#4047綠CI不自動等於真機完整驗收。

## C16

**收斂同候選CI、驗收、發布與開發者回饋**

- 優先度：P0/P1。
- 接回原任務：`VOICE-E2E-CI-001`、`VOICE-E2E-REPORT-001`、`VOICE-R03-F4-CANDIDATE-REFREEZE-20261211`、`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`、`VCS-RELEASE-001`、`SR-ACCEPT-001`。
- 原規格索引：V10、V13、A07、A12、A15。
- 已核對狀態：元件合併、CI、正式通話、真Asterisk、真人/真機與部署仍需分開給證據。
- 相關PR：[#4062](https://github.com/ajoe734/drts-fleet-platform/pull/4062)、[#4054](https://github.com/ajoe734/drts-fleet-platform/pull/4054)、[#3984](https://github.com/ajoe734/drts-fleet-platform/pull/3984)。

**修改/核對範圍**

- `tests/e2e/voice-audio/ci`
- `tests/e2e/voice-audio/evidence`
- `docs/04-uat/voice-customer-service-release-candidate.md`
- `.github/workflows/ci.yml`
- `.github/workflows/ci-integ.yml`
- `.github/workflows/deploy-dev.yml`

**工作內容**

1. 沿#4062離線runner結果轉換與既有case-map/evidence，將未發現、skip、fail、pass分開；#4054的ui-shared-order-e2e失敗與live-call失敗分案處理，不混同根因。
2. 選定整合候選後固定source/worker/API image/migration/provider/model/corpus/case-map；CI的實際checkout若是PR merge-ref須另記，不能直接當PR head或已merge。
3. owner完成scoped checks後以draft PR→正式handoff→bus ready→原reviewer exact SHA審查→CI/merge→required_acceptance。文件PR亦不冒稱已正式交審。
4. 每個里程碑立即更新同一驗收報告；最終共享dev/發布另附部署workflow與服務/image/schema讀回，不以GitHub合併當上線。不同意finding者用下方反證格式回覆原項。

**正向驗收**

- 每項驗收由同一可追溯候選/實際checkout與artifact支撐；有不相符版本即不給該候選credit。
- 原task required_acceptance全部逐鍵有receipt後才依既有lifecycle完成；已合併能力不因報進度而重開。

**拒絕/失敗驗收**

- 不以PR測試merge SHA、partial CI、expected-fail、skip、定義數或未驗部署拼成總pass；無adoption receipt不得宣稱Supervisor已執行。

**必要證據：** candidate/review/CI/merge/acceptance對照、artifact與source hash、部署服務讀回、逐finding書面回覆。

**並行與重用界線：** CI和release指標一位writer；各owner平行交原artifact，report owner只讀核對不代改產品。

## 4. 原 43 項完整承接索引

下表只做映射，不複製第二份完整規格，也不以43當未完成功能數。P10尚無已核實canonical ID，P04有歸檔映射需求，C01需先處理。其餘原卡已完成者，保留成果，僅接續明確未驗項。

| 原索引 | 原工作規格 | 接續指令 |
| --- | --- | --- |
| V01 | 本輪已做：移除無 caller 的工具工廠、語言 heuristic 與複製資料，保留正式回歸 | C13 |
| V02 | 正式查單支援日期、狀態、指代與穩定排序 | C09 |
| V03 | 身份驗證方法與實際通道一致，補可用市話流程 | C10 |
| V04 | 統一 provider 工具 schema 與正式 validator，定位無效 Geo 提案 | C01、C06 |
| V05 | 把自然錄音同意接到正式開場語音輪 | C03 |
| V06 | 把 Geo 額度、真地圖與普通計程車上車資格接進正式工具 | C01、C02 |
| V07 | 完成正式 native provider 斷線與 pending 命令恢復 | C02、C06 |
| V08 | 取消後重訂先驗新方案，補部分成功與補償 | C07 |
| V09 | 移除仍掛在正式啟動組合的舊語音路徑與嵌入式影子工廠 | C13 |
| V10 | 已合併R03修復只做同版正式旅程回歸，不重複開發 | C01、C02、C16 |
| V11 | 國台語混用與模糊上車點的能力分層驗收 | C14 |
| V12 | LLM主動轉人工、排隊撤回、實際接手與回撥收據閉環 | C08 |
| V13 | 凍結新整合候選、修正current指標並取得同版發布證據 | C01、C16 |
| V14 | 回撥未指定時間不能投影成1970，統一dueAt與逾時語意 | C11 |
| V15 | 產品需專人處理時，把轉人工建議交給模型 | C12 |
| V16 | 確認後執行前，所有動作統一重驗提案內容雜湊 | C12 |
| V17 | 補測試：訂單缺少資格或需求資料時不得改單 | C12 |
| V18 | 確認時重驗訂單狀態：修正改單會改到已完成訂單，並補取消的測試 | C12 |
| A01 | 對回原 15 張音訊卡、開發子卡與現行驗收規格 | C01 |
| A02 | 完成真 Asterisk 雙向媒體診斷並固定唯一 UA driver contract | C05 |
| A03 | 補齊一通閉環與十個 smoke 的多輪音訊分支及分層來源 | C04、C14 |
| A04 | 將固定 PBX package 組成兩階段真 Asterisk hosted runtime | C05 |
| A05 | 收斂唯一音訊注入擷取 driver 與故障量測 | C05 |
| A06 | 建立事件驅動多輪 caller 及逐案業務成功判準 | C04 |
| A07 | 把實際媒體與業務收據接入唯一 evidence bundle | C04、C06、C16 |
| A08 | 以正式音訊產生的 API/PG 副作用驗證訂單與派遣 | C04 |
| A09 | 串正式 Worker 真模型觀測、工具契約與 API 結果回送 | C04 |
| A10 | 逐案驗證音訊、API、provider 故障與權威恢復 | C06 |
| A11 | 補原86案各層級素材與執行證據對照 | C14 |
| A12 | 接唯一 hosted D2 啟動契約與嚴格結果收集 | C16 |
| A13 | 串唯一正式 D2-Audio-SIP 首通叫車閉環 | C05 |
| A14 | 同版執行首通、十smoke及原分層86案矩陣 | C14 |
| A15 | 持續獨立覆核每個里程碑並接回原總驗收 | C16 |
| P01 | 把已合併的企業與 Partner 修復納入同版真實流程驗收 | C15 |
| P02 | 司機偏好實際參與派單與 auto-accept | C15 |
| P03 | Fleet 舊訓練空殼已移除；後續收斂訓練指標讀模 | C13 |
| P04 | 完整退役 passenger-web / concierge / tenant-portal executable shells | C13 |
| P05 | Native/Driver 裝置驗收，不重建 web/native 業務 engine | C15 |
| P06 | PSP 回執與 retry_capture 的真實 provider 閉環 | C15 |
| P07 | Forwarder 真平台 adapter 與權威回執 | C15 |
| P08 | Agency 真資料來源與部署後讀取驗收 | C15 |
| P09 | 文件/PDF/通知的可取回輸出，與程式修復分開結案 | C15 |
| P10 | AV/ROC/Recorder 保留介面，先讓模擬與實車能力有清楚界線 | C15 |

### 4.1 沿既有驗證入口執行

| 適用指令 | 現有入口與執行界線 |
| --- | --- |
| C02、C03、C07、C09–C12 | `.github/workflows/ci-integ.yml` 的 `integration` job、`Run VOICE-R03 real PostgreSQL regression suite (no-skip gate)`；它發現 `tests/integration/voice-customer-service/*r03-*.integration.test.ts`，用正式PG逐檔執行，再拒絕零發現、skip或pending。Supervisor讀該候選實際checkout及結果，不只看整個workflow顏色。 |
| C04 | #4054 候選的 [.github/workflows/voice-full-booking-sim.yml](https://github.com/ajoe734/drts-fleet-platform/blob/39f44bd0d9db2c0c88beed81f99dee2e31ae2d54/.github/workflows/voice-full-booking-sim.yml) 及 [tests/e2e/voice-audio/provider/full-booking/README.md](https://github.com/ajoe734/drts-fleet-platform/blob/39f44bd0d9db2c0c88beed81f99dee2e31ae2d54/tests/e2e/voice-audio/provider/full-booking/README.md)；僅既有授權hosted/預算，不能在本VM啟動容器、媒體或產品服務。 |
| C05 | `tests/e2e/voice-audio/asterisk/runtime.md`、`sip-ua-spike/`、`compose/README.md`；離線module測試與hosted真Asterisk分開給credit。 |
| C06、C14 | `docs/04-uat/voice-d2-live-provider-harness.md`、`tests/d2/voice-customer-service/`與原case-map；實際provider觀測和原D0–D4義務逐案核對。 |
| C08 | 原#4034專用PG gate及兩個列明的allocation invariant；正常CI不得靠豁免或放寬斷言通過。 |
| C13、C15、C16 | 原43項的validation_commands與各原卡required_acceptance。更新源碼後在同候選跑相稱回歸，不要求所有任務全量重跑、不減少既有必要gate。 |

本回合只做文件、來源及既有執行結果核對；以上是接續驗證入口，不是本回合已執行的命令清單。任何新hosted run都依原任務的授權、資源與費用界線執行。

## 5. 回覆、交審與結案

開發單位不同意某finding，請在原task驗收文件逐項寫反證，或填寫 [目前書面回饋模板](../04-uat/project-progress-feedback-20261220.md) 回鏈。12/20已建立明確待填模板，未代填團隊回覆。

| 欄位 | 必填內容 |
| --- | --- |
| 原項/任務 | Cxx與原V/A/P/finding、canonical task及原PR |
| 結論 | 同意並修復／已被其他候選修復／不同意／缺條件待驗 |
| 版本 | 被審SHA、修正SHA、實際checkout、reviewed SHA、merge SHA分列 |
| 正式caller | 檔案/symbol/API/真正使用入口，外部mock邊界 |
| 重現與驗證 | 同觸發情境舊失敗→新通過；命令、exit code、run/job/receipt/hash |
| 未解項 | 精確缺件、後續責任、required_acceptance，不用概括「都完成」覆蓋 |
| 任務採納 | metadata讀回、candidate generation與真正dispatch記錄 |

不要以PR數、unit數、程序活著或合併訊息取代正式交付。文件異議可立即回覆；不需要另建長期相容入口來避免修正原設計。Owner先draft PR，再以原handoff鎖候選，GitHub bus才轉ready；保持原reviewer唯讀與正常保護合併。
