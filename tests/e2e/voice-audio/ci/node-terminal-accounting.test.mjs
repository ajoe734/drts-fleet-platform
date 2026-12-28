import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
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
} from "./offline-results.mjs";

const root = "tests/e2e/voice-audio/ci";
const nodeFile = `${root}/node-terminal.test.mjs`;
const vitestFile = `${root}/node-terminal-vitest.test.ts`;
const pythonFile = `${root}/test_node_terminal_python.py`;
const cwd = "/checkout";
const absNodeFile = `${cwd}/${nodeFile}`;
const candidateSha = "a".repeat(40);
const versions = { node: "v22.23.2", vitest: "4.1.4", python: "3.12.3" };
const pin = (bytes) => artifactRef(digestBytes(bytes));
const pythonId = "pkg.sample.Case.test_ok";

function makeVitestModule(file = vitestFile) {
  return {
    type: "module",
    relativeModuleId: file,
    state: () => "passed",
    children: {
      allTests: () => [
        {
          type: "test",
          name: "v",
          parent: { type: "suite", name: "suite" },
          id: "1092417162_0_0",
          options: {},
          result: () => ({ state: "passed" }),
        },
      ],
    },
  };
}

function buildSingleNodePlan(
  name = "A",
  { file = nodeFile, planCwd = cwd } = {},
) {
  const fullFile = join(planCwd, file);
  const collected = collectNodeTestIdentities(
    [{ file: fullFile, children: [{ type: "test", name }] }],
    [file],
    { cwd: planCwd },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([file]),
    tests: collected,
    missingModules: [],
  });
  return { collected, snapshot };
}

function verifyReport(snapshot, mapped, status = "passed") {
  return verifyOfflineReport(snapshot, {
    candidateSha,
    planSha256: snapshot.planSha256,
    status,
    ...mapped,
  });
}

function buildReceiptPair({
  nodeEvents,
  nodeFiles = [nodeFile],
  nodeCwd = cwd,
  nodeCollected,
}) {
  const vitestMod = makeVitestModule();
  const vitestCollected = collectVitestTestIdentities([vitestMod]);
  const pythonCollected = collectPythonTestIdentities(pythonFile, [pythonId]);
  const trackedFiles = [...nodeFiles, vitestFile, pythonFile];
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
  const encode = () =>
    encodeOfflineReceipt(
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
          events: nodeEvents,
          files: nodeFiles,
          options: { cwd: nodeCwd },
        },
        vitest: { modules: [vitestMod] },
        python: [
          {
            file: pythonFile,
            testIds: [pythonId],
            outcome: { successes: [pythonId] },
            processOutcome: "completed",
          },
        ],
      },
    );
  const verify = (bytes) =>
    verifyOfflineReceipt(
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
  return { encode, verify };
}

function baseCaseEvents({ file = absNodeFile, name = "A" } = {}) {
  const base = { file, name, nesting: 0 };
  return [
    { type: "test:enqueue", data: { ...base, type: "test" } },
    { type: "test:start", data: base },
    { type: "test:pass", data: { ...base, details: { type: "test" } } },
    { type: "test:summary", data: { file, success: true } },
  ];
}

function createFixtureDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "voice-node-terminal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dirname(join(dir, nodeFile)), { recursive: true });
  return dir;
}

async function collectFromDeclarations(dir, declarations) {
  const modulePath = join(
    dir,
    `register-${Math.random().toString(36).slice(2)}.mjs`,
  );
  writeFileSync(
    modulePath,
    `export default (test, describe, it) => { ${declarations} };`,
  );
  const { default: register } = await import(pathToFileURL(modulePath).href);
  const children = [];
  let parent = children;
  const recordTest = (name) => parent.push({ type: "test", name });
  const recordDescribe = (name, body) => {
    const suite = { type: "suite", name, children: [] };
    parent.push(suite);
    const prev = parent;
    parent = suite.children;
    body();
    parent = prev;
  };
  register(recordTest, recordDescribe, recordTest);
  const collected = collectNodeTestIdentities(
    [{ file: join(dir, nodeFile), children }],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  return { collected, snapshot };
}

function runRealNodeFiles(dir, fileSources, runOptions = {}) {
  const { abortTimeoutMs, ...serializableOptions } = runOptions;
  const files = Object.keys(fileSources);
  for (const [relFile, source] of Object.entries(fileSources)) {
    const absPath = join(dir, relFile);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, source);
  }
  const collector = join(
    dir,
    `collect-${Math.random().toString(36).slice(2)}.mjs`,
  );
  const signalOption =
    abortTimeoutMs != null
      ? `, signal: AbortSignal.timeout(${JSON.stringify(abortTimeoutMs)})`
      : "";
  writeFileSync(
    collector,
    `
import { run } from "node:test";
const events = [];
for await (const event of run({ files: ${JSON.stringify(files)}, ...${JSON.stringify(serializableOptions)}${signalOption} })) events.push(event);
process.stdout.write(JSON.stringify(events));
`,
  );
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return JSON.parse(
    execFileSync(process.execPath, [collector], {
      cwd: dir,
      env,
      encoding: "utf8",
      timeout: 40_000,
    }),
  );
}

// Stops a test file for good, and leaves a mark when it gets there.
const hang = `new Promise(r=>{process.getBuiltinModule("node:fs").writeFileSync("hanging","");setTimeout(r,60_000)})`;

// Cuts a hanging file off with a run-level timeout or abort. A limit that lands
// before the file has hung for a moment cuts off its start-up instead, so a
// loaded machine gets a longer limit. Only the setup is repeated.
function cutOffRealNodeFile(dir, source, option) {
  const mark = join(dir, "hanging");
  for (const limit of [600, 3_000, 15_000]) {
    rmSync(mark, { force: true });
    const cutOffAfter = Date.now() + limit;
    const events = runRealNodeFiles(
      dir,
      { [nodeFile]: source },
      { [option]: limit },
    );
    if (existsSync(mark) && statSync(mark).mtimeMs + 200 < cutOffAfter)
      return events;
  }
  return assert.fail("the file never reached the point where it hangs");
}

function runRealNodeFile(dir, source) {
  return runRealNodeFiles(dir, { [nodeFile]: source });
}

test("normal single-case control A passes through mapNodeTestResults, verifyOfflineReport and verifyOfflineReceipt", () => {
  const { collected, snapshot } = buildSingleNodePlan("A");
  const events = baseCaseEvents({ name: "A" });

  const mapped = mapNodeTestResults(events, [nodeFile], { cwd });
  assert.deepEqual(mapped.tests, [
    { file: nodeFile, namePath: ["A"], status: "passed" },
  ]);
  assert.deepEqual(mapped.files, [{ file: nodeFile, status: "passed" }]);

  const verdict = verifyReport(snapshot, mapped);
  assert.deepEqual(verdict, {
    offlinePassed: true,
    expected: 1,
    executed: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    missing: { modules: [], files: [], tests: [] },
    issues: [],
  });

  const receiptPair = buildReceiptPair({
    nodeEvents: events,
    nodeCollected: collected,
  });
  const receipt = receiptPair.verify(receiptPair.encode());
  assert.equal(receipt.offlinePassed, true);
  assert.equal(receipt.expected, 3);
  assert.equal(receipt.executed, 3);
  assert.equal(receipt.passed, 3);
  assert.equal(receipt.skipped, 0);
  assert.equal(receipt.todo, 0);
  assert.equal(receipt.cancelled, 0);
});

test("extra skip terminal events for same name A and different name B are rejected before and after test:start", () => {
  const { collected } = buildSingleNodePlan("A");
  const scenarios = [
    {
      label: "after test:pass, same name A, skip=true",
      position: "after",
      extra: {
        type: "test:pass",
        data: {
          file: absNodeFile,
          name: "A",
          nesting: 0,
          skip: true,
          details: { type: "test" },
        },
      },
    },
    {
      label: "after test:pass, different name B, skip=true",
      position: "after",
      extra: {
        type: "test:pass",
        data: {
          file: absNodeFile,
          name: "B",
          nesting: 0,
          skip: true,
          details: { type: "test" },
        },
      },
    },
    {
      label: "before test:start, same name A, skip=true",
      position: "before",
      extra: {
        type: "test:pass",
        data: {
          file: absNodeFile,
          name: "A",
          nesting: 0,
          skip: true,
          details: { type: "test" },
        },
      },
    },
    {
      label: "before test:start, different name B, skip=true",
      position: "before",
      extra: {
        type: "test:pass",
        data: {
          file: absNodeFile,
          name: "B",
          nesting: 0,
          skip: true,
          details: { type: "test" },
        },
      },
    },
    {
      label: "after test:pass, same name A, empty skip reason",
      position: "after",
      extra: {
        type: "test:pass",
        data: {
          file: absNodeFile,
          name: "A",
          nesting: 0,
          skip: "",
          details: { type: "test" },
        },
      },
    },
    {
      label: "after test:pass, different name B, missing details",
      position: "after",
      extra: {
        type: "test:pass",
        data: {
          file: absNodeFile,
          name: "B",
          nesting: 0,
          skip: true,
        },
      },
    },
  ];

  for (const { label, position, extra } of scenarios) {
    const events = [
      {
        type: "test:enqueue",
        data: { file: absNodeFile, name: "A", nesting: 0, type: "test" },
      },
      ...(position === "before" ? [extra] : []),
      {
        type: "test:start",
        data: { file: absNodeFile, name: "A", nesting: 0 },
      },
      {
        type: "test:pass",
        data: {
          file: absNodeFile,
          name: "A",
          nesting: 0,
          details: { type: "test" },
        },
      },
      ...(position === "after" ? [extra] : []),
      { type: "test:summary", data: { file: absNodeFile, success: true } },
    ];

    assert.throws(
      () => mapNodeTestResults(events, [nodeFile], { cwd }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );

    const receiptPair = buildReceiptPair({
      nodeEvents: events,
      nodeCollected: collected,
    });
    assert.throws(
      () => receiptPair.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${label} (encodeOfflineReceipt)`,
    );
  }
});

test("unpaired pass, fail, skip, todo and cancelled terminal events are rejected for both A and B", () => {
  const { collected } = buildSingleNodePlan("A");
  const extraKinds = [
    { label: "pass", type: "test:pass", extra: {} },
    { label: "fail", type: "test:fail", extra: {} },
    { label: "skip", type: "test:pass", extra: { skip: true } },
    { label: "todo via test:pass", type: "test:pass", extra: { todo: "" } },
    {
      label: "todo via test:fail",
      type: "test:fail",
      extra: { todo: "later" },
    },
    {
      label: "cancelled",
      type: "test:fail",
      extra: {
        details: { type: "test", error: { failureType: "cancelledByParent" } },
      },
    },
  ];

  for (const name of ["A", "B"]) {
    for (const kind of extraKinds) {
      const base = baseCaseEvents({ name: "A" });
      const extraEvent = {
        type: kind.type,
        data: {
          file: absNodeFile,
          name,
          nesting: 0,
          details: { type: "test" },
          ...kind.extra,
        },
      };
      const events = [base[0], base[1], base[2], extraEvent, base[3]];

      assert.throws(
        () => mapNodeTestResults(events, [nodeFile], { cwd }),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${name} ${kind.label}`,
      );

      const receiptPair = buildReceiptPair({
        nodeEvents: events,
        nodeCollected: collected,
      });
      assert.throws(
        () => receiptPair.encode(),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${name} ${kind.label} (encodeOfflineReceipt)`,
      );
    }
  }
});

test("malformed leaf terminal events and spoofed post-summary wrapper pass events are rejected", () => {
  const malformedTerminals = [
    {
      label: "missing file",
      event: {
        type: "test:pass",
        data: { name: "A", nesting: 0, details: { type: "test" } },
      },
    },
    {
      label: "missing nesting",
      event: {
        type: "test:pass",
        data: { file: absNodeFile, name: "A", details: { type: "test" } },
      },
    },
    {
      label: "non-integer nesting",
      event: {
        type: "test:fail",
        data: {
          file: absNodeFile,
          name: "A",
          nesting: "0",
          details: { type: "test" },
        },
      },
    },
    {
      label: "missing name",
      event: {
        type: "test:pass",
        data: { file: absNodeFile, nesting: 0, details: { type: "test" } },
      },
    },
  ];

  for (const { label, event } of malformedTerminals) {
    const base = baseCaseEvents({ name: "A" });
    const events = [base[0], base[1], base[2], event, base[3]];
    assert.throws(
      () => mapNodeTestResults(events, [nodeFile], { cwd }),
      { name: "EvidenceError", code: "invalid_terminal_event" },
      label,
    );
  }

  const spoofedPostSummary = [
    {
      type: "test:enqueue",
      data: {
        file: absNodeFile,
        name: nodeFile,
        nesting: 0,
        line: 1,
        column: 1,
        type: "test",
      },
    },
    ...baseCaseEvents({ name: "A" }),
    {
      type: "test:pass",
      data: {
        file: absNodeFile,
        name: nodeFile,
        nesting: 0,
        line: 1,
        column: 1,
        skip: true,
        details: { type: "test" },
      },
    },
  ];
  assert.throws(
    () => mapNodeTestResults(spoofedPostSummary, [nodeFile], { cwd }),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
  );
});

test("real node:test single case and nested same-named cases exclude suites and wrappers end to end", async (t) => {
  const dir = createFixtureDir(t);

  const singleSource = `import { test } from "node:test";\ntest("A", () => {});\n`;
  const singlePlan = await collectFromDeclarations(dir, `test("A", () => {});`);
  const singleEvents = runRealNodeFile(dir, singleSource);
  const singleMapped = mapNodeTestResults(singleEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(singleMapped.tests, [
    { file: nodeFile, namePath: ["A"], status: "passed" },
  ]);
  assert.deepEqual(singleMapped.files, [{ file: nodeFile, status: "passed" }]);
  assert.equal(
    verifyReport(singlePlan.snapshot, singleMapped).offlinePassed,
    true,
  );

  const singleReceipt = buildReceiptPair({
    nodeEvents: singleEvents,
    nodeCwd: dir,
    nodeCollected: singlePlan.collected,
  });
  assert.equal(
    singleReceipt.verify(singleReceipt.encode()).offlinePassed,
    true,
  );

  const nestedBody = `
describe("A", () => {
  it("A", () => {});
  describe("A", () => {
    it("A", () => {});
  });
});
test("A", () => {});
`;
  const nestedSource = `import { describe, it, test } from "node:test";\n${nestedBody}`;
  const nestedPlan = await collectFromDeclarations(dir, nestedBody);
  const nestedEvents = runRealNodeFile(dir, nestedSource);
  const nestedMapped = mapNodeTestResults(nestedEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(nestedMapped.tests, [
    { file: nodeFile, namePath: ["A", "A"], status: "passed" },
    { file: nodeFile, namePath: ["A", "A", "A"], status: "passed" },
    { file: nodeFile, namePath: ["A"], status: "passed" },
  ]);
  assert.deepEqual(nestedMapped.files, [{ file: nodeFile, status: "passed" }]);
  assert.deepEqual(verifyReport(nestedPlan.snapshot, nestedMapped), {
    offlinePassed: true,
    expected: 3,
    executed: 3,
    passed: 3,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    missing: { modules: [], files: [], tests: [] },
    issues: [],
  });

  const nestedReceipt = buildReceiptPair({
    nodeEvents: nestedEvents,
    nodeCwd: dir,
    nodeCollected: nestedPlan.collected,
  });
  const nestedReceiptResult = nestedReceipt.verify(nestedReceipt.encode());
  assert.equal(nestedReceiptResult.offlinePassed, true);
  assert.equal(nestedReceiptResult.expected, 5);
  assert.equal(nestedReceiptResult.passed, 5);
});

test("preserves top-level hook failure, interrupted missing terminal, and before()-cancelled child semantics", async (t) => {
  const dir = createFixtureDir(t);

  const hookWithPassEvents = runRealNodeFile(
    dir,
    `import { test, after } from "node:test";
test("ok", () => {});
after(() => { throw new Error("boom"); });`,
  );
  assert.throws(
    () => mapNodeTestResults(hookWithPassEvents, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "contradictory_file_outcome" },
  );

  const hookWithFailPlan = await collectFromDeclarations(
    dir,
    `test("bad", () => {});`,
  );
  const hookWithFailEvents = runRealNodeFile(
    dir,
    `import { test, after } from "node:test";
test("bad", () => { throw new Error("case"); });
after(() => { throw new Error("boom"); });`,
  );
  const hookWithFailMapped = mapNodeTestResults(
    hookWithFailEvents,
    [nodeFile],
    {
      cwd: dir,
    },
  );
  assert.deepEqual(hookWithFailMapped.tests, [
    { file: nodeFile, namePath: ["bad"], status: "failed" },
  ]);
  assert.deepEqual(hookWithFailMapped.files, [
    { file: nodeFile, status: "failed" },
  ]);
  assert.equal(
    verifyReport(hookWithFailPlan.snapshot, hookWithFailMapped).offlinePassed,
    false,
  );

  const { snapshot: interruptedPlan } = buildSingleNodePlan("A");
  const interruptedEvents = [
    {
      type: "test:enqueue",
      data: { file: absNodeFile, name: "A", nesting: 0, type: "test" },
    },
    {
      type: "test:start",
      data: { file: absNodeFile, name: "A", nesting: 0 },
    },
    { type: "test:summary", data: { file: absNodeFile, success: true } },
  ];
  const interruptedMapped = mapNodeTestResults(interruptedEvents, [nodeFile], {
    cwd,
  });
  assert.deepEqual(interruptedMapped.tests, [
    { file: nodeFile, namePath: ["A"], status: "failed" },
  ]);
  assert.deepEqual(interruptedMapped.files, [
    { file: nodeFile, status: "failed" },
  ]);
  assert.equal(
    verifyReport(interruptedPlan, interruptedMapped).offlinePassed,
    false,
  );

  const cancelledPlan = await collectFromDeclarations(
    dir,
    `describe("s", () => { it("leaf", () => {}); });`,
  );
  const cancelledEvents = runRealNodeFile(
    dir,
    `import { describe, it, before } from "node:test";
describe("s", () => {
  before(() => { throw new Error("boom"); });
  it("leaf", () => {});
});`,
  );
  const cancelledMapped = mapNodeTestResults(cancelledEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(cancelledMapped.tests, [
    { file: nodeFile, namePath: ["s", "leaf"], status: "cancelled" },
  ]);
  assert.deepEqual(cancelledMapped.files, [
    { file: nodeFile, status: "failed" },
  ]);
  assert.equal(
    verifyReport(cancelledPlan.snapshot, cancelledMapped).offlinePassed,
    false,
  );
});

test("empty hook-only file wrapper never supplies a case or credit while real 1:1 same-named test and post-summary extras keep strict semantics", (t) => {
  const dir = createFixtureDir(t);
  const absF = join(dir, nodeFile);
  const emptySource = `import { after } from "node:test";\nafter(() => {});\n`;
  const emptyEvents = runRealNodeFile(dir, emptySource);

  const emptySummary = emptyEvents.find(
    (event) => event.type === "test:summary" && event.data?.file === absF,
  );
  assert.ok(
    emptySummary,
    "Node must emit a per-file summary for hook-only file",
  );
  assert.equal(emptySummary.data.success, true);
  assert.equal(emptySummary.data.counts?.tests, 0);
  const summaryIdx = emptyEvents.indexOf(emptySummary);
  assert.deepEqual(
    emptyEvents
      .slice(summaryIdx + 1)
      .filter(
        (event) =>
          event.data?.file === absF &&
          event.data?.nesting === 0 &&
          event.data?.line === 1 &&
          event.data?.column === 1,
      )
      .map((event) => event.type),
    ["test:complete", "test:start", "test:pass"],
  );

  const singleEmptyPlan = buildSingleNodePlan(nodeFile, {
    file: nodeFile,
    planCwd: dir,
  });
  assert.throws(
    () => mapNodeTestResults(emptyEvents, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "no_node_cases" },
  );
  const emptyReceipt = buildReceiptPair({
    nodeEvents: emptyEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: singleEmptyPlan.collected,
  });
  assert.throws(() => emptyReceipt.encode(), {
    name: "EvidenceError",
    code: "no_node_cases",
  });

  // Multi-file: empty hook-only file must receive neither a case row nor pass credit.
  const otherFile = `${root}/node-terminal-other.test.mjs`;
  const multiEvents = runRealNodeFiles(
    dir,
    {
      [nodeFile]: emptySource,
      [otherFile]: `import { test } from "node:test";\ntest("ok", () => {});\n`,
    },
    { concurrency: 1 },
  );
  const multiCollected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [{ type: "test", name: nodeFile }],
      },
      { file: join(dir, otherFile), children: [{ type: "test", name: "ok" }] },
    ],
    [nodeFile, otherFile],
    { cwd: dir },
  );
  const multiSnapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile, otherFile]),
    tests: multiCollected,
    missingModules: [],
  });
  const multiMapped = mapNodeTestResults(multiEvents, [nodeFile, otherFile], {
    cwd: dir,
  });
  assert.deepEqual(multiMapped.tests, [
    { file: otherFile, namePath: ["ok"], status: "passed" },
  ]);
  assert.deepEqual(multiMapped.files, [
    { file: otherFile, status: "passed" },
    { file: nodeFile, status: "failed" },
  ]);
  const multiVerdict = verifyReport(multiSnapshot, multiMapped);
  assert.equal(multiVerdict.offlinePassed, false);
  assert.equal(multiVerdict.passed, 1);
  assert.deepEqual(multiVerdict.missing.tests, [
    { file: nodeFile, namePath: [nodeFile] },
  ]);
  assert.deepEqual(multiVerdict.issues, ["file_not_passed", "missing_test"]);

  const multiReceipt = buildReceiptPair({
    nodeEvents: multiEvents,
    nodeFiles: [nodeFile, otherFile],
    nodeCwd: dir,
    nodeCollected: multiCollected,
  });
  assert.equal(multiReceipt.verify(multiReceipt.encode()).offlinePassed, false);

  // Positive control: a genuine 1:1 test sharing the file's relative path survives.
  const realOneToOneSource = `test(${JSON.stringify(nodeFile)}, () => {});\nimport { test } from "node:test";\n`;
  const realEvents = runRealNodeFile(dir, realOneToOneSource);
  const realMapped = mapNodeTestResults(realEvents, [nodeFile], { cwd: dir });
  assert.deepEqual(realMapped.tests, [
    { file: nodeFile, namePath: [nodeFile], status: "passed" },
  ]);
  assert.deepEqual(realMapped.files, [{ file: nodeFile, status: "passed" }]);
  assert.equal(
    verifyReport(singleEmptyPlan.snapshot, realMapped).offlinePassed,
    true,
  );
  const realReceipt = buildReceiptPair({
    nodeEvents: realEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: singleEmptyPlan.collected,
  });
  assert.equal(realReceipt.verify(realReceipt.encode()).offlinePassed, true);

  // Post-summary extra skip/pass events at 1:1 must still be rejected on both streams.
  for (const [label, stream] of [
    ["real 1:1 stream", realEvents],
    ["empty hook stream", emptyEvents],
  ]) {
    for (const [kind, extraData] of [
      ["skip", { skip: true }],
      ["pass", {}],
    ]) {
      const extra = {
        type: "test:pass",
        data: {
          file: absF,
          name: nodeFile,
          nesting: 0,
          line: 1,
          column: 1,
          details: { type: "test" },
          ...extraData,
        },
      };
      const mutated =
        label === "real 1:1 stream"
          ? [
              ...stream.slice(
                0,
                stream.findIndex(
                  (event) =>
                    event.type === "test:summary" && event.data?.file === absF,
                ) + 1,
              ),
              extra,
              ...stream.slice(
                stream.findIndex(
                  (event) =>
                    event.type === "test:summary" && event.data?.file === absF,
                ) + 1,
              ),
            ]
          : [...stream, extra];
      assert.throws(
        () => mapNodeTestResults(mutated, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${label} extra post-summary ${kind}`,
      );
    }
  }
});

