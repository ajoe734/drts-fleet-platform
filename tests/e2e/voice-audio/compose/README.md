# Staged deadlines, resource ownership and abnormal cleanup for COMPOSE

`VOICE-E2E-COMPOSE-001-DEV-2` under `VOICE-E2E-COMPOSE-001`
([execution plan](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
§4.2: "凍結介面與 profile，串唯一測試入口、readiness、資源隔離、teardown"). The
original card keeps its own delivery and external hosted acceptance. The single
[`run.mjs` entry point](#the-runmjs-entry-point) uses this module. `DEV-2` only
added an independently verifiable, offline-tested control module for the part of that job that is generic across
every cross-module resource COMPOSE will eventually acquire: a bounded
per-stage deadline, a bounded overall deadline, reverse-order cleanup on
partial failure, idempotent cancellation, and run-to-run isolation. It never
starts Asterisk, PJSIP, SIP, a provider session, PostgreSQL, Docker or a
browser, never defines a second smoke/case selection or a second entry point,
and never changes `smoke-plan.mjs`, `asterisk/readiness.mjs`,
`scenario/timeline.mjs`, `api-db/`, the original card or its candidate.

## Scope: cross-module resources, not the single-call timeline

Reading the existing leaves first makes the boundary concrete:

- [`scenario/timeline.mjs`](../scenario/timeline.mjs) is a pure event reducer
  for **one call's** SIP/bridge/RTP/session/tool/receipt/handoff timeline. Its
  `TEARDOWN_STEPS` (`sip_bye_or_hangup` → `release_bridge_and_external_media`
  → `close_provider_session` → `release_db_scope`) describe the order a real
  call winds down _inside_ a single already-acquired session.
- [`asterisk/readiness.mjs`](../asterisk/readiness.mjs) judges one already
  -captured execution record's build/pre-start/in-call/post-hangup evidence
  against pinned values; it never acquires or releases anything itself.
- [`api-db/postgres-run.ts`](../api-db/postgres-run.ts)'s
  `withVoiceAudioDatabase` is the reference for what _one_ resource's own
  acquire/cleanup discipline looks like: a per-run database, an identity pin
  (`requestedOid`) checked before cleanup is ever allowed to run, and a
  `finally` that tears the database down regardless of how `use()` exits.

None of the above composes _across_ resource kinds, and none of them bounds
how long the whole set of acquisitions may take before the run gives up and
unwinds what it already has. That composition — "COMPOSE" in the execution
plan's own sense — is this module's only job: `lifecycle.mjs` takes an
ordered list of **stages** (one per cross-module resource: a database, a PBX
channel/bridge/ExternalMedia set, a provider session, ...) and runs their
`acquire`/`release` functions under the deadline and cleanup contract below.
It does not know what a database or a PBX channel is. The
[stage factories](#stage-factories) supply that by wrapping the leaves above.

## The contract

```js
import {
  runLifecycle,
  createManualScheduler,
  createLifecycleCancellation,
} from "./lifecycle.mjs";

const result = await runLifecycle({
  runId, // non-empty string, unique per invocation
  stages, // [{ id, acquire(ctx), release(resource, info), timeoutMs }, ...]
  scheduler, // { now(), setTimer(delayMs, cb), clearTimer(token) }
  overallTimeoutMs, // positive integer budget through resource handoff
  cancellation, // optional createLifecycleCancellation(); caller can cancel() mid-run
  onStageSettled, // optional (report) => void|Promise, called after each stage settles
});
```

- **Stages run strictly in order.** Each stage's deadline is
  `min(stageStartMs + stage.timeoutMs, overallDeadlineMs)`. A stage reached
  at or after the overall deadline is skipped (`overall_deadline_elapsed`)
  without calling `acquire`.
- **Acquisition must finish strictly before that deadline.** `raceStage`
  reads the clock in the fulfillment handler, before clearing the timer or
  notifying the observer. If `acquire` wins the race at or after the effective
  deadline because the timer callback is delayed, the stage still reports
  `timed_out` with `stage_deadline_elapsed`. This applies to the final stage and to a
  stage limited by the remaining overall budget. Only the late-arrival path
  releases that resource, once with `{ lateArrival: true }`. It never joins
  the acquired stack or reaches the caller.
- **The budget includes the final observer.** After awaiting the last
  `onStageSettled`, `runLifecycle` can return `ready` only when
  `settledAtMs < startedAtMs + overallTimeoutMs`. The deadline check and
  the ready result use the same clock reading. If an otherwise successful
  run reaches or passes the deadline, the last stage stays `acquired`.
  The run records `overall_deadline_elapsed` against that stage's ID and
  unwinds the stack. Both `resources` and `dispose` are then `null`.
- **The first failure wins.** Once a stage times out, is rejected by its own
  `acquire`, or is cancelled, every later stage is reported `skipped` and
  never attempted. `result.firstFailure` is fixed at that point and is never
  replaced by a later cleanup failure or by the failing stage's own
  late-arriving settlement. At handoff, an existing failure (including
  `on_stage_settled_failed`) takes precedence over cancellation, which in
  turn takes precedence over expiry. A cancelled run still reports
  `status: "cancelled"` even if an earlier failure owns `firstFailure`.
- **Reverse-order cleanup on failure.** Everything already in
  `result.stages` as `acquired` is released via its own `stage.release` in
  the reverse of acquisition order. One resource's `release` throwing never
  stops the rest — each release is attempted and recorded independently
  (`result.cleanup`: `released` | `release_failed`).
- **Late arrivals are never leaked, and never resume the run.** A stage's
  `acquire` call is never abandoned just because it lost the race to its own
  deadline or to cancellation — this module always waits for it (however
  late) and, if it produced a resource, releases it too
  (`result.lateArrivals`: `late_released` | `late_release_failed` |
  `late_failed`). A late arrival can only ever add a `lateArrivals` entry; it
  never starts the next stage and never touches `firstFailure`.
- **Cancellation and dispose are idempotent.** `cancellation.cancel()` called
  twice, or called after the run has already finished, notifies listeners at
  most once and never re-triggers cleanup. On a `ready` run, `result.dispose()`
  is the normal-teardown path (same reverse-order release); calling it twice
  returns the same settled report instead of releasing twice.
- **Isolation is structural, not a checked invariant.** `runLifecycle` keeps
  its acquired stack only in its own call's closure. Two concurrent calls —
  even sharing one `scheduler` — cannot observe or release each other's
  resources, because there is no module-level mutable state for either run to
  reach into.

## Controlled clock, not real time

`createManualScheduler(startMs)` only advances when a test calls
`advance(ms)`; `setTimer`/`clearTimer` never touch a real timer. This is the
only scheduler this module defines — tests drive every deadline and race
explicitly, and this module never starts a service, Docker, SIP session or
browser to produce one. `run.mjs` uses `createMonotonicScheduler()` from
[`run-harness.mjs`](./run-harness.mjs), which implements the same
`now`/`setTimer`/`clearTimer` contract over real timers. `runLifecycle` never
assumes which one it is given.

`onStageSettled(report)` receives a private snapshot after each stage.
The caller can record progress without changing the recorded stage outcome.
The tests advance the clock here to cover both the next stage's admission
and the final handoff. The budget limits when ownership can transfer.
The observer, cleanup and any late acquisitions are still awaited and may
finish after the deadline.

## Reuse boundary

- `lifecycle.mjs` never redefines the smoke selection or any module's
  readiness judgment. `lifecycle.test.mjs` proves this two ways: it calls the
  real `loadSmokePlan()` / `SMOKE_STEP_IDS` from
  [`compose/smoke-plan.mjs`](./smoke-plan.mjs) directly and checks the ten
  selections and their order are unchanged after importing this module, and
  it wires a stage whose `acquire` calls the real `buildSmokePlan`/
  `judgeReadiness` (from [`asterisk/readiness.mjs`](../asterisk/readiness.mjs))
  to demonstrate that missing or forged readiness evidence stops the run at
  that stage — `lifecycle.mjs` supplies the "stop and clean up" behavior
  generically; the readiness judgment itself always comes from the
  already-merged module that owns it.
- `api-db/postgres-run.ts`'s `withVoiceAudioDatabase` already shows the
  single-resource acquire/cleanup shape (identity pin, verified teardown).
  Its stage factory wraps it, as the others wrap the Asterisk runtime, the
  Worker and the provider session, so this module reimplements none of them.

## Required checks for the ten smoke steps

[`runHarness`](./run-harness.mjs) selects with
[`loadSmokePlan()`](./smoke-plan.mjs), which is `buildSmokePlan(loadCaseMap())`.
It returns the ten steps in
[acceptance §4.2 order](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md#42-再擴為既有-10-smoke).
Steps, cases, support cases and variants all remain `not_run`. The parent
task owns execution and hosted acceptance.

At module load, `orderedSteps` binds each order to its ID using an independent
[`loadCaseMap().smoke`](../case-map/case-map.mjs) result. `requireStepChecks`
then checks each input step against its own required names. Check order can
vary. Moving a check to another step or repeating a different check leaves
the original requirement unmet. The planner reports `missing_checks:<step-id>`
unless an existing tool-loop, receipt, variant or case-binding error takes
priority.

Step 3 must reuse step 2's booking receipt and still include
`dispatch_job_and_driver_task_or_offer`. Step 4 may add
`same_booking_receipt_as_step_2` alongside its own checks. Step 9 still
rejects duplicate checks and exclusively selects the API-timeout variant.
VA-R06 remains the D2 case and VA-R04 provides D1 support.

## Required evidence levels for selected cases

Each `required` and `d1_support` entry must retain its case's full
`required_evidence_levels` from the [formal map](../case-map/case-map.mjs).
Selecting a D2 case preserves its D1 and D3 obligations under
[acceptance §3.2](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md#32-77-個-d2-義務與其餘-9-案).
For example, VA-G01 needs stratified human audio while VA-B01 needs real
DB evidence. Exchanging those two levels would keep the counts but lose
both requirements.

[`buildSmokePlan`](./smoke-plan.mjs) uses the same private `formalCases`
as the approval checks. `matchesRequiredEvidenceLevels` compares each
selection to its frozen list by case ID. Each level must appear exactly
once. `referenceEntry` preserves the supplied order in a fresh array,
including separate copies for steps 2 and 3. Sparse lists and duplicate
levels raise `invalid_evidence_levels:<case-id>`.

Receipt, provider fault and case coverage checks still diagnose a lost D2
level first. Step 9 keeps its dedicated errors for adding D4 to VA-R06,
changing VA-R04's two D1 levels or promoting VA-R04 to D2. Other changes
to the required set raise `invalid_evidence_levels:<case-id>`.

## Shared D2 media and execution environment

At module load, [`snapshotD2Profile`](./smoke-plan.mjs) freezes the scalar
fields, RTP settings and transcoding requirements from the same private
[`loadCaseMap()`](../case-map/case-map.mjs) result as the step and case
checks. `buildSmokePlan` checks the caller's own `d2_profile` against that
snapshot before returning a plan. A mismatch retains the step 9 scope
error `invalid_provider_fault_scope:provider_api_fault`.

- `matchesRequiredD2Environment` checks the evidence class, WAV input,
  isolated SIP path, separate caller and assistant capture, formal worker,
  live provider, API and database, and isolated dispatch supply. The
  carrier PSTN flag must be the boolean `false`.
- `rtp` must supply its own `codec` (`PCMU`), `clock_hz` (8000), `channels`
  (1) and `packetization_ms` (20). Numeric strings fail the check.
- `sameNonEmptySet` requires each formal `transcoding_evidence` item once.
  The source and target formats, command and version, and input and output
  hashes may appear in any order. The planner leaves the input unchanged.

## Live provider profile, audio input and protocol features for selected D2 cases

For every required D2 selection, [`buildSmokePlan`](./smoke-plan.mjs) checks
the evidence levels plus the full per-case `prerequisites.d2` contract. At
module load, `snapshotD2Prerequisites` freezes each case's formal `profile`,
`audio_input` (`utterance_refs` and `needs_scenario_audio_trigger`) and
`provider_protocol_features` into the private `REQUIRED_CASES` map from the
same `formalCases` load used for approvals and evidence levels.

- `profile` must be the case's own `D2_sip_audio_live_provider` string; the
  evidence level `D2_formal_composition_live_provider` cannot substitute.
- `audio_input` must be a plain own object carrying its own `utterance_refs`
  (dense array matching the formal ordered list element-for-element, so
  reordering, duplicates, sparse holes, inherited slots and cross-case swaps
  are rejected) and its own strict boolean `needs_scenario_audio_trigger`
  matching both the formal snapshot and `utterance_refs.length === 0`.
- `provider_protocol_features` must be a dense own array matching the formal
  set via `sameSet`, which preserves formal empty arrays (`[]`) while
  rejecting missing, inherited, non-array, sparse, extra, cross-case or
  unofficial capability entries.

The check leaves the caller's input, the returned plan and its digest
unchanged. `requireD2Prerequisites` reports `invalid_d2_profile:<case-id>`
and attaches `case_id` to the error. Step 9 calls the same check inside
`requireProviderFaultScopePreserved` so VA-R06 keeps
`invalid_provider_fault_case:provider_api_fault` with `case_id` set to
`VA-R06`. VA-R04 still requires null D2 prerequisites as D1 support. Its
separate API-timeout variant keeps its own live profile check.

## Pending approvals for selected cases

At the same selection point, `buildSmokePlan(caseMap)` checks each D2 case
against the `unverified_approvals.d2` list for its own `case_id`. The planner
freezes these lists from the same private [case map](../case-map/case-map.mjs)
used for the step checks. Editing the input catalog, another case, or a
previous result cannot change the requirements.

Each required key must occur exactly once. Reordering is valid and
`pending_approvals` preserves the supplied order in a separate array for
each selection, including both uses of VA-B01. An empty or mismatched
list raises `missing_approval:<case-id>:d2`. Removing an item never grants
approval. The parent `VOICE-E2E-COMPOSE-001` still needs to verify the
actual approval receipts before execution.

Catalog, receipt and step-specific diagnostics retain priority. For example,
removing `isolated_dispatch_pool` from VA-B01 breaks the step 3 receipt
binding. Step 9 checks VA-R06 against its own D2 list, VA-R04 against its
D1 support requirements and the API-timeout variant against its separate
live execution and dispatch requirements.

## The `run.mjs` entry point

[`run.mjs`](../run.mjs) is the single entry point for the composed voice audio
E2E run. It parses the request, calls [`runHarness`](./run-harness.mjs) and
prints one JSON result on stdout for ordinary diagnostic requests.

**DEV-29 and DEV-30** wire the four factories and [driveCall](./drive-call.mjs) into this
entry. Run the [isolated check](#isolated-wiring) for a free media diagnostic.
A read-only tool call and a separate VA-B01 dialog exercise the native
adapter, API and database. They earn no live credit. Only an absent injected factory still
causes `missing_stage`. There is no command-line override for a factory.

```sh
node tests/e2e/voice-audio/run.mjs \
  --candidate "$CANDIDATE_SHA" --profile media_only_deterministic \
  --control control.json --scope approved-scope.json
```

`--candidate` and `--profile` are the request. The two files come from the
controller and must never be copied from the request:

- `control.json` is the control argument of
  [`preflightHostedPlan`](../ci/hosted-plan.md): `event`, the locked
  `candidateSha` and the measured `checkoutSha`.
- `approved-scope.json` is the frozen `run.scope`
  ([`scopeShape`](../evidence/format.mjs)) that every stage is
  [pinned](./resource-pins.md) to.

### Protected D2 handoff (VOICE-E2E-COMPOSE-001-DEV-53)

F20 uses the [single entry](../run.mjs) in the protected main checkout.
The [workflow](../../../../.github/workflows/voice-audio-e2e.yml) keeps PR
and push runs offline. Manual dispatch defaults to `--d2-preflight`. Only
the opt-in `execute` input requests execution. The existing environment,
explicit named approval, first attempt, protected main and two measured
checkouts still apply. The only public artifact is the preflight summary.
It grants no permission. No protected command accepts a file, URL, module
selector or extra flag. Ordinary LIVE requests remain blocked on all ten steps.

1. `--d2-execute` runs the [protected reader](../ci/d2-sources.mjs) again
   from scratch. The two preflights must agree before passing the private
   `request` and `preflight` snapshots to [executeD2](d2-execution.mjs).
   This includes the original clock, grant, approval history, environment,
   deployment, rates and prior receipts. GitHub supplies the in-progress job
   ID. The private journal must cover every launch from the first dispatch.
   An outstanding reservation blocks execution even below the cumulative
   limit. A bare ledger row with no journal entry can represent a pure
   preflight, a refusal or a job with no steps. It still counts at the
   full ceiling toward US$20. Only the original guard proof and receipt can
   establish zero. The single-run limit remains US$5.
2. The controller conditionally reserves the full approved ceiling, reads back
   the private v1 row, reference and snapshot, and rechecks approval, grant
   and time windows. Only this invocation of [runHarness](run-harness.mjs)
   consumes the in-memory admission. The harness checks the 19 measured
   resource pins through [runLifecycle](lifecycle.mjs). It pins the unchanged
   ten-step smoke plan, runs the non-mutating `sip_basic` gate via
   [driveCall](drive-call.mjs) with zero provider sessions, then runs just
   the priced cases in approved order. A single VA-R03 grant cannot trigger
   booking, dispatch or other smoke cases.
3. The first failure stops the batch. The controller bounds the task by the
   provider envelope, releases acquired stages in reverse order, requests a
   billing stop and cleanup, and records the original verdict separately.
   The workflow uses `exec node` so the step PID handles SIGINT and SIGTERM.
   A lost acknowledgement, failed release or lost process leaves a pending
   hold. The broker must still enforce its own stop deadline.
4. `--d2-finalize` runs in the protected `settle` job after `d2`, including
   failure, timeout and cancellation. It has no launch token. It repeats the
   idempotent stop and cleanup before independently reading the original
   job, publication, private bundle, upload, bill, record, receipt and pin.
   If the journal is unreadable, only the verified original GitHub job can
   supply a fallback cleanup key. No settlement occurs in that path.
5. [verifyD2Settlement](../ci/d2-settlement.md) checks each connection.
   Reduction requires matching acknowledged cases, terminal verdict and
   confirmed cleanup. The journal stores the original call and GitHub job
   conclusions separately. Success requires GitHub success. An acknowledged
   failure, cancellation or timeout exits 1 and can match GitHub failure.
   A GitHub cancellation or timeout must match the same call verdict.
   Settlement of a failed call still exits unsuccessfully.

#### Rechecking late evidence

Each protected read, stop, cleanup and journal request has a 15-second
timeout. After reservation, a non-200 response, timeout or connection loss
allows two retries after one and three seconds. This includes the approval
and grant recheck. Revocation and expiry still stop execution. The controller
never retries reservation creation, launch or a case. Before repeating a
journal update it reads back the generation and contents. A matching update
already stored needs no second write. A different generation cannot be
overwritten. An unconfirmed original execution, including failed cleanup
or an absent verdict after retries, keeps the full hold locked.

During settlement the six private sources share a three-minute limit,
including every archive object. The controller checks available costs for
overruns even when GitHub, teardown or another source is unavailable. If
the original execution was confirmed, missing responses leave the full
reservation under `pending` for a same-run recheck. This also applies to an
unconfirmed commit unless the verified settlement is already stored.
`pending.waiting` preserves observed manifest hashes and the first known
job conclusion. A missing conclusion cannot replace a known one. A bill
with `runSha256: null` needs a matching reissue with the independent
publication digest. The charge details must agree.

After publication, rerun **D2 cleanup and settlement** on the **same
workflow run**. A fresh dispatch cannot close an older hold. The `d2` job
is restricted to attempt 1. On later attempts the recovery controller
checks the current run and its approval history, reads the completed
`/attempts/1` and its jobs, and uses the original job ID, revisions, private
snapshot and reservation. It repeats stop and cleanup, then reads all six
sources again. Recovery has no launch or reservation creation method.
A changed manifest, conflicting evidence, missing original execution
acknowledgement or excess charge keeps the lock. A retained anomaly cannot
be cleared by a rerun. Later reads cannot lower a recorded overrun.

#### Recording reruns in the historical ledger

Keep the original record and independent pin for attempt 1. On attempt 2
or later, omit both rows for a completed `d2` job only when GitHub reports
`skipped` with an empty steps array, or when the start and finish timestamps,
conclusion and complete steps match attempt 1. GitHub can assign a new job
ID to that copy. Registering another row for it would duplicate the charge
and the exact inventory check rejects extra rows.

For any other later `d2` job, register its own ID in the independent pin and
its full reservation in the ledger. Missing or changed times and steps do
not prove a copy. Missing required records block preflight. The first-attempt
rules, US$5 per run and US$20 cumulative limits still apply.

#### Protected service contracts

These bindings describe the external boundary for `VOICE-E2E-CI-001`.
The repository does not provision the services or authorize spending.
Use two main-only environments with separate credentials. The workflow
uses the `VOICE_AUDIO_` prefix for each secret named below. Secrets,
history and billing data stay outside the candidate and the isolated stage
messages.

- `voice-audio-d2` keeps its named reviewer and the [existing eight
  read-only sources](../ci/d2-sources.md). Only an explicit execute request
  binds the journal, broker and launch and stop identities.
- `VOICE-E2E-CI-001` provisions `voice-audio-d2-recovery` with a main-only
  branch policy, no required reviewer and no wait timer. Give it a read-only
  `D2_GITHUB_TOKEN` for run, job, approval and environment checks, the six
  read-only settlement bindings, the broker host, a stop-only token and
  conditional update access to the single journal object. Exclude launch,
  grant, deployment and provider credentials. Verify those hosted settings
  before any paid use. The execution job still requires its own approval.

- `D2_JOURNAL_BUCKET` and `D2_JOURNAL_TOKEN` are dedicated to one private
  `d2-journal.json`. Its initial canonical JSON has `pending` equal to null
  and an empty `settlements` array. Absence is an error. Each replacement
  uses the observed GCS generation and checks the saved bytes. The pending
  entry contains the row and full snapshot. Its two byte maps use URI and
  base64 pairs. Provision it before the first manual dispatch and preserve
  its history. Never reset the object to clear a hold. Only a verified
  commit can replace that entry with the original outcome, job conclusion,
  record, receipt bytes and independent pin in one write. Every positive
  settlement must agree in both directions with the historical records,
  receipts and pins at the generation used for the next reservation.
- `D2_BROKER_HOST` identifies a protected HTTPS broker in us-central1.
  Its `/v1/d2` endpoint must authenticate `D2_LAUNCH_TOKEN` and
  `D2_STOP_TOKEN` separately outside the candidate. Enforce one task,
  no replay or retries, an independent hard deadline and automatic teardown
  even if GitHub cannot schedule recovery. The launch body contains the
  projected plan (run, attempt, job, candidate, ordered cases, smoke digest,
  pins), action and applicable stage or case ID. Each response must include
  `ok` and the original `requestSha256`. The four stages use `acquire`,
  `observe` (returns measured `resources`) and `release`. The `readonly`
  response must confirm `nonMutating` and zero `providerSessions`. A `case`
  returns its `conclusion`. The stop identity permits only `stop` and
  `cleanup` keyed by run, attempt, original job and both revisions. Return
  that key with `billingStopped` or `cleanupConclusion`. Use canonical
  manifest bytes and private, no-store responses.
- For each settlement role, `D2_<ROLE>_BUCKET` and `D2_<ROLE>_TOKEN` give
  independent read access to `runs/<run>/1/<job>/<role>.json` (lowercase).
  PUBLICATION holds upload control, ARCHIVE holds source, upload and the
  controlled references array, BILLING holds the cost reference, RECORDS
  holds the proposed v1 row and PINS holds the independent pin. Read raw
  bundle objects, bills and settlement receipts from `sha256/<digest>` in
  ARCHIVE, BILLING and RECEIPTS respectively. Preserve the private originals
  and publish only the verified journal entries into history.

#### Reproduction and review

Run the following from the repository root with Node 22.23.2.

```sh
v=tests/e2e/voice-audio
TMPDIR=/tmp timeout -k 10s 600s node --test --test-concurrency=2 \
  "$v"/compose/*.test.mjs "$v"/ci/d2-*.test.mjs "$v"/ci/hosted-plan.test.mjs \
  "$v"/ci/upload-*.test.mjs "$v"/provider/preflight.test.mjs "$v"/evidence/evidence.test.mjs
timeout 410s python3 -B -m unittest -v tools.ci.test_voice_audio_pr_checks
```

[CLI regressions](d2-execution.test.mjs) replace HTTPS and the clock in
fresh processes. The synthetic services and v2 audio exercise the actual
controller, journal, harness and settlement verifier, including a SIGKILL.
The deployed broker, IAM, hosted approval and same-call provider audio
remain unverified. Keep `MISSING_MODULES: COMPOSE` and zero live credit.
The parent `VOICE-E2E-COMPOSE-001` retains the same-build SIP, booking,
dispatch and return-audio acceptance.

Evidence stays in the **main workspace** at
`/home/lupin/workspace/drts-fleet-platform/.local/VOICE-E2E-COMPOSE-001-DEV-53/`.
The first review and reproductions are under
`13ad96f2253519bd50a845215eb860aa68be534d/review-claude/` and the adjacent
`rework-codex2/` directory. The second review is under
`a06782bda93189967b31e5a763714e8049f0a305/review-claude/`. Compare its
adjacent `rework-codex2/before.log` with `<SHA>/retry-probes.log` for
transport failures and rerun spending. Resolve `<SHA>` to the full PR head.

| Trigger on the development VM                                                       | Evidence                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| At `a28af71d997d2e85cc78b758b4b62e0e015d0c73` the workflow stopped after preflight. | `<SHA>/entrypoints.log` compares the original paths with the two protected commands and the settlement caller.                                                                                                 |
| A pure preflight, refusal or job with no steps blocked every subsequent execution.  | `rework-codex2/body.log` and `body3.log` show A1, A3 and A6. `<SHA>/probes.log` repeats those cases. `<SHA>/focus.log` covers journal disagreement and the cumulative cap.                                     |
| Late evidence locked a reservation permanently.                                     | The B probes in the same logs compare the two reads. `<SHA>/focus.log` covers all six roles, partial archives, a provisional bill, same-run rechecks, changed evidence and excess charges.                     |
| Cancellation reached only the shell and recovery needed a second approval.          | `review-claude/sig.out` and `rework-codex2/signal-before.log` record the old behavior. `<SHA>/focus.log` includes both signals to the actual step PID, SIGKILL recovery and the recovery environment contract. |
| A cancelled or timed-out call could never settle against a failed job.              | D probes in `rework-codex2/body.log` and `<SHA>/probes.log` compare settlement counts. `<SHA>/focus.log` also covers mismatched successes and failures.                                                        |
| Same-version regression and review                                                  | `<SHA>/evidence.md` records commands, denominators, receipt verification and limits. Independent review, required CI and dev merge follow the candidate lifecycle.                                             |

### Order of a diagnostic run

1. Select the ten steps with `loadSmokePlan()` and check the request with
   `preflightHostedPlan`. Refuse any live run, a candidate mismatch, a missing
   stage or an invalid stage. Nothing has been acquired at this point.
2. Acquire `api_db`, `asterisk`, `worker` and `provider` in that order. Each is a
   `createPinnedResourceStage` run by `runLifecycle`. It compares every field that
   is [due](./resource-pins.md#when-each-field-is-due) by then, so `provider`
   compares all 19 before the first call.
3. Call the driver once per smoke step, in plan order. The first failure stops
   the run. A `blocked` or `not_run` step does not.
4. On the isolated zero-cost positive run, verify [event-driven caller audio](./scenario-triggers.md) in the remaining time. H11 uses three separate inbound SIP calls to check takeover, callback replacement and rollback on failed queue withdrawal. Read `receipt.json` → `scenarioTriggers.races` for the final owner, callback count, seat audio and recording manifest per call. No callback is dialed. These diagnostics keep all ten verdicts and earn zero live passes.
5. Release in reverse order in `finally`, then return the result.

`preflightHostedPlan` always returns `liveAuthorized: false`, so its `ok` is no
approval. `runHarness` refuses `D2_sip_audio_live_provider`, and also a scope
that names live evidence or a live provider under an offline profile. The parent
card replaces that refusal with the real authorization check.

### Stage factories

`stageFactories` has exactly one synchronous function per stage ID. A factory
only describes its stage. It must not start anything, because all four run
before the first acquisition.

| Part                              | Contract                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Factory input                     | `{ runId, candidateSha, profile, approvedScope }`. The scope is a private copy.                                                                                                                                                                                                                            |
| Factory output                    | `{ timeoutMs, acquireResource, observeResources, releaseResource }`. `timeoutMs` is a positive integer covering both acquisition and readback.                                                                                                                                                             |
| `acquireResource(ctx)`            | Returns the resource. `ctx` has `cancelled()`, `now()` and `resources`, a `Map` of the stages already acquired. If it rejects, it must first undo its own partial work, because there is no resource to release.                                                                                           |
| `observeResources(resource, ctx)` | Returns the pinned fields that can be read by now, from what is running and never copied from `approvedScope`. Leave out what cannot be read yet. A field that is due and absent, or that differs, stops the run. [`resource-readback.mjs`](./resource-readback.md) supplies this function for each stage. |
| `releaseResource(resource, info)` | Called at most once per acquired resource, and must verify its own teardown. `info.lateArrival` is true when acquisition finished after its deadline or a cancellation. After `releaseMs` it counts as `release_failed` and cleanup moves on.                                                              |

`runLifecycle` never abandons a pending acquisition, so `acquireResource` must
bound its own waits and watch `ctx.cancelled()`. If it never settles, the run
cannot report. The process then exits with code 1 and no JSON once nothing else
keeps it alive.

| Stage      | Existing part to wrap                                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `api_db`   | [`withVoiceAudioDatabase`](../api-db/postgres-run.ts). It takes a callback, so acquisition resolves inside that callback, and release ends the callback and awaits the outer promise. Stop the API before that.          |
| `asterisk` | [`startRuntime` / `stopRuntime`](../asterisk/runtime.mjs), which already check the build and pre-start readiness. Both resolve with a `status` on failure, so the factory must reject unless it is `ready` or `stopped`. |
| `worker`   | [`createWorkerStageFactory`](./worker-stage.mjs) runs the production Worker `main()`. See [The `worker` stage](#the-worker-stage).                                                                                       |
| `provider` | The provider session, with [`checkPreflightAndWorkerProfile`](../provider/worker-profile.ts) once live runs are authorized.                                                                                              |

### The `worker` stage

[`createWorkerStageFactory`](./worker-stage.mjs) starts one Worker process, waits
until it can take calls and stops it. The injected functions only do the I/O.
The stage owns the deadlines, the signals and the verdict.

```js
import { spawn } from "node:child_process";
import { createWorkerStageFactory } from "./worker-stage.mjs";

const worker = createWorkerStageFactory({
  stasisApp: "media-spike",
  ariUsername: "media-spike",
  // Only what the Worker needs. `process.env` itself is refused.
  env: {
    PATH: process.env.PATH,
    VOICE_MEDIA_PORT: "18091",
    VOICE_PBX_CARRIER_ENDPOINT_NAME: "spike-endpoint",
    VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
  },
  secrets: () => ({ ariPassword, internalKey }),
  startWorker: ({ entry, cwd, env }) =>
    spawn(process.execPath, [entry], { cwd, env, stdio: "ignore" }),
  probeReady, // ({ api, ari, stasisApp, child, signal }) => { ariSubscribed, stasisApplication }
  observeResources, // createResourceReadback(readers).worker
});
```

| Option             | Contract                                                                                                                                                                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env`              | Plain object, or a function that returns one. Without the two `VOICE_PBX_*` values above the Worker never connects to ARI. Variables the stage sets itself are refused (`reserved_env_key`).                                                                                                       |
| `secrets`          | Synchronous. The ARI password and the internal key go into the Worker's environment and nowhere else.                                                                                                                                                                                              |
| `startWorker`      | Returns the `ChildProcess`. It must run `entry`, the built `apps/voice-media-worker/dist/server.js`, or a wrapper that calls the same `main()`, such as [`worker-entry.mjs`](../asterisk/isolated/worker-entry.mjs) with its provider double. If it returns a promise, it must limit its own wait. |
| `probeReady`       | Called every 50 ms until `ariSubscribed` is `true` and `stasisApplication` equals `stasisApp`. For example, read `pbx.ariConnected` from the Worker's `/status` and the name from ARI's `/applications/{app}`. An error means "not yet". A hanging probe is not repeated, so limit each request.   |
| `stopWorker`       | Optional `(child, { signal, lateArrival })`. Sends that one signal. The default is `child.kill(signal)`.                                                                                                                                                                                           |
| `observeResources` | As in the table above. The result is passed on unchanged, so a missing field stays missing. It must finish within `timeoutMs`.                                                                                                                                                                     |

**Endpoints.** The API is `ctx.resources.get("api_db").api.baseUrl`, so
`startApi` must return a handle with `baseUrl`, including the `/api` prefix. The
Worker's token audience is that URL's origin. ARI is
`ctx.resources.get("asterisk").ari`. A missing endpoint, or one with
credentials, a query or a fragment, stops the run before a process exists.

**Resource.** `{ pid, stasisApp, api: { baseUrl }, ari, waitedMs, isRunning() }`,
frozen. The `provider` stage and the call driver get it from
`ctx.resources.get("worker")` and `resources.get("worker")`. It holds neither
the process handle nor the environment.

| Time limit            |  Default | Reason                                                                                                                               |
| --------------------- | -------: | ------------------------------------------------------------------------------------------------------------------------------------ |
| `timeoutMs`           | `25_000` | See [Time limits](#time-limits).                                                                                                     |
| `readyTimeoutMs`      | `20_000` | 80% of `timeoutMs`, which leaves time for the readback. It equals the ARI wait in `asterisk/isolated/run.mjs`.                       |
| `drainTimeoutSeconds` |     `15` | The Worker's own default, set explicitly. `handleShutdown` in `server.ts` drains for up to this long after `SIGTERM` and then exits. |
| `stopGraceMs`         | `20_000` | Must exceed the drain, or a Worker that shuts down correctly would be killed. The factory refuses other values.                      |
| `killGraceMs`         |  `2_000` | Wait for the exit after `SIGKILL`. Stopping takes at most 22 s, below the `releaseMs` of 35 s in `run.mjs`.                          |

Release succeeds only if the Worker was still running, got `SIGTERM` and exited
with code 0. The Worker also exits with 0 when its own drain ran out of time, so
that shows only in its log. Every error is a `WorkerStageError` with a fixed code
and reason:

| Code                      | Reasons                                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `worker_endpoint_failed`  | `api_endpoint_missing`, `api_endpoint_invalid`, `ari_endpoint_missing`, `ari_endpoint_invalid`                                           |
| `worker_env_failed`       | `env_failed`, `invalid_env`, `reserved_env_key`                                                                                          |
| `worker_secrets_failed`   | `secrets_failed`, `invalid_secrets`                                                                                                      |
| `worker_start_failed`     | `start_threw`, `invalid_handle`, `spawn_failed`, `exited_during_startup`, `ready_timeout`, `ready_probe_failed`. The process is gone.    |
| `worker_cancelled`        | `cancelled`. The process is gone.                                                                                                        |
| `worker_cleanup_failed`   | `cleanup_unconfirmed`: startup failed, and the process did not end after `SIGKILL` either.                                               |
| `worker_readback_failed`  | `readback_failed`, `no_observation`, `readback_exited`, `readback_cancelled`, `readback_expired`                                         |
| `worker_stop_failed`      | `stop_unconfirmed`, `forced_kill`, `exited_before_release`, `signal_exit`, `nonzero_exit`. The harness reports each as `release_failed`. |
| `worker_unknown_resource` | `unknown_resource`                                                                                                                       |

### Isolated wiring

[`isolated-wiring.mjs`](./isolated-wiring.mjs) starts the three processes and
binds a run-local provider socket. The Worker container calls the image's
`main()` with [isolatedTransport](./provider-stage.mjs). The synthetic issuer
serves only the Worker identity and signing keys, as in the Asterisk check.
The API still verifies the token, audience, principal, route and permissions.
The ARI relay copies the Worker's event stream. It creates no channels and
supplies no ARI responses.

| Stage      | Container                                                                                                                          | Ready when                                                                               | Stopped by                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `api_db`   | The candidate's API image. The database is one of [`postgres-run.ts`](../api-db/postgres-run.ts), migrated and seeded for this run | `/api/health` answers                                                                    | `SIGTERM`, after 10 s removal. The API must exit with 0 or 143. Then `DROP DATABASE` |
| `asterisk` | The 45-module package, unpacked for this run from bytes that `verify_pbx.py` has checked                                           | The checks of [`asterisk-driver.mjs`](../asterisk/asterisk-driver.mjs), by `docker exec` | `SIGTERM`, after 5 s removal. Then its directory is deleted                          |
| `worker`   | The candidate's Worker image with the deterministic transport                                                                      | `/status` reports the ARI connection, and ARI knows the application                      | As in [The `worker` stage](#the-worker-stage)                                        |

The last stage starts the selected PJSUA2 caller with its synthetic WAV.
Session setup and PCMU packets are needed to read the last seven pins. Until
the comparison finishes the peer buffers input and cannot request a tool.
A mismatch, cancellation or deadline disposes the dialog, capture, peer and
issuer before the Worker, PBX and database. A normal diagnostic requires a
captured answer, two-way RTP, reply heard by the caller, a successful knowledge query,
a DB session tied to the same Stasis channel and zero booking effects after hangup.
Private logs hold the synthetic PCAP and WAV tracks. Keep them off GitHub.

A container counts as ended only when Docker no longer lists it. If its client ends
first, it is removed and reported as killed.

A run can be cancelled while Docker is still creating a container. `docker rm --force`
succeeds then and removes nothing, so it is repeated until `docker run` has ended.
`run.mjs` exits once it has reported, which ends these attempts too. A stage that fails
to start therefore reports only after its container is gone, or after another 60 s with
the code `<stage>_container_not_removed`. A release that fails with the container still
there has the same code. After that code, look for the container named like its log file
in `VOICE_COMPOSE_LOGS`. The harness has two more reports that leave this open:
`release_deadline_elapsed`, and `releaseStatus: release_failed` of a stage that was
refused for its readback. Codes such as `cancel_timeout` and `cleanup_unconfirmed` say
that a stage's own limit was too short. The container was removed after it.

The three product containers run without capabilities, with a read-only root and as the calling user.
Secrets are made for each run and go into a container's environment by name, so no
command line holds one. Output goes to private files in the log directory.

Settings come from the environment and are read when `api_db` starts. A missing or
unsuitable one stops the run there with `api_db_env_failed`.

| Variable                                              | Value                                                                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `VOICE_COMPOSE_API_IMAGE`, `…_WORKER_IMAGE`           | `127.0.0.1:<port>/<name>@sha256:<digest>`. Any other registry, or a tag, is refused                                            |
| `VOICE_COMPOSE_PBX_IMAGE`                             | An image with the PBX's system libraries                                                                                       |
| `VOICE_COMPOSE_PBX_PACKAGE`                           | The package of [`build-pbx.sh`](../asterisk/isolated/build-pbx.sh)                                                             |
| `VOICE_COMPOSE_NETWORK`                               | `container:<ID>` of the container that runs `run.mjs`. Nothing else is accepted, because the Worker listens on every interface |
| `VOICE_COMPOSE_WORK`                                  | An empty directory. Its path is part of `configSha256`, so use the same one in every run                                       |
| `VOICE_COMPOSE_WORK_SOURCE`                           | The same directory as the Docker host sees it. Defaults to `VOICE_COMPOSE_WORK`                                                |
| `VOICE_COMPOSE_LOGS`                                  | An existing private directory                                                                                                  |
| `VOICE_AUDIO_HOSTED_PG`, `VOICE_AUDIO_PG_CONTROL_URL` | As `postgres-run.ts` requires                                                                                                  |

The working directory must be the root of the checkout. `postgres-run.ts` is loaded
through the `tsx` of `apps/api` only when the database is needed, so a refused request
needs neither an install nor a build of the workspace packages. The wiring sets
`TSX_TSCONFIG_PATH` itself, to
[`asterisk/isolated/tsconfig.json`](../asterisk/isolated/tsconfig.json). With the one of
`apps/api` the workspace packages load without values and the seed fails.

[`run-isolated.sh`](./run-isolated.sh) prepares all of this for a committed candidate
and calls [`isolated-check.mjs`](./isolated-check.mjs). It is a check of the wiring and
not a second entry point:

```sh
tests/e2e/voice-audio/compose/run-isolated.sh \
  NEW_EVIDENCE_DIRECTORY PBX_PACKAGE BUILD_DIRECTORY [BUILDX_BUILDER]
```

It builds both images from a private clone of the commit, labels them, pushes them to a
registry that listens on `127.0.0.1` only and removes everything again. The run itself
happens in a container without a network. It needs Docker with `buildx`, 26 GiB of free
disk and about a quarter of an hour. `receipt.json` holds the times, the commit, every field and
what was left behind. `VOICE_COMPOSE_RUNNER_ID` can select an existing
Asterisk tools image by its full local image ID. The script mounts the checkout's
identity and transport modules read-only via `VOICE_COMPOSE_SOURCE`. Only the
runner has `NET_RAW` for tcpdump inside the private network.

1. The lifecycle acquires all four resources, records the 19 actual fields,
   and hangs up without releasing any caller input to the deterministic peer.
   Every repeated observation must match. Only then is `freeze.json` written.
2. The real CLI uses those measurements in a fresh database. Its resource
   comparison must match all fields. The driver checks the call, then reports
   the ten obligations in plan order. `media.json` records the call hashes,
   RTP counters, tool projections and database effects.
3. The check requires zero live credit, a blocked CLI result (exit 2), the
   first three steps passed in order, seven `live_not_authorized` results,
   the same verified booking and dispatch receipt, a separate truncated-return
   failure, an independent spoken refusal and an unchanged inventory.
   Its own exit 0 covers this diagnostic.
   Missing proof, pending dispatch or a cleanup error fails the check.

#### Concurrent local bookings (DEV-39)

Set `VOICE_COMPOSE_LOCAL_CONCURRENT=1` on the same `run-isolated.sh` command
to request two additional batches after the controls and private archive.
The default is off. The Worker transport must identify each admitted session,
and the caller and capture readers must support three loopback SIP/RTP pairs
and raw caller lifecycle timestamps. Each extra extension uses its own SIP/RTP
pair (15062/16002 and 15063/16006). Slot zero retains 15061/16000. Each
capture must match its preassigned pair. The private switch routes both
the main session and its readback child by the API admission. Missing
events, unknown admissions and mixed captures fail the batch. The optional
two additional CLI runs each add 600 seconds to the outer timeout for
migration and execution. Individual stage and call limits stay the same.

The controller freezes the same measured inputs for both runs, changing only
the namespace. It prepares separate migrated databases and driver positions
before releasing all callers together on one PBX and Worker per batch.
The first batch requests one booking and one refusal. The second requests
one refusal and two bookings. Both use the original `run.mjs` and ten smoke
steps. Each line needs the full readback, UA speech end, server acknowledgement
and database `awaiting_answer` within 17.5 seconds. A partial marker count in
a failure log is diagnostic only.

If a control fails at business session startup, readback timeout or the
confirmed reply's speech window, the same entry can reproduce the failure
under load after the controls have released all stages. This
requires matching resource pins, the expected truncated-return result,
clean inventories and no live access. The control failure remains in the
receipt, the concurrent check stays false and the script exits nonzero
even if both additional batches succeed.

Read `receipt.json` and the private `batch-2` and `batch-3` JSON files together.
The common interval runs from the latest SIP answer to the earliest hangup
on the same monotonic clock. It must be positive. Every line needs its own
recording and a matching database readback after hangup. Each confirmed
line must dispatch once and each refusal must leave all seven counters at
zero. A residual resource or a missing batch fails the check. N=2 is a local
test value. Neither batch establishes production capacity or earns live credit.

#### Boundary with C04 and hosted D2

Step 1 uses the deterministic peer in
[`asterisk/isolated/provider-double.mjs`](../asterisk/isolated/provider-double.mjs)
with a read-only `search_service_knowledge` request. A separate invocation
withholds only the peer's output audio. It must fail at `sip_basic` with
`return_truncated` after observing provider bytes, zero reply markers and
clean hangup. Each invocation has its own namespace.

#### Spoken refusal control

After the truncated-return check releases its resources, the isolated check
invokes [run.mjs](../run.mjs) again with the same candidate and measured
inputs, a fresh namespace and a new database. Only this child gets
`VOICE_COMPOSE_REJECTION_DIAGNOSTIC=1`. The normal ten steps keep their
order. Step 1 must pass. Steps 2 and 3 must block with `booking_rejected`
and `missing_booking_receipt`. Steps 4–10 remain `live_not_authorized`.
The refusal verifies only the refusal turn of VA-C12. It earns no case
completion or live credit.

The UA uses a new SIP Call-ID, consents to recording and plays VA-B01's
request. Before playing VA-C12's synthetic `utt_c12_01`, the driver checks
the complete ordered readback in the caller's RTP, the playback acknowledgment
and the pending proposal. The [peer](../faults/isolated/provider-peer.mjs)
can recognize both answers. Silence and unclear speech fail the control.
The Worker supplies a confirmation utterance only for an affirmative answer.
[The refusal check](./rejection-call.mjs) matches the recognized turn, tool
call and result, API decision and persisted source references to the same
session, proposal and invalidated confirmation.

In the refusal run's private `logs/call-<runId>/`, check `booking.json`
at `before`, `afterAnswer` and `effects` (after carrier closure), then
`dispatch.json` at `rejected.effects`. Orders, dispatch jobs, assignments,
driver tasks, dispatch requests, creation receipts and consumed confirmations
must each be zero on every read. The check compares hashed call, session,
provider, database, proposal, confirmation and capture identifiers against
the positive run. A booking announcement, a reused receipt or an incomplete
release fails the check. See `receipt.json` for `checks.rejection`, the
CLI report under `rejection` and any `refusalFailure`. Keep the PCAP and
WAV files private.

#### DEV-38 dispatch isolation for UV-EXEC-028 and VOICE-E2E-COMPOSE-001

The same isolated command also checks [§10.6](../../../../docs/04-uat/unattended-voice-live-telephony-evidence.md#106-缺件).
After measurement, [the pair owner](./dispatch-isolation.mjs) seeds two
fresh databases and uses the [existing verifier](../api-db/dispatch-isolation.md)
to freeze each scope, driver, vehicle and SIP Call-ID before dialing. The
private files stay outside the evidence directory. Each child receives only
its own binding. The synthetic extension is stable for the revision so the
cold dialplan and seed measurements still match.

Step 1 keeps its own database. Once its carrier has left and the PBX is
empty, the Worker observer switches to a second instance of the same API
image on loopback. Before INVITE, the stationary driver reports its position
once through the registry repository. The normal radius and freshness
checks apply. No session is removed to make a database appear empty.

After both CLI runs have stopped their APIs, the owner verifies the matching
carrier, session, closed CRM record, end time, close flag and durable order
link. The verifier scans all four business tables and all three registries.
Only after those reads does the owner release the files and databases.
Check `receipt.json` for `checks.dispatchIsolation`, the two `isolation`
entries, the unchanged inventory and the original ten steps. Each entry
includes pre-call and post-call digests, DB times and seven effect counts.

| Post-call control | Consent outside scope / driver / vehicle | Refusal outside scope / driver / vehicle | Other scopes / drivers / vehicles on either call |
| ----------------- | ---------------------------------------- | ---------------------------------------- | ------------------------------------------------ |
| own               | 0 / 0 / 0                                | 0 / 0 / 0                                | 0 / 0 / 0                                        |
| swapScope         | 4 / 0 / 0                                | 0 / 0 / 0                                | 1 / 0 / 0                                        |
| swapDriver        | 0 / 2 / 0                                | 0 / 0 / 0                                | 0 / 1 / 0                                        |
| swapVehicle       | 0 / 0 / 2                                | 0 / 0 / 0                                | 0 / 0 / 1                                        |
| swapAll           | 4 / 2 / 2                                | 0 / 0 / 0                                | 1 / 1 / 1                                        |

Every control must retain one order, job, assignment and driver task on
consent and zero on refusal. The private diagnostic contributes internal
evidence only. The deterministic marker proves transport, and the refusal
cannot earn dispatch credit. Hosted and PSTN obligations remain open.

#### Positive booking

The VA-B01 call uses the staged Asterisk and the Worker image's `main()`.
Only identity, the native provider socket, geocoding, object storage and
notification delivery use isolated substitutes. The diagnostic issues no
booking, recording or dispatch commands on behalf of the Worker. It reuses
the C04 database verifier and versioned bucket. C04's simulated bridge and
recorder cannot supply the recording for this call. The original
`VOICE-E2E-COMPOSE-001` retains the live run and hosted receipts. The
protected controller defaults to `run.mjs --d2-preflight`.

#### DEV-37 same-call playback and private replay

Use the existing `run-isolated.sh` command above with a new private evidence
directory. The same `run.mjs` invocation drives VA-B01 steps 2 and 3. Step 1,
the truncated return and the C12 refusal each have their own dialog. None
can supply a missing part of the positive call.

- [The caller](./booking-caller.md) checks the proposal, fare, session,
  Worker request and API playback acknowledgement before playing the
  approved answer. The isolated peer sends markers. Match the entire
  readback on the negotiated RTP leg, including actual silence on both
  sides for UA frames that span a packet boundary. Wait for the matching
  UA speech end. A second, missing or interrupted playback stops the call.
- [The return check](./booking-return.md) uses `inspectWindow` and DEV-33's
  `judgeMedia` on that same capture. Require the actual caller clips,
  ordered PCMU, one complete reply after the API response, the corresponding
  UA WAV, no RTP after BYE, paired recording and one linked dispatch.
  A matching marker proves transport only. The receipt keeps the missing
  native observations and independent recognition under `returnProof`.
- The approved inputs here are `utt_b01_01`, `utt_b01_02` and, on the
  refusal call, `utt_c12_01`. Check `booking.json` for `uncovered`.
  The original corpus lacks pickup, dropoff, route, entrance, party, timing,
  contact, needs, affirm, repeat, pardon, correct and unclear responses.
  An unsupported question must stop the call.

After all controls and cleanup pass, `receipt.json` pins the private
`diagnostic/` run and report. The directory contains the source WAV and
PCMU, observed markers, capture, both reconstructed RTP tracks, both
received WAVs, paired PCM tracks, PBX build manifest, VM execution record,
booking and dispatch. Replay locally from the repository root. Keep the
directory, raw logs and report on the development VM.

```sh
(cd "$evidence" && sha256sum --quiet -c SHA256SUMS && test ! -s left-behind.txt)
set -o pipefail
timeout 30s node tests/unit/voice-audio-report/run-report.mjs "$evidence/diagnostic" |
  cmp - "$evidence/diagnostic/report.json"
```

The 86-case report must keep VA-B01 blocked at `DIALOGUE_SEMANTICS`,
`liveAuthorized=false` and `livePasses=0`. The original COMPOSE delivery
still needs hosted execution, an authorized native runtime and budget,
independent recognition, the seven same-call originals and separate
controller, collector and reviewer attestations for the
[signed DEV-36 archive](./booking-archive.md). The local snapshot cannot
authorize that publication, D2 or D3. Preflight still cannot dial.

#### DEV-30 VA-B01 on the isolated stack

The [caller](./drive-call.mjs) uses the original VA-B01 request and answer.
The two PCMU notices are synthetic one-second markers, 520 Hz and 740 Hz.
They exercise real playout, consent and recording. They provide no evidence
of spoken content, model comprehension, production Geo or live D2/D3.

1. [Isolated wiring](./isolated-wiring.mjs) creates a recording policy for
   the booking line on `spike-endpoint` and leaves the read-only caller on
   its own line. The API runs its background jobs and simulates delivery.
   Only this API and Worker share the per-run media key. Only the Worker
   gets the approved notice assets and the versioned in-memory S3 bucket
   on loopback port 18096. The endpoint stays in `configSha256`.
2. After answer, bridge and two-way PCMU checks, the UA uses the paired
   clock and [completeDtmf](./booking-consent.mjs) checks the full first
   WAV, the PBX playback clock and the committed notice. The UA sends
   one 160 ms digit 1. Verify its receipt, the same carrier's
   `ChannelDtmfReceived`, the RFC 4733 packets and the second full WAV.
   Neither notice counts as a booking reply. Gaps, replay, early or
   unrelated digits and RTP after BYE invalidate the evidence.
3. The API observer checks the disclosure response against an independent
   read of the session, carrier, policy and three ordered PostgreSQL events
   before forwarding the response. Only a new [dialogue socket](./provider-stage.mjs)
   after that commit can handle booking. The isolated geocoder requires
   the complete pickup number and park phase, then resolves the selected
   point again by ID. The Worker must complete the readback before the UA
   answers. Capture the presentation, consumed confirmation, order,
   command and work before hanging up.
4. After BYE, require an ended carrier, empty PBX and closure on that leg.
   Within eight seconds the recording must be finalized and bound to the
   order. Read the stored manifest and both PCM tracks at their exact
   versions through the Worker's readers. Check the journal, coverage,
   common clock and the exact second notice at the committed offset.
   `booking.json` keeps hashes and counters. The PCAP cannot replace
   missing recording objects.
5. Step 3 reads back the same receipt and work within 38 seconds. A pending
   or leased job may appear before the offer transaction. Keep its identity
   while waiting. Require one completed request, one job, one linked
   assignment and one driver task. Check the same recording again and
   compare `dispatch.json` with `booking.json`. No second order or receipt
   may appear. See [diagnostic assertions](./isolated-check.mjs).

The first development VM run on 2026-12-28 at
`04d6fb480d3cb2a6be810d7483c98b05d30f7dc0` used Asterisk 22.12.0.
The PBX received the digit 861 ms after the first notice. The recording
covered 26,440 ms. Step 2 observed one order and a pending dispatch.
Step 3 observed completion with one job, one assignment and one driver
task. Steps 1–3 passed. Steps 4–10 returned `live_not_authorized` and
`livePasses` stayed zero. The control failed at `return_truncated`.
All four stages released in both runs. The private receipt's SHA-256 was
`501bcf55acdad2c46c7f3a98b5d35b05e672da499849c16e1ce878ef80f4c5fb`.

For a repeat on the development VM, run the command above twice on a clean
commit with different private evidence directories and the same build
checkout. Verify each `SHA256SUMS` and empty `left-behind.txt`. Retain
failed attempts too. The task handoff records candidate SHA, environment,
checks, first failures and hashes for each attempt. The offline regressions
also cover missing notices, replay, crossed legs, incorrect addresses,
missing or corrupted recording versions, pending work and duplicate offers.

```sh
timeout 180s pnpm --filter '@drts/api^...' run build
timeout 300s node --test --test-concurrency=2 tests/e2e/voice-audio/compose/*.test.mjs tests/e2e/voice-audio/faults/isolated/isolated.test.mjs
```

#### DEV-32 read-only evidence for step 1

The DEV-29 diagnostic checked two socket events and the peer's `ok` count.
The isolated peer actually asks for `request_handoff`. Only the deterministic
adapter in [provider-stage.mjs](./provider-stage.mjs) converts that request
to `search_service_knowledge`. The receipt records both names with
`selection: "deterministic_peer_rewrite"` and `modelSelected: false`.
This proves no model choice, answer quality, transfer or live smoke credit.

After hanging up and before the separate VA-B01 call,
[`openCall.diagnose`](./drive-call.mjs) requires all of the following.

- The SIP Call-ID identifies the Stasis caller and bridge. C04's `readSlot`
  binds that channel to one scoped voice session and CRM call before and
  after BYE. The API observer's PBX admission must match this channel and
  session. The inbound leg must end without a queued handoff, confirmation
  or order. All seven database counters must be zero before releasing caller
  input and after teardown.
- [The read-only check](./readonly-observation.mjs) feeds the existing v2
  collector from the same GAP3 projection that acknowledged the baseline
  instructions and tool catalogue. Exactly one call and one result must
  share that socket, call ID and response. The OpenAI projection hashes
  the connection and response together. The API observer hashes the response
  alone. The check recomputes each from the trusted response ID.
- One request and one successful `tool_execution` from
  [the API observer](../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs)
  must fall between those frames. The candidate SHA, URL session, trusted
  context, query arguments, execution reference and actual result tool must
  agree. The bytes in `function_call_output.output` must hash to the same
  value as the Worker's JSON serialization of the complete API result.
  Failed attempts, duplicates and unmatched results invalidate the diagnostic.

In each private `media.json`, compare `events` with `observation`, its
`admission` and `api` records, and compare `before` with `effects`. Only
digests of identifiers and results leave the join. The original run-scoped
SIP hashes remain unchanged. The truncated-return control needs the same
tool evidence and still fails at `return_truncated`.
[Offline tests](./readonly-observation.test.mjs) drive the local socket and
use a loopback HTTP fixture. Run `run-isolated.sh` as above to exercise the
actual Worker, API and migrated database. Steps 2–10 and the live requirements
keep their own checks.

#### DEV-29 integration and remaining observations

The following observations describe the DEV-29 baseline. For the current
diagnostic see [DEV-30](#dev-30-va-b01-on-the-isolated-stack).

The base was `6eae77dbf30dc80c0603e4749bed21f33a2cb91e`. A valid request
then stopped at `missing_stage` for the provider. The four factories and
`driveCall` now share a single run handle. The isolated profile exercises step 1. For steps 2 and 3 the driver uses the existing
[scenario caller](../scenario/ua-caller.mjs), [FAULT scripted peer](../faults/isolated/provider-peer.mjs),
[synthetic geocoder](../faults/isolated/api-preload.mjs), API observer and the run’s DB using
[`bookingReadback`](./drive-call.mjs) and the
[C04 store](../provider/full-booking/database.ts). Missing playback and
missing receipts block those steps. Unexpected effects fail the run.
Steps 4–10 still need the live cases and receipts selected by the smoke plan.
The separate RTP controls can diagnose barge-in and loss independently.

The booking checks in [drive-call.test.mjs](./drive-call.test.mjs) supply
synthetic boundary rows. In the isolated run the caller plays the original
VA-B01 request and answer from the validated corpus. The peer recognizes
the clips by their audio and drives the native tool loop. Its audible
readback marker proves playout timing only. It cannot prove spoken semantics.
The API still verifies the Google identity and serves the actual tool results.

- Deliver paired native tool events from this call. On the authoritative
  playback completion and before playing the answer, call `beforeAnswer`
  with the Stasis channel and armed confirmation. This reads the actual
  proposal, playback generation and input epoch before any decision.
  The epoch cannot regress. It can stay the same for speech. Check the
  Worker’s echo-filtered utterance against the original caller leg, source
  reference, provider response and call, playback generation and sequence.
  After BYE require the corresponding inbound leg to have ended and the ARI
  channel and bridge inventories to be empty. The API closes the session
  with the leg, also without handoff or recording, and refuses a late handoff.
- Bind the subsequent caller frames and the API's accepted decision to
  that playback. Before BYE, `booking` pins the original presentation,
  command, order, dispatch work and any existing job. A refusal requires
  `invalidated` and `reject`, plus zero effects across all seven counters.
  The driver checks those counters again after hangup.
- After BYE, `afterHangup` allows up to eight seconds for the recorder
  closure. It reads the original inbound carrier and the Worker's recording
  journal. The closure must match the session, call, brand, recording and
  leg. Its actual `endedAt` and `endMs` supply C04's `recorderClose`.
  The hangup closes the session but does not finalize the recording. A missing
  closure blocks the booking step. `booking.json` contains the receipt hashes.
- Step 3 has its own cancellation signal and allows up to 38 seconds for
  recording finalization and the same dispatch work to complete. A job
  may first appear after BYE. `offered` verifies the job, assignment and
  driver task on that order. `dispatch.json` records the final settlement
  and any verified offer. The previous diagnostic also accepted
  a blocked pending request with no job. DEV-30 requires the verified
  offer and enables consent on the staged booking line.
  Do not issue dispatch directly or substitute a recording from a different call.
  `apps/api/src/modules/voice-booking/voice-command-runner.service.ts` gates
  the offer on recording compliance.
- The [spoken refusal control](#spoken-refusal-control) uses a separate
  SIP conversation. Offline boundary rows test the receipt checks alone.

The isolated peer keeps the first acknowledged instructions and tool
catalogue for both calls. Each dialogue update must match those values
and both PCMU formats. Only the verified Taipei clock lines vary in the
instructions. The Worker's input-only VAD hold and release can reuse the
first acknowledgement. The separate transcription socket cannot supply
dialogue tools. Drift closes the sockets and stops the run.
[Socket tests](./provider-stage.test.mjs) exercise both peers locally.

##### F20 smoke results and ownership

On the development VM at `561dc8985eb4d0c90299fe18652053b778ec2998`,
`media_only_deterministic` passed step 1 (`sip_basic`) and blocked the
other nine in order. The CLI exited 2 with zero live passes.
The original diagnostic recorded this result in `receipt.json` under
`entryPoint.results`. A step 1 pass alone now fails the isolated check.

[`driveCall`](./drive-call.mjs) returned `missing_recording_proof` for
steps 2–3 and `live_not_authorized` for steps 4–10. The table follows
[`loadSmokePlan()`](./smoke-plan.mjs) and the
[case owners](../../../../docs/03-runbooks/target-voice-customer-service-task-manifest.json).

| Step                             | Blocked obligation                                                                                                        | Full acceptance owner                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| 2 · `booking_happy_path`         | VA-B01 confirmed one order. GAP1 must prove consent and paired recording closure on this leg.                             | `VCS-JOURNEYQA-001`                               |
| 3 · `dispatch_readback`          | VA-B01 reused step 2's receipt. GAP1 must show the pending dispatch reached a job and driver task or offer on that order. | `VCS-JOURNEYQA-001`                               |
| 4 · `barge_in`                   | VA-C04 needs an audible interruption and invalidation of the old proposal.                                                | `VCS-JOURNEYQA-001`                               |
| 5 · `ambiguous_location`         | VA-G01, VA-G04 and VA-G05 need actual Geo choices and caller clarification.                                               | `VCS-LANGGEOQA-001`                               |
| 6 · `mixed_language`             | VA-M01 and VA-M02 need sourced mixed-language audio and D2 responses.                                                     | `VCS-LANGGEOQA-001`                               |
| 7 · `handoff`                    | VA-H01, VA-H04 and VA-H08 need queue, agent media, acknowledgement and ownership evidence.                                | `VCS-TELEPHONY-001`                               |
| 8 · `hangup_recovery`            | VA-R09 needs a durable receipt and replay without a second order.                                                         | `VCS-TELEPHONY-001`                               |
| 9 · `provider_api_fault`         | VA-R06 needs disconnect recovery. The D2 API-timeout variant needs reconciliation after commit. VA-R04 stays D1 support.  | `VCS-INTEGRATION-001` (R06), `VCS-DBQA-001` (R04) |
| 10 · `reservation_change_cancel` | VA-B02, VA-B03 and VA-B04 need confirmation and consistent reservation, change and cancellation readbacks.                | `VCS-JOURNEYQA-001`                               |

After same-SHA review, CI and merge to `dev`, `VOICE-E2E-COMPOSE-001`
resumes integration at [`run.mjs`](../run.mjs) and owns the hosted rerun.
`VOICE-E2E-LIVE-PROVIDER-001` supplies same-session tools and return audio,
including the C04 checks in `VOICE-E2E-LIVE-PROVIDER-001-DEV-5` and queue
readback in `VOICE-E2E-LIVE-PROVIDER-001-DEV-6`. `VOICE-E2E-CI-001` owns
the personal approval, budget and privacy receipts. All ten steps still
require live evidence under [acceptance §4.2](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md#42-再擴為既有-10-smoke).

##### Cross-module work tracked separately from DEV-29

**GAP1 — `VOICE-COMPOSE-GAP1-APIDB-SCENARIO-20261226`.** The recording option in
[`api-db/run-fixture.ts`](../api-db/run-fixture.ts) binds the notice to a
generated account and line. The staged PJSIP endpoint uses a separate
`spike-endpoint` binding. Allow the fixture to bind the policy to that
actual line and test it in `api-db/fixture.hosted.test.ts`. Add a caller
action in `scenario/ua-caller.mjs` and `scenario/ua_caller.py` to send the
notice digit after hearing the correct notice. Verify it at the PBX and
require actual paired recorder closure on this leg. C04's simulated
recorder cannot certify a recording made by this Asterisk. The API reported
`not_configured`. After hangup, `request_dispatch` was pending with zero jobs,
assignments and tasks. A separate D1 dispatch cannot satisfy step 3.

**GAP2 — `VOICE-COMPOSE-GAP2-REJECT-CORPUS-20261226`.** The
[spoken refusal control](#spoken-refusal-control) uses the synthetic
VA-C12 turn and peer from #4792 without changing the case list.

**GAP3 — `VOICE-COMPOSE-GAP3-WORKER-OBSERVATION-20261226`.** Live
session pins across the plan require the following observations. DEV-29
leaves the production Worker unchanged. Paths are relative to
`apps/voice-media-worker/src/`.

| Source                                                                                                                                      | Required observation and test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers/native-voice/native-provider-observation.ts` and `hosted-native-websocket.ts`                                                    | Bind a sanitized, acknowledged session snapshot to the connection that produced each tool pair. Currently the projection exposes connection, response and tool events. Test reconnect, missing acknowledgement, subscriber isolation and redaction in `tests/unit/voice-d2-provider-disconnect/disconnect-control.test.ts`.                                                                                                                                                                                                             |
| `providers/native-voice/openai-realtime-duplex-session.ts`, `gemini-live-duplex-session.ts` and `dialogue/dialogue-provider-composition.ts` | At the actual session update or setup acknowledgment bind the model, endpoint, protocol, baseline instruction and loaded tool digests. Use trusted infrastructure evidence for OpenAI region if unavailable on the wire. Gemini's endpoint can be checked by C04's `observeVertex`. Test mismatched sessions, endpoint versions, clock rollover and changed tool parameters in `tests/unit/voice-agent-tool-schema-parity-20261215/providers.test.ts` and `tests/unit/voice-llm-redesign-20261207/dual-native-provider-wiring.test.ts`. |
| `server.ts`, `server/pbx-booking-readback.ts` and `server/pbx-booking-readback-evidence.ts`                                                 | Bind playback completion, invalidation, the caller input epoch and session to the real PBX leg. Test interrupted, expired and duplicated completion, a different leg, refusal and early creation in `tests/unit/voice-confirmation-model-misbehaviour-20261222/confirmation-model-misbehaviour.test.ts` and this directory's entry point integration tests.                                                                                                                                                                             |

**GAP4 — `VOICE-COMPOSE-GAP4-RTP-PARALLEL-JITTER-20261226`.** The
[RTP controls](../rtp/README.md) supporting steps 1 and 4 passed 9/9
serially. Two three-PBX runs passed 8/9 and 7/9. Delay jitter measured
229.482 ms and 222.701 ms against the 200 ms limit, with one pairing
timeout. Both modes need 9/9 at the original limit. These controls cannot
prove the live VA-C04 interruption.

The hosted check stays marked `COMPOSE` until the execution command and
these observations are available. No hosted access, budget or customer
data is required for the isolated check.

### Time limits

| Limit               |             ms | Basis                                                                                                                                                                                                                                                                  |
| ------------------- | -------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api_db` stage      |        200,000 | 180 s for `db-apply.sh` in `postgres-run.ts`, 20 s for seeding and the API. Measured on the development VM: 88 s in all, 77 s of it the migration and 9 s the API. 119 s when the VM was busy                                                                          |
| `asterisk` stage    |         40,000 | `readyTimeoutMs` in `asterisk/isolated/run.mjs`. Measured: 6 s with the package check                                                                                                                                                                                  |
| `worker` stage      |         25,000 | 20 s for the ARI connection and 5 s for the readback. Measured: 3 s                                                                                                                                                                                                    |
| `provider` stage    |         15,000 | Session establishment and readback                                                                                                                                                                                                                                     |
| `acquireMs`         |        280,000 | The sum of the four                                                                                                                                                                                                                                                    |
| `callMs`, `drainMs` | 45,000, 10,000 | What is left for ten steps. No call has been measured yet                                                                                                                                                                                                              |
| `releaseMs`         |         35,000 | `api_db` is the longest: 10 s for `SIGTERM`, 3 s for the removal and 20 s for `DROP DATABASE`. The PBX has 15 s and the Worker 22 s. Measured: 5 s for the Worker and below 1 s for the other two                                                                      |
| `lateRemoval`       |         60,000 | Only after a failed start, for a container that Docker is still creating. Not measured, chosen well above the 9 s that the API needed to start. Such a run makes no call, so it ends after at most 280 s and the releases. The late stage needs up to 93 s beside them |
| **Worst case**      |        880,000 | 280 + 10 × 45 + 10 + 4 × 35 s, within the 900 s of `EXECUTION_ENVELOPE`. A test adds this up from `run.mjs`                                                                                                                                                            |

### Call driver

`driveCall({ runId, candidateSha, profile, step, resources, signal, now })` runs
one smoke step and returns `{ status, reason? }`. `status` is `passed`, `failed`,
`blocked` or `not_run`, and `reason` is a short code. Any other field is refused,
so a driver cannot claim a live pass. State shared between steps, such as the
step 2 booking receipt that step 3 reuses, stays in the driver. For scripted
cases it can pass `signal` on to `executeAndVerifyCase` in
[`scenario/verification.mjs`](../scenario/verification.mjs), and judge the finished
record with [`judgeReadiness`](../asterisk/readiness.mjs).

A rejection, an invalid result, the `callMs` deadline and a cancellation all fail
the step. On the last two, `signal` aborts and the harness waits up to `drainMs`
for the driver to hang up before it releases anything. `unsettledStepId` names a
step that was still running after that, so its evidence cannot be trusted.

### Deadlines and signals

`timeouts` needs four positive integers in milliseconds: `acquireMs` for all
acquisition, `callMs` per step, `drainMs` and `releaseMs` per resource. The
defaults in `run.mjs` add up to at most 880 seconds, see
[Time limits](#time-limits). Late arrivals are not part of that sum.

`createMonotonicScheduler()` returns whole milliseconds, because `runLifecycle`
requires safe integers. It checks the clock on each delivery, since Node can fire
a timer slightly early. A custom scheduler must not throw during a run.
`runLifecycle` cannot unwind if its clock fails, so that case is reported as
`lifecycle_rejected` with an empty `cleanup`.

`SIGINT` and `SIGTERM` call `cancellation.cancel()`. The process exits only after
cleanup, and repeated signals do not shorten it. A cancelled run never passes,
even if all ten steps had already passed.

### Result

| Field                                        | Meaning                                                                                                                                 |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                                     | `passed` (exit 0), `failed` (1), `blocked` (2) or `not_run` (3). `blocked` includes every refusal before acquisition.                   |
| `candidateSha`, `profile`, `smokePlanSha256` | What was requested, or `null` for a malformed value. The digest equals the one from `preflightHostedPlan`.                              |
| `liveAuthorized`, `livePasses`               | Always `false` and `0`. Injected resources can never earn a live pass.                                                                  |
| `results`                                    | `{ id, reason }` lists under `passed`, `failed`, `blocked` and `not_run`. Together they always hold all ten steps.                      |
| `firstFailure`                               | `{ phase, stageId, stepId, reason, error }` with phase `request`, `acquire`, `call` or `cleanup`. Later failures never replace it.      |
| `stages`, `cleanup`, `lateArrivals`          | As reported by `runLifecycle`. `cleanup` lists releases in the order they ran. A drifted stage releases itself and is not in this list. |
| `unsettledStepId`                            | The step still running when its resources were released, or `null`.                                                                     |

The printed JSON gives an error's class and short codes only, since database, PBX
and provider errors can contain credentials or caller data. Stage factories and
the driver must keep their own controlled diagnostics.

## Offline verification

### The three isolated stages in `run.mjs` (`VOICE-E2E-COMPOSE-001-DEV-27`)

The base is `origin/dev` at `b35553d7c3a25a7daeb182ba42526f5060e1334e`, which includes
`044691b2ac696d9bc50fdc77393bfa23f8e49520` and `2b2be54cec81599278d786dccad15236f6c75c42`. `VOICE-E2E-COMPOSE-001` keeps its own
delivery and external acceptance. This card changed neither it nor its candidate.

| Same valid request   | Exit | `firstFailure`                         |
| -------------------- | ---: | -------------------------------------- |
| Before, `e1d7b71510` |    2 | `request`, `api_db`, `missing_stage`   |
| DEV-27               |    2 | `request`, `provider`, `missing_stage` |

| Acceptance                                     | Evidence                                                                                                                                                                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refused before anything starts                 | `run-harness.test.mjs` runs `run.mjs` with complete settings while every way to start a process, open a connection or listen is reported. A second test shows that this guard sees what the wiring uses                          |
| Readers use running parts only                 | `isolated-wiring.test.mjs`: other approved values give the same readback, other running parts give another one, and unreadable ones are missing                                                                                  |
| Cleanup after cancel, timeout and failed start | The same file, for each of the three stages, with the real stage modules and doubles for Docker, PostgreSQL and HTTP. No container, database or PBX directory may be left. The same while Docker is still creating the container |
| A leftover is told apart                       | The same file. Only a container that may still be there gives `<stage>_container_not_removed` in the printed report                                                                                                              |
| The product loads with its packages            | The same file loads it in a new process as `run.mjs` would, and finds values in `@drts/contracts`                                                                                                                                |
| `COMPOSE` is still missing                     | `ci/hosted-plan.test.mjs` asks `run.mjs` for all four stages and the call driver. Six partly wired forms count as missing                                                                                                        |
| Real run                                       | `run-isolated.sh` on the development VM. The commit, times and digests of the receipt are in the handoff of this card. It is neither a hosted nor a live result                                                                  |

The review of `8ab08b5a3` found two defects, both in `isolated-wiring.mjs`:

| Finding                                                                | Cause                                                                                                                        | Now                                                                                                |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| With only the settings listed above, seeding failed                    | The default `TSX_TSCONFIG_PATH` led to type declarations. `run-isolated.sh` set another one, so the real run did not show it | The wiring sets the right one, and `run-isolated.sh` sets none                                     |
| A cancelled run could leave its container, and the report looked clean | `docker rm --force` was sent once, before Docker had created the container. The double failed there, but Docker succeeds     | Repeated until `docker run` ends, waited for before the report, and reported if that is not enough |

With real Docker and `docker run` held back, then cancelled after 0.5 s. The process
ends right after its report, as `run.mjs` does:

| Held back                                                              | `8ab08b5a3`                                            | Now                                                        |
| ---------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------- |
| `api_db`, 12 s                                                         | Container left                                         | Nothing left                                               |
| `asterisk`, 7 s                                                        | PBX and its directory left                             | Nothing left                                               |
| `api_db`, `asterisk` 20 s, `worker` 25 s, longer than their own limits | Repeating alone was tried for `api_db`: container left | Nothing left                                               |
| `api_db`, 30 s, with `lateRemoval` cut to 5 s                          | Not run                                                | Container left, reported as `api_db_container_not_removed` |

Not covered: a call, the provider stage, a hosted run and a comparison of all 19
fields. [What each field still needs](./resource-readback.md#fields-without-a-source).

### Manual D2 preflight (`VOICE-E2E-COMPOSE-001-DEV-28`)

The [workflow](../../../../.github/workflows/voice-audio-e2e.yml) now binds the
manual `d2` job to `voice-audio-d2`. [Controller inputs](../ci/d2-approval.md#手動預檢)
must come from the independent controller. The job checks the user's approval
and the US$5 per run and US$20 cumulative limits. The default preflight has no
provider credentials, call driver or paid step. Live passes remain zero.

The baseline was `origin/dev` at `1524bb18b553e9dd117feca695e88d60ceef8109`.
The code and tests are at `f71a83253c1c2beb6a689c142bdd1fefb9ac3031`.
The candidate handoff records the full SHA and final results. Paths below
are relative to `.local/VOICE-E2E-COMPOSE-001-DEV-28/` on the development VM
(Node 22.23.2). The controller, clock and GitHub responses in the executable
tests are synthetic. The environment readback is a separate read-only check.

| Acceptance                                 | Source and baseline                                                                                                                            | Verification                                                                                                                                                          | Outside this check                                                             |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Manual trigger and offline isolation       | The first regression at `bb3231d805` found only `offline`. The D2 example exited 1.                                                            | `baseline.tap` → `hosted-recheck.tap`, 45/45, exit 0. The tests run the actual selection and checkout scripts against two Git repositories and check both path lists. | No manual dispatch.                                                            |
| Approval, budget and privacy               | `preflightApprovedD2` had no workflow caller. The new CLI reads the run and environment, checks the controller evidence and scans the summary. | `approval-check.tap`, 20/20, exit 0, including refusal without output and the successful CLI path.                                                                    | No live receipt, reservation, artifact upload or paid call.                    |
| Environment status                         | `ci/README.md` and `ci/hosted-plan.md` said the environment was absent.                                                                        | `baseline.log` and `readback.log` show the old text and the actual reviewer settings.                                                                                 | Promotion to main and the user's own approval remain outstanding.              |
| `same_sha_independent_review_ci_dev_merge` | Run the commands below on a clean candidate.                                                                                                   | See `<full SHA>/` for local results, including `offline/summary.json`.                                                                                                | Codex review, hosted CI and dev merge are recorded by the candidate lifecycle. |

```sh
ci=tests/e2e/voice-audio/ci
sha=$(git rev-parse HEAD)
out=".local/VOICE-E2E-COMPOSE-001-DEV-28/$sha"
timeout 120s pnpm --filter '@drts/api^...' run build
TMPDIR=/tmp timeout 150s node --test "$ci/hosted-plan.test.mjs" "$ci/d2-approval.test.mjs"
TMPDIR=/tmp timeout 840s node "$ci/run-offline.mjs" --candidate "$sha" \
  --worker-source apps/voice-media-worker --api-source apps/api \
  --schema-source infra/migrations --missing-modules COMPOSE \
  --collect-timeout-seconds 180 --run-timeout-seconds 600 --out "$out/offline"
```

### Pull request check (`VOICE-E2E-COMPOSE-001-DEV-26`)

[`voice-audio-e2e.yml`](../../../../.github/workflows/voice-audio-e2e.yml) runs the
whole offline list, `compose/*.test.mjs` included, on pull requests to `dev` and
`main` and on every merge to `dev` that touches a file the list reads. The check is
called **Voice audio offline list**. Its only command is
[`ci/run-offline.mjs`](../ci/run-offline.mjs). When it runs, what it reads and what
stays unconnected are in [`ci/hosted-plan.md`](../ci/hosted-plan.md#已接線的離線工作).

It never calls `run.mjs`, which has no `provider` stage and no call driver yet, so
`COMPOSE` stays in the list of missing modules. It is the offline part of `dedicated_ci_wiring` only.
That key and every call acceptance stay open in `VOICE-E2E-COMPOSE-001`.

### Readback and staged comparison (`VOICE-E2E-COMPOSE-001-DEV-25`)

Each pinned field is compared from the first stage that can read it, and all 19 are
compared before a call. The rule is in
[`resource-pins.md`](./resource-pins.md#when-each-field-is-due). The source of each
field, the results and what is still missing are in
[`resource-readback.md`](./resource-readback.md#verification).

### `worker` stage factory (`VOICE-E2E-COMPOSE-001-DEV-24`)

The base was `origin/dev` at `83db0860580ae1c937caebb55ac47373b1af1e49`, which
includes `b6099bd16994ad03574ced200eb0832e48697bf6` (`DEV-23`). No branch or pull
request had a `worker-stage.mjs`. `run.mjs`, `provider/`, `api-db/`, `asterisk/`
and the workflows are unchanged.

[`worker-stage.test.mjs`](./worker-stage.test.mjs) runs `runHarness` with the real
`api_db` and `asterisk` factories on one manual clock. The Worker is a process
double, except in one test that stops real Node child processes.

Node v22.23.2 on the development VM, offline:

| Check                                                      | Expected | Executed | Passed | Failed | Skipped | Exit |
| ---------------------------------------------------------- | -------: | -------: | -----: | -----: | ------: | ---: |
| `compose/worker-stage.test.mjs`, before the module existed |       31 |        0 |      0 | 1 file |       0 |    1 |
| `compose/worker-stage.test.mjs`                            |       31 |       31 |     31 |      0 |       0 |    0 |
| `compose/*.test.mjs` (1,197 existing + 31 new)             |    1,228 |    1,228 |  1,228 |      0 |       0 |    0 |
| `case-map` + `ci/{hosted-plan,discovery,discovery-paths}`  |       99 |       99 |     99 |      0 |       0 |    0 |

```sh
d=tests/e2e/voice-audio
timeout 60s node --test "$d/compose/worker-stage.test.mjs"
timeout 100s node --test "$d"/compose/*.test.mjs
timeout 100s node --test "$d/case-map/case-map.test.mjs" "$d"/ci/{hosted-plan,discovery,discovery-paths}.test.mjs
```

Each of 65 single faults put into a copy of `worker-stage.mjs` made the suite
fail or hang, and the unchanged copy passed. The first round let three through:
filling the readback from `approvedScope`, a handle without `kill`, and an await
that turns ENOENT into an uncaught error. The tests now cover them.

The stage also ran the real built Worker on the VM, against a loopback stand-in
for ARI and no API. This is a local probe and is not part of the suite:

| Case                                  | Result                                                        | Exit      |
| ------------------------------------- | ------------------------------------------------------------- | --------- |
| Normal start and stop                 | Ready after 644 ms, `released` after 18 ms                    | 0         |
| `SIGKILL` from outside during the run | `worker_stop_failed` / `exited_before_release`                | `SIGKILL` |
| Process frozen with `SIGSTOP`         | `worker_stop_failed` / `forced_kill` after the 1.5 s set here | `SIGKILL` |
| ARI refuses the subscription          | `worker_start_failed` / `ready_timeout`                       | 0         |
| No carrier endpoint configured        | `worker_start_failed` / `ready_timeout`                       | 0         |
| Port already in use                   | `worker_start_failed` / `exited_during_startup`               | 1         |

No process was left behind, and the Worker's logs held neither credential.

| Acceptance                                             | Source                                           | Tests                                                                                                                                                                          | Not verified here                   |
| ------------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| Synchronous, starts nothing                            | `createWorkerStageFactory`                       | Construction, option and input checks                                                                                                                                          |                                     |
| Endpoints only from `ctx.resources`                    | `endpointsFrom`, `STAGE_ENV_KEYS`                | Missing and unsafe API and ARI endpoints, nine reserved variables: no start                                                                                                    | Real API and PBX                    |
| Alive, subscribed and registered before handover       | `untilReady`, `waitFor`                          | Seven incomplete answers, readiness from a dead Worker                                                                                                                         | Real Asterisk                       |
| Cleaned up before a refusal                            | `acquireResource`, `terminate`                   | Exit, timeout, hanging and failing probe, cancellation, unstoppable process                                                                                                    |                                     |
| `SIGTERM` first, `SIGKILL` only after the grace period | `terminate`                                      | Double: exactly 20,000 ms apart, a 15.5 s drain is not killed. Real child processes                                                                                            | Drain with active calls             |
| Forced or non-zero end is `release_failed`             | `stopAndJudge`                                   | Forced, non-zero, signalled, early and unconfirmed ends                                                                                                                        |                                     |
| Released once, late resources too                      | `releasePromise`                                 | Three releases send one `SIGTERM`. `late_released` and `late_release_failed`                                                                                                   |                                     |
| Drift refused, nothing copied from the scope           | `observeResources`, existing `resource-pins.mjs` | All 19 pinned fields, each drifted, and each missing once it is due                                                                                                            | Real readback sources               |
| No credentials in errors or reports                    | `WorkerStageError`, resource fields              | Result, report and resource searched for the ARI password, internal key, provider key, token and database URL after the passing run and each refusal, drift and failed release | Logs, which belong to `startWorker` |
| Formal `runHarness` with real earlier stages           | `makeRun` in the test                            | The results above, before and after                                                                                                                                            | Hosted run                          |
| `run.mjs` unchanged                                    | None                                             | The command line still exits 2 with `missing_stage`                                                                                                                            |                                     |
| Independent review, CI and merge                       | Pull request to `dev`                            |                                                                                                                                                                                | Pending `Claude2`, CI and merge     |

Pull request CI did not run `compose/*.test.mjs` at that time. It does since
[`DEV-26`](#pull-request-check-voice-e2e-compose-001-dev-26). These offline results
count toward neither hosted nor live acceptance. `VOICE-E2E-COMPOSE-001` keeps
the `provider` stage, the call driver, the wiring in `run.mjs`, the real readback
sources, the hosted run and its five acceptance keys.

### `api_db` and `asterisk` stage factories (`VOICE-E2E-COMPOSE-001-DEV-23`)

The starting `origin/dev` was `77a083fe93e312db5f02518e9098bd860a9a7789`,
including both `b1e557e6325879c4837eafc663b1f54aa018f9c2` (`DEV-22`) and
`7cee5ce5fc81bc3aaabd400e916ddab3374328b9` (`ASTERISK`). Neither
`api-db-stage.mjs` nor `asterisk-stage.mjs` existed in `compose/` or open PRs.
`VOICE-E2E-CI-001-DEV-23` (PR #4517) was still open during this round and was
not touched. `run.mjs`, `api-db/`, `asterisk/`, `ci/`, and `.github/workflows/`
are unchanged.

#### Usage in `runHarness` / `run.mjs`

```js
import { createApiDbStageFactory } from "./api-db-stage.mjs";
import { createAsteriskStageFactory } from "./asterisk-stage.mjs";

const stageFactories = {
  api_db: createApiDbStageFactory({
    env, // required: process.env, plain object, or ({ runId, candidateSha, profile }) => env
    withDatabase, // api-db/postgres-run.ts withVoiceAudioDatabase
    startApi, // ({ runId, candidateSha, profile, dbRunId, database, connectionString, schema, ctx }) => apiHandle with baseUrl
    stopApi, // (apiHandle, { lateArrival }) => void | Promise<void>
    observeResources, // createResourceReadback(readers).api_db (migrationSha256 is overridden from dbRun.schema)
    timeoutMs: 180_000, // optional; defaults to DEFAULT_API_DB_TIMEOUT_MS
  }),
  asterisk: createAsteriskStageFactory({
    build, // plain object or ({ runId, candidateSha, profile, runNamespaceHash, resources }) => buildAttestation
    driver, // driver object or factory returning { spawn, probePreStart, now?, sleep?, pollIntervalMs?, stopGraceMs? }
    ari, // required: credential-free { httpBaseUrl, wsBaseUrl } or ({ runId, candidateSha, profile, runNamespaceHash, resources }) => ({ httpBaseUrl, wsBaseUrl })
    observeResources, // createResourceReadback(readers).asterisk (never copied from approvedScope)
    timeoutMs: 40_000, // optional; defaults to DEFAULT_ASTERISK_TIMEOUT_MS (matches asterisk/isolated/run.mjs)
    readyTimeoutMs, // optional; defaults to timeoutMs
    stopTimeoutMs, // optional; passed through to runtime.startRuntime
    // runtime defaults to { startRuntime, cancelRuntime, stopRuntime } from ../asterisk/runtime.mjs
  }),
  // worker: see "The `worker` stage". provider remains VOICE-E2E-COMPOSE-001 work.
};
```

Both `create*StageFactory` and the returned factory are synchronous and start
nothing when called. Neither retains `approvedScope` in closures: `api_db`
always supplies `migrationSha256` from `dbRun.schema.migrationSha256` (so a
spoofed readback cannot mask a missing or drifted schema), and `asterisk`
retains only the validated `runNamespaceHash`. Errors thrown to `runLifecycle`
are sanitized `ApiDbStageError` / `AsteriskStageError` instances with fixed
codes and safe slug reasons only (never raw DB URLs, credentials, or tokens).
`api_db` requires `env` explicitly (accepting `process.env` directly or via a
factory function, plain objects, and `Object.create(null)`, copying it into a
fresh object without mutating `process.env`), because the real
`withVoiceAudioDatabase` requires `VOICE_AUDIO_HOSTED_PG=1` and
`VOICE_AUDIO_PG_CONTROL_URL` and an empty default would always fail. `api_db`
does not expose `connectionString` on the handed-out resource object; only
`startApi` receives it. On release, `api_db` always stops the API first, ends
the `withDatabase` callback, and awaits the outer promise before reporting
success. `asterisk` rejects unless `startRuntime` resolves with
`status === "ready"`, rejects with
`AsteriskStageError("asterisk_cleanup_failed", "cleanup_unconfirmed")` if a
non-`ready` start result carries `cleanupConfirmed === false` (preserving the
original failure reason when cleanup is confirmed), and reports `release_failed`
unless `stopRuntime` resolves with `status === "stopped"`. `asterisk` also
validates and attaches a frozen, credential-free
`ari: { httpBaseUrl, wsBaseUrl }` object (rejecting extra keys, URL userinfo,
queries, fragments, or mismatched protocols) onto its handed-out resource so the
`worker` stage can read API (`ctx.resources.get("api_db").api`) and ARI
(`ctx.resources.get("asterisk").ari`) endpoints from `ctx.resources`.

`startApi` and `stopApi` must enforce their own internal time limits, and
`startApi` must observe `ctx.cancelled()`. Because `runLifecycle` never abandons
a pending acquisition, a `startApi` call that never settles prevents the run from
returning a JSON report. Because `api_db` waits for `stopApi` before ending the
`withDatabase` callback, a `stopApi` call that never settles hits `releaseMs`
without ending the callback and leaves the per-run database behind; `stopApi`
should bound graceful shutdown plus `SIGKILL` escalation well below `releaseMs`
to leave time for `DROP DATABASE`.

#### Loading `api-db/postgres-run.ts` from `run.mjs` (Node v22.23.2 probes)

| Loader tried                                                                                                                      | Result on `77a083fe9`                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plain `node -e 'import("./tests/e2e/voice-audio/api-db/postgres-run.ts")'`                                                        | Failed: `ERR_UNSUPPORTED_DIR_IMPORT` on `apps/api/src/common/db`                                                                                                                                                                       |
| `node --experimental-strip-types`                                                                                                 | Failed: same `ERR_UNSUPPORTED_DIR_IMPORT` on `apps/api/src/common/db`                                                                                                                                                                  |
| Global `tsx` with `TSX_TSCONFIG_PATH=apps/api/tsconfig.json`                                                                      | Loaded `postgres-run.ts` as `{ default }`, but broke `asterisk/readiness.mjs`: `SyntaxError: The requested module '../../../../infra/gcp/voice-pbx/lib/constants.ts' does not provide an export named 'ASTERISK_PILOT_CUSTOM_MODULES'` |
| Plain `node` + scoped `createRequire(resolve("apps/api/package.json"))("tsx/cjs/api").require(...)` (without `TSX_TSCONFIG_PATH`) | Failed in esbuild: `apps/api/src/common/db/database.service.ts:55:14: ERROR: Parameter decorators only work when experimental decorators are enabled`                                                                                  |
| **Plain `node` + scoped `tsx/cjs/api` + `TSX_TSCONFIG_PATH=apps/api/tsconfig.json`**                                              | **Passed**: returned `['hostedControlUrl', 'withVoiceAudioDatabase']` (both `function`) and loaded `asterisk/readiness.mjs` (`checkBuild`, `checkPreStart`) in the same plain Node process                                             |

When `VOICE-E2E-COMPOSE-001` wires `run.mjs`, run `run.mjs` on plain `node`
with `TSX_TSCONFIG_PATH=apps/api/tsconfig.json` and load `postgres-run.ts`
through the scoped `tsx/cjs/api` `require` (matching
[`asterisk/isolated/run.mjs`](../asterisk/isolated/run.mjs#L37-L45) and
[`asterisk/isolated/run-isolated.sh`](../asterisk/isolated/run-isolated.sh#L94)).
Ensure `apps/api/node_modules` has intact `tsx`, `@nestjs/common`, and `pg`
installs (in this worktree `node_modules/.bin/tsx` had a dangling symlink to
another worktree, so the probe used the intact pnpm store paths via
`NODE_PATH` without running `pnpm install`).

#### `180 s` migration timeout vs. `run.mjs` `acquireMs`

`run.mjs` has used the budget below since `DEV-27`, see [Time limits](#time-limits).
This is why it changed. `api-db/postgres-run.ts:54` allows up to `180_000 ms` for
`db-apply.sh` alone, while `run.mjs` had `acquireMs: 180_000` for all four stages
combined. Two manual-scheduler tests confirmed the collision:

- A migration taking `180_000 ms` hits `stage_deadline_elapsed` on `api_db` and
  cleans up the late arrival once (`late_released`).
- A `170_000 ms` migration leaves only `10_000 ms` for `asterisk` (even with
  `timeoutMs: 15_000`), timing out `asterisk` and unwinding `api_db`.

Recommended `run.mjs` budget staying within
`EXECUTION_ENVELOPE.taskTimeoutSeconds = 900`:

- `acquireMs: 280_000`:
  - `api_db: 200_000` (`180_000 ms` `db-apply.sh` ceiling in
    `api-db/postgres-run.ts:54` + `20_000 ms` API startup)
  - `asterisk: 40_000` (matches `readyTimeoutMs: 40_000` in
    `asterisk/isolated/run.mjs:579` and `DEFAULT_ASTERISK_TIMEOUT_MS`)
  - `worker: 25_000` (matches `20_000 ms` ARI subscribe + `5_000 ms` Stasis
    application wait in `asterisk/isolated/run.mjs:629,640`)
  - `provider: 15_000`
- `callMs: 45_000` (10 × 45 s = 450 s)
- `drainMs: 10_000`
- `releaseMs: 35_000` (4 × 35 s = 140 s; covers `stopApi` `10_000 ms` grace in
  `asterisk/isolated/run.mjs:114` + single `DROP DATABASE` `20_000 ms`
  `statement_timeout` in `api-db/postgres-run.ts:130` + `5_000 ms` headroom for
  `onModuleDestroy`/OID checks, and exceeds `stopTimeoutMs: 15_000` in
  `asterisk/isolated/run.mjs:580`)
- Worst case: `280 + 450 + 10 + 140 = 880 s <= 900 s`.
- Note: if `VOICE-E2E-COMPOSE-001` requires both full `60_000 ms` API startup
  (`asterisk/isolated/run.mjs:261`) and `60_000 ms` per call (worst-case sum
  `1,070 s`), it must tune individual ceilings from hosted measurements or
  expand `EXECUTION_ENVELOPE`.

#### `migrationSha256` algorithm evidence

`api-db/postgres-run.ts:107` computes:

```ts
migrationSha256: sha256(JSON.stringify(rows));
```

over `SELECT version, file_name, checksum FROM admin.schema_migrations ORDER BY version`
(compact JSON in query column order, no trailing newline).
`evidence/format.mjs:206` validates `migrationSha256` only as a 64-hex `hash`,
whereas `manifestSha256(rows)` (`evidence/format.mjs:194`) uses sorted object
keys plus a trailing `\n`. For `[{ version: "V1", file_name: "V1__init.sql", checksum: "a".repeat(64) }]`,
the two algorithms differ:

- `sha256(JSON.stringify(rows))`: `72be75a6318f04513528d2113c7fc76c7caf056d257c25930a9a60d1a55a8448`
- `manifestSha256(rows)`: `31690ae11c954ae0546aef17fe82cd68153290589e09b6f7934a6e08ed2abe68`

Neither side was modified. `VOICE-E2E-COMPOSE-001` must freeze
`approvedScope.migrationSha256` using `postgres-run.ts`'s
`sha256(JSON.stringify(rows))` algorithm (matching `voice-audio-d1.json`).

#### Offline verification results (`VOICE-E2E-COMPOSE-001-DEV-23`)

Node v22.23.2, offline (both test files guard `globalThis.fetch` and
`Socket.prototype.connect` and assert zero calls). Pull request CI did not run
`compose/*.test.mjs` at that time, so `Claude2` had to re-run these commands
during independent review. It does since
[`DEV-26`](#pull-request-check-voice-e2e-compose-001-dev-26).

```sh
d=tests/e2e/voice-audio
timeout 15s node --check "$d/compose/api-db-stage.mjs" "$d/compose/api-db-stage.test.mjs" "$d/compose/asterisk-stage.mjs" "$d/compose/asterisk-stage.test.mjs"
timeout 60s node --test "$d/compose/api-db-stage.test.mjs"
timeout 60s node --test "$d/compose/asterisk-stage.test.mjs"
timeout 100s node --test "$d"/compose/*.test.mjs
timeout 100s node --test "$d/case-map/case-map.test.mjs" "$d"/ci/{hosted-plan,discovery,discovery-paths}.test.mjs
```

| Suite                                                     | Expected | Executed | Passed | Failed | Skipped | Cancelled | Exit |
| --------------------------------------------------------- | -------: | -------: | -----: | -----: | ------: | --------: | ---: |
| `compose/api-db-stage.test.mjs`                           |       22 |       22 |     22 |      0 |       0 |         0 |    0 |
| `compose/asterisk-stage.test.mjs`                         |       19 |       19 |     19 |      0 |       0 |         0 |    0 |
| `compose/*.test.mjs` (1,156 existing + 41 new)            |    1,197 |    1,197 |  1,197 |      0 |       0 |         0 |    0 |
| `case-map` + `ci/{hosted-plan,discovery,discovery-paths}` |       85 |       85 |     85 |      0 |       0 |         0 |    0 |

#### Review remediation for `6f64add8c` (PR #4519, `Claude2`)

| Finding / recommendation                                                           | Source location & fix                                                                                                        | Prior `6f64add8c` → fixed result                                                                                                                                                                                                                            | Verification command / status                                                                             | Limits / remaining work               |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Mandatory #1: Canonical consistency CI failure (missing workflow path)             | `compose/README.md` handback item 3 (removed nonexistent full workflow path)                                                 | `check_canonical_consistency.py` exit 1 (1 finding) → exit 0 (0 findings)                                                                                                                                                                                   | `python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`                  | None                                  |
| Mandatory #2: Unconfirmed Asterisk cleanup hidden behind start reason              | `compose/asterisk-stage.mjs` (`startResult?.status !== "ready"` checks `cancel_timeout` and `cleanupConfirmed === false`)    | Unkillable `ready_timeout`/`pre_start_rejected`/`pre_start_probe_error` returned `asterisk_start_failed` → returns `asterisk_cleanup_failed / cleanup_unconfirmed`; killable controls keep original reason                                                  | `compose/asterisk-stage.test.mjs` via `runHarness` (`19/19` pass)                                         | Real OS process test in parent card   |
| Mandatory #3: `asterisk` resource missing credential-free ARI endpoints            | `compose/asterisk-stage.mjs` (`ari` option, `normalizeAriEndpoints`, `resource.ari`) & `compose/README.md`                   | Resource had no ARI endpoints → frozen `{ httpBaseUrl, wsBaseUrl }` validated credential-free (rejects extra keys, userinfo, query/hash, bad scheme); `worker` reads `ctx.resources.get("asterisk").ari`                                                    | `compose/asterisk-stage.test.mjs` static/factory/negative tests via `runHarness` (`19/19` pass)           | Real ARI server wiring in parent card |
| Mandatory #4: `process.env` rejected as `env` & README called `env` optional       | `compose/api-db-stage.mjs` (`isEnvObject`, required `env`) & `compose/README.md`                                             | Direct `process.env` threw `TypeError` and `() => process.env` gave `invalid_env` → both accepted and shallow-copied without mutating `process.env`; missing/array/null rejected                                                                            | `compose/api-db-stage.test.mjs` direct/`() => process.env`/negative tests via `runHarness` (`22/22` pass) | Real PostgreSQL env in hosted CI      |
| Mandatory #5: Two cleanup guards lacked failing tests                              | `compose/asterisk-stage.test.mjs` (`as_stopped_post_ready`) & `compose/api-db-stage.test.mjs` (`db_cancel_stop_fail_hidden`) | Both mutations survived on `6f64add8c` → both caught (`exit=1`) by dedicated tests (post-ready cancel non-`stopped`/throw; cancel during `startApi` with `stopApi` failure)                                                                                 | `.local/voice-compose-dev23-review-claude2-6f64add8c/one.sh` (`2/2` caught)                               | None                                  |
| Rec #1: 9 other previously surviving guards                                        | `compose/asterisk-stage.test.mjs` (7 guards) & `compose/api-db-stage.test.mjs` (2 guards)                                    | All 9 survived on `6f64add8c` → all 9 caught (`exit=1`) covering pre-cancel, cancel-before-spawn, `stopGraceMs`/`readyTimeoutMs` forwarding, invalid driver, start/cancel throw, callback-not-invoked, invalid `dbRun`                                      | `.local/voice-compose-dev23-review-claude2-6f64add8c/one.sh` (`9/9` caught)                               | None                                  |
| Rec #2: `startApi`/`stopApi` self-bounding requirement undocumented                | `compose/README.md` ("Usage in `runHarness` / `run.mjs`")                                                                    | Undocumented → explicitly documents internal deadlines, `ctx.cancelled()`, and `DROP DATABASE` headroom below `releaseMs`                                                                                                                                   | Documentation update                                                                                      | Parent card implements real hooks     |
| Rec #3: Timeout budget (`asterisk: 25_000`, `releaseMs: 20_000`) under-provisioned | `compose/asterisk-stage.mjs` (`DEFAULT_ASTERISK_TIMEOUT_MS = 40_000`) & `compose/README.md` budget table                     | Below `asterisk/isolated/run.mjs` (`40_000`) and single `DROP` (`20_000`) → `acquireMs: 280_000` (`api_db: 200_000`, `asterisk: 40_000`, `worker: 25_000`, `provider: 15_000`), `callMs: 45_000`, `drainMs: 10_000`, `releaseMs: 35_000` (`880 s <= 900 s`) | Code-cited against `postgres-run.ts:54,130` & `isolated/run.mjs:114,579,580,629,640`                      | Parent card tunes from hosted timings |

| Acceptance                                                              | Source & verification                                                                                                                                                                                         | Status / remaining work                 |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Synchronous factories start nothing                                     | `createApiDbStageFactory`, `createAsteriskStageFactory` tests verify 0 callback invocations & sync option validation                                                                                          | Offline pass                            |
| Formal `runHarness` wiring with real `api_db` + `asterisk`              | Both suites run formal `runHarness` with real `api-db-stage.mjs`, real `asterisk-stage.mjs`, and real `asterisk/runtime.mjs`; only `worker`, `provider`, `driveCall`, and low-level I/O doubles are synthetic | Offline pass                            |
| `api_db` stops API before ending DB callback & awaiting outer promise   | Event-order assertions in happy path, `stopApi` failure, DB cleanup failure, and double-release tests                                                                                                         | Offline pass                            |
| DB cleanup failure fails run and is never `released`                    | Direct cleanup failure and reverse-unwind cleanup failure tests assert `release_failed`                                                                                                                       | Offline pass                            |
| `asterisk` rejects non-`ready` start and fails release on non-`stopped` | Real `build_rejected`, `pre_start_rejected`, `process_exited_before_ready`, `ready_timeout`, `process_authorization_mismatch`, `stop_timeout`, and injected non-`stopped` tests                               | Offline pass                            |
| Duplicate `runNamespaceHash` rejected in same process                   | Negative test runs two `runHarness` calls with the same hash; run 2 rejects `namespace_already_used` with 0 `spawn` calls and unwinds `api_db`                                                                | Offline pass                            |
| Cancel/timeout cleanup and single release                               | Pre-cancel, mid-migration cancel, mid-`startApi` cancel, `cancel_timeout`, post-ready cancel, 180 s/170 s+15 s timeouts, late arrival cleanup, and double `releaseResource` tests                             | Offline pass                            |
| Complete readback, never copied from `approvedScope`                    | Missing/drifted `dbRun.schema.migrationSha256` (even when spoofed) and single-field omission of all 19 pinned fields, each refused where it is due + cross-run namespace                                      | Offline pass                            |
| No DB URL/credentials in error output                                   | Redaction assertions across `result`, `formatReport(result)`, and `util.inspect(result, { depth: 8 })`                                                                                                        | Offline pass                            |
| `run.mjs` wiring unchanged                                              | Child-process CLI test still exits 2 with `status: "blocked"`, `firstFailure.reason: "missing_stage"`                                                                                                         | Offline pass                            |
| Independent review, CI, `dev` merge                                     | Draft PR targeting `dev`                                                                                                                                                                                      | Pending `Claude2` review, CI, and merge |

#### Handback to `VOICE-E2E-COMPOSE-001`

These offline results grant zero hosted or live acceptance credit. `DEV-24` to
`DEV-27` have delivered the `worker` stage, the readback, the offline check and the
wiring of the first three stages. At DEV-27 the outstanding work was as follows.
See [the DEV-29 update](#dev-29-integration-and-remaining-observations) for the current state.

1. The [fields without a source](./resource-readback.md#fields-without-a-source).
2. The real `provider` stage factory and `driveCall`.
3. The hosted jobs that call `run.mjs`. `DEV-26` connected only the
   [offline list](#pull-request-check-voice-e2e-compose-001-dev-26).
4. Hosted execution and external acceptance.

### The entry point and harness (`VOICE-E2E-COMPOSE-001-DEV-22`)

The starting `origin/dev` was `137ddad88dcf7b36e4a0444ca269d0971dc5ce21`. No
remote branch or open PR had a `run.mjs` or `run-harness.mjs`.
[`run-harness.test.mjs`](./run-harness.test.mjs) simulates the four resources and
the call. Selection, preflight, pins, lifecycle and real timers are the actual
modules. The command line cases start `run.mjs` itself. The signal cases call
its `main` in a child process, because only that can inject resources.

| Acceptance                              | Source                                                   | Evidence at `49e09537b`                                                                                                         | Not verified here                       |
| --------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| One entry point                         | `run.mjs` `main`, no resource option on the command line | Seven refused command lines and a start through a symlink print one JSON result and exit 2                                      | Real stages, driver and workflow        |
| Existing decisions reused               | `refusal`, `buildStage`, `runHarness`                    | Digest equals the one from `preflightHostedPlan`. A drifted package is refused by the real pin stage                            | Real readback                           |
| Real scheduler                          | `createMonotonicScheduler`                               | 200 concurrent 3 ms timers never fire early, cleared timers stay silent, a 25-day delay does not overflow                       | Timing on a hosted runner               |
| Refusal before acquisition              | `refusal`, stage checks                                  | Each missing stage, three candidate mismatches, four live variants and invalid inputs: no acquisition, ten `blocked` steps      | Live authorization, owned by the parent |
| Failure, timeout, cancellation, cleanup | `call`, `boundedRelease`, `finally`                      | First cause kept, each held resource released once in reverse. `SIGTERM` and `SIGINT` repeated during cleanup do not shorten it | Real teardown                           |
| Separate results, no live credit        | `result`, `callResultShape`, `formatReport`              | Four statuses reported apart, a claimed `livePasses` is refused, credentials in errors are not printed                          | Hosted and live acceptance              |

Node v22.23.2 on the development VM, offline. The new suite passed 62/62, all
of COMPOSE 1,156/1,156 (1,094 before this card), and case map, hosted plan and
discovery 85/85, each with exit 0 and zero skips. Before the implementation the
new file failed to load. Each of 27 single faults put into a copy of
`run.mjs` or `run-harness.mjs` then failed at least one test, while the unchanged
copy passed. `ci/discovery.mjs` selects the new suite. Pull request CI did not
run any `compose/*.test.mjs` at that time, because no workflow called
[`run-offline.mjs`](../ci/run-offline.mjs). One does since
[`DEV-26`](#pull-request-check-voice-e2e-compose-001-dev-26).

```sh
d=tests/e2e/voice-audio
timeout 60s node --test "$d/compose/run-harness.test.mjs"
timeout 100s node --test "$d"/compose/*.test.mjs
timeout 100s node --test "$d/case-map/case-map.test.mjs" "$d"/ci/{hosted-plan,discovery,discovery-paths}.test.mjs
```

After Claude's review, CI and merge to `dev`, `VOICE-E2E-COMPOSE-001` fills
`wiring` in `run.mjs` once ASTERISK, SCENARIO, LIVE-PROVIDER, FAULT and CI are
ready, adds PostGIS, media and live D2 execution to `voice-audio-e2e.yml` and runs the
ten smoke steps. These offline results count toward neither hosted nor live
acceptance.

### Delayed stage timers (`VOICE-E2E-COMPOSE-001-DEV-21`)

The [nine regression cases](./lifecycle-stage-deadline.test.mjs) call
[`runLifecycle`](./lifecycle.mjs) with synthetic resources. A wrapper around
`createManualScheduler` queues due callbacks while the clock advances.
The first three cases allow 5 ms for A and 100 ms for A and B together.
Test-only commit `6391318f1` reproduced both boundary failures on the unchanged
`origin/dev` baseline `149d6d74e78fff795588f6decae65692855053f2`.

| Check                                                     | Source                                    | Baseline → fix `8b56304d5`                                                                                        | Evidence                          | Remaining work                                        |
| --------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------- |
| A fulfills at 4, 5 or 6 ms                                | `raceStage` fulfillment and shared winner | All three started B and returned `ready` → only 4 ms does. Timer cleanup crossing 5 ms preserves a timely result. | Focused cases 1–4                 | Real scheduler in parent                              |
| Final B reaches its own or the shorter overall deadline   | `runLifecycle` effective deadline         | `ready` or `overall_deadline_elapsed` → B times out in both cases, with no handoff                                | Cases 5–6                         | Hosted resources in parent                            |
| C arrives late, observer and releases reject              | `lateHandled`, `settle`, `cleanupStack`   | Observer error won → C's timeout wins, C releases once, B then A unwind despite B's failure                       | Case 7                            | Real teardown in parent                               |
| Timer or cancellation wins first, observer and pin checks | `raceStage`, `createPinnedResourceStage`  | Original cause and one late release preserved                                                                     | Cases 8–9 and lifecycle/pin suite | Hosted readback in parent                             |
| Independent review and integration                        | PR #4263                                  | Codex approved `d24da14ff` before the W7 CI failure.                                                              | W7 recheck below                  | Codex review and CI on new head, then merge to `dev`. |

With Node v22.23.2, the original COMPOSE suite passed 1,085/1,085 (exit 0).
Running the same nine cases beside `lifecycle.mjs` from
`git show 149d6d74e:tests/e2e/voice-audio/compose/lifecycle.mjs` gave
4 passes and 5 failures (exit 1). At `8b56304d5` the focused tests passed
9/9, the lifecycle and resource pin tests passed 79/79 and COMPOSE passed
1,094/1,094 (each exit 0). The suites overlap. All runs had zero skips
and zero cancellations.

```sh
d=tests/e2e/voice-audio/compose
timeout 30s node --test "$d/lifecycle-stage-deadline.test.mjs"
timeout 30s node --test "$d"/lifecycle*.test.mjs "$d"/resource-pin*.test.mjs
timeout 30s node --test "$d"/*.test.mjs
```

`runHarness` now reaches this check through its one `runLifecycle` call, before
any smoke step, and reports `firstFailure`, `cleanup` and `lateArrivals`. The
parent retains hosted acceptance. No service or E2E run was used here.

#### W7 recheck after the first CI run

[Unit shard 1/4](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50739568438/job/156590957699)
failed on `d24da14ff20fbd0fc30c4f2ebd254981f320bfdc`. The W7 fixture lacked
the preflight and paired confirmation records, so `verifyStep` returned before
the receipt fault injection. The offline run reproduced all 25 failures
by name (14 passed, exit 1). [PR #4268](https://github.com/ajoe734/drts-fleet-platform/pull/4268)
fixed the fixture in `dev` commit `bdc5955a34c36902631ab49f0a3843e17495b085`.

The task branch incorporated `dev` at `fd2bfa0c7645c61114fbcca3b0373a38529f1023`.
Vitest 4.1.4 passed all 45 cases, including the 25 that failed in CI. The test uses a
mock pool. The COMPOSE implementation and tests were unchanged and passed
9/9, 79/79 and 1,094/1,094 again (all exit 0, zero skips or cancellations).

```sh
fault=tests/unit/voice-w7-rebook-pg-20261212/replacement-fault-observation.test.ts
timeout 90s env -u UV_BOOKING_TEST_DATABASE_URL node_modules/.bin/vitest run --maxWorkers=2 --reporter=verbose "$fault"
```

### Per-case D2 audio input and protocol contract (`VOICE-E2E-COMPOSE-001-DEV-20`)

The starting `origin/dev` was `f9595c652b596f07038f9b508ab29362677fe6e9`,
including #4223 (`VOICE-E2E-COMPOSE-001-DEV-19`). The
[regression tests](./smoke-d2-input-contract.test.mjs) derive all 15 unique
D2 case IDs directly from `buildSmokePlan(loadCaseMap())` (VA-B01 counted once
across steps 2 and 3) and derive feature capabilities and audio-ref partitions
from the formal map without hardcoding case lists or utterance IDs.

A baseline probe against unmodified `smoke-plan.mjs` at `f9595c652` deleted
`audio_input` or `provider_protocol_features` one case at a time across all
15 selected D2 cases: all 15 `audio_input` deletions and all 15
`provider_protocol_features` deletions still returned ten steps. The test-only
anchor commit `465d4eae6` failed 236 of 247 tests (11 passed, 0 skipped, exit
1). The fix anchor commit `539f5c169` replaced `requireD2Profile` and both
existing callers with `requireD2Prerequisites` backed by the frozen
`REQUIRED_CASES` snapshot and `sameSet` / `sameOrderedList`.

| Finding / Acceptance item                                                                                                     | Source & change                                                                                    | Before (`f9595c652` / `465d4eae6`) → After (`539f5c169`)                                                                                                                            | Command, exit code & evidence                                                                                 | Unverified scope                        |
| ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Formal ten-step plan & `not_run` status                                                                                       | [`smoke-plan.mjs`](./smoke-plan.mjs) `buildSmokePlan`, `loadSmokePlan`                             | Ten ordered `not_run` steps, input unmutated → identical plan, VA-R04 stays `d1_support` with `prerequisites.d2 === null`                                                           | `smoke-d2-input-contract.test.mjs` pass (exit 0)                                                              | Hosted `run.mjs` wiring & live calls    |
| Single-field deletion of `audio_input` or `provider_protocol_features` across 15 D2 cases                                     | `snapshotD2Prerequisites`, `requireD2Prerequisites`                                                | 15/15 `audio_input` + 15/15 `provider_protocol_features` accepted (10 steps) → 30/30 rejected with `case_id`                                                                        | Baseline node probe & `465d4eae6` (11 pass / 236 fail, exit 1) → `539f5c169` (247/247 pass, exit 0)           | Live audio playback/capture             |
| Ordered `utterance_refs`, strict boolean `needs_scenario_audio_trigger`, duplicates, sparse/inherited slots, cross-case swaps | `matchesRequiredD2AudioInput`, `sameOrderedList`                                                   | Reordering, duplicates, holes, inherited slots, cross-case swaps, flipped or non-boolean triggers accepted → all rejected with `case_id`                                            | Included in 247/247 focused run (exit 0, 0 skipped)                                                           | Real utterance WAV provenance           |
| Exact `provider_protocol_features` preserving formal `[]`                                                                     | `sameSet` in `requireD2Prerequisites`                                                              | Missing, inherited, mistyped, sparse, cross-case official (`tool_arguments_delta`), and unofficial values accepted → all rejected; formal `[]` preserved                            | Included in 247/247 focused run (exit 0, 0 skipped)                                                           | Live provider protocol telemetry        |
| Step 9 diagnostics, priority & D1 isolation                                                                                   | `requireProviderFaultScopePreserved` calling `requireD2Prerequisites(requiredRow, faultCaseError)` | VA-R06 missing input fields accepted → rejects with `invalid_provider_fault_case:provider_api_fault` and `case_id: "VA-R06"`; step 4 errors never mask step 9 / D1 / receipt errors | Related 308/308, smoke 1,015/1,015, COMPOSE 1,085/1,085, case-map + hosted-plan 40/40 (all exit 0, 0 skipped) | Hosted acceptance & real DB/PBX run     |
| Independent review, CI & dev merge back to parent                                                                             | Draft PR targeting `dev`                                                                           | Local anchor commits only → handoff to `Codex` on pushed candidate SHA                                                                                                              | `prettier`, `eslint --max-warnings=0`, `node --check` (exit 0)                                                | Codex review, hosted CI, merge to `dev` |

Run from the repository root in Bash with Node v22.23.2.

```sh
d=tests/e2e/voice-audio/compose
timeout 15s node --check "$d/smoke-plan.mjs" "$d/smoke-d2-input-contract.test.mjs"
timeout 30s node_modules/.bin/prettier --check "$d/smoke-plan.mjs" "$d/smoke-d2-input-contract.test.mjs" "$d/README.md"
timeout 60s node_modules/.bin/eslint "$d/smoke-plan.mjs" "$d/smoke-d2-input-contract.test.mjs" --max-warnings=0
timeout 30s node --test --test-reporter=tap "$d/smoke-d2-input-contract.test.mjs"
timeout 30s node --test --test-reporter=tap "$d"/smoke-{d1-outbox-isolation,d2-environment-contract,d2-profile-coverage,provider-fault-binding}.test.mjs
timeout 30s node --test --test-reporter=tap "$d"/smoke*.test.mjs
timeout 30s node --test --test-reporter=tap "$d"/*.test.mjs
timeout 30s node --test --test-reporter=tap tests/e2e/voice-audio/case-map/case-map.test.mjs tests/e2e/voice-audio/ci/hosted-plan.test.mjs
```

After independent Codex review and required CI on the same candidate and merge
to `dev`, `VOICE-E2E-COMPOSE-001` consumes this check automatically through
its existing `run.mjs` selection call to `loadSmokePlan()` or
`buildSmokePlan(caseMap)`. No workflow was changed, no runtime environment was
started, and these offline tests do not count as live calls or hosted
acceptance.

### Shared D2 environment (`VOICE-E2E-COMPOSE-001-DEV-19`)

The starting `origin/dev` was `a598ef10883c2c5223bbc285f4b554abc7f1fa23`,
including #4214 (`80f3b0794c3f794e2dee5c0f1650676cb9d50629`). The
[regression tests](./smoke-d2-environment-contract.test.mjs) call
`buildSmokePlan` with a fresh `loadCaseMap()` for each mutation. Each single
deletion of `input`, `rtp`, `transcoding_evidence`, `sip`, `capture`, `worker`,
`provider`, `database`, `carrier_pstn_required` or `dispatch_supply_when_needed`
returned ten steps on that baseline. All ten now raise the scope error.

| Input                                                                        | Original planner at `e94ed3a12` | Fix at `a1cd6f454`                                                  |
| ---------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------- |
| Formal profile or reordered evidence                                         | Ten ordered `not_run` steps     | Identical plan                                                      |
| Missing, inherited or array profile                                          | Two accepted                    | All rejected                                                        |
| Missing, inherited, null or array-wrapped top-level field                    | 41 of 44 accepted               | All rejected                                                        |
| Wrong scalar values or evidence supplied as text                             | 11 of 12 accepted               | All rejected                                                        |
| Array with RTP fields or a missing, inherited, mistyped or changed RTP field | 17 accepted                     | All rejected                                                        |
| Missing, duplicated, sparse, inherited, unknown or extra evidence            | 12 accepted                     | All rejected                                                        |
| Edit a previously valid input                                                | Changed channel count accepted  | Channel change and evidence deletion rejected, fresh profile intact |

Run from the repository root in Bash with Node v22.23.2.

```sh
d=tests/e2e/voice-audio/compose
timeout 30s node --test --test-reporter=tap "$d/smoke-d2-environment-contract.test.mjs"
timeout 30s node --test --test-reporter=tap "$d"/smoke-{d1-outbox-isolation,d2-profile-coverage,provider-fault-binding}.test.mjs
timeout 30s node --test --test-reporter=tap "$d"/smoke*.test.mjs
timeout 30s node --test --test-reporter=tap "$d"/*.test.mjs
timeout 30s node --test --test-reporter=tap tests/e2e/voice-audio/{case-map/case-map,ci/hosted-plan}.test.mjs
```

The focused file passed 7 and failed 84 at the test-only commit (exit 1).
All 84 failures were missing exceptions. At the fix, it passed 91/91.
The existing per-case profile, VA-R04 outbox isolation and step 9 fault
tests passed 217/217. Smoke passed 768/768 and COMPOSE including smoke
passed 838/838. Case-map and offline hosted-plan passed 40/40. All five
commands exited 0 at the fix. Both versions skipped zero tests.

After independent Codex review and CI on the same candidate and merge to
`dev`, `VOICE-E2E-COMPOSE-001` can use the check at its `run.mjs` selection
stage through `loadSmokePlan()` or `buildSmokePlan(caseMap)`. The parent
retains hosted execution, paid calls and external acceptance.

### D2 prerequisites by case (`VOICE-E2E-COMPOSE-001-DEV-17`)

The starting `origin/dev` was `70d9d0ef2019c08dd31622cfb515890e578d1049`,
including #4204 (`09afe396717c1e8d9f26724678457b87ab38fe30`). The
[regression tests](./smoke-d2-profile-coverage.test.mjs) deduplicate
`loadCaseMap().smoke` by `d2_case_ids`, reload the formal map for every
mutation and call `buildSmokePlan`. Step 1 has no D2 cases. Steps 2 and 3
share VA-B01.

Each cell shows the planner's decision before → after changing the code.
The second mutation sets only `profile` to `D2_deterministic_media_only`.

| Step    | Case                    | Null D2 prerequisites | Deterministic profile |
| ------- | ----------------------- | --------------------- | --------------------- |
| 2 and 3 | VA-B01                  | accept → reject       | accept → reject       |
| 4       | VA-C04                  | accept → reject       | accept → reject       |
| 5       | VA-G01                  | accept → reject       | accept → reject       |
| 5       | VA-G04                  | accept → reject       | accept → reject       |
| 5       | VA-G05                  | accept → reject       | accept → reject       |
| 6       | VA-M01                  | accept → reject       | accept → reject       |
| 6       | VA-M02                  | accept → reject       | accept → reject       |
| 7       | VA-H01                  | accept → reject       | accept → reject       |
| 7       | VA-H04                  | accept → reject       | accept → reject       |
| 7       | VA-H08                  | accept → reject       | accept → reject       |
| 8       | VA-R09                  | accept → reject       | accept → reject       |
| 9       | VA-R06                  | reject → reject       | reject → reject       |
| 10      | VA-B02                  | accept → reject       | accept → reject       |
| 10      | VA-B03                  | accept → reject       | accept → reject       |
| 10      | VA-B04                  | accept → reject       | accept → reject       |
| All     | Invalid inputs accepted | 14 → 0                | 14 → 0                |

Missing profiles, array-wrapped strings and evidence levels used as profiles
each went from 14 accepted to zero. VA-B01 and VA-R06 also reject missing
D2 keys, arrays carrying a profile and inherited profiles. VA-R06 now reports
its ID even when the variant is missing. Step 9 scope, support, case and
variant errors still take priority over a bad step 4 profile. Both versions
kept all ten steps, cases, support and variants at `not_run` with formal
and reordered inputs.

```sh
timeout 30s node --test --test-reporter=tap tests/e2e/voice-audio/compose/smoke-d2-profile-coverage.test.mjs
timeout 30s node --test tests/e2e/voice-audio/compose/smoke*.test.mjs
timeout 30s node --test tests/e2e/voice-audio/compose/*.test.mjs
timeout 30s node --test tests/e2e/voice-audio/case-map/case-map.test.mjs tests/e2e/voice-audio/ci/hosted-plan.test.mjs
```

Node v22.23.2 ran the focused file at `7ecc1f656` (12 passed, 75 failed,
exit 1) and `a383f41e0` (87 passed, exit 0). The original failures comprise
74 accepted inputs and one missing VA-R06 error ID. At `a383f41e0` all smoke
tests passed 644/644, COMPOSE including smoke passed 714/714 and case-map
plus offline hosted-plan passed 40/40. All three commands exited 0.
No tests were skipped.

After independent Codex review and CI on the submitted SHA and merge to
`dev`, `VOICE-E2E-COMPOSE-001` picks up validation through its existing
`run.mjs` selection call to `loadSmokePlan()` or `buildSmokePlan(caseMap)`.
The parent still owns hosted authorization and per-case execution evidence.
These offline tests grant no hosted acceptance credit.

### Evidence levels by case (`VOICE-E2E-COMPOSE-001-DEV-16`)

The [regression tests](./smoke-evidence-level-coverage.test.mjs) change
one row per fresh copy of `loadCaseMap()` and call `buildSmokePlan`.
The starting `origin/dev` was `44b8658d0`, including #4199 (`15312b324`).
With Node v22.23.2 the test-only commit `d887857f2` passed 46 and failed
117 (exit 1). The fix at `773fe9f36` passed all 163 (exit 0). Neither run
skipped any tests.

Each cell counts **invalid inputs accepted per case** before → after.
Deletion and replacement each try every level once. A replacement uses
a different real level at the same array length. VA-B01 counts once.

| Step                     | Cases                  | D2 alone | Add D4 | Delete one | Replace one |
| ------------------------ | ---------------------- | -------- | ------ | ---------- | ----------- |
| 2 and 3                  | VA-B01                 | 1 → 0    | 1 → 0  | 3 → 0      | 3 → 0       |
| 4                        | VA-C04                 | 1 → 0    | 1 → 0  | 3 → 0      | 3 → 0       |
| 5                        | VA-G01, VA-G04, VA-G05 | 1 → 0    | 1 → 0  | 3 → 0      | 3 → 0       |
| 6                        | VA-M01, VA-M02         | 1 → 0    | 1 → 0  | 3 → 0      | 3 → 0       |
| 7                        | VA-H01, VA-H04, VA-H08 | 1 → 0    | 1 → 0  | 3 → 0      | 3 → 0       |
| 8                        | VA-R09                 | 1 → 0    | 1 → 0  | 3 → 0      | 3 → 0       |
| 9                        | VA-R06                 | 1 → 0    | 0 → 0  | 2 → 0      | 2 → 0       |
| 10                       | VA-B02, VA-B03, VA-B04 | 1 → 0    | 1 → 0  | 3 → 0      | 3 → 0       |
| Total across 15 D2 cases |                        | 15 → 0   | 14 → 0 | 44 → 0     | 44 → 0      |

Both versions kept all ten steps, cases, support and variants at `not_run`
with reordered levels. Both rejected removal or substitution of either
VA-R04 level, promotion to D2, duplicates and sparse lists. Removing a
VA-C04 level alongside a missing D2 on VA-B01 or VA-R06 preserved the
receipt or provider fault error respectively.

```sh
d=tests/e2e/voice-audio
timeout 30s node --test --test-reporter=tap "$d/compose/smoke-evidence-level-coverage.test.mjs"
for file in "$d"/compose/smoke*.test.mjs; do timeout 30s node --test "$file" || exit 1; done
timeout 30s node --test "$d"/compose/smoke*.test.mjs
timeout 30s node --test "$d"/compose/*.test.mjs
timeout 30s node --test "$d/case-map/case-map.test.mjs" "$d/ci/hosted-plan.test.mjs"
```

All eight existing smoke files passed (394 tests). Approval coverage had
89, case coverage 57, formal case coverage 15, plan 21, provider fault
binding 97, receipt binding 52, required checks 35 and variant ownership 28.
All smoke files passed 557/557, COMPOSE including smoke passed 627/627,
and case-map plus offline hosted-plan passed 40/40 (exit 0, zero skipped).

After Codex review and CI on the same candidate and merge to `dev`,
`VOICE-E2E-COMPOSE-001` picks up the check in its existing `run.mjs`
selection stage through `loadSmokePlan()` or `buildSmokePlan(caseMap)`.
Hosted execution and acceptance remain with the parent task.

### D2 approval coverage (`VOICE-E2E-COMPOSE-001-DEV-14`)

The [coverage tests](./smoke-approval-coverage.test.mjs) enumerate the D2
case IDs returned by [`buildSmokePlan`](./smoke-plan.mjs), count VA-B01
once and remove one key per fresh copy of the formal input. The starting
`origin/dev` was `a16316f1ea3149898feb359a96a7edc73d48cd65`, with the
same planner and case map as #4184 (`32a451c3d`). The test-only commit
`722bfac1c` reproduces the original behavior. Node v22.23.2 ran all 89
tests there (11 passed, 78 failed, exit 1) and at `b42fd2c7f` (89 passed,
0 failed, exit 0). Neither run skipped any tests.

| Input                                                                                              | Original result                                  | Result with `requireD2Approvals`                                         |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------ |
| Formal plan and reordered keys                                                                     | Ten `not_run` steps with all role-specific lists | Same lists in supplied order                                             |
| VA-B01 without `live_provider_budget`                                                              | Selected in steps 2 and 3                        | `missing_approval:VA-B01:d2`                                             |
| All 75 single deletions across 15 cases, including the example above                               | 71 accepted, 4 rejected                          | 75 rejected, preserving the VA-B01 receipt error and three VA-R06 errors |
| D3 substitution, duplicate replacement, Geo/SIP swap, catalog alias, empty list and two extra keys | All seven accepted                               | All seven rejected                                                       |
| Missing step 4 approval alongside a check, D1, timeout variant or catalog error                    | Four specific diagnostics                        | Same four diagnostics                                                    |

```sh
d=tests/e2e/voice-audio
timeout 30s node --test --test-reporter=tap "$d/compose/smoke-approval-coverage.test.mjs"
timeout 30s node --test "$d"/compose/smoke*.test.mjs
timeout 30s node --test "$d"/compose/*.test.mjs
timeout 30s node --test "$d/case-map/case-map.test.mjs"
timeout 30s node --test "$d/ci/hosted-plan.test.mjs"
```

The smoke suite passed 379/379. The full COMPOSE suite passed 449/449,
including smoke. Case-map passed 30/30 and offline hosted-plan passed
10/10. Each regression command exited 0 with zero skipped. After Codex
review, CI and merge to `dev` on the submitted candidate, the parent task
uses the existing `loadSmokePlan()` or `buildSmokePlan(caseMap)` call in
its selection stage. Hosted execution and acceptance remain with the parent.

### Required smoke checks (`VOICE-E2E-COMPOSE-001-DEV-13`)

The [regression tests](./smoke-required-checks.test.mjs) call
`buildSmokePlan` on fresh case maps. Node v22.23.2 ran the same 35 tests
against the original module from `66ee69736` (includes `cc65d9ce6`) and
the fix at `1c774c703`. The original passed 11 and failed 24 (exit 1).
The fix passed all 35 (exit 0). Both runs skipped zero tests.

| Input                                                         | Original result                  | Corrected result                           |
| ------------------------------------------------------------- | -------------------------------- | ------------------------------------------ |
| Reverse the input steps                                       | Ten ordered steps, all `not_run` | Same checks and statuses                   |
| Remove one required check at a time                           | 21 accepted, 6 rejected          | 27 rejected, original six errors preserved |
| Swap step 2 confirmation and step 3 dispatch readback         | Accepted                         | Rejected at step 2                         |
| Replace step 7 teardown with a duplicate                      | Accepted                         | Rejected at step 7                         |
| Add a valid step 2 receipt reference to step 4                | Accepted                         | Accepted with reordered checks             |
| Replace a step 4 check with that reference                    | Accepted                         | Rejected at step 4                         |
| Omit a step 4 check alongside a variant, case or step 9 error | Specific error for each conflict | Same three errors                          |

The first checkpoint (`d77917b3f`) masked those last three errors with
`missing_checks:barge_in`. The fix keeps step 9 validation inside
`requireProviderFaultScopePreserved` and checks the remaining steps at
the end of `buildSmokePlan`.

```sh
timeout 30s node --test tests/e2e/voice-audio/compose/smoke-required-checks.test.mjs
timeout 30s node --test tests/e2e/voice-audio/compose/smoke*.test.mjs
timeout 30s node --test tests/e2e/voice-audio/compose/*.test.mjs
timeout 30s node --test tests/e2e/voice-audio/case-map/case-map.test.mjs tests/e2e/voice-audio/ci/hosted-plan.test.mjs
```

The smoke suite passed 290/290. The full COMPOSE directory passed 360/360,
including smoke. The case-map and offline hosted-plan tests passed 40/40.
Each command exited 0 with zero skipped. Codex review, CI and merge to
`dev` are tracked against the submitted candidate separately.

### Lifecycle and resource checks

```sh
d=tests/e2e/voice-audio/compose
timeout 30s node --test "$d/lifecycle-final-deadline.test.mjs"
timeout 30s node --test "$d"/lifecycle*.test.mjs "$d"/resource-pin*.test.mjs
timeout 30s node --test "$d"/*.test.mjs
timeout 90s node --expose-gc --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 15s node --check "$d/lifecycle.mjs"
timeout 15s node --check "$d/lifecycle-final-deadline.test.mjs"
timeout 30s node_modules/.bin/prettier --check "$d"
timeout 60s node_modules/.bin/eslint "$d" --max-warnings=0
git diff --check origin/dev...HEAD
```

### Final handoff regression (`VOICE-E2E-COMPOSE-001-DEV-8`)

The [seven cases](./lifecycle-final-deadline.test.mjs) call
[`runLifecycle`](./lifecycle.mjs) with immediate synthetic resources,
`createManualScheduler()`, a 20 ms stage timeout and a 10 ms overall budget.
Node v22.23.2 loaded the original module from `git show b3c3cfd6e:tests/e2e/voice-audio/compose/lifecycle.mjs`
for the comparison. The focused run went from 4 passed and 3 failed (exit 1)
to 7 passed (exit 0) at `a99325e99`. No cases were skipped.

| Check                                                          | Original result               | Corrected result                                                                                                        |
| -------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Async final observer at 9, 10 and 11 ms                        | All three returned `ready`    | Only 9 ms transfers ownership. At 10 and 11 ms the run fails and releases once.                                         |
| Two observers spend 4 and 6 ms from a 50 ms start              | Returned `ready` at 60 ms     | Both snapshots stay isolated. Cleanup attempts B then A once each and records B's release error separately from expiry. |
| Cancellation, observer rejection and prior acquisition failure | Original first cause retained | Same reasons and error identities after expiry.                                                                         |

The lifecycle and resource pin tests passed 70/70 and the full COMPOSE
directory passed 91/91 (exit 0). The broader voice run passed 1,262 and
failed 10 (exit 1, zero skipped). The same ten [media receipt tests](../ci/media-receipt.test.mjs)
failed on the baseline. [The existing diagnosis](../ci/upload-summary.md)
describes the JSON array passed to a track analyzer requiring `Uint8Array`.

After Codex review, required CI and merge to `dev`, `VOICE-E2E-COMPOSE-001`
uses this check through the same `run.mjs` call to `runLifecycle` before
starting the call timeline. Hosted acceptance stays with that parent task.

### Original verification (`VOICE-E2E-COMPOSE-001-DEV-2`)

18 `node --test` cases in `lifecycle.test.mjs` cover: normal completion with
idempotent `dispose()`; a plain `acquire` rejection stopping the next stage
and cleaning up in reverse order; the minimal counterexample from this card's
brief (stage A acquired, stage B times out and only resolves afterward while
A's own cleanup simultaneously fails — stage C never starts, the recorded
failure stays B's timeout, and B's late resource is still reclaimed); a late
arrival that itself fails; mid-stage cancellation with a repeated, idempotent
`cancel()`; one resource's cleanup failure not blocking the rest; two
concurrent runs sharing one scheduler never touching each other's resources;
direct reuse of the real `smoke-plan`/`asterisk readiness` contracts as a
stage gate (missing or forged evidence stops the run); `loadSmokePlan()`'s
ten selections and order unchanged after importing this module; the overall
deadline bounding a stage's longer own timeout; and a stage reached after the
overall deadline already elapsed being skipped without ever starting. Running
`lifecycle.test.mjs` together with the full `tests/e2e/voice-audio/*/*.test.mjs`
suite (273 cases) confirms no interference with `smoke-plan.test.mjs`'s own
ten-selection assertions or any other existing suite. Prettier and ESLint
(`--max-warnings=0`) both ran directly in this worktree and passed, with no
dependency-link workaround needed.

| Acceptance                                                                                                                                               | Implementation                                                                                                                                    | Pending evidence                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Direct reuse of merged smoke-plan/readiness contracts; missing version/readiness evidence forbids proceeding                                             | Tests wire real `buildSmokePlan`/`judgeReadiness` as a stage's `acquire`; a rejection there stops the run before the next stage                   | —                                                                                 |
| Staged and overall deadlines both bounded; timeout/cancel never starts the next stage; late return never overwrites the first failure                    | `stageDeadlineMs = min(now+stage.timeoutMs, overallDeadlineMs)`; `firstFailure` set once; `lateHandled` never calls `recordFailure`               | —                                                                                 |
| Partial-failure cleanup in reverse acquisition order; repeated cancel never double-releases; no cross-run cleanup                                        | `cleanupStack` reverse iteration; `createLifecycleCancellation`'s idempotent `cancel()`; `createDisposer`'s cached promise; no module-level state | —                                                                                 |
| Time-bounded offline tests for normal completion, partial failure, timeout, cancel, cleanup failure, cross-run isolation; ten smoke selections unchanged | 18 cases above, all pure/offline against a manual scheduler; combined run with the full existing suite                                            | —                                                                                 |
| No new entry point, registry or workflow; no hosted-pass claim; merges after same-candidate CI and independent review                                    | Only `lifecycle.mjs`/`lifecycle.test.mjs`/`README.md` added; no CLI, no workflow wiring, no claim of a hosted run in this document                | Claude's independent review, GitHub CI and dev merge on the handoff candidate SHA |
