# 語音雙供應商收尾 Execution Tasks（2026-12-29）

## 1. 基線與既有證據

- **已合併 PR**：
  - [PR #3631](https://github.com/ajoe734/drts-fleet-platform/pull/3631)：原始交付與規格調整回覆。
  - [PR #4902](https://github.com/ajoe734/drts-fleet-platform/pull/4902)（`VOICE-GEMINI-PRESENT-CONFIRM-GATE-20261226`）：Gemini `present_confirmation` gate 與讀回逾時修正。
  - [PR #4827](https://github.com/ajoe734/drts-fleet-platform/pull/4827)（`VOICE-OPENAI-GEMINI-SAME-CONDITION-COMPARE-20261226`）：雙供應商同條件比較框架。
- **待合併修正 PR**：
  - [PR #4931](https://github.com/ajoe734/drts-fleet-platform/pull/4931)（`fix/voice-openai-confirmation-isolation-20261228`，HEAD `1084c2bcec0941a9dbd92632caf5dbd58c26b887`）：OpenAI Realtime 確認隔離修正。`CI`（`52458001271`）14/14 通過、`Voice audio E2E`（`52458001270`）通過、`ci-integ`（`52458001286`）23 項通過，唯一失敗為全倉 `tar@8.0.4` 低風險通報（`1255020` / `1255021`）。
  - [PR #4975](https://github.com/ajoe734/drts-fleet-platform/pull/4975)（`DEPSEC-TAR-823-OVERRIDE-20261229`，HEAD `c0ddbfd4153ace0409ef94502622f313050c7e6b`）：升版 `tar@8.2.3`，本機 `pnpm install --frozen-lockfile` 與 `python3 tools/ci/dependency_security.py` 皆已通過。
- **本機 VM 同條件雙供應商 S1–S7 實測（`1084c2bcec`，2026-12-29）**：
  - 環境：本機 VM 隔離 worktree + 臨時 PostGIS 16（150 migrations + 啟用 `ordinary_taxi` 產品與政策 + camelCase `runtime_mapping`）+ 真實 Google Maps + Cloud TTS `cmn-TW-Standard-B` + 連續 20ms ARI loopback。
  - OpenAI Realtime (`gpt-realtime`)：**7/7 PASS**（建立 `VOICE-ord_v_6bd3c29b-53e` 並於 S2 取消、建立 `VOICE-ord_v_81270015-b43` 並於 S4 保留 `created -> created`，`ev=true ok: 3`、`ev=false rejected: 0`）。
  - Gemini Live (`gemini-live-2.5-flash-native-audio`)：**6/7 PASS**（建立 `VOICE-ord_v_5148e4e3-834` 並於 S2 取消，`src=isolated ev=true ok: 2`；S4 模型未重呼 `resolve_location`，誤送無效 `location_ref` 與捏造 `proposal_ref`，皆被 API 安全攔截）。
  - 證據路徑（本機）：`.local/voice-w7-prep-20261209/dual-provider-s1-s7-comparison-20261229.json`（含個別供應商明細檔）。
- **第二輪付費比較紀錄（`1c8ec53c`，2026-12-29）**：
  - 證據路徑（本機）：`.local/voice-provider-comparison-round2-20261230/RESULTS.md`。
  - OpenAI 6 通完成（S1 建單 2/2、S2 取消 0/2，推定因共用 `isExplicitConsent` 不接受「好的沒問題，確認取消。」）；Gemini 第 1 通 19.5s 因 `invalid_usage_report` 硬停，未成對完成。
- **環境誠實邊界**：上述本機 VM 實測與合成語音（Cloud TTS）均不等同於共享 `drts-dev` 部署、F14 真人國台語／混語語料母語標註或真實 PSTN 進線驗收。

## 2. 既已在 Supervisor 看板追蹤中的任務（不重複建卡）

| Task ID | 用途／現況 |
|---|---|
| `VOICE-COMPARE-GEMINI-USAGE-REPORT-20261230` | `in_progress`（`Codex2`）：修正 `parseGeminiUsagePayload` / `invalid_usage_report` 診斷與解析。 |
| `VOICE-OPENAI-GEMINI-SAME-CONDITION-COMPARE-20261226` | `blocked`（`Gemini`）：付費同條件比較總卡，待工具修正與使用者重新核准付費補跑。 |
| `VOICE-E2E-LIVE-PROVIDER-001` | `backlog`：隔離環境 live provider 驗證母卡。 |
| `VOICE-E2E-COMPOSE-001` | `backlog`：PBX 媒體與橋接組合驗證母卡（子卡 `DEV-42` `in_progress`）。 |
| `VOICE-E2E-86-RUN-001` | `blocked`（`external_gate`）：86 案隔離與多層收證總卡。 |
| `VCS-RELEASE-001` | `blocked`：語音發布收口母卡。 |
| `VCS-LANGGEOQA-001` | `blocked`：F14 真人國台語／混語語料與母語雙盲標註／Geo 驗收。 |
| `VCS-TELEPHONY-001` | `blocked`：真實 PSTN / 電信閘道驗收。 |
| `UV-LIVE-002` | `blocked`：真實環境上線驗收。 |

## 3. 全倉解除卡關前置 PR（已送出）

| ID / PR | 狀態 | 說明 |
|---|---|---|
| `DEPSEC-TAR-823-OVERRIDE-20261229` / [PR #4975](https://github.com/ajoe734/drts-fleet-platform/pull/4975) | `OPEN`（`--auto --squash` + 同 SHA CI 核准已送出） | 升版 `tar` `8.0.4 -> 8.2.3`（`package.json` + 最小 `pnpm-lock.yaml` diff，保留 `deepmerge` patch 綁定），解除 `1255020` / `1255021` 造成的全倉 `dependency-security` 失敗。 |

## 4. 本次新登記給 Supervisor 的 Execution Tasks

所有任務均符合 `AGENTS.md`：可自動化部分先完成與驗證，僅實體裝置、付費授權或本人身分核驗設定 `external_gate`。

### 4.1 `VOICE-CONSENT-CANCEL-PHRASE-20261229`（P1 / `implementation`）
- **標題**：取消確認口語同意白名單按 proposal effect 分流，支援「確認取消」同時禁止建單誤認
- **建議指派**：owner `Claude` / reviewer `Codex2`（可由 Supervisor 依負載調整）
- **Write Scopes**：
  - `apps/voice-media-worker/src/providers/native-voice/spoken-consent.ts`
  - `apps/voice-media-worker/src/server/native-confirmation-wiring.ts`
  - `apps/voice-media-worker/src/server/native-voice-route.ts`
  - `tests/unit/voice-confirm-reject-misheard-20261223/`
  - `tests/unit/voice-consent-guard-coverage-20261223/`
- **驗收條件**：
  1. 僅當武裝確認的 proposal effect 為 `cancel_booking` 時，白名單接受明確取消確認語句（如「好的沒問題，確認取消。」、「確認取消」、「確定取消」、「幫我取消」，含繁簡體對應）。
  2. 當 proposal effect 為 `create_booking` 或 `change_booking` 時，「取消」、「確認取消」、「不要訂，取消」仍必須回傳 `false`（嚴禁誤認同意建單或改單）。
  3. 通過 `eslint --max-warnings=0`、`tsc --noEmit` 與相關單元測試（正例與負例），獨立審查與 CI 通過後合併至 `dev`。

### 4.2 `VOICE-GEMINI-LOCATION-REF-RECOVERY-20261229`（P1 / `implementation`）
- **標題**：修正 Gemini Live 偶發重複使用過期/無效 location_ref 與捏造 proposal_ref 未重呼 resolve_location
- **建議指派**：owner `Codex` / reviewer `Claude2`
- **Write Scopes**：
  - `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
  - `apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts`
  - `tests/unit/voice-gemini-location-ref-recovery-20261229/`
- **驗收條件**：
  1. 當 `prepare_booking` 拒絕無效或過期 `location_ref`（重現於 2026-12-27 S1 與 2026-12-29 S4）時，結構化工具回應與模型指引必須明確給出下一步 `resolve_location`（`mode=select` / 候選 ID 或重新查詢），避免模型迴圈或捏造 `proposal_ref`。
  2. 保留 API fail-closed 安全邊界（無效 `location_ref` 與捏造 `proposal_ref` 仍一律拒絕）。
  3. 新增回歸單元測試（`tests/unit/voice-gemini-location-ref-recovery-20261229/`），通過 `eslint --max-warnings=0`、`tsc --noEmit`、獨立審查與 CI 後合併至 `dev`。

### 4.3 `VOICE-OPENAI-PR4931-LAND-AND-DEV-DEPLOY-20261229`（P1 / `implementation`）
- **標題**：合併 PR #4931（OpenAI 確認隔離修正）至 dev 並驗證共享 drts-dev 部署就緒
- **建議指派**：owner `Gemini2` / reviewer `Claude`
- **Write Scopes**：
  - `apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts`
  - `apps/voice-media-worker/src/server/native-voice-route.ts`
  - `tests/unit/voice-consent-guard-coverage-20261223/openai-answer.test.ts`
  - `tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts`
- **Required Acceptance**：
  - `pr4931_ci_integ_green_and_merged_to_dev`
  - `shared_dev_deploy_health_verified`
- **驗收條件**：
  1. 待 PR #4975（`tar@8.2.3`）合併進 `dev` 後，將 `origin/dev` 併入 PR #4931（`fix/voice-openai-confirmation-isolation-20261228`），重驗受影響測試並於完整 `ci-integ` 全綠後正常合併至 `dev`（禁止 `--admin`）。
  2. 確認共享 `drts-dev`（live `DEV_GCP_PROJECT_ID`: `drts-dev-devcc-20260825`, `us-central1`）透過 `.github/workflows/deploy-dev.yml` 部署包含 PR #4931 的 immutable `publish/v*` 或完整 commit SHA，且 `drts-dev-api/health` 回傳 HTTP 200（SHA 相符）與 `drts-dev-voice-media-worker` 就緒。

### 4.4 `VOICE-STG-PROD-BILLING-AND-EXTERNAL-GATES-20261229`（P2 / `verification` / `external_gate=true`）
- **標題**：語音收尾外部閘門追蹤：stg/prod 帳單改綁、F14 真人語料、真實 PSTN 與第二輪補跑核准
- **建議指派**：owner `Pi` / reviewer `Gemini`
- **依賴**：`VOICE-OPENAI-PR4931-LAND-AND-DEV-DEPLOY-20261229`
- **Write Scopes**：`[]`
- **驗收條件（僅保留真正需要人類的外部閘門）**：
  1. **帳單授權（`payment_authorization`）**：於 `gcloud` 重新登入後先自動複查 `drts-stg-devcc-20260825` 與 `drts-prod-devcc-20260825` 的 `billingEnabled`；目前皆為 `False`（仍綁定已關閉的 `018097-503041-44C2DD`），需由帳單管理員改綁至啟用中帳單帳號。
  2. **F14 真人語料與母語標註**：交叉連結 `VCS-LANGGEOQA-001` / `VOICE-E2E-86-RUN-001`，不得以合成 Cloud TTS 替代。
  3. **真實 PSTN 電話驗收**：交叉連結 `VCS-TELEPHONY-001` / `UV-LIVE-002`，不得以 ARI loopback 替代。
  4. **付費比較補跑授權（`payment_authorization`）**：待 `VOICE-COMPARE-GEMINI-USAGE-REPORT-20261230` 與 `VOICE-CONSENT-CANCEL-PHRASE-20261229` 合併後，由使用者確認補跑費用上限再推進 `VOICE-OPENAI-GEMINI-SAME-CONDITION-COMPARE-20261226`。
