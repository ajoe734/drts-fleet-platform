# Pre-call allowlist and full-table dispatch isolation verifier

Module: [`dispatch-isolation.mjs`](./dispatch-isolation.mjs) (`UV-EXEC-028-DEV-11`, under `UV-EXEC-028`).

Aligned with:

- [`docs/04-uat/unattended-voice-live-telephony-evidence.md`](../../../../docs/04-uat/unattended-voice-live-telephony-evidence.md) §10.6
- PR #4719 (`UV-EXEC-028-DEV-10` `allowlist-trial/check.sql`)
- Existing `withVoiceAudioDatabase`, `seedVoiceAudioRun`, and COMPOSE `driveCall`

## Scope and boundaries

- Strictly read-only SQL inside `REPEATABLE READ, READ ONLY` transactions.
- Does **not** modify `operations/verification/unattended-voice-order-reconciliation.mjs`, GAP1, `fixture.hosted.test.ts`, COMPOSE files, or any product runtime code.
- Does **not** build a second runner or product booking flow.
- Does **not** close `UV-EXEC-028` or replace hosted D1 / live PSTN / physical-device gates.
- Public receipts emit only SHA-256 digests, candidate SHA, DB epoch timestamps, boolean verdict flags (`savedBeforeSession`, `sessionMatched`, `callEnded`, `controlsVerified`, `dispatchAcceptanceEligible`), integer counts, anomaly counters, control matrix counts, and fixed reason slugs (never raw IDs, DB names, connection strings, or PII).

## Exports

- `DISPATCH_ISOLATION_SCHEMA_VERSION` (`1`)
- `DISPATCH_ISOLATION_SQL` — frozen map of strictly read-only SQL statements with **no** `WHERE` pre-filtering on any business, registry, or session table.
- `DispatchIsolationError` — error whose `message` is always a fixed reason slug.
- `expectedRunDatabaseName(runId)` — derives `voice_audio_<hex32>` and rejects malformed run IDs.
- `withReadOnlyTransaction(database, fn)` — supports both `DatabaseService.withTransaction` and `pg.Pool.connect()`.
- `evaluateFullTableSnapshot(snapshot, allowlist, options)` — pure row-by-row auditor over unfiltered full-table rows.
- `freezePreCallAllowlist({ run, fixture, candidateSha, callBinding, allowlistPath, publicReceiptPath? })` — verifies the run-owned database is blank (`sessions=0`, `callLegs=0`, `crmCallSessions=0`, all 4 business tables `0`) and the 3 registries match `fixture` uniquely (`1/1/1`, active scope, matching JSONB IDs), persists an exclusive `O_NOFOLLOW` mode-`0o400` allowlist file, re-reads and verifies SHA-256, and stamps post-save DB `clock_timestamp()`. Always throws on failure.
- `verifyPostCallDispatchIsolation({ run, handle, candidateSha, call, expectedOutcome, otherFixture, publicReceiptPath?, throwOnFailure? })` — verifies immutable file mode/integrity/hash, candidate/run/DB/OID/call binding, strict ordering (`savedAtDbEpochUs < voice.session.created_at`), carrier closure (exactly one `inbound_carrier` in the unfiltered `voice.call_leg` scan, matching session, provider account and provider call, finite `ended_at >= started_at`, and consistent `crm.phase1_call_sessions.status` in `'active' | 'closed'` matching `record->>'status'`), `V0088` generated CRM columns (`voice_session_id` required and matched; `linked_order_id` consistent with `call.orderId` on `consent` when present and absent on `refusal`), unfiltered full-table counts and anomalies across all 4 business tables (`ops.phase1_owned_orders`, `ops.phase1_dispatch_jobs`, `ops.phase1_dispatch_assignments`, `ops.phase1_driver_tasks`) and 3 registry tables (`voice.resource_scope`, `reg.phase1_registry_drivers`, `reg.phase1_registry_vehicles`), call-to-order linkage, and **mandatory** disjoint peer control matrix (`missing_peer_fixture` when omitted).
- `assertDispatchIsolationPassed(receipt)` — accepts a passing `consent` or `refusal` receipt.
- `assertDispatchIsolationAcceptance(receipt)` — accepts **only** a passing `consent` receipt with `1/1/1/1` dispatch records, `callEnded === true`, `controlsVerified === true`, and a verified full `4/2/2` control matrix; rejects `refusal` / zero-dispatch with `zero_dispatch_not_acceptance`, open calls with `call_not_ended`, missing peer controls with `missing_peer_fixture`, and mismatched matrices with `control_matrix_mismatch`.
- `createComposeDispatchIsolationHook({ run, fixture, candidateSha, allowlistPath, preCallReceiptPath?, postCallReceiptPath?, otherFixture })` — thin adapter exposing `beforeCall`, `afterHangup`, and `wrapDriveCall` (`otherFixture` must be supplied either at hook creation or call time for verification to pass).

