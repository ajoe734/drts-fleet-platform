import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import { buildOfflinePlan, verifyOfflineReport } from "./discovery.mjs";
import { verifyOfflineReceipt } from "./offline-receipt.mjs";
import { collectPythonTestIdentities } from "./offline-results.mjs";

const candidateSha = "ab".repeat(20);
const versions = { node: "v22.23.2", vitest: "4.1.4", python: "3.12.3" };
const file = "tests/e2e/voice-audio/ci/test_x.py";
const [current] = collectPythonTestIdentities(file, ["pkg.Sample.test_a"]);
const legacy = { file, namePath: ["pkg", "Sample", "test_a"] };
const selection = {
  candidateSha,
  files: [file],
  tests: [current],
  missingModules: [],
};
const snapshot = buildOfflinePlan(selection);
const passed = (row) => ({ ...row, status: "passed" });

// Pin the exact bytes for each input, including malformed and partial reports.
// Keep the file and run green so only the case rows can explain rejection.
function checks({ plan, planSha256 }, tests) {
  const report = {
    candidateSha,
    planSha256,
    status: "passed",
    files: plan.files.map((file) => ({ file, status: "passed" })),
    tests,
  };
  const bytes = manifestBytes({
    checkoutSha: candidateSha,
    workerSha: candidateSha,
    apiSha: candidateSha,
    schemaSha: candidateSha,
    versions,
    report,
  });
  const control = {
    candidateSha,
    checkoutSha: candidateSha,
    workerSha: candidateSha,
    apiSha: candidateSha,
    schemaSha: candidateSha,
    trackedFiles: plan.files,
    collectedTests: plan.tests,
    missingModules: [],
    planSha256,
    collectionVersions: versions,
    executionVersions: versions,
    artifact: artifactRef(digestBytes(bytes)),
  };
  return [
    () => verifyOfflineReport({ plan, planSha256 }, report),
    () => verifyOfflineReceipt(control, bytes),
  ];
}

// The old plan sorted the split key first. Report in the opposite order
// to check that a valid first result cannot hide a later split ID.
for (const [label, tests] of [
  ["legacy", [legacy]],
  ["mixed", [legacy, current]],
]) {
  const results = tests.toReversed().map(passed);
  test(label + " Python identities cannot enter a new or rehashed plan", () => {
    const error = {
      code: "invalid_list_size",
      path: "selection.tests[0].namePath",
    };
    assert.throws(() => buildOfflinePlan({ ...selection, tests }), error);
    // Simulate a persisted plan from before the single-ID constraint.
    const plan = { ...snapshot.plan, tests };
    const stored = { plan, planSha256: manifestSha256(plan) };
    for (const verify of checks(stored, results)) {
      assert.throws(verify, error);
    }
  });

  test(
    label + " Python results fail even with a valid plan and artifact digest",
    () => {
      for (const verify of checks(snapshot, results)) {
        assert.throws(verify, {
          code: "invalid_list_size",
          path: `report.tests[${results.length - 1}].namePath`,
        });
      }
    },
  );
}

test("a Python ID must be present and nonblank in both phases", () => {
  for (const namePath of [[], [""], [" \t "]]) {
    const row = { file, namePath };
    const error = {
      code: namePath.length ? "empty_value" : "invalid_list_size",
    };
    assert.throws(
      () => buildOfflinePlan({ ...selection, tests: [row] }),
      error,
    );
    for (const verify of checks(snapshot, [passed(row)])) {
      assert.throws(verify, error);
    }
  }
});

test("only one matching Python result earns credit", () => {
  assert.throws(
    () => buildOfflinePlan({ ...selection, tests: [current, current] }),
    { code: "duplicate_identity" },
  );
  for (const [rows, issue] of [
    [[passed(current)], null],
    [[passed(current), passed(current)], "duplicate_test"],
    [[], "missing_test"],
    [[{ ...current, status: "skipped" }], "test_not_passed"],
  ]) {
    for (const verify of checks(snapshot, rows)) {
      const result = verify();
      assert.equal(result.offlinePassed, issue === null);
      assert.equal(result.expected, 1);
      assert.equal(result.executed, issue ? 0 : 1);
      assert.equal(result.passed, issue ? 0 : 1);
      assert.equal(result.skipped, issue === "test_not_passed" ? 1 : 0);
      assert.deepEqual(result.issues, issue ? [issue] : []);
      assert.deepEqual(
        result.missing.tests,
        issue === "missing_test" ? [current] : [],
      );
    }
  }
});

test("Node and Vitest still accept nested titles alongside a single Python ID", () => {
  const node = "tests/e2e/voice-audio/ci/x.test.mjs";
  const vitest = "tests/e2e/voice-audio/ci/x.test.ts";
  const tests = [
    current,
    { file: node, namePath: ["suite", "case"] },
    { file: vitest, namePath: ["suite", "case"], testId: "1_0_0" },
    { file: vitest, namePath: ["suite", "case"], testId: "1_0_1" },
  ];
  const mixed = buildOfflinePlan({
    ...selection,
    files: [file, node, vitest],
    tests,
  });
  for (const verify of checks(mixed, tests.map(passed))) {
    const result = verify();
    assert.equal(result.offlinePassed, true);
    assert.equal(result.passed, 4);
  }
});
