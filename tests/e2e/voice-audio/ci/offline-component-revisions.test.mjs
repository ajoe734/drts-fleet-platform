import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import { buildOfflinePlan, discoverOfflineFiles } from "./discovery.mjs";
import {
  encodeOfflineReceipt,
  verifyOfflineReceipt,
} from "./offline-receipt.mjs";
import {
  collectNodeTestIdentities,
  collectPythonTestIdentities,
  collectVitestTestIdentities,
} from "./offline-results.mjs";

const root = "tests/e2e/voice-audio";
const nodeFile = root + "/ci/sample.test.mjs";
const vitestFile = root + "/provider/sample.test.ts";
const pythonFile = root + "/sip-ua-spike/test_sample.py";
const cwd = "/checkout";
const candidateSha = "a".repeat(40);
const otherSha = "b".repeat(40);
const thirdSha = "c".repeat(40);
const leadingZeroSha = "0".repeat(39) + "a";
const zeroSha = "0".repeat(40);
const componentFields = ["workerSha", "apiSha", "schemaSha"];
const versions = { node: "v22.23.2", vitest: "4.1.4", python: "3.12.3" };
const pythonIds = [
  "pkg.sample.Call.test_end.",
  "pkg.sample.Call.test_rate 1..5",
];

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

function collect(sha = candidateSha) {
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
    candidateSha: sha,
    files: discoverOfflineFiles(trackedFiles),
    tests: collectedTests,
    missingModules,
  });
  const control = {
    candidateSha: sha,
    checkoutSha: sha,
    workerSha: sha,
    apiSha: sha,
    schemaSha: sha,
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
        outcome: { successes: [...pythonIds] },
        processOutcome: "completed",
      },
    ],
  };
}

const pin = (bytes) => artifactRef(digestBytes(bytes));

function capture({ sha = candidateSha, change = () => {} } = {}) {
  const { control, snapshot } = collect(sha);
  const metadata = {
    candidateSha: sha,
    checkoutSha: sha,
    workerSha: sha,
    apiSha: sha,
    schemaSha: sha,
    planSha256: snapshot.planSha256,
    versions: { ...versions },
    status: "passed",
  };
  const runners = execute();
  change(runners, metadata);
  const bytes = encodeOfflineReceipt(metadata, runners);
  control.executionVersions = { ...versions };
  control.artifact = pin(bytes);
  return { control, bytes, metadata, snapshot };
}

function handCraftReceipt(baseBytes, mutate) {
  const parsed = JSON.parse(baseBytes.toString("utf8"));
  mutate(parsed);
  return manifestBytes(parsed);
}

test("same-candidate full component provenance passes and binds all three SHAs into bytes and digest", () => {
  for (const sha of [candidateSha, leadingZeroSha]) {
    const { control, bytes } = capture({ sha });
    const parsed = JSON.parse(bytes.toString("utf8"));
    assert.equal(parsed.workerSha, sha);
    assert.equal(parsed.apiSha, sha);
    assert.equal(parsed.schemaSha, sha);
    assert.equal(control.artifact.sha256, digestBytes(bytes));

    const result = verifyOfflineReceipt(control, new Uint8Array(bytes));
    assert.equal(result.offlinePassed, true);
    assert.equal(result.expected, 5);
    assert.equal(result.executed, 5);
    assert.equal(result.passed, 5);
    assert.equal(result.notFound, 0);
    assert.deepEqual(result.missing, {
      modules: ["SCENARIO"],
      tests: [],
      files: [],
    });
    assert.deepEqual(
      result.observed.tests.slice(1, 3).map((row) => row.testId),
      ["1092417162_0_0", "1092417162_0_1"],
    );
    assert.deepEqual(
      result.observed.tests.slice(3).map((row) => row.namePath),
      [["pkg.sample.Call.test_end."], ["pkg.sample.Call.test_rate 1..5"]],
    );
  }
});

test("distinct worker, API or schema SHAs change receipt bytes and artifact digest and cannot pass", () => {
  const baseline = capture();
  const baseDigest = digestBytes(baseline.bytes);
  const cases = [
    ["workerSha", { workerSha: otherSha }],
    ["apiSha", { apiSha: otherSha }],
    ["schemaSha", { schemaSha: otherSha }],
    [
      "all components",
      { workerSha: otherSha, apiSha: otherSha, schemaSha: otherSha },
    ],
  ];

  for (const [label, patch] of cases) {
    const drifted = capture({
      change: (_, meta) => {
        Object.assign(meta, patch);
      },
    });
    assert.equal(
      baseline.bytes.equals(drifted.bytes),
      false,
      `${label} must change receipt bytes`,
    );
    assert.notEqual(
      baseDigest,
      digestBytes(drifted.bytes),
      `${label} must change artifact sha256`,
    );
    assert.throws(
      () => verifyOfflineReceipt(baseline.control, drifted.bytes),
      { name: "EvidenceError", code: "artifact_digest_mismatch" },
      `${label} under original pin`,
    );
    assert.throws(
      () =>
        verifyOfflineReceipt(
          { ...baseline.control, artifact: pin(drifted.bytes) },
          drifted.bytes,
        ),
      { name: "EvidenceError", code: "component_revision_mismatch" },
      `${label} under fresh pin`,
    );
    const firstField = Object.keys(patch)[0];
    assert.throws(
      () =>
        verifyOfflineReceipt(
          { ...baseline.control, ...patch, artifact: pin(drifted.bytes) },
          drifted.bytes,
        ),
      {
        name: "EvidenceError",
        path: `control.${firstField}`,
        code: "component_revision_mismatch",
      },
      `${label} when control also drifts`,
    );
  }
});