## COMPOSE wiring interface

```js
import { createComposeDispatchIsolationHook } from "../api-db/dispatch-isolation.mjs";

const hook = createComposeDispatchIsolationHook({
  run: { database, runId: dbRunId }, // from withVoiceAudioDatabase
  fixture: api.fixture, // from seedVoiceAudioRun
  candidateSha,
  allowlistPath, // restricted path outside public evidence, e.g. tmpfs 0o700 dir
  preCallReceiptPath, // optional de-identified JSON output (0o600)
  postCallReceiptPath, // optional de-identified JSON output (0o600)
  otherFixture, // required strictly disjoint peer seed for twin-seed separation & 4/2/2 control matrix
});

const wrappedDriveCall = hook.wrapDriveCall({
  driveCall,
  callBinding: sipCallId,
  expectedOutcome: "consent", // or "refusal"
  resolveCallEvidence: async () => ({
    call: {
      callBinding: sipCallId,
      voiceSessionId,
      callId,
      providerCallId,
      orderId, // omit for expectedOutcome: "refusal"
      dispatchJobId, // omit for expectedOutcome: "refusal"
    },
  }),
});

const { driveResult, preCall, postCall } = await wrappedDriveCall({
  runId,
  candidateSha,
  profile,
  step,
  resources,
  signal,
  now,
});
```

Do **not** backfill the allowlist from post-call database queries. `wrapDriveCall` always calls `beforeCall` strictly before `driveCall`, and `afterHangup` re-reads the immutable mode-`0o400` file and verifies its SHA-256 before and after control evaluation.

## Expected control matrix

| Case                       | Orders / Jobs / Assignments / Tasks | `outsideScope` | `outsideDriver` | `outsideVehicle` | `otherScopes` / `otherDrivers` / `otherVehicles` | Verdict                                                  |
| -------------------------- | ----------------------------------- | -------------- | --------------- | ---------------- | ------------------------------------------------ | -------------------------------------------------------- |
| Consent, own list          | `1 / 1 / 1 / 1`                     | `0`            | `0`             | `0`              | `0 / 0 / 0`                                      | `verified_dispatch_isolated` (acceptance-eligible)       |
| Refusal, own list          | `0 / 0 / 0 / 0`                     | `0`            | `0`             | `0`              | `0 / 0 / 0`                                      | `verified_refusal_no_dispatch` (NOT dispatch acceptance) |
| Consent, swap scope only   | `1 / 1 / 1 / 1`                     | `4`            | `0`             | `0`              | `1 / 0 / 0`                                      | control rejects scope                                    |
| Consent, swap driver only  | `1 / 1 / 1 / 1`                     | `0`            | `2`             | `0`              | `0 / 1 / 0`                                      | control rejects driver                                   |
| Consent, swap vehicle only | `1 / 1 / 1 / 1`                     | `0`            | `0`             | `2`              | `0 / 0 / 1`                                      | control rejects vehicle                                  |
| Consent, swap all three    | `1 / 1 / 1 / 1`                     | `4`            | `2`             | `2`              | `1 / 1 / 1`                                      | control rejects all three                                |

`ops.phase1_dispatch_jobs` has no scope column; its effective scope is resolved via `ops.phase1_owned_orders`. Missing peer fixture (`missing_peer_fixture`), overlapping peer seeds (`seed_not_isolated`), mismatched control matrices (`control_matrix_mismatch`), live carrier legs or half-closed sessions (`call_not_ended`), invalid/drifted CRM status, missing/contradictory `V0088` CRM generated `voice_session_id` or `linked_order_id` (`crm_order_linkage_mismatch`), orphan jobs, missing or non-string fields, contradictory top-level vs `bookingQualification.resourceScopeId`, column-vs-JSONB mismatches, broken assignment-task links, duplicates, foreign rows, swapped database name or OID, cross-call mismatches, tampered/writable/symlinked allowlist files, and late saves (`savedAtDbEpochUs >= voice.session.created_at`) are all rejected.

## Bounded verification commands

### Offline unit tests and static checks

