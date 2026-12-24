import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ulawSampleToLinear16 } from "../sip-to-llm-sim/audio-synth.mjs";
import {
  PCMU_SILENCE_BYTE,
  PCMU_TRACK_PROFILE,
  analyzeBidirectionalCall,
  analyzeTrackPackets,
  buildTrackWav,
  describeTrackWav,
  isMulawClipByte,
  reconstructTrackPcm,
  unwrapSequenceNumbers,
  validateTrackProfile,
} from "./track-analysis.mjs";

const SEQ_MOD = 0x10000;
const TS_MOD = 0x100000000;

// `positions` encodes both the true generation order (the value) and the
// arrival order (its index in the array). A gap in the values is a lost
// packet; a repeated value is a duplicate; a value lower than one already
// used is a reordered (late) arrival.
function buildTrack({
  direction = "caller",
  ssrc = 1111,
  baseSeq = 1000,
  baseTs = 500000,
  baseArrivalMs = 0,
  spacingMs = 20,
  positions,
  payloadByte = () => 0x3c,
  arrivalJitterMs = () => 0,
  payloadType = 0,
}) {
  return positions.map((pos, arrivalIndex) => ({
    direction,
    ssrc,
    payloadType,
    sequenceNumber: (baseSeq + pos) % SEQ_MOD,
    timestamp: (baseTs + pos * 160) % TS_MOD,
    arrivalMs:
      baseArrivalMs + arrivalIndex * spacingMs + arrivalJitterMs(arrivalIndex),
    payload: new Uint8Array(160).fill(payloadByte(pos)),
  }));
}

test("baseline: clean 10-packet track has zero loss/duplicate/reorder/jitter and a reparsable WAV", () => {
  const packets = buildTrack({ positions: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });
  const analysis = analyzeTrackPackets(packets);
  assert.deepEqual(analysis, {
    ssrc: 1111,
    minSequence: 1000,
    maxSequence: 1009,
    expectedPacketCount: 10,
    receivedPacketCount: 10,
    duplicatePacketCount: 0,
    reorderedPacketCount: 0,
    lostPacketCount: 0,
    packetLossRate: 0,
    jitterMs: 0,
    senderPauses: [],
  });

  const reconstruction = reconstructTrackPcm(packets);
  assert.equal(reconstruction.totalFrameCount, 10);
  assert.equal(reconstruction.receivedFrameCount, 10);
  assert.equal(reconstruction.filledFrameCount, 0);

  const wav = buildTrackWav(reconstruction);
  const description = describeTrackWav(wav);
  assert.equal(description.sampleRateHz, 8000);
  assert.equal(description.channels, 1);
  assert.equal(description.durationMs, 200);
  assert.equal(description.totalFrameCount, 10);
  assert.equal(description.silentFrameCount, 0);
  assert.equal(description.clippedSampleCount, 0);

  const expectedSample = ulawSampleToLinear16(0x3c);
  const expectedPcm = Buffer.alloc(1600 * 2);
  for (let i = 0; i < 1600; i += 1)
    expectedPcm.writeInt16LE(expectedSample, i * 2);
  assert.equal(
    description.sha256,
    createHash("sha256").update(expectedPcm).digest("hex"),
  );
  assert.equal(
    describeTrackWav(buildTrackWav(reconstruction)).sha256,
    description.sha256,
  );
});

test("16-bit sequence number wraparound is unwrapped without false loss", () => {
  const packets = buildTrack({ baseSeq: 65533, positions: [0, 1, 2, 3, 4, 5] });
  assert.equal(packets[0].sequenceNumber, 65533);
  assert.equal(packets[2].sequenceNumber, 65535);
  assert.equal(packets[3].sequenceNumber, 0); // wraps
  const analysis = analyzeTrackPackets(packets);
  assert.equal(analysis.minSequence, 65533);
  assert.equal(analysis.maxSequence, 65538);
  assert.equal(analysis.expectedPacketCount, 6);
  assert.equal(analysis.receivedPacketCount, 6);
  assert.equal(analysis.lostPacketCount, 0);
  assert.equal(analysis.jitterMs, 0);
});

test("32-bit RTP timestamp wraparound is consistent with sequence progression", () => {
  const baseTs = TS_MOD - 320; // wraps after the second packet
  const packets = buildTrack({ baseTs, positions: [0, 1, 2, 3] });
  assert.equal(packets[0].timestamp, baseTs);
  assert.equal(packets[2].timestamp, 0); // (baseTs + 320) % 2**32
  assert.equal(packets[3].timestamp, 160);
  const analysis = analyzeTrackPackets(packets);
  assert.equal(analysis.lostPacketCount, 0);
  assert.equal(analysis.receivedPacketCount, 4);
  assert.equal(analysis.jitterMs, 0);
});

