import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PCMU_SILENCE_BYTE } from "./track-analysis.mjs";
import { CUTOFF_REASONS, measurePlaybackCutoff } from "./playback-cutoff.mjs";

// `confirmation-echo-reference.ts` imports `"./audio-codec"` without an
// extension -- valid under `tsc`'s module resolution (which the project's
// own build uses), but not under Node's own ESM resolver. This patches only
// that one specifier so the two production modules can be imported and run
// directly, in-memory, with no build step, service, UA or network: the
// caller-leg speech/echo fixtures below are real `VoiceVadEchoGate`/
// `ConfirmationEchoReference` output, not a second, test-only VAD.
register(
  `data:text/javascript,${encodeURIComponent(
    `export async function resolve(specifier, context, nextResolve) {
      if (specifier === "./audio-codec") return nextResolve(specifier + ".ts", context);
      return nextResolve(specifier, context);
    }`,
  )}`,
  import.meta.url,
);

const AUDIO_CODEC_URL = new URL(
  "../../../../apps/voice-media-worker/src/media/audio-codec.ts",
  import.meta.url,
);
const CONFIRMATION_ECHO_REFERENCE_URL = new URL(
  "../../../../apps/voice-media-worker/src/media/confirmation-echo-reference.ts",
  import.meta.url,
);
const TRANSFORM_TYPES_FLAG = "--experimental-transform-types";

// `audio-codec.ts`'s `VoiceVadEchoGate` constructor uses a TypeScript
// parameter property (`constructor(private readonly options: ...)`), which
// Node's own stripping-only TypeScript support cannot erase -- it has to be
// *transformed* into a constructor-body assignment, not merely deleted --
// so importing it directly needs `--experimental-transform-types`. Plain
// `node --test` on this file (alone, or as part of the offline wildcard
// entries in `asterisk/README.md`/`sip-ua-preflight/README.md` that glob
// every `*.test.mjs` in this directory) does not pass that flag, and Node
// cannot enable it mid-process once the module loader has already started.
// Rather than require every such entry point to know about this file's own
// flag, or skip these cases, this file re-execs itself with the flag added
// the one time Node reports it is missing; the child inherits this same
// process's stdio and `NODE_TEST_CONTEXT`, so `node --test` (with or
// without `--test-reporter`) still sees exactly one well-formed run of this
// file's own tests, produced by the real production modules.
async function importProductionModules() {
  try {
    return {
      ...(await import(AUDIO_CODEC_URL)),
      ...(await import(CONFIRMATION_ECHO_REFERENCE_URL)),
    };
  } catch (err) {
    if (
      err?.code !== "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" ||
      process.execArgv.includes(TRANSFORM_TYPES_FLAG)
    ) {
      throw err;
    }
    const child = spawnSync(
      process.execPath,
      [
        TRANSFORM_TYPES_FLAG,
        ...process.execArgv,
        fileURLToPath(import.meta.url),
        ...process.argv.slice(2),
      ],
      { stdio: "inherit" },
    );
    process.exit(child.status ?? 1);
  }
}

const { VoiceVadEchoGate, muLawToPcm16, ConfirmationEchoReference } =
  await importProductionModules();

// Mirrors `native-voice-route.ts`'s own `DEFAULT_VAD_RMS_THRESHOLD` exactly,
// so a fixture built with this threshold has the same speechCandidate
// outcome the production route would compute for the same bytes.
const VAD_RMS_THRESHOLD = 400;

// Computes one caller frame's speech/echo evidence exactly as the
// production route does: `VoiceVadEchoGate.assessPcm16` over
// `muLawToPcm16`, optionally against a `ConfirmationEchoReference` already
// fed with the "sent" (callee) audio this frame might be an echo of.
function callerSpeechEvidence(payload, { echoReference } = {}) {
  const gate = new VoiceVadEchoGate({
    speechRmsThreshold: VAD_RMS_THRESHOLD,
    isLikelyEcho: echoReference
      ? (samples) => echoReference.isLikelyEcho(samples)
      : undefined,
  });
  const assessment = gate.assessPcm16(muLawToPcm16(payload));
  return {
    speechCandidate: assessment.speechCandidate,
    likelyEcho: assessment.likelyEcho,
    echoChecked: assessment.echoChecked,
  };
}

// Feeds `sentFrames` into a fresh reference in transmission order, exactly
// as the production route's own `RecentCarrierAudio`/`ConfirmationEchoReference`
// wiring records what it actually sent (see `recordSent`'s own doc comment).
function buildEchoReference(sentFrames) {
  const reference = new ConfirmationEchoReference();
  for (const frame of sentFrames) reference.recordSent(frame);
  return reference;
}

function alternatingPayload(a, b) {
  const payload = new Uint8Array(160);
  for (let i = 0; i < 160; i += 1) payload[i] = i % 2 === 0 ? a : b;
  return payload;
}

const SEQ_MOD = 0x10000;
const TS_MOD = 0x100000000;

// Every `callIdHash`/`playbackIdHash` fixture must be a real 64-character
// lowercase-hex digest -- the format `measurePlaybackCutoff` now requires,
// matching every other `*Hash` field in this evidence contract (see
// `evidence/format.mjs`'s own `hash`). This is not a literal SHA-256 of
// anything; it is just a deterministic, readable stand-in that hex-encodes
// a short test label (always `[0-9a-f]`, by construction) and zero-pads it
// out to exactly 64 characters, so two different labels never collide.
function idHash(label) {
  return Buffer.from(label, "utf8")
    .toString("hex")
    .padEnd(64, "0")
    .slice(0, 64);
}

const CALL_ID = idHash("call-abc");

function attribution(generation, playbackIdHash = idHash(`pb-${generation}`)) {
  return {
    callIdHash: CALL_ID,
    playbackIdHash,
    playbackGeneration: generation,
  };
}

// `positions` is the true generation/sequence order (its value); the array
// index is this track's own arrival order. `attributionFor` is only ever
// consulted for the "callee" direction -- the caller leg never carries
// playback attribution, and instead gets real `speech` evidence computed
// from its own payload (see `callerSpeechEvidence` above).
function buildTrack({
  direction,
  ssrc,
  baseSeq,
  baseTs,
  baseArrivalMs = 0,
  spacingMs = 20,
  arrivals,
  positions,
  payloadByte = () => 0x3c,
  payloadBytes,
  attributionFor = () => null,
  callIdHash = CALL_ID,
}) {
  return positions.map((pos, arrivalIndex) => {
    const payload = payloadBytes
      ? payloadBytes(pos, arrivalIndex)
      : new Uint8Array(160).fill(payloadByte(pos, arrivalIndex));
    return {
      direction,
      ssrc,
      callIdHash,
      payloadType: 0,
      sequenceNumber: (baseSeq + pos) % SEQ_MOD,
      timestamp: (baseTs + pos * 160) % TS_MOD,
      arrivalMs: arrivals
        ? arrivals[arrivalIndex]
        : baseArrivalMs + arrivalIndex * spacingMs,
      payload,
      attribution:
        direction === "callee" ? attributionFor(pos, arrivalIndex) : null,
      ...(direction === "caller"
        ? { speech: callerSpeechEvidence(payload) }
        : {}),
    };
  });
}

function buildCallerTrack(opts) {
  return buildTrack({
    direction: "caller",
    ssrc: 1111,
    baseSeq: 2000,
    baseTs: 900000,
    ...opts,
  });
}

function buildCalleeTrack(opts) {
  return buildTrack({
    direction: "callee",
    ssrc: 2222,
    baseSeq: 1000,
    baseTs: 500000,
    ...opts,
  });
}

// A single non-echo speech caller frame at the given arrival time -- the
// minimal evidence needed for `bargeInStartMs` to resolve to that instant.
function callerBargeInAt(arrivalMs) {
  return buildCallerTrack({ baseArrivalMs: arrivalMs, positions: [0] });
}

function mergeCall(...tracks) {
  return tracks.flat().sort((a, b) => a.arrivalMs - b.arrivalMs);
}

const selector = Object.freeze({
  callIdHash: CALL_ID,
  oldPlaybackGeneration: 1,
  oldPlaybackIdHash: idHash("pb-1"),
  newPlaybackGeneration: 2,
  newPlaybackIdHash: idHash("pb-2"),
});

test("minimal counterexample: barge-in start comes from the caller's own speech onset, not the callee's new-generation frame", () => {
  // Callee: 4 old-generation frames then 1 new-generation frame, all
  // audible. Caller: silent, then 3 audible frames -- the first non-echo
  // speech caller frame (at 20ms) is the real barge-in onset, well before
  // the callee's new generation is even observed (at 80ms).
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4],
    attributionFor: (pos) => attribution(pos < 4 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3],
    payloadByte: (pos) => (pos === 0 ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 20);
  assert.equal(result.lastOldFrame.arrivalMs, 60);
  assert.equal(result.firstNewFrame.arrivalMs, 80);
  assert.equal(result.residualFrameCount, 3);
  assert.equal(result.residualAudibleFrameCount, 3);
  assert.equal(result.residualSilentFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 60);
  assert.equal(result.bargeInCutoffMs, 60);
});