test("removes legacy encoding path without component SHAs and rejects malformed or unknown metadata", () => {
  const { control, snapshot } = collect();
  const runners = execute();
  const fullMeta = {
    candidateSha,
    checkoutSha: candidateSha,
    workerSha: candidateSha,
    apiSha: candidateSha,
    schemaSha: candidateSha,
    planSha256: snapshot.planSha256,
    versions: { ...versions },
    status: "passed",
  };
  const legacyMeta = {
    candidateSha,
    checkoutSha: candidateSha,
    planSha256: snapshot.planSha256,
    versions: { ...versions },
    status: "passed",
  };
  assert.throws(
    () => encodeOfflineReceipt(legacyMeta, runners),
    { name: "EvidenceError", code: "invalid_format" },
    "old 5-key metadata must be rejected",
  );
  assert.throws(
    () =>
      encodeOfflineReceipt(
        {
          ...fullMeta,
          componentRevisions: {
            workerSha: candidateSha,
            apiSha: candidateSha,
            schemaSha: candidateSha,
          },
        },
        runners,
      ),
    { name: "EvidenceError", path: "metadata", code: "unknown_field" },
  );

  const baselineBytes = encodeOfflineReceipt(fullMeta, runners);
  const baselineControl = {
    ...control,
    executionVersions: { ...versions },
    artifact: pin(baselineBytes),
  };

  const malformedValues = [
    undefined,
    null,
    "",
    " ",
    "A".repeat(40),
    "a".repeat(39),
    "a".repeat(41),
    "g".repeat(40),
    123,
    {},
  ];

  for (const field of componentFields) {
    const omittedMeta = { ...fullMeta };
    delete omittedMeta[field];
    assert.throws(
      () => encodeOfflineReceipt(omittedMeta, runners),
      {
        name: "EvidenceError",
        path: `metadata.${field}`,
        code: "invalid_format",
      },
      `encode omitting ${field}`,
    );

    const omittedControl = { ...baselineControl };
    delete omittedControl[field];
    assert.throws(
      () => verifyOfflineReceipt(omittedControl, baselineBytes),
      {
        name: "EvidenceError",
        path: `control.${field}`,
        code: "invalid_format",
      },
      `verify control omitting ${field}`,
    );

    const omittedReceiptBytes = handCraftReceipt(baselineBytes, (doc) => {
      delete doc[field];
    });
    assert.throws(
      () =>
        verifyOfflineReceipt(
          { ...baselineControl, artifact: pin(omittedReceiptBytes) },
          omittedReceiptBytes,
        ),
      {
        name: "EvidenceError",
        path: `receipt.${field}`,
        code: "invalid_format",
      },
      `verify receipt omitting ${field}`,
    );

    for (const badValue of malformedValues) {
      assert.throws(
        () => encodeOfflineReceipt({ ...fullMeta, [field]: badValue }, runners),
        {
          name: "EvidenceError",
          path: `metadata.${field}`,
          code: "invalid_format",
        },
        `encode malformed ${field}`,
      );
      assert.throws(
        () =>
          verifyOfflineReceipt(
            { ...baselineControl, [field]: badValue },
            baselineBytes,
          ),
        {
          name: "EvidenceError",
          path: `control.${field}`,
          code: "invalid_format",
        },
        `verify control malformed ${field}`,
      );
      if (badValue !== undefined) {
        const badReceiptBytes = handCraftReceipt(baselineBytes, (doc) => {
          doc[field] = badValue;
        });
        assert.throws(
          () =>
            verifyOfflineReceipt(
              { ...baselineControl, artifact: pin(badReceiptBytes) },
              badReceiptBytes,
            ),
          {
            name: "EvidenceError",
            path: `receipt.${field}`,
            code: "invalid_format",
          },
          `verify receipt malformed ${field}`,
        );
      }
    }
  }

  const legacyReceiptBytes = handCraftReceipt(baselineBytes, (doc) => {
    for (const field of componentFields) delete doc[field];
  });
  assert.throws(
    () =>
      verifyOfflineReceipt(
        { ...baselineControl, artifact: pin(legacyReceiptBytes) },
        legacyReceiptBytes,
      ),
    { name: "EvidenceError", code: "invalid_format" },
    "legacy receipt omitting all component SHAs",
  );
});

