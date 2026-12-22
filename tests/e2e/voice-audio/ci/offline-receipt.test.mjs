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
  collectNodeTestIdentities,
  collectPythonTestIdentities,
  collectVitestTestIdentities,
} from "./offline-results.mjs";
import {
  encodeOfflineReceipt,
  verifyOfflineReceipt,
} from "./offline-receipt.mjs";

const root = "tests/e2e/voice-audio";
const nodeFile = root + "/ci/sample.test.mjs";
const vitestFile = root + "/provider/sample.test.ts";
const pythonFile = root + "/sip-ua-spike/test_sample.py";
const cwd = "/checkout";
const candidateSha = "a".repeat(40);
const otherSha = "b".repeat(40);
const versions = { node: "v22.23.2", vitest: "4.1.4", python: "3.12.3" };
const pythonIds = [
  "pkg.sample.Call.test_end.",
  "pkg.sample.Call.test_rate 1..5",
];

// Only the native runner boundaries are fixtures. Collection has its own
// objects and never sees execution status or the resulting serialized report.
function vitestModule(states) {
  return {
    type: "module",
    relativeModuleId: vitestFile,
    state: () => (states.includes("failed") ? "failed" : "passed"),
    children: {
      allTests: () =>
        states.map((state, index) => ({
          type: "test",
          name: "same title",
          parent: { type: "suite", name: "suite" },
          id: "1092417162_0_" + index,
          options: {},
          result: () => ({ state }),
        })),
    },
  };
}

function collect() {
  const trackedFiles = [
    nodeFile,
    vitestFile,
    pythonFile,
    root + "/api-db/fixture.hosted.test.ts",
  ];
  const collectedTests = [
    ...collectNodeTestIdentities(
      [
        {
          file: cwd + "/" + nodeFile,
          children: [{ type: "test", name: "check" }],
        },
      ],
      [nodeFile],
      { cwd },
    ),
    ...collectVitestTestIdentities([vitestModule(["pending", "pending"])]),
    ...collectPythonTestIdentities(pythonFile, pythonIds),
  ];
  const missingModules = ["SCENARIO"];
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles(trackedFiles),
    tests: collectedTests,
    missingModules,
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
  };
  return { snapshot, control };
}

function execute() {
  const data = { file: cwd + "/" + nodeFile, name: "check", nesting: 0 };
  return {
    node: {
      files: [nodeFile],
      options: { cwd },
      events: [
        { type: "test:enqueue", data: { ...data, type: "test" } },
        { type: "test:start", data },
        { type: "test:pass", data: { ...data, details: { type: "test" } } },
        { type: "test:summary", data: { file: data.file, success: true } },
      ],
    },
    vitest: { modules: [vitestModule(["passed", "passed"])] },
    python: [
      {
        file: pythonFile,
        testIds: pythonIds,
        outcome: {
          successes: [
            "pkg.sample.Call.test_end.",
            "pkg.sample.Call.test_rate 1..5",
          ],
        },
        processOutcome: "completed",
      },
    ],
  };
}

const pin = (bytes) => artifactRef(digestBytes(bytes));

function capture(change = () => {}) {
  const { control, snapshot } = collect();
  const metadata = {
    candidateSha,
    checkoutSha: candidateSha,
    workerSha: candidateSha,
    apiSha: candidateSha,
    schemaSha: candidateSha,
    planSha256: snapshot.planSha256,
    versions: { ...versions },
    status: "passed",
  };
  const runners = execute();
  change(runners, metadata);
  const bytes = encodeOfflineReceipt(metadata, runners);
  control.executionVersions = { ...versions };
  control.artifact = pin(bytes);
  return { control, bytes, snapshot };
}

function verify(change) {
  const { control, bytes } = capture(change);
  return verifyOfflineReceipt(control, bytes);
}

test("accepts the three mapped runners and preserves native identities and missing modules", () => {
  const { control, bytes } = capture();
  const result = verifyOfflineReceipt(control, new Uint8Array(bytes));
  assert.equal(result.offlinePassed, true);
  assert.equal(result.expected, 5);
  assert.equal(result.executed, 5);
  assert.equal(result.passed, 5);
  assert.equal(result.todo, 0);
  assert.equal(result.notFound, 0);
  assert.deepEqual(result.missing, {
    modules: ["SCENARIO"],
    tests: [],
    files: [],
  });
  assert.deepEqual(
    result.observed.tests,
    control.collectedTests.map((row) => ({ ...row, status: "passed" })),
  );
  assert.deepEqual(
    result.observed.tests.slice(1, 3).map((row) => row.testId),
    ["1092417162_0_0", "1092417162_0_1"],
  );
  assert.deepEqual(
    result.observed.tests.slice(3).map((row) => row.namePath),
    [["pkg.sample.Call.test_end."], ["pkg.sample.Call.test_rate 1..5"]],
  );
});