test("same-named 1:1 test with process.exit(2), process.exitCode=2, or top-level throw consumes only the wrapper start and never counts the wrapper as a leaf case", (t) => {
  const dir = createFixtureDir(t);
  const f = nodeFile;
  const g = `${root}/node-terminal-peer.test.mjs`;
  const absF = join(dir, f);
  const gSource = `import { test } from "node:test";\ntest("bad", () => { throw new Error("peer fail"); });\n`;

  const collected = collectNodeTestIdentities(
    [
      { file: join(dir, f), children: [{ type: "test", name: f }] },
      { file: join(dir, g), children: [{ type: "test", name: "bad" }] },
    ],
    [f, g],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([f, g]),
    tests: collected,
    missingModules: [],
  });

  // 2(a): async process.exit(2) with no per-file summary for f.
  const exitEvents = runRealNodeFiles(
    dir,
    {
      [f]: `test(${JSON.stringify(f)}, () => {});\nimport { test } from "node:test";\nsetTimeout(() => process.exit(2), 60);\n`,
      [g]: gSource,
    },
    { concurrency: 1 },
  );
  assert.equal(
    exitEvents.some(
      (event) => event.type === "test:summary" && event.data?.file === absF,
    ),
    false,
  );
  assert.ok(
    exitEvents.some(
      (event) =>
        event.type === "test:pass" &&
        event.data?.file === absF &&
        event.data?.name === f &&
        event.data?.line === 1 &&
        event.data?.column === 1,
    ),
  );
  assert.ok(
    exitEvents.some(
      (event) =>
        event.type === "test:fail" &&
        event.data?.file === absF &&
        event.data?.name === f &&
        event.data?.line === 1 &&
        event.data?.column === 1 &&
        event.data?.details?.error?.exitCode === 2,
    ),
  );
  const exitMapped = mapNodeTestResults(exitEvents, [f, g], { cwd: dir });
  assert.deepEqual(exitMapped.tests, [
    { file: f, namePath: [f], status: "passed" },
    { file: g, namePath: ["bad"], status: "failed" },
  ]);
  assert.deepEqual(exitMapped.files, [
    { file: g, status: "failed" },
    { file: f, status: "failed" },
  ]);
  const exitVerdict = verifyReport(snapshot, exitMapped, "failed");
  assert.equal(exitVerdict.offlinePassed, false);
  assert.equal(exitVerdict.expected, 2);
  assert.equal(exitVerdict.executed, 2);
  assert.equal(exitVerdict.passed, 1);
  assert.equal(exitVerdict.failed, 1);

  // 2(b): process.exitCode = 2 leaves per-file summary.success=true followed by wrapper exit fail.
  const exitCodeMultiEvents = runRealNodeFiles(
    dir,
    {
      [f]: `test(${JSON.stringify(f)}, () => {});\nimport { test } from "node:test";\nprocess.exitCode = 2;\n`,
      [g]: gSource,
    },
    { concurrency: 1 },
  );
  const exitCodeSummary = exitCodeMultiEvents.find(
    (event) => event.type === "test:summary" && event.data?.file === absF,
  );
  assert.ok(exitCodeSummary);
  assert.equal(exitCodeSummary.data.success, true);
  assert.deepEqual(
    exitCodeMultiEvents
      .slice(exitCodeMultiEvents.indexOf(exitCodeSummary) + 1)
      .filter(
        (event) =>
          event.data?.file === absF &&
          event.data?.name === f &&
          event.data?.line === 1 &&
          event.data?.column === 1,
      )
      .map((event) => event.type),
    ["test:complete", "test:start", "test:fail"],
  );
  assert.throws(
    () => mapNodeTestResults(exitCodeMultiEvents, [f, g], { cwd: dir }),
    { name: "EvidenceError", code: "contradictory_file_outcome" },
  );

  // Solo file with process.exitCode = 2 is also rejected via contradictory_file_outcome.
  const exitCodeSoloEvents = runRealNodeFile(
    dir,
    `test(${JSON.stringify(f)}, () => {});\nimport { test } from "node:test";\nprocess.exitCode = 2;\n`,
  );
  assert.throws(
    () => mapNodeTestResults(exitCodeSoloEvents, [f], { cwd: dir }),
    { name: "EvidenceError", code: "contradictory_file_outcome" },
  );
  const soloPlan = buildSingleNodePlan(f, { file: f, planCwd: dir });
  const soloReceipt = buildReceiptPair({
    nodeEvents: exitCodeSoloEvents,
    nodeFiles: [f],
    nodeCwd: dir,
    nodeCollected: soloPlan.collected,
  });
  assert.throws(() => soloReceipt.encode(), {
    name: "EvidenceError",
    code: "contradictory_file_outcome",
  });

  // Companion: top-level throw (summary.success=false) preserves the real case row and marks both files failed.
  const throwEvents = runRealNodeFiles(
    dir,
    {
      [f]: `test(${JSON.stringify(f)}, () => {});\nimport { test } from "node:test";\nthrow new Error("after test");\n`,
      [g]: gSource,
    },
    { concurrency: 1 },
  );
  const throwMapped = mapNodeTestResults(throwEvents, [f, g], { cwd: dir });
  assert.deepEqual(throwMapped.tests, [
    { file: f, namePath: [f], status: "passed" },
    { file: g, namePath: ["bad"], status: "failed" },
  ]);
  assert.deepEqual(throwMapped.files, [
    { file: g, status: "failed" },
    { file: f, status: "failed" },
  ]);
});

test("parent and sibling boundaries isolate open child starts even when duplicate titles share the same line and column", async (t) => {
  const dir = createFixtureDir(t);
  const body = `for (const name of ["left", "right"]) describe(name, () => it("A", () => {}));`;
  const source = `import { describe, it } from "node:test";\n${body}\n`;
  const plan = await collectFromDeclarations(dir, body);
  const events = runRealNodeFile(dir, source);

  const normalMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(normalMapped.tests, [
    { file: nodeFile, namePath: ["left", "A"], status: "passed" },
    { file: nodeFile, namePath: ["right", "A"], status: "passed" },
  ]);
  assert.deepEqual(normalMapped.files, [{ file: nodeFile, status: "passed" }]);
  const normalVerdict = verifyReport(plan.snapshot, normalMapped);
  assert.equal(normalVerdict.offlinePassed, true);
  assert.equal(normalVerdict.passed, 2);
  assert.deepEqual(normalVerdict.issues, []);

  const normalReceipt = buildReceiptPair({
    nodeEvents: events,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan.collected,
  });
  const normalReceiptResult = normalReceipt.verify(normalReceipt.encode());
  assert.equal(normalReceiptResult.offlinePassed, true);
  assert.equal(normalReceiptResult.passed, 4);

  const [leftPass, rightPass] = events.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.ok(leftPass && rightPass);
  assert.equal(leftPass.data.line, rightPass.data.line);
  assert.equal(leftPass.data.column, rightPass.data.column);

  // Missing left child terminal must leave left>A failed and right>A passed.
  const missingLeft = events.filter((event) => event !== leftPass);
  const missingLeftMapped = mapNodeTestResults(missingLeft, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(missingLeftMapped.tests, [
    { file: nodeFile, namePath: ["left", "A"], status: "failed" },
    { file: nodeFile, namePath: ["right", "A"], status: "passed" },
  ]);
  assert.deepEqual(missingLeftMapped.files, [
    { file: nodeFile, status: "failed" },
  ]);
  const missingLeftVerdict = verifyReport(plan.snapshot, missingLeftMapped);
  assert.equal(missingLeftVerdict.offlinePassed, false);
  assert.equal(missingLeftVerdict.passed, 1);
  assert.equal(missingLeftVerdict.failed, 1);

  // Duplicating right's pass must not offset left's missing terminal.
  const dupRight = missingLeft.flatMap((event) =>
    event === rightPass ? [event, structuredClone(event)] : [event],
  );
  assert.throws(() => mapNodeTestResults(dupRight, [nodeFile], { cwd: dir }), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });
  const dupReceipt = buildReceiptPair({
    nodeEvents: dupRight,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan.collected,
  });
  assert.throws(() => dupReceipt.encode(), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });

  // Dropping both left>A's pass and left suite's pass still isolates via sibling start.
  const leftSuitePass = events.find(
    (event) => event.type === "test:pass" && event.data?.name === "left",
  );
  assert.ok(leftSuitePass);
  const missingLeftAndParent = events.filter(
    (event) => event !== leftPass && event !== leftSuitePass,
  );
  const missingBothMapped = mapNodeTestResults(
    missingLeftAndParent,
    [nodeFile],
    { cwd: dir },
  );
  assert.deepEqual(missingBothMapped.tests, [
    { file: nodeFile, namePath: ["left", "A"], status: "failed" },
    { file: nodeFile, namePath: ["right", "A"], status: "passed" },
  ]);
  const dupRightNoParent = missingLeftAndParent.flatMap((event) =>
    event === rightPass ? [event, structuredClone(event)] : [event],
  );
  assert.throws(
    () => mapNodeTestResults(dupRightNoParent, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
  );

  // Positive control: before()-cancelled child alongside same-keyed suite and leaf.
  const mixedBody = `
describe("left", () => {
  before(() => { throw new Error("boom"); });
  it("A", () => {});
});
describe("right", () => {
  describe("A", () => it("leaf", () => {}));
  it("A", () => {});
});
`;
  const mixedSource = `import { describe, it, before } from "node:test";\n${mixedBody}`;
  const mixedEvents = runRealNodeFile(dir, mixedSource);
  const mixedMapped = mapNodeTestResults(mixedEvents, [nodeFile], { cwd: dir });
  assert.deepEqual(mixedMapped.tests, [
    { file: nodeFile, namePath: ["left", "A"], status: "cancelled" },
    { file: nodeFile, namePath: ["right", "A", "leaf"], status: "passed" },
    { file: nodeFile, namePath: ["right", "A"], status: "passed" },
  ]);
});

test("zero-test per-file summary without test:complete still excludes empty wrapper while preserving 1:1 controls", (t) => {
  const dir = createFixtureDir(t);
  const absF = join(dir, nodeFile);
  const emptySource = `import { after } from "node:test";\nafter(() => {});\n`;
  const emptyEvents = runRealNodeFile(dir, emptySource);
  const noComplete = emptyEvents.filter(
    (event) => event.type !== "test:complete",
  );

  const summary = noComplete.find(
    (event) => event.type === "test:summary" && event.data?.file === absF,
  );
  assert.ok(summary);
  assert.equal(summary.data.success, true);
  assert.equal(summary.data.counts?.tests, 0);
  const summaryIdx = noComplete.indexOf(summary);
  assert.deepEqual(
    noComplete
      .slice(summaryIdx + 1)
      .filter(
        (event) =>
          event.data?.file === absF &&
          event.data?.nesting === 0 &&
          event.data?.line === 1 &&
          event.data?.column === 1,
      )
      .map((event) => event.type),
    ["test:start", "test:pass"],
  );

  const singleEmptyPlan = buildSingleNodePlan(nodeFile, {
    file: nodeFile,
    planCwd: dir,
  });
  assert.throws(
    () => mapNodeTestResults(noComplete, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "no_node_cases" },
  );
  const emptyReceipt = buildReceiptPair({
    nodeEvents: noComplete,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: singleEmptyPlan.collected,
  });
  assert.throws(() => emptyReceipt.encode(), {
    name: "EvidenceError",
    code: "no_node_cases",
  });

  // Multi-file: removing nodeFile's test:complete still refuses wrapper case/credit.
  const otherFile = `${root}/node-terminal-other-nocomplete.test.mjs`;
  const multiEvents = runRealNodeFiles(
    dir,
    {
      [nodeFile]: emptySource,
      [otherFile]: `import { test } from "node:test";\ntest("ok", () => {});\n`,
    },
    { concurrency: 1 },
  ).filter(
    (event) => !(event.type === "test:complete" && event.data?.file === absF),
  );
  const multiCollected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [{ type: "test", name: nodeFile }],
      },
      { file: join(dir, otherFile), children: [{ type: "test", name: "ok" }] },
    ],
    [nodeFile, otherFile],
    { cwd: dir },
  );
  const multiSnapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile, otherFile]),
    tests: multiCollected,
    missingModules: [],
  });
  const multiMapped = mapNodeTestResults(multiEvents, [nodeFile, otherFile], {
    cwd: dir,
  });
  assert.deepEqual(multiMapped.tests, [
    { file: otherFile, namePath: ["ok"], status: "passed" },
  ]);
  assert.deepEqual(multiMapped.files, [
    { file: otherFile, status: "passed" },
    { file: nodeFile, status: "failed" },
  ]);
  const multiVerdict = verifyReport(multiSnapshot, multiMapped);
  assert.equal(multiVerdict.offlinePassed, false);
  assert.deepEqual(multiVerdict.missing.tests, [
    { file: nodeFile, namePath: [nodeFile] },
  ]);
  assert.deepEqual(multiVerdict.issues, ["file_not_passed", "missing_test"]);
  const multiReceipt = buildReceiptPair({
    nodeEvents: multiEvents,
    nodeFiles: [nodeFile, otherFile],
    nodeCwd: dir,
    nodeCollected: multiCollected,
  });
  assert.equal(multiReceipt.verify(multiReceipt.encode()).offlinePassed, false);

  // Extra post-summary pass/skip on noComplete must still be rejected.
  for (const [kind, extraData] of [
    ["pass", {}],
    ["skip", { skip: true }],
  ]) {
    const mutated = [
      ...noComplete,
      {
        type: "test:pass",
        data: {
          file: absF,
          name: nodeFile,
          nesting: 0,
          line: 1,
          column: 1,
          details: { type: "test" },
          ...extraData,
        },
      },
    ];
    assert.throws(
      () => mapNodeTestResults(mutated, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `noComplete extra post-summary ${kind}`,
    );
  }

  // Real pre-summary 1:1 same-named test continues to pass 1/1.
  const realEvents = runRealNodeFile(
    dir,
    `test(${JSON.stringify(nodeFile)}, () => {});\nimport { test } from "node:test";\n`,
  );
  const realMapped = mapNodeTestResults(realEvents, [nodeFile], { cwd: dir });
  assert.deepEqual(realMapped.tests, [
    { file: nodeFile, namePath: [nodeFile], status: "passed" },
  ]);
  assert.equal(
    verifyReport(singleEmptyPlan.snapshot, realMapped).offlinePassed,
    true,
  );
});

test("post-summary wrapper testTimeoutFailure stays file-level without duplicating failed leaf or hiding real leaf timeouts", (t) => {
  const dir = createFixtureDir(t);
  const f = nodeFile;
  const absF = join(dir, f);
  const soloPlan = buildSingleNodePlan(f, { file: f, planCwd: dir });

  // Unmodified native process timeout after failing 1:1 leaf + beforeExit timer.
  const timeoutEvents = cutOffRealNodeFile(
    dir,
    `test(${JSON.stringify(f)}, () => { throw Error("fail"); });\nimport { test } from "node:test";\nprocess.once("beforeExit", () => ${hang});\n`,
    "timeout",
  );
  const summary = timeoutEvents.find(
    (event) => event.type === "test:summary" && event.data?.file === absF,
  );
  assert.ok(summary);
  assert.equal(summary.data.success, false);
  assert.equal(summary.data.counts?.tests, 1);
  const postSummaryWrapper = timeoutEvents
    .slice(timeoutEvents.indexOf(summary) + 1)
    .filter(
      (event) =>
        event.data?.file === absF &&
        event.data?.name === f &&
        event.data?.nesting === 0 &&
        event.data?.line === 1 &&
        event.data?.column === 1,
    );
  assert.deepEqual(
    postSummaryWrapper.map((event) => event.type),
    ["test:complete", "test:start", "test:fail"],
  );
  const wrapperFail = postSummaryWrapper[2];
  assert.equal(
    wrapperFail.data.details?.error?.failureType,
    "testTimeoutFailure",
  );
  assert.equal(wrapperFail.data.details?.error?.exitCode, undefined);
  assert.equal(wrapperFail.data.details?.error?.signal, undefined);

  const mapped = mapNodeTestResults(timeoutEvents, [f], { cwd: dir });
  assert.deepEqual(mapped.tests, [
    { file: f, namePath: [f], status: "failed" },
  ]);
  assert.deepEqual(mapped.files, [{ file: f, status: "failed" }]);
  const verdict = verifyReport(soloPlan.snapshot, mapped, "failed");
  assert.equal(verdict.offlinePassed, false);
  assert.equal(verdict.expected, 1);
  assert.equal(verdict.executed, 1);
  assert.equal(verdict.passed, 0);
  assert.equal(verdict.failed, 1);
  assert.ok(!verdict.issues.includes("duplicate_test"));

  const receiptPair = buildReceiptPair({
    nodeEvents: timeoutEvents,
    nodeFiles: [f],
    nodeCwd: dir,
    nodeCollected: soloPlan.collected,
  });
  const receipt = receiptPair.verify(receiptPair.encode());
  assert.equal(receipt.offlinePassed, false);
  assert.equal(receipt.expected, 3);
  assert.equal(receipt.executed, 3);
  assert.equal(receipt.passed, 2);
  assert.equal(receipt.failed, 1);
  assert.ok(!receipt.issues.includes("duplicate_test"));

  // Companion A: passing 1:1 test + beforeExit hang + run-level timeout -> contradictory_file_outcome.
  const passTimeoutEvents = cutOffRealNodeFile(
    dir,
    `test(${JSON.stringify(f)}, () => {});\nimport { test } from "node:test";\nprocess.once("beforeExit", () => ${hang});\n`,
    "timeout",
  );
  const passSummary = passTimeoutEvents.find(
    (event) => event.type === "test:summary" && event.data?.file === absF,
  );
  assert.ok(passSummary);
  assert.equal(passSummary.data.success, true);
  assert.throws(
    () => mapNodeTestResults(passTimeoutEvents, [f], { cwd: dir }),
    { name: "EvidenceError", code: "contradictory_file_outcome" },
  );
  const passTimeoutReceipt = buildReceiptPair({
    nodeEvents: passTimeoutEvents,
    nodeFiles: [f],
    nodeCwd: dir,
    nodeCollected: soloPlan.collected,
  });
  assert.throws(() => passTimeoutReceipt.encode(), {
    name: "EvidenceError",
    code: "contradictory_file_outcome",
  });

  // Companion B: real leaf timeout at 1:1 is preserved as the single failed case row.
  const realLeafTimeoutEvents = runRealNodeFile(
    dir,
    `test(${JSON.stringify(f)}, { timeout: 100 }, () => new Promise((r) => setTimeout(r, 2000)));\nimport { test } from "node:test";\n`,
  );
  const realLeafMapped = mapNodeTestResults(realLeafTimeoutEvents, [f], {
    cwd: dir,
  });
  assert.deepEqual(realLeafMapped.tests, [
    { file: f, namePath: [f], status: "failed" },
  ]);
  assert.deepEqual(realLeafMapped.files, [{ file: f, status: "failed" }]);
  const realLeafVerdict = verifyReport(
    soloPlan.snapshot,
    realLeafMapped,
    "failed",
  );
  assert.equal(realLeafVerdict.failed, 1);
  assert.ok(!realLeafVerdict.issues.includes("duplicate_test"));

  // Companion C: unpaired or duplicated post-summary testTimeoutFailure is still rejected.
  const unpairedTimeout = [
    ...timeoutEvents.slice(0, timeoutEvents.indexOf(summary) + 1),
    {
      type: "test:fail",
      data: {
        file: absF,
        name: f,
        nesting: 0,
        line: 1,
        column: 1,
        details: {
          type: "test",
          error: { failureType: "testTimeoutFailure" },
        },
      },
    },
    ...timeoutEvents.slice(timeoutEvents.indexOf(summary) + 1),
  ];
  assert.throws(() => mapNodeTestResults(unpairedTimeout, [f], { cwd: dir }), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });
  const duplicatedWrapperFail = timeoutEvents.flatMap((event) =>
    event === wrapperFail ? [event, structuredClone(event)] : [event],
  );
  assert.throws(
    () => mapNodeTestResults(duplicatedWrapperFail, [f], { cwd: dir }),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
  );
});

