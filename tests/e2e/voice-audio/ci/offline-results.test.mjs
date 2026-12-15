import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import {
  assertRunnerVersion,
  collectNodeTestIdentities,
  collectPythonTestIdentities,
  collectVitestTestIdentities,
  filesFromTests,
  mapNodeTestResults,
  mapPythonTestResults,
  mapVitestTestResults,
} from "./offline-results.mjs";
import {
  buildOfflinePlan,
  discoverOfflineFiles,
  verifyOfflineReport,
} from "./discovery.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

const candidateSha = "ab".repeat(20);
const fixtureRoot = "tests/e2e/voice-audio/ci/__offline_fixture__";

async function withFixtureDir(prefix, files, body) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    for (const [name, content] of Object.entries(files))
      writeFileSync(join(dir, name), content);
    return await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A nested `run()` call inside the already-running `node --test` process
// that executes this file only emits `test:diagnostic`/`test:summary`
// events, never per-case `test:pass`/`test:fail`. Collection and execution
// must each be a genuinely separate process, exactly like the real harness
// COMPOSE drives; a throwaway collector script does that here too. The
// collector is given the same *relative* path COMPOSE would really pass to
// `run({ files })` (repository-relative in production, cwd-relative here),
// never an absolute one, so this exercises the real absolute-vs-relative
// boundary instead of hiding it.
function runNodeFixture(dir, ...filenames) {
  const collector = join(dir, "__collect__.mjs");
  writeFileSync(
    collector,
    `
import { run } from "node:test";
const events = [];
for await (const event of run({ files: ${JSON.stringify(filenames)} })) events.push(event);
process.stdout.write(JSON.stringify(events));
`,
  );
  // `NODE_TEST_CONTEXT`, set by the `node --test` process running this very
  // file, is otherwise inherited by the child and makes it treat its own
  // `run()` call as a nested recursion too, skipping every file.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const stdout = execFileSync(process.execPath, [collector], {
    cwd: dir,
    timeout: 10_000,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env,
  });
  return JSON.parse(stdout);
}

// Both sources report their own real path (Node's absolute `data.file`,
// resolved by the production code back to the cwd-relative string actually
// passed to `run()`; Vitest's project-relative `relativeModuleId`); only
// the test's own fixture plumbing needs a path under the real discovery
// regex, never the module under test. Unlike the file identity the
// production code resolves, this is purely a test-fixture concern (the
// fixture does not really live under `tests/e2e/voice-audio`), so it stays
// a strict rename, never a fallback that would also accept an unresolved
// absolute path.
function asRepoFile(file, filename) {
  assert.equal(file, filename);
  return `${fixtureRoot}/${filename}`;
}

function remapRows(rows, filename) {
  return rows.map((row) => ({ ...row, file: asRepoFile(row.file, filename) }));
}

test("node:test really fires test:pass for a skipped case, and the mapper still refuses it credit", async () => {
  const filename = "node-skip.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-skip-",
    {
      [filename]: `
import { test } from "node:test";
import assert from "node:assert/strict";
test("passes", () => assert.ok(true));
test("skips", { skip: "not ready" }, () => assert.ok(true));
test("fails", () => assert.equal(1, 2));
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const skipEvent = events.find(
        (event) => event.type === "test:pass" && event.data.name === "skips",
      );
      assert.ok(skipEvent, "Node must report the skip as a pass event");
      assert.equal(skipEvent.data.skip, "not ready");

      const identities = remapRows(
        collectNodeTestIdentities(events, [filename], { cwd: dir }),
        filename,
      );
      assert.deepEqual(identities.map((row) => row.namePath).sort(), [
        ["fails"],
        ["passes"],
        ["skips"],
      ]);
      assert.ok(
        !identities.some((row) => "status" in row),
        "collection must discard every status",
      );

      const { tests, files } = mapNodeTestResults(events, [filename], {
        cwd: dir,
      });
      const byName = new Map(tests.map((row) => [row.namePath[0], row.status]));
      assert.equal(byName.get("passes"), "passed");
      assert.equal(byName.get("skips"), "skipped");
      assert.equal(byName.get("fails"), "failed");
      assert.equal(remapRows(files, filename)[0].status, "failed");

      const plan = buildOfflinePlan({
        candidateSha,
        files: [asRepoFile(filename, filename)],
        tests: identities,
        missingModules: [],
      });
      const report = {
        candidateSha,
        planSha256: plan.planSha256,
        status: "passed",
        files: remapRows(files, filename),
        tests: remapRows(tests, filename),
      };
      const verdict = verifyOfflineReport(plan, report);
      assert.equal(verdict.offlinePassed, false);
      assert.deepEqual(verdict.issues, ["file_not_passed", "test_not_passed"]);
      assert.equal(verdict.passed, 1);
      assert.equal(verdict.failed, 1);
      assert.equal(verdict.skipped, 1);
    },
  );
});

test("node:test fires test:pass with an empty-string skip/todo reason, and the mapper still refuses credit", async () => {
  const filename = "node-empty-reason.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-empty-reason-",
    {
      [filename]: `
import { test } from "node:test";
test("skip-empty", (t) => t.skip(""));
test("todo-empty", { todo: "" }, () => {});
test("plain-pass", () => {});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const byName = new Map(
        events
          .filter((event) => event.type === "test:pass")
          .map((event) => [event.data.name, event.data]),
      );
      assert.equal(byName.get("skip-empty").skip, "");
      assert.equal(byName.get("todo-empty").todo, "");

      const { tests } = mapNodeTestResults(events, [filename], { cwd: dir });
      const statusByName = new Map(
        tests.map((row) => [row.namePath[0], row.status]),
      );
      assert.equal(statusByName.get("skip-empty"), "skipped");
      assert.equal(statusByName.get("todo-empty"), "todo");
      assert.equal(statusByName.get("plain-pass"), "passed");
      assert.ok(
        [...statusByName.values()].filter((status) => status === "passed")
          .length === 1,
        "only the genuinely plain case may earn a pass",
      );
    },
  );
});