test("a green report alone cannot attest checkout or the original bytes", () => {
  const { snapshot, control, bytes } = capture();
  const replaced = Buffer.concat([bytes, Buffer.from(" ")]);
  for (const artifact of [bytes, replaced]) {
    assert.equal(
      verifyOfflineReport(snapshot, JSON.parse(artifact).report).offlinePassed,
      true,
    );
  }
  assert.throws(
    () => verifyOfflineReceipt({ ...control, checkoutSha: otherSha }, bytes),
    /candidate_mismatch/,
  );
  assert.throws(
    () => verifyOfflineReceipt(control, replaced),
    /artifact_digest_mismatch/,
  );
  assert.throws(
    () =>
      verify((_, meta) => {
        meta.checkoutSha = otherSha;
      }),
    /checkout_mismatch/,
  );
});

test("requires independent evidence even when the artifact declares matching fields", () => {
  const { control, bytes } = capture();
  for (const key of Object.keys(control)) {
    const partial = { ...control };
    delete partial[key];
    assert.throws(
      () => verifyOfflineReceipt(partial, bytes),
      { name: "EvidenceError" },
      key,
    );
  }
  assert.throws(() => verifyOfflineReceipt(control), /expected_bytes/);
  assert.throws(
    () => verifyOfflineReceipt(control, bytes.toString()),
    /expected_bytes/,
  );
  const zero = "0".repeat(40);
  assert.throws(
    () =>
      verifyOfflineReceipt(
        { ...control, candidateSha: zero, checkoutSha: zero },
        bytes,
      ),
    /candidate_mismatch/,
  );
  assert.throws(
    () =>
      verifyOfflineReceipt(
        {
          ...control,
          artifact: { ...control.artifact, uri: pin(Buffer.alloc(0)).uri },
        },
        bytes,
      ),
    /invalid_controlled_reference/,
  );
});

test("rejects malformed, duplicate-key or noncanonical artifacts even with matching content pins", () => {
  const { control, bytes } = capture();
  const duplicate = Buffer.from(
    '{"checkoutSha":"' + otherSha + '",' + bytes.toString().slice(1),
  );
  for (const artifact of [Buffer.from("{"), duplicate, bytes.subarray(0, -1)]) {
    assert.throws(
      () =>
        verifyOfflineReceipt({ ...control, artifact: pin(artifact) }, artifact),
      /invalid_manifest_json|noncanonical_manifest_file/,
    );
  }
});

test("each locked runner version must match measurement and receipt independently", () => {
  for (const runner of Object.keys(versions)) {
    const { control, bytes } = capture();
    for (const source of ["collectionVersions", "executionVersions"]) {
      const changed = {
        ...control,
        [source]: { ...versions, [runner]: "other" },
      };
      assert.throws(
        () => verifyOfflineReceipt(changed, bytes),
        /version_mismatch/,
      );
      changed[source][runner] = " ";
      assert.throws(
        () => verifyOfflineReceipt(changed, bytes),
        /missing_version/,
      );
    }
    assert.throws(
      () =>
        verify((_, meta) => {
          meta.versions[runner] = "other";
        }),
      /version_mismatch/,
    );
    assert.throws(
      () =>
        verify((_, meta) => {
          delete meta.versions[runner];
        }),
      /missing_version/,
    );
  }
});

test("rebuilds the original selection against the saved plan digest and tracked tree", () => {
  const { control, bytes } = capture();
  const extra = root + "/ci/uncollected.test.mjs";
  assert.throws(
    () =>
      verifyOfflineReceipt(
        { ...control, trackedFiles: [...control.trackedFiles, extra] },
        bytes,
      ),
    /file_set_mismatch/,
  );
  assert.throws(
    () => verifyOfflineReceipt({ ...control, missingModules: [] }, bytes),
    /digest_mismatch/,
  );
  assert.throws(
    () =>
      verifyOfflineReceipt(
        { ...control, collectedTests: control.collectedTests.slice(0, -1) },
        bytes,
      ),
    /digest_mismatch/,
  );
  assert.throws(
    () =>
      verifyOfflineReceipt({ ...control, planSha256: "0".repeat(64) }, bytes),
    /digest_mismatch/,
  );
});

test("a different report candidate or plan gets no credit even under a fresh artifact pin", () => {
  for (const [key, value, issue] of [
    ["candidateSha", otherSha, "candidate_mismatch"],
    ["planSha256", "f".repeat(64), "plan_mismatch"],
  ]) {
    const result = verify((_, meta) => {
      meta[key] = value;
    });
    assert.equal(result.offlinePassed, false);
    assert.ok(result.issues.includes(issue));
    assert.equal(result.expected, 5);
    assert.equal(result.notFound, 5);
    assert.equal(result.passed, 0);
  }
});

