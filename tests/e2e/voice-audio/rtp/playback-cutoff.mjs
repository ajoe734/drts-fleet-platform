import {
  PCMU_TRACK_PROFILE,
  analyzeTrackPackets,
  buildTrackWav,
  describeTrackWav,
  reconstructTrackPcm,
  unwrapSequenceNumbers,
  validateTrackProfile,
} from "./track-analysis.mjs";
import { nat } from "../evidence/format.mjs";

export const CUTOFF_REASONS = Object.freeze({
  NO_CALLER_BARGE_IN_OBSERVED: "no_caller_barge_in_observed",
  NO_NEW_GENERATION_FRAMES: "no_new_generation_frames_observed",
  NO_OLD_GENERATION_FRAMES: "no_old_generation_frames_observed",
  RESIDUAL_SILENCE_ONLY: "residual_frames_are_silence_only",
  UNATTRIBUTED_IN_WINDOW: "unattributed_frames_in_window",
  OTHER_PLAYBACK_PRESENT: "other_playback_frames_present",
  OLD_GENERATION_SILENT_ONLY: "old_generation_silent_only",
  NEW_GENERATION_SILENT_ONLY: "new_generation_silent_only",
  PACKET_LOSS_PRESENT: "packet_loss_present",
  NO_OBSERVATION_AFTER_BARGE_IN: "no_callee_observation_after_barge_in",
  OLD_FRAME_AFTER_NEW_GENERATION_ENDED: "old_frame_after_new_generation_ended",
  NO_OBSERVATION_BEFORE_BARGE_IN: "no_callee_observation_before_barge_in",
  EARLIER_ONSET_NOT_RULED_OUT: "earlier_onset_not_ruled_out",
});

const ROLES = Object.freeze(["caller", "callee"]);

// Headroom so that `lastOldFrame.arrivalMs + packetizationMs - bargeInStartMs`
// (and the symmetric subtraction the other direction) can never itself
// exceed `Number.MAX_SAFE_INTEGER` and silently lose integer precision --
// every accepted `arrivalMs` leaves enough margin for that one small (20ms)
// addition and for a full-range subtraction against another accepted value.
const MAX_SAFE_ARRIVAL_MS = Number.MAX_SAFE_INTEGER - 1_000_000;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

// Every `*IdHash` field in this evidence contract -- `callIdHash`,
// `playbackIdHash` included -- is always a 64-character lowercase-hex
// digest, the same format `evidence/format.mjs`'s own `hash` validator
// requires for every other `*Hash` field it defines (see e.g.
// `evidence/format.mjs:108,453,480`). A blank, whitespace-only, or
// otherwise-shaped string (including values `scenario/timeline.mjs`'s own
// correlation check would reject, e.g. one colliding with an
// `Object.prototype` own key) is not merely "non-empty" -- it is evidence
// this capture's correlation cannot be trusted, and must be rejected the
// same way a zero-length one already was.
const ID_HASH_PATTERN = /^[a-f0-9]{64}$/u;
function isValidIdHash(value) {
  return typeof value === "string" && ID_HASH_PATTERN.test(value);
}

// This module's silence-byte and precision assumptions only hold for the
// canonical PCMU 8 kHz / 20 ms contract, so -- unlike `track-analysis.mjs`'s
// own generic `mergeProfile`, which only requires internal consistency --
// any override here must match the canonical profile exactly; a
// structurally-consistent but different profile (e.g. PT8 at 16 kHz/10 ms)
// is rejected rather than silently measured against the wrong contract.
function mergeProfile(options) {
  const profile = validateTrackProfile({
    ...PCMU_TRACK_PROFILE,
    ...options?.profile,
  });
  requireValue(
    profile.payloadType === PCMU_TRACK_PROFILE.payloadType &&
      profile.sampleRateHz === PCMU_TRACK_PROFILE.sampleRateHz &&
      profile.channels === PCMU_TRACK_PROFILE.channels &&
      profile.packetizationMs === PCMU_TRACK_PROFILE.packetizationMs &&
      profile.samplesPerPacket === PCMU_TRACK_PROFILE.samplesPerPacket,
    "unsupported_profile_override",
  );
  return profile;
}

// `selector` names the exact playback attempt on each side of the barge-in,
// not just a generation number -- a generation may legitimately be
// re-presented under more than one `playbackIdHash` (e.g. a retried
// confirmation readback), so the measurement must pin down which specific
// attempt is "old" and which is "new", not merely "generation 1" and
// "generation 2".
function validateSelector(selector) {
  requireValue(selector && typeof selector === "object", "invalid_selector");
  requireValue(isValidIdHash(selector.callIdHash), "invalid_selector");
  requireValue(
    isPositiveSafeInteger(selector.oldPlaybackGeneration),
    "invalid_selector",
  );
  requireValue(
    isPositiveSafeInteger(selector.newPlaybackGeneration),
    "invalid_selector",
  );
  requireValue(
    selector.newPlaybackGeneration > selector.oldPlaybackGeneration,
    "invalid_selector",
  );
  requireValue(isValidIdHash(selector.oldPlaybackIdHash), "invalid_selector");
  requireValue(isValidIdHash(selector.newPlaybackIdHash), "invalid_selector");
  requireValue(
    selector.oldPlaybackIdHash !== selector.newPlaybackIdHash,
    "invalid_selector",
  );
  return selector;
}

