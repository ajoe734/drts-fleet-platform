import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import {
  buildOfflinePlan,
  discoverOfflineFiles,
  verifyOfflineReport,
} from "./discovery.mjs";
import {
  encodeOfflineReceipt,
  verifyOfflineReceipt,
} from "./offline-receipt.mjs";
import {
  collectNodeTestIdentities,
  collectPythonTestIdentities,
  collectVitestTestIdentities,
  mapNodeTestResults,
  mapPythonTestResults,
  mapVitestTestResults,
} from "./offline-results.mjs";

const root = "tests/e2e/voice-audio/ci";
const nodeFile = `${root}/todo-node.test.mjs`;
const vitestFile = `${root}/todo-vitest.test.ts`;
const pythonFile = `${root}/test_todo_python.py`;
const cwd = "/checkout";
const candidateSha = "a".repeat(40);
const otherSha = "b".repeat(40);
const versions = { node: "v22.23.2", vitest: "4.1.4", python: "3.12.3" };
const pin = (bytes) => artifactRef(digestBytes(bytes));

function nodeEvents(entries, file = nodeFile) {
  const fullFile = `${cwd}/${file}`;
  const events = [];
  for (const { name, type = "test:pass", extra = {} } of entries) {
    const data = { file: fullFile, name, nesting: 0 };
    events.push(
      { type: "test:enqueue", data: { ...data, type: "test" } },
      { type: "test:start", data },
      { type, data: { ...data, ...extra, details: { type: "test" } } },
    );
  }
  events.push({
    type: "test:summary",
    data: { file: fullFile, success: true },
  });
  return events;
}

function vitestModule(tests, { file = vitestFile, state = "passed" } = {}) {
  return {
    type: "module",
    relativeModuleId: file,
    state: () => state,
    children: {
      allTests: () =>
        tests.map((row) => ({
          type: "test",
          name: row.name,
          parent: { type: "suite", name: row.suite ?? "suite" },
          id: row.id,
          options: row.options ?? {},
          result: () => ({ state: row.state }),
        })),
    },
  };
}

function verifyPair({
  trackedFiles,
  collectedTests,
  missingModules = [],
  reportFiles,
  reportTests,
  reportCandidateSha = candidateSha,
  reportPlanSha256,
  reportStatus = "passed",
}) {
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles(trackedFiles),
    tests: collectedTests,
    missingModules,
  });
  const report = {
    candidateSha: reportCandidateSha,
    planSha256: reportPlanSha256 ?? snapshot.planSha256,
    status: reportStatus,
    files: reportFiles,
    tests: reportTests,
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
    trackedFiles,
    collectedTests,
    missingModules,
    planSha256: snapshot.planSha256,
    collectionVersions: { ...versions },
    executionVersions: { ...versions },
    artifact: pin(bytes),
  };
  return {
    report,
    result: verifyOfflineReport(snapshot, report),
    receipt: verifyOfflineReceipt(control, bytes),
  };
}

test("single normalized todo case reports todo=1 without executed, passed or skipped credit", () => {
  const identity = { file: nodeFile, namePath: ["deferred"] };
  const reportFiles = [{ file: nodeFile, status: "passed" }];
  const reportTests = [{ ...identity, status: "todo" }];
  const { result, receipt } = verifyPair({
    trackedFiles: [nodeFile],
    collectedTests: [identity],
    reportFiles,
    reportTests,
  });
  assert.deepEqual(result, {
    offlinePassed: false,
    expected: 1,
    executed: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 1,
    cancelled: 0,
    missing: { modules: [], files: [], tests: [] },
    issues: ["test_not_passed"],
  });
  assert.deepEqual(receipt, {
    ...result,
    notFound: 0,
    observed: { files: reportFiles, tests: reportTests },
  });
});

