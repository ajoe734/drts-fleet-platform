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
import { buildOfflinePlan, verifyOfflineReport } from "./discovery.mjs";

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
// COMPOSE drives; a throwaway collector script does that here too.
function runNodeFixture(dir, filename) {
  const collector = join(dir, "__collect__.mjs");
  writeFileSync(
    collector,
    `
import { run } from "node:test";
import { fileURLToPath } from "node:url";
const target = fileURLToPath(new URL("./${filename}", import.meta.url));
const events = [];
for await (const event of run({ files: [target] })) events.push(event);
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
// Vitest's project-relative `relativeModuleId`); only the test's own
// fixture plumbing needs a path under the real discovery regex, never the
// module under test.
function asRepoFile(file, filename) {
  assert.ok(file === filename || file.endsWith("/" + filename), file);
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

      const identities = remapRows(collectNodeTestIdentities(events), filename);
      assert.deepEqual(identities.map((row) => row.namePath).sort(), [
        ["fails"],
        ["passes"],
        ["skips"],
      ]);
      assert.ok(
        !identities.some((row) => "status" in row),
        "collection must discard every status",
      );

      const { tests, files } = mapNodeTestResults(events);
      const byName = new Map(tests.map((row) => [row.namePath[0], row.status]));
      assert.equal(byName.get("passes"), "passed");
      assert.equal(byName.get("skips"), "skipped");
      assert.equal(byName.get("fails"), "failed");
      assert.equal(remapRows(files, filename)[0].status, "failed");

      const plan = buildOfflinePlan({
        candidateSha,
        files: [asRepoFile(dir + "/" + filename, filename)],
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
      const identities = remapRows(collectNodeTestIdentities(events), filename);
      assert.equal(identities.length, 2);
      assert.deepEqual(identities[0].namePath, identities[1].namePath);
      assert.throws(
        () =>
          buildOfflinePlan({
            candidateSha,
            files: [asRepoFile(dir + "/" + filename, filename)],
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
      const { tests } = mapNodeTestResults(events);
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
      const { files } = mapNodeTestResults(events, () => "crashed");
      assert.equal(remapRows(files, filename)[0].status, "failed");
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
      async function collectTestCases() {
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
          return [...ctx.state.getTestModules()].flatMap((testModule) => [
            ...testModule.children.allTests(),
          ]);
        } finally {
          await ctx.close();
          process.exitCode = exitCodeBefore;
        }
      }

      // Collection and the credited execution come from two independent
      // runs; the plan never reuses the credited run's own statuses.
      const collectionCases = await collectTestCases();
      const identities = remapRows(
        collectVitestTestIdentities(collectionCases),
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

      const executionCases = await collectTestCases();
      const mapped = mapVitestTestResults(executionCases);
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

test("Python's base TestResult never lists passes directly; status is derived by elimination against discovered ids", () => {
  // Verified against a real `unittest.TestResult` run on Python 3.12.3: the
  // base result tracks failures, errors, skipped, expectedFailures and
  // unexpectedSuccesses, but has no `successes` attribute at all.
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
    testIds,
    failures: [`${module}.SampleCase.test_fails`],
    errors: [`${module}.SampleCase.test_errors`],
    skipped: [`${module}.SampleCase.test_skips`],
    expectedFailures: [`${module}.SampleCase.test_expected_failure`],
    unexpectedSuccesses: [`${module}.SampleCase.test_unexpected_success`],
  };

  const identities = collectPythonTestIdentities(file, testIds);
  assert.deepEqual(
    identities.find((row) => row.namePath.at(-1) === "test_passes").namePath,
    ["SampleCase", "test_passes"],
  );

  const { tests, files } = mapPythonTestResults(file, outcome);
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

test("a Python module whose process never completed earns no file credit even with a clean testIds set", () => {
  const file = `${fixtureRoot}/test_sample.py`;
  const testIds = [`test_sample.SampleCase.test_passes`];
  const { files } = mapPythonTestResults(
    file,
    {
      testIds,
      failures: [],
      errors: [],
      skipped: [],
      expectedFailures: [],
      unexpectedSuccesses: [],
    },
    "cancelled",
  );
  assert.equal(files[0].status, "failed");
});

test("assertRunnerVersion rejects a drifted collection/execution pairing", () => {
  assert.doesNotThrow(() =>
    assertRunnerVersion("node", "v22.23.2", "v22.23.2"),
  );
  assert.throws(() => assertRunnerVersion("node", "v22.23.2", "v20.11.0"), {
    name: "EvidenceError",
  });
});