// Every record -- either direction -- must carry its own call identity,
// independent of (and validated before) anything direction- or
// attribution-specific below. This is what actually rejects a capture that
// mixes in another call's traffic: the caller leg carries no `attribution`
// at all, so without this check a cross-call caller packet would sail
// through and could set a wrong `bargeInStartMs` from a different call
// entirely. `attribution.callIdHash` (checked separately, per callee frame)
// is a second, independent copy of the same fact and is not a substitute for
// this one, since the caller leg never carries it.
//
// `arrivalMs` must be an actual finite, non-negative *integer* millisecond
// value -- not `null` (which would otherwise sail through `>=` comparisons
// as `0`), not a numeric string (which would otherwise sail through
// `+`/`-` arithmetic via implicit coercion), and not a fractional value
// (this module's precision contract is whole milliseconds; a fractional
// value could silently survive into `bargeInCutoffMs`, which the evidence
// contract's `nat` requires to be a safe integer). It is also capped well
// below `Number.MAX_SAFE_INTEGER` so this module's own ms arithmetic below
// can never silently lose precision.
//
// `payload` must be an actual byte buffer of the canonical frame length --
// `instanceof Uint8Array` (which `Buffer` also satisfies) -- not merely an
// object that happens to report the right `.length`. `track-analysis.mjs`'s
// own `prepareTrack` only checks `payload?.length`, and `Uint8Array.from`
// on a plain `{ length: 160 }` silently reads 160 `undefined` elements,
// coercing every one to the mu-law byte `0x00` (a clipped-magnitude code,
// not silence) with no real audio behind it; this module's own silence and
// speech-evidence decisions depend on every accepted payload actually
// carrying 160 real bytes on both legs.
function requireValidPacketEnvelope(packets, selector, profile) {
  for (let index = 0; index < packets.length; index += 1) {
    const packet = packets[index];
    const arrivalMs = packet.arrivalMs;
    requireValue(
      typeof arrivalMs === "number" &&
        Number.isInteger(arrivalMs) &&
        arrivalMs >= 0 &&
        arrivalMs <= MAX_SAFE_ARRIVAL_MS,
      "invalid_arrival_time",
    );
    if (index > 0) {
      requireValue(
        arrivalMs >= packets[index - 1].arrivalMs,
        "arrival_times_must_be_non_decreasing",
      );
    }
    requireValue(isValidIdHash(packet.callIdHash), "invalid_packet_call_id");
    requireValue(
      packet.callIdHash === selector.callIdHash,
      "cross_call_packet",
    );
    requireValue(
      packet.payload instanceof Uint8Array &&
        packet.payload.length === profile.samplesPerPacket,
      "invalid_payload_bytes",
    );
  }
}

// `attribution` is an explicit per-packet tag supplied by the capture, never
// inferred from `ssrc` -- a single assistant-leg SSRC carries every playback
// generation in sequence, so the SSRC alone cannot distinguish them.
//
// `{ callIdHash, bridgeSilence: true }` states that the PBX bridge, not a
// playback, produced the frame: a softmix bridge keeps sending silence while
// nothing plays. The capture may say so only for a silent frame that cannot
// belong to any playback. `null` still means the origin is unknown.
function validateCalleeAttribution(attribution, selector) {
  if (attribution === null || attribution === undefined) return null;
  requireValue(typeof attribution === "object", "malformed_attribution");
  if (attribution.bridgeSilence !== undefined) {
    requireValue(
      attribution.bridgeSilence === true &&
        isValidIdHash(attribution.callIdHash) &&
        attribution.playbackIdHash === undefined &&
        attribution.playbackGeneration === undefined,
      "malformed_attribution",
    );
    requireValue(
      attribution.callIdHash === selector.callIdHash,
      "cross_call_attribution_packet",
    );
    return attribution;
  }
  requireValue(
    isValidIdHash(attribution.callIdHash) &&
      isValidIdHash(attribution.playbackIdHash) &&
      isPositiveSafeInteger(attribution.playbackGeneration),
    "malformed_attribution",
  );
  requireValue(
    attribution.callIdHash === selector.callIdHash,
    "cross_call_attribution_packet",
  );
  return attribution;
}

function sameAttribution(a, b) {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    a.playbackIdHash === b.playbackIdHash &&
    a.playbackGeneration === b.playbackGeneration &&
    a.bridgeSilence === b.bridgeSilence
  );
}

// The caller leg carries no playback attribution and is never, itself, a
// playback -- so it cannot be assessed by decoding and counting silent
// frames the way a callee playback generation can (that would misclassify
// `native-voice-route.ts`'s own near-threshold and echo-rejected frames as
// a genuine barge-in; see `VoiceVadEchoGate`/`ConfirmationEchoReference`).
// Instead each caller record must carry the *same evidence the production
// route itself already computed for that exact frame*:
// `{ speechCandidate, likelyEcho, echoChecked }`, straight from
// `VoiceVadEchoGate.assessPcm16()` (see `handleBargeIn()`'s call site at
// `native-voice-route.ts:491,504`). This module never re-derives that
// evidence from the raw payload -- it only validates the shape of what the
// capture already supplied, exactly as it does for `attribution`.
// `audio-codec.ts`'s `VoiceVadEchoGate.assessPcm16()` only ever reports
// `likelyEcho: true` after it has actually run the echo check
// (`echoChecked: true`), and only ever runs that check on a frame it has
// already classified as a speech candidate (`speechCandidate: true`) -- so
// `likelyEcho` implies `echoChecked`, and `echoChecked` implies
// `speechCandidate`. Checking only that the three fields are booleans (as
// opposed to also checking these two implications) would accept a
// capture-supplied `speech` object the production gate could never actually
// produce for any input, e.g. `likelyEcho: true` with `echoChecked: false`.
function hasConsistentSpeechEchoShape(speech) {
  return (
    (!speech.likelyEcho || speech.echoChecked) &&
    (!speech.echoChecked || speech.speechCandidate)
  );
}

function validateCallerSpeech(speech) {
  requireValue(
    speech && typeof speech === "object",
    "invalid_caller_speech_evidence",
  );
  requireValue(
    typeof speech.speechCandidate === "boolean" &&
      typeof speech.likelyEcho === "boolean" &&
      typeof speech.echoChecked === "boolean",
    "invalid_caller_speech_evidence",
  );
  requireValue(
    hasConsistentSpeechEchoShape(speech),
    "invalid_caller_speech_evidence",
  );
  return speech;
}