test("clean cutoff: old generation's last arrival is strictly before the caller's barge-in onset", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 5],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  // The caller's barge-in is observed exactly when the new generation's
  // first frame arrives (60ms); the old generation's last frame already
  // arrived at 40ms, so there is zero residual.
  const caller = callerBargeInAt(60);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 60);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 0); // 40 + 20 - 60
  assert.equal(result.bargeInCutoffMs, 0);
});

test("cutoffDelayMs can be negative (old generation already stopped before the barge-in), but zero subsequent callee observation withholds determinable", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(100);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.cutoffDelayMs, -80); // 0 + 20 - 100
  assert.equal(result.bargeInCutoffMs, 0);
  // The capture's last callee observation (20ms) is strictly before the
  // caller's barge-in (100ms) -- there is no evidence at all about what the
  // callee stream did once the caller actually interrupted.
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_AFTER_BARGE_IN,
  ]);
});

test("minimal counterexample: residual old-generation frames are silence-only, so no audible leak can be claimed", () => {
  // p0 (old) arrives at 0ms, p2 (new) at 20ms, p1 (old) arrives late at
  // 60ms -- after the caller's barge-in (observed at 20ms) -- but p1's
  // payload is silence, so this cannot be reported as a confirmed leak.
  const callee = buildCalleeTrack({
    positions: [0, 2, 3, 1],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
    payloadByte: (pos) => (pos === 1 ? PCMU_SILENCE_BYTE : 0x3c),
  });
  const caller = callerBargeInAt(20);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.RESIDUAL_SILENCE_ONLY]);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.residualSilentFrameCount, 1);
  // The silence-only residual frame's timing is still reported; only the
  // audible-leak claim is withheld.
  assert.equal(result.cutoffDelayMs, 60); // 60 + 20 - 20
});

test("minimal counterexample: an unattributed packet after the known anchors still blocks a confident claim", () => {
  // p2 (unattributed) arrives at 40ms, after both bargeInStartMs (20ms,
  // from p1/new) and lastOldFrame.arrivalMs (0ms, from p0/old) -- a window
  // bounded only by those two anchors would miss it entirely.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => {
      if (pos === 0) return attribution(1);
      if (pos === 1) return attribution(2);
      return null; // observed, but no playback identity at all
    },
  });
  const caller = callerBargeInAt(20);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW]);
  assert.equal(result.counts.unattributedFrameCount, 1);
  assert.equal(result.residualFrameCount, 0);
});

test("no evidence: zero new-generation frames still reports residual against observed old frames, but is not determinable", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: () => attribution(1),
  });
  const caller = callerBargeInAt(1000);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  // No new-generation frame was ever observed, *and* the capture's last
  // callee observation (40ms) is long before the caller's barge-in
  // (1000ms) -- both gaps are reported.
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_NEW_GENERATION_FRAMES,
    CUTOFF_REASONS.NO_OBSERVATION_AFTER_BARGE_IN,
  ]);
  assert.equal(result.firstNewFrame, null);
  // bargeInStartMs is caller-derived, independent of whether any new
  // generation frame was ever observed on the callee leg.
  assert.equal(result.bargeInStartMs, 1000);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.cutoffDelayMs, -940); // 40 + 20 - 1000
});

test("no evidence: zero old-generation frames observed means the prior playback's end cannot be located", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: () => attribution(2),
  });
  const caller = callerBargeInAt(5);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.NO_OLD_GENERATION_FRAMES]);
  assert.equal(result.lastOldFrame, null);
  assert.equal(result.residualFrameCount, null);
  assert.equal(result.cutoffDelayMs, null);
  assert.equal(result.bargeInCutoffMs, null);
  assert.equal(result.bargeInStartMs, 5);
  assert.ok(result.firstNewFrame);
});

test("no evidence: a present but entirely silent caller leg cannot support a barge-in claim, even with a clean callee transition", () => {
  const caller = buildCallerTrack({
    positions: [0, 1],
    payloadByte: () => PCMU_SILENCE_BYTE,
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED,
  ]);
  assert.equal(result.bargeInStartMs, null);
  assert.equal(result.residualFrameCount, null);
  assert.equal(result.cutoffDelayMs, null);
  assert.equal(result.bargeInCutoffMs, null);
  assert.ok(result.lastOldFrame);
  assert.ok(result.firstNewFrame);
});

test("no evidence: a generation whose every frame decodes silent cannot be shown to have ever played, even with zero residual", () => {
  // Both the single old-generation frame and the single new-generation
  // frame are literal PCMU silence; a byte-literal check and an
  // arrival-only check would both report a clean `true` cutoff here.
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
    payloadByte: () => PCMU_SILENCE_BYTE,
  });
  const caller = callerBargeInAt(5);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.OLD_GENERATION_SILENT_ONLY,
    CUTOFF_REASONS.NEW_GENERATION_SILENT_ONLY,
  ]);
});

test("decoded (not byte-literal) silence classification: a near-silent mu-law code that is not the literal silence byte is still silent", () => {
  // p1 (old, late reorder arrival) carries 0x7f -- mu-law's other
  // near-zero code, distinct from PCMU_SILENCE_BYTE (0xff) but decoding to
  // the same inaudible amplitude.
  const callee = buildCalleeTrack({
    positions: [0, 2, 1],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
    payloadByte: (pos) => (pos === 1 ? 0x7f : 0x3c),
  });
  const caller = callerBargeInAt(20);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.RESIDUAL_SILENCE_ONLY]);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.residualSilentFrameCount, 1);
});

test("cross-generation: a third playback attempt present in the capture is reported, not treated as old or new", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 5],
    attributionFor: (pos) => {
      if (pos < 2) return attribution(1);
      if (pos < 4) return attribution(2);
      return attribution(3, idHash("pb-3")); // a later, third generation (chained barge-in)
    },
  });
  const caller = callerBargeInAt(40);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.OTHER_PLAYBACK_PRESENT]);
  assert.equal(result.counts.otherPlaybackFrameCount, 2);
  assert.equal(result.counts.oldFrameCount, 2);
  assert.equal(result.counts.newFrameCount, 2);
});

test("a retried playback attempt within the selected old generation is reported as other-playback, not rejected as a contradiction", () => {
  // p1 shares the old generation (1) but was presented under a different
  // playbackIdHash -- a legitimate retry, per timeline.mjs's own convention
  // that one generation may be re-presented under more than one playback
  // ID (see output-fence.ts's accepted re-presentation path).
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => {
      if (pos === 0) return attribution(1, idHash("pb-1"));
      if (pos === 1) return attribution(1, idHash("pb-1-retry"));
      return attribution(2, idHash("pb-2"));
    },
  });
  const caller = callerBargeInAt(40);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.counts.oldFrameCount, 1);
  assert.equal(result.counts.newFrameCount, 1);
  assert.equal(result.counts.otherPlaybackFrameCount, 1);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.OTHER_PLAYBACK_PRESENT]);
});

test("loss: a lost callee sequence near the boundary is surfaced as a caveat rather than crashing or being silently ignored", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 4, 5], // position 3 (new generation's first frame) never arrives
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(60);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.PACKET_LOSS_PRESENT]);
  assert.equal(result.counts.lostPacketCount, 1);
  assert.equal(result.firstNewFrame.arrivalMs, 60); // pos=4 is the first observed new frame
});

test("loss: a lost caller sequence is also surfaced, not just loss on the callee leg", () => {
  const caller = buildCallerTrack({
    positions: [0, 2], // position 1 never arrives
    payloadByte: (pos) => (pos === 0 ? PCMU_SILENCE_BYTE : 0x3c),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.PACKET_LOSS_PRESENT]);
  assert.equal(result.counts.callerLostPacketCount, 1);
  assert.equal(result.counts.lostPacketCount, 0);
  assert.equal(result.bargeInStartMs, 20); // the caller's one audible frame
  assert.equal(result.residualFrameCount, 0);
});

test("reorder: arrival-time (not media-sequence) extremes select lastOldFrame when a lower-sequence old frame arrives last", () => {
  // p1 (old, sequence 1001) is the lowest-sequence old frame but arrives
  // last (60ms), after p2 (old, sequence 1002, arrives at 20ms). Selecting
  // lastOldFrame by max sequence would wrongly pick p2 (20ms) instead of
  // the frame that actually arrived last.
  const callee = buildCalleeTrack({
    positions: [0, 2, 3, 1],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(40);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.equal(result.lastOldFrame.sequence, 1001);
  assert.equal(result.lastOldFrame.arrivalMs, 60);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 40); // 60 + 20 - 40
  assert.equal(result.bargeInCutoffMs, 40);
});

test("reorder: arrival-time (not media-sequence) extremes select firstNewFrame when a higher-sequence new frame arrives first", () => {
  // p3 (new, sequence 1003) arrives first (20ms), before p2 (new,
  // sequence 1002, arrives at 60ms). Selecting firstNewFrame by min
  // sequence would wrongly pick p2 (60ms), missing the earlier evidence.
  const callee = buildCalleeTrack({
    positions: [0, 3, 1, 2],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.equal(result.firstNewFrame.sequence, 1003);
  assert.equal(result.firstNewFrame.arrivalMs, 20);
  assert.equal(result.lastOldFrame.sequence, 1001);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.residualFrameCount, 2);
  assert.equal(result.cutoffDelayMs, 60); // 40 + 20 - 0
});

test("duplicate: a retransmitted old-generation frame after cutover is not double-counted as a second residual frame", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 1], // position 1 (old generation) retransmitted last
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(60);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.counts.duplicatePacketCount, 1);
  assert.equal(result.lastOldFrame.sequence, 1002);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.determinable, true);
});

