import assert from "node:assert/strict";
import { test } from "node:test";
import { projectAttemptCorrelation } from "./attempt-correlation.mjs";

const runIdHash = "a".repeat(64);
const hashes = {
  attemptIdHash: "b".repeat(64),
  callIdHash: "c".repeat(64),
  channelIdHash: "d".repeat(64),
  workerSessionIdHash: "e".repeat(64),
};

test("projection snapshots only the allowed hashes even if the source gains fields", () => {
  const correlation = {
    ...hashes,
    callId: "raw-call",
    transcript: "private content",
    providerSessionIdHash: "f".repeat(64),
  };
  const projected = projectAttemptCorrelation({
    runIdHash,
    execution: { correlation, observed: { audio: "private audio" } },
  });
  correlation.callIdHash = "changed";
  assert.deepEqual(projected, {
    runIdHash,
    correlation: hashes,
    missingCorrelation: false,
  });
});

for (const key of ["callIdHash", "channelIdHash", "workerSessionIdHash"]) {
  test(`missing ${key} stays absent even when observed elsewhere`, () => {
    const partial = { ...hashes };
    delete partial[key];
    const projected = projectAttemptCorrelation({
      runIdHash,
      execution: { correlation: partial, observed: { worker: hashes } },
    });
    assert.deepEqual(projected, {
      runIdHash,
      correlation: partial,
      missingCorrelation: true,
    });
  });
}

test("a planned case without execution has only run provenance and no correlation gap", () => {
  assert.deepEqual(projectAttemptCorrelation({ runIdHash }), {
    runIdHash,
    correlation: null,
    missingCorrelation: false,
  });
});