test("unwrapSequenceNumbers resolves a late (reordered) arrival to its true, lower position", () => {
  const packets = buildTrack({ positions: [0, 1, 3, 2, 4] });
  const unwrapped = unwrapSequenceNumbers(packets);
  assert.deepEqual(unwrapped, [1000, 1001, 1003, 1002, 1004]);
});

test("a duplicate packet is counted once and never reported as a gap", () => {
  const positions = [0, 1, 2, 2, 3, 4];
  const packets = buildTrack({ positions, payloadByte: (pos) => 0x10 + pos });
  const analysis = analyzeTrackPackets(packets);
  assert.equal(packets.length, 6);
  assert.equal(analysis.receivedPacketCount, 5);
  assert.equal(analysis.duplicatePacketCount, 1);
  assert.equal(analysis.reorderedPacketCount, 0);
  assert.equal(analysis.lostPacketCount, 0);

  const reconstruction = reconstructTrackPcm(packets);
  assert.equal(reconstruction.totalFrameCount, 5);
  assert.equal(reconstruction.receivedFrameCount, 5);
  assert.equal(reconstruction.filledFrameCount, 0);
  // frame for pos=2 carries pos=2's payload byte regardless of the duplicate
  assert.equal(reconstruction.ulawBytes[2 * 160], 0x12);
});

test("a lost packet leaves a silence-filled gap that is never counted as received", () => {
  const positions = [0, 1, 3, 4, 5]; // pos 2 never arrives
  const packets = buildTrack({ positions, payloadByte: () => 0x3c });
  const analysis = analyzeTrackPackets(packets);
  assert.equal(analysis.expectedPacketCount, 6);
  assert.equal(analysis.receivedPacketCount, 5);
  assert.equal(analysis.lostPacketCount, 1);
  assert.equal(analysis.packetLossRate, 1 / 6);

  const reconstruction = reconstructTrackPcm(packets);
  assert.equal(reconstruction.totalFrameCount, 6);
  assert.equal(reconstruction.receivedFrameCount, 5);
  assert.equal(reconstruction.filledFrameCount, 1);
  const gapFrame = reconstruction.ulawBytes.subarray(2 * 160, 3 * 160);
  assert.ok(gapFrame.every((byte) => byte === PCMU_SILENCE_BYTE));

  const wav = buildTrackWav(reconstruction);
  const description = describeTrackWav(wav);
  assert.equal(description.totalFrameCount, 6);
  assert.equal(description.silentFrameCount, 1); // only the filled gap is silent
});

test("reorder, duplicate and loss are each counted independently in one capture", () => {
  // true order 0,1,2,3,4 with 3 lost; arrival order has 1 arrive late (after
  // 2) and 2 arrive again as a duplicate.
  const positions = [0, 2, 1, 2, 4];
  const packets = buildTrack({ positions });
  const analysis = analyzeTrackPackets(packets);
  assert.equal(analysis.minSequence, 1000);
  assert.equal(analysis.maxSequence, 1004);
  assert.equal(analysis.expectedPacketCount, 5);
  assert.equal(analysis.receivedPacketCount, 4); // 0,1,2,4
  assert.equal(analysis.duplicatePacketCount, 1);
  assert.equal(analysis.reorderedPacketCount, 1);
  assert.equal(analysis.lostPacketCount, 1); // pos 3
  assert.equal(analysis.packetLossRate, 1 / 5);
  // Unique arrivals at 0, 20, 40, 80 ms have absolute spacing errors
  // of 20, 40, 20 ms. The duplicate at 60 ms must not reset the clock.
  assert.equal(analysis.jitterMs, 4.6923828125);

  const reconstruction = reconstructTrackPcm(packets);
  assert.equal(reconstruction.receivedFrameCount, 4);
  assert.equal(reconstruction.filledFrameCount, 1);
});

test("arrival jitter matches the RFC 3550 smoothed estimate by hand computation", () => {
  // Two packets, 20ms nominal spacing with a +5ms arrival delay on the
  // second: D = (25ms-0ms)*8 - (160-0) = 200-160 = 40 ticks.
  // J = 0 + (|40| - 0) / 16 = 2.5 ticks = 0.3125 ms.
  const packets = buildTrack({
    positions: [0, 1],
    arrivalJitterMs: (index) => (index === 1 ? 5 : 0),
  });
  const analysis = analyzeTrackPackets(packets);
  assert.equal(analysis.jitterMs, 0.3125);
});

