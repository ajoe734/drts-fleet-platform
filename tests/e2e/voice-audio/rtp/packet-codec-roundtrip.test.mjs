import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  decodeWavPcm16,
  packetizeUlaw20ms,
  pcm16LeToUlaw,
} from "../sip-to-llm-sim/audio-synth.mjs";
import {
  decodeRtpPacket,
  encodeRtpPacket,
} from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import { analyzeBidirectionalCall } from "./track-analysis.mjs";

// Each frame repeats [sample, 0] 80 times. G.711 vectors and full WAV
// digests were checked independently with Python 3.12 audioop and wave.
const caller = {
  ssrc: 0x12345678,
  input: [1000, 2000, 3000, 4000],
  codes: [0xce, 0xbf, 0xb7, 0xaf],
  decoded: [988, 1980, 3004, 4092],
  wavSha256: "642f3471f44a41af370844dd420a4763145183f0530e0f872db69e747d6de268",
};
const callee = {
  ssrc: 0xfedcba98,
  input: [-500, -1500, -2500, -3500],
  codes: [0x5c, 0x46, 0x3b, 0x33],
  decoded: [-492, -1500, -2492, -3516],
  wavSha256: "075e46130e51889ac09e9ce33311eff264ed1bb27daf8f0a9dcfdff89b08608e",
};

function pcmFrames(samples) {
  const bytes = Buffer.alloc(samples.length * 320);
  samples.forEach((sample, frame) => {
    for (let i = 0; i < 160; i += 2) {
      bytes.writeInt16LE(sample, frame * 320 + i * 2);
    }
  });
  return bytes;
}

function encodeTrack({ input, ssrc, payloadType = 0 }) {
  const frames = packetizeUlaw20ms(pcm16LeToUlaw(pcmFrames(input)));
  assert.equal(frames.length, 4);
  return frames.map((payload, index) => {
    assert.equal(payload.byteLength, 160);
    assert.equal((payload.byteLength / 8000) * 1000, 20);
    return encodeRtpPacket({
      sequenceNumber: 65534 + index,
      timestamp: 0xffffff00 + index * 160,
      ssrc,
      payloadType,
      marker: index === 0,
      payload,
    });
  });
}

function receive(wire, direction, arrivalMs) {
  const decoded = decodeRtpPacket(wire);
  assert.ok(decoded);
  return { ...decoded, direction, arrivalMs };
}

function capture(outbound, inbound) {
  const packets = [
    ...outbound.map((wire, i) => receive(wire, "caller", i * 20)),
    ...inbound.map((wire, i) => receive(wire, "callee", i * 20 + 5)),
  ];
  return packets.sort((a, b) => a.arrivalMs - b.arrivalMs);
}

function checkCounts(track, { lost = 0, duplicates = 0, reordered = 0 } = {}) {
  const { analysis, reconstruction, description } = track;
  assert.equal(analysis.minSequence, 65534);
  assert.equal(analysis.maxSequence, 65537);
  assert.equal(analysis.expectedPacketCount, 4);
  assert.equal(analysis.receivedPacketCount, 4 - lost);
  assert.equal(analysis.lostPacketCount, lost);
  assert.equal(analysis.packetLossRate, lost / 4);
  assert.equal(analysis.duplicatePacketCount, duplicates);
  assert.equal(analysis.reorderedPacketCount, reordered);
  assert.equal(reconstruction.totalFrameCount, 4);
  assert.equal(reconstruction.receivedFrameCount, 4 - lost);
  assert.equal(reconstruction.filledFrameCount, lost);
  assert.equal(description.silentFrameCount, lost);
}

function checkWav(track, samples, wavSha256) {
  const expected = pcmFrames(samples);
  const { sampleRate, channels, pcm16Bytes } = decodeWavPcm16(track.wavBytes);
  assert.equal(sampleRate, 8000);
  assert.equal(channels, 1);
  assert.deepEqual(Buffer.from(pcm16Bytes), expected);
  assert.equal(track.description.durationMs, 80);
  assert.equal(track.description.totalFrameCount, 4);
  assert.equal(
    track.description.sha256,
    createHash("sha256").update(expected).digest("hex"),
  );
  assert.equal(
    createHash("sha256").update(track.wavBytes).digest("hex"),
    wavSha256,
  );
}

