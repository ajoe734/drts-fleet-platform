# Frozen scope vs. actually acquired resource, before COMPOSE starts a call

`VOICE-E2E-COMPOSE-001-DEV-3`, `-DEV-4`, `-DEV-6` and `-DEV-25` under `VOICE-E2E-COMPOSE-001`
([execution plan](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
§§2 and 3.2). The original card owns the single `run.mjs` entry point and hosted
acceptance. Before starting a call, COMPOSE must check acquired resources
against the controller's approved `run.scope`. Any drift stops the run and
triggers cleanup.

The pin module never starts Asterisk, a provider session, PostgreSQL, Docker or a
browser, never resolves a real digest or image itself, and never defines a
second scope/resource registry, smoke selection or entry point. It never
changes [`smoke-plan.mjs`](./smoke-plan.mjs), [`lifecycle.mjs`](./lifecycle.mjs),
[`evidence/format.mjs`](../evidence/format.mjs),
[`evidence/validate.mjs`](../evidence/validate.mjs), the original card or its
candidate.

## Scope: comparing frozen vs. observed, not defining either

[`lifecycle.mjs`](./lifecycle.mjs) already bounds, orders and cleans up an
arbitrary set of `{ id, acquire, release, timeoutMs }` stages; it has no
opinion on what a stage's `acquire` should actually check before returning a
resource. [`../evidence/format.mjs`](../evidence/format.mjs)'s `scopeShape`
already defines exactly what a frozen `run.scope` looks like (candidate SHA,
API/Worker image digests, PBX package digest and module manifest, DB schema
version and migration SHA-256, fixture/data/config/corpus/prompt/tool-schema
SHA-256, provider/model/region/protocol, audio profile, run namespace hash,
...); nothing in this repository compares that frozen scope to what a run
actually acquired. That comparison is this module's only job:

- `compareResourcePins(approvedScope, observedResources, dueFields)` is the pure,
  synchronous comparison. `approvedScope` is the real `run.scope` (already
  `scopeShape`-valid); `observedResources` is whatever the original card's
  own resource acquisition independently read back for this run — never a
  copy of `approvedScope`.
- `createPinnedResourceStage(...)` wraps one resource's own
  `acquire`/`release` pair with that comparison so it plugs directly into
  `runLifecycle`'s existing stage contract, with no change to `lifecycle.mjs`
  itself.

Reused, not rebuilt: `RESOURCE_PIN_FIELDS`' scalar fields are validated with
`format.mjs`'s own exported `commitSha`/`hash`/`slug` validators;
`pbxModuleManifest` is compared via `format.mjs`'s own `controlledArtifact`;
`audioProfile` is compared structurally via the same `manifestSha256` digest
the rest of this suite already uses for every other canonical digest. The
only new literal is a one-line `sha256:<64 hex>` image-digest pattern, kept
local because `format.mjs` keeps that same pattern private to `scopeShape` —
`tools/voice-d2-live-provider/cli.mjs` already duplicates the identical
literal for the same reason, so this is precedented, not a rebuilt schema.

## The comparison contract

```js
import { compareResourcePins } from "./resource-pins.mjs";

const verdict = compareResourcePins(
  approvedScope,
  observedResources,
  dueFields, // all 19 unless given
);
// { consistent: boolean, reason: string | null, fields: Record<string, { status }> | null }
```

- **No actual observation at all** — `observedResources` is not a plain
  object (acquisition never produced a reading) — is reported as the
  top-level `reason: "no_observation"` with `fields: null`. This is distinct
  from any individual field being `missing`: it means the caller never even
  tried, or never got anything back.
- **Per field**, once an observation object exists, each compared field gets
  its own `{ status }`:
  - `"match"` — present, well-formed, and equal to the frozen value.
  - `"mismatch"` — present and well-formed, but not equal to the frozen
    value. This is both "wrong version" (e.g. a different `schemaVersion`)
    and "hash mismatch" (e.g. a different `apiImageDigest`); both are just an
    unequal frozen-vs-observed pair, so there is one status for both.
  - `"missing"` — absent, or present but not even a plausible reading for
    that field's own format (e.g. a `migrationSha256` that is not a 64-hex
    digest at all). A malformed observation is never read as a coincidental
    match, and it is never filled in from `approvedScope`.
  - `"cross_run"` — **only** for `runNamespaceHash`: the observed resource
    was read back from a different execution's namespace. Reusing the same
    "belongs to a different execution (`runNamespaceHash` mismatch)" signal
    [`asterisk/readiness.mjs`](../asterisk/readiness.mjs) already checks for
    build/pre-start/in-call/post-hangup evidence.
  - `"not_due"` — absent, and not in `dueFields`. It is no rejection and no match.
    `consistent` then only says that nothing was refused so far.
