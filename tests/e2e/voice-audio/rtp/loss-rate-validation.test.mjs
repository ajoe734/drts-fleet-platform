import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyzeBidirectionalCall,
  analyzeTrackPackets,
} from "./track-analysis.mjs";

// Position 2 wraps to sequence 0. Arrival order can differ from media order.
function capture(positions, direction = "caller") {
  return positions.map((position, index) => ({
    direction,
    ssrc: direction === "caller" ? 1111 : 2222,
    payloadType: 0,
    sequenceNumber: (65534 + position) % 65536,
    timestamp: position * 160,
    arrivalMs: index * 20,
    payload: new Uint8Array(160).fill(0x3c),
  }));
}

test("one observed packet has zero loss", () => {
  const analysis = analyzeTrackPackets(capture([0]));
  assert.equal(analysis.expectedPacketCount, 1);
  assert.equal(analysis.packetLossRate, 0);
});

test("65534, 65535, 1 loses one of four packets until zero arrives", () => {
  const gap = analyzeTrackPackets(capture([0, 1, 3]));
  assert.equal(gap.minSequence, 65534);
  assert.equal(gap.maxSequence, 65537);
  assert.equal(gap.expectedPacketCount, 4);
  assert.equal(gap.receivedPacketCount, 3);
  assert.equal(gap.lostPacketCount, 1);
  assert.equal(gap.packetLossRate, 1 / 4);

  const complete = analyzeTrackPackets(capture([0, 1, 3, 2]));
  assert.equal(complete.expectedPacketCount, 4);
  assert.equal(complete.receivedPacketCount, 4);
  assert.equal(complete.reorderedPacketCount, 1);
  assert.equal(complete.lostPacketCount, 0);
  assert.equal(complete.packetLossRate, 0);
});

test("reordering and duplicates cannot mask the missing wrapped zero", () => {
  const analysis = analyzeTrackPackets(capture([0, 3, 1, 1, 3]));
  assert.equal(analysis.expectedPacketCount, 4);
  assert.equal(analysis.receivedPacketCount, 3);
  assert.equal(analysis.reorderedPacketCount, 1);
  assert.equal(analysis.duplicatePacketCount, 2);
  assert.equal(analysis.lostPacketCount, 1);
  assert.equal(analysis.packetLossRate, 1 / 4);
});

test("each direction measures its own gaps before silence is inserted", () => {
  const packets = [...capture([0, 1, 3]), ...capture([0, 2, 4], "callee")];
  packets.sort((a, b) => a.arrivalMs - b.arrivalMs);
  const { caller, callee } = analyzeBidirectionalCall(packets).tracks;
  assert.equal(caller.analysis.packetLossRate, 1 / 4);
  assert.equal(callee.analysis.packetLossRate, 2 / 5);
  assert.equal(caller.reconstruction.receivedFrameCount, 3);
  assert.equal(callee.reconstruction.receivedFrameCount, 3);
  assert.equal(caller.reconstruction.filledFrameCount, 1);
  assert.equal(callee.reconstruction.filledFrameCount, 2);
  assert.equal(caller.description.silentFrameCount, 1);
  assert.equal(callee.description.silentFrameCount, 2);
});
