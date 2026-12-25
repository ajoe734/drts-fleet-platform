# Unattended Voice Pilot Acceptance Gate (可執行小量營運開通驗收閘門)

> **2026-12-07 目標設計更新：** 本文的「新版持續客服的服務範圍、混語、地點、工具與交接驗收」不再作為新版語音客服的設計依據。
> 已確認方向見 [SD-DP-20261207-001](../01-decisions/SD-DP-20261207-001-llm-voice-customer-service.md)，完整設計由[目標架構](../02-architecture/target-voice-customer-service-architecture.md)統一導覽。
> 本文保留為原設計／原驗收的追溯；仍適用的 PBX、交易、去重、資料歸屬與稽核基礎繼續沿用。新文件不表示新版已實作或部署，原有通過紀錄也不等於新目標驗收通過。

- Task ID: `UV-EXEC-029-PILOT-RUNNER`
- Parent Task: `UV-EXEC-029` (`UAT、小量營運開通與回退驗證`)
- Workstream: `pilot-operational-acceptance`
- Owner: `Claude2`
- Reviewer: `Claude`
- Planning Ref: `docs/02-architecture/phase1-unattended-voice-booking-sa-20260906.md`
- Execution Runbook: `docs/03-runbooks/unattended-voice-booking-execution-tasks-20260906.md`
- Operations Runbook: `docs/03-runbooks/unattended-voice-operations.md`
- Gate Script: `operations/verification/check-unattended-voice-pilot.mjs`
- Behavioral Tests: `tests/unit/unattended-voice-pilot/`
- Read Dependencies: `operations/verification/check-unattended-voice-coverage.py`, `operations/verification/unattended-voice-eval.mjs`, `docs/04-uat/unattended-voice-acceptance-manifest.json`, `docs/04-uat/unattended-voice-live-telephony-evidence.md`, `docs/04-uat/unattended-voice-external-readiness.md`
- Last Update: `2026-12-25` (`UV-EXEC-029-DEV-2`, see §8)

---

## 1. Purpose & Safety Guardrails

`UV-EXEC-029-PILOT-RUNNER` builds the **executable acceptance gate** that `UV-EXEC-029` needs to aggregate and validate real pilot evidence. It is a preparation/runner producer, not the pilot itself:

1. **Read-only, fail-closed aggregation only.** The gate script (`check-unattended-voice-pilot.mjs`) only reads the existing 32-FR/48-AC manifest (`UV-EXEC-025`) and an already-submitted pilot evidence bundle. It never enables pilot traffic, never flips rollout/feature flags, never contacts telephony providers, and never fabricates approvals.
2. **A nonempty string is not an approval.** Every approval/drill field in the evidence schema (§3) must be a structured record with an identifiable approver/executor, a timestamp, and an outcome/artifact reference. A bare authorization string is rejected (`AUTHORIZATION_IS_BARE_STRING_NOT_STRUCTURED_APPROVAL`).
3. **This producer being `done` does not mean the parent is done.** `UV-EXEC-029`'s real PSTN pilot, operations authorization, dev deploy, operational acceptance run, and every field in its `required_acceptance` list remain pending until operations actually performs them and submits a compliant evidence bundle. Independent review, candidate CI, and merge of this runner only establish that the _gate itself_ works correctly against known-good and known-bad inputs.

## 2. Mapping to `UV-EXEC-029.required_acceptance`

The gate's aggregate report (`report.required_acceptance`) mirrors the parent task's `required_acceptance` keys exactly, so the parent can be closed only when every key is independently `true` against real evidence:

