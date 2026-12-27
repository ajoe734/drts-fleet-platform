# Formal API handoff on the isolated PBX

This opt-in check uses the existing isolated runner. It starts the selected Asterisk package, the candidate's API and media Worker, a fresh PostgreSQL database and two PJSUA2 clients. The provider reply and Google identity responses are local doubles. The takeover request uses the isolated operator and the API's test authentication mode. No live carrier, staff member, provider or production data is involved. Keep livePasses at zero. The existing H cases and their required evidence still apply.

Run the fast tests at the repository root with a timeout.

```sh
timeout 60s node --test tests/e2e/voice-audio/scenario/api-seat.test.mjs
```

For a committed clean candidate, provide the existing pinned PBX package, a new private evidence directory and the reusable isolated build directory. Run both modes in one invocation so the second session can be tested against the first handoff's actual receipt.

```sh
timeout -k 15s 1800s bash tests/e2e/voice-audio/asterisk/isolated/run-isolated.sh \
  "$NEW_EVIDENCE_DIRECTORY" "$PBX_PACKAGE" "$ISOLATED_BUILD_DIRECTORY" caller-first seat-first
```

The default four cases still run when modes are omitted. Running only the seat pair leaves the complete flag for those four cases false. In summary.json inspect failures, leftovers and each call's seat, receipt, counts and correlation. Either failure or unverified cleanup invalidates a run. The second seat call must report crossCallRejected. Individual modes run for diagnosis and do not prove cross-call isolation.

The caller hears the provider's initial reply. Only then does the operator claim the same queued call. Repeating the claim must leave a single reservation. A different operator must receive 409. The ringing seat has no media acknowledgement and the caller is still with AI. After pickup, the test reads the committed lease, media acknowledgement, operator and attempt records, the ARI bridge inventory and the channel events. The Worker relays audio between the carrier's media leg and the seat's media leg. They have distinct mixing bridges. The single-dialog packet decoder is restricted to the caller's ports. The seat keeps its own received audio.

After activation the caller sends a 700 Hz marker and the seat sends a 1100 Hz marker, each for 1.5 seconds. Each receiver must hear at least one second from the peer and under 100 ms of its own marker. The measurements use the recorded 8 kHz PCM, independent of the original prompts. The caller remains online for at least four seconds after the seat leaves in seat-first. After the caller's BYE the database must show one ended carrier and one call end event for this session. Both dialog and media must be terminal, and the original seven orphan checks must pass. The runner keeps raw captures in its private directory. Share only the redacted counts, digests, operating environment and full commit identifier.
