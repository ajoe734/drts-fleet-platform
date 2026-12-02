# DRTS paired-recording producer — Asterisk modules (syntax-checked, not linked/run here)

UV-REC-002-PBX-PAIRED-SOURCE's PBX-side producer for `DRTS_PAIRED_RECORDING()`
— the same-channel, dual-direction capture with a shared sample cursor that
`apps/voice-media-worker/src/pbx/ari-http-client.ts`'s `armPairedRecording`/
`readPairedRecording` (pinned at commit `16f368d055c1eb1ce9493106c78a892e26313ceb`
on a sibling, not-yet-merged branch) already assume exists.

**Status: syntax-checked against real pinned Asterisk 22.6.0 headers; not
linked, loaded, or run.** This task's own offline native-validation harness
(`.local/supervisor-monitor-20261202/1821-asterisk-22.6.0-native-validation/`,
a vendored, extracted `asterisk-22.6.0` source tree + sysroot + a
`syntax-check-module` script) compiles `func_drts_paired_recording.c` with
`gcc -std=gnu11 -fsyntax-only` against the real headers — zero errors,
zero warnings from this module's own code. `format_drts_paired.c` was
checked the same way with an equivalent command (same include paths). The
vendored `sha256.{c,h}` digest implementation was independently verified
against Python's `hashlib` (17 one-shot vectors + 848 incremental
frame-prefix checks; see
`.local/supervisor-monitor-20261202/1819-rec-002-native-digest-fixture.json`).
None of this links a `.so`, loads a module into Asterisk, or starts a real
call — this VM must not do any of that (see `AGENTS.md`'s VM restriction).
The first draft of this module used `manipulate_callback`, which Asterisk
only ever invokes for `AST_AUDIOHOOK_TYPE_MANIPULATE` hooks (confirmed by
reading `main/audiohook.c`'s own dispatch in the vendored source) — a
`TYPE_SPY` hook like this one would silently capture nothing. It now uses
the same thread + `ast_audiohook_read_frame_all()` pull model
`apps/app_mixmonitor.c`'s own recording thread uses (confirmed against that
same vendored source), including its `MUXFLAG_INTERLEAVED` stereo-interleave
layout as the precedent for this module's own inbound/outbound
interleaving. The offline-tested TypeScript reference model at
`../lib/paired-recording-producer.ts` / `../lib/paired-recording-contract.ts`
(`tests/unit/voice-native-sip-gcp/uv-rec-002-pbx-paired-source.test.ts`,
18/18 passing) remains this task's verified source of truth for the
capture/cursor/digest *semantics*; this C module is a real, header-checked
implementation of them, not yet linked or run end-to-end.

## Files

- `func_drts_paired_recording.c` — the dialplan function itself: checks
  post-consent once at arm time, then attaches an `AST_AUDIOHOOK_TYPE_SPY`
  (direction BOTH, `TRIGGER_SYNC`) audiohook on the carrier channel and
  spawns a dedicated thread (the same `ast_audiohook_read_frame_all()` pull
  model `apps/app_mixmonitor.c` uses) that commits one interleaved stereo
  160-sample/20ms window per read, keeps a running SHA-256 over the
  committed prefix, and freezes (never un-committing) on a window missing
  either direction (a gap) or the `DRTS_MAX_SAMPLES` cap.
- `format_drts_paired.c` — registers the `.drtsp` (interleaved PCM) and
  `.cursor` (sidecar JSON) file extensions with Asterisk's format registry
  purely so the existing, already ARI-authenticated
  `GET /recordings/stored/{name}/file` route can locate and serve files the
  function module writes directly via stdio.
- `sha256.{c,h}` — vendored, public-domain SHA-256 (Asterisk core does not
  guarantee a public SHA-256 symbol across build configurations).
- `Makefile` — the reproducible link/install build against a pinned,
  extracted `asterisk-22.6.0-GCP-pilot` source tree (`ASTERISK_PINNED_VERSION`/
  `ASTERISK_PINNED_PACKAGE` in `../lib/constants.ts`); fails closed
  (`verify-pinned-source`) if `ASTERISK_SRC` isn't actually that release.
  Not invoked by this task — the syntax-checking above used this task's
  own evidence-dir harness and its own ad hoc gcc invocation, not this
  Makefile, and did not link a `.so`.

## Final (post-hangup) readback

The function's own `read()` only works against a live channel (matching
today's `readPairedRecording`, which calls ARI's per-channel
`GET /channels/{id}/variable` — expected to 404 once the carrier channel is
truly gone, per
`.local/supervisor-monitor-20261202/1759-rec-002-paired-provider-ari-transport-replay.json`'s
own `carrier-gone` fixture). The consumer side doesn't yet have a method for
reading the *final* cursor after hangup — that is Claude2's worker/API
wiring, not in this task's `write_scopes`.

This module makes that read possible on the PBX side without depending on
the dead channel at all: on every committed frame it durably (atomically:
write-temp + rename) rewrites the same cursor JSON to
`<AST_RECORDING_DIR>/<captureId>.cursor`, retrievable through the exact
same, already-authenticated `GET /recordings/stored/{captureId.cursor}/file`
mechanism used for the PCM bytes — no live channel, shadow channel, or new
ARI resource required. A follow-up task should wire the worker's consumer
side to read that sidecar for the final cursor once the carrier leg is
gone, instead of retrying the per-channel variable route.

## Open items for a real-build follow-up

- Actually link (`gcc -shared`, via this directory's `Makefile`) and load
  both modules into a real (or emulated) Asterisk 22.6.0 instance, and
  replay the same fixture set
  (`tests/unit/voice-native-sip-gcp/uv-rec-002-pbx-paired-source.test.ts`)
  as a live/integration check — explicitly out of scope for this task's
  bounded-repo verification (no Asterisk/real-call/product-service start
  is allowed on this VM; see `AGENTS.md`). Syntax-checking against the real
  headers (above) catches ABI mismatches but not link-time or runtime
  behavior (thread scheduling, `ast_audiohook_read_frame_all`'s actual
  pairing/flush behavior under `AST_AUDIOHOOK_TRIGGER_SYNC`, file I/O
  errors).
- "Wrong leg" and byte-exact retransmit rejection (both covered by the TS
  reference model's fixtures) are deliberately NOT ported into this C
  module — see the comment at the top of `func_drts_paired_recording.c`
  for why neither has a real analogue at the audiohook layer. If a future
  round finds a real failure mode these map to (e.g. a caller reusing one
  captureId across two different channels), add a check for that specific
  scenario rather than forcing the TS model's exact per-frame shape here.
- The worker-side consumer does not yet read the `.cursor` sidecar this
  module writes for the final (post-hangup) cursor — see "Final (post-
  hangup) readback" above. That wiring is Claude2's worker/API task, not
  in this task's `write_scopes`.

## Prepare the pilot source

Run the preparation target on the disposable Asterisk 22.6.0 source tree
before building the Asterisk binary and the custom modules. The target
verifies the stock files, applies the bundled pilot patch and records
the resulting fingerprints. Repeating it verifies the same prepared
tree.

```sh
make -C infra/gcp/voice-pbx/asterisk-modules ASTERISK_SRC="$asterisk_source" prepare-paired-source
```

Configure and build Asterisk from that tree. Use the same source tree
for the custom module build so both use the patched headers.