test("a duplicate arrival does not perturb the jitter estimate", () => {
  const packets = buildTrack({
    positions: [0, 1, 1],
    arrivalJitterMs: (index) => (index === 1 ? 5 : 0),
  });
  const analysis = analyzeTrackPackets(packets);
  assert.equal(analysis.jitterMs, 0.3125);
  assert.equal(analysis.duplicatePacketCount, 1);
});

test("rejects packets whose SSRC changes mid-track", () => {
  const packets = buildTrack({ positions: [0, 1] });
  packets[1].ssrc = 2222;
  assert.throws(() => analyzeTrackPackets(packets), /mixed_ssrc_in_track/);
});

test("rejects a payload whose length does not match the declared PCMU profile", () => {
  const packets = buildTrack({ positions: [0] });
  packets[0].payload = new Uint8Array(80);
  assert.throws(
    () => analyzeTrackPackets(packets),
    /invalid_payload_sample_count/,
  );
});

test("rejects a non-PCMU payload type", () => {
  const packets = buildTrack({ positions: [0], payloadType: 8 });
  assert.throws(() => analyzeTrackPackets(packets), /unexpected_payload_type/);
});

test("rejects arrival times that are not non-decreasing", () => {
  const packets = buildTrack({ positions: [0, 1] });
  packets[1].arrivalMs = -1;
  assert.throws(
    () => analyzeTrackPackets(packets),
    /arrival_times_must_be_non_decreasing/,
  );
});

test("rejects a packet whose RTP timestamp is inconsistent with its sequence number", () => {
  const packets = buildTrack({ positions: [0, 1, 2] });
  packets[2].timestamp += 160; // foreign/corrupted packet, wrong clock step
  assert.throws(
    () => analyzeTrackPackets(packets),
    /timestamp_inconsistent_with_sequence_at_arrival_index_2/,
  );
});

test("rejects out-of-range sequence, timestamp and SSRC fields", () => {
  const base = buildTrack({ positions: [0] })[0];
  assert.throws(
    () => analyzeTrackPackets([{ ...base, sequenceNumber: 0x10000 }]),
    /invalid_sequence_number/,
  );
  assert.throws(
    () => analyzeTrackPackets([{ ...base, timestamp: 0x100000000 }]),
    /invalid_timestamp/,
  );
  assert.throws(
    () => analyzeTrackPackets([{ ...base, ssrc: -1 }]),
    /invalid_ssrc/,
  );
});

test("rejects an empty track", () => {
  assert.throws(() => analyzeTrackPackets([]), /empty_track/);
});

test("validateTrackProfile rejects a declared sample rate other than 8 kHz for PCMU", () => {
  assert.throws(
    () => validateTrackProfile({ ...PCMU_TRACK_PROFILE, sampleRateHz: 16000 }),
    /unsupported_sample_rate_for_pcmu_payload_type/,
  );
  assert.throws(
    () => validateTrackProfile({ ...PCMU_TRACK_PROFILE, channels: 2 }),
    /unsupported_channel_count/,
  );
  assert.throws(
    () =>
      validateTrackProfile({ ...PCMU_TRACK_PROFILE, samplesPerPacket: 320 }),
    /inconsistent_packetization_profile/,
  );
  assert.deepEqual(
    validateTrackProfile(PCMU_TRACK_PROFILE),
    PCMU_TRACK_PROFILE,
  );
});

test("describeTrackWav reports mu-law saturation codes as clipped samples", () => {
  assert.ok(isMulawClipByte(0x00));
  assert.ok(isMulawClipByte(0x80));
  assert.ok(!isMulawClipByte(0x3c));
  assert.equal(ulawSampleToLinear16(0x00), -32124);
  assert.equal(ulawSampleToLinear16(0x80), 32124);

  const packets = buildTrack({ positions: [0, 1], payloadByte: () => 0x00 });
  const wav = buildTrackWav(reconstructTrackPcm(packets));
  const description = describeTrackWav(wav);
  assert.equal(description.clippedSampleCount, 320);
  assert.equal(description.silentFrameCount, 0);
});

test("an all-silence reconstructed track is reported fully silent", () => {
  const packets = buildTrack({
    positions: [0, 1, 2],
    payloadByte: () => PCMU_SILENCE_BYTE,
  });
  const wav = buildTrackWav(reconstructTrackPcm(packets));
  const description = describeTrackWav(wav);
  assert.equal(description.silentFrameCount, description.totalFrameCount);
});

test("describeTrackWav rejects a WAV that is not parseable", () => {
  assert.throws(
    () => describeTrackWav(Buffer.from("not a wav")),
    /invalid_wav_header/,
  );
});

