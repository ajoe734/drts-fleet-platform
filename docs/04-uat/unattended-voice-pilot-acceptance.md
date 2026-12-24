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
- Last Update: `2026-12-24` (`UV-EXEC-029-DEV`, see §7)

---

## 1. Purpose & Safety Guardrails

`UV-EXEC-029-PILOT-RUNNER` builds the **executable acceptance gate** that `UV-EXEC-029` needs to aggregate and validate real pilot evidence. It is a preparation/runner producer, not the pilot itself:

1. **Read-only, fail-closed aggregation only.** The gate script (`check-unattended-voice-pilot.mjs`) only reads the existing 32-FR/48-AC manifest (`UV-EXEC-025`) and an already-submitted pilot evidence bundle. It never enables pilot traffic, never flips rollout/feature flags, never contacts telephony providers, and never fabricates approvals.
2. **A nonempty string is not an approval.** Every approval/drill field in the evidence schema (§3) must be a structured record with an identifiable approver/executor, a timestamp, and an outcome/artifact reference. A bare authorization string is rejected (`AUTHORIZATION_IS_BARE_STRING_NOT_STRUCTURED_APPROVAL`).
3. **This producer being `done` does not mean the parent is done.** `UV-EXEC-029`'s real PSTN pilot, operations authorization, dev deploy, operational acceptance run, and every field in its `required_acceptance` list remain pending until operations actually performs them and submits a compliant evidence bundle. Independent review, candidate CI, and merge of this runner only establish that the *gate itself* works correctly against known-good and known-bad inputs.

## 2. Mapping to `UV-EXEC-029.required_acceptance`

The gate's aggregate report (`report.required_acceptance`) mirrors the parent task's `required_acceptance` keys exactly, so the parent can be closed only when every key is independently `true` against real evidence:

| `required_acceptance` key | Gate validation |
| --- | --- |
| `pilot_operational_authorization` | `pilot_operational_authorization` is a structured object: `authorized === true`, non-empty `approver`, parsable `approved_at`, and `reference` matching `AUTH-UV-PILOT-<DESCRIPTOR>`. `approved_at` must not be in the future and must be strictly earlier than `cohort.window_start`, because pilot traffic may only open after explicit authorization (operations runbook §1 item 3). A missing `window_start` fails this key too, since the order cannot be verified. |
| `dev_deploy_run_url` | `dev_deploy.run_url` is a non-empty `http(s)` URL. |
| `dev_deploy_sha` | `dev_deploy.sha` is a 40-hex-char SHA equal to the expected candidate SHA. |
| `operational_acceptance_run_url` | `operational_acceptance.run_url` is a non-empty `http(s)` URL. |
| `operational_acceptance_sha` | `operational_acceptance.sha` is a 40-hex-char SHA equal to the expected candidate SHA. |
| `all_applicable_ac_evidence` | Every AC whose `status_category` in the manifest is **not** `pending` (i.e. `pass`, `live`, `conditional`) has exactly one `ac_evidence` entry with `result: "pass"`, a `run_sha` equal to the expected candidate SHA, a valid `mode`, and a non-empty `evidence_ref`. `live`-category ACs must be `mode: "live"` — `fixture` mode is rejected as fixture-only-claiming-live-pass. Two or more entries for the same AC are rejected in any order, and the AC ID is listed. The key is also `false` when the manifest has no applicable AC, when `acceptance_criteria` is not a list, or when an entry has no `ac_id`, an unknown `status_category` or a repeated `ac_id`. |
| `human_exception_rate_full_cohort` | Every language in `cohort.per_language` reports `total` and `human_exceptions` as non-negative integers (JSON numbers, not strings), with `human_exceptions` no larger than `total`. Every language in `enabled_scope.languages` is present with at least one call. `window_start` and `window_end` are parsable, the end is later than the start, and the end is not later than `submitted_at`. `cohort.total_incoming_calls` equals the sum of `cohort.per_language[*].total` (full-cohort denominator, not a filtered subset), `cohort.human_exception_count` equals the sum of `cohort.per_language[*].human_exceptions`, and `cohort.human_exception_rate` equals `human_exception_count / total_incoming_calls` within a small rounding tolerance. |
| `language_route_model_profile_signoff` | Every language, every route and every model profile declared in `enabled_scope` appears in at least one complete `language_route_model_profile_signoff` entry (language, route, model_profile, approver, approved_at). No entry may carry an `approved_at` in the future. The three dimensions are checked one by one, not as combinations (see §7). |
| `staffing_callback_drill_evidence` | `staffing_callback_drill_evidence` is present with a parsable `drill_date`, `executor`, `scenario`, `outcome: "pass"`, and `artifact_ref`. |
| `kill_switch_rollback_drill_evidence` | Same structural requirements as above, for the kill-switch/rollback drill. |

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

This producer only makes `UV-EXEC-029` *checkable*. It does not and cannot establish:

