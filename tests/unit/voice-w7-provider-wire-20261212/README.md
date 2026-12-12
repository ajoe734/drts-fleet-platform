# W7 provider wire observations

Run from the repository root. The tests inject an in-memory socket into the
hosted transport and use the production OpenAI and Gemini adapters. They
require no provider, listener, PBX, credentials or database.

```sh
timeout 120s pnpm exec vitest run --maxWorkers=2 tests/unit/voice-w7-provider-wire-20261212
timeout 120s pnpm exec tsc --project tests/unit/voice-w7-provider-wire-20261212/tsconfig.json --incremental false --noEmit
```

A hosted runner can import `subscribeNativeProviderObservation` from the
worker's `providers/native-voice/hosted-native-websocket` module before
calling the existing worker entry point in that process. Call the returned
unsubscribe function in `finally`. Subscriptions apply to new connections
only. Keep the callback synchronous and short. Each immutable event contains
an independent connection digest and a sequence starting at one.

- `argument_delta` and `arguments_complete` identify provider protocol
  events. OpenAI argument events require a non-empty item ID and a
  non-negative integer output index. A done frame can contain invalid JSON
  or invalid tool arguments. Gemini calls with omitted or null `args` are
  observed as complete, matching the adapter's empty-object default.
  Join the actual execution boundary by call ID before assessing VA-R01.
  Replayed wire events remain visible even where dispatch deduplicates them.
- `tool_result_sent` means the socket accepted a send. It does not confirm
  provider receipt. A result whose provider turn is ambiguous or untracked
  omits that turn. Never guess missing associations.
- Wire call IDs use SHA-256 of the original UTF-8 ID. OpenAI turns use SHA-256
  of the connection digest, a colon, and the original response ID. Gemini
  supplies complete calls without a wire turn ID. Its adapter prefixes API
  call IDs with a generation. Do not equate those hashes with wire hashes.
- Record elapsed time at the collector, then project only allowed fields
  through the D2 evidence validator. Internal observations cannot establish
  a deployed run, a reconnect, a session restoration, or F4 acceptance.

The tests include invalid frames, duplicates, reordered results, failed sends,
unsubscription, observer failures, concurrent connections and unchanged
hosted grant, endpoint, expiry and Vertex first-frame checks.