function sameCallerSpeech(a, b) {
  return (
    a.speechCandidate === b.speechCandidate &&
    a.likelyEcho === b.likelyEcho &&
    a.echoChecked === b.echoChecked
  );
}

// Mirrors `native-voice-route.ts:504`'s own barge-in gate exactly
// (`assessment.speechCandidate && !assessment.likelyEcho`) -- `echoChecked`
// is deliberately not part of this condition there, so it is not part of it
// here either.
function isNonEchoSpeechFrame(speech) {
  return speech.speechCandidate === true && speech.likelyEcho === false;
}

// Decodes exactly one captured frame (either leg) through the same mu-law ->
// PCM16 -> WAV pipeline `track-analysis.mjs` already uses for its own
// aggregate silence counts, so "audible" here always agrees with what
// `describeTrackWav` would report for the same bytes -- never a raw
// byte-equality guess against a single literal silence code (which misses
// near-silent codes such as `0x7f`, and would call an all-`0xff` generation
// "audible" if any other byte happened to appear). This decides each
// callee (playback) frame's own silence classification directly; for the
// caller leg, the system of record for speech/echo evidence is the
// externally-supplied `speech` (see `validateCallerSpeech` above) -- this
// is used there only as a payload-consistency cross-check against a
// *claimed* `speechCandidate`, never to independently derive it.
function isAudibleFrame(packet, profile) {
  const reconstruction = reconstructTrackPcm([packet], { profile });
  const wav = buildTrackWav(reconstruction, { profile });
  return describeTrackWav(wav, { profile }).silentFrameCount === 0;
}

// Splits the merged, arrival-ordered capture into its two single-SSRC
// directional tracks, the same `direction` contract `analyzeBidirectionalCall`
// uses. Any value besides the two declared roles is rejected, and both
// roles must contribute at least one observed frame -- a direction with zero
// packets is a capture defect, not "no barge-in evidence" (that distinction
// is reasons-based and applies only to the *content* of an otherwise
// present caller track; see `CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED`).
function splitByDirection(packets) {
  const byRole = new Map(ROLES.map((role) => [role, []]));
  for (const packet of packets) {
    const bucket = byRole.get(packet.direction);
    requireValue(
      bucket !== undefined,
      `unknown_source_direction:${packet.direction}`,
    );
    bucket.push(packet);
  }
  for (const role of ROLES) {
    requireValue(byRole.get(role).length > 0, `empty_track:${role}`);
  }
  return byRole;
}

// Builds a first-arrival index for one single-SSRC track's unwrapped
// sequence numbers, in the same spirit as `track-analysis.mjs`'s own
// internal duplicate handling: a sequence seen more than once is resolved
// by its *first* arrival, and every later arrival of that sequence must be
// reconciled against the first via `onDuplicate` (either confirmed
// consistent, or rejected as a contradiction) rather than silently
// overwriting or being double-counted.
function buildFirstArrivalIndexBySeq(packets, unwrappedSeq, onDuplicate) {
  const firstArrivalIndexBySeq = new Map();
  for (let index = 0; index < packets.length; index += 1) {
    const seq = unwrappedSeq[index];
    const existingIndex = firstArrivalIndexBySeq.get(seq);
    if (existingIndex === undefined) {
      firstArrivalIndexBySeq.set(seq, index);
      continue;
    }
    onDuplicate(existingIndex, index);
  }
  return firstArrivalIndexBySeq;
}

/**
 * Measures how much of a previous playback generation's audio was still
 * being emitted after the caller's own barge-in speech was actually
 * observed, using the explicit per-packet `attribution` already carried
 * alongside each assistant-leg ("callee") RTP record (never derived from
 * `ssrc`, `sequenceNumber` or `timestamp` alone) together with the caller
 * ("caller") leg of the same call.
 *
 * `packets` is a single merged, arrival-ordered capture of both directions
 * of one call, in the same per-record shape `analyzeBidirectionalCall`
 * accepts (`direction`, `ssrc`, `payloadType`, `sequenceNumber`,
 * `timestamp`, `arrivalMs`, `payload`), plus a required top-level
 * `callIdHash` on every record (both directions), and two more additions
 * specific to this module:
 *
 * - every "callee" record carries `attribution`, either `null` (observed,
 *   but no playback identity could be attached to that frame),
 *   `{ callIdHash, playbackIdHash, playbackGeneration }`, or
 *   `{ callIdHash, bridgeSilence: true }` for silence the PBX bridge added.
 * - every "caller" record carries `speech`:
 *   `{ speechCandidate, likelyEcho, echoChecked }`, the same
 *   `VoiceVadEchoGate` evidence the production route itself computed for
 *   that exact frame. "caller" records must carry no `attribution` at all
 *   -- the caller leg is never itself a playback.
 *
 * The caller's own first *onset* of non-echo speech -- the instant speech
 * actually resumes from a non-speech state, not merely any frame that
 * happens to decode as a speech candidate -- is what actually defines "the
 * barge-in happened" (the production route only clears its output fence
 * and starts a new generation in reaction to that exact transition; see
 * `apps/voice-media-worker/src/server/native-voice-route.ts`'s
 * `handleBargeIn()` call site, guarded there by `!this.inSpeech`). An
 * unbroken run of further non-echo speech frames after that onset is a
 * continuation of the same utterance, not a second barge-in, and is not
 * independently eligible. That onset must also arrive no earlier than the
 * selected old generation's own first observed frame: caller speech that
 * precedes the old playback's first arrival cannot be a reaction to it, so
 * it cannot establish *this* cutoff's barge-in (when no old frame was
 * observed at all there is nothing to bound against, and
 * `NO_OLD_GENERATION_FRAMES` already flags that gap on its own). Nor can an
 * onset landing strictly inside the new generation's own already-observed
 * span establish it: by then the system is independently known to have
 * already moved on from the old generation, well before this speech. A
 * capture with no qualifying onset at all cannot support a cutoff claim,
 * no matter what the callee track shows.
 *
 * `selector` declares which call and which two specific playback attempts
 * (not just generations -- a generation may be re-presented under more
 * than one `playbackIdHash`, e.g. a retried confirmation readback) this
 * call is measuring; a single capture may contain other playback attempts
 * (chained barge-ins, retries within either target generation) which are
 * reported but do not participate in the cutoff arithmetic.
 *
 * Returns computed arrival-clock and media-clock evidence plus an explicit
 * list of reasons that bound confidence or block a field entirely. A field
 * is only ever `null` when there is no observed evidence to compute it from
 * -- this function never fabricates a "clean cutoff" result for silence-only,
 * echo-only, unattributed, or unobserved-aftermath evidence, and never
 * claims a cutoff without an actual observed caller barge-in.
 */
