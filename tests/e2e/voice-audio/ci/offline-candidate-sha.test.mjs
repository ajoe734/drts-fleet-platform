import assert from "node:assert/strict";
import { test } from "node:test";
import { manifestSha256 } from "../evidence/format.mjs";
import { buildOfflinePlan, verifyOfflineReport } from "./discovery.mjs";

const file = "tests/e2e/voice-audio/ci/discovery.test.mjs";
const namePath = [
  "a complete reordered report passes offline with outstanding modules intact",
];
const zero = "0".repeat(40);
const selection = {
  candidateSha: "0".repeat(39) + "a",
  files: [file],
  tests: [{ file, namePath }],
  missingModules: [],
};
const zeroError = {
  name: "EvidenceError",
  path: "selection.candidateSha",
  code: "zero_candidate_sha",
};

function passedReport(candidateSha, planSha256) {
  return {
    candidateSha,
    planSha256,
    status: "passed",
    files: [{ file, status: "passed" }],
    tests: [{ file, namePath, status: "passed" }],
  };
}

test("rejects an all-zero candidate before issuing a plan", () => {
  assert.throws(
    () => buildOfflinePlan({ ...selection, candidateSha: zero }),
    zeroError,
  );
});

test("rejects a rehashed zero-candidate snapshot even with a matching passed report", () => {
  const snapshot = buildOfflinePlan(selection);
  const plan = { ...snapshot.plan, candidateSha: zero };
  const planSha256 = manifestSha256(plan);
  const report = passedReport(zero, planSha256);
  assert.throws(
    () => verifyOfflineReport({ plan, planSha256 }, report),
    zeroError,
  );
});

test("a nonzero candidate with leading zeros earns full credit", () => {
  const snapshot = buildOfflinePlan(selection);
  const report = passedReport(selection.candidateSha, snapshot.planSha256);
  const result = verifyOfflineReport(snapshot, report);
  assert.equal(result.offlinePassed, true);
  assert.equal(result.expected, 1);
  assert.equal(result.executed, 1);
  assert.equal(result.passed, 1);
  assert.deepEqual(result.issues, []);
});

test("a different report candidate earns no credit even with the correct plan digest", () => {
  const snapshot = buildOfflinePlan(selection);
  for (const candidateSha of ["b".repeat(40), zero]) {
    const report = passedReport(candidateSha, snapshot.planSha256);
    const result = verifyOfflineReport(snapshot, report);
    assert.equal(result.offlinePassed, false);
    assert.equal(result.expected, 1);
    assert.equal(result.executed, 0);
    assert.equal(result.passed, 0);
    assert.deepEqual(result.missing.files, [file]);
    assert.deepEqual(result.missing.tests, selection.tests);
    assert.deepEqual(result.issues, [
      "candidate_mismatch",
      "missing_file",
      "missing_test",
    ]);
  }
});