test("both PCMU streams wrap at the wire boundary and retain their own WAV samples", () => {
  const outbound = encodeTrack(caller);
  const inbound = encodeTrack(callee);
  const packets = capture(outbound, inbound);
  for (const [direction, source, wires] of [
    ["caller", caller, outbound],
    ["callee", callee, inbound],
  ]) {
    const received = packets.filter((packet) => packet.direction === direction);
    wires.forEach((wire, i) => {
      const seq = [65534, 65535, 0, 1][i];
      const timestamp = [0xffffff00, 0xffffffa0, 0x40, 0xe0][i];
      const payload = Buffer.alloc(160, Buffer.from([source.codes[i], 0xff]));
      assert.equal(wire.length, 172);
      assert.equal(wire[0], 0x80);
      assert.equal(wire[1], i === 0 ? 0x80 : 0);
      assert.equal(wire.readUInt16BE(2), seq);
      assert.equal(wire.readUInt32BE(4), timestamp);
      assert.equal(wire.readUInt32BE(8), source.ssrc);
      assert.deepEqual(wire.subarray(12), payload);

      const packet = received[i];
      assert.equal(packet.version, 2);
      assert.equal(packet.payloadType, 0);
      assert.equal(packet.marker, i === 0);
      assert.equal(packet.ssrc, source.ssrc);
      assert.equal(packet.sequenceNumber, seq);
      assert.equal(packet.timestamp, timestamp);
      assert.deepEqual(packet.payload, new Uint8Array(payload));
    });
  }

  const { tracks } = analyzeBidirectionalCall(packets);
  for (const [role, source] of Object.entries({ caller, callee })) {
    const track = tracks[role];
    assert.equal(track.analysis.ssrc, source.ssrc);
    assert.equal(track.analysis.jitterMs, 0);
    checkCounts(track);
    checkWav(track, source.decoded, source.wavSha256);
  }
});

test("each gap is silent until late packets arrive, and the first copy wins", () => {
  const outbound = encodeTrack(caller);
  const inbound = encodeTrack(callee);
  // Repeat sequence 65535 with different audio to expose last-write wins.
  const duplicate = encodeTrack({
    ...caller,
    input: [1000, 4000, 3000, 4000],
  })[1];
  const packets = capture(
    [outbound[0], outbound[1], outbound[3], duplicate],
    [inbound[0], inbound[3]],
  );
  const gap = analyzeBidirectionalCall(packets).tracks;
  checkCounts(gap.caller, { lost: 1, duplicates: 1 });
  checkCounts(gap.callee, { lost: 2 });
  checkWav(
    gap.caller,
    [988, 1980, 0, 4092],
    "776de79dab4231e2938db5aa9c884e5386a4526bc47e65b72fab0c820ef40f27",
  );
  checkWav(
    gap.callee,
    [-492, 0, 0, -3516],
    "60d73ce61bc007601f8886a84005b620d2d37a759fa4eb3963b0471230492d96",
  );

  const complete = analyzeBidirectionalCall([
    ...packets,
    receive(outbound[2], "caller", 80),
    receive(inbound[2], "callee", 85),
    receive(inbound[1], "callee", 105),
    receive(inbound[2], "callee", 125),
  ]).tracks;
  checkCounts(complete.caller, { duplicates: 1, reordered: 1 });
  checkCounts(complete.callee, { duplicates: 1, reordered: 2 });
  checkWav(complete.caller, caller.decoded, caller.wavSha256);
  checkWav(complete.callee, callee.decoded, callee.wavSha256);
});

test("RTP carries marker and PT 8 separately, but the PCMU entry rejects PT 8", () => {
  const inbound = encodeTrack({ ...callee, payloadType: 8 });
  assert.equal(inbound[0][1], 0x88);
  const packets = capture(encodeTrack(caller), inbound);
  const firstReturn = packets.find((packet) => packet.direction === "callee");
  assert.equal(firstReturn.marker, true);
  assert.equal(firstReturn.payloadType, 8);
  assert.throws(() => analyzeBidirectionalCall(packets), {
    message: "unexpected_payload_type",
  });
});

test("RTP rejects a short header and the PCMU entry rejects a 159-byte payload", () => {
  const outbound = encodeTrack(caller);
  assert.equal(decodeRtpPacket(outbound[0].subarray(0, 11)), null);
  outbound[0] = outbound[0].subarray(0, -1);
  const packets = capture(outbound, encodeTrack(callee));
  assert.equal(packets[0].payload.byteLength, 159);
  assert.throws(() => analyzeBidirectionalCall(packets), {
    message: "invalid_payload_sample_count",
  });
});

test("a second SSRC on the return leg invalidates the merged capture", () => {
  const inbound = encodeTrack(callee);
  inbound[2] = encodeTrack({ ...callee, ssrc: 0xabcdef01 })[2];
  const packets = capture(encodeTrack(caller), inbound);
  assert.throws(() => analyzeBidirectionalCall(packets), {
    message: "mixed_ssrc_in_track:callee",
  });
});

test("a fully encoded silent return cannot count as two-way audio", () => {
  const inbound = encodeTrack({ ...callee, input: [0, 0, 0, 0] });
  const packets = capture(encodeTrack(caller), inbound);
  assert.throws(() => analyzeBidirectionalCall(packets), {
    message: "empty_echo:callee",
  });
});
