# Formal API handoff on the isolated PBX

This opt-in check uses the existing isolated runner. It starts the selected Asterisk package, the candidate's API and media Worker, a fresh PostgreSQL database and two PJSUA2 clients. The provider reply and Google identity responses are local doubles. The takeover request uses the isolated operator and the API's test authentication mode. No live carrier, staff member, provider or production data is involved. Keep livePasses at zero. The existing H cases and their required evidence still apply.

Run the fast tests at the repository root with a timeout.

```sh
timeout 60s node --test tests/e2e/voice-audio/scenario/api-seat.test.mjs
timeout 120s pnpm exec vitest run tests/e2e/voice-audio/asterisk/isolated/api-seat.test.ts
```

For a committed clean candidate, provide the existing pinned PBX package, a new private evidence directory and the reusable isolated build directory. Run both modes in one invocation so that the second call's ACK can be tested against the first call.

```sh
timeout -k 15s 1800s bash tests/e2e/voice-audio/asterisk/isolated/run-isolated.sh \
  "$NEW_EVIDENCE_DIRECTORY" "$PBX_PACKAGE" "$ISOLATED_BUILD_DIRECTORY" caller-first seat-first
```

The default four cases still run when modes are omitted. In summary.json, `complete` covers those four cases and `seatComplete` covers the two seat calls. Inspect failures, leftovers and each call's seat, receipt, counts and correlation. Either failure or unverified cleanup invalidates a run. A single seat mode runs for diagnosis. It leaves `seatComplete` false and proves nothing about two calls.

The caller hears the provider's initial reply. Only then does the operator claim the same queued call. Repeating the claim must leave a single reservation. A different operator must receive 409. The ringing seat has no media acknowledgement and the caller is still with AI.

## The media ACK

In the seat modes the Worker reaches the API through a loopback gate in `asterisk/isolated/api-seat.mjs`. It forwards every request and reply unchanged and holds back one thing: the Worker's own `pbx-media-ack`, until the wrong ones have been tried. Meanwhile the call has its human owner and both bridges, and the public status is still connecting. That is the state in which the API takes the ACK, so a refusal there is about what the ACK says.

The probe sends each ACK below to the formal `sessions/:sessionId/handoffs/:handoffId/pbx-media-ack` route, with the Worker's workload identity and a capability that the API issued. It reads every column of the session, handoff and call legs of both calls, and the PBX's bridges and channels, before and after each one.

| Signal            | What is sent                                            | Expected                       |
| ----------------- | ------------------------------------------------------- | ------------------------------ |
| `queued`          | This call's ACK while the caller waits                  | 409                            |
| `ringing`         | The same while the seat rings                           | 409                            |
| `staleWaiting`    | The Worker's capability from before the takeover        | 409                            |
| `staleTakeover`   | Its capability from before the completion               | 409                            |
| `otherHandoff`    | This call's session and lease, the first call's handoff | 409                            |
| `otherSession`    | The first call's session and lease, this call's handoff | 409                            |
| `otherCapability` | This call's session and handoff, the first call's lease | 403                            |
| (released)        | The Worker's own ACK, from the same state               | 201                            |
| `repeated`        | The Worker's accepted request again                     | 201, and no second takeover    |
| `seatLeft`        | The same after the seat hung up (seat-first)            | 409                            |
| `callEnded`       | The same after the caller hung up                       | 409, and the call stays closed |

Every refusal must carry `VOICE_SESSION_NOT_OWNER` and leave no column of either call changed. `otherHandoff` is the one that isolates the binding: this call is ready in every other respect, while the first call has ended by then. The API answers a repeated ACK with 201 and writes a new ACK time. Owner, lease, attempt, legs and bridge must stay, and the PBX must have dialed the seat once.

The Worker's request, the API's reply, the stored row and the ARI inventory are four separate sources. `checkBindings` compares the ACK version, time, session, handoff, operator, lease, attempt, legs and bridge across them. A stored version that agrees only with itself is not enough. Without the API's receipt, or with any signal in the table missing from the run, the call fails.

`readbackRejects` in the evidence are reads through `api-db/readback.ts`. They show that the readback notices a wrong receipt. They do not show what the API lets in.

## Audio and the end of the call

After pickup, the test reads the ARI bridge inventory and the channel events. The Worker relays audio between the carrier's media leg and the seat's media leg. They have distinct mixing bridges. The single-dialog packet decoder is restricted to the caller's ports. The seat keeps its own received audio.

After activation the caller sends a 700 Hz marker and the seat sends a 1100 Hz marker, each for 1.5 seconds. Each receiver must hear at least one second from the peer and under 100 ms of its own marker. The measurements use the recorded 8 kHz PCM, independent of the original prompts. The caller remains online for at least four seconds after the seat leaves in seat-first. After the caller's BYE the database must show one ended carrier and one call end event for this session. Both dialog and media must be terminal, and the original seven orphan checks must pass. The runner keeps raw captures in its private directory. Share only the redacted counts, digests, operating environment and full commit identifier.