function cleanBidirectionalPackets() {
  const caller = buildTrack({
    direction: "caller",
    ssrc: 1111,
    baseSeq: 1000,
    baseTs: 500000,
    positions: [0, 1, 2, 3, 4],
    payloadByte: () => 0x3c,
  });
  const callee = buildTrack({
    direction: "callee",
    ssrc: 2222,
    baseSeq: 1000, // overlapping numbering space, isolated only by direction+ssrc
    baseTs: 500000,
    positions: [0, 1, 2, 3, 4],
    payloadByte: () => 0x55,
  });
  return [...caller, ...callee].sort(
    (a, b) => a.arrivalMs - b.arrivalMs || (a.direction < b.direction ? -1 : 1),
  );
}

test("analyzeBidirectionalCall isolates two directions sharing an overlapping sequence/timestamp range", () => {
  const result = analyzeBidirectionalCall(cleanBidirectionalPackets());
  assert.deepEqual(result.roles, ["caller", "callee"]);
  assert.equal(result.tracks.caller.analysis.ssrc, 1111);
  assert.equal(result.tracks.callee.analysis.ssrc, 2222);
  assert.equal(result.tracks.caller.analysis.lostPacketCount, 0);
  assert.equal(result.tracks.callee.analysis.lostPacketCount, 0);
  assert.equal(result.tracks.caller.analysis.packetLossRate, 0);
  assert.equal(result.tracks.callee.analysis.packetLossRate, 0);
  assert.notEqual(
    result.tracks.caller.description.sha256,
    result.tracks.callee.description.sha256,
  );
});

test("analyzeBidirectionalCall rejects a packet tagged with an unknown direction", () => {
  const packets = cleanBidirectionalPackets();
  packets[0] = { ...packets[0], direction: "echo" };
  assert.throws(
    () => analyzeBidirectionalCall(packets),
    /unknown_source_direction:echo/,
  );
});

test("analyzeBidirectionalCall rejects a capture missing one expected direction", () => {
  const packets = cleanBidirectionalPackets().filter(
    (p) => p.direction === "caller",
  );
  assert.throws(() => analyzeBidirectionalCall(packets), /empty_track:callee/);
});

test("analyzeBidirectionalCall rejects mixed SSRC within one declared direction", () => {
  const packets = cleanBidirectionalPackets();
  packets.find(
    (p) => p.direction === "caller" && p.sequenceNumber === 1002,
  ).ssrc = 9999;
  assert.throws(
    () => analyzeBidirectionalCall(packets),
    /mixed_ssrc_in_track:caller/,
  );
});

test("analyzeBidirectionalCall rejects a shared SSRC across directions (PBX Playback impersonating the caller)", () => {
  const packets = cleanBidirectionalPackets().map((p) =>
    p.direction === "callee" ? { ...p, ssrc: 1111 } : p,
  );
  assert.throws(
    () => analyzeBidirectionalCall(packets),
    /cross_direction_ssrc_reuse/,
  );
});

test("analyzeBidirectionalCall rejects an empty-echo direction carrying no real audio", () => {
  const caller = buildTrack({
    direction: "caller",
    ssrc: 1111,
    positions: [0, 1, 2],
    payloadByte: () => 0x3c,
  });
  const callee = buildTrack({
    direction: "callee",
    ssrc: 2222,
    positions: [0, 1, 2],
    payloadByte: () => PCMU_SILENCE_BYTE,
  });
  const merged = [...caller, ...callee].sort(
    (a, b) => a.arrivalMs - b.arrivalMs,
  );
  assert.throws(() => analyzeBidirectionalCall(merged), /empty_echo:callee/);
});

test("analyzeBidirectionalCall rejects a declared sample rate other than 8 kHz", () => {
  assert.throws(
    () =>
      analyzeBidirectionalCall(cleanBidirectionalPackets(), {
        profile: { sampleRateHz: 16000 },
      }),
    /unsupported_sample_rate_for_pcmu_payload_type/,
  );
});

test("analyzeBidirectionalCall rejects a malformed roles configuration and an empty capture", () => {
  assert.throws(
    () =>
      analyzeBidirectionalCall(cleanBidirectionalPackets(), {
        roles: ["caller", "caller"],
      }),
    /invalid_roles_configuration/,
  );
  assert.throws(() => analyzeBidirectionalCall([]), /empty_capture/);
});

test("analyzeBidirectionalCall rejects non-monotonic arrival across the merged capture", () => {
  const packets = cleanBidirectionalPackets();
  packets[1] = { ...packets[1], arrivalMs: -1 };
  assert.throws(
    () => analyzeBidirectionalCall(packets),
    /arrival_times_must_be_non_decreasing/,
  );
});