test("16-bit sequence wraparound on the callee leg spans the generation boundary without misclassification", () => {
  const callee = buildCalleeTrack({
    baseSeq: 65534,
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = callerBargeInAt(40);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.equal(result.lastOldFrame.sequence, 65535);
  assert.equal(result.firstNewFrame.sequence, 65536);
  assert.equal(result.residualFrameCount, 0);
});

test("16-bit sequence wraparound on the caller leg does not introduce spurious loss or reorder", () => {
  const caller = buildCallerTrack({
    baseSeq: 65534,
    positions: [0, 1, 2],
    payloadByte: (pos) => (pos === 0 ? PCMU_SILENCE_BYTE : 0x3c),
  });
  assert.equal(caller[0].sequenceNumber, 65534);
  assert.equal(caller[2].sequenceNumber, 0); // wraps
  const callee = buildCalleeTrack({
    baseArrivalMs: 10,
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.equal(result.counts.callerReorderedPacketCount, 0);
  assert.equal(result.counts.callerLostPacketCount, 0);
  assert.equal(result.bargeInStartMs, 20);
  assert.equal(result.residualFrameCount, 0);
});

test("barge-in speech observed only before the selected old generation's own first frame does not count as a reaction to it", () => {
  // The caller's only non-echo speech frame (0x31 @ 0ms) arrives before the
  // selected old generation's own first observed frame (@40ms) -- it
  // cannot be a reaction to a playback that had not yet been observed, so
  // it must not resolve `bargeInStartMs` to 0ms.
  const callee = buildCalleeTrack({
    baseArrivalMs: 40,
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4, 5],
    payloadByte: (pos) => (pos === 0 ? 0x31 : 0xff),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED,
  ]);
  assert.equal(result.bargeInStartMs, null);
  assert.equal(result.residualFrameCount, null);
});

test("a later barge-in, once the old generation has actually started, resolves to that later onset -- not the earlier pre-playback speech", () => {
  // Same capture as above, but the caller speaks again at 60ms, after the
  // old generation's own first frame (@40ms) -- that second utterance is
  // the real barge-in; the pre-playback blip at 0ms must not win by being
  // earlier in arrival order.
  const callee = buildCalleeTrack({
    baseArrivalMs: 40,
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3],
    payloadByte: (pos) => (pos === 0 || pos === 3 ? 0x31 : 0xff),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 60);
  assert.equal(result.lastOldFrame.arrivalMs, 80);
  assert.equal(result.residualFrameCount, 2); // old frames @60, @80
  assert.equal(result.cutoffDelayMs, 40); // 80 + 20 - 60
  assert.equal(result.bargeInCutoffMs, 40);
});

test("S1: an isolated speech onset that only ever occurs before the old generation starts, with no further onset once it does, gives no barge-in to anchor against even though every later frame still decodes as speech", () => {
  // The caller speaks once at 0ms (well before the old generation's own
  // first frame at 40ms) and never stops speaking (0x31) through 80ms,
  // falling silent only at 100ms. Production's own `!this.inSpeech` onset
  // gate fires exactly once, at 0ms; the unbroken run of further non-echo
  // speech frames at 20/40/60/80ms is a continuation of that same
  // utterance, not a second onset, so there is nothing within the old
  // generation's own window to anchor this cutoff against.
  const callee = buildCalleeTrack({
    baseArrivalMs: 40,
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4, 5],
    payloadByte: (pos) => (pos === 5 ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED,
  ]);
  assert.equal(result.bargeInStartMs, null);
  assert.equal(result.residualFrameCount, null);
});

test("S2: a second onset after the caller falls silent and speaks again, once the old generation has started, wins over an earlier out-of-window onset", () => {
  // Same shape as S1, but the caller falls silent at 60ms and speaks again
  // at 80ms -- a genuine second onset (a new `!this.inSpeech` transition),
  // this time within the old generation's own observed window [40,80].
  const callee = buildCalleeTrack({
    baseArrivalMs: 40,
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4, 5],
    payloadByte: (pos) => ([3, 5].includes(pos) ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 80);
  assert.equal(result.residualFrameCount, 1); // old frame @80 only
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 20); // 80 + 20 - 80
  assert.equal(result.bargeInCutoffMs, 20);
});

test("S3: a speech onset that only ever occurs well after the new generation already took over gives no evidence of a barge-in into the old generation", () => {
  // The old generation is observed only at 0/20ms; the new generation is
  // observed continuously from 40ms through 120ms. The caller's only
  // onset (100ms) lands squarely inside that already-established new
  // generation's own observed span, 60ms after it started -- this cannot
  // be evidence that the caller's speech is what cut the old generation
  // off, even though the raw arithmetic against `lastOldFrame` would
  // otherwise produce a (meaningless) negative `cutoffDelayMs`.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 5, 6],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4, 5, 6],
    payloadByte: (pos) => (pos < 5 ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED,
  ]);
  assert.equal(result.bargeInStartMs, null);
  assert.equal(result.residualFrameCount, null);
});

test("a caller frame whose RMS stays under the production VAD's speech threshold cannot support a barge-in claim", () => {
  // 0xfe is mu-law's other near-zero code (RMS 8, same as `VoiceVadEchoGate`
  // would compute for the production route's own default 400 threshold) --
  // audible enough to not be literal PCMU silence, but not a genuine speech
  // candidate either.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    baseArrivalMs: 40,
    positions: [0],
    payloadByte: () => 0xfe,
  });
  assert.equal(caller[0].speech.speechCandidate, false);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED,
  ]);
  assert.equal(result.bargeInStartMs, null);
});

test("a caller frame that matches recently-sent old-generation audio is flagged as echo and cannot support a barge-in claim", () => {
  // The old generation's first frame and the caller's one candidate frame
  // carry the identical alternating waveform; `ConfirmationEchoReference`
  // (fed with both sent old-generation frames, in transmission order) must
  // flag the caller frame as echo, the same way the production route's own
  // wiring would (native-voice-route.ts:417-419).
  const alternating = alternatingPayload(0x31, 0xb1);
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
    payloadBytes: (pos) =>
      pos === 0 ? alternating : new Uint8Array(160).fill(0x3c),
  });
  const echoReference = buildEchoReference([
    callee[0].payload,
    callee[1].payload,
  ]);
  const caller = buildCallerTrack({
    baseArrivalMs: 40,
    positions: [0],
    payloadBytes: () => alternating,
  });
  caller[0] = {
    ...caller[0],
    speech: callerSpeechEvidence(caller[0].payload, { echoReference }),
  };
  assert.equal(caller[0].speech.speechCandidate, true);
  assert.equal(caller[0].speech.likelyEcho, true);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED,
  ]);
  assert.equal(result.bargeInStartMs, null);
});

test("S4: a caller frame's claimed speech candidacy is rejected when its own (mutated) payload decodes as silence", () => {
  // `callerBargeInAt` computes real `speechCandidate: true` evidence for
  // its default 0x3c payload; filling the payload with silence afterward,
  // without recomputing `speech`, leaves a stale, contradictory claim --
  // the production route's own `callerSpeechEvidence` over the actual
  // (mutated) bytes would report `speechCandidate: false`.
  const caller = callerBargeInAt(20);
  caller[0].payload.fill(0xff);
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /speech_evidence_contradicts_silent_payload/,
  );
});

test("S4 (duplicate arrival): a repeated caller sequence's later arrival must have its own payload checked too, not only the first arrival's", () => {
  // Both arrivals of the same sequence start with an identical, genuinely
  // audible payload (byte 49), so their `speech` metadata -- computed once
  // at construction time -- agrees with each other (the duplicate
  // `sameCallerSpeech` consistency check above finds no contradiction
  // between the two). The *second* arrival's payload is then mutated to
  // silence (the PCMU silence byte) without recomputing `speech` -- the
  // same stale-evidence defect as S4 above, but on the duplicate arrival
  // the duplicate-consistency check alone cannot catch: comparing only the
  // two `speech` objects to each other says nothing about whether either
  // one still matches its *own* current payload, and the representative
  // frame `callerFrames` keeps for onset detection is always the *first*
  // arrival (still unmutated, byte 49), never this second one.
  const caller = buildCallerTrack({
    positions: [0, 0],
    arrivals: [20, 40],
    payloadByte: () => 49,
  });
  caller[1].payload.fill(PCMU_SILENCE_BYTE);
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /speech_evidence_contradicts_silent_payload/,
  );
});

test("S5: a callee payload that is only a length-bearing object, not real bytes, is rejected rather than fabricating clipped samples", () => {
  // `{ length: 160 }` is not a `Uint8Array`; `Uint8Array.from` on it (as
  // `track-analysis.mjs`'s own `reconstructTrackPcm` would do, were this
  // module not to reject it first) reads 160 `undefined` elements, each
  // coerced to mu-law byte `0x00` -- a clipped-magnitude code, not
  // silence -- fabricating audio that was never actually captured.
  const caller = callerBargeInAt(20);
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  callee[0].payload = callee[1].payload = { length: 160 };
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /invalid_payload_bytes/,
  );
});

test("S6: a caller payload that is only a length-bearing object, not real bytes, is rejected the same way", () => {
  const caller = callerBargeInAt(20);
  caller[0].payload = { length: 160 };
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /invalid_payload_bytes/,
  );
});