export function measurePlaybackCutoff(packets, selector, options = {}) {
  const profile = mergeProfile(options);
  validateSelector(selector);
  requireValue(Array.isArray(packets), "invalid_packets");
  requireValidPacketEnvelope(packets, selector, profile);

  const byRole = splitByDirection(packets);
  const callerPackets = byRole.get("caller");
  const calleePackets = byRole.get("callee");

  for (const packet of callerPackets) {
    requireValue(
      packet.attribution === null || packet.attribution === undefined,
      "unexpected_caller_attribution",
    );
  }

  // Reuses the existing single-SSRC structural/consistency validation
  // (payload shape, timestamp-vs-sequence agreement, SSRC, arrival
  // monotonicity) and loss/duplicate/reorder stats, independently per
  // direction -- this module adds no RTP parsing of its own.
  const trackStats = {
    caller: analyzeTrackPackets(callerPackets, { profile }),
    callee: analyzeTrackPackets(calleePackets, { profile }),
  };
  // A shared SSRC across directions means the two "sides" are not isolated
  // sources (the same defect `analyzeBidirectionalCall` guards against).
  requireValue(
    trackStats.caller.ssrc !== trackStats.callee.ssrc,
    "cross_direction_ssrc_reuse",
  );

  for (const packet of calleePackets) {
    const attribution = validateCalleeAttribution(packet.attribution, selector);
    requireValue(
      !attribution?.bridgeSilence || !isAudibleFrame(packet, profile),
      "bridge_silence_contradicts_audible_payload",
    );
  }

  // --- callee ("playback") frames: dedup by unwrapped sequence, resolved
  // by first arrival, with attribution consistency enforced across any
  // later duplicate arrival of the same sequence. ---
  const calleeUnwrappedSeq = unwrapSequenceNumbers(calleePackets);
  const calleeBaseSeq = calleeUnwrappedSeq[0];
  const calleeBaseTimestamp = calleePackets[0].timestamp;
  // Signed, because a reordered frame can precede the first arrival.
  const pausedSamplesBetween = (from, to) =>
    trackStats.callee.senderPauses.reduce((total, { sequence, samples }) => {
      if (from < sequence && sequence <= to) return total + samples;
      if (to < sequence && sequence <= from) return total - samples;
      return total;
    }, 0);

  const calleeFirstArrivalIndexBySeq = buildFirstArrivalIndexBySeq(
    calleePackets,
    calleeUnwrappedSeq,
    (existingIndex, index) => {
      requireValue(
        sameAttribution(
          validateCalleeAttribution(
            calleePackets[existingIndex].attribution,
            selector,
          ),
          validateCalleeAttribution(calleePackets[index].attribution, selector),
        ),
        "conflicting_attribution_for_duplicate_sequence",
      );
    },
  );

  // A `playbackIdHash`, once observed, must always report the same
  // generation -- but the reverse is not required: one generation may be
  // re-presented under more than one `playbackIdHash` (a retried readback),
  // so that is not treated as a contradiction.
  const generationByPlaybackId = new Map();
  // `calleeFirstArrivalIndexBySeq` was built by scanning `calleePackets` --
  // already arrival-ordered (`requireValidPacketEnvelope`'s own monotonicity
  // check) -- in order, recording each sequence's index the first time it is
  // encountered. A `Map`'s own iteration order is its insertion order, so
  // `.entries()` here already yields every frame in first-arrival order, with
  // same-millisecond ties broken by actual capture order -- exactly
  // `track-analysis.mjs`'s own dedup-by-first-arrival convention. Re-sorting
  // these entries by sequence number instead (the previous approach) would
  // discard that real arrival-order tie-break in favor of an arbitrary
  // media-sequence one, silently feeding the wrong frame into the
  // same-millisecond ties the endpoint selection below depends on.
  const frames = [...calleeFirstArrivalIndexBySeq.entries()].map(
    ([seq, index]) => {
      const packet = calleePackets[index];
      const attribution = validateCalleeAttribution(
        packet.attribution,
        selector,
      );
      if (attribution && !attribution.bridgeSilence) {
        const { playbackIdHash, playbackGeneration } = attribution;
        const knownGeneration = generationByPlaybackId.get(playbackIdHash);
        requireValue(
          knownGeneration === undefined ||
            knownGeneration === playbackGeneration,
          "inconsistent_generation_for_playback_id",
        );
        generationByPlaybackId.set(playbackIdHash, playbackGeneration);
      }
      const mediaTimestampTicks =
        calleeBaseTimestamp +
        (seq - calleeBaseSeq) * profile.samplesPerPacket +
        pausedSamplesBetween(calleeBaseSeq, seq);
      return {
        sequence: seq,
        arrivalMs: packet.arrivalMs,
        mediaTimestampTicks,
        mediaTimeMs: (mediaTimestampTicks / profile.sampleRateHz) * 1000,
        silent: !isAudibleFrame(packet, profile),
        attribution,
      };
    },
  );

  const isOldFrame = (frame) =>
    frame.attribution?.playbackGeneration === selector.oldPlaybackGeneration &&
    frame.attribution?.playbackIdHash === selector.oldPlaybackIdHash;
  const isNewFrame = (frame) =>
    frame.attribution?.playbackGeneration === selector.newPlaybackGeneration &&
    frame.attribution?.playbackIdHash === selector.newPlaybackIdHash;

  const oldFrames = frames.filter(isOldFrame);
  const newFrames = frames.filter(isNewFrame);
  // Any attributed frame that is neither of the two selected attempts --
  // a genuinely different (chained) generation, or a different playback
  // attempt (retry) within either selected generation.
  const otherPlaybackFrameCount = frames.filter(
    (frame) =>
      frame.attribution !== null &&
      !frame.attribution.bridgeSilence &&
      !isOldFrame(frame) &&
      !isNewFrame(frame),
  ).length;
  const bridgeSilenceFrameCount = frames.filter(
    (frame) => frame.attribution?.bridgeSilence,
  ).length;
  const unattributedFrameCount = frames.filter(
    (frame) => frame.attribution === null,
  ).length;

  const reasons = [];
  if (otherPlaybackFrameCount > 0) {
    reasons.push(CUTOFF_REASONS.OTHER_PLAYBACK_PRESENT);
  }
  if (
    trackStats.caller.lostPacketCount > 0 ||
    trackStats.callee.lostPacketCount > 0
  ) {
    reasons.push(CUTOFF_REASONS.PACKET_LOSS_PRESENT);
  }
  // Checked unconditionally -- not only when both `bargeInStartMs` and
  // `lastOldFrame` are already known -- because an unattributed callee frame
  // is itself evidence of a capture-wide gap, independent of whether either
  // anchor could be computed at all: a capture with no caller barge-in
  // evidence (`bargeInStartMs === null`) or no old-generation frames
  // (`lastOldFrame === null`) can just as easily hide a missed old-generation
  // observation behind an unattributed frame, and withholding this reason
  // until both anchors exist would silently drop it from exactly the captures
  // least able to otherwise explain their own gaps.
  if (unattributedFrameCount > 0) {
    reasons.push(CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW);
  }

  // Endpoints are picked by arrival-time extreme, not by media-sequence
  // extreme: a reordered frame can have the highest/lowest sequence number
  // in its generation while arriving earlier/later than that; the question
  // this module answers ("when did we last/first actually receive this
  // generation's audio") is about arrival, not media order.
  //
  // `oldFrames`/`newFrames` are now in real first-arrival order (see the
  // `frames` comment above), so a same-millisecond tie's relative order
  // already reflects actual capture order, not media sequence. The two
  // reduces below must each resolve such a tie the same way `frames` already
  // orders it: `lastOldFrame` wants the *later*-arriving of two tied frames,
  // so it uses `>=` (the later array element overrides an equal-arrivalMs
  // predecessor); `firstNewFrame` wants the *earlier*-arriving one, so it
  // keeps strict `<` (the earlier array element is never overridden by an
  // equal-arrivalMs successor). Using strict `>` for `lastOldFrame` would
  // silently keep whichever tied frame happened to be encountered first,
  // which is the wrong side of the tie for "last".
  const lastOldFrame =
    oldFrames.length === 0
      ? null
      : oldFrames.reduce((latest, frame) =>
          frame.arrivalMs >= latest.arrivalMs ? frame : latest,
        );
  const firstNewFrame =
    newFrames.length === 0
      ? null
      : newFrames.reduce((earliest, frame) =>
          frame.arrivalMs < earliest.arrivalMs ? frame : earliest,
        );

  if (!firstNewFrame) reasons.push(CUTOFF_REASONS.NO_NEW_GENERATION_FRAMES);
  if (!lastOldFrame) reasons.push(CUTOFF_REASONS.NO_OLD_GENERATION_FRAMES);
  // An entirely-silent generation (decoded, not a raw byte guess) cannot be
  // shown to have ever actually played or actually ended -- it is
  // indistinguishable from a gap in attribution.
  if (oldFrames.length > 0 && oldFrames.every((frame) => frame.silent)) {
    reasons.push(CUTOFF_REASONS.OLD_GENERATION_SILENT_ONLY);
  }
  if (newFrames.length > 0 && newFrames.every((frame) => frame.silent)) {
    reasons.push(CUTOFF_REASONS.NEW_GENERATION_SILENT_ONLY);
  }

  // --- caller ("speech") frames: dedup the same way, but by consistent
  // speech/echo evidence instead of attribution. ---
  const callerUnwrappedSeq = unwrapSequenceNumbers(callerPackets);
  const callerFirstArrivalIndexBySeq = buildFirstArrivalIndexBySeq(
    callerPackets,
    callerUnwrappedSeq,
    (existingIndex, index) => {
      requireValue(
        sameCallerSpeech(
          validateCallerSpeech(callerPackets[existingIndex].speech),
          validateCallerSpeech(callerPackets[index].speech),
        ),
        "conflicting_caller_speech_for_duplicate_sequence",
      );
    },
  );
  // A claimed positive speech candidate must be backed by the payload this
  // module can itself decode -- an externally-supplied `speech` object that
  // was computed for different bytes than the ones actually carried on this
  // frame (e.g. a fixture mutated after its evidence was derived) is a
  // contradiction this module can catch without re-deriving VAD: the same
  // decode-after-silence check already used for the callee leg
  // (`isAudibleFrame`) applies equally to any single frame regardless of
  // direction. This is checked against *every* caller arrival -- not only
  // the one representative (first-arrival) frame `callerFrames` below keeps
  // for onset detection -- because a later duplicate arrival of the same
  // sequence can carry `speech` metadata that agrees with the first
  // arrival's (so the `sameCallerSpeech` consistency check above finds no
  // contradiction between the two) while that duplicate's *own* payload was
  // mutated after its evidence was computed; checking only the
  // representative frame would silently let that duplicate's own mismatch
  // through uncaught.
  for (const packet of callerPackets) {
    const speech = validateCallerSpeech(packet.speech);
    requireValue(
      !speech.speechCandidate || isAudibleFrame(packet, profile),
      "speech_evidence_contradicts_silent_payload",
    );
  }
  const callerFrames = [...callerFirstArrivalIndexBySeq.values()].map(
    (index) => {
      const packet = callerPackets[index];
      return {
        arrivalMs: packet.arrivalMs,
        speech: validateCallerSpeech(packet.speech),
      };
    },
  );

  // Reproduces `native-voice-route.ts:491-516`'s own onset gate: only the
  // *transition* from not-in-speech to a genuine non-echo speech frame
  // actually calls `handleBargeIn()` -- an unbroken run of further
  // non-echo speech frames is a continuation of the same utterance, not a
  // second barge-in. Without this, any speech frame arriving after the old
  // generation's own first observed frame (not just the onset that
  // actually triggered the production route) is wrongly eligible.
  const callerOnsetMs = [];
  let inSpeech = false;
  for (const frame of callerFrames) {
    if (isNonEchoSpeechFrame(frame.speech)) {
      if (!inSpeech) callerOnsetMs.push(frame.arrivalMs);
      inSpeech = true;
    } else {
      inSpeech = false;
    }
  }

  const firstOldFrameArrivalMs =
    oldFrames.length === 0
      ? null
      : Math.min(...oldFrames.map((frame) => frame.arrivalMs));
  const firstNewFrameArrivalMs =
    firstNewFrame === null ? null : firstNewFrame.arrivalMs;
  const lastNewFrameArrivalMs =
    newFrames.length === 0
      ? null
      : Math.max(...newFrames.map((frame) => frame.arrivalMs));
  const bargeInCandidateMs = callerOnsetMs.filter((onsetMs) => {
    // Speech preceding the selected old generation's own first observed
    // frame cannot be a reaction to it (see the module doc comment above).
    if (firstOldFrameArrivalMs !== null && onsetMs < firstOldFrameArrivalMs) {
      return false;
    }
    // An onset that lands strictly inside the new generation's own
    // observed span (after it is already known to have started, and
    // before the last frame that confirms it was still being observed) is
    // evidence the system had already moved on from the old generation
    // well before this speech -- it cannot be *this* pair's barge-in. This
    // only applies when an old generation was actually observed at all
    // (`NO_OLD_GENERATION_FRAMES` already covers the alternative on its
    // own, and without any old-generation evidence there is nothing for
    // "already moved on" to mean). An onset at or before the new
    // generation's first observed frame is not excluded by this (that is
    // the ordinary, expected case); nor is one after the new generation's
    // observed span has already ended (there is then no evidence either
    // way that the new generation was still active at the onset, and
    // `NO_OBSERVATION_AFTER_BARGE_IN` already covers that gap on its own).
    if (
      firstOldFrameArrivalMs !== null &&
      firstNewFrameArrivalMs !== null &&
      onsetMs > firstNewFrameArrivalMs &&
      onsetMs <= lastNewFrameArrivalMs
    ) {
      return false;
    }
    return true;
  });
  const bargeInStartMs =
    bargeInCandidateMs.length === 0 ? null : Math.min(...bargeInCandidateMs);
  if (bargeInStartMs === null) {
    reasons.push(CUTOFF_REASONS.NO_CALLER_BARGE_IN_OBSERVED);
  }

  // An onset excluded above only because it precedes the selected old
  // generation's own first observed frame is excluded for lack of evidence,
  // not because it is known to be unrelated -- that very first old-generation
  // frame could just as plausibly have already been in transit (sent before,
  // delivered after) that excluded onset as it could have been triggered by
  // the later onset this module goes on to accept. Two capture narratives
  // that differ only in *which* of those two onsets is the real trigger --
  // one where the later onset genuinely is this pair's own cutover, another
  // where the real cutover is the earlier, excluded one, and the later onset
  // instead belongs to a *subsequent* cutover this selector does not cover --
  // can produce byte-identical packets for this pair either way, so neither
  // can be confirmed from this evidence alone. This is only actually in doubt
  // when the excluded onset is close enough to the old generation's own first
  // observed frame to still be explained by the same ordinary single-hop
  // network delay the continuity chain below already tolerates (reusing that
  // same `2 * packetizationMs` bound, not a newly-invented one): once the gap
  // is wide enough that it could not plausibly explain that very frame's
  // arrival, the later onset stands on its own and this does not apply.
  if (bargeInStartMs !== null && firstOldFrameArrivalMs !== null) {
    const hasUnresolvedEarlierOnset = callerOnsetMs.some(
      (onsetMs) =>
        onsetMs < firstOldFrameArrivalMs &&
        firstOldFrameArrivalMs - onsetMs < profile.packetizationMs * 2,
    );
    if (hasUnresolvedEarlierOnset) {
      reasons.push(CUTOFF_REASONS.EARLIER_ONSET_NOT_RULED_OUT);
    }
  }

  let residualFrameCount = null;
  let residualAudibleFrameCount = null;
  let residualSilentFrameCount = null;
  let cutoffDelayMs = null;
  let bargeInCutoffMs = null;

  if (bargeInStartMs !== null && lastOldFrame !== null) {
    const residualFrames = oldFrames.filter(
      (frame) => frame.arrivalMs >= bargeInStartMs,
    );
    residualFrameCount = residualFrames.length;
    residualAudibleFrameCount = residualFrames.filter(
      (frame) => !frame.silent,
    ).length;
    residualSilentFrameCount = residualFrameCount - residualAudibleFrameCount;
    if (residualFrameCount > 0 && residualAudibleFrameCount === 0) {
      reasons.push(CUTOFF_REASONS.RESIDUAL_SILENCE_ONLY);
    }

    // A residual old-generation frame only counts as trustworthy evidence
    // of actual leakage when it could plausibly still belong to the same
    // cutover this barge-in triggered. Once the *entire* observed new
    // generation window has already closed strictly before this onset, the
    // old -> new transition already happened earlier, independent of this
    // caller's speech (this onset cannot be what caused it -- see the
    // onset-vs-new-generation-window exclusion above, which this mirrors on
    // the other side of that same window). A single old-attributed frame
    // straggling in even later than that is then indistinguishable from
    // ordinary network jitter on a stream nothing is still feeding, not
    // confirmed concurrent playback this barge-in failed to stop. This does
    // not apply when the new generation's own window ends at or after this
    // onset (the ordinary, expected case: the residual frame genuinely
    // overlaps the live cutover), nor when no new generation was observed
    // at all (there is then no "already closed" window to have moved past).
    const newGenerationAlreadyClosedBeforeBargeIn =
      residualFrameCount > 0 &&
      lastNewFrameArrivalMs !== null &&
      lastNewFrameArrivalMs < bargeInStartMs;
    if (newGenerationAlreadyClosedBeforeBargeIn) {
      reasons.push(CUTOFF_REASONS.OLD_FRAME_AFTER_NEW_GENERATION_ENDED);
    }

    // Signed: negative means the old generation had already stopped
    // arriving before the caller's barge-in was even observed. Kept
    // alongside the non-negative `bargeInCutoffMs` (the shape the evidence
    // contract's `media.bargeInCutoffMs` -- a `nat` -- can actually accept)
    // rather than silently clamping the only reported delay value. Computed
    // before the observation-gap checks below, which both consult it.
    cutoffDelayMs =
      lastOldFrame.arrivalMs + profile.packetizationMs - bargeInStartMs;
    bargeInCutoffMs = Math.max(0, cutoffDelayMs);
    // Every value this module hands back for `media.bargeInCutoffMs` must
    // actually satisfy that field's own formal validator, not just this
    // module's own guess at what "non-negative safe integer" means.
    nat(bargeInCutoffMs, "media.bargeInCutoffMs");

    // A capture with zero callee observations at or after the barge-in
    // cannot support any claim about what actually happened to the callee
    // stream once the caller actually interrupted -- the diagnostic
    // `cutoffDelayMs` arithmetic above is still computed and reported (it
    // only depends on the two anchors, both already observed), but this
    // withholds it from `determinable`.
    const windowEndAfterBargeIn = Math.max(
      ...frames.map((frame) => frame.arrivalMs),
    );
    if (windowEndAfterBargeIn < bargeInStartMs) {
      reasons.push(CUTOFF_REASONS.NO_OBSERVATION_AFTER_BARGE_IN);
    } else if (!newGenerationAlreadyClosedBeforeBargeIn) {
      // There *is* some callee observation at or after the onset (the
      // branch above did not fire), and this is not already explained by
      // the new generation's own window having closed before the onset
      // (that case is `OLD_FRAME_AFTER_NEW_GENERATION_ENDED`, above). What
      // remains to check is whether the *old* generation's own observed
      // presence is actually continuous with the onset, rather than
      // leaving a large unobserved span immediately before it.
      //
      // A single coincident new-generation frame landing at the very same
      // instant as the onset is not itself evidence either way about the
      // old generation during that preceding span (the new generation
      // starting is not proof of when the old one stopped); nor is an
      // isolated old frame that only arrives *after* the onset (a stray,
      // reordered straggler is indistinguishable from ordinary jitter on a
      // generation that may have already ended well before it was sent --
      // see `lastOldFrame`, which still reports that straggler's arrival
      // for diagnostics, but cannot by itself bridge an otherwise-large gap
      // that precedes the onset). Only the old generation's own frames that
      // actually arrived at or before the onset count toward establishing
      // this continuity.
      // A frame only certifies that the old generation was still being
      // observed right up to it when *reaching* it is itself consistent
      // with real-time delivery -- not merely because it happens to land
      // close to the onset. Comparing each candidate only against the
      // *previously accepted* frame (rather than a single fixed reference)
      // re-grants a full packetization-interval's worth of tolerance at
      // every hop, with no bound on how many hops can each independently
      // "spend" it -- a handful of frames that are each only one ordinary
      // jitter-step later than strict real-time delivery would be can
      // still, in aggregate, stretch a span whose media only advanced a
      // few packets into one many times longer, all while every individual
      // step still looks like ordinary jitter. The tolerance is for a
      // single bounded amount of total drift across the whole span, not a
      // per-hop allowance.
      //
      // Comparing every candidate against a *single fixed* reference frame
      // (the earliest one observed at or before the onset, never replaced)
      // does bound that cumulative drift correctly when every frame arrives
      // at or after its own expected real-time slot relative to that fixed
      // reference. But an early run of frames that each happen to arrive a
      // little *ahead* of where the fixed reference would predict (an
      // ordinary negative-offset run -- ubiquitous under reordering, since
      // the fixed reference is whichever frame happened to arrive earliest,
      // not necessarily the lowest-sequence one) silently banks that slack
      // against the fixed reference forever: a later frame can then spend
      // the *earlier* frames' negative offset to cover its own, unrelated,
      // positive one, even though nothing ever actually bridged the gap
      // immediately before that later frame. A lower-sequence straggler
      // reordered in after the anchor has already advanced is a different
      // failure of the same kind: it is behind the anchor in media time, not
      // ahead of it, so it cannot be evidence the anchor's own span was
      // continuously observed either.
      //
      // What must actually stay bounded is each trusted frame's own
      // `arrivalMs - (sequence - refSeq) * packetizationMs` offset (`refSeq`
      // fixed at the earliest frame's own sequence, so this is well-defined
      // for every candidate) against the *minimum* such offset among every
      // frame already trusted -- not against that fixed frame's own single
      // offset (always 0 relative to itself), and not against only the
      // immediately-preceding accepted frame. Tracking the running minimum
      // reproduces the single-fixed-reference comparison's own tolerance
      // for a single accepted frame, but still catches a gap that only
      // shows up several hops later (the single-fixed-reference comparison
      // does not, because each of those hops' *own* positive offset, viewed
      // in isolation against the unmoving fixed reference, still looks like
      // ordinary jitter -- it is the earlier frames' negative offsets,
      // banked against that same fixed reference, that silently cancel it
      // out). A candidate whose sequence does not actually advance past the
      // current anchor is rejected outright, before even computing its
      // offset -- it is a reordered straggler *behind* the anchor, not new
      // forward evidence, and extending the anchor to it would let it
      // "refill" an arrival gap the anchor has already moved past. Media
      // time advance is computed from the unwrapped sequence-number offset
      // multiplied by the exact (integer) `packetizationMs`, not by
      // subtracting two already-rounded `mediaTimeMs` floating-point
      // values -- `mediaTimeMs` is derived from dividing a tick count by
      // `sampleRateHz`, which (unlike the sequence-number offset itself) is
      // not guaranteed to round-trip exactly for every possible base RTP
      // timestamp, so a difference of two such values can land a
      // hair's-width on the wrong side of this boundary for a span that is
      // actually exactly on it, flipping the result based solely on an
      // arbitrary base timestamp the capture happened to start from.
      const oldFramesAtOrBeforeBargeIn = oldFrames
        .filter((frame) => frame.arrivalMs <= bargeInStartMs)
        .sort((a, b) => a.arrivalMs - b.arrivalMs);
      const [earliestOldFrameAtOrBeforeBargeIn = null] =
        oldFramesAtOrBeforeBargeIn;
      let lastOldFrameAtOrBeforeBargeIn = earliestOldFrameAtOrBeforeBargeIn;
      let trustedMinOffsetMs =
        earliestOldFrameAtOrBeforeBargeIn === null
          ? null
          : earliestOldFrameAtOrBeforeBargeIn.arrivalMs;
      for (const frame of oldFramesAtOrBeforeBargeIn) {
        if (frame === earliestOldFrameAtOrBeforeBargeIn) continue;
        // Behind the current anchor in media time -- a reordered straggler,
        // not forward evidence; never extends the anchor or the running
        // minimum (see the comment above).
        if (frame.sequence <= lastOldFrameAtOrBeforeBargeIn.sequence) {
          continue;
        }
        const offsetMs =
          frame.arrivalMs -
          (frame.sequence - earliestOldFrameAtOrBeforeBargeIn.sequence) *
            profile.packetizationMs;
        if (offsetMs - trustedMinOffsetMs <= profile.packetizationMs * 2) {
          lastOldFrameAtOrBeforeBargeIn = frame;
          trustedMinOffsetMs = Math.min(trustedMinOffsetMs, offsetMs);
        }
      }
      // A gap of up to one full packetization interval beyond the ordinary
      // next-expected-frame slot is treated as ordinary jitter (a single
      // delayed or lost packet) -- not an unobserved span this module
      // should remain silent about. Anything wider than that means at
      // least one *additional* whole packetization interval went by with
      // no old-generation evidence at all before the caller spoke.
      const oldObservationGapMs =
        lastOldFrameAtOrBeforeBargeIn === null
          ? null
          : bargeInStartMs - lastOldFrameAtOrBeforeBargeIn.arrivalMs;
      if (
        oldObservationGapMs === null ||
        oldObservationGapMs > profile.packetizationMs * 2
      ) {
        reasons.push(CUTOFF_REASONS.NO_OBSERVATION_BEFORE_BARGE_IN);
      }
    }
  }

  return {
    callIdHash: selector.callIdHash,
    oldPlaybackGeneration: selector.oldPlaybackGeneration,
    oldPlaybackIdHash: selector.oldPlaybackIdHash,
    newPlaybackGeneration: selector.newPlaybackGeneration,
    newPlaybackIdHash: selector.newPlaybackIdHash,
    precisionMs: profile.packetizationMs,
    determinable: reasons.length === 0,
    reasons,
    bargeInStartMs,
    lastOldFrame,
    firstNewFrame,
    residualFrameCount,
    residualAudibleFrameCount,
    residualSilentFrameCount,
    cutoffDelayMs,
    bargeInCutoffMs,
    counts: {
      oldFrameCount: oldFrames.length,
      newFrameCount: newFrames.length,
      otherPlaybackFrameCount,
      unattributedFrameCount,
      bridgeSilenceFrameCount,
      callerAudibleFrameCount: callerFrames.filter(
        (frame) => frame.speech.speechCandidate,
      ).length,
      callerLikelyEchoFrameCount: callerFrames.filter(
        (frame) => frame.speech.likelyEcho,
      ).length,
      lostPacketCount: trackStats.callee.lostPacketCount,
      duplicatePacketCount: trackStats.callee.duplicatePacketCount,
      reorderedPacketCount: trackStats.callee.reorderedPacketCount,
      callerLostPacketCount: trackStats.caller.lostPacketCount,
      callerDuplicatePacketCount: trackStats.caller.duplicatePacketCount,
      callerReorderedPacketCount: trackStats.caller.reorderedPacketCount,
    },
  };
}
