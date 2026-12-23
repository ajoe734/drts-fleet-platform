import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeTrackPackets, reconstructTrackPcm } from "./track-analysis.mjs";

const WRAP = 65_536;
const AUDIO = new Uint8Array(160).fill(0x3c);

function packet(position, arrival = position, payload = AUDIO) {
  return {
    ssrc: 1234,
    payloadType: 0,
    sequenceNumber: position % WRAP,
    timestamp: position * 160,
    arrivalMs: arrival * 20,
    payload,
  };
}

function continuousTrack(count) {
  return Array.from({ length: count }, (_, i) => packet(i));
}

function assertFrame(bytes, index, expected) {
  assert.deepEqual(
    bytes.subarray(index * 160, (index + 1) * 160),
    expected,
    `frame ${index}`,
  );
}

for (const count of [65_537, 150_000]) {
  test(`analyzes ${count} consecutive PCMU packets across sequence wraps`, () => {
    const analysis = analyzeTrackPackets(continuousTrack(count));
    assert.equal(analysis.minSequence, 0);
    assert.equal(analysis.maxSequence, count - 1);
    assert.equal(analysis.expectedPacketCount, count);
    assert.equal(analysis.receivedPacketCount, count);
    assert.equal(analysis.lostPacketCount, 0);
    assert.equal(analysis.packetLossRate, 0);
    assert.equal(analysis.duplicatePacketCount, 0);
    assert.equal(analysis.reorderedPacketCount, 0);
  });

  test(`reconstructs all ${count} PCMU frames across sequence wraps`, () => {
    const track = reconstructTrackPcm(continuousTrack(count));
    assert.equal(track.minSequence, 0);
    assert.equal(track.maxSequence, count - 1);
    assert.equal(track.totalFrameCount, count);
    assert.equal(track.receivedFrameCount, count);
    assert.equal(track.filledFrameCount, 0);
    assert.equal(track.ulawBytes.length, count * 160);
    assertFrame(track.ulawBytes, 0, AUDIO);
    assertFrame(track.ulawBytes, count - 1, AUDIO);
  });
}

test("keeps the first duplicate payload, fills the gap and orders the next wrap", () => {
  const packets = continuousTrack(150_000);
  const marker = new Uint8Array(160).fill(0x42);
  // Replace the first wrapped zero with a duplicate of the preceding packet.
  packets[WRAP] = packet(WRAP - 1, WRAP, marker);
  // At the second wrap, zero arrives before 65535.
  const second = 2 * WRAP;
  packets[second - 1] = packet(second, second - 1, marker);
  packets[second] = packet(second - 1, second);

  const analysis = analyzeTrackPackets(packets);
  assert.equal(analysis.expectedPacketCount, 150_000);
  assert.equal(analysis.receivedPacketCount, 149_999);
  assert.equal(analysis.lostPacketCount, 1);
  assert.equal(analysis.packetLossRate, 1 / 150_000);
  assert.equal(analysis.duplicatePacketCount, 1);
  assert.equal(analysis.reorderedPacketCount, 1);

  const track = reconstructTrackPcm(packets);
  assert.equal(track.totalFrameCount, 150_000);
  assert.equal(track.receivedFrameCount, 149_999);
  assert.equal(track.filledFrameCount, 1);
  assertFrame(track.ulawBytes, WRAP - 1, AUDIO);
  assertFrame(track.ulawBytes, WRAP, new Uint8Array(160).fill(0xff));
  assertFrame(track.ulawBytes, WRAP + 1, AUDIO);
  assertFrame(track.ulawBytes, second - 1, AUDIO);
  assertFrame(track.ulawBytes, second, marker);
});

test("a late first frame can lower a short track's minimum below zero", () => {
  const earlier = new Uint8Array(160).fill(0x42);
  const packets = [packet(WRAP, 0), packet(WRAP - 1, 1, earlier)];
  assert.deepEqual(analyzeTrackPackets(packets), {
    ssrc: 1234,
    minSequence: -1,
    maxSequence: 0,
    expectedPacketCount: 2,
    receivedPacketCount: 2,
    lostPacketCount: 0,
    packetLossRate: 0,
    duplicatePacketCount: 0,
    reorderedPacketCount: 1,
    jitterMs: 2.5,
    senderPauses: [],
  });
  const track = reconstructTrackPcm(packets);
  assert.equal(track.minSequence, -1);
  assert.equal(track.maxSequence, 0);
  assertFrame(track.ulawBytes, 0, earlier);
  assertFrame(track.ulawBytes, 1, AUDIO);
});

test("single-frame bounds preserve the sequence index's canonical zero", () => {
  const packets = [{ ...packet(0), sequenceNumber: -0 }];
  for (const run of [analyzeTrackPackets, reconstructTrackPcm]) {
    const track = run(packets);
    assert.equal(track.minSequence, 0);
    assert.equal(track.maxSequence, 0);
  }
});

test("a duplicate at a wrap still requires a consistent timestamp", () => {
  const packets = [packet(WRAP - 1, 0), packet(WRAP, 1), packet(WRAP, 2)];
  packets[2].timestamp += 160;
  for (const run of [analyzeTrackPackets, reconstructTrackPcm]) {
    assert.throws(() => run(packets), {
      message: "timestamp_inconsistent_with_sequence_at_arrival_index_2",
    });
  }
});