test("Node todo, Vitest todo and Python expectedFailures map consistently through report and receipt", () => {
  const nodeCollected = collectNodeTestIdentities(
    [{ file: `${cwd}/${nodeFile}`, children: [{ type: "test", name: "n" }] }],
    [nodeFile],
    { cwd },
  );
  const vitestCollected = collectVitestTestIdentities([
    vitestModule([{ name: "v", id: "1092417162_0_0", state: "pending" }], {
      state: "pending",
    }),
  ]);
  const pythonId = "pkg.sample.Case.test_todo";
  const pythonCollected = collectPythonTestIdentities(pythonFile, [pythonId]);

  const cases = [
    {
      label: "node test:pass with empty todo reason",
      file: nodeFile,
      collected: nodeCollected,
      mapped: mapNodeTestResults(
        nodeEvents([{ name: "n", type: "test:pass", extra: { todo: "" } }]),
        [nodeFile],
        { cwd },
      ),
    },
    {
      label: "node test:fail with todo reason",
      file: nodeFile,
      collected: nodeCollected,
      mapped: mapNodeTestResults(
        nodeEvents([
          { name: "n", type: "test:fail", extra: { todo: "deferred" } },
        ]),
        [nodeFile],
        { cwd },
      ),
    },
    {
      label: "vitest mode=todo with passing module state",
      file: vitestFile,
      collected: vitestCollected,
      mapped: mapVitestTestResults([
        vitestModule(
          [
            {
              name: "v",
              id: "1092417162_0_0",
              options: { mode: "todo" },
              state: "skipped",
            },
          ],
          { state: "passed" },
        ),
      ]),
    },
    {
      label: "vitest mode=todo with skipped module state",
      file: vitestFile,
      collected: vitestCollected,
      mapped: mapVitestTestResults([
        vitestModule(
          [
            {
              name: "v",
              id: "1092417162_0_0",
              options: { mode: "todo" },
              state: "skipped",
            },
          ],
          { state: "skipped" },
        ),
      ]),
    },
    {
      label: "python expectedFailures",
      file: pythonFile,
      collected: pythonCollected,
      mapped: mapPythonTestResults(
        pythonFile,
        [pythonId],
        { expectedFailures: [pythonId] },
        "completed",
      ),
    },
  ];

  for (const { label, file, collected, mapped } of cases) {
    assert.deepEqual(mapped.files, [{ file, status: "failed" }], label);
    assert.deepEqual(
      mapped.tests,
      [{ ...collected[0], status: "todo" }],
      label,
    );
    const { result, receipt } = verifyPair({
      trackedFiles: [file],
      collectedTests: collected,
      reportFiles: mapped.files,
      reportTests: mapped.tests,
    });
    assert.deepEqual(
      result,
      {
        offlinePassed: false,
        expected: 1,
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        todo: 1,
        cancelled: 0,
        missing: { modules: [], files: [], tests: [] },
        issues: ["file_not_passed", "test_not_passed"],
      },
      label,
    );
    assert.deepEqual(
      receipt,
      {
        ...result,
        notFound: 0,
        observed: { files: mapped.files, tests: mapped.tests },
      },
      label,
    );
  }
});

test("combined three-runner todo receipt via encodeOfflineReceipt counts todo=3 and preserves identities", () => {
  const nodeCollected = collectNodeTestIdentities(
    [{ file: `${cwd}/${nodeFile}`, children: [{ type: "test", name: "n" }] }],
    [nodeFile],
    { cwd },
  );
  const vitestExecMod = vitestModule([
    {
      name: "v",
      id: "1092417162_0_0",
      options: { mode: "todo" },
      state: "skipped",
    },
  ]);
  const vitestCollected = collectVitestTestIdentities([vitestExecMod]);
  const pythonId = "pkg.sample.Case.test_todo";
  const pythonCollected = collectPythonTestIdentities(pythonFile, [pythonId]);
  const trackedFiles = [nodeFile, vitestFile, pythonFile];
  const collectedTests = [
    ...nodeCollected,
    ...vitestCollected,
    ...pythonCollected,
  ];
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles(trackedFiles),
    tests: collectedTests,
    missingModules: [],
  });
  const bytes = encodeOfflineReceipt(
    {
      candidateSha,
      checkoutSha: candidateSha,
      workerSha: candidateSha,
      apiSha: candidateSha,
      schemaSha: candidateSha,
      planSha256: snapshot.planSha256,
      versions: { ...versions },
      status: "passed",
    },
    {
      node: {
        events: nodeEvents([{ name: "n", extra: { todo: "" } }]),
        files: [nodeFile],
        options: { cwd },
      },
      vitest: { modules: [vitestExecMod] },
      python: [
        {
          file: pythonFile,
          testIds: [pythonId],
          outcome: { expectedFailures: [pythonId] },
          processOutcome: "completed",
        },
      ],
    },
  );
  const decoded = JSON.parse(Buffer.from(bytes).toString("utf8"));
  const result = verifyOfflineReport(snapshot, decoded.report);
  const receipt = verifyOfflineReceipt(
    {
      candidateSha,
      checkoutSha: candidateSha,
      workerSha: candidateSha,
      apiSha: candidateSha,
      schemaSha: candidateSha,
      trackedFiles,
      collectedTests,
      missingModules: [],
      planSha256: snapshot.planSha256,
      collectionVersions: { ...versions },
      executionVersions: { ...versions },
      artifact: pin(bytes),
    },
    bytes,
  );
  assert.deepEqual(result, {
    offlinePassed: false,
    expected: 3,
    executed: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 3,
    cancelled: 0,
    missing: { modules: [], files: [], tests: [] },
    issues: ["file_not_passed", "test_not_passed"],
  });
  assert.deepEqual(receipt, {
    ...result,
    notFound: 0,
    observed: { files: decoded.report.files, tests: decoded.report.tests },
  });
  assert.deepEqual(
    receipt.observed.tests.map((row) => row.status),
    ["todo", "todo", "todo"],
  );
  assert.equal(receipt.observed.tests[1].testId, "1092417162_0_0");
  assert.deepEqual(receipt.observed.tests[2].namePath, [pythonId]);
});