test("conflicting source locations or suite/leaf types are rejected while line/column-less legal inputs remain accepted", async (t) => {
  const dir = createFixtureDir(t);

  // Scenario 1A: suite "A" on line 2 and leaf "A" on line 3.
  const body1A = `describe("A", () => it("B", () => {}));\ntest("A", () => {});`;
  const source1A = `import { describe, it, test } from "node:test";\n${body1A}\n`;
  const plan1A = await collectFromDeclarations(dir, body1A);
  const events1A = runRealNodeFile(dir, source1A);

  const normal1AMapped = mapNodeTestResults(events1A, [nodeFile], { cwd: dir });
  assert.deepEqual(normal1AMapped.tests, [
    { file: nodeFile, namePath: ["A", "B"], status: "passed" },
    { file: nodeFile, namePath: ["A"], status: "passed" },
  ]);
  const normal1AVerdict = verifyReport(plan1A.snapshot, normal1AMapped);
  assert.equal(normal1AVerdict.offlinePassed, true);
  assert.equal(normal1AVerdict.passed, 2);
  assert.deepEqual(normal1AVerdict.issues, []);
  const normal1AReceipt = buildReceiptPair({
    nodeEvents: events1A,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan1A.collected,
  });
  const normal1AReceiptResult = normal1AReceipt.verify(
    normal1AReceipt.encode(),
  );
  assert.equal(normal1AReceiptResult.offlinePassed, true);
  assert.equal(normal1AReceiptResult.passed, 4);

  const suiteAPass = events1A.find(
    (event) =>
      event.type === "test:pass" &&
      event.data?.name === "A" &&
      event.data?.details?.type === "suite",
  );
  const leafAStart = events1A.find(
    (event) =>
      event.type === "test:start" &&
      event.data?.name === "A" &&
      event.data?.line === 3,
  );
  assert.ok(suiteAPass && leafAStart);
  const forged1A = events1A.filter(
    (event) => event !== suiteAPass && event !== leafAStart,
  );
  assert.equal(
    forged1A.filter(
      (event) => event.type === "test:complete" && event.data?.name === "A",
    ).length,
    2,
  );
  assert.throws(() => mapNodeTestResults(forged1A, [nodeFile], { cwd: dir }), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });
  const forged1AReceipt = buildReceiptPair({
    nodeEvents: forged1A,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan1A.collected,
  });
  assert.throws(() => forged1AReceipt.encode(), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });

  // Scenario 1A same-line helper variant: identical line/column still rejects suite->leaf mismatch.
  const helperSource = [
    `import { describe, it, test } from "node:test";`,
    `const mk = (fn, n, cb) => fn(n, cb);`,
    `mk(describe, "A", () => it("B", () => {}));`,
    `mk(test, "A", () => {});`,
  ].join("\n");
  const helperEvents = runRealNodeFile(dir, `${helperSource}\n`);
  const helperStartsA = helperEvents.filter(
    (event) => event.type === "test:start" && event.data?.name === "A",
  );
  assert.equal(helperStartsA.length, 2);
  assert.equal(helperStartsA[0].data.line, helperStartsA[1].data.line);
  assert.equal(helperStartsA[0].data.column, helperStartsA[1].data.column);
  const helperNormal = mapNodeTestResults(helperEvents, [nodeFile], {
    cwd: dir,
  });
  assert.equal(verifyReport(plan1A.snapshot, helperNormal).passed, 2);
  const helperSuitePass = helperEvents.find(
    (event) =>
      event.type === "test:pass" &&
      event.data?.name === "A" &&
      event.data?.details?.type === "suite",
  );
  assert.ok(helperSuitePass);
  const forgedHelper = helperEvents.filter(
    (event) => event !== helperSuitePass && event !== helperStartsA[1],
  );
  assert.throws(
    () => mapNodeTestResults(forgedHelper, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
  );

  // Scenario 1B: left>A start at line 2 paired with cloned right>A pass at line 3.
  const body1B = `describe("left", () => it("A", () => {}));\ndescribe("right", () => it("A", () => {}));`;
  const source1B = `import { describe, it } from "node:test";\n${body1B}\n`;
  const plan1B = await collectFromDeclarations(dir, body1B);
  const events1B = runRealNodeFile(dir, source1B);
  const [leftAStart] = events1B.filter(
    (event) => event.type === "test:start" && event.data?.name === "A",
  );
  const [leftAPass, rightAPass] = events1B.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.ok(leftAStart && leftAPass && rightAPass);
  assert.equal(leftAStart.data.line, 2);
  assert.equal(rightAPass.data.line, 3);
  const forged1B = events1B.map((event) =>
    event === leftAPass ? structuredClone(rightAPass) : event,
  );
  assert.throws(() => mapNodeTestResults(forged1B, [nodeFile], { cwd: dir }), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });
  const forged1BReceipt = buildReceiptPair({
    nodeEvents: forged1B,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan1B.collected,
  });
  assert.throws(() => forged1BReceipt.encode(), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });

  // Positive controls: line/column-less legal inputs (with and without test:enqueue).
  const noLocationWithEnqueue = baseCaseEvents({ name: "A" });
  assert.deepEqual(
    mapNodeTestResults(noLocationWithEnqueue, [nodeFile], { cwd }).tests,
    [{ file: nodeFile, namePath: ["A"], status: "passed" }],
  );
  const noLocationWithoutEnqueue = noLocationWithEnqueue.filter(
    (event) => event.type !== "test:enqueue",
  );
  assert.deepEqual(
    mapNodeTestResults(noLocationWithoutEnqueue, [nodeFile], { cwd }).tests,
    [{ file: nodeFile, namePath: ["A"], status: "passed" }],
  );
});

test("post-summary events never manufacture leaf credit on empty hook-only or empty files", (t) => {
  const dir = createFixtureDir(t);
  const absF = join(dir, nodeFile);
  const emptySource = `import { after } from "node:test";\nafter(() => {});\n`;
  const emptyEvents = runRealNodeFile(dir, emptySource);
  const singleEmptyPlan = buildSingleNodePlan(nodeFile, {
    file: nodeFile,
    planCwd: dir,
  });

  const summary = emptyEvents.find(
    (event) => event.type === "test:summary" && event.data?.file === absF,
  );
  assert.ok(summary);
  assert.equal(summary.data.success, true);
  assert.equal(summary.data.counts?.tests, 0);
  assert.ok(
    emptyEvents.some(
      (event) => event.type === "test:complete" && event.data?.file === absF,
    ),
  );

  // Repro 2A: duplicate wrapper [test:start, test:pass] after the first wrapper pass.
  const w = emptyEvents.filter((event) =>
    ["test:start", "test:pass"].includes(event.type),
  );
  assert.deepEqual(
    w.map((event) => event.type),
    ["test:start", "test:pass"],
  );
  const duplicatedWrapper = emptyEvents.flatMap((event) =>
    event === w[1] ? [event, ...structuredClone(w)] : [event],
  );
  assert.throws(
    () => mapNodeTestResults(duplicatedWrapper, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "post_summary_test_event" },
  );
  const dupWrapperReceipt = buildReceiptPair({
    nodeEvents: duplicatedWrapper,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: singleEmptyPlan.collected,
  });
  assert.throws(() => dupWrapperReceipt.encode(), {
    name: "EvidenceError",
    code: "post_summary_test_event",
  });

  // Repro 2B: remove original wrapper test:enqueue from empty hook-only file.
  const noEnqueue = emptyEvents.filter(
    (event) => event.type !== "test:enqueue",
  );
  assert.throws(() => mapNodeTestResults(noEnqueue, [nodeFile], { cwd: dir }), {
    name: "EvidenceError",
    code: "post_summary_test_event",
  });
  const noEnqueueReceipt = buildReceiptPair({
    nodeEvents: noEnqueue,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: singleEmptyPlan.collected,
  });
  assert.throws(() => noEnqueueReceipt.encode(), {
    name: "EvidenceError",
    code: "post_summary_test_event",
  });

  // Completely empty file (no per-file test:summary) with duplicated wrapper pair.
  const bareEmptyEvents = runRealNodeFile(dir, "");
  assert.equal(
    bareEmptyEvents.some(
      (event) => event.type === "test:summary" && event.data?.file === absF,
    ),
    false,
  );
  const bareW = bareEmptyEvents.filter((event) =>
    ["test:start", "test:pass"].includes(event.type),
  );
  assert.deepEqual(
    bareW.map((event) => event.type),
    ["test:start", "test:pass"],
  );
  const dupBareWrapper = bareEmptyEvents.flatMap((event) =>
    event === bareW[1] ? [event, ...structuredClone(bareW)] : [event],
  );
  assert.throws(
    () => mapNodeTestResults(dupBareWrapper, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "post_summary_test_event" },
  );

  // Positive controls: normal empty file throws no_node_cases, pre-summary real 1:1 passes,
  // and unpaired post-summary terminal-only event throws unpaired_terminal_event.
  assert.throws(
    () => mapNodeTestResults(emptyEvents, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "no_node_cases" },
  );
  const realEvents = runRealNodeFile(
    dir,
    `test(${JSON.stringify(nodeFile)}, () => {});\nimport { test } from "node:test";\n`,
  );
  const realMapped = mapNodeTestResults(realEvents, [nodeFile], { cwd: dir });
  assert.deepEqual(realMapped.tests, [
    { file: nodeFile, namePath: [nodeFile], status: "passed" },
  ]);
  assert.equal(
    verifyReport(singleEmptyPlan.snapshot, realMapped).offlinePassed,
    true,
  );
  assert.throws(
    () =>
      mapNodeTestResults([...emptyEvents, structuredClone(w[1])], [nodeFile], {
        cwd: dir,
      }),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
  );
});

test("post-summary wrapper cannot consume a pre-summary real 1:1 test start across summary boundary", (t) => {
  const dir = createFixtureDir(t);
  const f = nodeFile;
  const absF = join(dir, f);
  const collected = collectNodeTestIdentities(
    [
      {
        file: absF,
        children: [
          { type: "test", name: f },
          { type: "test", name: "A" },
        ],
      },
    ],
    [f],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([f]),
    tests: collected,
    missingModules: [],
  });
  const events = cutOffRealNodeFile(
    dir,
    `test(${JSON.stringify(f)}, () => { throw Error("fail"); });\nimport { test } from "node:test";\ntest("A", () => {});\nprocess.once("beforeExit", () => ${hang});\n`,
    "timeout",
  );
  const summaryIdx = events.findIndex(
    (event) => event.type === "test:summary" && event.data?.file === absF,
  );
  assert.ok(summaryIdx !== -1);
  const preSummaryFail = events
    .slice(0, summaryIdx)
    .find(
      (event) =>
        event.type === "test:fail" &&
        event.data?.file === absF &&
        event.data?.name === f &&
        event.data?.line === 1 &&
        event.data?.column === 1,
    );
  const postSummaryStart = events
    .slice(summaryIdx + 1)
    .find(
      (event) =>
        event.type === "test:start" &&
        event.data?.file === absF &&
        event.data?.name === f &&
        event.data?.line === 1 &&
        event.data?.column === 1,
    );
  const postSummaryFail = events
    .slice(summaryIdx + 1)
    .find(
      (event) =>
        event.type === "test:fail" &&
        event.data?.file === absF &&
        event.data?.name === f &&
        event.data?.details?.error?.failureType === "testTimeoutFailure",
    );
  assert.ok(preSummaryFail && postSummaryStart && postSummaryFail);

  // Subcase 3A: removing only pre-summary test:fail preserves f failed and A passed.
  const withoutPreFail = events.filter((event) => event !== preSummaryFail);
  const mapped3A = mapNodeTestResults(withoutPreFail, [f], { cwd: dir });
  assert.deepEqual(mapped3A.tests, [
    { file: f, namePath: [f], status: "failed" },
    { file: f, namePath: ["A"], status: "passed" },
  ]);
  assert.deepEqual(mapped3A.files, [{ file: f, status: "failed" }]);
  const verdict3A = verifyReport(snapshot, mapped3A, "failed");
  assert.equal(verdict3A.failed, 1);
  assert.equal(verdict3A.passed, 1);
  assert.deepEqual(verdict3A.missing.tests, []);
  const receipt3APair = buildReceiptPair({
    nodeEvents: withoutPreFail,
    nodeFiles: [f],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const receipt3A = receipt3APair.verify(receipt3APair.encode());
  assert.equal(receipt3A.failed, 1);
  assert.equal(receipt3A.passed, 3);
  assert.ok(!receipt3A.issues.includes("missing_test"));

  // Subcase 3B: also removing post-summary wrapper test:start must reject unpaired fail, not steal real start.
  const withoutPreFailAndPostStart = events.filter(
    (event) => event !== preSummaryFail && event !== postSummaryStart,
  );
  assert.throws(
    () => mapNodeTestResults(withoutPreFailAndPostStart, [f], { cwd: dir }),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
  );
  const receipt3BPair = buildReceiptPair({
    nodeEvents: withoutPreFailAndPostStart,
    nodeFiles: [f],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  assert.throws(() => receipt3BPair.encode(), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });
});

test("native AbortSignal post-summary testAborted wrapper stays file-level without duplicating or hiding real leaf aborts", (t) => {
  const dir = createFixtureDir(t);
  const f = nodeFile;
  const absF = join(dir, f);
  const soloPlan = buildSingleNodePlan(f, { file: f, planCwd: dir });

  // Subcase 4A: unmodified native run({ signal }) after failing 1:1 leaf + beforeExit hang.
  const abortEvents = cutOffRealNodeFile(
    dir,
    `test(${JSON.stringify(f)}, () => { throw Error("fail"); });\nimport { test } from "node:test";\nprocess.once("beforeExit", () => ${hang});\n`,
    "abortTimeoutMs",
  );
  const summary = abortEvents.find(
    (event) => event.type === "test:summary" && event.data?.file === absF,
  );
  assert.ok(summary);
  assert.equal(summary.data.success, false);
  assert.equal(summary.data.counts?.tests, 1);
  const postSummaryWrapper = abortEvents
    .slice(abortEvents.indexOf(summary) + 1)
    .filter(
      (event) =>
        event.data?.file === absF &&
        event.data?.name === f &&
        event.data?.nesting === 0 &&
        event.data?.line === 1 &&
        event.data?.column === 1,
    );
  assert.deepEqual(
    postSummaryWrapper.map((event) => event.type),
    ["test:complete", "test:start", "test:fail"],
  );
  const [wrapperComplete, wrapperStart, wrapperFail] = postSummaryWrapper;
  assert.ok(wrapperComplete && wrapperStart && wrapperFail);
  assert.equal(wrapperFail.data.details?.error?.failureType, "testAborted");
  assert.equal(wrapperFail.data.details?.error?.exitCode, undefined);
  assert.equal(wrapperFail.data.details?.error?.signal, undefined);

  const mapped4A = mapNodeTestResults(abortEvents, [f], { cwd: dir });
  assert.deepEqual(mapped4A.tests, [
    { file: f, namePath: [f], status: "failed" },
  ]);
  assert.deepEqual(mapped4A.files, [{ file: f, status: "failed" }]);
  const verdict4A = verifyReport(soloPlan.snapshot, mapped4A, "failed");
  assert.equal(verdict4A.offlinePassed, false);
  assert.equal(verdict4A.expected, 1);
  assert.equal(verdict4A.executed, 1);
  assert.equal(verdict4A.passed, 0);
  assert.equal(verdict4A.failed, 1);
  assert.ok(!verdict4A.issues.includes("duplicate_test"));

  const receipt4APair = buildReceiptPair({
    nodeEvents: abortEvents,
    nodeFiles: [f],
    nodeCwd: dir,
    nodeCollected: soloPlan.collected,
  });
  const receipt4A = receipt4APair.verify(receipt4APair.encode());
  assert.equal(receipt4A.offlinePassed, false);
  assert.equal(receipt4A.expected, 3);
  assert.equal(receipt4A.executed, 3);
  assert.equal(receipt4A.passed, 2);
  assert.equal(receipt4A.failed, 1);
  assert.ok(!receipt4A.issues.includes("duplicate_test"));

  // Subcase 4B: passing 1:1 leaf + beforeExit hang + AbortSignal -> contradictory_file_outcome.
  const passAbortEvents = cutOffRealNodeFile(
    dir,
    `test(${JSON.stringify(f)}, () => {});\nimport { test } from "node:test";\nprocess.once("beforeExit", () => ${hang});\n`,
    "abortTimeoutMs",
  );
  const passSummary = passAbortEvents.find(
    (event) => event.type === "test:summary" && event.data?.file === absF,
  );
  assert.ok(passSummary);
  assert.equal(passSummary.data.success, true);
  assert.throws(() => mapNodeTestResults(passAbortEvents, [f], { cwd: dir }), {
    name: "EvidenceError",
    code: "contradictory_file_outcome",
  });
  const passAbortReceipt = buildReceiptPair({
    nodeEvents: passAbortEvents,
    nodeFiles: [f],
    nodeCwd: dir,
    nodeCollected: soloPlan.collected,
  });
  assert.throws(() => passAbortReceipt.encode(), {
    name: "EvidenceError",
    code: "contradictory_file_outcome",
  });

  // Subcase 4C: real 1:1 leaf aborted with signal in both default and isolation: "none".
  const leafAbortSource = `test(${JSON.stringify(f)}, { signal: AbortSignal.timeout(80) }, () => new Promise((r) => setTimeout(r, 1500)));\nimport { test } from "node:test";\n`;
  for (const runOpts of [{}, { isolation: "none" }]) {
    const realLeafAbortEvents = runRealNodeFiles(
      dir,
      { [f]: leafAbortSource },
      runOpts,
    );
    const mapped4C = mapNodeTestResults(realLeafAbortEvents, [f], {
      cwd: dir,
      ...runOpts,
    });
    assert.deepEqual(mapped4C.tests, [
      { file: f, namePath: [f], status: "failed" },
    ]);
    assert.deepEqual(mapped4C.files, [{ file: f, status: "failed" }]);
    const verdict4C = verifyReport(soloPlan.snapshot, mapped4C, "failed");
    assert.equal(verdict4C.failed, 1);
    assert.ok(!verdict4C.issues.includes("duplicate_test"));
  }

  // Subcase 4D: unpaired post-summary testAborted throws unpaired_terminal_event;
  // duplicated post-summary [test:start, test:fail] throws post_summary_test_event.
  const unpairedAbort = abortEvents.filter((event) => event !== wrapperStart);
  assert.throws(() => mapNodeTestResults(unpairedAbort, [f], { cwd: dir }), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });
  const duplicatedAbort = abortEvents.flatMap((event) =>
    event === wrapperFail
      ? [event, structuredClone(wrapperStart), structuredClone(wrapperFail)]
      : [event],
  );
  assert.throws(() => mapNodeTestResults(duplicatedAbort, [f], { cwd: dir }), {
    name: "EvidenceError",
    code: "post_summary_test_event",
  });
});

test("concurrent cross-parent same-location enqueue ordering stays valid while nested same-parent suite spoofing stays rejected", async (t) => {
  const dir = createFixtureDir(t);
  const absF = join(dir, nodeFile);
  const collected = collectNodeTestIdentities(
    [
      {
        file: absF,
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "right",
                children: [
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "leaf" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });

  // Normal concurrent cross-parent case: right suite "A" enqueues before left test "A"
  // at identical 2:21, while left test "A" starts and passes before right suite "A".
  const normalSource = [
    `import {describe,it,before} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{`,
    `describe("left",()=>{before(()=>new Promise(r=>setTimeout(r,30)));mk(it,"A",()=>{});});`,
    `describe("right",()=>mk(describe,"A",()=>it("leaf",()=>{})));`,
    `});`,
  ].join("\n");
  const normalEvents = runRealNodeFile(dir, `${normalSource}\n`);
  const enqueuedAs = normalEvents.filter(
    (event) => event.type === "test:enqueue" && event.data?.name === "A",
  );
  assert.deepEqual(
    enqueuedAs.map((event) => ({
      type: event.data.type,
      line: event.data.line,
      column: event.data.column,
    })),
    [
      { type: "suite", line: 2, column: 21 },
      { type: "test", line: 2, column: 21 },
    ],
  );
  const terminalAs = normalEvents.filter(
    (event) =>
      (event.type === "test:pass" || event.type === "test:fail") &&
      event.data?.name === "A",
  );
  assert.deepEqual(
    terminalAs.map((event) => event.data?.details?.type),
    ["test", "suite"],
  );

  for (const [label, events] of [
    ["raw", normalEvents],
    ["json-roundtrip", JSON.parse(JSON.stringify(normalEvents))],
  ]) {
    const mapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        { file: nodeFile, namePath: ["outer", "left", "A"], status: "passed" },
        {
          file: nodeFile,
          namePath: ["outer", "right", "A", "leaf"],
          status: "passed",
        },
      ],
      label,
    );
    assert.deepEqual(
      mapped.files,
      [{ file: nodeFile, status: "passed" }],
      label,
    );
    const verdict = verifyReport(snapshot, mapped);
    assert.deepEqual(
      verdict,
      {
        offlinePassed: true,
        expected: 2,
        executed: 2,
        passed: 2,
        failed: 0,
        skipped: 0,
        todo: 0,
        cancelled: 0,
        missing: { modules: [], files: [], tests: [] },
        issues: [],
      },
      label,
    );
    const receiptPair = buildReceiptPair({
      nodeEvents: events,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, true, label);
    assert.equal(receipt.passed, 4, label);
    assert.deepEqual(receipt.issues, [], label);
  }

  // before() throws: left test "A" has no enqueue entry, yet remains cancelled while right leaf passes.
  const throwSource = normalSource.replace(
    `new Promise(r=>setTimeout(r,30))`,
    `{throw Error()}`,
  );
  const throwEvents = runRealNodeFile(dir, `${throwSource}\n`);
  assert.deepEqual(
    throwEvents
      .filter(
        (event) => event.type === "test:enqueue" && event.data?.name === "A",
      )
      .map((event) => event.data.type),
    ["suite"],
  );
  for (const [label, events] of [
    ["raw", throwEvents],
    ["json-roundtrip", JSON.parse(JSON.stringify(throwEvents))],
  ]) {
    const mapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        {
          file: nodeFile,
          namePath: ["outer", "left", "A"],
          status: "cancelled",
        },
        {
          file: nodeFile,
          namePath: ["outer", "right", "A", "leaf"],
          status: "passed",
        },
      ],
      label,
    );
    assert.deepEqual(
      mapped.files,
      [{ file: nodeFile, status: "failed" }],
      label,
    );
    const verdict = verifyReport(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.cancelled, 1, label);
    assert.equal(verdict.passed, 1, label);
    const receiptPair = buildReceiptPair({
      nodeEvents: events,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.cancelled, 1, label);
    assert.equal(receipt.passed, 3, label);
  }

  // Nested same-parent helper spoofing (suite "A" pass masquerading as leaf "A") must still be rejected.
  const nestedSpoofBody = `
describe("s", () => {
  describe("A", () => it("B", () => {}));
  test("A", () => {});
});
`;
  const nestedSpoofPlan = await collectFromDeclarations(dir, nestedSpoofBody);
  const nestedSpoofSource = [
    `import { describe, it, test } from "node:test";`,
    `const mk = (fn, n, cb) => fn(n, cb);`,
    `describe("s", () => {`,
    `  mk(describe, "A", () => it("B", () => {}));`,
    `  mk(test, "A", () => {});`,
    `});`,
  ].join("\n");
  const nestedSpoofEvents = runRealNodeFile(dir, `${nestedSpoofSource}\n`);
  const nestedNormal = mapNodeTestResults(nestedSpoofEvents, [nodeFile], {
    cwd: dir,
  });
  assert.equal(verifyReport(nestedSpoofPlan.snapshot, nestedNormal).passed, 2);
  const nestedSuitePass = nestedSpoofEvents.find(
    (event) =>
      event.type === "test:pass" &&
      event.data?.name === "A" &&
      event.data?.details?.type === "suite",
  );
  const nestedLeafStart = nestedSpoofEvents.filter(
    (event) => event.type === "test:start" && event.data?.name === "A",
  )[1];
  assert.ok(nestedSuitePass && nestedLeafStart);
  const forgedNested = nestedSpoofEvents.filter(
    (event) => event !== nestedSuitePass && event !== nestedLeafStart,
  );
  assert.throws(
    () => mapNodeTestResults(forgedNested, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
  );
  const forgedNestedReceipt = buildReceiptPair({
    nodeEvents: forgedNested,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: nestedSpoofPlan.collected,
  });
  assert.throws(() => forgedNestedReceipt.encode(), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });
});

test("cloned cross-parent pass events are rejected by per-parent testNumber and enqueue/complete source checks", async (t) => {
  const dir = createFixtureDir(t);

  // Subcase 2(a): duplicate testNumber within the same parent (left>B=#1 and left>A cloned=#1).
  const body2A = `for(const n of ["left","right"])describe(n,()=>{if(n==="left")it("B",()=>{});it("A",()=>{})});`;
  const source2A = `import {describe,it} from "node:test";\n${body2A}\n`;
  const plan2A = await collectFromDeclarations(dir, body2A);
  const events2A = runRealNodeFile(dir, source2A);

  const normal2AMapped = mapNodeTestResults(events2A, [nodeFile], { cwd: dir });
  assert.equal(normal2AMapped.tests.length, 3);
  assert.equal(
    verifyReport(plan2A.snapshot, normal2AMapped).offlinePassed,
    true,
  );
  const normal2AReceipt = buildReceiptPair({
    nodeEvents: events2A,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan2A.collected,
  });
  const normal2AReceiptResult = normal2AReceipt.verify(
    normal2AReceipt.encode(),
  );
  assert.equal(normal2AReceiptResult.offlinePassed, true);
  assert.equal(normal2AReceiptResult.passed, 5);

  const [leftPass2A, rightPass2A] = events2A.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.ok(leftPass2A && rightPass2A);
  assert.equal(leftPass2A.data.testNumber, 2);
  assert.equal(rightPass2A.data.testNumber, 1);
  assert.equal(leftPass2A.data.line, rightPass2A.data.line);
  assert.equal(leftPass2A.data.column, rightPass2A.data.column);

  const swapped2A = events2A.map((event) =>
    event === leftPass2A ? structuredClone(rightPass2A) : event,
  );
  assert.throws(() => mapNodeTestResults(swapped2A, [nodeFile], { cwd: dir }), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });
  const swapped2AReceipt = buildReceiptPair({
    nodeEvents: swapped2A,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan2A.collected,
  });
  assert.throws(() => swapped2AReceipt.encode(), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });

  // Subcase 2(b): deleting left>A test:start line/column keeps valid stream passing,
  // but cloned right>A pass (3:22) contradicts left>A enqueue/complete (2:21).
  const body2B = `describe("left",()=>it("A",()=>{}));\ndescribe("right",()=>it("A",()=>{}));`;
  const source2B = `import {describe,it} from "node:test";\n${body2B}\n`;
  const plan2B = await collectFromDeclarations(dir, body2B);
  const events2B = runRealNodeFile(dir, source2B);
  const leftStart2B = events2B.find(
    (event) => event.type === "test:start" && event.data?.name === "A",
  );
  const [leftPass2B, rightPass2B] = events2B.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.ok(leftStart2B && leftPass2B && rightPass2B);
  const withoutStartCoords = events2B.map((event) => {
    if (event !== leftStart2B) return event;
    const copy = structuredClone(event);
    delete copy.data.line;
    delete copy.data.column;
    return copy;
  });
  const unswapped2BMapped = mapNodeTestResults(withoutStartCoords, [nodeFile], {
    cwd: dir,
  });
  assert.equal(
    verifyReport(plan2B.snapshot, unswapped2BMapped).offlinePassed,
    true,
  );
  const unswapped2BReceipt = buildReceiptPair({
    nodeEvents: withoutStartCoords,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan2B.collected,
  });
  const unswapped2BReceiptResult = unswapped2BReceipt.verify(
    unswapped2BReceipt.encode(),
  );
  assert.equal(unswapped2BReceiptResult.offlinePassed, true);
  assert.equal(unswapped2BReceiptResult.passed, 4);

  const swapped2B = withoutStartCoords.map((event, index) =>
    events2B[index] === leftPass2B ? structuredClone(rightPass2B) : event,
  );
  assert.throws(() => mapNodeTestResults(swapped2B, [nodeFile], { cwd: dir }), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });
  const swapped2BReceipt = buildReceiptPair({
    nodeEvents: swapped2B,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan2B.collected,
  });
  assert.throws(() => swapped2BReceipt.encode(), {
    name: "EvidenceError",
    code: "unpaired_terminal_event",
  });

  // Positive controls: deleting test:complete, testNumber, or all coordinates on valid streams still passes.
  const withoutComplete = events2A.filter(
    (event) => event.type !== "test:complete",
  );
  assert.equal(
    verifyReport(
      plan2A.snapshot,
      mapNodeTestResults(withoutComplete, [nodeFile], { cwd: dir }),
    ).offlinePassed,
    true,
  );
  const withoutTestNumber = events2A.map((event) => {
    if (event.data?.testNumber === undefined) return event;
    const copy = structuredClone(event);
    delete copy.data.testNumber;
    return copy;
  });
  assert.equal(
    verifyReport(
      plan2A.snapshot,
      mapNodeTestResults(withoutTestNumber, [nodeFile], { cwd: dir }),
    ).offlinePassed,
    true,
  );
  const withoutCoords = events2B.map((event) => {
    if (
      event.type === "test:enqueue" &&
      event.data?.nesting === 0 &&
      event.data?.line === 1 &&
      event.data?.column === 1
    ) {
      return event;
    }
    if (event.data?.line === undefined && event.data?.column === undefined) {
      return event;
    }
    const copy = structuredClone(event);
    delete copy.data.line;
    delete copy.data.column;
    return copy;
  });
  assert.equal(
    verifyReport(
      plan2B.snapshot,
      mapNodeTestResults(withoutCoords, [nodeFile], { cwd: dir }),
    ).offlinePassed,
    true,
  );
});

