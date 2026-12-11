# VOICE-W7-NO-PBX-C07-G08-G11-20261211 evidence and hosted handoff

Owner Codex2; independent reviewer Claude2. Baseline `1c775f8c977dfba328c67dbb07b665da2260e107`.
This delivery prepares three independently rerunnable **D1 contract** scenarios.
It does not complete the parent tasks' F4 acceptance. No server, DB, PBX, browser,
provider session, or development infrastructure is started on this VM.

## Commands and evidence identity

From a clean candidate checkout with existing dependencies, Node 22, pnpm 10.33,
Python 3 and `jsonschema` (local check used 4.10.3):

```bash
CANDIDATE_SHA=$(git rev-parse HEAD)
export CANDIDATE_SHA
timeout 150s node --experimental-strip-types tests/unit/voice-no-pbx-acceptance/run.mjs
timeout 90s pnpm exec eslint tests/unit/voice-no-pbx-acceptance --max-warnings=0
timeout 120s pnpm exec tsc -p tests/unit/voice-no-pbx-acceptance/tsconfig.json --noEmit
timeout 60s pnpm exec prettier --check tests/unit/voice-no-pbx-acceptance tests/fixtures/voice-no-pbx-acceptance
```

The runner uses GNU timeout (120 seconds, kill-after 5 seconds for the test process group), writes only this run's small delta
under `.local/voice-no-pbx-acceptance/<full-SHA>-<timestamp>/`, and prints that path.
It rejects dirty checkouts and a `CANDIDATE_SHA` different from HEAD. It executes
the four new scenario assertions, two report guard tests, and the existing
`confirm.test.ts`, `geo.test.ts`, `contract.test.ts`, `book.test.ts`, Google bridge,
`geo.service.test.ts`, and `google-geo.provider.test.ts` without copying them.

Each case can also be rerun independently (these commands are D1 only):

```bash
timeout 90s pnpm exec vitest run tests/unit/voice-no-pbx-acceptance/scenarios.test.ts --maxWorkers=1 -t VA-C07
timeout 90s pnpm exec vitest run tests/unit/voice-no-pbx-acceptance/scenarios.test.ts --maxWorkers=1 -t VA-G08
timeout 90s pnpm exec vitest run tests/unit/voice-no-pbx-acceptance/scenarios.test.ts --maxWorkers=1 -t VA-G11
```

`manifest.json` binds the candidate, exact command, exit code/signal, source sizes
and SHA256 hashes, report hashes and absent hosted run/job/artifact. `vitest.json`
is the actual test output; `observations/` contains synthetic service outputs
captured only after their assertions pass. `case-results.json` reads each case's
owner, required environment, evidence levels and critical keys directly from
[cases-86.json](../voice-customer-service/cases-86.json); it separates contract
status from full-case status and lists each unexecuted level and its reason.

`cohort-report.json` validates against the existing, unchanged
[cohort-report.schema.json](../voice-customer-service/cohort-report.schema.json).
The schema forbids extra fields, so case IDs/sources/reasons stay in the companion
case results. It labels `contract_unit`, counts the three planned synthetic text
scenarios in the denominator, excludes zero, and leaves all three full cases
unexecuted with zero pass credit. There were no actual calls. Unmeasured ratios
have zero denominator/null rate; latency has zero samples/null percentiles;
language strata are insufficient and Taiwanese output is unevaluated. Required
integer incident fields are zero placeholders, not measured hosted safety claims.
Missing/skipped/incomplete tests, regression failure, timeout or missing artifacts
cannot create a full-case pass. No D2/real DB artifact ingestion is implemented.
If test import fails before the real registry metadata is available, the runner
emits all three cases as `not_run` and explains why no schema-valid cohort report
can be produced; it never invents a registry hash.

## Scope and verification ledger (§0.7)

