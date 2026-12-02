# DRTS paired-recording producer — Asterisk modules (not built/run here)

UV-REC-002-PBX-PAIRED-SOURCE's PBX-side producer for `DRTS_PAIRED_RECORDING()`
— the same-channel, dual-direction capture with a shared sample cursor that
`apps/voice-media-worker/src/pbx/ari-http-client.ts`'s `armPairedRecording`/
`readPairedRecording` (pinned at commit `16f368d055c1eb1ce9493106c78a892e26313ceb`
on a sibling, not-yet-merged branch) already assume exists.

**Status: design + reviewable C source only, not compiled or loaded.** This
VM must not start Asterisk, a real call, or any product/Docker service for
this task (see `AGENTS.md`'s VM restriction), and no vendored Asterisk
22.6.0 source tree or C toolchain is available offline here to actually
build against. The verified source of truth for this task's capture/
cursor/digest semantics is the offline-tested TypeScript reference model at
`../lib/paired-recording-producer.ts` / `../lib/paired-recording-contract.ts`
(`tests/unit/voice-native-sip-gcp/uv-rec-002-pbx-paired-source.test.ts`,
18/18 passing). Every file below is a direct, commented port of that model
into real Asterisk module code, for a future round with pinned-source build
access to compile, load, and fixture-replay — not a claim that it has
already passed that bar.

## Files

- `func_drts_paired_recording.c` — the dialplan function itself: arms an
  `AST_AUDIOHOOK_TYPE_SPY` (direction BOTH) on the carrier channel, commits
  one interleaved stereo frame only once both legs have delivered the same
  160-sample/20ms frame index, keeps a running SHA-256 over the committed
  prefix, and rejects (freezing, never un-committing) on missing consent,
  wrong-channel delivery, a truncated frame, or a sample-offset gap.
- `format_drts_paired.c` — registers the `.drtsp` (interleaved PCM) and
  `.cursor` (sidecar JSON) file extensions with Asterisk's format registry
  purely so the existing, already ARI-authenticated
  `GET /recordings/stored/{name}/file` route can locate and serve files the
  function module writes directly via stdio.
- `sha256.{c,h}` — vendored, public-domain SHA-256 (Asterisk core does not
  guarantee a public SHA-256 symbol across build configurations).
- `Makefile` — the reproducible build command against a pinned, extracted
  `asterisk-22.6.0-GCP-pilot` source tree (`ASTERISK_PINNED_VERSION`/
  `ASTERISK_PINNED_PACKAGE` in `../lib/constants.ts`); fails closed
  (`verify-pinned-source`) if `ASTERISK_SRC` isn't actually that release.
  Not invoked by this task.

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

- Compile against the actual pinned Asterisk 22.6.0 headers and fix any
  ABI mismatches (`ast_audiohook_init` argument shape, `ast_format_def`
  vtable fields, `ao2_alloc`/`ao2_container_alloc` hash/cmp signatures for
  that exact release) this sandbox cannot verify.
- Port `PairedRecordingCapture.acceptRetransmit`'s exact-content comparison
  (reject a corrupted/mismatching retransmit at an already-committed
  offset) into `drts_accept_frame()` — the C file currently treats any
  retransmit as a benign no-op and defers the byte-comparison to this
  follow-up (see the comment at that call site).
- Load the compiled module against a real (or emulated) Asterisk instance
  and replay the same fixture set
  (`tests/unit/voice-native-sip-gcp/uv-rec-002-pbx-paired-source.test.ts`)
  as a live/integration check — explicitly out of scope for this task's
  bounded-repo verification.