test("mixed results across all three runners reconcile denominators, buckets, observed rows and missing diagnostics", () => {
  const nodeCollected = collectNodeTestIdentities(
    [
      {
        file: `${cwd}/${nodeFile}`,
        children: [
          { type: "test", name: "pass" },
          { type: "test", name: "skip" },
          { type: "test", name: "todo" },
        ],
      },
    ],
    [nodeFile],
    { cwd },
  );
  const vitestExecMod = vitestModule([
    { name: "same", id: "1092417162_0_0", state: "passed" },
    {
      name: "same",
      id: "1092417162_0_1",
      options: { mode: "todo" },
      state: "skipped",
    },
    { name: "pending", id: "1092417162_0_2", state: "pending" },
  ]);
  const vitestCollected = collectVitestTestIdentities([vitestExecMod]);
  const pythonIds = [
    "pkg.sample.Case.test_fail",
    "pkg.sample.Case.test_todo",
    "pkg.sample.Case.test_missing",
  ];
  const pythonCollected = collectPythonTestIdentities(pythonFile, pythonIds);
  const trackedFiles = [nodeFile, vitestFile, pythonFile];
  const collectedTests = [
    ...nodeCollected,
    ...vitestCollected,
    ...pythonCollected,
  ];
  const missingModules = ["SCENARIO"];
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles(trackedFiles),
    tests: collectedTests,
    missingModules,
  });
  const bytes = encodeOfflineReceipt(
    {
      candidateSha,
      checkoutSha: candidateSha,
      workerSha: candidateSha,
      apiSha: candidateSha,
      schemaSha: candidateSha,
      planSha256: snapshot.planSha256,
      versions: { ...versions },
      status: "passed",
    },
    {
      node: {
        events: nodeEvents([
          { name: "pass" },
          { name: "skip", extra: { skip: "" } },
          { name: "todo", extra: { todo: "" } },
        ]),
        files: [nodeFile],
        options: { cwd },
      },
      vitest: { modules: [vitestExecMod] },
      python: [
        {
          file: pythonFile,
          testIds: pythonIds,
          outcome: {
            failures: [pythonIds[0]],
            expectedFailures: [pythonIds[1]],
          },
          processOutcome: "completed",
        },
      ],
    },
  );
  const decoded = JSON.parse(Buffer.from(bytes).toString("utf8"));
  const result = verifyOfflineReport(snapshot, decoded.report);
  const receipt = verifyOfflineReceipt(
    {
      candidateSha,
      checkoutSha: candidateSha,
      workerSha: candidateSha,
      apiSha: candidateSha,
      schemaSha: candidateSha,
      trackedFiles,
      collectedTests,
      missingModules,
      planSha256: snapshot.planSha256,
      collectionVersions: { ...versions },
      executionVersions: { ...versions },
      artifact: pin(bytes),
    },
    bytes,
  );
  assert.deepEqual(result, {
    offlinePassed: false,
    expected: 9,
    executed: 3,
    passed: 2,
    failed: 1,
    skipped: 1,
    todo: 3,
    cancelled: 1,
    missing: {
      modules: ["SCENARIO"],
      files: [],
      tests: [pythonCollected[2]],
    },
    issues: ["file_not_passed", "missing_test", "test_not_passed"],
  });
  assert.deepEqual(receipt, {
    ...result,
    notFound: 1,
    observed: { files: decoded.report.files, tests: decoded.report.tests },
  });
  assert.equal(receipt.observed.tests.length, 8);
  assert.deepEqual(
    receipt.observed.tests.map((row) => row.status),
    [
      "passed",
      "skipped",
      "todo",
      "passed",
      "todo",
      "cancelled",
      "failed",
      "todo",
    ],
  );
  assert.equal(receipt.observed.tests[4].testId, "1092417162_0_1");
});

