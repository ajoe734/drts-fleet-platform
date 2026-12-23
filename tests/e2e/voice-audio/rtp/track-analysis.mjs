import { createHash } from "node:crypto";
import { isUint8Array } from "node:util/types";
import {
  decodeWavPcm16,
  encodeWavPcm16,
  ulawToPcm16Le,
} from "../sip-to-llm-sim/audio-synth.mjs";

export const PCMU_TRACK_PROFILE = Object.freeze({
  payloadType: 0,
  sampleRateHz: 8000,
  channels: 1,
  packetizationMs: 20,
  samplesPerPacket: 160,
});

export const PCMU_SILENCE_BYTE = 0xff;
// G.711 mu-law byte codes whose sign+exponent(7)+mantissa(15) bits saturate at
// the codec's maximum representable magnitude (decodes to +/-32124 below).
const MULAW_CLIP_BYTES = new Set([0x00, 0x80]);
const MULAW_CLIP_MAGNITUDE = 32124;
const SILENCE_RMS_THRESHOLD = 1;

const SEQUENCE_MODULO = 0x10000;
const TIMESTAMP_MODULO = 0x100000000;
const JITTER_SMOOTHING = 16;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isUintInRange(value, max) {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

function matchesPacketizationRatioForErrorClassification(
  packetizationMs,
  sampleRateHz,
  samplesPerPacket,
) {
  if (typeof samplesPerPacket !== "number") return false;
  if (
    typeof packetizationMs === "bigint" ||
    typeof packetizationMs === "symbol"
  ) {
    return false;
  }
  try {
    return (packetizationMs * sampleRateHz) / 1000 === samplesPerPacket;
  } catch {
    return false;
  }
}

function validateProfileContract(profile, nonCanonicalFramingError) {
  const {
    payloadType,
    sampleRateHz,
    channels,
    packetizationMs,
    samplesPerPacket,
  } = profile;
  requireValue(
    payloadType === PCMU_TRACK_PROFILE.payloadType,
    "unsupported_profile_override",
  );
  requireValue(
    sampleRateHz === PCMU_TRACK_PROFILE.sampleRateHz,
    "unsupported_sample_rate_for_pcmu_payload_type",
  );
  requireValue(
    channels === PCMU_TRACK_PROFILE.channels,
    "unsupported_channel_count",
  );
  // Strict accept path: only exact numeric 20 ms / 160 samples may pass.
  if (
    packetizationMs === PCMU_TRACK_PROFILE.packetizationMs &&
    samplesPerPacket === PCMU_TRACK_PROFILE.samplesPerPacket
  ) {
    return profile;
  }
  // Rejection-only classification preserving baseline error codes without
  // allowing coerced or non-finite values to be accepted.
  requireValue(
    matchesPacketizationRatioForErrorClassification(
      packetizationMs,
      sampleRateHz,
      samplesPerPacket,
    ),
    "inconsistent_packetization_profile",
  );
  throw new Error(nonCanonicalFramingError);
}

/** Validates a declared capture profile against the fixed PCMU 8 kHz / 20 ms contract. */
export function validateTrackProfile(profile) {
  return validateProfileContract(profile, "unsupported_profile_override");
}

function mergeProfile(options) {
  return validateProfileContract(
    { ...PCMU_TRACK_PROFILE, ...options?.profile },
    "invalid_payload_sample_count",
  );
}

// Circular distance from `reference` to `current` within a fixed-width
// counter, chosen as the representative in (-modulo/2, modulo/2].
function wrapAwareDelta(current, reference, modulo) {
  let delta = current - reference;
  if (delta > modulo / 2) delta -= modulo;
  else if (delta < -modulo / 2) delta += modulo;
  return delta;
}

/**
 * Unwraps 16-bit RTP sequence numbers into a monotonically-extended integer
 * space, processing `packets` in the given (arrival) order. Reordered and
 * duplicate arrivals resolve relative to the highest unwrapped value seen so
 * far, so a packet that is merely late keeps its true, smaller position.
 */
export function unwrapSequenceNumbers(packets) {
  let highest = null;
  return packets.map((packet) => {
    const raw = packet.sequenceNumber;
    requireValue(isUintInRange(raw, 0xffff), "invalid_sequence_number");
    if (highest === null) {
      highest = raw;
      return raw;
    }
    const highestRaw =
      ((highest % SEQUENCE_MODULO) + SEQUENCE_MODULO) % SEQUENCE_MODULO;
    const unwrapped =
      highest + wrapAwareDelta(raw, highestRaw, SEQUENCE_MODULO);
    if (unwrapped > highest) highest = unwrapped;
    return unwrapped;
  });
}

/** Map each extended sequence to its first packet index, in arrival order. */
export function firstArrivalIndices(unwrappedSeq) {
  const indices = new Map();
  unwrappedSeq.forEach((seq, index) => {
    if (!indices.has(seq)) indices.set(seq, index);
  });
  return indices;
}

function checkedArrivalTicks(arrivalMs, previousMs, sampleRateHz) {
  requireValue(Number.isFinite(arrivalMs), "invalid_arrival_time");
  if (previousMs !== null) {
    requireValue(
      arrivalMs >= previousMs,
      "arrival_times_must_be_non_decreasing",
    );
  } else {
    // A non-negative start and non-decreasing order cover the whole capture.
    requireValue(arrivalMs >= 0, "invalid_arrival_time");
  }
  const ticks = (arrivalMs / 1000) * sampleRateHz;
  requireValue(Number.isFinite(ticks), "arrival_ticks_overflow");
  return ticks;
}

/**
 * Finds where the sender stopped sending for a while. Asterisk sends nothing
 * while a bridge has no audio for the caller. It then continues the sequence,
 * sets the marker bit (RFC 3551 section 4.1) and moves the timestamp on by the
 * time that passed, which need not be a whole number of frames.
 *
 * A pause directly precedes a marked packet, so it can be placed even if the
 * packets before it are lost. The jump must match the arrival times to within
 * one packet. Any other jump stays a timestamp error for the caller to reject.
 */
function findSenderPauses(packets, arrivalTicks, indexBySeq, frameSamples) {
  const pauses = [];
  if (!packets.some((packet) => packet.marker === true)) return pauses;
  const received = [...indexBySeq].sort(([a], [b]) => a - b);
  for (let i = 1; i < received.length; i += 1) {
    const [sequence, index] = received[i];
    if (packets[index].marker !== true) continue;
    const [previousSequence, previousIndex] = received[i - 1];
    const step =
      (packets[index].timestamp -
        packets[previousIndex].timestamp +
        TIMESTAMP_MODULO) %
      TIMESTAMP_MODULO;
    const samples = step - (sequence - previousSequence) * frameSamples;
    const elapsed = arrivalTicks[index] - arrivalTicks[previousIndex];
    if (samples > 0 && Math.abs(elapsed - step) <= frameSamples) {
      pauses.push({ sequence, samples });
    }
  }
  return pauses;
}

// Shared validation, sequence/timestamp unwrap, and duplicate/reorder
// classification for one single-SSRC, single-direction packet array.
function prepareTrack(packets, profile) {
  requireValue(Array.isArray(packets) && packets.length > 0, "empty_track");

  const ssrcSet = new Set();
  const arrivalTicks = [];
  const payloads = [];
  let previousMs = null;
  for (const packet of packets) {
    const arrivalMs = packet?.arrivalMs;
    arrivalTicks.push(
      checkedArrivalTicks(arrivalMs, previousMs, profile.sampleRateHz),
    );
    previousMs = arrivalMs;
    requireValue(isUintInRange(packet.ssrc, 0xffffffff), "invalid_ssrc");
    ssrcSet.add(packet.ssrc);
    requireValue(
      packet.payloadType === profile.payloadType,
      "unexpected_payload_type",
    );
    // Keep the checked byte view for reconstruction, including Buffer slices.
    const payload = packet.payload;
    requireValue(isUint8Array(payload), "invalid_payload_bytes");
    // Read the native view size even if the instance shadows byteLength.
    requireValue(
      Reflect.get(Uint8Array.prototype, "byteLength", payload) ===
        profile.samplesPerPacket,
      "invalid_payload_sample_count",
    );
    payloads.push(payload);
    requireValue(
      isUintInRange(packet.timestamp, 0xffffffff),
      "invalid_timestamp",
    );
  }
  requireValue(ssrcSet.size === 1, "mixed_ssrc_in_track");

  const unwrappedSeq = unwrapSequenceNumbers(packets);
  const firstArrivalIndexBySeq = firstArrivalIndices(unwrappedSeq);
  const senderPauses = findSenderPauses(
    packets,
    arrivalTicks,
    firstArrivalIndexBySeq,
    profile.samplesPerPacket,
  );
  const pausedSamplesBefore = (sequence) =>
    senderPauses.reduce(
      (total, pause) =>
        pause.sequence <= sequence ? total + pause.samples : total,
      0,
    );
  const baseSeq = unwrappedSeq[0];
  const baseTimestamp = packets[0].timestamp;
  const basePausedSamples = pausedSamplesBefore(baseSeq);
  const unwrappedTimestamps = packets.map((packet, index) => {
    const expectedDelta =
      (unwrappedSeq[index] - baseSeq) * profile.samplesPerPacket +
      pausedSamplesBefore(unwrappedSeq[index]) -
      basePausedSamples;
    const expectedRaw =
      (((baseTimestamp + expectedDelta) % TIMESTAMP_MODULO) +
        TIMESTAMP_MODULO) %
      TIMESTAMP_MODULO;
    requireValue(
      packet.timestamp === expectedRaw,
      `timestamp_inconsistent_with_sequence_at_arrival_index_${index}`,
    );
    return baseTimestamp + expectedDelta;
  });

  // Match Map's normalization of a -0 key when tracking bounds directly.
  let minSequence = Object.is(baseSeq, -0) ? 0 : baseSeq;
  let maxSequence = minSequence;
  const duplicatePacketCount =
    unwrappedSeq.length - firstArrivalIndexBySeq.size;
  let reorderedPacketCount = 0;
  for (const seq of firstArrivalIndexBySeq.keys()) {
    if (seq < minSequence) minSequence = seq;
    if (seq > maxSequence) maxSequence = seq;
    else if (seq < maxSequence) reorderedPacketCount += 1;
  }

  return {
    ssrc: [...ssrcSet][0],
    arrivalTicks,
    payloads,
    unwrappedSeq,
    unwrappedTimestamps,
    firstArrivalIndexBySeq,
    senderPauses,
    pausedSamplesBefore,
    minSequence,
    maxSequence,
    duplicatePacketCount,
    reorderedPacketCount,
  };
}

/**
 * Analyzes loss, duplicates, reordering and jitter for one SSRC and direction.
 * packetLossRate is the fraction of missing positions in the inclusive
 * unwrapped sequence range. The range contains at least one received packet.
 * senderPauses lists each time the sender skipped samples without sending, by
 * the unwrapped sequence of the packet after it. A pause is not loss.
 */
export function analyzeTrackPackets(packets, options = {}) {
  const profile = mergeProfile(options);
  const prepared = prepareTrack(packets, profile);
  const {
    unwrappedSeq,
    unwrappedTimestamps,
    firstArrivalIndexBySeq,
    minSequence,
    maxSequence,
  } = prepared;
  const expectedPacketCount = maxSequence - minSequence + 1;
  const receivedPacketCount = firstArrivalIndexBySeq.size;
  const lostPacketCount = expectedPacketCount - receivedPacketCount;

  let jitterTicks = 0;
  let previous = null;
  for (let index = 0; index < packets.length; index += 1) {
    const seq = unwrappedSeq[index];
    if (firstArrivalIndexBySeq.get(seq) !== index) continue; // skip duplicates
    const timestampTicks = unwrappedTimestamps[index];
    const arrivalTicks = prepared.arrivalTicks[index];
    if (previous) {
      const difference = Math.abs(
        arrivalTicks -
          previous.arrivalTicks -
          (timestampTicks - previous.timestampTicks),
      );
      jitterTicks += (difference - jitterTicks) / JITTER_SMOOTHING;
      requireValue(Number.isFinite(jitterTicks), "non_finite_jitter");
    }
    previous = { timestampTicks, arrivalTicks };
  }

  const jitterMs = (jitterTicks / profile.sampleRateHz) * 1000;
  requireValue(Number.isFinite(jitterMs), "non_finite_jitter");
  return {
    ssrc: prepared.ssrc,
    minSequence,
    maxSequence,
    expectedPacketCount,
    receivedPacketCount,
    duplicatePacketCount: prepared.duplicatePacketCount,
    reorderedPacketCount: prepared.reorderedPacketCount,
    lostPacketCount,
    packetLossRate: lostPacketCount / expectedPacketCount,
    jitterMs,
    senderPauses: prepared.senderPauses,
  };
}

/**
 * Rebuilds the mu-law sample timeline for one single-SSRC directional
 * packet array. Lost frames are filled with PCMU silence and counted
 * separately in `filledFrameCount`; they are never added to
 * `receivedFrameCount`, so a filled gap can never be reported as received.
 * Sender pauses are filled too and counted in `pausedSampleCount`. The frame
 * counts exclude them.
 */
export function reconstructTrackPcm(packets, options = {}) {
  const profile = mergeProfile(options);
  const prepared = prepareTrack(packets, profile);
  const {
    firstArrivalIndexBySeq,
    pausedSamplesBefore,
    minSequence,
    maxSequence,
  } = prepared;
  const pausedSampleCount = pausedSamplesBefore(maxSequence);
  const totalFrameCount = maxSequence - minSequence + 1;
  const receivedFrameCount = firstArrivalIndexBySeq.size;
  const frameBytes = profile.samplesPerPacket;

  const ulawBytes = new Uint8Array(
    totalFrameCount * frameBytes + pausedSampleCount,
  ).fill(PCMU_SILENCE_BYTE);
  for (const [seq, arrivalIndex] of firstArrivalIndexBySeq) {
    const frameOffset =
      (seq - minSequence) * frameBytes + pausedSamplesBefore(seq);
    ulawBytes.set(prepared.payloads[arrivalIndex], frameOffset);
  }

  return {
    ssrc: prepared.ssrc,
    minSequence,
    maxSequence,
    totalFrameCount,
    receivedFrameCount,
    filledFrameCount: totalFrameCount - receivedFrameCount,
    pausedSampleCount,
    ulawBytes,
  };
}

/** Encodes a reconstructed mu-law timeline as a mono PCM16LE WAV buffer. */
export function buildTrackWav(reconstruction, options = {}) {
  const profile = mergeProfile(options);
  const pcm16 = ulawToPcm16Le(reconstruction.ulawBytes);
  return encodeWavPcm16(pcm16, profile.sampleRateHz, profile.channels);
}

/**
 * Parses a track WAV buffer and re-derives duration, per-20ms-frame silence
 * and mu-law clipping counts, and a content SHA-256 -- independent of
 * whichever process produced the bytes.
 */
export function describeTrackWav(wavBytes, options = {}) {
  const profile = mergeProfile(options);
  const { sampleRate, channels, pcm16Bytes } = decodeWavPcm16(wavBytes);
  requireValue(
    sampleRate === profile.sampleRateHz && channels === profile.channels,
    "unsupported_sample_rate",
  );
  requireValue(
    pcm16Bytes.byteLength > 0 && pcm16Bytes.byteLength % 2 === 0,
    "invalid_wav_pcm",
  );

  const sampleCount = pcm16Bytes.byteLength / 2;
  const frameSamples = profile.samplesPerPacket;
  const totalFrameCount = Math.ceil(sampleCount / frameSamples);
  const view = new DataView(
    pcm16Bytes.buffer,
    pcm16Bytes.byteOffset,
    pcm16Bytes.byteLength,
  );

  let silentFrameCount = 0;
  let clippedSampleCount = 0;
  for (let frame = 0; frame < totalFrameCount; frame += 1) {
    const start = frame * frameSamples;
    const end = Math.min(sampleCount, start + frameSamples);
    let energy = 0;
    for (let i = start; i < end; i += 1) {
      const sample = view.getInt16(i * 2, true);
      energy += sample * sample;
      if (Math.abs(sample) === MULAW_CLIP_MAGNITUDE) clippedSampleCount += 1;
    }
    const rms = Math.sqrt(energy / (end - start));
    if (rms < SILENCE_RMS_THRESHOLD) silentFrameCount += 1;
  }

  return {
    sampleRateHz: sampleRate,
    channels,
    durationMs: Math.round((sampleCount / sampleRate) * 1000),
    totalFrameCount,
    silentFrameCount,
    clippedSampleCount,
    sha256: createHash("sha256").update(pcm16Bytes).digest("hex"),
  };
}

/** True if a raw mu-law byte is one of the codec's two saturation codes. */
export function isMulawClipByte(byte) {
  return MULAW_CLIP_BYTES.has(byte & 0xff);
}

/**
 * Top-level entry point: analyzes one merged, arrival-ordered capture of a
 * two-way PCMU call. Each record in `packets` carries an explicit
 * `direction` label (default roles: "caller" and "callee"), `ssrc`,
 * `payloadType`, `sequenceNumber`, `timestamp`, `arrivalMs` and `payload`
 * (a 160-byte Uint8Array or Buffer, even on duplicates).
 * An optional `marker` carries the RTP marker bit. Only a marked packet may
 * follow a sender pause.
 * Custom roles must be two distinct, nonblank strings matched verbatim.
 * Each tracks[role].analysis includes its own packetLossRate.
 * No socket, UA or codec state is created here --
 * this operates purely on the packet array already captured elsewhere.
 */
export function analyzeBidirectionalCall(packets, options = {}) {
  const profile = mergeProfile(options);
  const configured = options.roles ?? ["caller", "callee"];
  requireValue(
    Array.isArray(configured) && configured.length === 2,
    "invalid_roles_configuration",
  );
  // Use the same two labels for validation, Map lookup and output keys.
  const roles = [configured[0], configured[1]];
  requireValue(
    roles.every((role) => typeof role === "string" && role.trim().length > 0) &&
      new Set(roles).size === 2,
    "invalid_roles_configuration",
  );
  requireValue(Array.isArray(packets) && packets.length > 0, "empty_capture");

  const byRole = new Map(roles.map((role) => [role, []]));
  let previousMs = null;
  for (const packet of packets) {
    // Check the merged order too. A backwards step can span two directions.
    const arrivalMs = packet?.arrivalMs;
    checkedArrivalTicks(arrivalMs, previousMs, profile.sampleRateHz);
    previousMs = arrivalMs;
    const bucket = byRole.get(packet.direction);
    requireValue(
      bucket !== undefined,
      `unknown_source_direction:${packet.direction}`,
    );
    bucket.push(packet);
  }

  const ssrcByRole = new Map();
  for (const role of roles) {
    const rolePackets = byRole.get(role);
    requireValue(rolePackets.length > 0, `empty_track:${role}`);
    const ssrcSet = new Set(rolePackets.map((packet) => packet.ssrc));
    requireValue(ssrcSet.size === 1, `mixed_ssrc_in_track:${role}`);
    ssrcByRole.set(role, [...ssrcSet][0]);
  }
  // A shared SSRC across directions means the two "sides" are not isolated
  // sources -- e.g. a PBX Playback leg echoed back under the caller's own
  // identity rather than a genuine, independently-sourced caller stream.
  requireValue(
    ssrcByRole.get(roles[0]) !== ssrcByRole.get(roles[1]),
    "cross_direction_ssrc_reuse",
  );

  const tracks = new Map();
  for (const role of roles) {
    const rolePackets = byRole.get(role);
    const analysis = analyzeTrackPackets(rolePackets, { profile });
    const reconstruction = reconstructTrackPcm(rolePackets, { profile });
    const wavBytes = buildTrackWav(reconstruction, { profile });
    const description = describeTrackWav(wavBytes, { profile });
    requireValue(
      description.silentFrameCount < description.totalFrameCount,
      `empty_echo:${role}`,
    );
    tracks.set(role, {
      analysis,
      reconstruction: {
        minSequence: reconstruction.minSequence,
        maxSequence: reconstruction.maxSequence,
        totalFrameCount: reconstruction.totalFrameCount,
        receivedFrameCount: reconstruction.receivedFrameCount,
        filledFrameCount: reconstruction.filledFrameCount,
        pausedSampleCount: reconstruction.pausedSampleCount,
      },
      wavBytes,
      description,
    });
  }

  // Define own enumerable properties even for labels such as "__proto__".
  return { profile, roles, tracks: Object.fromEntries(tracks) };
}
