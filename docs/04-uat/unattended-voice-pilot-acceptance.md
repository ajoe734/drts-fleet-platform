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
- Last Update: `2026-12-30` (`UV-EXEC-029-DEV-4`, see §10)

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
| `dev_deploy_run_url`                   | `dev_deploy.run_url` is an absolute HTTP(S) URL with a host, checked offline as described in §3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `dev_deploy_sha`                       | `dev_deploy.sha` is a 40-hex-char SHA equal to the expected candidate SHA.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `operational_acceptance_run_url`       | `operational_acceptance.run_url` is an absolute HTTP(S) URL with a host, checked independently as described in §3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `operational_acceptance_sha`           | `operational_acceptance.sha` is a 40-hex-char SHA equal to the expected candidate SHA.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `all_applicable_ac_evidence`           | Every AC whose `status_category` in the manifest is **not** `pending` (i.e. `pass`, `live`, `conditional`) has exactly one `ac_evidence` entry with `result: "pass"`, a `run_sha` equal to the expected candidate SHA, a valid `mode`, and a non-empty `evidence_ref`. `live`-category ACs must be `mode: "live"` — `fixture` mode is rejected as fixture-only-claiming-live-pass. Two or more entries for the same AC are rejected in any order, and the AC ID is listed. The key is also `false` when the manifest has no applicable AC, when `acceptance_criteria` is not a list, or when an entry has no `ac_id`, an unknown `status_category` or a repeated `ac_id`.                                                                                |
| `human_exception_rate_full_cohort`     | Every language in `cohort.per_language` reports `total` and `human_exceptions` as non-negative safe integers (JSON numbers), with `human_exceptions` no larger than `total`. Every language in `enabled_scope.languages` must be present with at least one call. `window_start` and `window_end` must parse and satisfy `window_start < window_end <= submitted_at`. Both aggregate counts must also be non-negative safe integers. `cohort.total_incoming_calls` is positive and matches the sum of `cohort.per_language[*].total`. `cohort.human_exception_count` equals the sum of `cohort.per_language[*].human_exceptions`. `cohort.human_exception_rate` must be in `[0, 1]` and within `0.005` of `human_exception_count / total_incoming_calls`. |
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
    "run_url": "https://ci.example/deploy-dev/run/123"
  },
  "operational_acceptance": {
    "sha": "<40-hex, must equal candidate_sha>",
    "run_url": "https://ci.example/operational-acceptance/run/123"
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

Every date field above must be an ISO-8601 date that exists on the calendar, for example `2026-02-28`, `2026-02-28T12:00:00Z` or `2026-02-28T20:00:00+08:00`. A nonexistent day such as `2026-02-30` is rejected with the same failure code as a missing date; it is never moved to the next month. Other notations (`2026/02/28`, `Feb 28 2026`, `2026-2-28`) are rejected too. Give times with `Z` or an offset: two notations of the same instant get the same age, order and future checks.

Both `run_url` fields require an absolute HTTP or HTTPS URL with a host after `://` and a valid port if specified. The gate rejects missing hosts, extra slashes before the host, backslashes, raw whitespace and control characters before the URL parser can normalize them. Encode spaces as `%20`. The gate checks syntax only. It accepts any service and never opens the URL.

Use JSON numbers for all call and exception counts, from `0` through `9007199254740991` (JavaScript's `Number.MAX_SAFE_INTEGER`). The full cohort must have at least one call. A reported total outside that range fails even if adding the language counts produces the same rounded number. A rate must first be in `[0, 1]`. Only then does the gate allow an absolute rounding difference of up to `0.005` from the full-cohort rate. For example, 4 exceptions in 90 calls can be reported as `0.04`.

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
- Both entry points check aggregate safe-integer limits, exact rates of zero and one, rounding within the allowed range and invalid run URLs in each field independently (§10).
- **Missing approval**: absent authorization object, and a bare authorization string (`AUTHORIZATION_MISSING`, `AUTHORIZATION_IS_BARE_STRING_NOT_STRUCTURED_APPROVAL`).
- **Missing drill evidence**: absent staffing/callback and kill-switch/rollback drill records, and a drill whose `outcome` did not pass.
- **Missing signoff**: an enabled language, route or model profile with no matching sign-off entry.
- **Stale evidence**: `submitted_at` older than `--max-age-hours`.
- Fail-closed behavior when the evidence file is missing entirely.
- **Single-field counterexamples through both entry points** (`runPilotAcceptanceGate` and the command line). Each case starts from a passing bundle, changes one field, and asserts the exact failure codes and the exact `required_acceptance` keys that turn `false`: malformed per-language counts, enabled languages without calls, a missing or inconsistent cohort window, unsigned routes, future or late approvals, duplicate AC evidence, malformed manifests, and invalid age limits.
- **Calendar dates**: nonexistent days, month ends, leap days, offsets that cross midnight, and the exact age and future boundaries for both drills; and one nonexistent day in every date field through both entry points.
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

- 重核基準：`origin/dev` `34299f5ffd6225161bd7846572e7d868b15ed189`。第一輪候選 `41d69f6cfe669826fb6b44c07300419c807c63aa`（PR #4673，Gemini2）經 Claude 審查退回。第二輪由 Claude2 接手，從該候選續做並合併 `origin/dev` `61ecf581791d1c10a0a5f85ef59ebfdf4416f0dc`（含 PR #4647）。
- 協調狀態：`DEV-FIX-2F622F45761AA8DE`（PR #4636，持有 `voice-domain-tool-ports.ts`）仍未合併，本卡沒有改該檔，也沒有改 `w7-journey-geo/postgres-harness.ts`、`w7-rebook/*` 或其他被證據雜湊綁定的檔案。

### 8.1 基準缺口重核與修正摘要

| 編號 | 基準缺口（讀自 `34299f5ff`）                                                                                                                                                  | 修正內容                                                                                                                                                                                                                                                                                                                                                                                               | 證據                                                                                                                                                                                                                                       |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | `assertCommandMutationAllowed` 僅於 `voice-booking-command.service.ts:268` 呼叫；`VoiceConfirmationService.respondToProposalConfirmation` 未檢查急停即執行 `onConfirmed` 建單 | 於 `respondToProposalConfirmation` 同一交易內、已提交重送處理之後與 `consumed` 寫入之前，對 `create_booking`、`change_booking`、`execute_policy_refund` 及換車第一步 `cancel_booking` 以資料庫 `FOR SHARE` 檢查急停，拒絕時回傳 `CAPABILITY_UNAVAILABLE` 並引導轉真人或回撥；換車第二步若在取消後遇急停則不建新單、寫入 `failed` 與 `create_booking_failed` 並於獨立交易補寫 `rebook_followup_pending` | RED：`red-before-34299f5ff.log`（`result.ok === true` 失敗）；GREEN：`kill-switch-commit-gate.test.ts`（`33/33`，含 3 種自動提交 × 5 種急停狀態讀不到 fail-closed 矩陣，及換車兩步）、`r03-kill-switch-drill.integration.test.ts`（`5/5`） |
| 2    | `voice-booking-command.service.ts:268` 僅傳 `brandId`，線路急停擋不到已受理通話                                                                                               | 在交易內以 `FOR SHARE` 讀取 `voice.line_binding.dnis`，將 `{ brandId, lineId, dnis }` 傳入 `assertCommandMutationAllowed`；讀不到即 fail-closed（`503 VOICE_COMMAND_STOP_STATE_UNAVAILABLE`）                                                                                                                                                                                                          | `uv-exec-015.test.ts`（`18/18`）、`uv-pbx-004-admission-kill-switch.test.ts`（`41/41`）                                                                                                                                                    |
| 3    | `setKillSwitchDurable` 仍寫入單實例記憶體且檢查先讀記憶體；`syncScopedKillSwitchesDurable` 無呼叫端                                                                           | 移除 `KillSwitchEntry`、`CallAdmissionDecision`、`this.killSwitches`、`activateKillSwitch`、`deactivateKillSwitch`、`isKillSwitchActive`、`syncScopedKillSwitchesDurable`、`evaluateCallAdmission`；`setKillSwitchDurable` 僅寫入 `admin.feature_flags`，讀取全面以資料庫 `FOR SHARE` 為準                                                                                                             | `verify-removed-symbols.log`（零呼叫端殘留）；跨實例 A 開 B 關 A 立即恢復已由單元與 PG 演練驗證                                                                                                                                            |
| 4    | `reconcilePendingCommandsUnderKillSwitch` 編造訂單編號回報成功，僅 `uv-exec-021.test.ts` 使用                                                                                 | 移除該函式；`uv-exec-021.test.ts` 改測正式 `setKillSwitchDurable`／`assertPbxAdmissionAllowed`／`assertCommandMutationAllowed` 路徑並斷言舊函式已不存在；待處理命令由正式 `VoiceCommandRunnerService` 完成驗證                                                                                                                                                                                         | `uv-exec-021.test.ts`（`25/25`）、PG 演練 Step 4                                                                                                                                                                                           |
| 5    | `docs/03-runbooks/voice-alert-response.md:41` 指向不存在網址與不支援的 `scope: "profile"`                                                                                     | 改用實際 `POST/GET /api/admin/voice/governance/kill-switches`（`@RequireRealms("platform","ops")`）、支援範圍僅 `global`／`brand`／`line`（`lineBindingId` 或 `dnis`），註明 `profile`／`language` 不支援與現行替代做法、解除與確認步驟                                                                                                                                                                | `docs/03-runbooks/voice-alert-response.md`、`uv-exec-022.test.ts`（`43/43`，含手冊網址等於正式路由的檢查）                                                                                                                                 |

### 8.2 隔離 PostgreSQL 急停與回退演練紀錄

環境是本機 Docker `postgis/postgis:16-3.4` 臨時容器，每個案例各自建立資料庫並執行正式 migrations。合併 dev 用的證據仍以 hosted `ci-integ` 的 `VOICE-R03` 關卡為準，該關卡在交接後才執行。

七步演練（`pg-0.log`）：

| 步驟                                | UTC 時間                   | 訂單 | 成功收據 | 派車工作 | 說明                                                                                                               |
| ----------------------------------- | -------------------------- | ---: | -------: | -------: | ------------------------------------------------------------------------------------------------------------------ |
| `0_initial`                         | `2026-12-25T14:36:58.277Z` |    0 |        0 |        0 | 初始空白資料庫                                                                                                     |
| `1_normal_booking_created`          | `2026-12-25T14:36:58.777Z` |    1 |        1 |        1 | 正常建單，並預先接受一筆待處理命令供步驟 4 使用                                                                    |
| `2_global_kill_switch_enabled`      | `2026-12-25T14:36:58.880Z` |    1 |        1 |        1 | 由實例 A 開啟全域急停                                                                                              |
| `3_new_mutations_rejected`          | `2026-12-25T14:36:59.240Z` |    1 |        1 |        1 | 拒絕 `create_booking`、`change_booking`、`execute_policy_refund`；取消、回撥、客訴建案、補件與退款人工審查仍可使用 |
| `4_pending_command_completed`       | `2026-12-25T14:36:59.710Z` |    2 |        2 |        2 | 急停前已接受的待處理命令由正式 `VoiceCommandRunnerService` 完成                                                    |
| `5_old_confirmation_replayed`       | `2026-12-25T14:36:59.722Z` |    2 |        2 |        2 | 重送步驟 1 的舊確認，回傳原收據，沒有第二筆訂單                                                                    |
| `6_global_kill_switch_cleared_by_b` | `2026-12-25T14:36:59.724Z` |    2 |        2 |        2 | 由實例 B 解除全域急停                                                                                              |
| `7_booking_resumed_on_a`            | `2026-12-25T14:36:59.871Z` |    3 |        3 |        3 | 實例 A 不重啟就恢復建單                                                                                            |

換車兩步（`r03-kill-switch-drill` 的第二組案例）全程走正式工具埠：建原單、派車、換車預查、覆誦、確認。換車檢查 `canConfirmRebookStep` 沒有替換。「急停開啟」與「讀不到急停狀態」（把 `admin.feature_flags` 改名，產生真的 SQL 錯誤）各跑一次，結果相同：

| 時點                       | 原單        | 新單提案                  | 成功收據 | 派車工作 | 事件與回覆                                                                                       |
| -------------------------- | ----------- | ------------------------- | -------: | -------: | ------------------------------------------------------------------------------------------------ |
| 第一步確認，急停中         | `assigned`  | `prepared`                |        1 |        1 | 提案、確認、意圖、事件與確認前完全相同；回覆「目前已暫停自動語音服務…轉接真人客服或安排回撥」    |
| 同一個確認，解除後         | `cancelled` | `prepared`                |        1 |        1 | `cancel_booking_completed`                                                                       |
| 第二步確認，急停中         | `cancelled` | `consumed`，意圖 `failed` |        1 |        1 | `create_booking_failed`、`rebook_followup_pending`；回覆原單已取消、已登記後續追蹤、轉真人或回撥 |
| 解除後重送第二步，並查狀態 | `cancelled` | `consumed`，意圖 `failed` |        1 |        1 | 不建新單、不新增事件；`get_operation_status` 回 `failed` 與 `followup_status: pending`           |

真實 PostgreSQL 回歸（2026-12-25，本機，分三組執行，設定 `GITHUB_ACTIONS=true` 讓原本只在 hosted 執行的案例也跑）：34 檔、676 案全部通過、0 略過。

- `VOICE-R03` 關卡選取的 `*r03-*.integration.test.ts` 共 23 檔、459 案，含 `w7-r03-rebook`（4/4）與 `w7-r03-journey-geo`（25/25）。
- 其他語音整合測試與 `*.postgres.test.ts` 共 11 檔、217 案。
- `w7-r03-journey-geo` 的 3 個退款案例第一次因主機負載高，在測試環境內建的 180 秒 migration 上限逾時。之後在臨時副本把同一批 migration 改成一次 `psql` 執行，單獨重跑 3/3 通過（`pg-refund-alone.log`）。`r03-location-reject-degraded` 與 `r03-pr3667-reland` 也在該副本執行，34/34 通過（`pg-1-rest.log`）。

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
8. `tests/unit/voice-w7-rebook-preflight-20261212/fixture.ts`（第二輪另加 `killSwitch` 開關，並比照 PostgreSQL 模擬 SQL 錯誤後交易中止）
9. `tests/unit/voice-w7-sip-replay-prep/seams.ts`
10. `tests/unit/voice-w7-rebook-pg-20261212/replacement-fault-observation.test.ts`（`45/45` passed、`0` failed、`0` skipped；保留 `tracking.query` 僅 `["BEGIN", "COMMIT"]`、`pool.query` 次數、`ROLLBACK` 為最後一筆與 `INSERT INTO voice.command_receipt` 故障注入斷言）

受影響的單元測試（2026-12-25）：凡是引用語音確認、急停、工具埠或命令服務的測試目錄，加上 `uv-exec-0*.test.ts`，共 148 檔。5307 案通過、0 失敗、19 略過、2 todo（`unit-1`、`unit-2`、`unit-3`、`telephony-evidence-with-ajv.log`）。

- 略過與 todo 都是既有案例，與急停無關：`uv-rag-001` 15、`uv-pbx-maintained-build` 1、`voice-confirm-reject-misheard` 3、`formal-domain-regression` 2。
- `voice-telephony-evidence` 的 2 檔第一次因本機沒有連結 `ajv` 套件而失敗，補上連結後 438/438 通過。
- 舊的記憶體急停函式沒有殘留呼叫端，只剩 `uv-exec-021.test.ts` 檢查它們已移除（`removed-symbols.log`）。
- 型別：本卡全部測試檔沿用根目錄設定為 0 個錯誤，`@drts/api` 為 0 個錯誤。 CI 用的根目錄 `tsc -p tsconfig.json --noEmit` 也是 0 個錯誤（`typecheck-root.log`，`e1796dc70`；之後只改本文件）。 ESLint `--max-warnings=0` 與 Prettier 通過。

### 8.4 接回位置

- 合併後須把完整 merge SHA、hosted CI `VOICE-R03` run 與本演練結果回報 `UV-EXEC-029`，並通知 `VCS-RELEASE-001` 將其列入凍結候選必含修正。
- 本演練不替代試營運在已開通候選版本上之正式急停與回退演練。

### 8.5 第二輪退修對照（審查候選 `41d69f6cf`）

審查紀錄：`.local/uv-exec-029-dev-2-review-claude/review-41d69f6cf.md`。本輪證據：`.local/uv-exec-029-dev-2/round2-claude2/`。

| 審查項目                          | 修改位置                                                                                                                | 舊版重現 → 修正版結果                                                                                                                                                                                 |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 新測試有型別錯誤               | `r03-kill-switch-drill.integration.test.ts`、`kill-switch-commit-gate.test.ts`                                          | 沿用根目錄設定、列出本卡全部測試檔執行 `tsc`：舊版 5 個錯誤 → 0 個錯誤                                                                                                                                |
| 2. 手冊網址少 `/api`              | `voice-alert-response.md`；`uv-exec-022.test.ts` 新增檢查                                                               | 舊網址 404 → 6 處都等於 `main.ts` 前綴加 `VoiceGovernanceController` 的路由，不一致就會測試失敗                                                                                                       |
| 3. 演練第一步沒有測到急停         | 演練改用正式換車流程；單元測試改用 `voice-w7-rebook-preflight-20261212/fixture.ts`，兩步都不替換 `canConfirmRebookStep` | 舊版拿掉第一步的急停條件仍 4/4 通過 → 現在 PostgreSQL 與單元各有 2 案失敗                                                                                                                             |
| 4. 第二步讀不到急停狀態時丟出例外 | `voice-confirmation.service.ts` `checkConfirmationKillSwitch` 以 `SAVEPOINT` 包住讀取                                   | 舊版丟出 `current transaction is aborted` 且沒有紀錄 → 寫入 `failed`、`create_booking_failed`、`rebook_followup_pending` 並引導轉真人；拿掉 `ROLLBACK TO SAVEPOINT` 時 PostgreSQL 與單元各有 1 案失敗 |

另做三項變異確認演練有效：拿掉整個急停檢查（31 案失敗）、不寫第二步失敗紀錄（4 案失敗）、提前釋放 `FOR SHARE` 鎖（雙連線案例失敗）。

### 8.6 已知現況與限制

- **首次開啟品牌或線路急停**：資料庫還沒有該列可鎖，進行中的確認可能在急停回覆成功後才完成提交。結果仍是完整提交或完全沒有提交。全域急停，以及曾經設定過的品牌或線路急停，會等進行中的確認結束。手冊已要求值班人員約一分鐘後再查一次最新訂單。
- **拒接紀錄**：急停拒絕新來電時，正式路徑不寫 `voice_call_admission`。`uv-exec-022` 原本驗證的是已移除的記憶體版函式所寫的紀錄，不是正式行為。拒接數量要從 PBX 端統計。
- **告警**：急停拒接會增加 `drts_voice_provider_overflow_total`，5 分鐘內 3 通就會觸發 `VoiceProviderCapacityExceeded`。手冊第 5 節已改為先查是否有急停開啟。
- **語言範圍**：本卡沒有新增語言層級的急停，現況與替代做法寫在手冊第 1 節。
- **第二步的回覆**：文字已含原單取消、已登記後續追蹤與轉真人或回撥。結構化的兩筆操作結果要用 `get_operation_status` 查，因為 `voice-domain-tool-ports.ts` 不在本卡範圍。

## 9. `UV-EXEC-029-DEV-3` 日期檢查修正紀錄

本節記錄獨立開發卡 `UV-EXEC-029-DEV-3`。原卡是 `UV-EXEC-029`，原卡的交付與外部驗收不變。本次只用合成資料，沒有啟動服務，**不能登錄為實際演練**，也不代表任何一項外部驗收已通過。

- 基準版本：`2b2be54cec81599278d786dccad15236f6c75c42`。開工時唯一改到本卡檔案的開放 PR 是 #4673，它只改本文件，內容已由 #4677 合併。
- 缺陷：`isParsableDate` 只看 `Date.parse` 有沒有結果。`Date.parse` 會把 `2026-02-30` 自動進位成 3 月 2 日，所以不存在的日期也能通過時效檢查。
- 修正：只改 `isParsableDate`。先確認格式是 ISO-8601，再確認寫下的那一天存在，最後仍由 `Date.parse` 換算實際時間。日期的讀法只有這一套，失敗代碼沿用原有的。
- 證據目錄：主目錄 `.local/uv-exec-029-dev-3/`。環境是本 VM，Node `v22.23.2`。

| 驗收項目                 | 基準版本                                                                                                       | 修正後                                                                                                                                | 證據                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 保留誤放行的失敗測試     | `now` 為 `2026-03-03T00:00:00Z`、時效 720 小時，兩種演練的 02-29 與 02-30 都通過；新測試 55 案失敗、138 案通過 | 02-29 與 02-30 回 `STAFFING_CALLBACK_DRILL_DATE_MISSING_OR_INVALID`、`KILL_SWITCH_ROLLBACK_DRILL_DATE_MISSING_OR_INVALID`；02-28 通過 | `before-2b2be54ce.txt`、`red-tests-on-2b2be54ce.txt`、`after.txt`；重跑用 `repro.mjs` |
| 所有日期欄位都經同一檢查 | 送件、統計起訖、授權、簽核與兩種演練的日期都可放行不存在的曆日                                                 | 7 個欄位都拒絕，並沿用各自原有的失敗代碼                                                                                              | 測試 `nonexistent days through the gate and the command line`                         |
| 閏日、時區與同一瞬間     | 合法日期判讀正確                                                                                               | 不變。8 個年份逐日比對 12 種寫法：35,076 筆存在的日期判決與基準相同，9,276 筆不存在的全部拒絕                                         | `differential.txt`                                                                    |
| 未來與過期邊界           | 判斷正確                                                                                                       | 不變。剛好 720 小時與剛好現在都通過，各差 1 毫秒就拒絕                                                                                | 測試 `gives every form of one instant the same verdict`                               |
| 正式命令列               | 含不存在日期的證據以代碼 `0` 結束                                                                              | 以代碼 `1` 結束；合法樣本仍以 `0` 結束                                                                                                | 同上兩組測試，使用臨時目錄的合成證據                                                  |
| 回歸                     | 不適用                                                                                                         | 193 案通過、0 失敗、0 略過；在 UTC、台北與洛杉磯時區各跑一次，結果相同                                                                | `green-tests-*.txt`                                                                   |

另用 9 項變異確認測試有效，每項都至少有 2 案失敗（`mutants.txt`）。

所有呼叫端都已核對：檢查器內直接呼叫 `Date.parse` 或 `hoursSince` 的地方，都先通過 `isParsableDate`，所以不需另外修改。

維持原樣、留給後續決定的事項：

1. **只寫到年或月的日期**（`2026`、`2026-02`）仍會通過，並當成該期間的第一天。這是合法的 ISO-8601，也沒有不存在的曆日，但看不出實際是哪一天。
2. **沒有時區的時間**（`2026-02-28T12:00:00`）仍以執行檢查的電腦所在時區解讀，不同電腦的時效判決可能不同。因此 §3 要求寫明 `Z` 或時區偏移。

接回：合併後把完整 merge SHA 與測試結果回報 `UV-EXEC-029`。正式演練、授權、簽核、部署與真實來電統計等營運驗收義務全部保留在原卡。

## 10. `UV-EXEC-029-DEV-4` 試營運通數、例外率與執行網址

本次修正 F20 電話語音叫車的驗收資料正確性。依 [PR #3502 的設計審查](./voice-native-sip-gcp-architecture-review-20261130.md)，合成資料與實際試營運證據分開。母卡 `UV-EXEC-029` 的十項條件全部保留，包括事前授權、同版部署、驗收及各項簽核與演練。

開發 VM 使用 Node `v22.23.2`，從 `buildCohortEvidence` 的雙語通過資料逐欄變更。以 `runPilotAcceptanceGate` 和 CLI 的 `--output` 檢查錯誤代碼及唯一變成 `false` 的欄位。舊版為 `15cbfa9f8de0a519fb43342abc077418be7ed1d4`，開工基準 `7f4598c1eb677f72175f2704894574b3c2584059` 的檢查器與測試內容相同。修正版 `9dec885bcf958238774bf88d673e8506d57bafa4` 的完整 pilot 測試通過 240 案，失敗與略過均為 0。

| 觸發情境                                                                  | 舊版結果               | 修正位置與結果                                                                                      | 驗收欄位                           |
| ------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 0/100 報 `-0.004`、100/100 報 `1.004`                                     | CLI 結束碼 0           | `validateCohort` 先限制範圍，再比對捨入誤差。兩者都回 `COHORT_HUMAN_EXCEPTION_RATE_NOT_FULL_COHORT` | `human_exception_rate_full_cohort` |
| 兩語言分別有 `Number.MAX_SAFE_INTEGER` 與 2 通，總數報 `9007199254740992` | 相加時少算一通仍通過   | `validateCohort` 用 `isCallCount` 檢查總數，回 `COHORT_TOTAL_INVALID`                               | `human_exception_rate_full_cohort` |
| 單改來電或例外總數為小數或超出安全整數                                    | 只按加總或比率不符拒絕 | 來電總數回 `COHORT_TOTAL_INVALID`，例外總數回 `COHORT_HUMAN_EXCEPTION_COUNT_INVALID`                | `human_exception_rate_full_cohort` |
| 部署網址無主機、多斜線、含反斜線、空白、控制字元或無效埠                  | 有 HTTP(S) 前綴就通過  | `validateDeployUrls` 用 `isRunUrl` 檢查原文與解析結果，回 `DEV_DEPLOY_RUN_URL_MISSING`              | `dev_deploy_run_url`               |
| 對營運驗收網址逐一套用相同錯誤                                            | 同上                   | 回 `OPERATIONAL_ACCEPTANCE_RUN_URL_MISSING`，部署網址仍通過                                         | `operational_acceptance_run_url`   |

以上拒絕案例的 CLI 結束碼均為 `1`。比率 0、1、整體 4/90 報 0.04、安全整數上限和合法的 HTTP(S) 網址仍以 `0` 結束。以國語的 3/60 取代全體的 4/100 仍會失敗。

本機重現及指令見專案主目錄 `.local/uv-exec-029-dev-4/` 的 `repro.mjs`、`before.log`、`red-all-new.log`、`pilot-dev.log` 與 `verification.md`。最後候選的完整 SHA、執行環境、指令及退出碼以 `verification.md` 為準。`same_sha_independent_review_ci_dev_merge` 另由候選流程核對同版獨立審查、完整 CI 與合併至 `dev` 的紀錄。