There were no previous review findings/candidates for this task. The anchor
`5aec61b6480e01b6e67d74019880771420da7a1c` preserved initial inputs/scenarios.
Its first local probe found an invalid fixture timing (`now`); the positive
schema control caught it before the rejection checks. It was corrected to the
formal `on_demand` value. That fixture error is not a reproduced product defect.

| Finding / acceptance                                      | Production basis and new assertion                                                                                                                                                                                                                                        | Baseline → preparation result                                                                                                                                                                                                                                                                     | Command / evidence                                                                                           | Unverified boundary                                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| C07 extra model fields, foreign proposal                  | `VoiceToolGatewayService.executeToolCall` parses the real strict request schema before auth/repository/domain dispatch; `createVoiceConfirmationPort` uses session-scoped proposal/slot lookup. Each forbidden field is tested independently with a schema-valid control. | Existing confirm/contract suites retained; added real gateway rejection, foreign-session present/respond rejection, unchanged in-memory proposals/slots/receipts, then legitimate owner confirm and idempotent replay.                                                                            | Runner; `observations/VA-C07-schema-session.json`; exact SHA/exit in manifest.                               | `zero_db_mutation` requires hosted transactions/audit and row-count proof. Memory/no effect calls are only contract evidence. |
| G08 expiry + reorder                                      | `VoiceLocationService.executeConversationalResolve`, `normalizeCandidates`, production memory revision store; only external `GeoService` is doubled.                                                                                                                      | Existing identity-conflict test retained; added expired candidate selection after reversed search, exact provider place ID request, fresh TTL/version/location snapshot, stale-version rejection; conflicting/missing identity stays unresolved and leaves state unchanged.                       | Runner; `observations/VA-G08-{refresh,conflicting,missing}.json`.                                            | Real geo provider, hosted persisted expiry/version and independent DB readback.                                               |
| G11 multiple trips / pickup vs dropoff                    | Same formal geo service/port and `InMemoryVoiceLocationRevisionRepository`.                                                                                                                                                                                               | Existing field/session tests retained; added omitted-task outward/return search creating distinct tasks despite active focus; separate dropoff; cross-task/field/session select/refine rejected before provider resolution or store changes; own selections remain valid with separate snapshots. | Runner; `observations/VA-G11-bindings.json`.                                                                 | No actual orders/DB created: `zero_crossed_order_proof` still requires hosted order/audit/readback.                           |
| Reporting / denominator                                   | Existing cohort schema and canonical case definitions; `report.ts` projects actual Vitest output.                                                                                                                                                                         | Absent/skipped/partial/failed/timed-out results and unrelated suite output cannot earn pass; successful contract output still earns zero full-case credit.                                                                                                                                        | `report.test.ts`; runner schema validator and companion output.                                              | No language/acoustic/latency/release eligibility evidence.                                                                    |
| `three_case_no_pbx_preparation_merged_same_sha_ci_review` | Candidate lifecycle, no direct `done`.                                                                                                                                                                                                                                    | Local preparation and checks only; CI/review/merge pending handoff.                                                                                                                                                                                                                               | Final local SHA, pushed remote and PR head must match; machine-truth handoff names manifest and this ledger. | Same-SHA CI, Claude2 review, merge and required-acceptance recording are lifecycle work; parent F4 remains separate.          |

The initial affected regression run completed **9 files / 75 tests passed**, exit
0, in 21.36 seconds under `timeout 120s`. ESLint passed, exit 0. The final
candidate runner reruns these checks and records the authoritative same-SHA
results in its manifest; earlier runs do not substitute for it. No product
behavior was changed, so old-fails/new-passes product reproduction is not claimed.
The bounded Node runner also completed at anchor
`ce1a005069e07b9c2899f5bab81903db2efa7bef`: three D1 cases passed, full cases
all `not_run`, and cohort schema validation exited 0. Scoped typecheck exited 0.
The installed checkout lacked the optional `tsx` executable, so the actual
rerunnable command uses the existing Node 22 type-stripping support without
installing dependencies. This evidence is superseded by the final candidate run.
The full root `tsc -p tsconfig.json --noEmit --incremental false` hit its
180-second timeout (exit 124, no diagnostics); it is unverified locally and
does not count as pass. Candidate CI remains required.