test("orphan nested test:start cannot inherit a closed parent name while valid nesting, cancellation and file isolation remain intact", async (t) => {
  const dir = createFixtureDir(t);
  const plan = await collectFromDeclarations(
    dir,
    `describe("left", () => it("A", () => {}));`,
  );
  const source = [
    `import {describe,it} from "node:test";`,
    `describe("left",()=>{});`,
    `describe("right",()=>it("A",()=>{}));`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Unmodified stream reports missing_test (left>A) and unexpected_test (right>A).
  const normalMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(normalMapped.tests, [
    { file: nodeFile, namePath: ["right", "A"], status: "passed" },
  ]);
  const normalVerdict = verifyReport(plan.snapshot, normalMapped);
  assert.equal(normalVerdict.offlinePassed, false);
  assert.deepEqual(normalVerdict.issues, ["missing_test", "unexpected_test"]);

  // Stripping right's test:start and test:pass leaves A orphaned after left already closed.
  const orphanEvents = events.filter(
    (event) =>
      !(
        (event.type === "test:start" || event.type === "test:pass") &&
        event.data?.name === "right"
      ),
  );
  assert.throws(
    () => mapNodeTestResults(orphanEvents, [nodeFile], { cwd: dir }),
    { name: "EvidenceError", code: "orphan_test_start" },
  );
  const orphanReceipt = buildReceiptPair({
    nodeEvents: orphanEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: plan.collected,
  });
  assert.throws(() => orphanReceipt.encode(), {
    name: "EvidenceError",
    code: "orphan_test_start",
  });

  // Positive/isolation controls: interrupted child defaults to failed, before()-cancelled child stays cancelled,
  // same-named suites stay distinct, and an open parent in file 1 cannot parent an orphan nesting:1 start in file 2.
  const interrupted = events.filter(
    (event) => !(event.type === "test:pass" && event.data?.name === "A"),
  );
  const interruptedMapped = mapNodeTestResults(interrupted, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(interruptedMapped.tests, [
    { file: nodeFile, namePath: ["right", "A"], status: "failed" },
  ]);

  const otherFile = `${root}/node-terminal-other.test.mjs`;
  const absF1 = join(dir, nodeFile);
  const absF2 = join(dir, otherFile);
  const crossFileOrphan = [
    {
      type: "test:enqueue",
      data: { file: absF1, name: "s", nesting: 0, type: "suite" },
    },
    { type: "test:start", data: { file: absF1, name: "s", nesting: 0 } },
    {
      type: "test:enqueue",
      data: { file: absF2, name: "A", nesting: 1, type: "test" },
    },
    { type: "test:start", data: { file: absF2, name: "A", nesting: 1 } },
    {
      type: "test:pass",
      data: { file: absF2, name: "A", nesting: 1, details: { type: "test" } },
    },
    { type: "test:summary", data: { file: absF2, success: true } },
    {
      type: "test:pass",
      data: { file: absF1, name: "s", nesting: 0, details: { type: "suite" } },
    },
    { type: "test:summary", data: { file: absF1, success: true } },
  ];
  assert.throws(
    () =>
      mapNodeTestResults(crossFileOrphan, [nodeFile, otherFile], { cwd: dir }),
    { name: "EvidenceError", code: "orphan_test_start" },
  );
});

test("nested forged terminal missing testNumber is still rejected against test:complete childIndex", async (t) => {
  const dir = createFixtureDir(t);
  const nestedSpoofBody = `
describe("s", () => {
  describe("A", () => it("B", () => {}));
  test("A", () => {});
});
`;
  const nestedSpoofPlan = await collectFromDeclarations(dir, nestedSpoofBody);
  const nestedSpoofSource = [
    `import { describe, it, test } from "node:test";`,
    `const mk = (fn, n, cb) => fn(n, cb);`,
    `describe("s", () => {`,
    `  mk(describe, "A", () => it("B", () => {}));`,
    `  mk(test, "A", () => {});`,
    `});`,
  ].join("\n");
  const nestedSpoofEvents = runRealNodeFile(dir, `${nestedSpoofSource}\n`);
  const nestedSuitePass = nestedSpoofEvents.find(
    (event) =>
      event.type === "test:pass" &&
      event.data?.name === "A" &&
      event.data?.details?.type === "suite",
  );
  const nestedLeafStart = nestedSpoofEvents.filter(
    (event) => event.type === "test:start" && event.data?.name === "A",
  )[1];
  const nestedLeafPass = nestedSpoofEvents.find(
    (event) =>
      event.type === "test:pass" &&
      event.data?.name === "A" &&
      event.data?.details?.type === "test",
  );
  assert.ok(nestedSuitePass && nestedLeafStart && nestedLeafPass);
  const forgedNestedNoTestNumber = nestedSpoofEvents
    .filter((event) => event !== nestedSuitePass && event !== nestedLeafStart)
    .map((event) => {
      if (event !== nestedLeafPass) return event;
      const copy = structuredClone(event);
      delete copy.data.testNumber;
      return copy;
    });
  for (const [label, events] of [
    ["raw", forgedNestedNoTestNumber],
    ["json-roundtrip", JSON.parse(JSON.stringify(forgedNestedNoTestNumber))],
  ]) {
    assert.throws(
      () => mapNodeTestResults(events, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
    const receiptPair = buildReceiptPair({
      nodeEvents: events,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: nestedSpoofPlan.collected,
    });
    assert.throws(
      () => receiptPair.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
  }

  // Positive control: intact start/pass stream with testNumber removed only from test:pass still passes.
  const intactNoTerminalNumbers = nestedSpoofEvents.map((event) => {
    if (event.type !== "test:pass" || event.data?.testNumber === undefined) {
      return event;
    }
    const copy = structuredClone(event);
    delete copy.data.testNumber;
    return copy;
  });
  const intactMapped = mapNodeTestResults(intactNoTerminalNumbers, [nodeFile], {
    cwd: dir,
  });
  const intactVerdict = verifyReport(nestedSpoofPlan.snapshot, intactMapped);
  assert.equal(intactVerdict.offlinePassed, true);
  assert.equal(intactVerdict.passed, 2);
  assert.deepEqual(intactVerdict.issues, []);
  const intactReceipt = buildReceiptPair({
    nodeEvents: intactNoTerminalNumbers,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: nestedSpoofPlan.collected,
  });
  const intactReceiptResult = intactReceipt.verify(intactReceipt.encode());
  assert.equal(intactReceiptResult.offlinePassed, true);
  assert.equal(intactReceiptResult.passed, 4);

  // Positive control: cross-parent reverse enqueue with terminal testNumbers removed still passes 2/2.
  const reverseCollected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "right",
                children: [
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "leaf" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const reverseSnapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: reverseCollected,
    missingModules: [],
  });
  const reverseSource = [
    `import {describe,it,before} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{`,
    `describe("left",()=>{before(()=>new Promise(r=>setTimeout(r,30)));mk(it,"A",()=>{});});`,
    `describe("right",()=>mk(describe,"A",()=>it("leaf",()=>{})));`,
    `});`,
  ].join("\n");
  const reverseNoTerminalNumbers = runRealNodeFile(
    dir,
    `${reverseSource}\n`,
  ).map((event) => {
    if (event.type !== "test:pass" || event.data?.testNumber === undefined) {
      return event;
    }
    const copy = structuredClone(event);
    delete copy.data.testNumber;
    return copy;
  });
  const reverseVerdict = verifyReport(
    reverseSnapshot,
    mapNodeTestResults(reverseNoTerminalNumbers, [nodeFile], { cwd: dir }),
  );
  assert.equal(reverseVerdict.offlinePassed, true);
  assert.equal(reverseVerdict.passed, 2);
});

test("concurrent before()-cancelled child does not exhaust sibling parent's sole test:enqueue", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "right",
                children: [{ type: "test", name: "A" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,before} from "node:test";`,
    `describe("outer",{concurrency:true},()=>{for(const name of ["left","right"])describe(name,()=>{if(name==="left")before(()=>{throw Error("boom")});it("A",()=>{});});});`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);
  assert.deepEqual(
    events
      .filter(
        (event) => event.type === "test:enqueue" && event.data?.name === "A",
      )
      .map((event) => event.data.type),
    ["test"],
  );
  for (const [label, stream] of [
    ["raw", events],
    ["json-roundtrip", JSON.parse(JSON.stringify(events))],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        {
          file: nodeFile,
          namePath: ["outer", "left", "A"],
          status: "cancelled",
        },
        { file: nodeFile, namePath: ["outer", "right", "A"], status: "passed" },
      ],
      label,
    );
    assert.deepEqual(
      mapped.files,
      [{ file: nodeFile, status: "failed" }],
      label,
    );
    const verdict = verifyReport(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.expected, 2, label);
    assert.equal(verdict.executed, 1, label);
    assert.equal(verdict.passed, 1, label);
    assert.equal(verdict.cancelled, 1, label);
    assert.equal(verdict.failed, 0, label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.passed, 3, label);
    assert.equal(receipt.cancelled, 1, label);
    assert.equal(receipt.failed, 0, label);
  }

  // Positive control: removing the throwing before() passes 2/2 and receipt 4/4.
  const okSource = [
    `import {describe,it} from "node:test";`,
    `describe("outer",{concurrency:true},()=>{for(const name of ["left","right"])describe(name,()=>{it("A",()=>{});});});`,
  ].join("\n");
  const okEvents = runRealNodeFile(dir, `${okSource}\n`);
  const okVerdict = verifyReport(
    snapshot,
    mapNodeTestResults(okEvents, [nodeFile], { cwd: dir }),
  );
  assert.equal(okVerdict.offlinePassed, true);
  assert.equal(okVerdict.passed, 2);
  assert.deepEqual(okVerdict.issues, []);
  const okReceipt = buildReceiptPair({
    nodeEvents: okEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const okReceiptResult = okReceipt.verify(okReceipt.encode());
  assert.equal(okReceiptResult.offlinePassed, true);
  assert.equal(okReceiptResult.passed, 4);

  // Negative control: extra unpaired cancelled or pass terminal is still rejected.
  const leftCancelled = events.find(
    (event) => event.type === "test:fail" && event.data?.name === "A",
  );
  const rightPass = events.find(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.ok(leftCancelled && rightPass);
  for (const [label, extra] of [
    ["extra-cancelled", structuredClone(leftCancelled)],
    ["extra-pass", structuredClone(rightPass)],
  ]) {
    const withExtra = [...events, extra];
    assert.throws(
      () => mapNodeTestResults(withExtra, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
    const extraReceipt = buildReceiptPair({
      nodeEvents: withExtra,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    assert.throws(
      () => extraReceipt.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
  }
});

test("cross-parent borrowed pass events conflicting with skip or todo flags are rejected", async (t) => {
  const dir = createFixtureDir(t);
  const plan = await collectFromDeclarations(
    dir,
    `for(const n of ["left","right"])describe(n,()=>it("A",()=>{}));`,
  );

  for (const flag of ["skip", "todo"]) {
    for (const flaggedSide of ["left", "right"]) {
      const label = `${flag}-${flaggedSide}`;
      const source = [
        `import {describe,it} from "node:test";`,
        `for(const n of ["left","right"])describe(n,()=>it("A",{${flag}:n===${JSON.stringify(flaggedSide)}},()=>{}));`,
      ].join("\n");
      const events = runRealNodeFile(dir, `${source}\n`);

      // Normal unmodified stream reports 1 passed and 1 skipped/todo.
      const normalMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
      const normalVerdict = verifyReport(plan.snapshot, normalMapped, "failed");
      assert.equal(normalVerdict.offlinePassed, false, label);
      assert.equal(normalVerdict.passed, 1, label);
      assert.equal(
        normalVerdict[flag === "skip" ? "skipped" : "todo"],
        1,
        label,
      );
      const normalReceipt = buildReceiptPair({
        nodeEvents: events,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: plan.collected,
      });
      const normalReceiptResult = normalReceipt.verify(normalReceipt.encode());
      assert.equal(normalReceiptResult.offlinePassed, false, label);
      assert.equal(normalReceiptResult.passed, 3, label);

      // Positive control: stripping test:complete on an unmodified flagged run still reports 1 passed + 1 skipped/todo.
      const noComplete = events.filter(
        (event) => event.type !== "test:complete",
      );
      const noCompleteVerdict = verifyReport(
        plan.snapshot,
        mapNodeTestResults(noComplete, [nodeFile], { cwd: dir }),
        "failed",
      );
      assert.equal(
        noCompleteVerdict.offlinePassed,
        false,
        `${label}-no-complete`,
      );
      assert.equal(noCompleteVerdict.passed, 1, `${label}-no-complete`);
      assert.equal(
        noCompleteVerdict[flag === "skip" ? "skipped" : "todo"],
        1,
        `${label}-no-complete`,
      );

      // Replace the flagged A's terminal with a clone of the unflagged normal pass (keeping the original unflagged pass).
      const aPasses = events.filter(
        (event) => event.type === "test:pass" && event.data?.name === "A",
      );
      assert.equal(aPasses.length, 2, label);
      const flaggedPass = aPasses.find((event) =>
        Object.hasOwn(event.data, flag),
      );
      const unflaggedPass = aPasses.find(
        (event) => !Object.hasOwn(event.data, flag),
      );
      assert.ok(flaggedPass && unflaggedPass, label);
      const forged = events.map((event) =>
        event === flaggedPass ? structuredClone(unflaggedPass) : event,
      );
      for (const [mode, stream] of [
        ["raw", forged],
        ["json-roundtrip", JSON.parse(JSON.stringify(forged))],
      ]) {
        assert.throws(
          () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
          { name: "EvidenceError", code: "unpaired_terminal_event" },
          `${label}-${mode}`,
        );
        const receiptPair = buildReceiptPair({
          nodeEvents: stream,
          nodeFiles: [nodeFile],
          nodeCwd: dir,
          nodeCollected: plan.collected,
        });
        assert.throws(
          () => receiptPair.encode(),
          { name: "EvidenceError", code: "unpaired_terminal_event" },
          `${label}-${mode}`,
        );
      }

      // Defense-in-depth: even with test:complete stripped, per-file summary counts reject the forged 2/2 pass.
      const forgedNoComplete = forged.filter(
        (event) => event.type !== "test:complete",
      );
      assert.throws(
        () => mapNodeTestResults(forgedNoComplete, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "contradictory_file_outcome" },
        `${label}-no-complete-forged`,
      );
      const forgedNoCompleteReceipt = buildReceiptPair({
        nodeEvents: forgedNoComplete,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: plan.collected,
      });
      assert.throws(
        () => forgedNoCompleteReceipt.encode(),
        { name: "EvidenceError", code: "contradictory_file_outcome" },
        `${label}-no-complete-forged`,
      );
    }
  }

  // Concurrent duplicate-test:complete variant: left delays in before() with skip:true, right passes normally.
  const concCollected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "right",
                children: [{ type: "test", name: "A" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const concSnapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: concCollected,
    missingModules: [],
  });
  const concSkipSource = [
    `import {describe,it,before} from "node:test";`,
    `describe("outer",{concurrency:true},()=>{`,
    `for(const n of ["left","right"])describe(n,()=>{`,
    `if(n==="left")before(()=>new Promise(r=>setTimeout(r,30)));`,
    `it("A",{skip:n==="left"},()=>{});`,
    `});`,
    `});`,
  ].join("\n");
  const concSkipEvents = runRealNodeFile(dir, `${concSkipSource}\n`);
  const concNormalMapped = mapNodeTestResults(concSkipEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(concNormalMapped.tests, [
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "skipped" },
    { file: nodeFile, namePath: ["outer", "right", "A"], status: "passed" },
  ]);
  const concPasses = concSkipEvents.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  const concLeftPass = concPasses.find((event) =>
    Object.hasOwn(event.data, "skip"),
  );
  const concRightPass = concPasses.find(
    (event) => !Object.hasOwn(event.data, "skip"),
  );
  assert.ok(concLeftPass && concRightPass);
  const concForged = concSkipEvents.map((event) =>
    event === concLeftPass ? structuredClone(concRightPass) : event,
  );
  assert.throws(
    () => mapNodeTestResults(concForged, [nodeFile], { cwd: dir }),
    { name: "EvidenceError" },
  );
  const concForgedReceipt = buildReceiptPair({
    nodeEvents: concForged,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: concCollected,
  });
  assert.throws(() => concForgedReceipt.encode(), { name: "EvidenceError" });

  // Concurrent unmodified normal run (may emit duplicate test:complete) still passes 2/2.
  const concOkSource = [
    `import {describe,it,before} from "node:test";`,
    `describe("outer",{concurrency:true},()=>{`,
    `for(const n of ["left","right"])describe(n,()=>{`,
    `if(n==="left")before(()=>new Promise(r=>setTimeout(r,30)));`,
    `it("A",()=>{});`,
    `});`,
    `});`,
  ].join("\n");
  const concOkEvents = runRealNodeFile(dir, `${concOkSource}\n`);
  const concOkVerdict = verifyReport(
    concSnapshot,
    mapNodeTestResults(concOkEvents, [nodeFile], { cwd: dir }),
  );
  assert.equal(concOkVerdict.offlinePassed, true);
  assert.equal(concOkVerdict.passed, 2);
});

test("missing terminals on both same-location test and suite A preserve left>A failed without emitting fake suite case", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "right",
                children: [
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "leaf" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const normalSource = [
    `import {describe,it,before} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{`,
    `describe("left",()=>{before(()=>new Promise(r=>setTimeout(r,30)));mk(it,"A",()=>{});});`,
    `describe("right",()=>mk(describe,"A",()=>it("leaf",()=>{})));`,
    `});`,
  ].join("\n");
  const normalEvents = runRealNodeFile(dir, `${normalSource}\n`);
  assert.deepEqual(
    normalEvents
      .filter(
        (event) => event.type === "test:enqueue" && event.data?.name === "A",
      )
      .map((event) => event.data.type),
    ["suite", "test"],
  );
  const missingBothAPasses = normalEvents.filter(
    (event) => !(event.type === "test:pass" && event.data?.name === "A"),
  );
  for (const [label, stream] of [
    ["raw", missingBothAPasses],
    ["json-roundtrip", JSON.parse(JSON.stringify(missingBothAPasses))],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
        {
          file: nodeFile,
          namePath: ["outer", "right", "A", "leaf"],
          status: "passed",
        },
      ],
      label,
    );
    const verdict = verifyReport(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.expected, 2, label);
    assert.equal(verdict.executed, 2, label);
    assert.equal(verdict.passed, 1, label);
    assert.equal(verdict.failed, 1, label);
    assert.deepEqual(
      verdict.missing,
      { modules: [], files: [], tests: [] },
      label,
    );
    assert.ok(!verdict.issues.includes("missing_test"), label);
    assert.ok(!verdict.issues.includes("unexpected_test"), label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.passed, 3, label);
    assert.equal(receipt.failed, 1, label);
    assert.ok(!receipt.issues.includes("missing_test"), label);
    assert.ok(!receipt.issues.includes("unexpected_test"), label);
  }

  // Positive control: removing only left test A's pass keeps left>A failed and right>A>leaf passed.
  const leftAPass = normalEvents.find(
    (event) =>
      event.type === "test:pass" &&
      event.data?.name === "A" &&
      event.data?.details?.type === "test",
  );
  assert.ok(leftAPass);
  const missingLeftOnly = normalEvents.filter((event) => event !== leftAPass);
  const leftOnlyMapped = mapNodeTestResults(missingLeftOnly, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(leftOnlyMapped.tests, [
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
    {
      file: nodeFile,
      namePath: ["outer", "right", "A", "leaf"],
      status: "passed",
    },
  ]);
});

test("closed parent's delayed leaf pass cannot borrow a later same-named suite's start", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "s",
            children: [{ type: "test", name: "A" }],
          },
          {
            type: "suite",
            name: "s",
            children: [
              {
                type: "suite",
                name: "A",
                children: [{ type: "test", name: "B" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,test,before} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("s",()=>mk(it,"A",()=>{}));describe("s",()=>mk(describe,"A",()=>it("B",()=>{})));`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Control 1: unmodified stream passes 2/2 and receipt 4/4.
  const okMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(okMapped.tests, [
    { file: nodeFile, namePath: ["s", "A"], status: "passed" },
    { file: nodeFile, namePath: ["s", "A", "B"], status: "passed" },
  ]);
  const okVerdict = verifyReport(snapshot, okMapped);
  assert.equal(okVerdict.offlinePassed, true);
  assert.equal(okVerdict.passed, 2);
  assert.deepEqual(okVerdict.issues, []);
  const okReceipt = buildReceiptPair({
    nodeEvents: events,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const okReceiptResult = okReceipt.verify(okReceipt.encode());
  assert.equal(okReceiptResult.offlinePassed, true);
  assert.equal(okReceiptResult.passed, 4);
  assert.deepEqual(okReceiptResult.issues, []);

  // Control 2: removing only l marks s>A failed and keeps s>A>B passed.
  const passes = events.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(passes.length, 2);
  const [l, r] = passes;
  const removedLeftOnly = events.filter((event) => event !== l);
  const removedMapped = mapNodeTestResults(removedLeftOnly, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(removedMapped.tests, [
    { file: nodeFile, namePath: ["s", "A"], status: "failed" },
    { file: nodeFile, namePath: ["s", "A", "B"], status: "passed" },
  ]);
  const removedVerdict = verifyReport(snapshot, removedMapped, "failed");
  assert.equal(removedVerdict.offlinePassed, false);
  assert.equal(removedVerdict.passed, 1);
  assert.equal(removedVerdict.failed, 1);

  // Mutation: delay l to the position of r (raw and json-roundtrip).
  const delayed = events
    .filter((event) => event !== l)
    .map((event) => (event === r ? l : event));
  for (const [label, stream] of [
    ["delayed-raw", delayed],
    ["delayed-json-roundtrip", JSON.parse(JSON.stringify(delayed))],
    [
      "delayed-no-complete-raw",
      delayed.filter((event) => event.type !== "test:complete"),
    ],
    [
      "delayed-no-complete-json",
      JSON.parse(
        JSON.stringify(
          delayed.filter((event) => event.type !== "test:complete"),
        ),
      ),
    ],
  ]) {
    assert.throws(
      () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    assert.throws(
      () => receiptPair.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${label} (receipt)`,
    );
  }
});

test("concurrent sibling's duplicate test:complete cannot mask a missing child start or forged suite-as-test", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "B" }],
                  },
                  { type: "test", name: "A" },
                ],
              },
              {
                type: "suite",
                name: "right",
                children: [{ type: "test", name: "A" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,test,before} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{describe("left",()=>{before(()=>new Promise(r=>setTimeout(r,30)));mk(describe,"A",()=>it("B",()=>{}));mk(it,"A",()=>{});});describe("right",()=>mk(it,"A",()=>{}));});`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Control 1: unmodified stream (with native duplicate #1 test:complete for right A) passes 3/3 and receipt 5/5.
  const okMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(okMapped.tests, [
    { file: nodeFile, namePath: ["outer", "left", "A", "B"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "right", "A"], status: "passed" },
  ]);
  const okVerdict = verifyReport(snapshot, okMapped);
  assert.equal(okVerdict.offlinePassed, true);
  assert.equal(okVerdict.passed, 3);
  assert.deepEqual(okVerdict.issues, []);
  const okReceipt = buildReceiptPair({
    nodeEvents: events,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const okReceiptResult = okReceipt.verify(okReceipt.encode());
  assert.equal(okReceiptResult.offlinePassed, true);
  assert.equal(okReceiptResult.passed, 5);
  assert.deepEqual(okReceiptResult.issues, []);

  // Control 2: unmodified stream with testNumber stripped from test:pass events passes 3/3 and receipt 5/5.
  const noTermNum = events.map((event) => {
    if (event.type !== "test:pass" || event.data?.testNumber === undefined) {
      return event;
    }
    const copy = structuredClone(event);
    delete copy.data.testNumber;
    return copy;
  });
  const noTermNumVerdict = verifyReport(
    snapshot,
    mapNodeTestResults(noTermNum, [nodeFile], { cwd: dir }),
  );
  assert.equal(noTermNumVerdict.offlinePassed, true);
  assert.equal(noTermNumVerdict.passed, 3);
  const noTermNumReceipt = buildReceiptPair({
    nodeEvents: noTermNum,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  assert.equal(noTermNumReceipt.verify(noTermNumReceipt.encode()).passed, 5);

  // Control 3: concurrent cross-parent same #1 with native duplicate test:complete passes 2/2 and receipt 4/4.
  const twoCollected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "right",
                children: [{ type: "test", name: "A" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const twoSnapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: twoCollected,
    missingModules: [],
  });
  const twoEvents = runRealNodeFile(
    dir,
    [
      `import {describe,it,before} from "node:test";`,
      `describe("outer",{concurrency:true},()=>{describe("left",()=>{before(()=>new Promise(r=>setTimeout(r,30)));it("A",()=>{});});describe("right",()=>it("A",()=>{}));});`,
    ].join("\n") + "\n",
  );
  const twoVerdict = verifyReport(
    twoSnapshot,
    mapNodeTestResults(twoEvents, [nodeFile], { cwd: dir }),
  );
  assert.equal(twoVerdict.offlinePassed, true);
  assert.equal(twoVerdict.passed, 2);
  const twoReceipt = buildReceiptPair({
    nodeEvents: twoEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: twoCollected,
  });
  assert.equal(twoReceipt.verify(twoReceipt.encode()).passed, 4);

  const passes = events.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(passes.length, 3);
  const [x, y, z] = passes;
  const m = events.filter(
    (event) => event.type === "test:start" && event.data?.name === "A",
  )[1];
  assert.ok(x && y && z && m);

  // Variant 2A: replace left suite pass x with cloned right test pass z, removing left test start m and pass y.
  const variant2A = events
    .filter((event) => event !== m && event !== y)
    .map((event) => (event === x ? structuredClone(z) : event));
  const variant2ANoPlan = variant2A.filter(
    (event) => event.type !== "test:plan",
  );

  // Variant 2B: remove x and m, and strip only y.data.testNumber (round 5 finding 19 variant with concurrent sibling).
  const variant2B = events
    .filter((event) => event !== x && event !== m)
    .map((event) => {
      if (event !== y) return event;
      const copy = structuredClone(event);
      delete copy.data.testNumber;
      return copy;
    });

  for (const [label, stream] of [
    ["2A-raw", variant2A],
    ["2A-json-roundtrip", JSON.parse(JSON.stringify(variant2A))],
    ["2A-no-plan-raw", variant2ANoPlan],
    ["2A-no-plan-json-roundtrip", JSON.parse(JSON.stringify(variant2ANoPlan))],
    ["2B-raw", variant2B],
    ["2B-json-roundtrip", JSON.parse(JSON.stringify(variant2B))],
  ]) {
    assert.throws(
      () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    assert.throws(
      () => receiptPair.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${label} (receipt)`,
    );
  }
});

test("enqueued suite cancelled by parent timeout does not remain to swallow a later unfinished test", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "left",
            children: [
              {
                type: "suite",
                name: "A",
                children: [{ type: "test", name: "slow" }],
              },
            ],
          },
          {
            type: "suite",
            name: "right",
            children: [{ type: "test", name: "A" }],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,test,before} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("left",{timeout:50},()=>mk(describe,"A",()=>it("slow",()=>new Promise(r=>setTimeout(r,150)))));describe("right",()=>mk(it,"A",()=>{}));`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Control 1: unmodified stream keeps left>A>slow cancelled and right>A passed.
  const okMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(okMapped.tests, [
    {
      file: nodeFile,
      namePath: ["left", "A", "slow"],
      status: "cancelled",
    },
    { file: nodeFile, namePath: ["right", "A"], status: "passed" },
  ]);

  // Mutation: drop the single right A test:pass event.
  const missingRightPass = events.filter(
    (event) => !(event.type === "test:pass" && event.data?.name === "A"),
  );
  for (const [label, stream] of [
    ["raw", missingRightPass],
    ["json-roundtrip", JSON.parse(JSON.stringify(missingRightPass))],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        {
          file: nodeFile,
          namePath: ["left", "A", "slow"],
          status: "cancelled",
        },
        { file: nodeFile, namePath: ["right", "A"], status: "failed" },
      ],
      label,
    );
    const verdict = verifyReport(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.expected, 2, label);
    assert.equal(verdict.executed, 1, label);
    assert.equal(verdict.passed, 0, label);
    assert.equal(verdict.failed, 1, label);
    assert.equal(verdict.cancelled, 1, label);
    assert.deepEqual(
      verdict.missing,
      { modules: [], files: [], tests: [] },
      label,
    );
    assert.ok(!verdict.issues.includes("missing_test"), label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.passed, 2, label);
    assert.equal(receipt.failed, 1, label);
    assert.equal(receipt.cancelled, 1, label);
    assert.ok(!receipt.issues.includes("missing_test"), label);
  }

  // Control 2: concurrent outer wrapper variant still keeps slow cancelled and right>A failed.
  const concEvents = runRealNodeFile(
    dir,
    [
      `import {describe,it,test,before} from "node:test";`,
      `const mk=(fn,n,cb)=>fn(n,cb);`,
      `describe("outer",{concurrency:true},()=>{describe("left",{timeout:50},()=>mk(describe,"A",()=>it("slow",()=>new Promise(r=>setTimeout(r,150)))));describe("right",()=>mk(it,"A",()=>{}));});`,
    ].join("\n") + "\n",
  );
  const concMissingRight = concEvents.filter(
    (event) => !(event.type === "test:pass" && event.data?.name === "A"),
  );
  const concMapped = mapNodeTestResults(concMissingRight, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(concMapped.tests, [
    {
      file: nodeFile,
      namePath: ["outer", "left", "A", "slow"],
      status: "cancelled",
    },
    { file: nodeFile, namePath: ["outer", "right", "A"], status: "failed" },
  ]);
});

test("real test with subtest and child plan does not steal a later sibling suite enqueue when both terminals are missing", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "left",
            children: [
              { type: "test", name: "A" },
              {
                type: "suite",
                name: "A",
                children: [{ type: "test", name: "kid" }],
              },
            ],
          },
          {
            type: "suite",
            name: "right",
            children: [
              {
                type: "suite",
                name: "A",
                children: [{ type: "test", name: "leaf" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,test,before} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("left",()=>mk(it,"A",async t=>{await t.test("kid",()=>{})}));describe("right",()=>mk(describe,"A",()=>it("leaf",()=>{})));`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Control 1: unmodified stream passes all 3 cases and receipt 5/5.
  const okMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(okMapped.tests, [
    { file: nodeFile, namePath: ["left", "A"], status: "passed" },
    { file: nodeFile, namePath: ["left", "A", "kid"], status: "passed" },
    { file: nodeFile, namePath: ["right", "A", "leaf"], status: "passed" },
  ]);
  const okVerdict = verifyReport(snapshot, okMapped);
  assert.equal(okVerdict.offlinePassed, true);
  assert.equal(okVerdict.expected, 3);
  assert.equal(okVerdict.passed, 3);
  assert.equal(okVerdict.failed, 0);
  assert.deepEqual(okVerdict.issues, []);
  const okReceipt = buildReceiptPair({
    nodeEvents: events,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const okReceiptResult = okReceipt.verify(okReceipt.encode());
  assert.equal(okReceiptResult.offlinePassed, true);
  assert.equal(okReceiptResult.passed, 5);
  assert.equal(okReceiptResult.failed, 0);
  assert.deepEqual(okReceiptResult.issues, []);

  // Mutation: drop both A test:pass events.
  const missingBothAPasses = events.filter(
    (event) => !(event.type === "test:pass" && event.data?.name === "A"),
  );
  for (const [label, stream] of [
    ["raw", missingBothAPasses],
    ["json-roundtrip", JSON.parse(JSON.stringify(missingBothAPasses))],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        { file: nodeFile, namePath: ["left", "A"], status: "failed" },
        { file: nodeFile, namePath: ["left", "A", "kid"], status: "passed" },
        { file: nodeFile, namePath: ["right", "A", "leaf"], status: "passed" },
      ],
      label,
    );
    const verdict = verifyReport(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.expected, 3, label);
    assert.equal(verdict.executed, 3, label);
    assert.equal(verdict.passed, 2, label);
    assert.equal(verdict.failed, 1, label);
    assert.deepEqual(
      verdict.missing,
      { modules: [], files: [], tests: [] },
      label,
    );
    assert.ok(!verdict.issues.includes("missing_test"), label);
    assert.ok(!verdict.issues.includes("unexpected_test"), label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.passed, 4, label);
    assert.equal(receipt.failed, 1, label);
    assert.ok(!receipt.issues.includes("missing_test"), label);
    assert.ok(!receipt.issues.includes("unexpected_test"), label);
  }
});

test("concurrent duplicate test:complete cannot be reused across parents to replace a sibling's pass", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "right",
                children: [{ type: "test", name: "A" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{for(const name of ["left","right"]) describe(name,()=>it("A",async()=>{if(name==="left") await new Promise(r=>setTimeout(r,30));}));});`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Control 1: unmodified native duplicate-complete stream passes 2/2 and receipt 4/4.
  const okMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(okMapped.tests, [
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "right", "A"], status: "passed" },
  ]);
  const okVerdict = verifyReport(snapshot, okMapped);
  assert.equal(okVerdict.offlinePassed, true);
  assert.equal(okVerdict.passed, 2);
  assert.deepEqual(okVerdict.issues, []);
  const okReceipt = buildReceiptPair({
    nodeEvents: events,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const okReceiptResult = okReceipt.verify(okReceipt.encode());
  assert.equal(okReceiptResult.offlinePassed, true);
  assert.equal(okReceiptResult.passed, 4);
  assert.deepEqual(okReceiptResult.issues, []);

  const passes = events.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(passes.length, 2);
  const [l, r] = passes;

  // Control 2: removing only l marks outer>left>A failed and keeps outer>right>A passed.
  const missingLeft = events.filter((event) => event !== l);
  const missingLeftMapped = mapNodeTestResults(missingLeft, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(missingLeftMapped.tests, [
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
    { file: nodeFile, namePath: ["outer", "right", "A"], status: "passed" },
  ]);
  const missingLeftVerdict = verifyReport(
    snapshot,
    missingLeftMapped,
    "failed",
  );
  assert.equal(missingLeftVerdict.offlinePassed, false);
  assert.equal(missingLeftVerdict.passed, 1);
  assert.equal(missingLeftVerdict.failed, 1);
  const missingLeftReceipt = buildReceiptPair({
    nodeEvents: missingLeft,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const missingLeftReceiptResult = missingLeftReceipt.verify(
    missingLeftReceipt.encode(),
  );
  assert.equal(missingLeftReceiptResult.offlinePassed, false);
  assert.equal(missingLeftReceiptResult.passed, 3);
  assert.equal(missingLeftReceiptResult.failed, 1);

  // Control 3: identical duration_ms across both real A cases still passes 2/2 and receipt 4/4.
  const sameDuration = events.map((event) => {
    if (
      (event.type !== "test:complete" && event.type !== "test:pass") ||
      event.data?.name !== "A"
    ) {
      return event;
    }
    const copy = structuredClone(event);
    copy.data.details.duration_ms = 1.5;
    return copy;
  });
  const sameDurMapped = mapNodeTestResults(sameDuration, [nodeFile], {
    cwd: dir,
  });
  const sameDurVerdict = verifyReport(snapshot, sameDurMapped);
  assert.equal(sameDurVerdict.offlinePassed, true);
  assert.equal(sameDurVerdict.passed, 2);
  assert.deepEqual(sameDurVerdict.issues, []);
  const sameDurReceipt = buildReceiptPair({
    nodeEvents: sameDuration,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const sameDurReceiptResult = sameDurReceipt.verify(sameDurReceipt.encode());
  assert.equal(sameDurReceiptResult.offlinePassed, true);
  assert.equal(sameDurReceiptResult.passed, 4);
  assert.deepEqual(sameDurReceiptResult.issues, []);

  // Mutation: replace left pass l with a clone of right pass r.
  const forged = events.map((event) =>
    event === l ? structuredClone(r) : event,
  );
  for (const [label, stream] of [
    ["raw", forged],
    ["json-roundtrip", JSON.parse(JSON.stringify(forged))],
  ]) {
    assert.throws(
      () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    assert.throws(
      () => receiptPair.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${label} (receipt)`,
    );
  }
});

test("concurrent mixed-enqueue closed parent's delayed leaf pass cannot borrow a sibling suite's start", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "s",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "s",
                children: [
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "B" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{describe("s",()=>mk(it,"A",()=>{}));describe("s",()=>mk(describe,"A",()=>it("B",()=>new Promise(r=>setTimeout(r,50)))));});`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Control 1: unmodified stream passes 2/2 and receipt 4/4.
  const okMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(okMapped.tests, [
    { file: nodeFile, namePath: ["outer", "s", "A"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "s", "A", "B"], status: "passed" },
  ]);
  const okVerdict = verifyReport(snapshot, okMapped);
  assert.equal(okVerdict.offlinePassed, true);
  assert.equal(okVerdict.passed, 2);
  assert.deepEqual(okVerdict.issues, []);
  const okReceipt = buildReceiptPair({
    nodeEvents: events,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const okReceiptResult = okReceipt.verify(okReceipt.encode());
  assert.equal(okReceiptResult.offlinePassed, true);
  assert.equal(okReceiptResult.passed, 4);
  assert.deepEqual(okReceiptResult.issues, []);

  const passes = events.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(passes.length, 2);
  const [l, r] = passes;

  // Control 2: removing only l marks outer>s>A failed and keeps outer>s>A>B passed.
  const missingLeft = events.filter((event) => event !== l);
  const missingLeftMapped = mapNodeTestResults(missingLeft, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(missingLeftMapped.tests, [
    { file: nodeFile, namePath: ["outer", "s", "A"], status: "failed" },
    { file: nodeFile, namePath: ["outer", "s", "A", "B"], status: "passed" },
  ]);
  const missingLeftVerdict = verifyReport(
    snapshot,
    missingLeftMapped,
    "failed",
  );
  assert.equal(missingLeftVerdict.offlinePassed, false);
  assert.equal(missingLeftVerdict.passed, 1);
  assert.equal(missingLeftVerdict.failed, 1);
  const missingLeftReceipt = buildReceiptPair({
    nodeEvents: missingLeft,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const missingLeftReceiptResult = missingLeftReceipt.verify(
    missingLeftReceipt.encode(),
  );
  assert.equal(missingLeftReceiptResult.offlinePassed, false);
  assert.equal(missingLeftReceiptResult.passed, 3);
  assert.equal(missingLeftReceiptResult.failed, 1);

  // Mutation: move left pass l into right suite pass r's position.
  const delayed = events
    .filter((event) => event !== l)
    .map((event) => (event === r ? l : event));
  for (const [label, stream] of [
    ["raw", delayed],
    ["json-roundtrip", JSON.parse(JSON.stringify(delayed))],
  ]) {
    assert.throws(
      () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    assert.throws(
      () => receiptPair.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${label} (receipt)`,
    );
  }
});

test("concurrent reverse-order completion with missing left terminal preserves right's skip or pass complete", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "right",
                children: [{ type: "test", name: "A" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });

  // Variant A: right case skips.
  const skipSource = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{for(const name of ["left","right"]) describe(name,()=>{if(name==="left")before(()=>new Promise(r=>setTimeout(r,30)));it("A",t=>{if(name==="right")t.skip()})});});`,
  ].join("\n");
  const skipEvents = runRealNodeFile(dir, `${skipSource}\n`);

  const skipOkMapped = mapNodeTestResults(skipEvents, [nodeFile], { cwd: dir });
  assert.deepEqual(skipOkMapped.tests, [
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "right", "A"], status: "skipped" },
  ]);

  const skipPasses = skipEvents.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(skipPasses.length, 2);
  const skipMissingLeft = skipEvents.filter((event) => event !== skipPasses[0]);
  for (const [label, stream] of [
    ["skip-raw", skipMissingLeft],
    ["skip-json-roundtrip", JSON.parse(JSON.stringify(skipMissingLeft))],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
        {
          file: nodeFile,
          namePath: ["outer", "right", "A"],
          status: "skipped",
        },
      ],
      label,
    );
    const verdict = verifyReport(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.failed, 1, label);
    assert.equal(verdict.skipped, 1, label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.passed, 2, label);
    assert.equal(receipt.failed, 1, label);
    assert.equal(receipt.skipped, 1, label);
  }

  // Variant B: right case passes normally.
  const passSource = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{for(const name of ["left","right"]) describe(name,()=>{if(name==="left")before(()=>new Promise(r=>setTimeout(r,30)));it("A",()=>{})});});`,
  ].join("\n");
  const passEvents = runRealNodeFile(dir, `${passSource}\n`);

  const passOkMapped = mapNodeTestResults(passEvents, [nodeFile], { cwd: dir });
  const passOkVerdict = verifyReport(snapshot, passOkMapped);
  assert.equal(passOkVerdict.offlinePassed, true);
  assert.equal(passOkVerdict.passed, 2);
  assert.deepEqual(passOkVerdict.issues, []);
  const passOkReceipt = buildReceiptPair({
    nodeEvents: passEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const passOkReceiptResult = passOkReceipt.verify(passOkReceipt.encode());
  assert.equal(passOkReceiptResult.offlinePassed, true);
  assert.equal(passOkReceiptResult.passed, 4);
  assert.deepEqual(passOkReceiptResult.issues, []);

  const normalPasses = passEvents.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(normalPasses.length, 2);
  const passMissingLeft = passEvents.filter(
    (event) => event !== normalPasses[0],
  );
  for (const [label, stream] of [
    ["pass-raw", passMissingLeft],
    ["pass-json-roundtrip", JSON.parse(JSON.stringify(passMissingLeft))],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
        { file: nodeFile, namePath: ["outer", "right", "A"], status: "passed" },
      ],
      label,
    );
    const verdict = verifyReport(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.passed, 1, label);
    assert.equal(verdict.failed, 1, label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.passed, 3, label);
    assert.equal(receipt.failed, 1, label);
  }
});

test("concurrent mixed-enqueue test with subtest keeps its failed row when both A terminals are missing", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [
                  { type: "test", name: "A" },
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "kid" }],
                  },
                ],
              },
              {
                type: "suite",
                name: "right",
                children: [
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "leaf" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{describe("left",()=>mk(it,"A",async t=>{await t.test("kid",()=>{})}));describe("right",()=>mk(describe,"A",()=>it("leaf",()=>new Promise(r=>setTimeout(r,50)))));});`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Control 1: unmodified stream passes all 3 cases and receipt 5/5.
  const okMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(okMapped.tests, [
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "passed" },
    {
      file: nodeFile,
      namePath: ["outer", "left", "A", "kid"],
      status: "passed",
    },
    {
      file: nodeFile,
      namePath: ["outer", "right", "A", "leaf"],
      status: "passed",
    },
  ]);
  const okVerdict = verifyReport(snapshot, okMapped);
  assert.equal(okVerdict.offlinePassed, true);
  assert.equal(okVerdict.expected, 3);
  assert.equal(okVerdict.passed, 3);
  assert.equal(okVerdict.failed, 0);
  assert.deepEqual(okVerdict.issues, []);
  const okReceipt = buildReceiptPair({
    nodeEvents: events,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const okReceiptResult = okReceipt.verify(okReceipt.encode());
  assert.equal(okReceiptResult.offlinePassed, true);
  assert.equal(okReceiptResult.passed, 5);
  assert.equal(okReceiptResult.failed, 0);
  assert.deepEqual(okReceiptResult.issues, []);

  // Mutation: drop both A test:pass events.
  const passes = events.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(passes.length, 2);
  const [l, r] = passes;
  const missingBothAPasses = events.filter(
    (event) => event !== l && event !== r,
  );
  for (const [label, stream] of [
    ["raw", missingBothAPasses],
    ["json-roundtrip", JSON.parse(JSON.stringify(missingBothAPasses))],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
        {
          file: nodeFile,
          namePath: ["outer", "left", "A", "kid"],
          status: "passed",
        },
        {
          file: nodeFile,
          namePath: ["outer", "right", "A", "leaf"],
          status: "passed",
        },
      ],
      label,
    );
    const verdict = verifyReport(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.expected, 3, label);
    assert.equal(verdict.executed, 3, label);
    assert.equal(verdict.passed, 2, label);
    assert.equal(verdict.failed, 1, label);
    assert.deepEqual(
      verdict.missing,
      { modules: [], files: [], tests: [] },
      label,
    );
    assert.ok(!verdict.issues.includes("missing_test"), label);
    assert.ok(!verdict.issues.includes("unexpected_test"), label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.passed, 4, label);
    assert.equal(receipt.failed, 1, label);
    assert.ok(!receipt.issues.includes("missing_test"), label);
    assert.ok(!receipt.issues.includes("unexpected_test"), label);
  }
});

test("reversed-speed concurrent mixed-enqueue delayed leaf pass cannot borrow right suite pass before left A completes", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "s",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "s",
                children: [
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "B" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{describe("s",()=>mk(it,"A",()=>new Promise(r=>setTimeout(r,50))));describe("s",()=>mk(describe,"A",()=>it("B",()=>{})));});`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Control 1: unmodified stream passes 2/2 and receipt 4/4.
  const okMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(okMapped.tests, [
    { file: nodeFile, namePath: ["outer", "s", "A"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "s", "A", "B"], status: "passed" },
  ]);
  const okVerdict = verifyReport(snapshot, okMapped);
  assert.equal(okVerdict.offlinePassed, true);
  assert.equal(okVerdict.passed, 2);
  assert.deepEqual(okVerdict.issues, []);
  const okReceipt = buildReceiptPair({
    nodeEvents: events,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const okReceiptResult = okReceipt.verify(okReceipt.encode());
  assert.equal(okReceiptResult.offlinePassed, true);
  assert.equal(okReceiptResult.passed, 4);
  assert.deepEqual(okReceiptResult.issues, []);

  const passes = events.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(passes.length, 2);
  const [l, r] = passes;

  // Control 2: removing only l marks outer>s>A failed and keeps outer>s>A>B passed.
  const missingLeft = events.filter((event) => event !== l);
  const missingLeftMapped = mapNodeTestResults(missingLeft, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(missingLeftMapped.tests, [
    { file: nodeFile, namePath: ["outer", "s", "A"], status: "failed" },
    { file: nodeFile, namePath: ["outer", "s", "A", "B"], status: "passed" },
  ]);
  const missingLeftVerdict = verifyReport(
    snapshot,
    missingLeftMapped,
    "failed",
  );
  assert.equal(missingLeftVerdict.offlinePassed, false);
  assert.equal(missingLeftVerdict.passed, 1);
  assert.equal(missingLeftVerdict.failed, 1);
  const missingLeftReceipt = buildReceiptPair({
    nodeEvents: missingLeft,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const missingLeftReceiptResult = missingLeftReceipt.verify(
    missingLeftReceipt.encode(),
  );
  assert.equal(missingLeftReceiptResult.offlinePassed, false);
  assert.equal(missingLeftReceiptResult.passed, 3);
  assert.equal(missingLeftReceiptResult.failed, 1);

  // Mutation 1: move left leaf pass l into right suite pass r's position.
  const delayed = events
    .filter((event) => event !== l)
    .map((event) => (event === r ? l : event));

  // Mutation 2: also drop right suite s's test:pass alongside the l -> r move.
  const rightSPass = events.find(
    (event) =>
      event.type === "test:pass" &&
      event.data?.name === "s" &&
      event.data?.testNumber === 2,
  );
  assert.ok(rightSPass);
  const delayedNoRightSPass = delayed.filter((event) => event !== rightSPass);

  for (const [label, stream] of [
    ["delayed-raw", delayed],
    ["delayed-json-roundtrip", JSON.parse(JSON.stringify(delayed))],
    ["delayed-no-right-s-raw", delayedNoRightSPass],
    [
      "delayed-no-right-s-json-roundtrip",
      JSON.parse(JSON.stringify(delayedNoRightSPass)),
    ],
  ]) {
    assert.throws(
      () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    assert.throws(
      () => receiptPair.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${label} (receipt)`,
    );
  }
});

test("reversed-speed concurrent mixed-enqueue test with subtest keeps its failed row when both A terminals are missing", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [
                  { type: "test", name: "A" },
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "kid" }],
                  },
                ],
              },
              {
                type: "suite",
                name: "right",
                children: [
                  {
                    type: "suite",
                    name: "A",
                    children: [{ type: "test", name: "leaf" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });
  const source = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{describe("left",()=>mk(it,"A",async t=>{await t.test("kid",()=>new Promise(r=>setTimeout(r,50)))}));describe("right",()=>mk(describe,"A",()=>it("leaf",()=>{})));});`,
  ].join("\n");
  const events = runRealNodeFile(dir, `${source}\n`);

  // Control 1: unmodified stream passes all 3 cases and receipt 5/5.
  const okMapped = mapNodeTestResults(events, [nodeFile], { cwd: dir });
  assert.deepEqual(okMapped.tests, [
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "passed" },
    {
      file: nodeFile,
      namePath: ["outer", "left", "A", "kid"],
      status: "passed",
    },
    {
      file: nodeFile,
      namePath: ["outer", "right", "A", "leaf"],
      status: "passed",
    },
  ]);
  const okVerdict = verifyReport(snapshot, okMapped);
  assert.equal(okVerdict.offlinePassed, true);
  assert.equal(okVerdict.expected, 3);
  assert.equal(okVerdict.passed, 3);
  assert.equal(okVerdict.failed, 0);
  assert.deepEqual(okVerdict.issues, []);
  const okReceipt = buildReceiptPair({
    nodeEvents: events,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const okReceiptResult = okReceipt.verify(okReceipt.encode());
  assert.equal(okReceiptResult.offlinePassed, true);
  assert.equal(okReceiptResult.passed, 5);
  assert.equal(okReceiptResult.failed, 0);
  assert.deepEqual(okReceiptResult.issues, []);

  // Mutation: drop both A test:pass events.
  const passes = events.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(passes.length, 2);
  const [l, r] = passes;
  const missingBothAPasses = events.filter(
    (event) => event !== l && event !== r,
  );
  for (const [label, stream] of [
    ["raw", missingBothAPasses],
    ["json-roundtrip", JSON.parse(JSON.stringify(missingBothAPasses))],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
        {
          file: nodeFile,
          namePath: ["outer", "left", "A", "kid"],
          status: "passed",
        },
        {
          file: nodeFile,
          namePath: ["outer", "right", "A", "leaf"],
          status: "passed",
        },
      ],
      label,
    );
    const verdict = verifyReport(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.expected, 3, label);
    assert.equal(verdict.executed, 3, label);
    assert.equal(verdict.passed, 2, label);
    assert.equal(verdict.failed, 1, label);
    assert.deepEqual(
      verdict.missing,
      { modules: [], files: [], tests: [] },
      label,
    );
    assert.ok(!verdict.issues.includes("missing_test"), label);
    assert.ok(!verdict.issues.includes("unexpected_test"), label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.passed, 4, label);
    assert.equal(receipt.failed, 1, label);
    assert.ok(!receipt.issues.includes("missing_test"), label);
    assert.ok(!receipt.issues.includes("unexpected_test"), label);
  }
});

test("cross-parent terminal swaps (plain and skip) and enqueue-less duplicate completes are rejected", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              {
                type: "suite",
                name: "right",
                children: [{ type: "test", name: "A" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });

  // Part A: Test 27 original source.
  const plainSource = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{for(const name of ["left","right"]) describe(name,()=>it("A",async()=>{if(name==="left") await new Promise(r=>setTimeout(r,30));}));});`,
  ].join("\n");
  const plainEvents = runRealNodeFile(dir, `${plainSource}\n`);
  const plainPasses = plainEvents.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(plainPasses.length, 2);
  const [pl, pr] = plainPasses;

  const plainSwap = plainEvents.map((event) =>
    event === pl ? pr : event === pr ? pl : event,
  );
  const plainNoEnq = plainEvents.filter(
    (event) => event.type !== "test:enqueue",
  );
  const plainNoEnqSameDur = plainNoEnq.map((event) => {
    if (
      (event.type !== "test:complete" && event.type !== "test:pass") ||
      event.data?.name !== "A"
    ) {
      return event;
    }
    const copy = structuredClone(event);
    copy.data.details.duration_ms = 2.5;
    return copy;
  });
  const plainNoEnqCloneR = plainNoEnq.map((event) =>
    event === pl ? structuredClone(pr) : event,
  );
  const plainNoEnqSwap = plainNoEnq.map((event) =>
    event === pl ? pr : event === pr ? pl : event,
  );

  // Positive controls without test:enqueue (normal and identical duration_ms).
  for (const [label, stream] of [
    ["no-enq-normal", plainNoEnq],
    ["no-enq-same-dur", plainNoEnqSameDur],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        { file: nodeFile, namePath: ["outer", "left", "A"], status: "passed" },
        { file: nodeFile, namePath: ["outer", "right", "A"], status: "passed" },
      ],
      label,
    );
    const verdict = verifyReport(snapshot, mapped);
    assert.equal(verdict.offlinePassed, true, label);
    assert.equal(verdict.passed, 2, label);
    assert.deepEqual(verdict.issues, [], label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, true, label);
    assert.equal(receipt.passed, 4, label);
    assert.deepEqual(receipt.issues, [], label);
  }

  for (const [label, stream] of [
    ["plain-swap-raw", plainSwap],
    ["plain-swap-json", JSON.parse(JSON.stringify(plainSwap))],
    ["no-enq-clone-r-raw", plainNoEnqCloneR],
    ["no-enq-clone-r-json", JSON.parse(JSON.stringify(plainNoEnqCloneR))],
    ["no-enq-swap-raw", plainNoEnqSwap],
    ["no-enq-swap-json", JSON.parse(JSON.stringify(plainNoEnqSwap))],
  ]) {
    assert.throws(
      () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    assert.throws(
      () => receiptPair.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${label} (receipt)`,
    );
  }

  // Part B: Skip variant (left passed, right skipped).
  const skipSource = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const mk=(fn,n,cb)=>fn(n,cb);`,
    `describe("outer",{concurrency:true},()=>{for(const name of ["left","right"]) describe(name,()=>it("A",async t=>{if(name==="right")t.skip();if(name==="left")await new Promise(r=>setTimeout(r,30));}));});`,
  ].join("\n");
  const skipEvents = runRealNodeFile(dir, `${skipSource}\n`);
  const skipPasses = skipEvents.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  assert.equal(skipPasses.length, 2);
  const [sl, sr] = skipPasses;
  const skipNoEnq = skipEvents.filter((event) => event.type !== "test:enqueue");

  // Positive controls: unmodified and enqueue-less keep left passed / right skipped.
  for (const [label, stream] of [
    ["skip-normal", skipEvents],
    ["skip-no-enq", skipNoEnq],
  ]) {
    const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [
        { file: nodeFile, namePath: ["outer", "left", "A"], status: "passed" },
        {
          file: nodeFile,
          namePath: ["outer", "right", "A"],
          status: "skipped",
        },
      ],
      label,
    );
    const verdict = verifyReport(snapshot, mapped);
    assert.equal(verdict.offlinePassed, false, label);
    assert.equal(verdict.passed, 1, label);
    assert.equal(verdict.skipped, 1, label);
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const receipt = receiptPair.verify(receiptPair.encode());
    assert.equal(receipt.offlinePassed, false, label);
    assert.equal(receipt.passed, 3, label);
    assert.equal(receipt.skipped, 1, label);
  }

  // Control: missing left terminal marks left failed, right stays skipped.
  const skipMissingL = skipEvents.filter((event) => event !== sl);
  const skipMissingLMapped = mapNodeTestResults(skipMissingL, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(skipMissingLMapped.tests, [
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
    { file: nodeFile, namePath: ["outer", "right", "A"], status: "skipped" },
  ]);

  const skipSwap = skipEvents.map((event) =>
    event === sl ? sr : event === sr ? sl : event,
  );
  const skipNoEnqSwap = skipNoEnq.map((event) =>
    event === sl ? sr : event === sr ? sl : event,
  );
  for (const [label, stream] of [
    ["skip-swap-raw", skipSwap],
    ["skip-swap-json", JSON.parse(JSON.stringify(skipSwap))],
    ["skip-no-enq-swap-raw", skipNoEnqSwap],
    ["skip-no-enq-swap-json", JSON.parse(JSON.stringify(skipNoEnqSwap))],
  ]) {
    assert.throws(
      () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      label,
    );
    const receiptPair = buildReceiptPair({
      nodeEvents: stream,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    assert.throws(
      () => receiptPair.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${label} (receipt)`,
    );
  }
});

test("native pre-summary timeout and abort FileTest wrappers stay file-level without duplicating cases or relaxing real duplicates", (t) => {
  const dir = createFixtureDir(t);
  const f = nodeFile;
  const absF = join(dir, f);
  const soloPlan = buildSingleNodePlan("A", { file: f, planCwd: dir });
  const source = [
    `import {describe,it,test,before,after} from "node:test";`,
    `test("A",()=>{});after(()=>${hang});`,
  ].join("\n");

  for (const [kind, option, expectedFailureType] of [
    ["timeout", "timeout", "testTimeoutFailure"],
    ["abort", "abortTimeoutMs", "testAborted"],
  ]) {
    const events = cutOffRealNodeFile(dir, `${source}\n`, option);
    assert.equal(
      events.some(
        (event) => event.type === "test:summary" && event.data?.file === absF,
      ),
      false,
      `${kind}: expected no per-file summary`,
    );
    const aPass = events.find(
      (event) => event.type === "test:pass" && event.data?.name === "A",
    );
    assert.ok(aPass, `${kind}: expected A pass`);
    assert.equal(aPass.data.testNumber, 1, kind);

    const wrapperTriple = events.filter(
      (event) =>
        (event.type === "test:complete" ||
          event.type === "test:start" ||
          event.type === "test:fail") &&
        event.data?.file === absF &&
        event.data?.name === f &&
        event.data?.nesting === 0 &&
        event.data?.line === 1 &&
        event.data?.column === 1,
    );
    assert.deepEqual(
      wrapperTriple.map((event) => event.type),
      ["test:complete", "test:start", "test:fail"],
      kind,
    );
    const [, wrapperStart, wrapperFail] = wrapperTriple;
    assert.equal(wrapperFail.data.testNumber, 1, kind);
    assert.equal(
      wrapperFail.data.details?.error?.failureType,
      expectedFailureType,
      kind,
    );

    for (const [label, stream] of [
      [`${kind}-raw`, events],
      [`${kind}-json-roundtrip`, JSON.parse(JSON.stringify(events))],
    ]) {
      const mapped = mapNodeTestResults(stream, [f], { cwd: dir });
      assert.deepEqual(
        mapped.tests,
        [{ file: f, namePath: ["A"], status: "passed" }],
        label,
      );
      assert.deepEqual(mapped.files, [{ file: f, status: "failed" }], label);
      const verdict = verifyReport(soloPlan.snapshot, mapped, "failed");
      assert.equal(verdict.offlinePassed, false, label);
      assert.equal(verdict.expected, 1, label);
      assert.equal(verdict.executed, 1, label);
      assert.equal(verdict.passed, 1, label);
      assert.equal(verdict.failed, 0, label);
      assert.ok(!verdict.issues.includes("duplicate_test"), label);
      assert.ok(!verdict.issues.includes("unexpected_test"), label);

      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [f],
        nodeCwd: dir,
        nodeCollected: soloPlan.collected,
      });
      const receipt = receiptPair.verify(receiptPair.encode());
      assert.equal(receipt.offlinePassed, false, label);
      assert.equal(receipt.expected, 3, label);
      assert.equal(receipt.executed, 3, label);
      assert.equal(receipt.passed, 3, label);
      assert.equal(receipt.failed, 0, label);
      assert.ok(!receipt.issues.includes("duplicate_test"), label);
      assert.ok(!receipt.issues.includes("unexpected_test"), label);
    }

    // Control 1: unpaired pre-summary wrapper fail (remove wrapper start) is rejected.
    const unpaired = events.filter((event) => event !== wrapperStart);
    assert.throws(
      () => mapNodeTestResults(unpaired, [f], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${kind}-unpaired`,
    );
    const unpairedReceipt = buildReceiptPair({
      nodeEvents: unpaired,
      nodeFiles: [f],
      nodeCwd: dir,
      nodeCollected: soloPlan.collected,
    });
    assert.throws(
      () => unpairedReceipt.encode(),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${kind}-unpaired (receipt)`,
    );

    // Control 2: duplicated wrapper test:fail -> unpaired_terminal_event;
    // duplicated [wrapperStart, wrapperFail] -> post_summary_test_event.
    const dupFail = events.flatMap((event) =>
      event === wrapperFail ? [event, structuredClone(event)] : [event],
    );
    assert.throws(
      () => mapNodeTestResults(dupFail, [f], { cwd: dir }),
      { name: "EvidenceError", code: "unpaired_terminal_event" },
      `${kind}-dup-fail`,
    );
    const dupPair = events.flatMap((event) =>
      event === wrapperFail
        ? [event, structuredClone(wrapperStart), structuredClone(wrapperFail)]
        : [event],
    );
    assert.throws(
      () => mapNodeTestResults(dupPair, [f], { cwd: dir }),
      { name: "EvidenceError", code: "post_summary_test_event" },
      `${kind}-dup-pair`,
    );
  }

  // Control 3: real 1:1 same-named passing test + after() hang + run-level timeout stays [f] passed, file failed.
  const sameNamePlan = buildSingleNodePlan(f, { file: f, planCwd: dir });
  const sameNamePassEvents = cutOffRealNodeFile(
    dir,
    `test(${JSON.stringify(f)}, () => {});\nimport { test, after } from "node:test";\nafter(() => ${hang});\n`,
    "timeout",
  );
  const sameNameMapped = mapNodeTestResults(sameNamePassEvents, [f], {
    cwd: dir,
  });
  assert.deepEqual(sameNameMapped.tests, [
    { file: f, namePath: [f], status: "passed" },
  ]);
  assert.deepEqual(sameNameMapped.files, [{ file: f, status: "failed" }]);
  const sameNameVerdict = verifyReport(
    sameNamePlan.snapshot,
    sameNameMapped,
    "failed",
  );
  assert.equal(sameNameVerdict.passed, 1);
  assert.equal(sameNameVerdict.failed, 0);
  assert.ok(!sameNameVerdict.issues.includes("duplicate_test"));

  // Control 4: real 1:1 same-named test that itself times out stays [f] failed (not stripped).
  const realLeafTimeout = runRealNodeFiles(dir, {
    [f]: `test(${JSON.stringify(f)}, { timeout: 100 }, () => new Promise((r) => setTimeout(r, 1500)));\nimport { test } from "node:test";\n`,
  });
  const realLeafMapped = mapNodeTestResults(realLeafTimeout, [f], { cwd: dir });
  assert.deepEqual(realLeafMapped.tests, [
    { file: f, namePath: [f], status: "failed" },
  ]);
  assert.deepEqual(realLeafMapped.files, [{ file: f, status: "failed" }]);

  // Control 5: duplicate real leaf testNumber: 1 is still rejected.
  const abEvents = runRealNodeFile(
    dir,
    `import { test } from "node:test";\ntest("A", () => {});\ntest("B", () => {});\n`,
  );
  const forgedDupNum = abEvents.map((event) => {
    if (
      (event.type !== "test:pass" && event.type !== "test:complete") ||
      event.data?.name !== "B"
    ) {
      return event;
    }
    const copy = structuredClone(event);
    copy.data.testNumber = 1;
    return copy;
  });
  assert.throws(
    () => mapNodeTestResults(forgedDupNum, [f], { cwd: dir }),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
    "dup-real-leaf-testNumber",
  );
});

test("parent dequeue/complete execution intervals reject cross-parent A terminal swaps including skip variants", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              { type: "test", name: "block" },
              {
                type: "suite",
                name: "left",
                children: [{ type: "test", name: "A" }],
              },
              { type: "test", name: "C" },
              {
                type: "suite",
                name: "right",
                children: [{ type: "test", name: "A" }],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });

  const makeSource = (rightBody) =>
    [
      `import {describe,it,test,before,after} from "node:test";`,
      `const wait=ms=>new Promise(r=>setTimeout(r,ms));`,
      `const mk=(fn,n,cb)=>fn(n,cb);`,
      `describe("outer",{concurrency:3},()=>{`,
      `  it("block",()=>wait(180));`,
      `  describe("left",()=>{mk(it,"A",()=>wait(15));after(()=>wait(100))});`,
      `  it("C",()=>wait(50));`,
      `  describe("right",()=>mk(it,"A",${rightBody}));`,
      `});`,
    ].join("\n");

  const plainSource = makeSource("()=>{}");
  const skipSource = makeSource("t=>t.skip()");

  let lastPlainEvents;
  let lastSkipEvents;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Plain variant: normal passes 4/4 (receipt 6/6), swapped A passes must fail.
    const plainEvents = runRealNodeFile(dir, `${plainSource}\n`);
    lastPlainEvents = plainEvents;
    for (const [label, stream] of [
      [`plain-normal-raw-${attempt}`, plainEvents],
      [`plain-normal-json-${attempt}`, JSON.parse(JSON.stringify(plainEvents))],
    ]) {
      const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
      assert.deepEqual(
        mapped.tests,
        [
          { file: nodeFile, namePath: ["outer", "block"], status: "passed" },
          {
            file: nodeFile,
            namePath: ["outer", "left", "A"],
            status: "passed",
          },
          { file: nodeFile, namePath: ["outer", "C"], status: "passed" },
          {
            file: nodeFile,
            namePath: ["outer", "right", "A"],
            status: "passed",
          },
        ],
        label,
      );
      const verdict = verifyReport(snapshot, mapped);
      assert.equal(verdict.offlinePassed, true, label);
      assert.equal(verdict.expected, 4, label);
      assert.equal(verdict.passed, 4, label);
      assert.equal(verdict.failed, 0, label);
      assert.deepEqual(verdict.issues, [], label);

      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      const receipt = receiptPair.verify(receiptPair.encode());
      assert.equal(receipt.offlinePassed, true, label);
      assert.equal(receipt.expected, 6, label);
      assert.equal(receipt.passed, 6, label);
      assert.equal(receipt.failed, 0, label);
      assert.deepEqual(receipt.issues, [], label);
    }

    const plainAs = plainEvents.filter(
      (event) => event.type === "test:pass" && event.data?.name === "A",
    );
    assert.equal(plainAs.length, 2, `plain-A-count-${attempt}`);
    const [pl, pr] = plainAs;
    const plainSwapped = plainEvents.map((event) =>
      event === pl ? pr : event === pr ? pl : event,
    );
    for (const [label, stream] of [
      [`plain-swapped-raw-${attempt}`, plainSwapped],
      [
        `plain-swapped-json-${attempt}`,
        JSON.parse(JSON.stringify(plainSwapped)),
      ],
    ]) {
      assert.throws(
        () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        label,
      );
      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      assert.throws(
        () => receiptPair.encode(),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${label} (receipt)`,
      );
    }

    // Right-skip variant: normal attributes left passed / right skipped; swapped must reject.
    const skipEvents = runRealNodeFile(dir, `${skipSource}\n`);
    lastSkipEvents = skipEvents;
    for (const [label, stream] of [
      [`skip-normal-raw-${attempt}`, skipEvents],
      [`skip-normal-json-${attempt}`, JSON.parse(JSON.stringify(skipEvents))],
    ]) {
      const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
      assert.deepEqual(
        mapped.tests,
        [
          { file: nodeFile, namePath: ["outer", "block"], status: "passed" },
          {
            file: nodeFile,
            namePath: ["outer", "left", "A"],
            status: "passed",
          },
          { file: nodeFile, namePath: ["outer", "C"], status: "passed" },
          {
            file: nodeFile,
            namePath: ["outer", "right", "A"],
            status: "skipped",
          },
        ],
        label,
      );
      const verdict = verifyReport(snapshot, mapped, "passed");
      assert.equal(verdict.expected, 4, label);
      assert.equal(verdict.passed, 3, label);
      assert.equal(verdict.skipped, 1, label);
      assert.equal(verdict.failed, 0, label);

      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      const receipt = receiptPair.verify(receiptPair.encode());
      assert.equal(receipt.expected, 6, label);
      assert.equal(receipt.passed, 5, label);
      assert.equal(receipt.skipped, 1, label);
      assert.equal(receipt.failed, 0, label);
    }

    const skipAs = skipEvents.filter(
      (event) => event.type === "test:pass" && event.data?.name === "A",
    );
    assert.equal(skipAs.length, 2, `skip-A-count-${attempt}`);
    const [sl, sr] = skipAs;
    const skipSwapped = skipEvents.map((event) =>
      event === sl ? sr : event === sr ? sl : event,
    );
    for (const [label, stream] of [
      [`skip-swapped-raw-${attempt}`, skipSwapped],
      [`skip-swapped-json-${attempt}`, JSON.parse(JSON.stringify(skipSwapped))],
    ]) {
      assert.throws(
        () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        label,
      );
      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      assert.throws(
        () => receiptPair.encode(),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${label} (receipt)`,
      );
    }
  }

  // Positive control 1: stripping both test:enqueue and test:dequeue still passes 4/4 (receipt 6/6).
  const noEnqDeq = lastPlainEvents.filter(
    (event) => event.type !== "test:enqueue" && event.type !== "test:dequeue",
  );
  const noEnqDeqMapped = mapNodeTestResults(noEnqDeq, [nodeFile], { cwd: dir });
  assert.equal(verifyReport(snapshot, noEnqDeqMapped).offlinePassed, true);
  assert.equal(verifyReport(snapshot, noEnqDeqMapped).passed, 4);
  const noEnqDeqReceipt = buildReceiptPair({
    nodeEvents: noEnqDeq,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const noEnqDeqVerdict = noEnqDeqReceipt.verify(noEnqDeqReceipt.encode());
  assert.equal(noEnqDeqVerdict.offlinePassed, true);
  assert.equal(noEnqDeqVerdict.passed, 6);

  // Positive control 2: identical duration_ms on both A complete/pass events still passes 4/4 (receipt 6/6).
  const sameDur = lastPlainEvents.map((event) => {
    if (
      (event.type !== "test:complete" && event.type !== "test:pass") ||
      event.data?.name !== "A"
    ) {
      return event;
    }
    const copy = structuredClone(event);
    copy.data.details.duration_ms = 1.234;
    return copy;
  });
  const sameDurMapped = mapNodeTestResults(sameDur, [nodeFile], { cwd: dir });
  assert.equal(verifyReport(snapshot, sameDurMapped).offlinePassed, true);
  assert.equal(verifyReport(snapshot, sameDurMapped).passed, 4);
  const sameDurReceipt = buildReceiptPair({
    nodeEvents: sameDur,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  const sameDurVerdict = sameDurReceipt.verify(sameDurReceipt.encode());
  assert.equal(sameDurVerdict.offlinePassed, true);
  assert.equal(sameDurVerdict.passed, 6);

  // Positive control 3: missing single left A terminal marks left>A failed while preserving right>A.
  const [plOnly] = lastPlainEvents.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  const plainMissingLeft = mapNodeTestResults(
    lastPlainEvents.filter((event) => event !== plOnly),
    [nodeFile],
    { cwd: dir },
  );
  assert.deepEqual(plainMissingLeft.tests, [
    { file: nodeFile, namePath: ["outer", "block"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
    { file: nodeFile, namePath: ["outer", "C"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "right", "A"], status: "passed" },
  ]);

  const [slOnly] = lastSkipEvents.filter(
    (event) => event.type === "test:pass" && event.data?.name === "A",
  );
  const skipMissingLeft = mapNodeTestResults(
    lastSkipEvents.filter((event) => event !== slOnly),
    [nodeFile],
    { cwd: dir },
  );
  assert.deepEqual(skipMissingLeft.tests, [
    { file: nodeFile, namePath: ["outer", "block"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "left", "A"], status: "failed" },
    { file: nodeFile, namePath: ["outer", "C"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "right", "A"], status: "skipped" },
  ]);
});

test("native pre-summary timeout and abort FileTest wrappers stay separated from 1:1 same-named describe/test", (t) => {
  const dir = createFixtureDir(t);
  const f = nodeFile;
  const absF = join(dir, f);
  const fLit = JSON.stringify(f);

  const describeCollected = collectNodeTestIdentities(
    [
      {
        file: absF,
        children: [
          { type: "suite", name: f, children: [{ type: "test", name: "A" }] },
        ],
      },
    ],
    [f],
    { cwd: dir },
  );
  const describeSnapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([f]),
    tests: describeCollected,
    missingModules: [],
  });

  const testCollected = collectNodeTestIdentities(
    [
      {
        file: absF,
        children: [
          { type: "test", name: f },
          { type: "suite", name: f, children: [{ type: "test", name: "A" }] },
        ],
      },
    ],
    [f],
    { cwd: dir },
  );
  const testSnapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([f]),
    tests: testCollected,
    missingModules: [],
  });

  const variants = [
    {
      name: "describe-F",
      source: `describe(${fLit},()=>{it("A",()=>{});after(()=>${hang});});\nimport {describe,it,test,before,after} from "node:test";\n`,
      collected: describeCollected,
      snapshot: describeSnapshot,
      expectedTests: [{ file: f, namePath: [f, "A"], status: "passed" }],
      mExpected: 1,
      mExecuted: 1,
      mPassed: 1,
      mFailed: 0,
      rExpected: 3,
      rExecuted: 3,
      rPassed: 3,
      rFailed: 0,
    },
    {
      name: "test-F",
      source: `test(${fLit},async t=>{await t.test("A",()=>{});await ${hang};});\nimport {describe,it,test,before,after} from "node:test";\n`,
      collected: testCollected,
      snapshot: testSnapshot,
      expectedTests: [
        { file: f, namePath: [f], status: "failed" },
        { file: f, namePath: [f, "A"], status: "passed" },
      ],
      mExpected: 2,
      mExecuted: 2,
      mPassed: 1,
      mFailed: 1,
      rExpected: 4,
      rExecuted: 4,
      rPassed: 3,
      rFailed: 1,
    },
  ];

  const runConfigs = [
    ["timeout", "timeout", "testTimeoutFailure"],
    ["abort", "abortTimeoutMs", "testAborted"],
  ];

  for (const variant of variants) {
    for (const [kind, option, expectedFailureType] of runConfigs) {
      let lastEvents;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const events = cutOffRealNodeFile(dir, variant.source, option);
        lastEvents = events;
        assert.equal(
          events.some(
            (event) =>
              event.type === "test:summary" && event.data?.file === absF,
          ),
          false,
          `${variant.name}-${kind}-${attempt}: expected no per-file summary`,
        );

        for (const [label, stream] of [
          [`${variant.name}-${kind}-raw-${attempt}`, events],
          [
            `${variant.name}-${kind}-json-${attempt}`,
            JSON.parse(JSON.stringify(events)),
          ],
        ]) {
          const mapped = mapNodeTestResults(stream, [f], { cwd: dir });
          assert.deepEqual(mapped.tests, variant.expectedTests, label);
          assert.deepEqual(
            mapped.files,
            [{ file: f, status: "failed" }],
            label,
          );

          const verdict = verifyReport(variant.snapshot, mapped, "failed");
          assert.equal(verdict.offlinePassed, false, label);
          assert.equal(verdict.expected, variant.mExpected, label);
          assert.equal(verdict.executed, variant.mExecuted, label);
          assert.equal(verdict.passed, variant.mPassed, label);
          assert.equal(verdict.failed, variant.mFailed, label);
          assert.ok(!verdict.issues.includes("duplicate_test"), label);
          assert.ok(!verdict.issues.includes("unexpected_test"), label);

          const receiptPair = buildReceiptPair({
            nodeEvents: stream,
            nodeFiles: [f],
            nodeCwd: dir,
            nodeCollected: variant.collected,
          });
          const receipt = receiptPair.verify(receiptPair.encode());
          assert.equal(receipt.offlinePassed, false, label);
          assert.equal(receipt.expected, variant.rExpected, label);
          assert.equal(receipt.executed, variant.rExecuted, label);
          assert.equal(receipt.passed, variant.rPassed, label);
          assert.equal(receipt.failed, variant.rFailed, label);
          assert.ok(!receipt.issues.includes("duplicate_test"), label);
          assert.ok(!receipt.issues.includes("unexpected_test"), label);
        }
      }

      // Negative controls on the last captured stream for each (variant, kind).
      const originStarts = lastEvents.filter(
        (event) =>
          event.type === "test:start" &&
          event.data?.file === absF &&
          event.data?.name === f &&
          event.data?.nesting === 0 &&
          event.data?.line === 1 &&
          event.data?.column === 1,
      );
      assert.equal(originStarts.length, 2, `${variant.name}-${kind}-starts`);
      const wrapperStart = originStarts[1];
      const wrapperFail = lastEvents.find(
        (event) =>
          event.type === "test:fail" &&
          event.data?.file === absF &&
          event.data?.name === f &&
          event.data?.nesting === 0 &&
          event.data?.line === 1 &&
          event.data?.column === 1 &&
          event.data?.details?.error?.failureType === expectedFailureType,
      );
      assert.ok(wrapperFail, `${variant.name}-${kind}-wrapper-fail`);

      // Control 1: missing wrapper test:start -> unpaired_terminal_event (M and R).
      const missingStart = lastEvents.filter((event) => event !== wrapperStart);
      assert.throws(
        () => mapNodeTestResults(missingStart, [f], { cwd: dir }),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${variant.name}-${kind}-missing-start`,
      );
      const missingStartReceipt = buildReceiptPair({
        nodeEvents: missingStart,
        nodeFiles: [f],
        nodeCwd: dir,
        nodeCollected: variant.collected,
      });
      assert.throws(
        () => missingStartReceipt.encode(),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${variant.name}-${kind}-missing-start (receipt)`,
      );

      // Control 2: duplicated wrapper test:fail -> unpaired_terminal_event (M and R).
      const dupFail = lastEvents.flatMap((event) =>
        event === wrapperFail ? [event, structuredClone(event)] : [event],
      );
      assert.throws(
        () => mapNodeTestResults(dupFail, [f], { cwd: dir }),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${variant.name}-${kind}-dup-fail`,
      );
      const dupFailReceipt = buildReceiptPair({
        nodeEvents: dupFail,
        nodeFiles: [f],
        nodeCwd: dir,
        nodeCollected: variant.collected,
      });
      assert.throws(
        () => dupFailReceipt.encode(),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${variant.name}-${kind}-dup-fail (receipt)`,
      );

      // Control 3: duplicated [wrapperStart, wrapperFail] -> post_summary_test_event (M and R).
      const dupPair = lastEvents.flatMap((event) =>
        event === wrapperFail
          ? [event, structuredClone(wrapperStart), structuredClone(wrapperFail)]
          : [event],
      );
      assert.throws(
        () => mapNodeTestResults(dupPair, [f], { cwd: dir }),
        { name: "EvidenceError", code: "post_summary_test_event" },
        `${variant.name}-${kind}-dup-pair`,
      );
      const dupPairReceipt = buildReceiptPair({
        nodeEvents: dupPair,
        nodeFiles: [f],
        nodeCwd: dir,
        nodeCollected: variant.collected,
      });
      assert.throws(
        () => dupPairReceipt.encode(),
        { name: "EvidenceError", code: "post_summary_test_event" },
        `${variant.name}-${kind}-dup-pair (receipt)`,
      );
    }
  }

  // Control 4: real 1:1 leaf own timeout (100ms) followed by after() hang under a run-level timeout.
  const leafOwnTimeoutHang = cutOffRealNodeFile(
    dir,
    `test(${fLit},{timeout:100},()=>new Promise(r=>setTimeout(r,1500)));\nimport {test,after} from "node:test";\nafter(()=>${hang});\n`,
    "timeout",
  );
  assert.equal(
    leafOwnTimeoutHang.some(
      (event) => event.type === "test:summary" && event.data?.file === absF,
    ),
    false,
    "Case Y expected no per-file summary",
  );
  const caseYMapped = mapNodeTestResults(leafOwnTimeoutHang, [f], { cwd: dir });
  assert.deepEqual(caseYMapped.tests, [
    { file: f, namePath: [f], status: "failed" },
  ]);
  assert.deepEqual(caseYMapped.files, [{ file: f, status: "failed" }]);
  const soloPlan = buildSingleNodePlan(f, { file: f, planCwd: dir });
  const caseYVerdict = verifyReport(soloPlan.snapshot, caseYMapped, "failed");
  assert.equal(caseYVerdict.failed, 1);
  assert.ok(!caseYVerdict.issues.includes("duplicate_test"));

  // Control 5: real 1:1 leaf own timeout with normal per-file summary.
  const leafOwnTimeoutSummary = runRealNodeFiles(dir, {
    [f]: `test(${fLit},{timeout:100},()=>new Promise(r=>setTimeout(r,1500)));\nimport {test} from "node:test";\n`,
  });
  const ownMapped = mapNodeTestResults(leafOwnTimeoutSummary, [f], {
    cwd: dir,
  });
  assert.deepEqual(ownMapped.tests, [
    { file: f, namePath: [f], status: "failed" },
  ]);
  assert.deepEqual(ownMapped.files, [{ file: f, status: "failed" }]);
});

test("joint parent-child 1:1 matching rejects swapped A terminals under duplicate same-location s suites", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              { type: "test", name: "block" },
              {
                type: "suite",
                name: "left",
                children: [
                  {
                    type: "suite",
                    name: "s",
                    children: [
                      { type: "test", name: "A" },
                      { type: "test", name: "X" },
                    ],
                  },
                ],
              },
              {
                type: "suite",
                name: "right",
                children: [
                  {
                    type: "suite",
                    name: "s",
                    children: [{ type: "test", name: "A" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });

  const header = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const wait=ms=>new Promise(r=>setTimeout(r,ms)); const mk=(fn,n,cb)=>fn(n,cb);`,
  ].join("\n");
  const makeSource = (rightBody) =>
    `${header}\ndescribe("outer",{concurrency:true},()=>{it("block",()=>wait(160));describe("left",()=>mk(describe,"s",()=>{mk(it,"A",()=>wait(15));it("X",()=>{});after(()=>wait(100))}));describe("right",()=>{before(()=>wait(50));mk(describe,"s",()=>mk(it,"A",${rightBody}))})});\n`;

  const plainSource = makeSource("()=>{}");
  const skipSource = makeSource("t=>t.skip()");
  let lastPlainEvents;

  const sortTests = (rows) =>
    [...rows].sort((a, b) =>
      a.namePath.join("\u0000").localeCompare(b.namePath.join("\u0000")),
    );

  const expectedPlainTests = sortTests([
    { file: nodeFile, namePath: ["outer", "block"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "left", "s", "A"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "left", "s", "X"], status: "passed" },
    {
      file: nodeFile,
      namePath: ["outer", "right", "s", "A"],
      status: "passed",
    },
  ]);
  const expectedSkipTests = sortTests([
    { file: nodeFile, namePath: ["outer", "block"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "left", "s", "A"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "left", "s", "X"], status: "passed" },
    {
      file: nodeFile,
      namePath: ["outer", "right", "s", "A"],
      status: "skipped",
    },
  ]);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const plainEvents = runRealNodeFile(dir, plainSource);
    lastPlainEvents = plainEvents;
    for (const [label, stream] of [
      [`plain-normal-raw-${attempt}`, plainEvents],
      [`plain-normal-json-${attempt}`, JSON.parse(JSON.stringify(plainEvents))],
    ]) {
      const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
      assert.deepEqual(sortTests(mapped.tests), expectedPlainTests, label);
      const verdict = verifyReport(snapshot, mapped);
      assert.equal(verdict.offlinePassed, true, label);
      assert.equal(verdict.expected, 4, label);
      assert.equal(verdict.passed, 4, label);
      assert.equal(verdict.failed, 0, label);
      assert.deepEqual(verdict.issues, [], label);

      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      const receipt = receiptPair.verify(receiptPair.encode());
      assert.equal(receipt.offlinePassed, true, label);
      assert.equal(receipt.expected, 6, label);
      assert.equal(receipt.passed, 6, label);
      assert.equal(receipt.failed, 0, label);
      assert.deepEqual(receipt.issues, [], label);
    }

    const plainAs = plainEvents.filter(
      (event) => event.type === "test:pass" && event.data?.name === "A",
    );
    assert.equal(plainAs.length, 2, `plain-A-count-${attempt}`);
    const [pl, pr] = plainAs;
    const plainSwapped = plainEvents.map((event) =>
      event === pl ? pr : event === pr ? pl : event,
    );
    for (const [label, stream] of [
      [`plain-swapped-raw-${attempt}`, plainSwapped],
      [
        `plain-swapped-json-${attempt}`,
        JSON.parse(JSON.stringify(plainSwapped)),
      ],
    ]) {
      assert.throws(
        () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        label,
      );
      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      assert.throws(
        () => receiptPair.encode(),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${label} (receipt)`,
      );
    }

    const skipEvents = runRealNodeFile(dir, skipSource);
    for (const [label, stream] of [
      [`skip-normal-raw-${attempt}`, skipEvents],
      [`skip-normal-json-${attempt}`, JSON.parse(JSON.stringify(skipEvents))],
    ]) {
      const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
      assert.deepEqual(sortTests(mapped.tests), expectedSkipTests, label);
      const verdict = verifyReport(snapshot, mapped);
      assert.equal(verdict.offlinePassed, false, label);
      assert.equal(verdict.expected, 4, label);
      assert.equal(verdict.passed, 3, label);
      assert.equal(verdict.skipped, 1, label);
      assert.equal(verdict.failed, 0, label);

      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      const receipt = receiptPair.verify(receiptPair.encode());
      assert.equal(receipt.offlinePassed, false, label);
      assert.equal(receipt.expected, 6, label);
      assert.equal(receipt.passed, 5, label);
      assert.equal(receipt.skipped, 1, label);
      assert.equal(receipt.failed, 0, label);
    }

    const skipAs = skipEvents.filter(
      (event) => event.type === "test:pass" && event.data?.name === "A",
    );
    assert.equal(skipAs.length, 2, `skip-A-count-${attempt}`);
    const [sl, sr] = skipAs;
    const skipSwapped = skipEvents.map((event) =>
      event === sl ? sr : event === sr ? sl : event,
    );
    for (const [label, stream] of [
      [`skip-swapped-raw-${attempt}`, skipSwapped],
      [`skip-swapped-json-${attempt}`, JSON.parse(JSON.stringify(skipSwapped))],
    ]) {
      assert.throws(
        () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        label,
      );
      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      assert.throws(
        () => receiptPair.encode(),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${label} (receipt)`,
      );
    }
  }

  // Positive control 1: reverse execution order (right>s dequeues before left>s).
  const reverseEvents = runRealNodeFile(
    dir,
    `${header}\ndescribe("outer",{concurrency:true},()=>{it("block",()=>wait(160));describe("left",()=>{before(()=>wait(50));mk(describe,"s",()=>{mk(it,"A",()=>wait(15));it("X",()=>{})})});describe("right",()=>mk(describe,"s",()=>{mk(it,"A",()=>{});after(()=>wait(100))}))});\n`,
  );
  const reverseMapped = mapNodeTestResults(reverseEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(sortTests(reverseMapped.tests), expectedPlainTests);
  assert.equal(verifyReport(snapshot, reverseMapped).offlinePassed, true);
  const reverseReceipt = buildReceiptPair({
    nodeEvents: reverseEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  assert.equal(
    reverseReceipt.verify(reverseReceipt.encode()).offlinePassed,
    true,
  );

  // Positive control 2: identical duration_ms across all A and s complete/pass events.
  const sameDurEvents = lastPlainEvents.map((event) => {
    if (
      (event.type === "test:complete" || event.type === "test:pass") &&
      (event.data?.name === "A" || event.data?.name === "s") &&
      event.data?.details
    ) {
      return {
        ...event,
        data: {
          ...event.data,
          details: { ...event.data.details, duration_ms: 10 },
        },
      };
    }
    return event;
  });
  const sameDurMapped = mapNodeTestResults(sameDurEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(sortTests(sameDurMapped.tests), expectedPlainTests);
  assert.equal(verifyReport(snapshot, sameDurMapped).offlinePassed, true);
  const sameDurReceipt = buildReceiptPair({
    nodeEvents: sameDurEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  assert.equal(
    sameDurReceipt.verify(sameDurReceipt.encode()).offlinePassed,
    true,
  );

  // Positive control 3: stripping both test:enqueue and test:dequeue still passes 4/4 (receipt 6/6).
  const noEnqDeqEvents = lastPlainEvents.filter(
    (event) => event.type !== "test:enqueue" && event.type !== "test:dequeue",
  );
  const noEnqDeqMapped = mapNodeTestResults(noEnqDeqEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(sortTests(noEnqDeqMapped.tests), expectedPlainTests);
  assert.equal(verifyReport(snapshot, noEnqDeqMapped).offlinePassed, true);
  const noEnqDeqReceipt = buildReceiptPair({
    nodeEvents: noEnqDeqEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  assert.equal(
    noEnqDeqReceipt.verify(noEnqDeqReceipt.encode()).offlinePassed,
    true,
  );

  // Positive control 4: cancelled child under right>s keeps left>s>A passed and right>s>A cancelled.
  const cancelledEvents = runRealNodeFile(
    dir,
    `${header}\ndescribe("outer",{concurrency:true},()=>{it("block",()=>wait(160));describe("left",()=>mk(describe,"s",()=>{mk(it,"A",()=>wait(15));it("X",()=>{});after(()=>wait(100))}));describe("right",()=>{before(()=>wait(50));mk(describe,"s",()=>{before(()=>{throw new Error("boom")});mk(it,"A",()=>{})})})});\n`,
  );
  const cancelledMapped = mapNodeTestResults(cancelledEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(
    sortTests(cancelledMapped.tests),
    sortTests([
      { file: nodeFile, namePath: ["outer", "block"], status: "passed" },
      {
        file: nodeFile,
        namePath: ["outer", "left", "s", "A"],
        status: "passed",
      },
      {
        file: nodeFile,
        namePath: ["outer", "left", "s", "X"],
        status: "passed",
      },
      {
        file: nodeFile,
        namePath: ["outer", "right", "s", "A"],
        status: "cancelled",
      },
    ]),
  );
  const cancelledVerdict = verifyReport(snapshot, cancelledMapped);
  assert.equal(cancelledVerdict.offlinePassed, false);
  assert.equal(cancelledVerdict.passed, 3);
  assert.equal(cancelledVerdict.cancelled, 1);
});

test("joint parent-child 1:1 matching blocks delayed leaf pass from replacing empty suite pass under duplicate s suites", (t) => {
  const dir = createFixtureDir(t);
  const collected = collectNodeTestIdentities(
    [
      {
        file: join(dir, nodeFile),
        children: [
          {
            type: "suite",
            name: "outer",
            children: [
              { type: "test", name: "block" },
              {
                type: "suite",
                name: "s",
                children: [
                  { type: "test", name: "A" },
                  { type: "test", name: "X" },
                ],
              },
              { type: "test", name: "C" },
            ],
          },
        ],
      },
    ],
    [nodeFile],
    { cwd: dir },
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([nodeFile]),
    tests: collected,
    missingModules: [],
  });

  const header = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const wait=ms=>new Promise(r=>setTimeout(r,ms)); const mk=(fn,n,cb)=>fn(n,cb);`,
  ].join("\n");
  const source = `${header}\ndescribe("outer",{concurrency:3},()=>{it("block",()=>wait(180));mk(describe,"s",()=>{mk(it,"A",()=>wait(15));it("X",()=>{});after(()=>wait(100))});it("C",()=>wait(50));mk(describe,"s",()=>mk(describe,"A",()=>{}))});\n`;

  const sortTests = (rows) =>
    [...rows].sort((a, b) =>
      a.namePath.join("\u0000").localeCompare(b.namePath.join("\u0000")),
    );
  const expectedPassTests = sortTests([
    { file: nodeFile, namePath: ["outer", "block"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "s", "A"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "s", "X"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "C"], status: "passed" },
  ]);
  const expectedFailATests = sortTests([
    { file: nodeFile, namePath: ["outer", "block"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "s", "A"], status: "failed" },
    { file: nodeFile, namePath: ["outer", "s", "X"], status: "passed" },
    { file: nodeFile, namePath: ["outer", "C"], status: "passed" },
  ]);

  let lastEvents;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const events = runRealNodeFile(dir, source);
    lastEvents = events;
    for (const [label, stream] of [
      [`normal-raw-${attempt}`, events],
      [`normal-json-${attempt}`, JSON.parse(JSON.stringify(events))],
    ]) {
      const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
      assert.deepEqual(sortTests(mapped.tests), expectedPassTests, label);
      const verdict = verifyReport(snapshot, mapped);
      assert.equal(verdict.offlinePassed, true, label);
      assert.equal(verdict.expected, 4, label);
      assert.equal(verdict.passed, 4, label);
      assert.equal(verdict.failed, 0, label);
      assert.deepEqual(verdict.issues, [], label);

      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      const receipt = receiptPair.verify(receiptPair.encode());
      assert.equal(receipt.offlinePassed, true, label);
      assert.equal(receipt.expected, 6, label);
      assert.equal(receipt.passed, 6, label);
      assert.equal(receipt.failed, 0, label);
      assert.deepEqual(receipt.issues, [], label);
    }

    const as = events.filter(
      (event) => event.type === "test:pass" && event.data?.name === "A",
    );
    assert.equal(as.length, 2, `A-count-${attempt}`);
    const [l, r] = as;

    // Removing only l preserves outer>s>A as failed.
    const missingL = events.filter((event) => event !== l);
    for (const [label, stream] of [
      [`missing-l-raw-${attempt}`, missingL],
      [`missing-l-json-${attempt}`, JSON.parse(JSON.stringify(missingL))],
    ]) {
      const mapped = mapNodeTestResults(stream, [nodeFile], { cwd: dir });
      assert.deepEqual(sortTests(mapped.tests), expectedFailATests, label);
      const verdict = verifyReport(snapshot, mapped);
      assert.equal(verdict.offlinePassed, false, label);
      assert.equal(verdict.passed, 3, label);
      assert.equal(verdict.failed, 1, label);
      assert.deepEqual(verdict.missing.tests, [], label);
      assert.ok(!verdict.issues.includes("missing_test"), label);
      assert.ok(!verdict.issues.includes("unexpected_test"), label);

      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      const receipt = receiptPair.verify(receiptPair.encode());
      assert.equal(receipt.offlinePassed, false, label);
      assert.equal(receipt.passed, 5, label);
      assert.equal(receipt.failed, 1, label);
    }

    // Attack: delayed leaf pass r replaces l (swapping right empty suite pass into left test A).
    const attack = events
      .filter((event) => event !== l)
      .map((event) => (event === r ? l : event));
    for (const [label, stream] of [
      [`attack-raw-${attempt}`, attack],
      [`attack-json-${attempt}`, JSON.parse(JSON.stringify(attack))],
    ]) {
      assert.throws(
        () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        label,
      );
      const receiptPair = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: collected,
      });
      assert.throws(
        () => receiptPair.encode(),
        { name: "EvidenceError", code: "unpaired_terminal_event" },
        `${label} (receipt)`,
      );
    }

    // Removing both l and r still preserves outer>s>A as failed without emitting right empty suite.
    const missingBoth = events.filter((event) => event !== l && event !== r);
    const bothMapped = mapNodeTestResults(missingBoth, [nodeFile], {
      cwd: dir,
    });
    assert.deepEqual(sortTests(bothMapped.tests), expectedFailATests);
    const bothVerdict = verifyReport(snapshot, bothMapped);
    assert.equal(bothVerdict.offlinePassed, false);
    assert.equal(bothVerdict.passed, 3);
    assert.equal(bothVerdict.failed, 1);
    const bothReceipt = buildReceiptPair({
      nodeEvents: missingBoth,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: collected,
    });
    const bothReceiptRes = bothReceipt.verify(bothReceipt.encode());
    assert.equal(bothReceiptRes.offlinePassed, false);
    assert.equal(bothReceiptRes.passed, 5);
    assert.equal(bothReceiptRes.failed, 1);
  }

  // Positive control 1: reverse order (first s holds empty suite A, second s holds test A and X).
  const reverseEvents = runRealNodeFile(
    dir,
    `${header}\ndescribe("outer",{concurrency:3},()=>{it("block",()=>wait(180));mk(describe,"s",()=>mk(describe,"A",()=>{}));it("C",()=>wait(50));mk(describe,"s",()=>{mk(it,"A",()=>wait(15));it("X",()=>{});after(()=>wait(100))})});\n`,
  );
  const reverseMapped = mapNodeTestResults(reverseEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(sortTests(reverseMapped.tests), expectedPassTests);
  assert.equal(verifyReport(snapshot, reverseMapped).offlinePassed, true);
  const reverseReceipt = buildReceiptPair({
    nodeEvents: reverseEvents,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  assert.equal(
    reverseReceipt.verify(reverseReceipt.encode()).offlinePassed,
    true,
  );

  // Positive control 2: identical duration_ms across A and s events.
  const sameDurEvents = lastEvents.map((event) => {
    if (
      (event.type === "test:complete" || event.type === "test:pass") &&
      (event.data?.name === "A" || event.data?.name === "s") &&
      event.data?.details
    ) {
      return {
        ...event,
        data: {
          ...event.data,
          details: { ...event.data.details, duration_ms: 10 },
        },
      };
    }
    return event;
  });
  const sameDurMapped = mapNodeTestResults(sameDurEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(sortTests(sameDurMapped.tests), expectedPassTests);
  assert.equal(verifyReport(snapshot, sameDurMapped).offlinePassed, true);

  // Positive control 3: stripped test:enqueue and test:dequeue still passes 4/4 (receipt 6/6).
  const noEnqDeq = lastEvents.filter(
    (event) => event.type !== "test:enqueue" && event.type !== "test:dequeue",
  );
  const noEnqDeqMapped = mapNodeTestResults(noEnqDeq, [nodeFile], { cwd: dir });
  assert.deepEqual(sortTests(noEnqDeqMapped.tests), expectedPassTests);
  assert.equal(verifyReport(snapshot, noEnqDeqMapped).offlinePassed, true);
  const noEnqDeqReceipt = buildReceiptPair({
    nodeEvents: noEnqDeq,
    nodeFiles: [nodeFile],
    nodeCwd: dir,
    nodeCollected: collected,
  });
  assert.equal(
    noEnqDeqReceipt.verify(noEnqDeqReceipt.encode()).offlinePassed,
    true,
  );

  // Coupled disjoint-interval contradiction check: arc consistency & separate flows accept
  // {(d1,c2), (d2,c1)} with A completing between c1 and d2, but joint backtracking must reject.
  const sLoc = { line: 2, column: 10 };
  const aLoc = { line: 3, column: 10 };
  const coupledEvents = [
    {
      type: "test:enqueue",
      data: {
        file: absNodeFile,
        name: "s",
        nesting: 0,
        type: "suite",
        ...sLoc,
      },
    },
    {
      type: "test:enqueue",
      data: {
        file: absNodeFile,
        name: "s",
        nesting: 0,
        type: "suite",
        ...sLoc,
      },
    },
    {
      type: "test:enqueue",
      data: { file: absNodeFile, name: "A", nesting: 1, type: "test", ...aLoc },
    },
    // d1 < c1 < A.complete < d2 < c2 with identical durations and no testNumber on completes.
    {
      type: "test:dequeue",
      data: {
        file: absNodeFile,
        name: "s",
        nesting: 0,
        type: "suite",
        ...sLoc,
      },
    },
    {
      type: "test:complete",
      data: {
        file: absNodeFile,
        name: "s",
        nesting: 0,
        ...sLoc,
        details: { type: "suite", duration_ms: 10 },
      },
    },
    {
      type: "test:dequeue",
      data: { file: absNodeFile, name: "A", nesting: 1, type: "test", ...aLoc },
    },
    {
      type: "test:complete",
      data: {
        file: absNodeFile,
        name: "A",
        nesting: 1,
        ...aLoc,
        testNumber: 1,
        details: { type: "test", duration_ms: 10 },
      },
    },
    {
      type: "test:dequeue",
      data: {
        file: absNodeFile,
        name: "s",
        nesting: 0,
        type: "suite",
        ...sLoc,
      },
    },
    {
      type: "test:complete",
      data: {
        file: absNodeFile,
        name: "s",
        nesting: 0,
        ...sLoc,
        details: { type: "suite", duration_ms: 10 },
      },
    },
    {
      type: "test:start",
      data: { file: absNodeFile, name: "s", nesting: 0, ...sLoc },
    },
    {
      type: "test:start",
      data: { file: absNodeFile, name: "A", nesting: 1, ...aLoc },
    },
    {
      type: "test:pass",
      data: {
        file: absNodeFile,
        name: "A",
        nesting: 1,
        ...aLoc,
        testNumber: 1,
        details: { type: "test", duration_ms: 10 },
      },
    },
    {
      type: "test:pass",
      data: {
        file: absNodeFile,
        name: "s",
        nesting: 0,
        ...sLoc,
        testNumber: 1,
        details: { type: "suite", duration_ms: 10 },
      },
    },
    {
      type: "test:start",
      data: { file: absNodeFile, name: "s", nesting: 0, ...sLoc },
    },
    {
      type: "test:pass",
      data: {
        file: absNodeFile,
        name: "s",
        nesting: 0,
        ...sLoc,
        testNumber: 2,
        details: { type: "suite", duration_ms: 10 },
      },
    },
    { type: "test:summary", data: { file: absNodeFile, success: true } },
  ];
  assert.throws(
    () => mapNodeTestResults(coupledEvents, [nodeFile], { cwd }),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
    "coupled disjoint-interval contradiction",
  );
});

test("native pre-summary passing FileTest wrapper without per-file summary never gains case credit", (t) => {
  const dir = createFixtureDir(t);
  const absF = join(dir, nodeFile);
  const fLit = JSON.stringify(nodeFile);
  const otherFile = `${root}/node-terminal-other.test.mjs`;
  const otherSource = `import {test} from "node:test";\ntest("ok",()=>{});\n`;
  const header = [
    `import {describe,it,test,before,after} from "node:test";`,
    `const wait=ms=>new Promise(r=>setTimeout(r,ms)); const mk=(fn,n,cb)=>fn(n,cb);`,
  ].join("\n");

  const src3A = `${header}\ntest(${fLit},async()=>{await wait(100);process.exit(0)});\n`;
  const src3B = `${header}\ntest("A",async()=>{await wait(100);process.exit(0)});\n`;
  const src11Exit0 = `test(${fLit},async()=>{await new Promise(r=>setTimeout(r,100));process.exit(0)});\nimport {test} from "node:test";\n`;

  const planF = buildSingleNodePlan(nodeFile, { file: nodeFile, planCwd: dir });
  const planA = buildSingleNodePlan("A", { file: nodeFile, planCwd: dir });

  const buildMultiPlan = (caseName) => {
    const collected = collectNodeTestIdentities(
      [
        {
          file: join(dir, nodeFile),
          children: [{ type: "test", name: caseName }],
        },
        {
          file: join(dir, otherFile),
          children: [{ type: "test", name: "ok" }],
        },
      ],
      [nodeFile, otherFile],
      { cwd: dir },
    );
    const snapshot = buildOfflinePlan({
      candidateSha,
      files: discoverOfflineFiles([nodeFile, otherFile]),
      tests: collected,
      missingModules: [],
    });
    return { collected, snapshot };
  };
  const multiPlanF = buildMultiPlan(nodeFile);
  const multiPlanA = buildMultiPlan("A");

  let lastEvents3A;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // 3A: test(F, async () => { await wait(100); process.exit(0); }) on line 3:1.
    const events3A = runRealNodeFile(dir, src3A);
    lastEvents3A = events3A;
    assert.equal(
      events3A.some((e) => e.type === "test:summary" && e.data?.file === absF),
      false,
      `3A-no-per-file-summary-${attempt}`,
    );
    for (const [label, stream] of [
      [`3A-single-raw-${attempt}`, events3A],
      [`3A-single-json-${attempt}`, JSON.parse(JSON.stringify(events3A))],
    ]) {
      assert.throws(
        () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "no_node_cases" },
        label,
      );
      const rp = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: planF.collected,
      });
      assert.throws(
        () => rp.encode(),
        { name: "EvidenceError", code: "no_node_cases" },
        `${label} (receipt)`,
      );
    }

    const multi3A = runRealNodeFiles(
      dir,
      { [nodeFile]: src3A, [otherFile]: otherSource },
      { concurrency: 1 },
    );
    for (const [label, stream] of [
      [`3A-multi-raw-${attempt}`, multi3A],
      [`3A-multi-json-${attempt}`, JSON.parse(JSON.stringify(multi3A))],
    ]) {
      const mapped = mapNodeTestResults(stream, [nodeFile, otherFile], {
        cwd: dir,
      });
      assert.deepEqual(
        mapped.tests,
        [{ file: otherFile, namePath: ["ok"], status: "passed" }],
        label,
      );
      assert.deepEqual(
        mapped.files,
        [
          { file: otherFile, status: "passed" },
          { file: nodeFile, status: "failed" },
        ],
        label,
      );
      const verdict = verifyReport(multiPlanF.snapshot, mapped);
      assert.equal(verdict.offlinePassed, false, label);
      assert.equal(verdict.passed, 1, label);
      assert.deepEqual(
        verdict.missing.tests,
        [{ file: nodeFile, namePath: [nodeFile] }],
        label,
      );
      assert.deepEqual(
        verdict.issues,
        ["file_not_passed", "missing_test"],
        label,
      );
      const rp = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile, otherFile],
        nodeCwd: dir,
        nodeCollected: multiPlanF.collected,
      });
      const receipt = rp.verify(rp.encode());
      assert.equal(receipt.offlinePassed, false, label);
      assert.equal(receipt.passed, 3, label);
    }

    // 3B: test("A", ...) on line 3:1 (no unexpected_test f).
    const events3B = runRealNodeFile(dir, src3B);
    for (const [label, stream] of [
      [`3B-single-raw-${attempt}`, events3B],
      [`3B-single-json-${attempt}`, JSON.parse(JSON.stringify(events3B))],
    ]) {
      assert.throws(
        () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "no_node_cases" },
        label,
      );
      const rp = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: planA.collected,
      });
      assert.throws(
        () => rp.encode(),
        { name: "EvidenceError", code: "no_node_cases" },
        `${label} (receipt)`,
      );
    }

    const multi3B = runRealNodeFiles(
      dir,
      { [nodeFile]: src3B, [otherFile]: otherSource },
      { concurrency: 1 },
    );
    for (const [label, stream] of [
      [`3B-multi-raw-${attempt}`, multi3B],
      [`3B-multi-json-${attempt}`, JSON.parse(JSON.stringify(multi3B))],
    ]) {
      const mapped = mapNodeTestResults(stream, [nodeFile, otherFile], {
        cwd: dir,
      });
      assert.deepEqual(
        mapped.tests,
        [{ file: otherFile, namePath: ["ok"], status: "passed" }],
        label,
      );
      const verdict = verifyReport(multiPlanA.snapshot, mapped);
      assert.equal(verdict.offlinePassed, false, label);
      assert.ok(!verdict.issues.includes("unexpected_test"), label);
      assert.deepEqual(
        verdict.missing.tests,
        [{ file: nodeFile, namePath: ["A"] }],
        label,
      );
    }

    // 1:1 process.exit(0) variant.
    const events11 = runRealNodeFile(dir, src11Exit0);
    for (const [label, stream] of [
      [`11-exit0-single-raw-${attempt}`, events11],
      [`11-exit0-single-json-${attempt}`, JSON.parse(JSON.stringify(events11))],
    ]) {
      assert.throws(
        () => mapNodeTestResults(stream, [nodeFile], { cwd: dir }),
        { name: "EvidenceError", code: "no_node_cases" },
        label,
      );
      const rp = buildReceiptPair({
        nodeEvents: stream,
        nodeFiles: [nodeFile],
        nodeCwd: dir,
        nodeCollected: planF.collected,
      });
      assert.throws(
        () => rp.encode(),
        { name: "EvidenceError", code: "no_node_cases" },
        `${label} (receipt)`,
      );
    }
    const multi11 = runRealNodeFiles(
      dir,
      { [nodeFile]: src11Exit0, [otherFile]: otherSource },
      { concurrency: 1 },
    );
    const multi11Mapped = mapNodeTestResults(multi11, [nodeFile, otherFile], {
      cwd: dir,
    });
    assert.deepEqual(multi11Mapped.tests, [
      { file: otherFile, namePath: ["ok"], status: "passed" },
    ]);
    assert.deepEqual(multi11Mapped.files, [
      { file: otherFile, status: "passed" },
      { file: nodeFile, status: "failed" },
    ]);
  }

  // Positive controls: real same-named test(F, () => {}) at 3:1 and at 1:1 both pass M 1/1 & R 3/3.
  for (const [label, src] of [
    ["real-3-1", `${header}\ntest(${fLit},()=>{});\n`],
    ["real-1-1", `test(${fLit},()=>{});\nimport {test} from "node:test";\n`],
  ]) {
    const ev = runRealNodeFile(dir, src);
    const mapped = mapNodeTestResults(ev, [nodeFile], { cwd: dir });
    assert.deepEqual(
      mapped.tests,
      [{ file: nodeFile, namePath: [nodeFile], status: "passed" }],
      label,
    );
    assert.equal(
      verifyReport(planF.snapshot, mapped).offlinePassed,
      true,
      label,
    );
    const rp = buildReceiptPair({
      nodeEvents: ev,
      nodeFiles: [nodeFile],
      nodeCwd: dir,
      nodeCollected: planF.collected,
    });
    const receipt = rp.verify(rp.encode());
    assert.equal(receipt.offlinePassed, true, label);
    assert.equal(receipt.passed, 3, label);
  }

  // Positive control: real same-named test(F) at 3:1 passes then B at 4:1 exits(0).
  const partialEvents = runRealNodeFile(
    dir,
    `${header}\ntest(${fLit},()=>{});\ntest("B",async()=>{await wait(100);process.exit(0)});\n`,
  );
  const partialMapped = mapNodeTestResults(partialEvents, [nodeFile], {
    cwd: dir,
  });
  assert.deepEqual(partialMapped.tests, [
    { file: nodeFile, namePath: [nodeFile], status: "passed" },
  ]);
  assert.deepEqual(partialMapped.files, [{ file: nodeFile, status: "failed" }]);

  // Tamper controls on 3A.
  const wrapperStart = lastEvents3A.find(
    (e) =>
      e.type === "test:start" &&
      e.data?.file === absF &&
      e.data?.nesting === 0 &&
      e.data?.line === 1 &&
      e.data?.column === 1,
  );
  const wrapperPass = lastEvents3A.find(
    (e) =>
      e.type === "test:pass" &&
      e.data?.file === absF &&
      e.data?.nesting === 0 &&
      e.data?.line === 1 &&
      e.data?.column === 1,
  );
  assert.ok(wrapperStart && wrapperPass, "3A wrapper start/pass present");
  assert.throws(
    () =>
      mapNodeTestResults(
        lastEvents3A.filter((e) => e !== wrapperStart),
        [nodeFile],
        { cwd: dir },
      ),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
    "3A missing wrapper start",
  );
  assert.throws(
    () =>
      mapNodeTestResults(
        lastEvents3A.flatMap((e) =>
          e === wrapperPass ? [e, structuredClone(e)] : [e],
        ),
        [nodeFile],
        { cwd: dir },
      ),
    { name: "EvidenceError", code: "unpaired_terminal_event" },
    "3A duplicated wrapper pass",
  );
  assert.throws(
    () =>
      mapNodeTestResults(
        lastEvents3A.flatMap((e) =>
          e === wrapperPass
            ? [e, structuredClone(wrapperStart), structuredClone(wrapperPass)]
            : [e],
        ),
        [nodeFile],
        { cwd: dir },
      ),
    { name: "EvidenceError", code: "post_summary_test_event" },
    "3A duplicated wrapper pair",
  );
});