test("rejects a duplicate caller arrival whose speech evidence contradicts the first arrival of the same sequence", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  // Same position (so same unwrapped sequence) arriving twice, once
  // silent, once as real speech -- an irreconcilable contradiction about
  // the same physical frame, not resolvable by picking either arrival.
  const caller = buildCallerTrack({
    baseArrivalMs: 20,
    positions: [0, 0],
    payloadByte: (pos, arrivalIndex) =>
      arrivalIndex === 0 ? PCMU_SILENCE_BYTE : 0x31,
  });
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /conflicting_caller_speech_for_duplicate_sequence/,
  );
});

test("a duplicate caller arrival with consistent speech evidence is counted once, not twice", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    baseArrivalMs: 20,
    positions: [0, 0], // same sequence, retransmitted
    payloadByte: () => 0x3c,
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.equal(result.bargeInStartMs, 20);
  // Two raw arrivals of the same physical frame must be received as one.
  assert.equal(result.counts.callerAudibleFrameCount, 1);
});

test("rejects a caller packet whose top-level callIdHash names a different call, even though it carries no playback attribution", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = callerBargeInAt(40).map((packet) => ({
    ...packet,
    callIdHash: idHash("other-call"),
  }));
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /cross_call_packet/,
  );
});

test("rejects a non-integer (fractional millisecond) arrivalMs", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const caller = callerBargeInAt(20.5);
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /invalid_arrival_time/,
  );
});

test("rejects an arrivalMs so close to Number.MAX_SAFE_INTEGER that cutoff arithmetic could lose integer precision", () => {
  const M = Number.MAX_SAFE_INTEGER;
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [0, M - 1, M],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = buildCallerTrack({ positions: [0], arrivals: [1] });
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /invalid_arrival_time/,
  );
});

test("rejects a callee packet whose attribution names a different call", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) =>
      pos === 1
        ? {
            callIdHash: idHash("other-call"),
            playbackIdHash: idHash("pb-1"),
            playbackGeneration: 1,
          }
        : attribution(pos < 2 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /cross_call_attribution_packet/,
  );
});

test("rejects a duplicate arrival whose attribution disagrees with the first arrival of the same sequence", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 1],
    attributionFor: (pos, index) =>
      attribution(1, index === 3 ? idHash("pb-conflict") : idHash("pb-1")),
  });
  const caller = callerBargeInAt(0);
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /conflicting_attribution_for_duplicate_sequence/,
  );
});

test("rejects a playback ID that is reported under two different generations", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => ({
      callIdHash: CALL_ID,
      playbackIdHash: idHash("pb-shared"),
      playbackGeneration: pos < 2 ? 1 : 2,
    }),
  });
  const caller = callerBargeInAt(0);
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /inconsistent_generation_for_playback_id/,
  );
});

test("rejects malformed attribution missing a required field", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: () => ({ callIdHash: CALL_ID, playbackGeneration: 1 }),
  });
  const caller = callerBargeInAt(0);
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /malformed_attribution/,
  );
});

test("rejects malformed caller speech evidence missing a required field", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  caller[0].speech = { speechCandidate: true, likelyEcho: false };
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /invalid_caller_speech_evidence/,
  );
});

test("rejects a caller packet that carries playback attribution -- the caller leg is never itself a playback", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = [
    {
      direction: "caller",
      ssrc: 1111,
      callIdHash: CALL_ID,
      payloadType: 0,
      sequenceNumber: 2000,
      timestamp: 900000,
      arrivalMs: 0,
      payload: new Uint8Array(160).fill(0x3c),
      attribution: attribution(1),
      speech: { speechCandidate: false, likelyEcho: false, echoChecked: false },
    },
  ];
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /unexpected_caller_attribution/,
  );
});

test("rejects an empty capture and a capture missing one direction entirely", () => {
  assert.throws(() => measurePlaybackCutoff([], selector), /empty_track/);
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  assert.throws(
    () => measurePlaybackCutoff(callee, selector),
    /empty_track:caller/,
  );
  const caller = callerBargeInAt(0);
  assert.throws(
    () => measurePlaybackCutoff(caller, selector),
    /empty_track:callee/,
  );
});

test("rejects a packet tagged with an unknown direction", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  packets[0] = { ...packets[0], direction: "echo" };
  assert.throws(
    () => measurePlaybackCutoff(packets, selector),
    /unknown_source_direction:echo/,
  );
});

test("rejects a shared SSRC across directions", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0).map((packet) => ({
    ...packet,
    ssrc: 2222,
  }));
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /cross_direction_ssrc_reuse/,
  );
});

test("rejects invalid arrival times: null, a numeric string, and a negative value", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const withNullArrival = mergeCall(caller, callee);
  withNullArrival[withNullArrival.length - 1] = {
    ...withNullArrival[withNullArrival.length - 1],
    arrivalMs: null,
  };
  assert.throws(
    () => measurePlaybackCutoff(withNullArrival, selector),
    /invalid_arrival_time/,
  );

  const withStringArrivals = mergeCall(caller, callee).map((packet) => ({
    ...packet,
    arrivalMs: String(packet.arrivalMs),
  }));
  assert.throws(
    () => measurePlaybackCutoff(withStringArrivals, selector),
    /invalid_arrival_time/,
  );

  const withNegativeArrival = mergeCall(caller, callee);
  withNegativeArrival[0] = { ...withNegativeArrival[0], arrivalMs: -1 };
  assert.throws(
    () => measurePlaybackCutoff(withNegativeArrival, selector),
    /invalid_arrival_time/,
  );
});

test("rejects a profile override that deviates from the canonical PCMU 8kHz/20ms contract, even when internally consistent", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  // PT8 / 16kHz / 10ms / 160 samples is internally consistent
  // (10ms * 16000Hz / 1000 === 160) but is not the PCMU contract this
  // module's silence-decoding and precision assumptions depend on.
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, selector, {
        profile: {
          payloadType: 8,
          sampleRateHz: 16000,
          packetizationMs: 10,
          samplesPerPacket: 160,
        },
      }),
    /unsupported_profile_override/,
  );
});

test("rejects a selector whose new generation is not strictly greater than the old one", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: () => attribution(1),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  // `newPlaybackIdHash` is a real, validly-formatted 64-character hex
  // digest (`idHash("pb-2b")`) so the *only* contract this selector
  // violates is the generation-ordering check this test is actually
  // about -- not also, coincidentally, the hash-format check (a bare
  // `"pb-2b"` literal would already be rejected on format grounds alone,
  // which would let this test pass for the wrong reason).
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        callIdHash: CALL_ID,
        oldPlaybackGeneration: 2,
        oldPlaybackIdHash: idHash("pb-2"),
        newPlaybackGeneration: 2,
        newPlaybackIdHash: idHash("pb-2b"),
      }),
    /invalid_selector/,
  );
});

test("rejects a selector missing callIdHash or either playbackIdHash", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: () => attribution(1),
  });
  const caller = callerBargeInAt(0);
  const packets = mergeCall(caller, callee);
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        oldPlaybackGeneration: 1,
        oldPlaybackIdHash: idHash("pb-1"),
        newPlaybackGeneration: 2,
        newPlaybackIdHash: idHash("pb-2"),
      }),
    /invalid_selector/,
  );
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        callIdHash: CALL_ID,
        oldPlaybackGeneration: 1,
        newPlaybackGeneration: 2,
        newPlaybackIdHash: idHash("pb-2"),
      }),
    /invalid_selector/,
  );
  // Missing only `newPlaybackIdHash` -- the other two tests above cover a
  // missing `callIdHash` and a missing `oldPlaybackIdHash`, but neither
  // actually exercises this third field despite the test's own name
  // claiming to cover "either playbackIdHash".
  assert.throws(
    () =>
      measurePlaybackCutoff(packets, {
        callIdHash: CALL_ID,
        oldPlaybackGeneration: 1,
        oldPlaybackIdHash: idHash("pb-1"),
        newPlaybackGeneration: 2,
      }),
    /invalid_selector/,
  );
});

test("precisionMs reports the fixed PCMU packetization bound on every result", () => {
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  const caller = callerBargeInAt(0);
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.precisionMs, 20);
});

test("U1: a stray old-generation frame arriving after the new generation's own observed window has already closed is not confirmed residual, even though the raw arithmetic still has an anchor to compute against", () => {
  // Old generation observed at 0ms and -- late, reordered -- at 120ms; the
  // new generation is observed continuously at 40/60/80ms, fully starting
  // and ending well before the caller's only onset (100ms). By the time the
  // caller actually spoke, this capture already shows the system had moved
  // on to the new generation and (as far as this window shows) stayed
  // there; the 120ms old frame cannot be confirmed as genuine concurrent
  // playback this barge-in failed to stop -- it is indistinguishable from a
  // severely delayed packet of a generation that was superseded well
  // before the onset, by an unrelated earlier transition this pair's
  // selector does not cover.
  const callee = buildCalleeTrack({
    positions: [0, 2, 3, 4, 1],
    arrivals: [0, 40, 60, 80, 120],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4, 5],
    payloadByte: (pos) => (pos < 5 ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 100);
  assert.equal(result.lastOldFrame.arrivalMs, 120);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 40);
  assert.equal(result.bargeInCutoffMs, 40);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.OLD_FRAME_AFTER_NEW_GENERATION_ENDED,
  ]);
});