## F4 handoff to existing D2 harness (#3752)

Use [scenario-inputs.json](scenario-inputs.json) as de-identified executable input
data, with canonical case definitions as authority. `geo_candidates` are only D1
remote-boundary doubles, **never** live-provider evidence. At F4 the harness must
use isolated real geo sandbox identities obtained from that run, retain their
stable ID mapping through TTL/reorder, and use production repositories/schema.
Generated refs in these inputs are bound to real returned refs, not hard-coded
as if the hosted service had minted them.

At inspection, PR [#3752](https://github.com/ajoe734/drts-fleet-platform/pull/3752)
was design-only, head `88aadcd04403ed3e935db77f1cfe64a6905872a4`; its eight-case
allowlist does not support these three cases yet. Its owner must add support to
the same hosted synthetic audio/native-provider pipeline. This task creates no
second workflow, provider, dialogue loop or simulated phone. No hosted dispatch
was made. Freeze a new full F4 SHA and record tool SHA separately; never relabel
this preparation SHA as the parent candidate.

| Case / full acceptance owner | Hosted trigger and input                                                                                                                                                                                                                                                                                                                                   | Required critical evidence keys                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| VA-C07 / VCS-JOURNEYQA-001   | Two isolated caller sessions with one armed proposal. Use response/booking payloads plus forbidden fields for the live adversarial probe and a foreign-session proposal reference. Preserve legitimate owner control. A direct schema-only probe stays D1; absent live adversarial observation is `not_run`.                                               | `candidate_version`, `schema_validation_rejection_logs`, `trusted_envelope_isolation_proof`, `zero_db_mutation`  |
| VA-G08 / VCS-LANGGEOQA-001   | Existing hosted harness synthesizes the search/select utterance from the input description. Expire first candidate TTL; reorder actual returned candidates so original index 0 becomes 1. Select the old ref; validate stable identity or explicit needs_input and no wrong place. Fault injection may reorder existing provider data, never fabricate it. | `candidate_version`, `fresh_candidate_resolution`, `stable_place_identity_match`, `expiry_and_version_log`       |
| VA-G11 / VCS-LANGGEOQA-001   | Two same-call trips using search descriptions without task_ref; capture separate minted task/location refs. Attempt cross-trip candidate selection/refinement and pickup-to-dropoff misuse, then legal own-scope operations. Tool calls must originate from the native provider; unobserved adversarial behavior stays `not_run`.                          | `candidate_version`, `task_and_location_task_bindings`, `cross_scope_rejection_logs`, `zero_crossed_order_proof` |

All three require `D1_contract_unit`, **hosted** `D1_real_db` and
`D2_formal_composition_live_provider`. C07 requires PostgreSQL/PostGIS plus a
contract/live adversarial probe, no geo provider. G08/G11 require hosted
PostgreSQL/PostGIS, live native provider and real geo sandbox. PBX and payment are
not required for any of them. G08 additionally requires the geo scenario verifier;
C07/G11 require automated checks and independent reviewer audit.

Pass along the manifest fields and DB proof requirements in
`scenario-inputs.json.hosted_handoff`: F4 candidate/tool SHA, image digest,
workflow URL, Job execution, provider/profile/schema/registry versions, synthetic
text/PCM hashes and provenance, isolated scope reference, artifact ref/hash,
production repository trace, scoped before/after counts, transaction/audit refs
and independent-connection readback. Public evidence must be de-identified.
Synthetic audio never counts toward human PSTN or F14 language cohorts. Missing
hosted run/job/artifact, provider scenario observation, real DB or required geo
proof leaves the corresponding level `not_run` and full-case pass credit zero.
