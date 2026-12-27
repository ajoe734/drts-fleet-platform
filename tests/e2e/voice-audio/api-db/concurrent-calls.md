# Local concurrent-call reconciliation (UV-EXEC-028-DEV-14)

`concurrent-calls.mjs` is a **synthetic, isolated COMPOSE adapter**, not a live telephony acceptance or a replacement for `operations/verification/unattended-voice-concurrency-reconciliation.mjs`, `unattended-voice-load-pair-reconciliation.mjs`, or the formal `n_and_1_5n_load_results` key. It never invokes a carrier or signs evidence; `livePasses` is always 0. The offline signed carrier verifier has separate precision, authorization, candidate-isolation and holdout requirements. Three PBX RTP jitter regressions do not establish three concurrent bookings.

## Inputs and collection order

Use the existing `withVoiceAudioDatabase` / `seedVoiceAudioRun` and `driveCall` flow; allocate **one distinct seeded test database and peer fixture per call**. Pin a full 40-hex commit SHA, one controller-host monotonic microsecond clock ID, a fresh batch ID and multiplier `1` (N=2) or `1.5` (ceil(1.5N)=3). **Before** dialing, obtain the `freezePreCallAllowlist` / `createComposeDispatchIsolationHook.beforeCall` v1 `precall` receipt for each call (PR #4824 interface). Freeze `plan = {candidateSha,batchId,clockId,multiplier,calls}` on the controller; each call holds pre-receipt `runIdSha256`, `databaseNameSha256`, `databaseOidSha256`, `callBindingSha256`, `allowlistSha256`, `scopeIdSha256`, `driverIdSha256`, `vehicleIdSha256`, `savedAtDbEpochUs` and a separately chosen `outcome` (`consent` or `refusal`). Both outcomes are required. Never construct a plan from post-call receipts.

For each call separately, gather `observations[]` in arbitrary order, exactly one per planned run:

- `batchId`, `clockId`, the immutable `pre` and #4824 `verifyPostCallDispatchIsolation` v1 `post` (after hangup, including mandatory independent peer control matrix). No missing post or unsuccessful receipt counts.
- `caller`: raw `ua_caller.py` events for this child, including exactly one each of `calling`, HTTP-200 `answered` and `ended` in that order, with `at_us` **safe integer microseconds on the same monotonic clock** and the same originating `call_id` if repeated. Other events (e.g. RTP) are ignored. Process lifetime, wall-clock timestamp and relative seconds are not accepted. Store raw call IDs only in private evidence; do not publish them.
- `observed`: independently from Worker / ARI / recording archive, not copied from `post`, `plan` or `db`: `decision`, `callBindingSha256`, `callIdSha256`, `voiceSessionIdSha256`, `providerCallIdSha256`, `recordingIdSha256`, `orderIdSha256`, `dispatchJobIdSha256`, `recordingVerified`. Refusal order and dispatch digests are `null`.
- `db`: in the **same** `REPEATABLE READ, READ ONLY` transaction invoke `readConcurrentCall(tx, effects)` with the production `effects` from `provider/full-booking/database.ts`. #4824 exports `withReadOnlyTransaction(database, fn)` for this transaction. `readConcurrentCall` returns hashed DB/OID, call, session, provider, order, job and recording identities, `carrierEnded`, `recordingBound`, `closed`, one finalization, one recording job, the number of call-end events and the seven actual effects. It reads the formal migrated schema; no invented counting SQL or mocked DB path. A completed CRM close does **not** imply the inbound carrier leg ended.
- `cleanup`: after destroying each private database and caller / worker resources, whole-batch remaining `channels`, `calls`, `bridges`, `testDatabases`, `listeners` must all be zero. Stop only resources belonging to this isolated run.

Call `reconcileLocalBatch(plan, observations)` **after** collection and cleanup. All SHA-256 fields are 64 lowercase hex. Per call the pre/post/caller/observed/DB identity and seed must match, with unique run, database, OID, binding, seed, session, call, provider, recording, order and dispatch identities across calls. The pre-save DB epoch must precede session creation. Each consent requires 1/1/1/1 in orders/jobs/assignments/tasks and 1 in dispatch/receipts/consumed; each refusal requires all seven zero. Pre business counts are zero, full-table anomalies zero and #4824 peer controls must have the entire 4/2/2 matrix. The seven aggregate totals must equal the number of consents **in addition to**, never instead of, these per-call checks. Swapping two orders or recording IDs with unchanged totals is a failure. Actual full-batch overlap is `min(endedUs) - max(answeredUs) > 0` over all distinct UA `[answeredUs, endedUs)` windows; touching endpoints and partial pairwise overlap fail.

The returned de-identified result holds target, overlap microseconds, consent/refusal counts, seven totals and `livePasses: 0`. Throws a fixed slug on missing, inconsistent or mismatched evidence. Do not convert absence of evidence to a pass. Integrate at the existing COMPOSE run boundary, not inside a new formal signer; real N/1.5N multi-SIP execution remains with VOICE-E2E-COMPOSE-001-DEV-39.

## Bounded checks and limitations

`timeout 45s node --test tests/e2e/voice-audio/api-db/concurrent-calls.test.mjs` tests interleaved intervals, mixed outcomes, equal-total wrong allocations, cross-run replay, incomplete receipts and cleanup. The opt-in `concurrent-calls.postgres.hosted.test.ts` needs `VOICE_AUDIO_HOSTED_PG=1`, a **private** PostgreSQL 16/PostGIS control DB and `VOICE_AUDIO_PG_CONTROL_URL`; run `timeout -k 5s 510s node node_modules/vitest/vitest.mjs run tests/e2e/voice-audio/api-db/concurrent-calls.postgres.hosted.test.ts --no-cache` and require 2 passed, 0 skipped. Without that flag both tests skip (never count as PG success). It uses the migrated schema and `verifyBooking` production path for seven committed counts and proves a changed order recording is rejected despite seven unchanged totals, plus read-only and carrier-leg evidence cases. The first PG case uses `verifyBooking`, which creates **two** recording jobs and zero completed finalize jobs and is NOT a positive single-recorder observation. The second PG case uses the real decision, work runner, carrier-hangup service and read-only DB readback for both outcomes; it supplies synthetic non-DB receipts and UA windows, not real SIP concurrency. The Node fixture is entirely synthetic; real overlapping multi-call SIP remains with COMPOSE. Neither local check may register a live pass.

## Carrier hangup and recording finalization

Both decisions require the exact ended inbound carrier and exactly one
completed recording finalization for this session, with the bound CRM
recording and its evidence reference. The carrier and the API session
are separate lifecycles. Ordinary hangup may leave the session open for
a racing handoff, in which case there must be no `call.ended` event.
Explicit session closure requires both `dialog_state = 'closed'` and
`media_state = 'ended'` and exactly one `call.ended` event. A half-closed
pair yields `closed: null` and always fails. The CRM status and its JSON
copy must agree, but may still be active. The conversation mode does
not prove a hangup.
