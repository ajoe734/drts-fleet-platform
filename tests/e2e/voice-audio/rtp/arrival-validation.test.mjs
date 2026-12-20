import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyzeBidirectionalCall,
  analyzeTrackPackets,
  reconstructTrackPcm,
} from "./track-analysis.mjs";

function packet(index, arrivalMs, direction = "caller") {
  return {
    direction,
    ssrc: direction === "caller" ? 1111 : 2222,
    payloadType: 0,
    sequenceNumber: 1000 + index,
    timestamp: 500000 + index * 160,
    payload: new Uint8Array(160).fill(0x3c),
    arrivalMs,
  };
}

const invalid = /invalid_arrival_time/;
const backwards = /arrival_times_must_be_non_decreasing/;

for (const readTrack of [analyzeTrackPackets, reconstructTrackPcm]) {
  const name = readTrack.name;
  test(`${name} rejects a single packet with no arrival`, () => {
    const missing = packet(0, 0);
    delete missing.arrivalMs;
    assert.throws(() => readTrack([missing]), invalid);
    assert.throws(() => readTrack([missing, packet(1, 20)]), invalid);
  });

  test(`${name} rejects Infinity after a valid arrival`, () => {
    assert.throws(
      () => readTrack([packet(0, 0), packet(1, Infinity)]),
      invalid,
    );
  });

  test(`${name} rejects lexicographically increasing numeric strings`, () => {
    assert.throws(
      () => readTrack([packet(0, "100"), packet(1, "20")]),
      invalid,
    );
  });

  test(`${name} checks the only packet, first packet and duplicates before coercion or deduplication`, () => {
    for (const value of [
      undefined,
      null,
      false,
      "0",
      "",
      0n,
      [],
      {},
      NaN,
      Infinity,
      -Infinity,
    ]) {
      const bad = packet(0, value);
      assert.throws(() => readTrack([bad]), invalid);
      assert.throws(() => readTrack([bad, packet(1, 20)]), invalid);
      assert.throws(() => readTrack([packet(0, 0), bad]), invalid);
    }
  });

  test(`${name} rejects negative starts and decreasing fractional arrivals`, () => {
    assert.throws(
      () => readTrack([packet(0, -0.25), packet(1, 19.75)]),
      invalid,
    );
    assert.throws(
      () => readTrack([packet(0, 1.5), packet(1, 1.25)]),
      backwards,
    );
  });

  test(`${name} rejects finite milliseconds that overflow the RTP clock`, () => {
    const huge = Number.MAX_VALUE;
    assert.throws(() => readTrack([packet(0, huge)]), /arrival_ticks_overflow/);
    for (const index of [0, 1]) {
      assert.throws(
        () => readTrack([packet(0, 0), packet(index, huge)]),
        /arrival_ticks_overflow/,
      );
    }
  });
}

test("merged capture validates the first arrival and each direction before comparing times", () => {
  const caller = packet(0, 0);
  const callee = packet(0, 0, "callee");
  for (const value of [null, "0", NaN, Infinity, -Infinity, -0.25]) {
    assert.throws(
      () => analyzeBidirectionalCall([{ ...caller, arrivalMs: value }, callee]),
      invalid,
    );
  }
  delete callee.arrivalMs;
  assert.throws(() => analyzeBidirectionalCall([caller, callee]), invalid);
  assert.throws(
    () =>
      analyzeBidirectionalCall([caller, packet(0, Number.MAX_VALUE, "callee")]),
    /arrival_ticks_overflow/,
  );
});

test("merged capture rejects a backwards step between two individually ordered tracks", () => {
  assert.throws(
    () => analyzeBidirectionalCall([packet(0, 1.5), packet(0, 1.25, "callee")]),
    backwards,
  );
});

test("ties and fractional milliseconds survive analysis and reconstruction", () => {
  const caller = [packet(0, 0.25), packet(1, 0.25), packet(2, 20.75)];
  const callee = packet(0, 0.25, "callee");
  const { tracks } = analyzeBidirectionalCall([
    caller[0],
    callee,
    ...caller.slice(1),
  ]);
  // The first gap is 20 ms short, the next is 0.5 ms long.
  const analysis = analyzeTrackPackets(caller);
  assert.equal(analysis.jitterMs, 1.25 + (0.5 - 1.25) / 16);
  assert.deepEqual(tracks.caller.analysis, analysis);
  assert.equal(tracks.callee.analysis.jitterMs, 0);
  assert.equal(reconstructTrackPcm(caller).receivedFrameCount, 3);
  assert.equal(tracks.caller.reconstruction.receivedFrameCount, 3);
});
