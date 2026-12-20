import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { decodeWavPcm16 } from "../sip-to-llm-sim/audio-synth.mjs";
import { analyzeBidirectionalCall } from "./track-analysis.mjs";

function capture(directions) {
  return directions.map((direction, index) => ({
    direction,
    ssrc: index + 1,
    payloadType: 0,
    sequenceNumber: 0,
    timestamp: 0,
    arrivalMs: index,
    payload: Buffer.alloc(160, index + 1),
  }));
}

const invalidRoles = { message: "invalid_roles_configuration" };

for (const roles of [
  [1, "1"],
  ["1", 1],
]) {
  test(`rejects colliding roles ${JSON.stringify(roles)} before WAV reconstruction`, () => {
    const packets = capture(roles);
    assert.throws(
      () => analyzeBidirectionalCall(packets, { roles }),
      invalidRoles,
    );
    for (const packet of packets) {
      Object.defineProperty(packet, "payload", {
        get() {
          assert.fail("invalid roles must be rejected before reading audio");
        },
      });
    }
    assert.throws(
      () => analyzeBidirectionalCall(packets, { roles }),
      invalidRoles,
    );
  });
}

test("requires exactly two distinct nonblank string labels before reading the capture", () => {
  for (const roles of [
    "ab",
    [],
    ["a"],
    ["a", "b", "c"],
    ["a", "a"],
    ["", "b"],
    ["a", " \t"],
    [null, "b"],
    ["a", undefined],
    [false, "b"],
    ["a", 2],
    [Symbol("a"), "b"],
    ["a", {}],
  ]) {
    assert.throws(() => analyzeBidirectionalCall([], { roles }), invalidRoles);
  }
});

test("custom directions must match exactly without string coercion", () => {
  assert.throws(
    () =>
      analyzeBidirectionalCall(capture([1, "out"]), { roles: ["1", "out"] }),
    { message: "unknown_source_direction:1" },
  );
});

// Baseline caller/callee WAVs for 160 copies of PCMU 0x01 and 0x02.
const vectors = [
  {
    sample: -31100,
    wavSha256:
      "fe10ebd2456a93c425c3b0ba19071a19b09e2305a91212ca430703337f1c9c27",
  },
  {
    sample: -30076,
    wavSha256:
      "72068a1e7e7bee85f06e23859bfe2c842beeb81428c37b2082af595696c2408d",
  },
];

function checkTracks({ roles, tracks }, directions, expectedRoles) {
  assert.deepEqual(roles, expectedRoles);
  assert.deepEqual(Object.keys(tracks).sort(), [...directions].sort());
  directions.forEach((direction, index) => {
    const { analysis, reconstruction, wavBytes, description } =
      tracks[direction];
    assert.equal(analysis.ssrc, index + 1);
    assert.equal(analysis.expectedPacketCount, 1);
    assert.equal(analysis.receivedPacketCount, 1);
    assert.equal(analysis.lostPacketCount, 0);
    assert.equal(reconstruction.receivedFrameCount, 1);
    assert.equal(reconstruction.filledFrameCount, 0);
    const { sample, wavSha256 } = vectors[index];
    const pcm = Buffer.alloc(320);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(sample, i);
    assert.deepEqual(Buffer.from(decodeWavPcm16(wavBytes).pcm16Bytes), pcm);
    assert.equal(
      description.sha256,
      createHash("sha256").update(pcm).digest("hex"),
    );
    assert.equal(
      createHash("sha256").update(wavBytes).digest("hex"),
      wavSha256,
    );
  });
}

test("default roles preserve both source tracks", () => {
  const directions = ["caller", "callee"];
  checkTracks(
    analyzeBidirectionalCall(capture(directions)),
    directions,
    directions,
  );
});

for (const directions of [
  ["uplink", "downlink"],
  ["1", "01"],
  ["__proto__", "constructor"],
]) {
  test(`keeps both ${directions.join("/")} tracks enumerable in either role order`, () => {
    const packets = capture(directions);
    for (const roles of [directions, [...directions].reverse()]) {
      checkTracks(
        analyzeBidirectionalCall(packets, { roles }),
        directions,
        roles,
      );
    }
  });
}