test("unknown statuses stay rejected and never fold into todo, skipped, executed or passed", () => {
  const rows = [
    { file: nodeFile, namePath: ["passed"] },
    { file: nodeFile, namePath: ["todo"] },
    { file: nodeFile, namePath: ["other"] },
  ];
  const reportFiles = [{ file: nodeFile, status: "passed" }];
  for (const unknownStatus of [
    "TODO",
    "skip",
    "expected_failure",
    "not_run",
    "unknown",
  ]) {
    const reportTests = [
      { ...rows[0], status: "passed" },
      { ...rows[1], status: "todo" },
      { ...rows[2], status: unknownStatus },
    ];
    const { result, receipt } = verifyPair({
      trackedFiles: [nodeFile],
      collectedTests: rows,
      reportFiles,
      reportTests,
    });
    assert.deepEqual(
      result,
      {
        offlinePassed: false,
        expected: 3,
        executed: 1,
        passed: 1,
        failed: 0,
        skipped: 0,
        todo: 1,
        cancelled: 0,
        missing: { modules: [], files: [], tests: [] },
        issues: ["test_not_passed"],
      },
      unknownStatus,
    );
    assert.deepEqual(
      receipt,
      {
        ...result,
        notFound: 0,
        observed: { files: reportFiles, tests: reportTests },
      },
      unknownStatus,
    );
  }
});

test("exact duplicates involving todo earn zero credit across all runners while preserving siblings", () => {
  const runners = [
    {
      file: nodeFile,
      primary: { file: nodeFile, namePath: ["a"] },
      sibling: { file: nodeFile, namePath: ["b"] },
    },
    {
      file: vitestFile,
      primary: { file: vitestFile, testId: "A", namePath: ["a"] },
      sibling: { file: vitestFile, testId: "B", namePath: ["b"] },
    },
    {
      file: pythonFile,
      primary: { file: pythonFile, namePath: ["pkg.Case.test_a"] },
      sibling: { file: pythonFile, namePath: ["pkg.Case.test_b"] },
    },
  ];
  for (const { file, primary, sibling } of runners) {
    const reportFiles = [{ file, status: "passed" }];
    for (const statuses of [
      ["todo", "todo"],
      ["passed", "todo"],
      ["todo", "passed"],
    ]) {
      const reportTests = statuses.map((status) => ({ ...primary, status }));
      const solo = verifyPair({
        trackedFiles: [file],
        collectedTests: [primary],
        reportFiles,
        reportTests,
      });
      assert.deepEqual(solo.result, {
        offlinePassed: false,
        expected: 1,
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        todo: 0,
        cancelled: 0,
        missing: { modules: [], files: [], tests: [] },
        issues: ["duplicate_test", "test_not_passed"],
      });
      assert.deepEqual(solo.receipt, {
        ...solo.result,
        notFound: 0,
        observed: { files: reportFiles, tests: reportTests },
      });
      assert.equal(solo.receipt.observed.tests.length, 2);

      const withSibling = verifyPair({
        trackedFiles: [file],
        collectedTests: [primary, sibling],
        reportFiles,
        reportTests: [...reportTests, { ...sibling, status: "todo" }],
      });
      assert.deepEqual(withSibling.result, {
        offlinePassed: false,
        expected: 2,
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        todo: 1,
        cancelled: 0,
        missing: { modules: [], files: [], tests: [] },
        issues: ["duplicate_test", "test_not_passed"],
      });
      assert.equal(withSibling.receipt.notFound, 0);
      assert.equal(withSibling.receipt.observed.tests.length, 3);
    }
  }
});

