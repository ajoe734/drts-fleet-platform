# Voice audio API and PostGIS verification

`withVoiceAudioDatabase(env, use)` provisions a private PostgreSQL database per run. It applies `operations/database/db-apply.sh`, checks the official migration ledger and records both engine versions and a migration digest. Run it from the checkout root. The callback owns the lifetime of any API or worker processes it starts. Close those processes and their connections before returning. The hosted job uses [PostgreSQL 16 CREATE DATABASE](https://www.postgresql.org/docs/16/sql-createdatabase.html) with a random, non-reserved OID and a fresh run name. Cleanup is enabled only after CREATE succeeds. If the initial catalog read throws, cleanup independently checks the name and requested OID, removes the matching database and propagates the original failure. A CREATE conflict, changed identity or unavailable catalog prevents deletion. Open connections fail cleanup.

`seedVoiceAudioRun(run, syntheticRecording?)` verifies the database name before writing. It seeds a synthetic tenant, brand, resource scope, line, route profile, service area, products and one driver/vehicle pair. Use the returned identifiers to configure the isolated API and worker. Ordinary taxi order ownership derives from the voice resource scope and succeeded receipt. Its order `tenantId` can be null. The optional recording policy accepts synthetic disclosure inputs and is scoped to this run's line.

`bindVoiceAudioReadback(run, fixture)` exposes `createdBooking`, `handoff` and `requireScopeDenied`. Use stable references from the real API or worker events. A booking read checks the proposal, consumed confirmation, action receipt, order version, service area, dispatch work, and the job–assignment–driver task linkage. Each read uses a repeatable-read, read-only transaction.

## Confirmed booking

Pass the same `sessionId`, `intentId`, `proposalRef`, `confirmationId`, `operationRef` and `orderId` to each `createdBooking` call. The D1 probe also supplies `presentation` from the original session, capability, prepared proposal, playback and synthetic confirmation input. Keep this object in memory. It pins the call, principal, playback ID, generation, sequence, source references, proposal contents and policy across reads. Without it, the adapter can check consistency among database records only. The probe compares JSONB values independently of key order and checks the stored proposal hash against the original digest.

Each read checks the committed intent and consumed proposal against the `speech_llm` confirmation. The confirmation action and purpose are `create_booking`. Its snapshot hash, proposal reference, version, effect and readback evidence must match the proposal. The order must identify this confirmation, brand, scope, call, intent and voice session. Its booking requirements must point to the same proposal and policy.

The verifier checks every order linked by the generated `customer_confirmation_id` in the same read-only transaction. Exactly one must exist and its ID must match the authorized order and receipt. A second intent on the same call can create another order with an independent confirmation. Reusing one confirmation for two orders fails, even if each intent has its own successful receipt.

Each read runs `validateBookingRequirements` and compares the stored requirements with the confirmed proposal. The creation defaults are one passenger, zero bags, standard luggage and no required capabilities. The order's luggage count and passenger must match the structured requirements. Passenger instructions take precedence over pickup notes. The verifier checks the contact roles and both contacts against the session's asserted caller. D1 also supplies the original synthetic `presentation.assertedCallerPhone` in memory to detect a simultaneous change to the caller record and the order. Keep this input out of logs. The returned `requirementsSha256` covers counts, luggage size, capabilities, driver contact role and policy and proposal references. Contact details and free text stay out of the digest and snapshots.

The verifier compares the proposal's resolved pickup and dropoff with the order qualification, including the selected candidates and entrances. Each order address must match its qualified address. The product and timing must agree across proposal, qualification and order. The area evaluation must cover exactly the pickup and dropoff, in that order, with their respective coordinates. Both stops and the combined evaluation must be serviceable and identify this run's area. An outside dropoff can leave the correct code in the combined list because the evaluator takes a union. The hosted fixture also checks both points and an outside control against the active PostGIS boundary.

The verifier uses `bookingTimingSchema` and `voiceAbsoluteTimeSchema` to compare instants with explicit offsets. For a scheduled ride, the confirmed `pickup_at`, qualification's `requestedAt` and order's `reservationWindowStart` must represent the same instant. The window ends exactly 30 minutes later. For an on-demand ride, both window fields must be null and the request, validation and order creation times must coincide. These checks follow `executeConfirmedProposalEffect`. Replaying a past pickup does not reapply the lead time for a new booking.

For each assigned offer, the assignment and driver task must carry the order's service product, qualification and booking requirements. A cancelled historical offer may retain older requirements and qualification. The readback normalizes `requestedAt` to UTC before comparing the active copies and computing `qualificationSha256`. This preserves equivalent offsets and detects coordinated replacements between reads. Addresses and raw proposal contents stay out of the receipt.

The receipt action is `create_owned_order`. The tool hashes the JSON object containing `proposalRef`, `operationRef` and `intentId` in that order. The operation must match the receipt by `brandId:callId:intentId:action`, task, effect, order, update time and version. The operation view omits the command ID, so the verifier also checks that the booking intent has exactly one receipt with the expected ID. Other intents on the same call remain independent.

## Dispatch and replay

1. Use `createdBooking({ ...input, expectOffer: false })` to inspect a booking without requiring a live offer. Every read checks each JSON record's order ID against the authorized booking, including historical attempts, trace logs and disclosure snapshots. Each assignment must link to a unique task for the same job, driver and vehicle.
2. Use `expectOffer: true` for a live offer. The work item must be complete. The order, the linked job and the assignment must be `assigned`, with a `pending_acceptance` task. Each read checks the deadline against the current time. An expired deadline, an impossible calendar date or a timestamp without a timezone fails. A previous failed job can coexist with a valid offer.
3. For the isolated D1 first dispatch, call `assertAwaitingFirstDispatch(snapshot)` after confirmation and again after replaying confirmation. Both reads must show the same `created` order, one `pending` work item and zero jobs, offers and driver tasks. Only then run `request_dispatch`.
4. Pass the runner's `result.dispatchJobId` as `initialDispatchJobId` on all three offer reads, including both post-close reads. With this command proof, `assertDispatchRun` requires an empty starting state and exactly one new job, assignment and task matching the first round and deadline. The D1 probe also compares the returned driver and vehicle to the run's supply pair. For ordinary recovery, omit `initialDispatchJobId`. A retried work item can legitimately return an existing offer.

The order query returns JSON records. In the same read-only transaction the verifier reads the physical keys and statuses of jobs, assignments and driver tasks under the authorized order ID. It checks each row against its own JSON identity and both directions of the task–assignment link. It then calls `OwnedMobilityRepository.findDriverTaskForRead(taskId)` for every task, including history. A missing or different task fails the read even when the order still lists the expected JSON.

Each booking receipt must have exactly one `request_dispatch` work item across all sessions. It must belong to the original session, with the receipt's command ID as `payload_ref` and `<commandId>:request_dispatch` as `dedupe_key`. Use `assertDispatchRun(pending, runnerResult, offered)` to check that the same `dispatchWorkId` goes from pending to completed and matches the successful runner's `workId` and command. The work ID is included in both hangup comparisons and the final digest.

The positive integer versions must satisfy `receiptVersion <= pending.orderVersion <= offered.orderVersion` for first dispatch and recovery. For example, after observing order version 2 with a version 1 receipt, the runner can leave the order at 2 or advance it to 3. Returning to version 1 fails. Repeated confirmation and hangup reads still require identical booking snapshots.

The mobility service and dispatch executor share an `IdempotencyService` connected to the run's database. A fresh `IdempotencyRepository` reads scope `dispatch:order:<orderId>:assign` and key `order:<orderId>:request_dispatch` in each snapshot. The verifier checks the tenant, path, automatic dispatch payload hash and completed HTTP 200 result. The response captures the job at `matching`, before the offer changes its state to `assigned`. The job ID must match throughout. A missing, failed or replaced command fails replay. The stable `dispatchCommandId` contributes to `bookingReadbackSha256`. This check covers the dispatch command. The executor keeps its own round receipts in memory.

## PBX handoff

Call `handoff({ sessionId, handoffId, initialLease, lease, phase, mediaAckVersion })` with the original lease and the lease observed at each step. The two `connecting` reads span the transfer of ownership. The verifier checks both stored statuses and uses the API's `resolvePublicHandoffStatus` for the public result.

| Observation                   | Input phase    | Owner and lease      | Stored queue / handoff    | Public status |
| ----------------------------- | -------------- | -------------------- | ------------------------- | ------------- |
| Waiting                       | `queued`       | AI, original         | `queued` / `queued`       | `queued`      |
| Takeover                      | `connecting`   | Coordinator, rebound | `bridging` / `connecting` | `connecting`  |
| Bridge complete, no media ACK | `connecting`   | Human, rebound + 1   | `connected` / `connected` | `connecting`  |
| Media ACK committed           | `acknowledged` | Human, same lease    | `connected` / `connected` | `connected`   |

Both ACK fields must be absent before acknowledgement. Supply the observed positive `mediaAckVersion` for the final read. The verifier requires the matching stored version, timestamp and human conversation mode.

## Hangup and replay

Call `createdBooking` before closure and pass the resulting snapshot to `assertHangupReplay(before, closed, after)` alongside two separate post-close snapshots. When the recorder prerequisite ran, pass its returned `recordingWorkId` on all three reads. Only that completed work item with the matching call-based key is exempt from the count of close jobs.

Take the first snapshot before either producer closes. Send an explicit `close` command through `VoiceSessionService.closeSessionWithFinalizeRecording`. Pass the same command to both post-close reads as `createdBooking({ ...input, close })`. Read once after the first commit, then resend the command and recover the original receipt before the second read. The probe binds the carrier leg, provider, source event ID, sequence, payload and timestamp to one session close. It requires exactly one `finalize_recording:ai:<sessionId>` job.

For a call with two independently confirmed bookings, run the three reads for each booking using its own intent, confirmation, order and receipt. Both share the same close event and recording job. In each post-close transaction, `readVoiceRecordingContext` supplies the call's first linked order and the set of linked orders. The verifier checks the first link's call and session, and the target order's link to its own intent on that call. Replacing the first link in the job with the second order fails even when both orders are authorized.

The first producer to insert the job determines its payload. Both formats require the original session, call, brand and recording.

| First producer                      | Additional evidence                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `closeSessionWithFinalizeRecording` | The payload names the first linked order and the exact close time. A pending or leased job may still be waiting for the recorder's journal entry. |
| `appendRecordingContinuation`       | The payload names the carrier leg. The same session must already have exactly one persisted `closure` with that leg, recording, call and brand.   |

The verifier reads the full session journal through `VoiceBookingRepository.readRecordingContinuation`. A closure can appear between reads. Once observed it must remain identical. A conflicting scope, duplicate closure, mixed payload or change of producer fails. The receipt digest covers both durable row IDs, `workPayloadSha256`, `closureSha256` and `orderRecordingSha256`. Keep payloads, manifest references and raw identifiers out of logs.

`pending` and `leased` can change without a session version change. A transition to `completed` must advance the version exactly once, including when the pre-booking recorder already finalized the session. The verifier requires the closure, a finalized session, one successful terminal audit matching the job's attempt and lease epoch, and a bound CRM recording matching the order's recording ID and manifest reference. Subsequent reads must retain that completion and version. Unexplained increments, regressions, `failed`, `dead_letter` and changes to the original booking, receipt or dispatch graph fail. The isolated hosted fixture checks enqueue and deduplication without running a recorder after hangup.

## Checks

Use the following checks on an offline worker with the normal repo dependencies installed.

```sh
timeout 90s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 \
  pnpm exec vitest run tests/e2e/voice-audio/api-db \
    tests/unit/voice-customer-service/confirm.test.ts tests/unit/voice-customer-service/handoff.test.ts \
    tests/unit/voice-dispatch-workitem-20261018/committed-order-dispatch.test.ts \
    tests/unit/voice-r03-confirm-tx-dispatch-20261210/owned-mobility-repository-savepoint.test.ts \
    tests/unit/voice-recording-order-context-20261018/context.test.ts \
    tests/unit/idempotency-foundation.test.ts --maxWorkers=3 --no-cache
timeout 120s env NODE_OPTIONS=--max-old-space-size=4096 \
  pnpm exec tsc --noEmit -p tests/e2e/voice-audio/api-db/tsconfig.json --pretty false
timeout 60s pnpm exec eslint tests/e2e/voice-audio/api-db --max-warnings=0
```

The authorized PR job `Voice audio D1 (isolated PostGIS)` supplies native `psql` and a disposable job-local PostgreSQL/PostGIS instance. Set `VOICE_AUDIO_HOSTED_PG=1` and inject `VOICE_AUDIO_PG_CONTROL_URL` for `postgresql://…@127.0.0.1:…/voice_audio_control` through job configuration. The control identity must be able to create databases from the local template and apply the production migrations, including extensions. Use a dedicated instance and an ephemeral credential. Run `timeout 540s pnpm exec vitest run tests/e2e/voice-audio/api-db/fixture.hosted.test.ts`. Require exactly one passing hosted test and one `voice-audio-d1` receipt. Match its `sourceSha` to the checked-out candidate, retain the workflow/job identity and store the receipt hash and controlled artifact reference. A skip is missing evidence.

The component probe calls the production API's tool gateway, admission and handoff services, booking command service and dispatch runner in process. It supplies synthetic caller, proposal, playback, recorder and PBX inputs. Production code writes the confirmation, receipts, order, job, offer, assignment, task and handoff state. Source utterance provenance, recorder audio, SIP bridge/media and HTTP deployment are covered by their respective integration runs. COMPOSE owns the shared API/worker and hosted workflow wiring.

| Acceptance                     | Positive scenario                                                                                                                                      | Refusal or repeat                                                                                                                                                                                                        | Evidence                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run_scoped_pg_and_cleanup`    | Two fresh databases apply the same migration ledger and hold distinct identities. Formal line and area evaluation and PostGIS containment agree.       | Peer fixture cannot seed the other database. A foreign line and scope are denied. The primary run survives a first OID lookup fault in one peer and a post-migration failure in another.                                 | Hosted database and cleanup receipt pending. Offline PG client tests cover lookup faults, collisions, replacement and URL guards.                |
| `receipt_dispatch_handoff`     | Consumed confirmation correlates to one receipt, order, job, offer and task. Queued, connecting and ACKed handoff readbacks track the lease and owner. | Early confirmation and media ACK are refused. Confirmation replay preserves the order. Repeated close is deduplicated, a closed session refuses a new confirm and an authorized receipt lookup returns the original IDs. | Hosted receipt pending. Offline row tests reject missing, duplicate, misbound and replaced closure records and changes to the business snapshot. |
| `same_sha_review_ci_dev_merge` | Candidate SHA, reviewer SHA, CI head and PR head agree. The bus records the `dev` merge separately.                                                    | Reject mismatched evidence.                                                                                                                                                                                              | Candidate lifecycle.                                                                                                                             |

The repair check passed 323 module cases and 45 existing confirmation, handoff, dispatch, savepoint, recording context and idempotency cases. The worker skipped the single hosted case. The local typecheck covers the module configuration. The earlier root typecheck exhausted its heap and timed out on retry.

The booking and dispatch cases in `dispatch.test.ts` use simulated PG rows and runner responses with production repositories, authorization, requirements validation and service area evaluation. They cover a null tenant, valid live offers, recovery and stable replay. They reject changed confirmation evidence, mismatched ownership, duplicate or foreign receipts, misbound work, broken links, expired offers and inconsistent dispatch commands. They also reject a changed stop even inside the same area, a copied qualification from another booking, and a pre-existing offer presented as the first dispatch. The offline handoff cases check ownership, leases, scope, agent, bridge state and ACK evidence.

`readback.test.ts` exercises both recording payloads. Its completion case runs `VoiceCommandRunnerService.runOnce` between reads with a simulated PG client and synthetic recorder. It checks the runner's lease, audit and domain writes and rejects any unexpected order rewrite. Only the hosted job can supply the real PostGIS receipt.

The replay cases accept default and explicit requirements, historical offers and two independently confirmed orders. They reject a change from one passenger to three before dispatch, a change to the order's luggage count alone, unsupported requirements copied to all three records, and a missing, replaced or duplicate order for the same confirmation.

The fixture uses the W7 journey and handoff probes as references ([#3817](https://github.com/ajoe734/drts-fleet-platform/pull/3817), [#3820](https://github.com/ajoe734/drts-fleet-platform/pull/3820)) and the R03 confirmation transaction test. The synthetic playback exercise leaves caller-leg utterance provenance to [#3818](https://github.com/ajoe734/drts-fleet-platform/pull/3818) and the composed runtime.