test("duplicate Node titles are preserved rather than merged, and discovery's own gate catches the ambiguity", async () => {
  const filename = "node-duplicate.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-dup-",
    {
      [filename]: `
import { test } from "node:test";
import assert from "node:assert/strict";
test("same title", () => assert.ok(true));
test("same title", () => assert.ok(true));
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const identities = remapRows(
        collectNodeTestIdentities(events, [filename], { cwd: dir }),
        filename,
      );
      assert.equal(identities.length, 2);
      assert.deepEqual(identities[0].namePath, identities[1].namePath);
      assert.throws(
        () =>
          buildOfflinePlan({
            candidateSha,
            files: [asRepoFile(filename, filename)],
            tests: identities,
            missingModules: [],
          }),
        { name: "EvidenceError" },
      );
    },
  );
});

test("a parent timeout fails its own case but only cancels, never fails, the children it could not run", async () => {
  const filename = "node-cancel.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-cancel-",
    {
      [filename]: `
import { test } from "node:test";

test("outer", { timeout: 50 }, async (t) => {
  await t.test("slow", async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  await t.test("never runs", () => {});
});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const { tests } = mapNodeTestResults(events, [filename], { cwd: dir });
      const byName = new Map(
        tests.map((row) => [row.namePath.at(-1), row.status]),
      );
      assert.equal(byName.get("outer"), "failed");
      assert.equal(byName.get("slow"), "cancelled");
      assert.equal(byName.get("never runs"), "cancelled");
      assert.ok(![...byName.values()].includes("passed"));
    },
  );
});

test("a crashed file process cannot earn credit even when every captured case passed", async () => {
  const filename = "node-crash.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-crash-",
    {
      [filename]: `
import { test } from "node:test";
import assert from "node:assert/strict";
test("passes", () => assert.ok(true));
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const { files } = mapNodeTestResults(events, [filename], {
        cwd: dir,
        processOutcomeFor: () => "crashed",
      });
      assert.equal(remapRows(files, filename)[0].status, "failed");
    },
  );
});

test("a file whose own test:summary reports success:false fails even though every captured case passed", async () => {
  const filename = "node-summary-false.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-summary-false-",
    {
      [filename]: `
import { test } from "node:test";
test("passes", () => {});
throw new Error("boom after registration");
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const summary = events.find(
        (event) => event.type === "test:summary" && event.data?.file,
      );
      assert.equal(summary.data.success, false);
      assert.ok(
        events.some(
          (event) => event.type === "test:pass" && event.data.name === "passes",
        ),
        "the case itself must still report passed",
      );

      // No `processOutcomeFor` override: the default must read the real
      // `test:summary` evidence, not assume completion.
      const { tests, files } = mapNodeTestResults(events, [filename], {
        cwd: dir,
      });
      assert.equal(
        tests.find((row) => row.namePath[0] === "passes").status,
        "passed",
      );
      assert.equal(files[0].status, "failed");
    },
  );
});

