# What a provider connection has loaded

`VOICE-COMPOSE-GAP3-WORKER-OBSERVATION-20261226`, the third gap that
`VOICE-E2E-COMPOSE-001-DEV-29` found in the Worker's native observation.

A second callback of `subscribeNativeProviderObservation` receives one
`NativeProviderSessionObservation` for each acknowledged session setup.

```ts
subscribeNativeProviderObservation(
  (event) => send({ event }), // As before. Nothing in these events changed.
  (session) => send({ session }),
);
```

Join a tool pair to the last session with the same `connection_sha256` whose
`after_sequence` is lower than the pair's `sequence`.

| Approved value     | Field                          | OpenAI                                                  | Gemini on Vertex AI                                        |
| ------------------ | ------------------------------ | ------------------------------------------------------- | ---------------------------------------------------------- |
| `provider`         | `provider`                     | `openai`, approved as `openai_realtime`                 | `gemini_vertex`, approved as `gemini_live`                 |
| `model`            | `model`                        | The `session.updated` reply                             | The setup frame that `setupComplete` accepted              |
| `protocol`         | `protocol`                     | `ga`, if the reply has the GA session type              | The API version in the address that the socket reports     |
| `region`           | `region`, `region_source`      | `worker_platform`: Cloud Run's metadata for this Worker | `provider_endpoint`: the address that the socket reports   |
| `promptSha256`     | `baseline_instructions_sha256` | The reply. The clock text is not part of it             | The accepted setup frame. The clock text is not part of it |
| `toolSchemaSha256` | `tool_schema_sha256`           | The reply, as `manifestSha256`                          | The accepted setup frame, as `manifestSha256`              |

Without an acknowledgement on the same socket there is no record. A value that
cannot be read is left out. No setting takes its place.

## Limits

- OpenAI's endpoint names no region. `region` is where the Worker runs, which is
  what an approved run states for OpenAI. It does not say where OpenAI processes
  the call. Outside Cloud Run it is missing.
- OpenAI's `response.create` can replace the instructions and tools for one
  response. The record describes the session, not such a response.
- Only the main dialogue has instruction digests. A confirmation quotes the
  caller's booking, so its record says `instructions_kind: "other"`.
- The Worker leaves out or narrows `begin_identity_verification` when the line
  cannot deliver a method, so `tool_schema_sha256` depends on that too.
- `tests/e2e/voice-audio/faults/isolated/provider-peer.mjs` replies with only
  what it was sent, which has no model. Its reply needs `model` before an
  isolated run can show one. That file is outside this task's scope.

## Evidence

Development VM, code at `32a24906dc`, base `84ef2d6ccd`. No provider was called
and nothing was billed.

| Acceptance                                                                  | Source                                                                           | Before → after                                                                                                             | Check                                                                                                                                                                      |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Acknowledgement, model, protocol, instructions and tools of the same socket | `createNativeProviderProjection`, `describeOpenAiSession`, `describeGeminiSetup` | The base has no such record → one for each acknowledged setup                                                              | 28 tests here, through the Worker's composition and both real session classes. 19 changed copies of the source each fail at least one, the unchanged copy passes           |
| Region from the connection or the platform, never a fixed value             | `createSessionReporter`, `createCloudRunRegionReader`                            | No region → Vertex from the socket's address, OpenAI from Cloud Run. Missing for another address, server, status or format | The same tests. A compiled Worker over real loopback WebSockets, with a loopback metadata server: region present. With this VM's own metadata server (404): region missing |
| No credentials, OTP, call content or personal data                          | `loadedInstructions`, `loadedTools`                                              | Not applicable → fixed names and digests of public texts only                                                              | A confirmation with an address and a phone number leaves neither text nor digest                                                                                           |
| Confirmation isolation and echo handling unchanged                          | No change to the session classes, `server.ts` or `server/`                       | Same                                                                                                                       | Existing suites below                                                                                                                                                      |
| Existing subscribers unchanged                                              | `subscribeNativeProviderObservation`                                             | Same events and sequence numbers                                                                                           | Existing exact event lists pass unedited                                                                                                                                   |

Commands, all with exit code 0:

- `cd apps/voice-media-worker && ../../node_modules/.bin/vitest run`: 28 passed.
- Root `vitest run`: wire, disconnect, unknown tool and native tool events 79,
  `uv-native-001`, `002` and `004` 171, composition, tool schema, worker profile
  and compose 129, recording consent, clock and deployment 25, recovery 1,046.
- `node --test` on six `tests/d2/voice-customer-service` files and
  `ci/hosted-plan.test.mjs`: 353 passed.
- `tsc` for the Worker, this test file and the 22 root test files that import a
  changed module. `eslint` on the Worker's `src` and `tests`. `prettier --check`
  on the changed files.

`wires recovery through main` timed out at 5 s in three of four runs beside a `tsc`
of the whole root project under this worker's 5 GiB memory limit. Side by side
without it, the base and this change each passed three times, in 2.7–3.2 s and
3.5 s. The full suite then passed. That root `tsc` did not finish here within
500 s, so only hosted CI checks the whole project.

Not verified: a live OpenAI or Vertex reply, and Cloud Run's own metadata answer.
Both need an approved run. Hosted CI runs neither this directory nor any other
test of this package: the root `vitest.config.ts` does not include `apps/`, and
the package list in the workflows does not name `@drts/voice-media-worker`.