test("renamed Vitest duplicates involving todo earn zero credit in any order while preserving siblings", () => {
  const one = { file: vitestFile, testId: "A", namePath: ["one"] };
  const two = { ...one, namePath: ["two"] };
  const three = { ...one, namePath: ["three"] };
  const sibling = { file: vitestFile, testId: "B", namePath: ["sibling"] };
  const reportFiles = [{ file: vitestFile, status: "passed" }];

  const cases = [
    [
      { ...one, status: "todo" },
      { ...two, status: "passed" },
    ],
    [
      { ...two, status: "passed" },
      { ...one, status: "todo" },
    ],
    [
      { ...one, status: "passed" },
      { ...two, status: "todo" },
    ],
    [
      { ...two, status: "todo" },
      { ...one, status: "passed" },
    ],
    [
      { ...one, status: "todo" },
      { ...two, status: "todo" },
    ],
    [
      { ...two, status: "passed" },
      { ...three, status: "passed" },
      { ...one, status: "todo" },
    ],
  ];
  for (const reportTests of cases) {
    const solo = verifyPair({
      trackedFiles: [vitestFile],
      collectedTests: [one],
      reportFiles,
      reportTests,
    });
    assert.deepEqual(solo.result, {
      offlinePassed: false,
      expected: 1,
      executed: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      todo: 0,
      cancelled: 0,
      missing: { modules: [], files: [], tests: [] },
      issues: ["duplicate_test", "test_not_passed", "unexpected_test"],
    });
    assert.deepEqual(solo.receipt, {
      ...solo.result,
      notFound: 0,
      observed: { files: reportFiles, tests: reportTests },
    });

    const withSibling = verifyPair({
      trackedFiles: [vitestFile],
      collectedTests: [one, sibling],
      reportFiles,
      reportTests: [...reportTests, { ...sibling, status: "passed" }],
    });
    assert.deepEqual(withSibling.result, {
      offlinePassed: false,
      expected: 2,
      executed: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      todo: 0,
      cancelled: 0,
      missing: { modules: [], files: [], tests: [] },
      issues: ["duplicate_test", "test_not_passed", "unexpected_test"],
    });
    assert.equal(withSibling.receipt.notFound, 0);
    assert.equal(
      withSibling.receipt.observed.tests.length,
      reportTests.length + 1,
    );
  }
});

test("wrong candidateSha and wrong planSha256 earn zero credit in all buckets including todo", () => {
  const trackedFiles = [nodeFile, vitestFile, pythonFile];
  const collectedTests = [
    { file: nodeFile, namePath: ["n"] },
    { file: vitestFile, testId: "A", namePath: ["v"] },
    { file: pythonFile, namePath: ["pkg.Case.test_p"] },
  ];
  const sortedFiles = discoverOfflineFiles(trackedFiles);
  const reportFiles = sortedFiles.map((file) => ({ file, status: "passed" }));
  const reportTests = [
    { ...collectedTests[0], status: "todo" },
    { ...collectedTests[1], status: "todo" },
    { ...collectedTests[2], status: "passed" },
  ];
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: sortedFiles,
    tests: collectedTests,
    missingModules: [],
  });
  for (const [label, override, expectedIssues] of [
    [
      "wrong candidateSha",
      { reportCandidateSha: otherSha },
      ["candidate_mismatch", "missing_file", "missing_test"],
    ],
    [
      "wrong planSha256",
      { reportPlanSha256: "f".repeat(64) },
      ["missing_file", "missing_test", "plan_mismatch"],
    ],
  ]) {
    const { result, receipt } = verifyPair({
      trackedFiles,
      collectedTests,
      reportFiles,
      reportTests,
      ...override,
    });
    assert.deepEqual(
      result,
      {
        offlinePassed: false,
        expected: 3,
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        todo: 0,
        cancelled: 0,
        missing: {
          modules: [],
          files: sortedFiles,
          tests: snapshot.plan.tests,
        },
        issues: expectedIssues,
      },
      label,
    );
    assert.deepEqual(
      receipt,
      {
        ...result,
        notFound: 3,
        observed: { files: reportFiles, tests: reportTests },
      },
      label,
    );
  }
});