test("U1 (control): the same late old-generation frame is confirmed residual once the onset itself lands at the new generation's own first observed frame, instead of well after its last one", () => {
  // Identical callee capture to U1 above; only the caller's onset moves
  // from 100ms (after the new generation's observed window [40,80] has
  // already closed) to 40ms (exactly when that window opens) -- this is
  // the ordinary cutover case the production route's own `handleBargeIn()`
  // reacts to, and the 120ms old frame is now a genuine, confirmed
  // residual of *this* barge-in, not a stray leftover of an earlier one.
  const callee = buildCalleeTrack({
    positions: [0, 2, 3, 4, 1],
    arrivals: [0, 40, 60, 80, 120],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4, 5],
    payloadByte: (pos) => (pos < 2 ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 40);
  assert.equal(result.lastOldFrame.arrivalMs, 120);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 100);
  assert.equal(result.bargeInCutoffMs, 100);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
});

test("U2: a large, wholly unobserved gap between the old generation's last frame and a much later onset is not a confirmed clean cutoff, even though the only callee frame after the onset is already the new generation", () => {
  // Old generation observed only at 0/20ms; the caller's only onset is at
  // 200ms, 160ms after the old generation's last observed frame ended --
  // and the new generation's own first frame does not arrive until 220ms,
  // *after* the onset. Nothing (old or new) was actually observed in the
  // 180ms between the old generation's last frame and the onset; a
  // negative `cutoffDelayMs` here is a diagnostic about that unobserved
  // span, not confirmation the old generation had already, genuinely,
  // stopped cleanly before the caller spoke -- `NO_OBSERVATION_AFTER_BARGE_IN`
  // does not catch this, because *some* callee frame (the new one, at
  // 220ms) was observed after the onset; it is just the wrong frame to
  // establish anything about the onset instant itself.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [0, 20, 220],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.lastOldFrame.arrivalMs, 20);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.cutoffDelayMs, -160);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("V1: a new-generation frame that happens to arrive at the exact same instant as the onset does not retroactively bridge a large, otherwise-unobserved gap in the old generation", () => {
  // Same shape as U2 (old generation observed only at 0/20ms, onset at
  // 200ms, 180ms after the old generation's last observed frame), except
  // the new generation's first frame now arrives at exactly 200ms -- the
  // same instant as the onset -- instead of strictly after it (220ms).
  // `firstNewFrameArrivalMs > bargeInStartMs` is therefore false (not just
  // "not satisfied by a wide margin"), so a check keyed on that strict
  // inequality alone would wrongly treat the coincident new frame as
  // bridging evidence and report a spuriously "clean" cutoff
  // (`cutoffDelayMs = -160`, `reasons = []`). The new frame's arrival says
  // nothing about what the *old* generation was doing during the
  // preceding, wholly-unobserved 180ms span.
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [0, 20, 200],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.lastOldFrame.arrivalMs, 20);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.cutoffDelayMs, -160);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("V2: an isolated old-generation frame that only arrives after the onset cannot, by itself, prove the onset interrupted a still-playing old generation", () => {
  // Same shape as U2, except the old generation's second frame (p1) now
  // arrives late -- at 240ms, *after* the onset (200ms) and after the new
  // generation's own first frame (220ms) -- instead of on time at 20ms.
  // The raw arrival-extreme arithmetic still finds an anchor
  // (`lastOldFrame.arrivalMs = 240`) and produces a *positive*
  // `cutoffDelayMs` (60), so a check keyed only on `cutoffDelayMs < 0`
  // (the shape of the original U2 fix) does not fire at all here. But nothing
  // was actually observed between the old generation's one on-time frame
  // (0ms) and the onset (200ms); the late p1 is indistinguishable from an
  // ordinary delayed/reordered packet of a generation that may already have
  // ended, and cannot by itself confirm this onset cut off a still-playing
  // pb-1 -- unlike the "U1 (control)" case above, where the old generation's
  // own frames were continuously observed (via the dense, immediately-
  // adjacent new-generation frames) right up through the onset, with no
  // comparable unobserved span beforehand.
  const callee = buildCalleeTrack({
    positions: [0, 2, 1],
    arrivals: [0, 220, 240],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.lastOldFrame.arrivalMs, 240);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 60);
  assert.equal(result.bargeInCutoffMs, 60);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("W1: a single old-generation frame arriving close to the onset, reached via an arrival gap far larger than its own media-time advance, does not certify the gap before it was observed", () => {
  // Old generation observed at 0ms, then not again until 160ms -- a 160ms
  // arrival gap for a frame whose media time only advanced by one 20ms
  // packetization interval since the previous observation. Landing within
  // one ordinary jitter interval of the onset (200ms) is not, by itself,
  // evidence that the preceding ~180ms was actually observed; picking the
  // single latest-arriving old frame at or before the onset (the previous
  // approach) would have missed this entirely.
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [0, 160, 220],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.cutoffDelayMs, -20);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("W2: the same isolated old frame, delayed until it coincides exactly with the onset, still cannot certify continuity -- only that a residual frame was received", () => {
  // Same shape as W1, except the lone old frame now arrives at the exact
  // same instant as the onset (200ms) instead of 160ms -- it is still
  // reached via the same anomalous 200ms arrival gap for a 20ms media
  // advance, so it is confirmed residual (it did arrive at/after the
  // onset) without being usable to certify the old generation was still
  // playing continuously right up to that instant.
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [0, 200, 220],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 20);
  assert.equal(result.bargeInCutoffMs, 20);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("W1 (dropped attribution): dropping the only earlier old frame's attribution must not turn W1's own indeterminate result into a falsely clean one", () => {
  // Same capture as W1, except p0's attribution (the earlier of only two
  // old-generation frames) is cleared. `lastOldFrame` is unaffected (it
  // was always p1, not p0), so a fix that only widened the unattributed
  // window relative to `lastOldFrame` would still miss this.
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [0, 160, 220],
    attributionFor: (pos) => (pos === 0 ? null : attribution(pos < 2 ? 1 : 2)),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.cutoffDelayMs, -20);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.counts.unattributedFrameCount, 1);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW]);
});

test("W2 (dropped attribution): the same dropped earlier old frame, with the lone remaining old frame landing exactly on the onset, still must not be confirmed clean", () => {
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [0, 200, 220],
    attributionFor: (pos) => (pos === 0 ? null : attribution(pos < 2 ? 1 : 2)),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 20);
  assert.equal(result.bargeInCutoffMs, 20);
  assert.equal(result.counts.unattributedFrameCount, 1);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW]);
});

