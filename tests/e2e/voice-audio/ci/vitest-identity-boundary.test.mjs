import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import { buildOfflinePlan, verifyOfflineReport } from "./discovery.mjs";
import { verifyOfflineReceipt } from "./offline-receipt.mjs";

const candidateSha = "ab".repeat(20);
const versions = { node: "v22.23.2", vitest: "4.1.4", python: "3.12.3" };
const file = "tests/e2e/voice-audio/ci/x.test.ts";
const one = { file, testId: "A", namePath: ["one"] };
const two = { ...one, namePath: ["two"] };
const passed = (row) => ({ ...row, status: "passed" });

function checkResults(collectedTests, tests, { count, issues, missing = [] }) {
  const files = [...new Set(collectedTests.map((row) => row.file))];
  const selection = {
    candidateSha,
    files,
    tests: collectedTests,
    missingModules: [],
  };
  const snapshot = buildOfflinePlan(selection);
  const { planSha256 } = snapshot;
  const report = {
    candidateSha,
    planSha256,
    status: "passed",
    files: files.map((file) => passed({ file })),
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
    trackedFiles: files,
    collectedTests,
    missingModules: [],
    planSha256,
    collectionVersions: versions,
    executionVersions: versions,
    artifact: artifactRef(digestBytes(bytes)),
  };
  const result = verifyOfflineReport(snapshot, report);
  const receipt = verifyOfflineReceipt(control, bytes);
  assert.deepEqual(result, {
    offlinePassed: issues.length === 0,
    expected: collectedTests.length,
    executed: count,
    passed: count,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    missing: { modules: [], files: [], tests: missing },
    issues,
  });
  assert.deepEqual(receipt, {
    ...result,
    notFound: missing.length,
    observed: { files: report.files, tests },
  });
}

test("collection rejects a renamed Vitest task in the same file", () => {
  assert.throws(
    () =>
      buildOfflinePlan({
        candidateSha,
        files: [file],
        tests: [one, two],
        missingModules: [],
      }),
    { code: "duplicate_identity", path: "tests.testId" },
  );
});

function duplicateIssues(status) {
  return status === "passed"
    ? ["duplicate_test", "unexpected_test"]
    : ["duplicate_test", "test_not_passed", "unexpected_test"];
}

for (const status of ["skipped", "todo", "passed", "failed"]) {
  test(`a renamed ${status} Vitest duplicate voids the match in either order`, () => {
    const rows = [passed(one), { ...two, status }];
    for (const order of [rows, rows.toReversed()]) {
      checkResults([one], order, { count: 0, issues: duplicateIssues(status) });
    }
  });
}

test("a third occurrence cannot restore credit or hide a non-passing match", () => {
  const rows = [passed(two), passed({ ...one, namePath: ["three"] })];
  for (const status of ["passed", "failed", "skipped", "todo"]) {
    checkResults([one], [...rows, { ...one, status }], {
      count: 0,
      issues: duplicateIssues(status),
    });
  }
});

test("a native ID cannot replace the full suite and leaf path", () => {
  const nested = { ...one, namePath: ["suite", "one"] };
  for (const namePath of [["one"], ["suite one"], ["suite", "two"]]) {
    checkResults([nested], [passed({ ...one, namePath })], {
      count: 0,
      issues: ["missing_test", "unexpected_test"],
      missing: [nested],
    });
  }
});

test("same titles with different IDs and the same ID in another file score independently", () => {
  const otherId = { ...one, testId: "B" };
  const otherFile = { ...one, file: "tests/e2e/voice-audio/ci/y.test.ts" };
  const collected = [one, otherId, otherFile];
  const rows = [passed(otherFile), passed(otherId), passed(one)];
  checkResults(collected, rows, { count: 3, issues: [] });
  checkResults(collected, [...rows, passed(two)], {
    count: 2,
    issues: ["duplicate_test", "unexpected_test"],
  });
});
