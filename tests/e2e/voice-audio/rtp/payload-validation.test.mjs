import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  analyzeBidirectionalCall,
  analyzeTrackPackets,
  reconstructTrackPcm,
} from "./track-analysis.mjs";

function packet(payload, direction = "caller") {
  return {
    direction,
    ssrc: direction === "caller" ? 1111 : 2222,
    payloadType: 0,
    sequenceNumber: 1,
    timestamp: 1,
    arrivalMs: 1,
    payload,
  };
}

const caller = packet(new Uint8Array(160).fill(42));
const callee = packet(Buffer.alloc(160, 60), "callee");

test("Uint8Array and Buffer views preserve both PCM and complete WAV digests", () => {
  for (const payload of [
    caller.payload,
    Buffer.alloc(160, 42),
    new Uint8Array(162).fill(42, 1, 161).subarray(1, 161),
    Buffer.alloc(162).fill(42, 1, 161).subarray(1, 161),
  ]) {
    const { tracks } = analyzeBidirectionalCall([packet(payload), callee]);
    assert.equal(tracks.caller.analysis.receivedPacketCount, 1);
    assert.equal(tracks.caller.reconstruction.receivedFrameCount, 1);
    assert.equal(tracks.caller.description.clippedSampleCount, 0);
    assert.equal(
      tracks.caller.description.sha256,
      "bbfe4ba4b10762a6205dcd596274cfddad8ae49a4d20a0e6dc4d89366ebf4eb3",
    );
    assert.equal(
      createHash("sha256").update(tracks.caller.wavBytes).digest("hex"),
      "e24d6f39c6fba055913a24c5ef84215fb87844315beaaef5c402345cace68808",
    );
  }
});

const badBytes = /invalid_payload_bytes/;
const badSize = /invalid_payload_sample_count/;

for (const [label, payload, error] of [
  ["Uint16Array truncating to 42", new Uint16Array(160).fill(298), badBytes],
  ["negative array wrapping to 42", Array(160).fill(-214), badBytes],
  ["plain byte array", Array(160).fill(42), badBytes],
  ["length only", { length: 160 }, badBytes],
  ["byteLength only", { byteLength: 160 }, badBytes],
  ["160 bytes of 16-bit samples", new Uint16Array(80), badBytes],
  ["clamped array", new Uint8ClampedArray(160), badBytes],
  ["raw buffer", new ArrayBuffer(160), badBytes],
  ["missing payload", undefined, badBytes],
  ["short frame", new Uint8Array(159), badSize],
  ["long frame", Buffer.alloc(161), badSize],
  [
    "short view with shadowed sizes",
    Object.defineProperties(new Uint8Array(1).fill(42), {
      length: { value: 160 },
      byteLength: { value: 160 },
    }),
    badSize,
  ],
]) {
  const bad = packet(payload);
  test(`rejects ${label} on the first arrival in both directions`, () => {
    assert.throws(() => analyzeTrackPackets([bad]), error);
    assert.throws(() => reconstructTrackPcm([bad]), error);
    assert.throws(() => analyzeBidirectionalCall([bad, callee]), error);
    assert.throws(
      () => analyzeBidirectionalCall([caller, packet(payload, "callee")]),
      error,
    );
  });

  test(`rejects ${label} even when the sequence is a duplicate`, () => {
    assert.throws(() => analyzeTrackPackets([caller, bad]), error);
    assert.throws(() => reconstructTrackPcm([caller, bad]), error);
    assert.throws(() => analyzeBidirectionalCall([caller, callee, bad]), error);
  });
}

test("a matching profile override cannot legitimize an 80-byte PCMU frame", () => {
  const options = { profile: { packetizationMs: 10, samplesPerPacket: 80 } };
  const short = packet(Buffer.alloc(80, 42));
  assert.throws(() => analyzeTrackPackets([short], options), badSize);
  assert.throws(() => reconstructTrackPcm([short], options), badSize);
  assert.throws(
    () =>
      analyzeBidirectionalCall(
        [short, packet(Buffer.alloc(80, 60), "callee")],
        options,
      ),
    badSize,
  );
});

test("reconstruction copies the validated view without reading the payload again", () => {
  let reads = 0;
  const frame = {
    ...caller,
    get payload() {
      return ++reads === 1 ? caller.payload : { length: 160 };
    },
  };
  assert.deepEqual(reconstructTrackPcm([frame]).ulawBytes, caller.payload);
});

test("both byte types preserve wrap, reorder, duplicate, loss and jitter", () => {
  const packets = [0, 2, 1, 2, 4].map((position, index) => ({
    ...caller,
    sequenceNumber: (65535 + position) % 65536,
    timestamp: (0xffffff60 + position * 160) % 0x100000000,
    arrivalMs: index * 20,
    payload: new Uint8Array(160).fill(42 + index),
  }));
  const buffers = packets.map((frame) => ({
    ...frame,
    payload: Buffer.from(frame.payload),
  }));
  const analysis = analyzeTrackPackets(packets);
  assert.deepEqual(analyzeTrackPackets(buffers), analysis);
  assert.deepEqual(analysis, {
    ssrc: 1111,
    minSequence: 65535,
    maxSequence: 65539,
    expectedPacketCount: 5,
    receivedPacketCount: 4,
    duplicatePacketCount: 1,
    reorderedPacketCount: 1,
    lostPacketCount: 1,
    packetLossRate: 1 / 5,
    jitterMs: 4.6923828125,
    senderPauses: [],
  });
  const pcm = reconstructTrackPcm(packets);
  assert.deepEqual(reconstructTrackPcm(buffers), pcm);
  assert.equal(pcm.receivedFrameCount, 4);
  assert.equal(pcm.filledFrameCount, 1);
  assert.equal(pcm.ulawBytes[2 * 160], 43); // First arrival wins.
  assert.equal(pcm.ulawBytes[3 * 160], 0xff);
});