| `required_acceptance` key              | Gate validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pilot_operational_authorization`      | `pilot_operational_authorization` is a structured object: `authorized === true`, non-empty `approver`, parsable `approved_at`, and `reference` matching `AUTH-UV-PILOT-<DESCRIPTOR>`. `approved_at` must not be in the future and must be strictly earlier than `cohort.window_start`, because pilot traffic may only open after explicit authorization (operations runbook §1 item 3). A missing `window_start` fails this key too, since the order cannot be verified.                                                                                                                                                                                                                                                                                 |
| `dev_deploy_run_url`                   | `dev_deploy.run_url` is a non-empty `http(s)` URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `dev_deploy_sha`                       | `dev_deploy.sha` is a 40-hex-char SHA equal to the expected candidate SHA.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `operational_acceptance_run_url`       | `operational_acceptance.run_url` is a non-empty `http(s)` URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `operational_acceptance_sha`           | `operational_acceptance.sha` is a 40-hex-char SHA equal to the expected candidate SHA.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `all_applicable_ac_evidence`           | Every AC whose `status_category` in the manifest is **not** `pending` (i.e. `pass`, `live`, `conditional`) has exactly one `ac_evidence` entry with `result: "pass"`, a `run_sha` equal to the expected candidate SHA, a valid `mode`, and a non-empty `evidence_ref`. `live`-category ACs must be `mode: "live"` — `fixture` mode is rejected as fixture-only-claiming-live-pass. Two or more entries for the same AC are rejected in any order, and the AC ID is listed. The key is also `false` when the manifest has no applicable AC, when `acceptance_criteria` is not a list, or when an entry has no `ac_id`, an unknown `status_category` or a repeated `ac_id`.                                                                                |
| `human_exception_rate_full_cohort`     | Every language in `cohort.per_language` reports `total` and `human_exceptions` as non-negative integers (JSON numbers, not strings), with `human_exceptions` no larger than `total`. Every language in `enabled_scope.languages` is present with at least one call. `window_start` and `window_end` are parsable, the end is later than the start, and the end is not later than `submitted_at`. `cohort.total_incoming_calls` equals the sum of `cohort.per_language[*].total` (full-cohort denominator, not a filtered subset), `cohort.human_exception_count` equals the sum of `cohort.per_language[*].human_exceptions`, and `cohort.human_exception_rate` equals `human_exception_count / total_incoming_calls` within a small rounding tolerance. |
| `language_route_model_profile_signoff` | Every language, every route and every model profile declared in `enabled_scope` appears in at least one complete `language_route_model_profile_signoff` entry (language, route, model_profile, approver, approved_at). No entry may carry an `approved_at` in the future. The three dimensions are checked one by one, not as combinations (see §7).                                                                                                                                                                                                                                                                                                                                                                                                     |
| `staffing_callback_drill_evidence`     | `staffing_callback_drill_evidence` is present with a parsable `drill_date`, `executor`, `scenario`, `outcome: "pass"`, and `artifact_ref`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `kill_switch_rollback_drill_evidence`  | Same structural requirements as above, for the kill-switch/rollback drill.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Applicable-AC scoping excludes `pending` ACs, as classified by `status_category` in `docs/04-uat/unattended-voice-acceptance-manifest.json`. The gate does not check them; it lists them in the terminal output and in `report.pending_ac_ids` / `report.pending_ac_count`. A passing gate therefore says nothing about those ACs.

## 3. Pilot Evidence Bundle Schema (External Input Handoff)

Operations submits one JSON file (default path docs/04-uat/unattended-voice-pilot-evidence.json, or any path passed via `--evidence`) with this shape. This is a runtime operations artifact and is intentionally not checked into this repository:

```json
{
  "candidate_sha": "<40-hex candidate commit SHA>",
  "submitted_at": "<ISO-8601 timestamp, must be within --max-age-hours of now>",
  "dev_deploy": {
    "sha": "<40-hex, must equal candidate_sha>",
    "run_url": "https://.../deploy-dev/run/123"
  },
  "operational_acceptance": {
    "sha": "<40-hex, must equal candidate_sha>",
    "run_url": "https://.../operational-acceptance/run/123"
  },
  "pilot_operational_authorization": {
    "authorized": true,
    "approver": "<named approving role/person>",
    "approved_at": "<ISO-8601 timestamp, earlier than cohort.window_start>",
    "reference": "AUTH-UV-PILOT-<DESCRIPTOR>"
  },
  "enabled_scope": {
    "languages": ["zh-TW"],
    "routes": ["<enabled route/line ids>"],
    "model_profiles": ["twm_llm_twm"]
  },
  "ac_evidence": [
    {
      "ac_id": "UV-AC-032",
      "result": "pass",
      "mode": "fixture",
      "run_sha": "<40-hex, must equal candidate_sha>",
      "evidence_ref": "<pointer to the underlying eval/UAT artifact>"
    }
  ],
  "cohort": {
    "window_start": "<ISO-8601>",
    "window_end": "<ISO-8601, later than window_start and not later than submitted_at>",
    "total_incoming_calls": 100,
    "per_language": {
      "zh-TW": { "total": 100, "human_exceptions": 4 }
    },
    "human_exception_count": 4,
    "human_exception_rate": 0.04
  },
  "language_route_model_profile_signoff": [
    {
      "language": "zh-TW",
      "route": "<route id>",
      "model_profile": "twm_llm_twm",
      "approver": "<named approver>",
      "approved_at": "<ISO-8601, not in the future>"
    }
  ],
  "staffing_callback_drill_evidence": {
    "drill_date": "<ISO-8601>",
    "executor": "<named executor>",
    "scenario": "callback queue overflow",
    "outcome": "pass",
    "artifact_ref": "<pointer to drill record>"
  },
  "kill_switch_rollback_drill_evidence": {
    "drill_date": "<ISO-8601>",
    "executor": "<named executor>",
    "scenario": "kill-switch rollback",
    "outcome": "pass",
    "artifact_ref": "<pointer to drill record>"
  }
}
```

Known language enum (matches `operations/verification/unattended-voice-eval.mjs`): `zh-TW`, `nan-TW`, `hak-TW`, `en-mixed`.

`ac_id` values that must be covered are exactly the manifest's non-`pending` ACs — as of this writing: `UV-AC-015`, `UV-AC-016`, `UV-AC-017`, `UV-AC-018`, `UV-AC-028`, `UV-AC-031`, `UV-AC-032`, `UV-AC-033`, `UV-AC-034`, `UV-AC-038`, `UV-AC-039`, `UV-AC-044`. This set is read from the manifest at run time, not hardcoded, so it stays correct as ACs move between categories.

## 4. Execution Examples

Run the gate against a submitted evidence bundle (expected SHA defaults to `git rev-parse HEAD`):

```bash
node operations/verification/check-unattended-voice-pilot.mjs \
  --evidence docs/04-uat/unattended-voice-pilot-evidence.json \
  --output /tmp/unattended-voice-pilot-report.json