```bash
timeout -k 5s 120s node --test --test-reporter=spec tests/e2e/voice-audio/api-db/dispatch-isolation.test.mjs
timeout 10s node --check tests/e2e/voice-audio/api-db/dispatch-isolation.mjs
timeout 10s node --check tests/e2e/voice-audio/api-db/dispatch-isolation.test.mjs
timeout 60s pnpm exec eslint tests/e2e/voice-audio/api-db --max-warnings=0
timeout 30s pnpm exec prettier --check \
  tests/e2e/voice-audio/api-db/dispatch-isolation.mjs \
  tests/e2e/voice-audio/api-db/dispatch-isolation.test.mjs \
  tests/e2e/voice-audio/api-db/dispatch-isolation.postgres.hosted.test.ts \
  tests/e2e/voice-audio/api-db/dispatch-isolation.md
timeout 120s env NODE_OPTIONS=--max-old-space-size=4096 \
  pnpm exec tsc --noEmit -p tests/e2e/voice-audio/api-db/tsconfig.json --pretty false
timeout 120s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 \
  pnpm exec vitest run tests/e2e/voice-audio/api-db --maxWorkers=2 --no-cache
```

### Isolated PostGIS regression (`--network none --read-only --tmpfs`)

This PostGIS suite requires the isolated database. Its `*.hosted.test.ts` suffix follows the offline discovery contract. Run it explicitly below. The D1 workflow selects its own fixture.

Uses the existing local image `drts-voice-asterisk:local` (PostgreSQL 16 + PostGIS + native `psql`), mounts the checkout read-only, runs PostgreSQL purely on RAM `--tmpfs`, executes `dispatch-isolation.postgres.hosted.test.ts` with `VOICE_AUDIO_HOSTED_PG=1`, verifies zero leftover `voice_audio_*` databases, and removes the container cleanly (`docker rm -fv` on EXIT).

```bash
docker run --rm --init --name "$cid" --network none --read-only --pull=never \
  --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --tmpfs "/pg:exec,mode=0700,uid=$(id -u),gid=$(id -g),size=1600m" \
  --tmpfs "/tmp:size=350m" \
  --env HOME=/tmp --env NODE_NO_WARNINGS=1 \
  --volume "$WORKTREE:/repo:ro" \
  --volume "$CANONICAL_ROOT/.git:$CANONICAL_ROOT/.git:ro" \
  # plus existing read-only node_modules mounts
  drts-voice-asterisk:local \
  timeout -k 10s 1070s bash -Eeuo pipefail -c '
    export PATH=/usr/lib/postgresql/16/bin:$PATH
    initdb --pgdata=/pg/data --username=postgres --auth=scram-sha-256 --pwfile=/pg/pw --encoding=UTF8
    pg_ctl --pgdata=/pg/data --wait --options="-c listen_addresses=127.0.0.1 -c unix_socket_directories=/pg" start
    PGPASSWORD=$(cat /pg/pw) createdb --host=127.0.0.1 --username=postgres voice_audio_control
    VOICE_AUDIO_HOSTED_PG=1 \
      VOICE_AUDIO_PG_CONTROL_URL="postgresql://postgres:$(cat /pg/pw)@127.0.0.1:5432/voice_audio_control" \
      timeout -k 5s 990s node ./node_modules/vitest/vitest.mjs run \
        tests/e2e/voice-audio/api-db/dispatch-isolation.postgres.hosted.test.ts --no-cache --reporter=default
    PGPASSWORD=$(cat /pg/pw) psql --host=127.0.0.1 --username=postgres -d voice_audio_control -tA \
      -c "SELECT COUNT(*) FROM pg_database WHERE datname LIKE '\''voice_audio_%'\'' AND datname <> '\''voice_audio_control'\'';"
    pg_ctl --pgdata=/pg/data --mode=fast --wait stop
  '
```

## Cleanup

- After each run, confirm `docker inspect "$cid"` fails (container removed), remaining `voice_audio_*` database count is `0`, and any temporary host directory created under `/dev/shm` is deleted.

Ordinary caller hangup runs through `closePbxHandoffCarrier` and can leave
the session open for a racing handoff. Accept both an open session and
a fully closed one when the matching carrier ended. Reject a half-closed
session, an absent or duplicate carrier, or a closed session whose carrier
is still live. The verifier reads every leg in the same repeatable-read
snapshot. Other leg roles cannot supply the carrier's end time.

The additional PostGIS test exercises both decisions on two fresh databases.
It stops the helper before explicit finalization and runs the production
carrier hangup. The original explicit-finalization test remains in place.
Each PostGIS test case retains its `480s` timeout, while the combined
two-test suite uses `990s` inner / `1070s` outer timeout (observed local
runtime ~533s).
A carrier hangup check alone does not establish completed recording or a
live external call.