test("rejects all-zero SHAs for candidate, checkout and each component field", () => {
  const { control, bytes, metadata } = capture();
  const runners = execute();

  assert.throws(
    () => encodeOfflineReceipt({ ...metadata, candidateSha: zeroSha }, runners),
    {
      name: "EvidenceError",
      path: "metadata.candidateSha",
      code: "zero_candidate_sha",
    },
  );
  assert.throws(
    () => encodeOfflineReceipt({ ...metadata, checkoutSha: zeroSha }, runners),
    {
      name: "EvidenceError",
      path: "metadata.checkoutSha",
      code: "zero_checkout_sha",
    },
  );

  for (const field of componentFields) {
    assert.throws(
      () => encodeOfflineReceipt({ ...metadata, [field]: zeroSha }, runners),
      {
        name: "EvidenceError",
        path: `metadata.${field}`,
        code: "zero_component_sha",
      },
    );
    assert.throws(
      () => verifyOfflineReceipt({ ...control, [field]: zeroSha }, bytes),
      {
        name: "EvidenceError",
        path: `control.${field}`,
        code: "zero_component_sha",
      },
    );
    const zeroReceiptBytes = handCraftReceipt(bytes, (doc) => {
      doc[field] = zeroSha;
    });
    assert.throws(
      () =>
        verifyOfflineReceipt(
          { ...control, artifact: pin(zeroReceiptBytes) },
          zeroReceiptBytes,
        ),
      {
        name: "EvidenceError",
        path: `receipt.${field}`,
        code: "zero_component_sha",
      },
    );
  }

  assert.throws(
    () =>
      verifyOfflineReceipt(
        {
          ...control,
          candidateSha: zeroSha,
          checkoutSha: zeroSha,
          workerSha: zeroSha,
          apiSha: zeroSha,
          schemaSha: zeroSha,
        },
        bytes,
      ),
    { name: "EvidenceError", path: "control", code: "candidate_mismatch" },
  );
});

test("rejects swapped-source, cross-version and duplicate-key component SHA receipts", () => {
  const candidateA = capture({ sha: candidateSha });
  const candidateB = capture({ sha: otherSha });

  assert.throws(
    () => verifyOfflineReceipt(candidateA.control, candidateB.bytes),
    { name: "EvidenceError", code: "artifact_digest_mismatch" },
  );
  assert.throws(
    () =>
      verifyOfflineReceipt(
        { ...candidateA.control, artifact: pin(candidateB.bytes) },
        candidateB.bytes,
      ),
    { name: "EvidenceError", path: "receipt", code: "checkout_mismatch" },
  );

  const crossSource = capture({
    change: (_, meta) => {
      meta.workerSha = otherSha;
      meta.apiSha = thirdSha;
      meta.schemaSha = candidateSha;
    },
  });
  assert.throws(
    () => verifyOfflineReceipt(candidateA.control, crossSource.bytes),
    { name: "EvidenceError", code: "artifact_digest_mismatch" },
  );
  assert.throws(
    () =>
      verifyOfflineReceipt(
        { ...candidateA.control, artifact: pin(crossSource.bytes) },
        crossSource.bytes,
      ),
    {
      name: "EvidenceError",
      path: "receipt.workerSha",
      code: "component_revision_mismatch",
    },
  );

  const swappedCheckoutAndComponents = capture({
    change: (_, meta) => {
      meta.checkoutSha = otherSha;
      meta.workerSha = candidateSha;
      meta.apiSha = candidateSha;
      meta.schemaSha = candidateSha;
    },
  });
  assert.throws(
    () =>
      verifyOfflineReceipt(
        {
          ...candidateA.control,
          artifact: pin(swappedCheckoutAndComponents.bytes),
        },
        swappedCheckoutAndComponents.bytes,
      ),
    { name: "EvidenceError", path: "receipt", code: "checkout_mismatch" },
  );

  for (const field of componentFields) {
    const duplicate = Buffer.from(
      `{"${field}":"${otherSha}",` + candidateA.bytes.toString("utf8").slice(1),
    );
    assert.throws(
      () =>
        verifyOfflineReceipt(
          { ...candidateA.control, artifact: pin(duplicate) },
          duplicate,
        ),
      { name: "EvidenceError", code: "noncanonical_manifest_file" },
      `duplicate key ${field}`,
    );
  }
});

test("preserves Node, Vitest and Python per-case accounting and aborts drifted receipts before scoring", () => {
  const mixed = capture({
    change: ({ node, vitest, python }) => {
      node.events[2].data.skip = "";
      vitest.modules = [vitestModule(["passed", "failed"])];
      python[0].outcome.successes.pop();
    },
  });
  const result = verifyOfflineReceipt(mixed.control, mixed.bytes);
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

  for (const field of componentFields) {
    const driftedMixed = capture({
      change: ({ node, vitest, python }, meta) => {
        node.events[2].data.skip = "";
        vitest.modules = [vitestModule(["passed", "failed"])];
        python[0].outcome.successes.pop();
        meta[field] = otherSha;
      },
    });
    assert.throws(
      () =>
        verifyOfflineReceipt(
          { ...mixed.control, artifact: pin(driftedMixed.bytes) },
          driftedMixed.bytes,
        ),
      {
        name: "EvidenceError",
        path: `receipt.${field}`,
        code: "component_revision_mismatch",
      },
      `drifted mixed ${field}`,
    );
  }
});