- `result.reason` is fixed at the **first** rejected field, in a stable
  field order (`runNamespaceHash`, then `RESOURCE_PIN_FIELDS` in the order
  below, then `pbxModuleManifest`, then `audioProfile`), formatted
  `"<field>_<status>"`. It is never replaced once set, and `result.fields`
  still records every field's own status so a caller can see every drift,
  not only the first.

`RESOURCE_PIN_FIELDS` is exactly the brief's enumerated set of 16 scalar
resource-identity fields: `candidateSha`, `apiImageDigest`,
`workerImageDigest`, `pbxPackageDigest`, `schemaVersion`, `migrationSha256`,
`fixtureSha256`, `dataSha256`, `configSha256`, `corpusSha256`,
`promptSha256`, `toolSchemaSha256`, `provider`, `model`, `region`,
`protocol`. `pbxModuleManifest`, `audioProfile` and `runNamespaceHash` are
compared alongside them but are not in that list because each needs its own
comparison shape (a controlled-artifact reference, a nested literal object,
and the cross-run signal, respectively). Budget and authorization fields
(`costCeilingUsdMicros`, `executionAuthorization`, `budgetReservation`,
`pricingSha256`, ...) are deliberately **not** compared here — that judgment
already belongs to [`provider/preflight.mjs`](../provider/preflight.mjs) and
[`ci/hosted-plan.mjs`](../ci/hosted-plan.mjs), and this module adds no second
copy of it.

## When each field is due

A stage can only read what is running by then. When `api_db` is acquired there is
no PBX, Worker or provider yet, so 12 of the 19 fields have no source.

| Field                            | Before its stage | From its stage on, at every later stage too |
| -------------------------------- | ---------------- | ------------------------------------------- |
| Absent                           | `not_due`        | Refused, `missing`                          |
| Present and equal                | `match`          | `match`                                     |
| Present and different            | Refused          | Refused                                     |
| Present and unusable, `null` too | Refused          | Refused                                     |

