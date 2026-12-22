import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import {
  encodeWavPcm16,
  ulawToPcm16Le,
} from "../sip-to-llm-sim/audio-synth.mjs";
import { verifyMediaReceipt } from "./media-receipt.mjs";

const identity = {
  candidateSha: "a".repeat(40),
  checkoutSha: "a".repeat(40),
  workerSha: "a".repeat(40),
  apiSha: "a".repeat(40),
  schemaSha: "a".repeat(40),
  workflowRunId: "2345",
  workflowRunAttempt: "2",
};
const kind = "returnAudio";
const ref = (bytes) => artifactRef(digestBytes(bytes));
const frames = [42, 60].map((sample) => {
  const frame = Buffer.alloc(160, sample);
  frame[0] = 0;
  frame[159] = 255;
  return frame;
});
const [callerWav, calleeWav] = frames.map((frame) =>
  ref(encodeWavPcm16(ulawToPcm16Le(frame))),
);
const packets = frames.map((frame, i) => ({
  direction: i ? "callee" : "caller",
  ssrc: i + 1,
  payloadType: 0,
  sequenceNumber: 1,
  timestamp: 0,
  arrivalMs: i * 20,
  payload: [...frame],
}));
const original = manifestBytes({ ...identity, kind, packets });

function verify(bytes) {
  // Re-pin the receipt after each edit, keeping both trusted WAVs unchanged.
  const control = {
    ...identity,
    returnAudio: { artifact: ref(bytes), callerWav, calleeWav },
  };
  const result = verifyMediaReceipt(control, [
    { kind, conclusion: "success", bytes },
  ]);
  assert.equal(result.noReturn.status, "not_found");
  assert.equal(result.mediaPassed, false);
  assert.equal(result.liveAuthorized, false);
  assert.equal(result.livePasses, 0);
  return result.returnAudio;
}

test("duplex JSON preserves PCMU bytes 0 and 255 in both pinned WAVs", () => {
  assert.deepEqual(verify(original), {
    status: "passed",
    artifactSha256: digestBytes(original),
  });
});

for (const [label, change, reason] of [
  ["negative", (p) => p.with(-1, -1), "invalid_integer"],
  ["256", (p) => p.with(0, 256), "invalid_integer"],
  ["fraction", (p) => p.with(0, 0.5), "invalid_integer"],
  ["numeric string", (p) => p.with(0, "0"), "invalid_integer"],
  ["short frame", (p) => p.slice(1), "invalid_list_size"],
  ["long frame", (p) => [...p, 0], "invalid_list_size"],
  [
    "array-like object",
    (p) => ({ ...p, length: p.length }),
    "invalid_list_size",
  ],
]) {
  test(`rejects ${label} before byte conversion in either direction`, () => {
    for (const index of [0, 1]) {
      const receipt = JSON.parse(original);
      const packet = receipt.packets[index];
      packet.payload = change(packet.payload);
      // Preserve key order and LF even for fractions manifestBytes cannot emit.
      const bytes = Buffer.from(JSON.stringify(receipt) + "\n");
      assert.deepEqual(verify(bytes), { status: "failed", reason });
    }
  });
}

test("equivalent JSON byte spelling still requires a canonical manifest", () => {
  const text = original.toString().replace('"payload":[0,', '"payload":[0.0,');
  assert.deepEqual(JSON.parse(text), JSON.parse(original));
  assert.deepEqual(verify(Buffer.from(text)), {
    status: "failed",
    reason: "receipt_mismatch",
  });
});