test("a tracked file with zero captured cases still gets its own failed row, independent of which files happen to appear in the cases", async () => {
  const good = "node-independent-good.test.mjs";
  const missing = "node-independent-missing.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-independent-",
    {
      [good]: `
import { test } from "node:test";
test("passes", () => {});
`,
    },
    async (dir) => {
      // Only `good` is ever actually registered with `run()`; `missing` is
      // part of the independently known file set but produced zero events.
      const events = await runNodeFixture(dir, good);
      const { files } = mapNodeTestResults(events, [good, missing], {
        cwd: dir,
      });
      const byFile = new Map(files.map((row) => [row.file, row.status]));
      assert.equal(byFile.get(good), "passed");
      assert.equal(byFile.get(missing), "failed");
    },
  );
});

test("an event naming a file outside the independently known file set is rejected rather than silently grouped in", async () => {
  const filename = "node-unknown-file.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-unknown-",
    {
      [filename]: `
import { test } from "node:test";
test("passes", () => {});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      assert.throws(
        () =>
          mapNodeTestResults(events, ["some-other-file.test.mjs"], {
            cwd: dir,
          }),
        { name: "EvidenceError" },
      );
    },
  );
});

test("Vitest's native task id disambiguates identical it.each titles that file and title alone cannot", async () => {
  const { createVitest } = await import("vitest/node");
  const filename = "vitest-each.test.ts";
  await withFixtureDir(
    "voice-offline-results-vitest-",
    {
      [filename]: `
import { describe, it, expect } from "vitest";
describe("suite", () => {
  it.each([1, 2])("rejects an invalid atMs (%p)", () => {
    expect(true).toBe(true);
  });
  it("skips me", { skip: true }, () => {
    expect(true).toBe(true);
  });
  it.todo("todo me");
  it("fails", () => {
    expect(1).toBe(2);
  });
});
`,
    },
    async (dir) => {
      async function collectTestModules() {
        // Vitest sets `process.exitCode = 1` on a failing run as a side
        // effect of its own reporting, which otherwise leaks into this
        // in-process `node --test` run's own exit status.
        const exitCodeBefore = process.exitCode;
        const ctx = await createVitest("test", {
          root: dir,
          watch: false,
          reporters: [],
          include: [filename],
        });
        try {
          await ctx.start();
          return [...ctx.state.getTestModules()];
        } finally {
          await ctx.close();
          process.exitCode = exitCodeBefore;
        }
      }

      // Collection and the credited execution come from two independent
      // runs; the plan never reuses the credited run's own statuses.
      const collectionModules = await collectTestModules();
      const identities = remapRows(
        collectVitestTestIdentities(collectionModules),
        filename,
      );
      const eachRows = identities.filter((row) =>
        row.namePath.at(-1).startsWith("rejects an invalid atMs"),
      );
      assert.equal(eachRows.length, 2);
      assert.notEqual(eachRows[0].testId, eachRows[1].testId);
      assert.deepEqual(eachRows[0].namePath, eachRows[1].namePath);

      const plan = buildOfflinePlan({
        candidateSha,
        files: filesFromTests(identities),
        tests: identities,
        missingModules: [],
      });

      const executionModules = await collectTestModules();
      const mapped = mapVitestTestResults(executionModules);
      const tests = remapRows(mapped.tests, filename);
      const files = remapRows(mapped.files, filename);
      const byTestId = new Map(tests.map((row) => [row.testId, row.status]));
      assert.equal(
        new Set(eachRows.map((row) => byTestId.get(row.testId))).size,
        1,
      );
      assert.ok(eachRows.every((row) => byTestId.get(row.testId) === "passed"));
      const byLeaf = new Map(
        tests.map((row) => [row.namePath.at(-1), row.status]),
      );
      assert.equal(byLeaf.get("skips me"), "skipped");
      assert.equal(byLeaf.get("todo me"), "todo");
      assert.equal(byLeaf.get("fails"), "failed");

      const report = {
        candidateSha,
        planSha256: plan.planSha256,
        status: "passed",
        files,
        tests,
      };
      const verdict = verifyOfflineReport(plan, report);
      assert.equal(verdict.offlinePassed, false);
      assert.deepEqual(verdict.issues, ["file_not_passed", "test_not_passed"]);
      assert.equal(verdict.passed, 2);
      assert.equal(verdict.failed, 1);
      assert.equal(verdict.skipped, 1);
    },
  );
});

test("a throwing afterAll fails the Vitest module even though every one of its cases reports passed", async () => {
  const { createVitest } = await import("vitest/node");
  const filename = "vitest-after-all.test.ts";
  await withFixtureDir(
    "voice-offline-results-vitest-afterall-",
    {
      [filename]: `
import { describe, it, expect, afterAll } from "vitest";
describe("suite", () => {
  it("a", () => { expect(true).toBe(true); });
  it("b", () => { expect(true).toBe(true); });
  afterAll(() => { throw new Error("boom in afterAll"); });
});
`,
    },
    async (dir) => {
      const exitCodeBefore = process.exitCode;
      const ctx = await createVitest("test", {
        root: dir,
        watch: false,
        reporters: [],
        include: [filename],
      });
      let mapped;
      try {
        await ctx.start();
        const modules = [...ctx.state.getTestModules()];
        assert.equal(modules[0].state(), "failed");
        mapped = mapVitestTestResults(modules);
      } finally {
        await ctx.close();
        process.exitCode = exitCodeBefore;
      }
      assert.ok(
        mapped.tests.every((row) => row.status === "passed"),
        "both cases must still individually read as passed",
      );
      assert.equal(mapped.files[0].status, "failed");
    },
  );
});

test("two nested describes around one it produce exactly one case with a three-segment namePath, never one per ancestor suite", async () => {
  const { createVitest } = await import("vitest/node");
  const filename = "vitest-nested-describe.test.ts";
  await withFixtureDir(
    "voice-offline-results-vitest-nested-",
    {
      [filename]: `
import { describe, it, expect } from "vitest";
describe("outer", () => {
  describe("inner", () => {
    it("case", () => { expect(true).toBe(true); });
  });
});
`,
    },
    async (dir) => {
      const exitCodeBefore = process.exitCode;
      const ctx = await createVitest("test", {
        root: dir,
        watch: false,
        reporters: [],
        include: [filename],
      });
      let mapped;
      try {
        await ctx.start();
        const modules = [...ctx.state.getTestModules()];
        mapped = mapVitestTestResults(modules);
      } finally {
        await ctx.close();
        process.exitCode = exitCodeBefore;
      }
      assert.equal(mapped.tests.length, 1);
      assert.deepEqual(mapped.tests[0].namePath, ["outer", "inner", "case"]);
      assert.equal(mapped.tests[0].status, "passed");
    },
  );
});

test("Vitest identity conversion rejects anything that is not a genuine module or a genuine leaf test", () => {
  const fakeSuite = { type: "suite", relativeModuleId: "x.test.ts" };
  const fakeModuleWithSuite = {
    type: "module",
    relativeModuleId: "x.test.ts",
    children: { allTests: () => [fakeSuite] },
    state: () => "passed",
  };
  assert.throws(() => collectVitestTestIdentities([fakeModuleWithSuite]), {
    name: "EvidenceError",
  });
  assert.throws(() => collectVitestTestIdentities([fakeSuite]), {
    name: "EvidenceError",
  });
});

// Reproduces the exact scenarios the review flagged against a real
// `unittest.TestResult` subclass that tracks `addSuccess` itself (the base
// class has no such attribute at all): an empty suite, a suite that only
// ran one of two collected ids, and a case with a skipping `subTest`.
function runPythonProbe() {
  const script = `
import json, re, unittest

class Sample(unittest.TestCase):
    def test_a(self):
        pass
    def test_b(self):
        with self.subTest(i=1):
            self.skipTest("sub skip")

class CustomResult(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.successes = []
    def addSuccess(self, test):
        super().addSuccess(test)
        self.successes.append(test.id())

def summarize(result):
    return {
        "testsRun": result.testsRun,
        "wasSuccessful": result.wasSuccessful(),
        "successes": result.successes,
        "failures": [t.id() for t, _ in result.failures],
        "errors": [t.id() for t, _ in result.errors],
        "skipped": [t.id() for t, _ in result.skipped],
        "expectedFailures": [t.id() for t, _ in result.expectedFailures],
        "unexpectedSuccesses": [t.id() for t in result.unexpectedSuccesses],
    }

def run(tests):
    result = CustomResult()
    unittest.TestSuite(tests).run(result)
    return summarize(result)

loader = unittest.TestLoader()
full = list(loader.loadTestsFromTestCase(Sample))
by_id = {t.id(): t for t in full}
test_ids = [t.id() for t in full]
test_a = by_id[test_ids[0]]

print(json.dumps({
    "testIds": test_ids,
    "empty": run([]),
    "onlyA": run([test_a]),
    "aTwice": run([test_a, test_a]),
    "full": run(full),
}))
`;
  const stdout = execFileSync("python3", ["-B", "-c", script], {
    timeout: 15_000,
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

test("Python's wasSuccessful/testsRun never substitute for a per-case recorded outcome: an empty or partially-run suite earns no false passes", () => {
  const probe = runPythonProbe();
  const [testA, testB] = probe.testIds;
  const file = `${fixtureRoot}/test_sample.py`;

  // Naive logic ("nothing failed/skipped/errored, so it must have passed")
  // is exactly what the review reproduced: all three real scenarios below
  // report `wasSuccessful: true`, yet only one of them genuinely ran every
  // collected case.
  assert.equal(probe.empty.wasSuccessful, true);
  assert.equal(probe.empty.testsRun, 0);
  assert.equal(probe.onlyA.wasSuccessful, true);
  assert.equal(probe.onlyA.testsRun, 1);
  assert.equal(probe.aTwice.testsRun, 2);

  assert.throws(
    () => mapPythonTestResults(file, probe.testIds, probe.empty),
    { name: "EvidenceError" },
    "an empty suite must not credit either collected case",
  );
  assert.throws(
    () => mapPythonTestResults(file, probe.testIds, probe.onlyA),
    { name: "EvidenceError" },
    "the id that never ran must not default to passed",
  );

  // Running the same collected id twice is genuine, duplicated evidence,
  // not a reason to reject it.
  const dup = mapPythonTestResults(file, [testA], probe.aTwice);
  assert.equal(dup.tests[0].status, "passed");

  // A subTest skip reports its own id with a " (i=1)" suffix and never
  // lets `addSuccess` fire for the parent; that must fold onto the parent
  // case rather than letting it default to passed.
  const full = mapPythonTestResults(file, probe.testIds, probe.full);
  const byLeaf = new Map(
    full.tests.map((row) => [row.namePath.at(-1), row.status]),
  );
  assert.equal(byLeaf.get(testA.split(".").pop()), "passed");
  assert.equal(byLeaf.get(testB.split(".").pop()), "skipped");
});

test("Python's base TestResult never lists passes directly; status is derived from explicit recorded events, never by elimination", () => {
  // Verified against a real `unittest.TestResult` run on Python 3.12.3: the
  // base result tracks failures, errors, skipped, expectedFailures and
  // unexpectedSuccesses, but has no `successes` attribute at all; only a
  // caller-supplied subclass overriding `addSuccess` (exercised above
  // against the real interpreter) can supply that list.
  const file = `${fixtureRoot}/test_sample.py`;
  const module = "test_sample";
  const testIds = [
    `${module}.SampleCase.test_passes`,
    `${module}.SampleCase.test_skips`,
    `${module}.SampleCase.test_expected_failure`,
    `${module}.SampleCase.test_fails`,
    `${module}.SampleCase.test_errors`,
    `${module}.SampleCase.test_unexpected_success`,
  ];
  const outcome = {
    successes: [`${module}.SampleCase.test_passes`],
    failures: [`${module}.SampleCase.test_fails`],
    errors: [`${module}.SampleCase.test_errors`],
    skipped: [`${module}.SampleCase.test_skips`],
    expectedFailures: [`${module}.SampleCase.test_expected_failure`],
    unexpectedSuccesses: [`${module}.SampleCase.test_unexpected_success`],
  };

  const identities = collectPythonTestIdentities(file, testIds);
  // Only the module is an ancestor; `Class` and `method` are never
  // truncated away, so two different modules sharing the same class/method
  // name stay distinguishable by namePath, not merely by `file`.
  assert.deepEqual(
    identities.find((row) => row.namePath.at(-1) === "test_passes").namePath,
    [module, "SampleCase", "test_passes"],
  );

  const { tests, files } = mapPythonTestResults(file, testIds, outcome);
  const byLeaf = new Map(tests.map((row) => [row.namePath.at(-1), row.status]));
  assert.equal(byLeaf.get("test_passes"), "passed");
  assert.equal(byLeaf.get("test_skips"), "skipped");
  assert.equal(byLeaf.get("test_expected_failure"), "todo");
  assert.equal(byLeaf.get("test_fails"), "failed");
  assert.equal(byLeaf.get("test_errors"), "failed");
  assert.equal(byLeaf.get("test_unexpected_success"), "failed");
  assert.equal(files[0].status, "failed");

  const plan = buildOfflinePlan({
    candidateSha,
    files: [file],
    tests: identities,
    missingModules: [],
  });
  const report = {
    candidateSha,
    planSha256: plan.planSha256,
    status: "passed",
    files,
    tests,
  };
  const verdict = verifyOfflineReport(plan, report);
  assert.equal(verdict.offlinePassed, false);
  assert.equal(verdict.passed, 1);
  assert.equal(verdict.failed, 3);
  assert.equal(verdict.skipped, 1);
});

test("two modules sharing a class and method name keep distinct namePaths end to end, so a module-aware snapshot never reads as a missing or unexpected test", () => {
  const fileA = `${fixtureRoot}/test_a.py`;
  const fileB = `${fixtureRoot}/test_b.py`;
  const testIdsA = ["a.Sample.test_case"];
  const testIdsB = ["b.Sample.test_case"];
  const outcome = { successes: ["a.Sample.test_case", "b.Sample.test_case"] };

  const identitiesA = collectPythonTestIdentities(fileA, testIdsA);
  const identitiesB = collectPythonTestIdentities(fileB, testIdsB);
  assert.deepEqual(identitiesA[0].namePath, ["a", "Sample", "test_case"]);
  assert.deepEqual(identitiesB[0].namePath, ["b", "Sample", "test_case"]);

  const mappedA = mapPythonTestResults(fileA, testIdsA, outcome);
  const mappedB = mapPythonTestResults(fileB, testIdsB, outcome);

  const plan = buildOfflinePlan({
    candidateSha,
    files: [fileA, fileB],
    tests: [...identitiesA, ...identitiesB],
    missingModules: [],
  });
  const report = {
    candidateSha,
    planSha256: plan.planSha256,
    status: "passed",
    files: [...mappedA.files, ...mappedB.files],
    tests: [...mappedA.tests, ...mappedB.tests],
  };
  const verdict = verifyOfflineReport(plan, report);
  assert.equal(verdict.offlinePassed, true);
  assert.deepEqual(verdict.issues, []);
  assert.deepEqual(verdict.missing, { modules: [], files: [], tests: [] });
});

test("a Python module whose process never completed earns no file credit even with every collected case genuinely resolved", () => {
  const file = `${fixtureRoot}/test_sample.py`;
  const testIds = [`test_sample.SampleCase.test_passes`];
  const { files } = mapPythonTestResults(
    file,
    testIds,
    { successes: testIds },
    "cancelled",
  );
  assert.equal(files[0].status, "failed");
});

test("assertRunnerVersion rejects a drifted collection/execution pairing, and rejects a missing version on either side", () => {
  assert.doesNotThrow(() =>
    assertRunnerVersion("node", "v22.23.2", "v22.23.2"),
  );
  assert.throws(() => assertRunnerVersion("node", "v22.23.2", "v20.11.0"), {
    name: "EvidenceError",
  });
  assert.throws(() => assertRunnerVersion("node", undefined, undefined), {
    name: "EvidenceError",
  });
  assert.throws(() => assertRunnerVersion("node", "", ""), {
    name: "EvidenceError",
  });
});

test("building the plan's file denominator from the cases themselves (filesFromTests) cannot catch a dropped tracked file, but discoverOfflineFiles(trackedFiles) does", () => {
  const trackedFiles = [
    `${fixtureRoot}/present.test.mjs`,
    `${fixtureRoot}/dropped.test.mjs`,
  ];
  const identities = [
    { file: `${fixtureRoot}/present.test.mjs`, namePath: ["case"] },
  ];

  // The anti-pattern: deriving the plan's files from the same identities
  // used for `tests` can never disagree with itself.
  const selfReferential = buildOfflinePlan({
    candidateSha,
    files: filesFromTests(identities),
    tests: identities,
    missingModules: [],
  });
  assert.equal(selfReferential.plan.files.length, 1);

  // The independent tree, which actually knows about `dropped.test.mjs`,
  // correctly rejects the same identities for failing to cover it.
  assert.throws(
    () =>
      buildOfflinePlan({
        candidateSha,
        files: discoverOfflineFiles(trackedFiles),
        tests: identities,
        missingModules: [],
      }),
    { name: "EvidenceError" },
  );
});