- A real PSTN pilot session or provider-side evidence.
- Operations' actual `pilot_operational_authorization`.
- A real `dev_deploy` or `operational_acceptance` CI run against a deployed candidate.
- Real cohort/exception-rate telemetry, language/route/model-profile sign-off, or staffing/kill-switch drills.

`UV-EXEC-029` stays `blocked` on those external artifacts regardless of this runner's status, per its `gate_reason` and `external_gate: true`.

## 7. `UV-EXEC-029-DEV` 修正紀錄

本節記錄獨立開發卡 `UV-EXEC-029-DEV` 對檢查器的修正。原卡是 `UV-EXEC-029`，原卡的交付與外部驗收不變。本次全部使用合成資料，不代表任何一項外部驗收已通過。

- 基準版本：`79e61b748706568d598eb2fedae52027b999a404`。五個寫入範圍的檔案、AC 清單和 coverage 檢查器，與 `bfe3a4c8` 完全相同。開工時 242 個開放中的 PR 都沒有改過檢查器或測試。
- 修正前的輸出：主目錄 `.local/uv-exec-029-dev/before-79e61b748.txt`。修正後的輸出：同目錄 `after.txt`。重跑方式：`node .local/uv-exec-029-dev/repro.mjs <檢查器路徑> <輸出 JSON>`。

| 缺口 | 修正前 | 修正後的失敗代碼 | 對應驗收欄位 |
| --- | --- | --- | --- |
| 語言缺來電數或例外數，或為負數、小數、非數字、例外大於來電 | 通過 | `COHORT_LANGUAGE_COUNT_INVALID`、`COHORT_LANGUAGE_EXCEPTIONS_EXCEED_TOTAL` | `human_exception_rate_full_cohort` |
| 已開通語言沒有統計或來電數為零 | 通過 | `COHORT_ENABLED_LANGUAGE_MISSING`、`COHORT_ENABLED_LANGUAGE_HAS_NO_CALLS` | `human_exception_rate_full_cohort` |
| 統計期間缺漏、起訖顛倒或同時、結束晚於送件 | 通過 | `COHORT_WINDOW_*` | `human_exception_rate_full_cohort` |
| 已開通路由沒有簽核 | 通過 | `SIGNOFF_MISSING_FOR_ROUTE` | `language_route_model_profile_signoff` |
| 同一 AC 多筆證據 | 先 fail 後 pass、兩筆都 pass 時通過 | `AC_DUPLICATE_EVIDENCE` | `all_applicable_ac_evidence` |
| 授權或簽核時間在未來，授權未早於統計起點 | 通過 | `AUTHORIZATION_APPROVED_AT_IN_FUTURE`、`AUTHORIZATION_NOT_BEFORE_COHORT_WINDOW`、`SIGNOFF_APPROVED_AT_IN_FUTURE` | `pilot_operational_authorization`、`language_route_model_profile_signoff` |
| 時效參數為非數字、無限大或沒有給值 | 通過 | `MAX_AGE_HOURS_INVALID`、`MAX_DRILL_AGE_HOURS_INVALID` | 不產生報告 |
| 清單格式錯誤或沒有適用 AC | 通過 | `MANIFEST_*`、`AC_NONE_APPLICABLE` | `all_applicable_ac_evidence` |

以下情形在基準版本就會被拒絕，沒有重現：

- 時效參數為負數：所有證據都會被判為過期。維持原樣，只加測試。
- 時效參數為空字串：命令列會當成 0 小時，也判為過期。維持原樣。
- 同一 AC 先 pass 後 fail：基準版本以 `AC_NOT_PASS` 拒絕，但沒有指出重複。這和「先 fail 後 pass」是同一段程式，因此一併改為列出重複的 AC 編號。

留給後續決定的事項：

1. **語言、路由與模型設定的組合**：系統設計 §9.1 的 `voice_route_profile` 以 `profile_id, version` 為鍵，內含模型與語言，沒有規定每個組合都要簽核。因此本卡只逐項檢查三個維度。若營運要求逐一簽核組合，需先定下契約。
2. **36 項 `pending` 已不符合清單自己的定義**：清單把 `pending` 定義為 `UV-EXEC-001..024` 仍在開發。這 36 項的主要工單（`UV-EXEC-001..021`、`023`）在任務紀錄中都已完成。其中 `UV-AC-002`、`027`、`041`、`045` 另外關聯尚未完成驗收的 `UV-EXEC-028`。工單完成不等於 AC 已有本候選的證據，所以本卡只列出，不改分類。
3. **`check-unattended-voice-coverage.py` 第 110 至 111 行會妨礙日後更新**：它要求至少一筆 `pending`。只更新一部分不受影響，但最後一筆改掉時檢查會失敗，屆時須同時修改該檢查。改為非 `pending` 的 AC 也會立刻需要試營運證據。

接回：合併後把完整 merge SHA 回報 `UV-EXEC-029`。日後收到真實證據時，以該版本或更新的檢查器核對。
