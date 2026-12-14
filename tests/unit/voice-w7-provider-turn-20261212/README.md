# W7 provider turn binding

Run from the repository root with the existing workspace dependencies.

```sh
timeout 120s pnpm exec vitest run --maxWorkers=2 tests/unit/voice-w7-provider-turn-20261212
timeout 120s pnpm exec tsc --project tests/unit/voice-w7-provider-turn-20261212/tsconfig.json --incremental false --noEmit
```

The fixtures use both production adapters, the route scheduler and the native
tool executor. In-memory transports and a controlled API boundary let the
tests release reads in reverse order and hold writes across turn changes.
Other cases cover duplicated and missing identifiers, caller interruption,
late responses, replay across reconnects, and a reconnect during admission.

Only a matching active OpenAI response on a known connection supplies a
shared provider response ID. Gemini's locally assigned response counter is
kept out of the trusted provider ID. Its actual connection generation is
available only after setup succeeds. An unknown generation is represented
by zero. The existing per-call response fallback cannot prove a shared turn.
The playback fence continues to govern readback evidence separately.

This is offline coverage for VA-R03. Hosted evidence still requires a live
provider turn, independently observed API calls and matched wire results.