test("separates missing, skipped, failed and passed cases without shrinking the denominator", () => {
  const result = verify(({ node, vitest, python }) => {
    node.events[2].data.skip = "";
    vitest.modules = [vitestModule(["passed", "failed"])];
    python[0].outcome.successes.pop();
  });
  assert.equal(result.offlinePassed, false);
  assert.equal(result.expected, 5);
  assert.equal(result.executed, 3);
  assert.equal(result.passed, 2);
  assert.equal(result.failed, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.todo, 0);
  assert.equal(result.notFound, 1);
  assert.deepEqual(result.missing.tests, [
    { file: pythonFile, namePath: ["pkg.sample.Call.test_rate 1..5"] },
  ]);
  assert.deepEqual(result.missing.modules, ["SCENARIO"]);
  assert.equal(
    result.observed.tests.find((row) => row.status === "failed").testId,
    "1092417162_0_1",
  );
});

test("dropped or repeated files and repeated cases remain visible to discovery", () => {
  const absent = verify((runners) => {
    runners.python = [];
  });
  assert.equal(absent.offlinePassed, false);
  assert.deepEqual(absent.missing.files, [pythonFile]);
  assert.equal(absent.notFound, 2);
  assert.equal(absent.expected, 5);

  const repeated = verify(({ vitest }) => {
    vitest.modules.push(vitest.modules[0]);
  });
  assert.equal(repeated.offlinePassed, false);
  assert.deepEqual(repeated.issues, ["duplicate_file", "duplicate_test"]);
  assert.equal(repeated.passed, 3);
  assert.equal(repeated.observed.tests.length, 7);

  const swapped = verify(({ python }) => {
    python[0].outcome.successes[1] = pythonIds[0];
  });
  assert.equal(swapped.offlinePassed, false);
  assert.deepEqual(swapped.issues, ["duplicate_test", "missing_test"]);
  assert.equal(swapped.passed, 3);
  assert.equal(swapped.notFound, 1);
});

test("skip, todo, cancellation, missing file summary or failed run alone blocks a pass", () => {
  for (const [label, change, expectedCounts] of [
    [
      "node skip",
      ({ node }) => {
        node.events[2].data.skip = "";
      },
      {
        executed: 4,
        passed: 4,
        failed: 0,
        skipped: 1,
        todo: 0,
        cancelled: 0,
      },
    ],
    [
      "node todo",
      ({ node }) => {
        node.events[2].data.todo = "";
      },
      {
        executed: 4,
        passed: 4,
        failed: 0,
        skipped: 0,
        todo: 1,
        cancelled: 0,
      },
    ],
    [
      "vitest pending",
      ({ vitest }) => {
        vitest.modules = [vitestModule(["passed", "pending"])];
      },
      {
        executed: 4,
        passed: 4,
        failed: 0,
        skipped: 0,
        todo: 0,
        cancelled: 1,
      },
    ],
    [
      "node missing file summary",
      ({ node }) => {
        node.events.pop();
      },
      {
        executed: 5,
        passed: 5,
        failed: 0,
        skipped: 0,
        todo: 0,
        cancelled: 0,
      },
    ],
    [
      "run failed",
      (_, meta) => {
        meta.status = "failed";
      },
      {
        executed: 5,
        passed: 5,
        failed: 0,
        skipped: 0,
        todo: 0,
        cancelled: 0,
      },
    ],
  ]) {
    const result = verify(change);
    assert.equal(result.offlinePassed, false, label);
    assert.equal(result.expected, 5, label);
    assert.equal(result.notFound, 0, label);
    for (const [key, value] of Object.entries(expectedCounts)) {
      assert.equal(result[key], value, `${label}.${key}`);
    }
  }
});

test("a different canonical report with the same passing cases cannot replace the stored artifact", () => {
  const { control, bytes, snapshot } = capture();
  const replacement = JSON.parse(bytes);
  replacement.report.tests.reverse();
  assert.equal(
    verifyOfflineReport(snapshot, replacement.report).offlinePassed,
    true,
  );
  assert.throws(
    () => verifyOfflineReceipt(control, manifestBytes(replacement)),
    /artifact_digest_mismatch/,
  );
});

test("Python cannot fill in a missing Node file with a matching title", () => {
  // A flat Node title "Sample.test_a" and the same Python ID both yield
  // ["Sample.test_a"]. Reject the wrong runner before losing the origin.
  assert.throws(
    () =>
      capture(({ python }) => {
        python.push({
          file: root + "/ci/another.test.mjs",
          testIds: ["Sample.test_a"],
          outcome: { successes: ["Sample.test_a"] },
          processOutcome: "completed",
        });
      }),
    /runner_file_mismatch/,
  );
});
