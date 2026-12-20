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

function encodeTrack({ input, ssrc }) {
  const frames = packetizeUlaw20ms(pcm16LeToUlaw(pcmFrames(input)));
  assert.equal(frames.length, 4);
  return frames.map((payload, index) => {
    assert.equal(payload.byteLength, 160);
    assert.equal((payload.byteLength / 8000) * 1000, 20);
    return encodeRtpPacket({
      sequenceNumber: 65534 + index,
      timestamp: 0xffffff00 + index * 160,
      ssrc,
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
    assert.equal(track.analysis.packetLossRate, 0);
    checkWav(track, source.decoded, source.wavSha256);
  }
});
