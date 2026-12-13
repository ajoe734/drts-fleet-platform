# Voice Customer Service Evaluation Fixtures (`VCS-EVAL-001`)

- Wave: `VOICE-LLM-REDESIGN-20261207`
- Owner task: `VCS-EVAL-001`
- Canonical evaluation protocol: [`docs/04-uat/voice-customer-service-evaluation-protocol.md`](../../../docs/04-uat/voice-customer-service-evaluation-protocol.md)
- Canonical target acceptance spec: [`docs/04-uat/target-voice-customer-service-acceptance.md`](../../../docs/04-uat/target-voice-customer-service-acceptance.md)
- Canonical task manifest: [`docs/03-runbooks/target-voice-customer-service-task-manifest.json`](../../../docs/03-runbooks/target-voice-customer-service-task-manifest.json)
- Canonical 19-tool contract: [`packages/contracts/src/voice-agent-tools.ts`](../../../packages/contracts/src/voice-agent-tools.ts) (`VOICE_TOOL_CONTRACT_VERSION = "2026-12-07.v1"`)

## Non-Claims & Test-Only Boundary

1. **Test-only, read-only fixtures**: Every file in this directory is for automated tests and structured acceptance evaluation only. It MUST NOT be imported into production runtime code, MUST NOT act as a fallback when a provider/Geo/DB/PBX dependency is missing, and MUST NOT be used to build a fake provider, fake tool executor, or parallel acceptance dashboard.
2. **Scenario descriptions are NOT test passes**: All 86 `VA-*` cases start at `status: "not_run"`. Reading or validating these JSON fixtures never converts any `VA-*` case to `passed`.
3. **Synthetic vs. real human audio honesty**: All seed scripts and scenario inputs in this directory are `synthetic` (zero real passenger PII). Real human Mandarin/Taiwanese/mixed telephony recordings have NOT yet been acquired (`real_human_audio_status: "not_acquired"`). Synthetic text/TTS inputs MUST NEVER be reported as `live_pstn_telephony` or `human_audio_eval` evidence.
4. **Immutability for downstream tasks**: Component tasks (`VCS-CONTRACT-001` .. `VCS-COMPOSE-001`, `VCS-CLEANUP-001`) and W7 acceptance tasks (`VCS-DBQA-001`, `VCS-INTEGRATION-001`, `VCS-JOURNEYQA-001`, `VCS-TELEPHONY-001`, `VCS-LANGGEOQA-001`, `VCS-RELEASE-001`) MUST consume these files **read-only** from their own test files or controlled evidence directories, and MUST NOT mutate shared fixtures. Any fixture schema or corpus update goes through `VCS-EVAL-001` (or a versioned follow-up authorized by the Supervisor).

## Directory Inventory

| File | Purpose |
| --- | --- |
| `cases-86.json` | Canonical 86 `VA-*` acceptance case definitions (`VA-L01..L09`, `VA-B01..B12`, `VA-C01..C12`, `VA-H01..H12`, `VA-M01..M08`, `VA-G01..G11`, `VA-R01..R09`, `VA-A01..A08`, `VA-S01..S05`) with reproducible inputs, expected effects, negative cases, provenance/license/synthetic flags, required environment, stratification, and exact `full_acceptance_owner` mapping. |
| `stratified-corpus-plan.json` | 5-stratum Mandarin/Taiwanese/mixed speech corpus plan (age, accent/idiom, speech rate, noise, telephony codec), strict `dev_tuning` vs `final_holdout` isolation policy, double-blind human annotation & Taiwanese output scoring rubric (addressing `F14`), legacy `tests/fixtures/unattended-voice/` disposition table, and initial synthetic seed templates. |
| `evidence-record.schema.json` | JSON Schema (Draft 2020-12) for a single `VA-*` case evidence record, enforcing strict invariants for `passed`, `blocked`, and `not_applicable` and separating `evidence_class` levels. |
| `cohort-report.schema.json` | JSON Schema (Draft 2020-12) for stratified cohort quality, separate Taiwanese understanding/output scores, full-denominator protection (`excluded_samples_count: 0`), 6 fixed latency endpoints, zero-tolerance safety incidents, and the 5 mandatory release questions. |
| `initial-evidence-ledger.json` | Ready-to-clone 86-case evidence ledger template initialized entirely to `status: "not_run"` with `candidate_sha: null` and zero fabricated passes. |
| `component-fixture-slices.json` | Read-only index mapping each component task and W7 acceptance owner to its traced/owned `VA-*` IDs, linked seed corpus IDs, own test files, and shared non-PII synthetic test entities. |

## How Component Tests Should Reference This Directory

```ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Read-only consumption from tests/unit/voice-customer-service/<component>.test.ts
const cases86 = JSON.parse(
  readFileSync(resolve("tests/fixtures/voice-customer-service/cases-86.json"), "utf8"),
);
// Filter only the cases traced to your component; never write back to shared fixture files.
```

## Relation to Legacy `tests/fixtures/unattended-voice/`

Legacy fixtures under `tests/fixtures/unattended-voice/` are NOT modified by `VCS-EVAL-001`. Their exact reuse/deprecation rules are recorded in `stratified-corpus-plan.json` (`legacy_fixture_disposition`):

- `passenger-rag-holdout.json`: Reusable read-only for RAG tenant/visibility/approval/expiry guard tests.
- `native-voice-fixtures.json`: Wire-event shape reference only (arguments predate the 19-tool registry).
- `holdout.json` & `scenarios.json`: **Do NOT reuse** as target 86-case or Taiwanese evaluation evidence (legacy `holdout.json` contains Mandarin text mislabeled as `nan-TW` and uses retired 3-tool names).