```

Pin an explicit candidate SHA (e.g. in CI where `HEAD` may be a merge commit different from the deployed candidate):

```bash
node operations/verification/check-unattended-voice-pilot.mjs \
  --evidence docs/04-uat/unattended-voice-pilot-evidence.json \
  --expected-sha "$CANDIDATE_SHA"
```

Before any real evidence has been submitted, the gate fails closed:

```text
$ node operations/verification/check-unattended-voice-pilot.mjs --evidence docs/04-uat/unattended-voice-pilot-evidence.json
...
Failures:
  [FAIL] EVIDENCE_NOT_FOUND:.../docs/04-uat/unattended-voice-pilot-evidence.json
[FAIL] Pilot acceptance gate rejected this evidence bundle.
```

Exit code is `0` only when every `required_acceptance` key is `true` and there are zero failures; otherwise it is `1`.

`--max-age-hours` and `--max-drill-age-hours` must be finite numbers. A non-number, a missing value or infinity ends the run with exit code `1` (`MAX_AGE_HOURS_INVALID`, `MAX_DRILL_AGE_HOURS_INVALID`) before any evidence is judged, and no report is written. A negative limit makes every record stale, so it also exits `1`. When no report is written, a file already at the `--output` path is left as it was, so read the exit code first.

## 5. Behavioral Test Coverage

`tests/unit/unattended-voice-pilot/check-unattended-voice-pilot.test.ts` exercises the gate against a small fixture manifest (independent of the 48-AC production manifest, so tests stay stable as real ACs change category) and covers, among others:

- Full compliant bundle passes with all `required_acceptance` keys `true`.
- **Partial AC**: missing an applicable AC's evidence entry (`AC_MISSING`).
- **Wrong SHA**: mismatched `candidate_sha`, and a mismatched per-AC `run_sha` (`SHA_MISMATCH`, `AC_WRONG_SHA`).
- **Fixture-only claiming live pass**: a `live`-category AC submitted with `mode: "fixture"` (`AC_FIXTURE_ONLY_FOR_LIVE_CATEGORY`).
- **Full-cohort denominator**: per-language totals that don't sum to the reported cohort total, and an exception rate computed off a subset instead of the full cohort (`COHORT_DENOMINATOR_MISMATCH`, `COHORT_HUMAN_EXCEPTION_RATE_NOT_FULL_COHORT`).
- **Missing approval**: absent authorization object, and a bare authorization string (`AUTHORIZATION_MISSING`, `AUTHORIZATION_IS_BARE_STRING_NOT_STRUCTURED_APPROVAL`).
- **Missing drill evidence**: absent staffing/callback and kill-switch/rollback drill records, and a drill whose `outcome` did not pass.
- **Missing signoff**: an enabled language, route or model profile with no matching sign-off entry.
- **Stale evidence**: `submitted_at` older than `--max-age-hours`.
- Fail-closed behavior when the evidence file is missing entirely.
- **Single-field counterexamples through both entry points** (`runPilotAcceptanceGate` and the command line). Each case starts from a passing bundle, changes one field, and asserts the exact failure codes and the exact `required_acceptance` keys that turn `false`: malformed per-language counts, enabled languages without calls, a missing or inconsistent cohort window, unsigned routes, future or late approvals, duplicate AC evidence, malformed manifests, and invalid age limits.
- The pending ACs are listed in the report and in the terminal output of a passing run.

Run with:

```bash
pnpm exec vitest run tests/unit/unattended-voice-pilot/
python3 operations/verification/check-unattended-voice-coverage.py
```

## 6. What Remains Pending

This producer only makes `UV-EXEC-029` _checkable_. It does not and cannot establish:

- A real PSTN pilot session or provider-side evidence.
- Operations' actual `pilot_operational_authorization`.
- A real `dev_deploy` or `operational_acceptance` CI run against a deployed candidate.
- Real cohort/exception-rate telemetry, language/route/model-profile sign-off, or staffing/kill-switch drills.

`UV-EXEC-029` stays `blocked` on those external artifacts regardless of this runner's status, per its `gate_reason` and `external_gate: true`.

## 7. `UV-EXEC-029-DEV` 修正紀錄

本節記錄獨立開發卡 `UV-EXEC-029-DEV` 對檢查器的修正。原卡是 `UV-EXEC-029`，原卡的交付與外部驗收不變。本次全部使用合成資料，不代表任何一項外部驗收已通過。

- 基準版本：`79e61b748706568d598eb2fedae52027b999a404`。五個寫入範圍的檔案、AC 清單和 coverage 檢查器，與 `bfe3a4c8` 完全相同。開工時 242 個開放中的 PR 都沒有改過檢查器或測試。
- 修正前的輸出：主目錄 `.local/uv-exec-029-dev/before-79e61b748.txt`。修正後的輸出：同目錄 `after.txt`。重跑方式：`node .local/uv-exec-029-dev/repro.mjs <檢查器路徑> <輸出 JSON>`。

| 缺口                                                       | 修正前                              | 修正後的失敗代碼                                                                                                 | 對應驗收欄位                                                              |
| ---------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 語言缺來電數或例外數，或為負數、小數、非數字、例外大於來電 | 通過                                | `COHORT_LANGUAGE_COUNT_INVALID`、`COHORT_LANGUAGE_EXCEPTIONS_EXCEED_TOTAL`                                       | `human_exception_rate_full_cohort`                                        |
| 已開通語言沒有統計或來電數為零                             | 通過                                | `COHORT_ENABLED_LANGUAGE_MISSING`、`COHORT_ENABLED_LANGUAGE_HAS_NO_CALLS`                                        | `human_exception_rate_full_cohort`                                        |
| 統計期間缺漏、起訖顛倒或同時、結束晚於送件                 | 通過                                | `COHORT_WINDOW_*`                                                                                                | `human_exception_rate_full_cohort`                                        |
| 已開通路由沒有簽核                                         | 通過                                | `SIGNOFF_MISSING_FOR_ROUTE`                                                                                      | `language_route_model_profile_signoff`                                    |
| 同一 AC 多筆證據                                           | 先 fail 後 pass、兩筆都 pass 時通過 | `AC_DUPLICATE_EVIDENCE`                                                                                          | `all_applicable_ac_evidence`                                              |
| 授權或簽核時間在未來，授權未早於統計起點                   | 通過                                | `AUTHORIZATION_APPROVED_AT_IN_FUTURE`、`AUTHORIZATION_NOT_BEFORE_COHORT_WINDOW`、`SIGNOFF_APPROVED_AT_IN_FUTURE` | `pilot_operational_authorization`、`language_route_model_profile_signoff` |
| 時效參數為非數字、無限大或沒有給值                         | 通過                                | `MAX_AGE_HOURS_INVALID`、`MAX_DRILL_AGE_HOURS_INVALID`                                                           | 不產生報告                                                                |
| 清單格式錯誤或沒有適用 AC                                  | 通過                                | `MANIFEST_*`、`AC_NONE_APPLICABLE`                                                                               | `all_applicable_ac_evidence`                                              |

以下情形在基準版本就會被拒絕，沒有重現：

- 時效參數為負數：所有證據都會被判為過期。維持原樣，只加測試。
- 時效參數為空字串：命令列會當成 0 小時，也判為過期。維持原樣。
- 同一 AC 先 pass 後 fail：基準版本以 `AC_NOT_PASS` 拒絕，但沒有指出重複。這和「先 fail 後 pass」是同一段程式，因此一併改為列出重複的 AC 編號。

留給後續決定的事項：

1. **語言、路由與模型設定的組合**：系統設計 §9.1 的 `voice_route_profile` 以 `profile_id, version` 為鍵，內含模型與語言，沒有規定每個組合都要簽核。因此本卡只逐項檢查三個維度。若營運要求逐一簽核組合，需先定下契約。
2. **36 項 `pending` 已不符合清單自己的定義**：清單把 `pending` 定義為 `UV-EXEC-001..024` 仍在開發。這 36 項的主要工單（`UV-EXEC-001..021`、`023`）在任務紀錄中都已完成。其中 `UV-AC-002`、`027`、`041`、`045` 另外關聯尚未完成驗收的 `UV-EXEC-028`。工單完成不等於 AC 已有本候選的證據，所以本卡只列出，不改分類。
3. **`check-unattended-voice-coverage.py` 第 110 至 111 行會妨礙日後更新**：它要求至少一筆 `pending`。只更新一部分不受影響，但最後一筆改掉時檢查會失敗，屆時須同時修改該檢查。改為非 `pending` 的 AC 也會立刻需要試營運證據。

接回：合併後把完整 merge SHA 回報 `UV-EXEC-029`。日後收到真實證據時，以該版本或更新的檢查器核對。

## 8. `UV-EXEC-029-DEV-2` 修正與隔離環境急停演練紀錄

本節記錄獨立開發卡 `UV-EXEC-029-DEV-2` 在隔離 PostgreSQL 環境執行的急停修正與演練結果。原卡是 `UV-EXEC-029`，原卡的交付與外部驗收維持不變。

> **重要界線**：本次演練全部在隔離本機 `postgis/postgis:16-3.4` 容器與合成資料下執行，未連共享 dev 或正式資料庫、未修改線上急停設定、未撥電話、未呼叫付費供應商、未部署，**不登錄 `UV-EXEC-029` 的任何驗收鍵**（`kill_switch_rollback_drill_evidence` 仍須於開通的候選版本上另行正式演練）。

- 基準 `origin/dev` SHA：`34299f5ffd6225161bd7846572e7d868b15ed189`（已同步合併最新 `origin/dev` `42c4ed865093618de691441a5fe5c309d9fa96a8`，含 PR #4647 `DEV-FIX-1F0E0471EF765929`）
- 協調狀態：`DEV-FIX-1F0E0471EF765929`（PR #4647）已於 `2026-12-25T11:22:10Z` 合併為 `42c4ed865093618de691441a5fe5c309d9fa96a8` 並已併入本分支 `gemini2/uv-exec-029-dev-2`；`DEV-FIX-2F622F45761AA8DE`（PR #4636，持有 `voice-domain-tool-ports.ts`）仍為 OPEN，本卡未修改 `voice-domain-tool-ports.ts`，亦未修改 `tests/integration/voice-customer-service/w7-journey-geo/postgres-harness.ts` 或其他證據雜湊綁定檔案。

### 8.1 基準缺口重核與修正摘要

| 編號 | 基準缺口（讀自 `34299f5ff`）                                                                                                                                                  | 修正內容                                                                                                                                                                                                                                                                                                                                                                                               | 證據                                                                                                                                                                                                                                                                                |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `assertCommandMutationAllowed` 僅於 `voice-booking-command.service.ts:268` 呼叫；`VoiceConfirmationService.respondToProposalConfirmation` 未檢查急停即執行 `onConfirmed` 建單 | 於 `respondToProposalConfirmation` 同一交易內、已提交重送處理之後與 `consumed` 寫入之前，對 `create_booking`、`change_booking`、`execute_policy_refund` 及換車第一步 `cancel_booking` 以資料庫 `FOR SHARE` 檢查急停，拒絕時回傳 `CAPABILITY_UNAVAILABLE` 並引導轉真人或回撥；換車第二步若在取消後遇急停則不建新單、寫入 `failed` 與 `create_booking_failed` 並於獨立交易補寫 `rebook_followup_pending` | RED：`red-before-34299f5ff.log`（`result.ok === true` 失敗）；GREEN：`kill-switch-commit-gate.test.ts`（`31/31`，含 3 種自動提交 × 5 種急停狀態讀不到 fail-closed 矩陣，`.local/uv-exec-029-dev-2/verify-in-scope-unit.log`）、`r03-kill-switch-drill.integration.test.ts`（`4/4`） |
| 2    | `voice-booking-command.service.ts:268` 僅傳 `brandId`，線路急停擋不到已受理通話                                                                                               | 在交易內以 `FOR SHARE` 讀取 `voice.line_binding.dnis`，將 `{ brandId, lineId, dnis }` 傳入 `assertCommandMutationAllowed`；讀不到即 fail-closed（`503 VOICE_COMMAND_STOP_STATE_UNAVAILABLE`）                                                                                                                                                                                                          | `uv-exec-015.test.ts`（`18/18`）、`uv-pbx-004-admission-kill-switch.test.ts`（`41/41`）                                                                                                                                                                                             |
| 3    | `setKillSwitchDurable` 仍寫入單實例記憶體且檢查先讀記憶體；`syncScopedKillSwitchesDurable` 無呼叫端                                                                           | 移除 `KillSwitchEntry`、`CallAdmissionDecision`、`this.killSwitches`、`activateKillSwitch`、`deactivateKillSwitch`、`isKillSwitchActive`、`syncScopedKillSwitchesDurable`、`evaluateCallAdmission`；`setKillSwitchDurable` 僅寫入 `admin.feature_flags`，讀取全面以資料庫 `FOR SHARE` 為準                                                                                                             | `verify-removed-symbols.log`（零呼叫端殘留）；跨實例 A 開 B 關 A 立即恢復已由單元與 PG 演練驗證                                                                                                                                                                                     |
| 4    | `reconcilePendingCommandsUnderKillSwitch` 編造訂單編號回報成功，僅 `uv-exec-021.test.ts` 使用                                                                                 | 移除該函式；`uv-exec-021.test.ts` 改測正式 `setKillSwitchDurable`／`assertPbxAdmissionAllowed`／`assertCommandMutationAllowed` 路徑並斷言舊函式已不存在；待處理命令由正式 `VoiceCommandRunnerService` 完成驗證                                                                                                                                                                                         | `uv-exec-021.test.ts`（`25/25`）、PG 演練 Step 4                                                                                                                                                                                                                                    |
| 5    | `docs/03-runbooks/voice-alert-response.md:41` 指向不存在網址與不支援的 `scope: "profile"`                                                                                     | 改用實際 `POST/GET /admin/voice/governance/kill-switches`（`@RequireRealms("platform","ops")`）、支援範圍僅 `global`／`brand`／`line`（`lineBindingId` 或 `dnis`），註明 `profile`／`language` 不支援與現行替代做法、解除與確認步驟                                                                                                                                                                    | `docs/03-runbooks/voice-alert-response.md`、`uv-exec-022.test.ts`（`42/42`）                                                                                                                                                                                                        |

### 8.2 隔離 PostgreSQL 七步急停與回退演練紀錄

在隔離本機 Docker `postgis/postgis:16-3.4` 容器 `uv029-pg-sweep`（搭配臨時 `psql` shim 供 `operations/database/db-apply.sh` 執行正式 migrations；全部驗證完成後已停止並移除容器與 `/tmp/uv029-psql-shim`）依 CI 相同參數 `--no-file-parallelism --maxConcurrency=1` 執行完整隔離 PostgreSQL 回歸掃描，七步演練（`.local/uv-exec-029-dev-2/sweep-group-a.log`）筆數與時間如下；Hosted `ci-integ` 的 `VOICE-R03` 關卡於交接後執行。

| 步驟                                | UTC 時間                   | `orders` | `succeededReceipts` | `dispatchWorkItems` | 說明                                                                                                                       |
| ----------------------------------- | -------------------------- | -------: | ------------------: | ------------------: | -------------------------------------------------------------------------------------------------------------------------- |
| `0_initial`                         | `2026-12-25T13:25:24.629Z` |        0 |                   0 |                   0 | 初始空白資料庫                                                                                                             |
| `1_normal_booking_created`          | `2026-12-25T13:25:24.781Z` |        1 |                   1 |                   1 | 正常透過 `VoiceDomainToolPorts` 建單（並預先接受一筆 pending 命令供 Step 4）                                               |
| `2_global_kill_switch_enabled`      | `2026-12-25T13:25:24.832Z` |        1 |                   1 |                   1 | 由實例 A 開啟全域急停                                                                                                      |
| `3_new_mutations_rejected`          | `2026-12-25T13:25:25.000Z` |        1 |                   1 |                   1 | 拒絕 `create_booking`、`change_booking`、`execute_policy_refund`；同時確認取消／回撥／客訴建案與補件／退款人工審查仍可使用 |
| `4_pending_command_completed`       | `2026-12-25T13:25:25.273Z` |        2 |                   2 |                   2 | 急停前已接受的待處理命令由正式 `VoiceCommandRunnerService` 完成                                                            |
| `5_old_confirmation_replayed`       | `2026-12-25T13:25:25.279Z` |        2 |                   2 |                   2 | 重送 Step 1 舊確認回傳原收據，未產生第二筆訂單                                                                             |
| `6_global_kill_switch_cleared_by_b` | `2026-12-25T13:25:25.282Z` |        2 |                   2 |                   2 | 由實例 B 解除全域急停                                                                                                      |
| `7_booking_resumed_on_a`            | `2026-12-25T13:25:25.360Z` |        3 |                   3 |                   3 | 實例 A 無重啟立即恢復建單                                                                                                  |

完整隔離 PostgreSQL 掃描結果（`--no-file-parallelism --maxConcurrency=1`，**零項急停相關失敗**）：

- **Group A — `tests/integration/voice-customer-service/*r03-*.integration.test.ts`（23 檔）**：`.local/uv-exec-029-dev-2/sweep-group-a.json`（`451` passed、`3` failed、`4` skipped）。其中 `21` 檔全數通過且零略過，包含 `r03-kill-switch-drill`（`4/4`）、`r03-confirm-tx-dispatch`（`14/14`）、`r03-prepare-booking-task-binding-20261216`（`14/14`；其確認決定未觸發急停阻擋）、`r03-handoff-enqueue-atomicity-20261217`（`12/12`）、`w7-r03-handoff-pending-proof`（`16/16`）等。非通過項目皆為既有的 hosted CI 守衛（未改動）：`w7-r03-journey-geo.integration.test.ts`（`22` 過、`3` 敗，皆拋出第 830 行 `Refund PostgreSQL probes require GitHub-hosted execution`）與 `w7-r03-rebook.integration.test.ts`（`4` 略過，`GITHUB_ACTIONS !== "true"`）。
- **Group B — 同目錄非 `r03` 整合測試（4 檔）**：`.local/uv-exec-029-dev-2/sweep-group-b.json`（`56/56` passed、`0` failed、`0` skipped）— `compose`（`3/3`）、`confirm-repeat-after-commit`（`25/25`）、`dbqa-v0147`（`5/5`）、`wait-replacement-reply-lost`（`23/23`）。
- **Group C — 頂層語音整合測試（2 檔）**：`.local/uv-exec-029-dev-2/sweep-group-c.json`（`47/47` passed、`0` failed、`0` skipped）— `unattended-voice-postgres`（`32/32`）、`uv-exec-015.integration`（`15/15`）。
- **Group D — 語音確認相關 `tests/unit/**/\*.postgres.test.ts`（5 檔）**：`.local/uv-exec-029-dev-2/sweep-group-d.json`（`114/114` passed、`0` failed、`0`skipped）—`voice-confirm-lost-evidence-20261224/api-evidence`（`7/7`）、`voice-confirm-reject-misheard-20261223/api-evidence`（`50/50`）、`voice-location-select-missed-20261223/missed-select`（`45/45`）、`voice-readback-length-20261224/readback`（`6/6`）、`voice-silent-call-guard-20261224/api-evidence`（`6/6`）。

### 8.3 `VoiceConfirmationService` 直接建構測試與範圍狀態

正式模組 `VoiceBookingModule` 透過 `@Inject(VoicePolicyService)` 強制注入 `VoicePolicyService`（缺失時 `NestFactory.createApplicationContext` 拒絕啟動；執行期缺失亦 fail-closed）。既有真實 PostgreSQL 整合測試（含未修改的 `w7-journey-geo/postgres-harness.ts` 與 `w7-rebook/replacement-fault-observation.ts`）直接相容。

納入 `write_scopes` 的 10 個記憶體 mock 測試／fixture 檔案已全數在不放寬正式 fail-closed 規則與斷言的前提下補齊 `admin.feature_flags`、`voice.line_binding` 與 `lineBindingId`／`brandId` mock 資料並通過：

1. `tests/unit/voice-confirmation-readback-wiring-20261209/main-confirmation-readback-wiring.test.ts`
2. `tests/unit/voice-customer-service/confirm.test.ts`
3. `tests/unit/voice-dispatch-recording-wait-20261224/recording-wait.test.ts`
4. `tests/unit/voice-llm-redesign-20261207/r02-domain-ports-fixes.test.ts`
5. `tests/unit/voice-llm-redesign-20261207/w7-dryrun-replay-precheck.test.ts`
6. `tests/unit/voice-no-pbx-acceptance/scenarios.test.ts`
7. `tests/unit/voice-w7-provider-recovery-20261212/recovery.test.ts`
8. `tests/unit/voice-w7-rebook-preflight-20261212/fixture.ts`
9. `tests/unit/voice-w7-sip-replay-prep/seams.ts`
10. `tests/unit/voice-w7-rebook-pg-20261212/replacement-fault-observation.test.ts`（`45/45` passed、`0` failed、`0` skipped；保留 `tracking.query` 僅 `["BEGIN", "COMMIT"]`、`pool.query` 次數、`ROLLBACK` 為最後一筆與 `INSERT INTO voice.command_receipt` 故障注入斷言）

核心與非語音確認服務呼叫端回歸驗證：

- 6 支核心範圍內單元測試：`.local/uv-exec-029-dev-2/verify-core-unit.json`（`161/161` passed、`0` failed、`0` skipped）— `uv-exec-015`（`18`）、`uv-exec-021`（`25`）、`uv-exec-022`（`42`）、`kill-switch-commit-gate`（`31`）、`uv-pbx-004-admission-kill-switch`（`41`）、`voice-governance-api`（`4`）。
- 24 支非語音／跨模組確認服務呼叫端測試（含 `uv-exec-014` `73/73`、`uv-exec-020` `10/10`、`audit-voice-application-regression-20261018` 10 檔、`callcenter-ai-assist-20261111` 7 檔、`api-receipt` `58/58`、`change-missing-qualification` `27/27`、`f02-confirmation-readback-wiring` `5/5`、`confirm-utterance-evidence` `143/143`、`replacement-fault-observation` `45/45`）：`.local/uv-exec-029-dev-2/verify-non-voice-unit.json`（`549` passed、`0` failed、`6` skipped；僅 hosted-only `callcenter-ai-assist-20261111/assist-postgres.hosted.test.ts` 略過 `6`）。
- 前輪 272 支非 PostgreSQL 語音單元測試掃描（`.local/uv-exec-029-dev-2/verify-full-voice-unit.log`）之其餘 6 項皆與急停無關：4 支證據驗證測試因本機缺 `ajv/dist/2020`（`reconcile.test.ts`、`callback-due-evidence.test.ts`、`coverage.test.ts`、`callback-null-deadline-verifier-bridge.test.ts`）；1 支並行負載逾時單跑已過（`callback-null-deadline.test.tsx`，`2/2`）；1 支受 shell `umask 0077` 影響、`umask 0022` 已過（`uv-ci-dependency-archive-compat.test.ts`，`9/9`）。

### 8.4 接回位置

- 合併後須把完整 merge SHA、hosted CI `VOICE-R03` run 與本演練結果回報 `UV-EXEC-029`，並通知 `VCS-RELEASE-001` 將其列入凍結候選必含修正。
- 本演練不替代試營運在已開通候選版本上之正式急停與回退演練。