test("W3: an isolated, reordered, silent old frame landing just before the onset cannot bridge the gap left by the last audible old frame's own much earlier arrival", () => {
  // The old generation's last genuinely audible frame arrived at 40ms; a
  // lower-sequence, silent (0x7f) straggler then arrives at 180ms, just
  // inside the jitter window before the onset (200ms) -- but reaching it
  // from the last trustworthy (audible, in-order) observation at 40ms is
  // itself a 140ms arrival gap for a *negative* (reordered) media-time
  // step, so it cannot certify the old generation was still observed
  // continuously through to the onset.
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const callee = buildCalleeTrack({
    positions: [0, 2, 1, 3],
    arrivals: [0, 40, 180, 220],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
    payloadByte: (pos) => (pos === 1 ? 0x7f : 0x3c),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 0);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("X1: three consecutive late old-generation frames cannot each independently re-spend the jitter tolerance to bridge a cumulative gap no single hop actually covers", () => {
  // Each hop (0->60->120->180ms arrival) is only 40ms later than its own
  // 20ms media-time advance -- within the single-hop jitter tolerance in
  // isolation -- but the *cumulative* drift from the first observation
  // (0ms) to the last (180ms) is 120ms against only 60ms of real media
  // advance. Comparing every candidate only against the immediately
  // preceding accepted frame (rather than a single fixed reference) would
  // let each of these three hops spend its own fresh 40ms allowance,
  // wrongly certifying the old generation as observed right up to 180ms
  // (and, from there, within the ordinary 40ms gap of the 200ms onset).
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4],
    arrivals: [0, 60, 120, 180, 220],
    attributionFor: (pos) => attribution(pos < 4 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 0);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("X2: a single residual old-generation frame reached only via the same unbounded cumulative drift as X1 cannot certify the onset interrupted a still-playing generation", () => {
  // Same cumulative-drift shape as X1 (four hops, each individually within
  // the single-hop jitter tolerance, but 110ms of cumulative drift against
  // only 60ms of real media advance by the fourth old frame at 220ms --
  // which, being at/after the 200ms onset, is also the one residual
  // frame). Receiving that one residual frame is not, by itself, evidence
  // the onset interrupted a generation that was still genuinely playing.
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 5],
    arrivals: [0, 55, 110, 165, 220, 240],
    attributionFor: (pos) => attribution(pos < 5 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 40);
  assert.equal(result.bargeInCutoffMs, 40);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("X3: the same unbounded cumulative drift as X1/X2, with every late frame silent, still cannot certify continuity even though no residual frame is left to misreport as audible", () => {
  // Same arrival shape as X2 (minus the final new-generation frame moving
  // from 240ms to 220ms, so there is no residual frame at all -- the only
  // genuinely audible old frame is the very first one, at 0ms), but the
  // three late frames (55/110/165ms) are near-silent (0x7f) rather than
  // the ordinary 0x3c. Even with zero residual frames to misreport as
  // audible, the same per-hop tolerance reset would still wrongly certify
  // the old generation as observed right up to the onset.
  const caller = buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4],
    arrivals: [0, 55, 110, 165, 220],
    attributionFor: (pos) => attribution(pos < 4 ? 1 : 2),
    payloadByte: (pos) => (pos > 0 && pos < 4 ? 0x7f : 0x3c),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.cutoffDelayMs, -15);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("X4: the continuity check's boundary judgement must not depend on the capture's arbitrary base RTP timestamp", () => {
  // A single hop (0->60ms arrival, one sequence step = 20ms media advance)
  // sits exactly on the 40ms jitter-tolerance boundary (40ms arrival delta
  // minus 20ms media delta equals the 2*packetizationMs bound). Deriving
  // each frame's media-time-in-ms by dividing its own absolute tick count
  // by sampleRateHz, then subtracting two already-rounded results, can
  // land a hair's-width on the wrong side of that boundary purely because
  // of which base RTP timestamp the capture happened to start from -- even
  // though the *sequence-number* offset between the two frames (and thus
  // the real media-time advance) is identical either way. Both base
  // timestamps below must agree.
  const caller = buildCallerTrack({
    positions: Array.from({ length: 5 }, (_, i) => i),
    payloadByte: (pos) => (pos < 4 ? 0xff : 0x31),
  });
  const results = [500000, 841].map((baseTs) => {
    const callee = buildCalleeTrack({
      baseTs,
      positions: [0, 1, 2],
      arrivals: [0, 60, 100],
      attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
    });
    return measurePlaybackCutoff(mergeCall(caller, callee), selector);
  });
  for (const result of results) {
    assert.equal(result.bargeInStartMs, 80);
    assert.equal(result.residualAudibleFrameCount, 0);
    assert.equal(result.cutoffDelayMs, 0);
    assert.equal(result.bargeInCutoffMs, 0);
    assert.equal(result.determinable, true);
    assert.deepEqual(result.reasons, []);
  }
});

// Every Y case below shares the same caller track: silent for the first ten
// 20ms slots, a single non-echo speech frame at the eleventh (200ms) -- the
// same `bargeInStartMs = 200` onset `U2`/`V1`/`V2`/`W1`-`W3`/`X1`-`X3` already
// use. `callerSilentUntilOnset()` is only this fixture, factored out because
// every Y case needs it unchanged.
function callerSilentUntilOnset() {
  return buildCallerTrack({
    positions: Array.from({ length: 11 }, (_, i) => i),
    payloadByte: (pos) => (pos < 10 ? 0xff : 0x31),
  });
}

test("Y1: a lower-sequence old frame reordered in after the anchor has already advanced past it cannot refill the arrival gap the anchor left behind", () => {
  // p0 (seq0) arrives at 120ms and is the fixed reference; p2 (seq2)
  // arrives at 125ms, only 5ms of arrival delta for 40ms of media advance --
  // comfortably inside tolerance, so it genuinely extends the anchor to
  // 125ms. p1 (seq1) then arrives at 175ms: a single-fixed-reference
  // comparison against p0 alone sees only a 55ms arrival delta for 20ms of
  // media advance (35ms of drift, still under the 40ms bound) and wrongly
  // extends the anchor to 175ms, leaving only a 25ms gap to the 200ms onset.
  // But p1's sequence (1) is *behind* the anchor p2 already established
  // (sequence 2) -- it is a reordered straggler, not forward evidence, and
  // the real gap is from p2's own 125ms arrival to the 200ms onset (75ms),
  // wide enough that the old generation's continuity up to the onset cannot
  // be certified.
  const caller = callerSilentUntilOnset();
  const callee = buildCalleeTrack({
    positions: [0, 2, 1, 3],
    arrivals: [120, 125, 175, 220],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
    payloadByte: (pos) => (pos === 1 ? 0x7f : 0x3c),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.cutoffDelayMs, -5);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("Y2: a single hop's extra delay cannot be cancelled by the slack the earlier, on-time hops banked against a single fixed reference", () => {
  // Five frames (seq0-seq4) each arrive 5ms apart (80/85/90/95/100ms) --
  // comfortably ahead of their 20ms-per-hop media advance, so each hop's
  // own offset against the fixed reference (seq0 at 80ms) only grows more
  // negative and stays well within tolerance; nothing beyond this
  // early-but-bounded arrival is in play through 100ms. The sixth (seq5)
  // then arrives at 180ms: an isolated 80ms
  // arrival delta for only 20ms of media advance from the fifth frame --
  // 60ms of fresh drift, over the 40ms bound. Comparing only against the
  // single fixed reference (seq0 at 80ms) instead measures seq5's 100ms
  // cumulative arrival delta against 100ms of cumulative media advance
  // (seq5 - seq0 = 5 hops), a net drift of 0ms, wrongly certifying it.
  // Nothing actually bridged the 60ms gap between seq4 and seq5.
  const caller = callerSilentUntilOnset();
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 5, 6],
    arrivals: [80, 85, 90, 95, 100, 180, 220],
    attributionFor: (pos) => attribution(pos < 6 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 0);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("Y3: a cumulative drift spent in two unequal steps still cannot be masked by earlier on-time hops' banked slack, even with a residual frame to misreport as confirmed", () => {
  // Same first five on-time hops as Y2 (80-100ms), then two further hops
  // that each individually look like ordinary jitter against the
  // *immediately preceding* frame (100->150ms: 50ms arrival delta for 20ms
  // media advance, 30ms drift; 150->200ms: another 30ms drift) but whose
  // *cumulative* drift from the last genuinely-trusted frame (seq4 at
  // 100ms) already exceeds the 40ms bound by the second hop. A
  // single-fixed-reference comparison against seq0 (80ms) instead measures
  // seq6's 120ms cumulative arrival delta against 120ms of cumulative media
  // advance (6 hops) -- a net drift of 0ms -- wrongly certifying continuity
  // all the way to the 200ms onset, with seq6 itself landing exactly at it.
  const caller = callerSilentUntilOnset();
  const callee = buildCalleeTrack({
    positions: [0, 1, 2, 3, 4, 5, 6, 7],
    arrivals: [80, 85, 90, 95, 100, 150, 200, 220],
    attributionFor: (pos) => attribution(pos < 7 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 20);
  assert.equal(result.bargeInCutoffMs, 20);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);
});

test("Y (control): ten frames each arriving exactly on time, 20ms apart, are certified continuous right up to a 20ms gap before the onset -- the Y1-Y3 fix does not reject ordinary, undelayed delivery", () => {
  // Same shape as Y1-Y3 (a run of old-generation frames followed by a
  // caller onset at 200ms and a new-generation frame at 220ms), but with no
  // reordering and no extra per-hop delay anywhere in the run: every one of
  // the ten hops (seq0 at 0ms through seq9 at 180ms) has a zero arrival-vs-
  // media offset relative to the very first frame, so the running minimum
  // never has anything to reject against. The last old frame still leaves
  // a 20ms gap before the onset, well inside the 40ms bound.
  const caller = callerSilentUntilOnset();
  const callee = buildCalleeTrack({
    positions: Array.from({ length: 10 }, (_, i) => i),
    attributionFor: () => attribution(1),
  });
  const newFrame = buildCalleeTrack({
    baseArrivalMs: 220,
    positions: [10],
    attributionFor: () => attribution(2),
  });
  const result = measurePlaybackCutoff(
    mergeCall(caller, callee, newFrame),
    selector,
  );
  assert.equal(result.bargeInStartMs, 200);
  assert.equal(result.lastOldFrame.arrivalMs, 180);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 0);
  assert.equal(result.bargeInCutoffMs, 0);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
});

test("Z1: dropping one mid-chain old frame's own attribution must not turn a correctly-indeterminate chain result into a falsely clean one", () => {
  // The continuity chain above only ever walks *attributed* old frames
  // (`oldFrames`); the unattributed-window check used to start only at
  // `min(bargeInStartMs, lastOldFrame.arrivalMs)` -- derived from that same
  // `lastOldFrame`. With p0@110, p1@115, p2@180 all attributed, the chain
  // extends from p0 to p1 (5ms arrival delta for 20ms media advance) but
  // not from p1 to p2 (45ms arrival delta for 20ms media advance, over the
  // 40ms bound), stopping at p1 -- an 85ms gap to the 200ms onset.
  // Clearing p1's attribution removes it from `oldFrames` entirely (the
  // chain then has only p0 and p2, and the p0->p2 hop's own offset is back
  // inside tolerance) *without moving `lastOldFrame`* (still p2 either
  // way) -- so the window-based check must not rely on `lastOldFrame` to
  // notice the frame that went missing.
  const caller = callerSilentUntilOnset();
  const positions = [0, 1, 2, 3];
  const arrivals = [110, 115, 180, 220];
  const fullAttribution = buildCalleeTrack({
    positions,
    arrivals,
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const full = measurePlaybackCutoff(
    mergeCall(caller, fullAttribution),
    selector,
  );
  assert.equal(full.bargeInStartMs, 200);
  assert.equal(full.residualAudibleFrameCount, 0);
  assert.equal(full.cutoffDelayMs, 0);
  assert.equal(full.bargeInCutoffMs, 0);
  assert.equal(full.determinable, false);
  assert.deepEqual(full.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);

  const p1Dropped = buildCalleeTrack({
    positions,
    arrivals,
    attributionFor: (pos) => (pos === 1 ? null : attribution(pos < 3 ? 1 : 2)),
  });
  const dropped = measurePlaybackCutoff(mergeCall(caller, p1Dropped), selector);
  assert.equal(dropped.bargeInStartMs, full.bargeInStartMs);
  assert.equal(
    dropped.residualAudibleFrameCount,
    full.residualAudibleFrameCount,
  );
  assert.equal(dropped.cutoffDelayMs, full.cutoffDelayMs);
  assert.equal(dropped.bargeInCutoffMs, full.bargeInCutoffMs);
  assert.equal(dropped.counts.unattributedFrameCount, 1);
  assert.equal(dropped.determinable, false);
  assert.deepEqual(dropped.reasons, [CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW]);
});

test("Z2: the same dropped-attribution gap, with a residual frame still reported but not confirmed", () => {
  // Same shape as Z1, but p2 arrives exactly at the 200ms onset, so it is
  // itself a residual frame. Dropping p1's attribution must not promote
  // that residual from "reported but unconfirmed" to "confirmed clean
  // interruption" either -- the reported numbers must stay the same, only
  // `determinable`/`reasons` may change (to flag the missing evidence,
  // never to clear it).
  const caller = callerSilentUntilOnset();
  const positions = [0, 1, 2, 3];
  const arrivals = [130, 135, 200, 220];
  const fullAttribution = buildCalleeTrack({
    positions,
    arrivals,
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const full = measurePlaybackCutoff(
    mergeCall(caller, fullAttribution),
    selector,
  );
  assert.equal(full.bargeInStartMs, 200);
  assert.equal(full.residualAudibleFrameCount, 1);
  assert.equal(full.cutoffDelayMs, 20);
  assert.equal(full.bargeInCutoffMs, 20);
  assert.equal(full.determinable, false);
  assert.deepEqual(full.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);

  const p1Dropped = buildCalleeTrack({
    positions,
    arrivals,
    attributionFor: (pos) => (pos === 1 ? null : attribution(pos < 3 ? 1 : 2)),
  });
  const dropped = measurePlaybackCutoff(mergeCall(caller, p1Dropped), selector);
  assert.equal(dropped.bargeInStartMs, full.bargeInStartMs);
  assert.equal(
    dropped.residualAudibleFrameCount,
    full.residualAudibleFrameCount,
  );
  assert.equal(dropped.cutoffDelayMs, full.cutoffDelayMs);
  assert.equal(dropped.bargeInCutoffMs, full.bargeInCutoffMs);
  assert.equal(dropped.counts.unattributedFrameCount, 1);
  assert.equal(dropped.determinable, false);
  assert.deepEqual(dropped.reasons, [CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW]);
});

test("Z3: a dropped frame reordered in before every other known old frame cannot be bounded by narrowing the window to firstOldFrameArrivalMs either", () => {
  // p1 (seq1) arrives first, at 100ms -- *before* p0 (seq0) at 110ms, which
  // is itself the earliest-sequence old frame. Dropping p1's attribution
  // removes the single earliest observation in the whole capture. A
  // narrower fix that moved the unattributed-window's start to
  // `firstOldFrameArrivalMs` (the earliest *attributed* old frame, 110ms
  // once p1 is dropped) would still miss it, because that boundary itself
  // moved later as a direct result of the very attribution loss it is
  // supposed to catch. Only a window anchored to the full observed capture
  // -- not to any value computed from the remaining attributed frames --
  // can see it.
  const caller = callerSilentUntilOnset();
  const positions = [1, 0, 2, 3];
  const arrivals = [100, 110, 180, 220];
  const fullAttribution = buildCalleeTrack({
    positions,
    arrivals,
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const full = measurePlaybackCutoff(
    mergeCall(caller, fullAttribution),
    selector,
  );
  assert.equal(full.bargeInStartMs, 200);
  assert.equal(full.residualAudibleFrameCount, 0);
  assert.equal(full.cutoffDelayMs, 0);
  assert.equal(full.bargeInCutoffMs, 0);
  assert.equal(full.determinable, false);
  assert.deepEqual(full.reasons, [
    CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN,
  ]);

  const p1Dropped = buildCalleeTrack({
    positions,
    arrivals,
    attributionFor: (pos) => (pos === 1 ? null : attribution(pos < 3 ? 1 : 2)),
  });
  const dropped = measurePlaybackCutoff(mergeCall(caller, p1Dropped), selector);
  assert.equal(dropped.bargeInStartMs, full.bargeInStartMs);
  assert.equal(
    dropped.residualAudibleFrameCount,
    full.residualAudibleFrameCount,
  );
  assert.equal(dropped.cutoffDelayMs, full.cutoffDelayMs);
  assert.equal(dropped.bargeInCutoffMs, full.bargeInCutoffMs);
  assert.equal(dropped.counts.unattributedFrameCount, 1);
  assert.equal(dropped.determinable, false);
  assert.deepEqual(dropped.reasons, [CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW]);
});

test("AA1: an onset excluded only for preceding the old generation's own first observed frame cannot be ruled out when that frame's arrival is itself consistent with ordinary single-hop delay from that onset", () => {
  // Caller speaks at 40ms, falls silent, then speaks again at 80ms -- only
  // the second onset survives the "not before the old generation's own
  // first observed frame" filter, because that first old frame does not
  // arrive until 60ms, only one ordinary packetization interval (20ms)
  // after the 40ms onset. That gap is exactly consistent with the old
  // generation having actually been triggered *at* 40ms, with its own
  // audio simply delayed in transit -- in which case the accepted 80ms
  // onset would actually belong to a later, different cutover this
  // selector does not cover, not to this pair's own. A capture recorded
  // this way cannot tell the two narratives apart.
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4],
    payloadByte: (pos) => (pos === 2 || pos === 4 ? 0x31 : 0xff),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [60, 80, 100],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.EARLIER_ONSET_NOT_RULED_OUT,
  ]);
  // The diagnostic values this module would otherwise have reported as a
  // confirmed clean result are still reported -- only `determinable` and
  // `reasons` change.
  assert.equal(result.bargeInStartMs, 80);
  assert.equal(result.lastOldFrame.arrivalMs, 80);
  assert.equal(result.residualFrameCount, 1);
  assert.equal(result.residualAudibleFrameCount, 1);
  assert.equal(result.cutoffDelayMs, 20);
  assert.equal(result.bargeInCutoffMs, 20);
});

test("AA2: the same unresolved-earlier-onset ambiguity, with the accepted onset landing after the old generation's own last observed frame instead of coinciding with it", () => {
  // Identical shape to AA1, except the caller's second onset moves from
  // 80ms to 100ms -- strictly after the old generation's own last observed
  // frame (80ms) rather than coinciding with it, so there is zero residual
  // instead of one. The ambiguity is unchanged: the excluded 40ms onset is
  // still only 20ms before the old generation's own first observed frame
  // (60ms).
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4, 5],
    payloadByte: (pos) => (pos === 2 || pos === 5 ? 0x31 : 0xff),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [60, 80, 120],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.EARLIER_ONSET_NOT_RULED_OUT,
  ]);
  assert.equal(result.bargeInStartMs, 100);
  assert.equal(result.lastOldFrame.arrivalMs, 80);
  assert.equal(result.residualFrameCount, 0);
  assert.equal(result.cutoffDelayMs, 0);
  assert.equal(result.bargeInCutoffMs, 0);
});

test("AA (control): once the excluded onset is far enough from the old generation's own first observed frame that it could not plausibly explain that frame's arrival, the later onset is accepted without qualification", () => {
  // Same two-onset caller shape as AA1/AA2 (speaks at 40ms, falls silent,
  // speaks again at 80ms), but the old generation's own first observed
  // frame now arrives at 80ms -- a 40ms gap from the excluded 40ms onset,
  // twice the ordinary single-hop packetization interval and (by this
  // module's own existing jitter-tolerance bound, reused rather than
  // guessed at) too wide to still be explained by that onset having
  // triggered it. This is the positive counterpart to AA1/AA2: a clear,
  // unambiguous correspondence between the accepted onset and this old
  // generation's own observed presence, with no unresolved earlier
  // candidate competing for it.
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4],
    payloadByte: (pos) => (pos === 2 || pos === 4 ? 0x31 : 0xff),
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    arrivals: [80, 100, 120],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.bargeInStartMs, 80);
  assert.equal(result.lastOldFrame.arrivalMs, 100);
  assert.equal(result.residualFrameCount, 2);
  assert.equal(result.cutoffDelayMs, 40);
  assert.equal(result.bargeInCutoffMs, 40);
});

test("caller speech evidence combinations the production VoiceVadEchoGate could never actually produce are rejected, not just checked for the right field types", () => {
  // `VoiceVadEchoGate.assessPcm16()` only reports `likelyEcho: true` after
  // actually running the echo check (`echoChecked: true`), and only ever
  // runs that check on a frame already classified as a speech candidate
  // (`speechCandidate: true`): `likelyEcho` implies `echoChecked`, and
  // `echoChecked` implies `speechCandidate`. The four combinations below
  // (ordered `speechCandidate`/`likelyEcho`/`echoChecked`) each violate one
  // of those two implications and must all be rejected.
  const impossibleCombos = [
    [false, false, true], // echoChecked without speechCandidate
    [false, true, false], // likelyEcho without echoChecked
    [false, true, true], // echoChecked+likelyEcho without speechCandidate
    [true, true, false], // likelyEcho without echoChecked
  ];
  const callee = buildCalleeTrack({
    positions: [0, 1],
    attributionFor: (pos) => attribution(pos < 1 ? 1 : 2),
  });
  for (const [speechCandidate, likelyEcho, echoChecked] of impossibleCombos) {
    const caller = callerBargeInAt(0);
    caller[0].speech = { speechCandidate, likelyEcho, echoChecked };
    assert.throws(
      () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
      /invalid_caller_speech_evidence/,
    );
  }
  // The four combinations `VoiceVadEchoGate` *can* actually produce must
  // still be accepted -- this validation only rejects the impossible
  // shapes above, not any particular narrower subset of the possible ones.
  const possibleCombos = [
    [false, false, false],
    [true, false, false],
    [true, false, true],
    [true, true, true],
  ];
  for (const [speechCandidate, likelyEcho, echoChecked] of possibleCombos) {
    const caller = callerBargeInAt(0);
    caller[0].speech = { speechCandidate, likelyEcho, echoChecked };
    caller[0].payload.fill(speechCandidate ? 0x31 : 0xff);
    assert.doesNotThrow(() =>
      measurePlaybackCutoff(mergeCall(caller, callee), selector),
    );
  }
});

test("S1 (regression): mutating only one mid-utterance frame's likelyEcho to true without also setting echoChecked must be rejected, not silently treated as a new speech onset", () => {
  // Same continuous-speech-then-silence shape as the original S1 case, but
  // the frame at 60ms has its `likelyEcho` flipped to `true` without also
  // setting `echoChecked` -- a shape `VoiceVadEchoGate` could never
  // actually produce. Before this module rejected that shape, treating
  // `likelyEcho` as reliable on its own without checking `echoChecked`
  // would clear `inSpeech` at that frame and conjure a spurious second
  // onset at 80ms out of what the production gate would have reported as
  // one unbroken utterance, exactly reproducing the behavior the finding
  // this test guards against would otherwise reach.
  const caller = buildCallerTrack({
    positions: [0, 1, 2, 3, 4, 5],
    payloadByte: (pos) => (pos === 5 ? 0xff : 0x31),
  });
  caller[3].speech.likelyEcho = true; // arrival 60ms; echoChecked stays false
  const callee = buildCalleeTrack({
    baseArrivalMs: 40,
    positions: [0, 1, 2, 3],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  assert.throws(
    () => measurePlaybackCutoff(mergeCall(caller, callee), selector),
    /invalid_caller_speech_evidence/,
  );
});

test("same-millisecond callee arrivals are ordered by actual first-arrival index, not by media sequence, when selecting lastOldFrame/firstNewFrame", () => {
  // Old p1 (seq 1001), p2 (seq 1002) both arrive at 40ms, in that literal
  // capture order; new p4 (seq 1004), p3 (seq 1003) both arrive at 80ms,
  // also in that literal capture order (p4 before the lower-sequence p3 --
  // a genuine reorder). Sorting by sequence number before picking endpoints
  // (the previous approach) would place p1 before p2 (already the real
  // order here) but p3 before p4 (the wrong order), and then pick ties by
  // whichever element a strict `>`/`<` comparison happened to see first --
  // silently preferring the lower-sequence frame on every tie regardless of
  // which one actually arrived later. The real capture order makes p2 (not
  // p1) the actual last-arriving old frame, and p4 (not p3) the actual
  // first-arriving new frame.
  const caller = callerBargeInAt(40);
  const callee = buildCalleeTrack({
    positions: [1, 2, 4, 3],
    arrivals: [40, 40, 80, 80],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.lastOldFrame.sequence, 1002);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.firstNewFrame.sequence, 1004);
  assert.equal(result.firstNewFrame.arrivalMs, 80);
  // The delay and distinct-frame-count values this capture would report
  // regardless of which tied frame is selected are unaffected.
  assert.equal(result.residualFrameCount, 2);
  assert.equal(result.cutoffDelayMs, 20); // 40 + 20 - 40, via lastOldFrame
});

test("same-millisecond tie-break (reverse order): a lower-sequence old frame that arrives second at the tied instant still wins as lastOldFrame", () => {
  // p2 (seq 1002) arrives first, at 40ms; p1 (seq 1001) arrives second, at
  // the same 40ms -- the reverse of the usual sequence/arrival-index
  // correspondence. The lower-sequence frame (p1) is still the one that
  // actually arrived last in this capture, so it must still win the tie,
  // exactly as the forward-order case does.
  const caller = callerBargeInAt(40);
  const callee = buildCalleeTrack({
    positions: [2, 1, 3],
    arrivals: [40, 40, 60],
    attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.lastOldFrame.sequence, 1001);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.firstNewFrame.sequence, 1003);
});

test("same-millisecond tie-break (16-bit wraparound): the first-arrival tie-break still applies when the tied sequences straddle the wraparound boundary", () => {
  // Sequence 65535 (p1, unwrapped) arrives first, at 40ms; sequence 65534
  // (p0, unwrapped) arrives second, also at 40ms -- a reordered, tied pair
  // whose raw sequence numbers sit right at the 16-bit wraparound boundary.
  // p0's lower unwrapped sequence does not change that it is the one that
  // actually arrived second in this capture.
  const caller = callerBargeInAt(40);
  const callee = buildCalleeTrack({
    baseSeq: 65534,
    positions: [1, 0, 2],
    arrivals: [40, 40, 60],
    attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.lastOldFrame.sequence, 65534);
  assert.equal(result.lastOldFrame.arrivalMs, 40);
  assert.equal(result.firstNewFrame.sequence, 65536);
});

test("unattributed_frames_in_window is reported even when neither bargeInStartMs nor lastOldFrame could be computed at all", () => {
  // The caller leg is entirely silent (no barge-in evidence at all, so
  // `bargeInStartMs` stays `null`) and every callee frame is attributed to
  // the *new* generation only, with the selected old generation entirely
  // unobserved (`lastOldFrame` stays `null` too) -- the two-anchor block
  // that used to be the only place `unattributed_frames_in_window` could be
  // pushed from never runs in this capture at all, yet one of the two
  // callee frames still has no attribution whatsoever.
  const caller = buildCallerTrack({
    positions: [0, 1],
    payloadByte: () => PCMU_SILENCE_BYTE,
  });
  const callee = buildCalleeTrack({
    positions: [0, 1, 2],
    attributionFor: (pos) => (pos === 2 ? null : attribution(2)),
  });
  const result = measurePlaybackCutoff(mergeCall(caller, callee), selector);
  assert.equal(result.determinable, false);
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW,
    CUTOFF_REASONS.NO_OLD_GENERATION_FRAMES,
    CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED,
  ]);
  assert.equal(result.counts.unattributedFrameCount, 1);
  assert.equal(result.bargeInStartMs, null);
  assert.equal(result.lastOldFrame, null);
});

test("source identity: callIdHash and both playbackIdHash selector fields must be real 64-character hex digests, the same format every other *Hash field in this evidence contract already requires", () => {
  // `h`/`o`/`n` are each a valid 64-char lowercase-hex digest (made of
  // repeated hex digits, but still structurally valid) -- a legitimate
  // control showing the format check accepts any conforming digest, not
  // just this file's own `idHash`-derived fixtures. The three invalid
  // variants -- a blank callIdHash, two blank playbackIdHash values, and
  // a callIdHash `scenario/timeline.mjs`'s own correlation check already
  // rejects (`applyEvent` on `{ callIdHash: "constructor", ... }` yields
  // `missing_correlation`, via `Object.hasOwn(Object.prototype, ...)`) --
  // must all be rejected here too, not accepted as "non-empty enough".
  const [h, o, n] = Array.from("abc", (c) => c.repeat(64));
  const buildCapture = (callIdHash, oldId, newId) => {
    const caller = buildCallerTrack({
      callIdHash,
      positions: [0, 1],
      payloadByte: (pos) => (pos ? 0x31 : 0xff),
    });
    const callee = buildCalleeTrack({
      callIdHash,
      positions: [0, 1],
      attributionFor: (pos) => ({
        ...attribution(pos + 1, pos ? newId : oldId),
        callIdHash,
      }),
    });
    return mergeCall(caller, callee);
  };

  const controlResult = measurePlaybackCutoff(buildCapture(h, o, n), {
    ...selector,
    callIdHash: h,
    oldPlaybackIdHash: o,
    newPlaybackIdHash: n,
  });
  assert.equal(controlResult.determinable, true);
  assert.deepEqual(controlResult.reasons, []);
  assert.equal(controlResult.bargeInCutoffMs, 0);

  for (const [id, oldId, newId] of [
    [" ", o, n],
    [h, " ", "  "],
    ["constructor", o, n],
  ]) {
    assert.throws(
      () =>
        measurePlaybackCutoff(buildCapture(id, oldId, newId), {
          ...selector,
          callIdHash: id,
          oldPlaybackIdHash: oldId,
          newPlaybackIdHash: newId,
        }),
      /invalid_selector/,
    );
  }
});