- **One table.** `FIELD_STAGES` in
  [`resource-readback.mjs`](./resource-readback.md#where-each-field-comes-from) gives
  each field the first stage that can read it. That is the stage at which it is due.
- **Nothing left out.** `dueFieldsByStage` turns the table into the list for each
  stage and throws unless all 19 fields have one. `run-harness.mjs` calls it on
  import. The lists add up, so `provider` compares all 19 after SIP negotiation and before the peer processes caller input.
- **Set by `runHarness`.** It passes `dueFields` to `createPinnedResourceStage`. A
  stage factory is not told the list, and one that it returns is ignored.
- **The run's own namespace.** `runNamespaceHash` is due from `api_db` on, so every
  stage compares it. A `dueFields` without it is refused.
- **The default is strict.** Without `dueFields`, both functions compare all 19.

## Wiring one resource into `runLifecycle`

```js
import { createPinnedResourceStage } from "./resource-pins.mjs";
import { runLifecycle } from "./lifecycle.mjs";

const stage = createPinnedResourceStage({
  id: "api_db",
  timeoutMs: 30_000,
  approvedScope: run.scope,
  acquireResource,
  releaseResource,
  observeResources,
  dueFields, // as `runHarness` sets it, all 19 unless given
});

const result = await runLifecycle({
  runId,
  stages: [stage, ...laterStages],
  scheduler,
  overallTimeoutMs,
});
```

`createPinnedResourceStage` fixes the baseline **when the stage is built**.
It validates the supplied scope with `scopeShape`, deep-copies the entire
scope with `structuredClone`, then validates the private snapshot with the
same schema. This preserves the plain-object check and catches required
fields lost during copying. `dueFields` is checked and copied as well. The
constructor neither modifies nor freezes the caller's objects. Callbacks have no
access to the snapshot.

Every `acquire` passes that snapshot and the independent observation to
`compareResourcePins`. Editing the original `configSha256`, a nested
`pbxModuleManifest` or another scope field after construction has no effect,
including while `acquireResource` or `observeResources` is pending. Build
a new stage for a newly approved scope. Calling `compareResourcePins`
directly still compares its two arguments synchronously.

`createPinnedResourceStage` never defines what a database or PBX channel is;
`acquireResource`/`releaseResource` stay the original card's own stage
functions (e.g. `api-db/postgres-run.ts`'s `withVoiceAudioDatabase`-style
acquire/release, the Asterisk ARI channel/bridge/ExternalMedia lifecycle, the
provider session). `observeResources` is the original card's own independent
readback of what was actually acquired — never a copy of `approvedScope`,
or the comparison would always trivially pass.

What happens on drift, entirely via `lifecycle.mjs`'s own existing contract:

1. The wrapped `acquire` calls the real `acquireResource`, then
   `observeResources`, then `compareResourcePins`.
2. If `observeResources` itself throws, or the comparison is not
   `consistent`, the just-acquired resource is released **once** (never
   retried), right there (`releaseResource(resource, { lateArrival: false })`),
   and `acquire` rejects with a `ResourcePinDriftError` carrying `stageId`,
   `reason`, the full per-field `fields` record (or `null` for
   `no_observation`), optional `cause` (when `observeResources` threw),
   `releaseStatus` (`"released"` or `"release_failed"`, reusing
   `lifecycle.mjs`'s cleanup vocabulary; `null` when constructed without a
   release outcome), and `releaseError` (a non-enumerable own property matching
   `Error`'s `cause` containing the thrown/rejected release error or `null`).
   In-process callers still read `error.releaseError` directly alongside
   `error.releaseStatus`, while `JSON.stringify(result.firstFailure)` and
   `JSON.stringify(result.lateArrivals)` retain `stageId`, `reason`, `fields`,
   and `releaseStatus` without serializing raw `releaseError` or `cause`
   payloads (paths, codes, or thrown strings). If `releaseResource` itself
   throws or rejects, it never overwrites the primary `ResourcePinDriftError` —
   both on normal failure (`result.firstFailure.error`) and on late completion
   after timeout (`result.lateArrivals[i].error` with `status: "late_failed"`).
   `error.message` stays strictly `resource_pin_drift:<stageId>:<reason>` and
   never prints raw sensitive values or raw error text.
3. `runLifecycle` sees an ordinary `acquire` rejection: this stage is
   reported `failed`, every later stage is reported `skipped` and its own
   `acquire` is **never called** ("subsequent call stages execute zero
   times"), and every earlier stage's already-acquired resource is released
   through `runLifecycle`'s own reverse-order cleanup — exactly once, since
   the drifted stage was never pushed onto the acquired stack.
4. On a normal run where no stage refuses its observation, `runLifecycle`
   reports `status: "ready"` and `result.dispose()` releases every resource
   exactly once, in reverse order, idempotently on a repeated call — all
   unchanged `lifecycle.mjs` behavior this module only rides on top of.

## Drift-release dual diagnostics verification (VOICE-E2E-COMPOSE-001-DEV-6)

The starting `origin/dev` was `74534bd705fe938cea150376f76ac97a7d835a32`.
Previously, `createPinnedResourceStage` ran a bare
`await releaseResource(resource, { lateArrival: false });` before throwing
`ResourcePinDriftError`; when `releaseResource` threw or rejected, it replaced
the primary drift verdict. The bare overwrite path was removed in
[`resource-pins.mjs`](./resource-pins.mjs): `releaseResource` is still called
once (no retry, no new entry point), its outcome is captured as
`releaseStatus` / `releaseError` on `ResourcePinDriftError`, and
`observeResources` errors stay separately on `error.cause`.

In Codex2 R1 review of PR #4120 (`97cc1c7b52cb5e890eaa9242b9f7c07089507f37`,
generation `b2963d9ba9034740b85515d186fcf943`), finding **F1** caught that
`this.releaseError = ...` made `releaseError` an enumerable own property, so
`JSON.stringify(result.firstFailure)` and `JSON.stringify(result.lateArrivals)`
serialized raw release error properties (such as `path` or a rejected string).
In R2 (`d6dd2f1550d109c9c20d7b4e5f7094d35fcd0d6f`, generation
`48405e79dc364670982c5add4a1a73eb`), `ResourcePinDriftError` defines
`releaseError` via `Object.defineProperty` with `enumerable: false` (matching
`Error`'s own `cause` descriptor; writable and configurable), keeping direct
in-process access to `error.releaseError`, `error.releaseStatus`, `error.cause`,
and the drift verdict while keeping serialized JSON reports free of raw error
payloads. `Codex` R2 review approved `d6dd2f1550d109c9c20d7b4e5f7094d35fcd0d6f`.

Clean-branch trailer recovery: PR #4120 (`gemini/voice-e2e-compose-001-dev-6`,
candidate `d6dd2f1550d109c9c20d7b4e5f7094d35fcd0d6f`) failed the required CI
`Commit trailers` gate (`CI` run `50604779816`, job `156147704208`) because both
published commits (`97cc1c7b52cb` and `d6dd2f1550d1`) used `fix(voice-e2e): ...`
subjects instead of matching `<TASK-ID>: <summary>` (or `fix(<TASK-ID>): ...`).
Per `docs/ops/branch-strategy.md` §11.4, `gemini/voice-e2e-compose-001-dev-6`
and PR #4120 are preserved untouched (no amend, rebase, reset, or force-push).
The exact `Codex`-approved `resource-pins.mjs` and
`resource-pin-release-failure.test.mjs` are re-applied unchanged onto fresh
branch `gemini/voice-e2e-compose-001-dev-6-v2` based on latest `origin/dev`
(`b5b66125f50d15933336d0d75172b365500e4e26`; zero changes to the three scoped
files since `74534bd705fe938cea150376f76ac97a7d835a32`), with a single
trailer-compliant commit.

The offline regressions live in
[`resource-pin-release-failure.test.mjs`](./resource-pin-release-failure.test.mjs)
and run through the real `createPinnedResourceStage` and `runLifecycle` with
`createManualScheduler(0)` and synthetic `validScope()` fixtures (no live
services, Docker, PBX, database, browser, or real sensitive values).

```sh
d=tests/e2e/voice-audio/compose
timeout 30s node --test --test-reporter=tap "$d/resource-pin-release-failure.test.mjs"
timeout 30s node --test --test-reporter=tap "$d"/*.test.mjs
timeout 90s node --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 15s node --check "$d/resource-pins.mjs"
timeout 15s node --check "$d/resource-pin-release-failure.test.mjs"
timeout 30s node_modules/.bin/prettier --check "$d"
timeout 60s node_modules/.bin/eslint "$d" --max-warnings=0
git diff --check
env -u COMMIT_TRAILER_BYPASS python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD
python3 tools/ci/git/check_staged_generated_files.py --range origin/dev HEAD
```

With Node `v22.23.2`:

- Baseline `74534bd705fe938cea150376f76ac97a7d835a32` with the R1 7-case test
  file: 7 tests, 2 pass, 5 fail, 0 cancelled, 0 skipped (exit 1). Cases 1, 2, 3
  and 5 failed because the release error overwrote `ResourcePinDriftError`; case
  4 failed because `releaseStatus` was `undefined`. In Codex R2 review, this was
  independently reproduced via `git show` against `74534bd705fe938cea150376f76ac97a7d835a32`
  (2 pass, 5 fail, 0 skipped, exit 1); the earlier R1 TAP file is not present in
  the canonical supervisor `.local/` directory.
- R1 `97cc1c7b52cb5e890eaa9242b9f7c07089507f37` with the R2 10-case test file
  (reproducing F1 before editing `resource-pins.mjs`): 10 tests, 7 pass, 3 fail,
  0 cancelled, 0 skipped (exit 1). Cases 8, 9 and 10 failed because
  `releaseError` was enumerable on `ResourcePinDriftError` (and JSON reports
  leaked synthetic marker strings). TAP (canonical supervisor workspace):
  `.local/voice-e2e-compose-001-dev-6/97cc1c7b5-f1-repro.tap`.
- R2 (`d6dd2f1550d109c9c20d7b4e5f7094d35fcd0d6f`) prior run: 10/10 release-failure
  pass (`.local/voice-e2e-compose-001-dev-6/fixed-release-failure-r2.tap`), 78/78
  compose pass (`.local/voice-e2e-compose-001-dev-6/compose-regression-r2.tap`).
- Clean-branch v2 (`gemini/voice-e2e-compose-001-dev-6-v2`, based on
  `b5b66125f50d15933336d0d75172b365500e4e26`) `resource-pin-release-failure.test.mjs`:
  10 tests, 10 pass, 0 fail, 0 cancelled, 0 skipped (exit 0). TAP (canonical
  supervisor workspace):
  `.local/voice-e2e-compose-001-dev-6/fixed-release-failure-v2.tap`.
- Clean-branch v2 full `compose/*.test.mjs` regression: 78 tests (10
  release-failure, 5 snapshot, 13 pins, 18 lifecycle, 11 observer-cleanup,
  21 smoke-plan), 78 pass, 0 fail, 0 cancelled, 0 skipped (exit 0). TAP
  (canonical supervisor workspace):
  `.local/voice-e2e-compose-001-dev-6/compose-regression-v2.tap`.
- Clean-branch v2 wider offline suite (`tests/e2e/voice-audio/*/*.test.mjs` and
  `tests/fixtures/voice-audio-e2e/*.test.mjs`): 1109 tests, 1095 pass, 0 fail,
  0 cancelled, 14 skipped (exit 0).
- `node --check`, Prettier (`--check`), ESLint (`--max-warnings=0`),
  `git diff --check`, `check_commit_trailers.py`,
  `check_canonical_consistency.py --ci`, and `check_staged_generated_files.py`
  are verified on the clean-branch v2 candidate commit before handoff (exit 0).

| Trigger / Acceptance                                                                | Source location                                                           | Baseline (`74534bd70`) / R1 (`97cc1c7b5`) / PR #4120 (`d6dd2f155`) → v2 fixed result                                                                                                                                                                             | Verification command / evidence                                                                                                                                                                            | Pending / limits                                                   |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `observeResources` returns `null` and async `releaseResource` rejects               | `resource-pins.mjs` `createPinnedResourceStage` / `ResourcePinDriftError` | `74534bd70`: `firstFailure.error` overwritten (not `ResourcePinDriftError`) → `no_observation`, `fields: null`, `cause: undefined`, `releaseStatus: "release_failed"`, `releaseError` preserved; `message` stays `resource_pin_drift:B:no_observation`           | `resource-pin-release-failure.test.mjs` case 1; baseline exit 1 (2/7 pass) → v2 exit 0 (10/10 pass, 0 skip); `.local/voice-e2e-compose-001-dev-6/fixed-release-failure-v2.tap`                             | `Codex` review, hosted CI, dev merge, parent hosted acceptance     |
| Wrong `apiImageDigest`, sync `releaseResource` throw, and earlier `A2` release fail | `resource-pins.mjs` `createPinnedResourceStage` + `lifecycle.mjs`         | `74534bd70`: `firstFailure.error` overwritten → `apiImageDigest_mismatch`, frozen `fields`, `releaseError` preserved; release order `B`, `A2`, `A1` once each; `C` skipped (0 starts); `cleanup` records `A2` `release_failed` and `A1` `released`               | `resource-pin-release-failure.test.mjs` case 2; baseline exit 1 → v2 exit 0                                                                                                                                | Same as above                                                      |
| `observeResources` throws and `releaseResource` rejects                             | `resource-pins.mjs` `ResourcePinDriftError` `cause` / `releaseError`      | `74534bd70`: `firstFailure.error` overwritten → `no_observation`, `fields: null`, `cause === observeErr`, `releaseError === releaseErr`, `cause !== releaseError`; `B` released once; `C` skipped; `A` released                                                  | `resource-pin-release-failure.test.mjs` case 3; baseline exit 1 → v2 exit 0                                                                                                                                | Same as above                                                      |
| Drift with successful `releaseResource` (`runNamespaceHash` `cross_run`)            | `resource-pins.mjs` `ResourcePinDriftError`                               | `74534bd70`: `releaseStatus` was `undefined` → `releaseStatus: "released"`, `releaseError: null`, single release                                                                                                                                                 | `resource-pin-release-failure.test.mjs` case 4; baseline exit 1 → v2 exit 0                                                                                                                                | Same as above                                                      |
| Late timeout completion with drift and release failure; control with matching pins  | `resource-pins.mjs` `createPinnedResourceStage` + `lifecycle.mjs`         | `74534bd70`: drift case overwritten in `lateArrivals` → `late_failed` with `ResourcePinDriftError` (`configSha256_mismatch`, `releaseError`), single release `{ lateArrival: false }`; match control keeps `late_release_failed` `{ lateArrival: true }`         | `resource-pin-release-failure.test.mjs` cases 5–6; baseline case 5 fail, case 6 pass → v2 both pass                                                                                                        | Same as above                                                      |
| **F1** (Codex2 R1, PR #4120): JSON reports leaked enumerable `releaseError` payload | `resource-pins.mjs` `ResourcePinDriftError` (`Object.defineProperty`)     | `97cc1c7b5`: `releaseError` enumerable (`true`), `JSON.stringify` of `firstFailure`/`lateArrivals[0]` leaked synthetic `error.path` / rejected string → R2/v2: `enumerable: false`, `Object.keys` / JSON omit `releaseError` and `cause`, in-process refs intact | `resource-pin-release-failure.test.mjs` cases 8–10; `97cc1c7b5` exit 1 (7/10 pass, 3 fail, 0 skip) → v2 exit 0 (10/10 pass, 0 skip); `.local/voice-e2e-compose-001-dev-6/97cc1c7b5-f1-repro.tap`           | Same as above                                                      |
| CI `Commit trailers` failure on PR #4120 (`fix(voice-e2e): ...` subjects)           | Branch history (`gemini/voice-e2e-compose-001-dev-6-v2` from `b5b66125f`) | `d6dd2f155`: CI run `50604779816` / job `156147704208` and local `check_commit_trailers.py` exit 1 (2 commits rejected) → v2: single compliant commit `<TASK-ID>: ...` with `Task-ID`/`LLM-Agent`/`Reviewer` trailers, exit 0; code/tests 0-diff vs `d6dd2f155`  | `env -u COMMIT_TRAILER_BYPASS python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD` (run post-commit, exit 0); PR #4120 preserved untouched per `docs/ops/branch-strategy.md` §11.4 | Same as above                                                      |
| Normal acquisition and repeated `dispose()`                                         | `resource-pins.mjs` + `lifecycle.mjs` `createDisposer`                    | Preserved: `status: "ready"`, reverse-order release `B`, `A` once each, second `dispose()` returns the same promise/report                                                                                                                                       | `resource-pin-release-failure.test.mjs` case 7 + `compose/*.test.mjs` (78/78 pass, 0 skip) + wider suite (1109 total, 1095 pass, 0 fail, 14 skip)                                                          | Offline only; no Asterisk, PostgreSQL, Docker, provider or browser |

After `Codex` independent review, required CI, and merge to `dev` on the same
candidate SHA, `VOICE-E2E-COMPOSE-001` consumes these stages from its planned
`run.mjs` entry point into [`runLifecycle`](./lifecycle.mjs) before starting a
call. All live/hosted acceptance remains owned by `VOICE-E2E-COMPOSE-001`.

## Stage snapshot verification (VOICE-E2E-COMPOSE-001-DEV-4)

The starting `origin/dev` was `2ef6630d6036fcf5d6318ef57a92b0bcb43c2b2d`,
including #4050 (`1003a47942f68f24ce071f11ac8221c68e8926e9`). The fix and
[regression tests](./resource-pin-snapshot.test.mjs) are in
`3c78148c45e2c4879611f52448bb8dad7cb7bdfc`. The tests simulate acquisition,
observation and release. They invoke the real stage, comparison and
`runLifecycle` with its manual scheduler. Separate fixture instances supply
the valid scope and readback. Promises hold each asynchronous step open
until the test edits the original manifest in place, including its URI.

```sh
d=tests/e2e/voice-audio/compose
timeout 30s node --test "$d/resource-pin-snapshot.test.mjs"
timeout 30s node --test "$d/resource-pin-snapshot.test.mjs" "$d/resource-pins.test.mjs" "$d/lifecycle.test.mjs"
```

With Node v22.23.2 the first command against the starting implementation
with the new test file ran 5 cases, all failed (exit 1). After the fix
all 5 passed (exit 0). The second command passed all 36 cases (5 snapshot,
13 pin, 18 lifecycle, exit 0). Both versions had zero skips and cancellations.
TAP results are under `.local/voice-e2e-compose-001-dev-4/` in the supervisor
workspace (`2ef6630d6-regression.tap`, `snapshot-fixed.tap`, `3c78148c4-compose.tap`).

| Trigger                                                                           | Original behavior                               | Verified behavior                                                                                                                          |
| --------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Constructor input with a custom prototype or a non-enumerable required pin        | Rejected the prototype, accepted the hidden pin | `scopeShape` rejects the former before copying and the incomplete snapshot before acquisition                                              |
| Caller changes `configSha256` to match a drifted observation                      | `acquire` succeeded                             | `ResourcePinDriftError` reports `configSha256_mismatch` and the resource is released once                                                  |
| Caller changes the manifest during acquisition or observation                     | Both runs reached `ready`                       | Both fail with `pbxModuleManifest_mismatch`. Release order is pinned, second, first, once each. The call stage is skipped with zero starts |
| Original readback after caller edits to config, manifest, audio and authorization | Run failed                                      | Run reaches `ready`. Two disposals release once. Caller edits and readback remain intact                                                   |

Codex review and CI must cover the same handoff SHA before merge to `dev`.
After confirmed merge, `VOICE-E2E-COMPOSE-001` can pass these stages from
the planned `run.mjs` entry point to [`runLifecycle`](./lifecycle.mjs)
before starting a call. That card retains dedicated CI wiring,
smoke and version checks, and authorized hosted testing of SIP/WAV, Asterisk,
Worker, provider, API, database, dispatch and return audio on the same build.
These offline checks exercise no live infrastructure.

## Earlier offline verification (VOICE-E2E-COMPOSE-001-DEV-3, #4050)

```sh
d=tests/e2e/voice-audio/compose
timeout 30s node --test "$d/resource-pins.test.mjs"
timeout 90s node --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 15s node --check "$d/resource-pins.mjs"
timeout 15s node --check "$d/resource-pins.test.mjs"
timeout 30s node_modules/.bin/prettier --check "$d"
timeout 60s node_modules/.bin/eslint "$d" --max-warnings=0
git diff --check origin/dev...HEAD
```

13 `node --test` cases in `resource-pins.test.mjs` cover: `RESOURCE_PIN_FIELDS`
matching the brief's enumerated set exactly; `compareResourcePins` rejecting
an `approvedScope` that is not itself `scopeShape`-valid; every
non-plain-object input being `no_observation` with `fields: null`; a fully
matching observation being fully `consistent`; a per-field, single-variable
loop over all 16 `RESOURCE_PIN_FIELDS` proving each field's mismatch and
missing/malformed-observation counterexamples reject independently while
every other field stays `"match"`; `runNamespaceHash` drift reported as
`cross_run` (and its own missing-observation case staying `missing`, never
`cross_run`); `pbxModuleManifest` drift and a malformed controlled-artifact
observation; `audioProfile` drift and a missing observation;
`createPinnedResourceStage`'s own construction-time input validation; the
normal path through a real `runLifecycle` call reaching `ready` with an
idempotent, reverse-order `dispose()`; the minimal counterexample from this
card's brief (a legitimate frozen scope and checkout, with only an already-
acquired Worker image digest swapped for a different one) showing the
drifted stage self-releases once, the next stage never starts, and
`runLifecycle`'s own cleanup reclaims the earlier stage once more, in
reverse order; and `observeResources` itself throwing being treated as
`no_observation`, not a false pass, while the acquired resource is still
released. Running `resource-pins.test.mjs` together with the full
`tests/e2e/voice-audio/*/*.test.mjs` and `tests/fixtures/voice-audio-e2e/*.test.mjs`
suites (517 cases total) confirms no interference with `lifecycle.test.mjs`,
`smoke-plan.test.mjs` or any other existing suite. Prettier and ESLint
(`--max-warnings=0`) both ran directly in this worktree and passed, with no
dependency-link workaround needed.

| Acceptance                                                                                                                                                                                            | Implementation                                                                                                                                                                                                                                                                                                                                                                                                                                | Pending evidence                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Reuse existing `scopeShape`/`manifestSha256` and the existing provider-check contract's shape; keep frozen and observed values separate                                                               | `compareResourcePins` validates `approvedScope` via the real `scopeShape`; `observedResources` is a distinct argument never merged into it; `audioProfile` reuses `manifestSha256`; per-field `{ status }` results mirror `../provider/worker-profile.ts`'s own match/mismatch contract shape (not imported here, since this module stays plain `.mjs` like every sibling in `compose/`/`evidence/`, while `worker-profile.ts` is TypeScript) | —                                                                                 |
| Item-by-item check of candidate SHA, API/Worker image, PBX package/module manifest, schema/migration, fixture, data, config, corpus, prompt, tool-schema, provider and audio profile                  | `RESOURCE_PIN_FIELDS` (16 fields) plus `pbxModuleManifest` and `audioProfile`, each compared independently                                                                                                                                                                                                                                                                                                                                    | —                                                                                 |
| Reject on missing value, wrong version, cross-run resource, hash mismatch, or no actual observation; never fill observation from the expected value                                                   | `"missing"`/`"mismatch"`/`"cross_run"`/`"no_observation"` statuses above; no code path reads `approvedScope` into a missing `observedResources` field                                                                                                                                                                                                                                                                                         | —                                                                                 |
| Offline-verify via the existing `runLifecycle` that post-drift stages execute zero times and already-acquired resources are cleaned up in reverse order; the normal path completes and cleans up once | `createPinnedResourceStage` plugs into the unmodified `runLifecycle`; see the drift and normal-path cases above                                                                                                                                                                                                                                                                                                                               | —                                                                                 |
| Keep existing authorization/budget judgment; no new registry, formal entry point, workflow, or alternate evidence format                                                                              | Budget/authorization fields are out of scope on purpose (see above); only `resource-pins.mjs`/`resource-pins.test.mjs`/`README.md` added; no CLI, no workflow wiring                                                                                                                                                                                                                                                                          | —                                                                                 |
| Time-bounded offline unit, format and static checks pass; merges after same-candidate independent review and CI                                                                                       | 13 cases above, all pure/offline; combined run with the full existing suite; `node --check`, Prettier and ESLint all passed in this worktree                                                                                                                                                                                                                                                                                                  | Claude's independent review, GitHub CI and dev merge on the handoff candidate SHA |
