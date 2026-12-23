import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  PCMU_TRACK_PROFILE,
  analyzeBidirectionalCall,
  analyzeTrackPackets,
  buildTrackWav,
  describeTrackWav,
  reconstructTrackPcm,
  validateTrackProfile,
} from "./track-analysis.mjs";

function capture(payloadType) {
  return ["caller", "callee"].map((direction, index) => ({
    direction,
    ssrc: index + 1,
    payloadType,
    sequenceNumber: 1,
    timestamp: 1,
    arrivalMs: index,
    payload: new Uint8Array(160).fill(42),
  }));
}

test("default and explicit PT 0 preserve both tracks and complete WAVs", () => {
  const packets = capture(0);
  const baseline = analyzeBidirectionalCall(packets);
  assert.deepEqual(
    analyzeBidirectionalCall(packets, { profile: { payloadType: 0 } }),
    baseline,
  );
  for (const { direction, ssrc } of packets) {
    const { analysis, reconstruction, wavBytes } = baseline.tracks[direction];
    assert.deepEqual(analysis, {
      ssrc,
      minSequence: 1,
      maxSequence: 1,
      expectedPacketCount: 1,
      receivedPacketCount: 1,
      duplicatePacketCount: 0,
      reorderedPacketCount: 0,
      lostPacketCount: 0,
      packetLossRate: 0,
      jitterMs: 0,
      senderPauses: [],
    });
    assert.equal(reconstruction.receivedFrameCount, 1);
    assert.equal(reconstruction.filledFrameCount, 0);
    assert.equal(
      createHash("sha256").update(wavBytes).digest("hex"),
      "e24d6f39c6fba055913a24c5ef84215fb87844315beaaef5c402345cace68808",
    );
  }
});

const unsupported = { message: "unsupported_profile_override" };

for (const payloadType of [8, 128]) {
  test(`matching PT ${payloadType} cannot authorize a PCMU WAV`, () => {
    const options = { profile: { payloadType } };
    assert.throws(
      () => analyzeBidirectionalCall(capture(payloadType), options),
      unsupported,
    );
  });
}

test("all profile consumers reject nonzero and malformed PT overrides", () => {
  const reconstruction = reconstructTrackPcm([capture(0)[0]]);
  const wav = buildTrackWav(reconstruction);
  for (const payloadType of [
    1,
    8,
    96,
    127,
    128,
    -1,
    0.5,
    NaN,
    Infinity,
    "0",
    false,
    0n,
    null,
    undefined,
  ]) {
    const packets = capture(payloadType);
    const track = [packets[0]];
    const options = { profile: { payloadType } };
    assert.throws(
      () => validateTrackProfile({ ...PCMU_TRACK_PROFILE, payloadType }),
      unsupported,
    );
    assert.throws(() => analyzeTrackPackets(track, options), unsupported);
    assert.throws(() => reconstructTrackPcm(track, options), unsupported);
    assert.throws(
      () => analyzeBidirectionalCall(packets, options),
      unsupported,
    );
    assert.throws(() => buildTrackWav(reconstruction, options), unsupported);
    assert.throws(() => describeTrackWav(wav, options), unsupported);
  }
});

test("PT 0 still rejects a mismatched packet in either direction or a duplicate", () => {
  const [caller, callee] = capture(0);
  const [badCaller, badCallee] = capture(8);
  const mismatch = { message: "unexpected_payload_type" };
  for (const options of [undefined, { profile: { payloadType: 0 } }]) {
    assert.throws(() => analyzeTrackPackets([badCaller], options), mismatch);
    assert.throws(
      () => reconstructTrackPcm([caller, badCaller], options),
      mismatch,
    );
    assert.throws(
      () => analyzeBidirectionalCall([badCaller, callee], options),
      mismatch,
    );
    assert.throws(
      () => analyzeBidirectionalCall([caller, badCallee], options),
      mismatch,
    );
  }
});
