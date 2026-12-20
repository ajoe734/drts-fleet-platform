import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { after, mock, test } from "node:test";
import { pathToFileURL } from "node:url";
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

// A real fixture directory nested directly under the repo's own tracked
// `tests/e2e/voice-audio/ci/__offline_fixture__` tree, rather than a tmpdir
// standing in for one via `asRepoFile`/`remapRows`. The path handed to
// `mapNodeTestResults`/`collectNodeTestIdentities` here is the genuine
// repository-relative string `discoverOfflineFiles` itself would resolve,
// exercising the real absolute-vs-relative boundary end to end instead of
// a test-only string substitution standing in for it.
async function withRealRepoFixtureDir(files, body) {
  const dir = join(
    fixtureRoot,
    `real-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  try {
    for (const [name, content] of Object.entries(files))
      writeFileSync(join(dir, name), content);
    // Awaited here, not merely returned: an async `body` that itself
    // `await`s (e.g. the dynamic `import()` inside
    // `collectNodeRegistrationTree`) would otherwise still be in flight
    // when `finally` removes `dir` out from under it.
    return await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Runs the real collector against genuine repository-relative paths (under
// `cwd: process.cwd()`, the repo root `node --test` itself runs from),
// never an absolute one and never a tmpdir standing in for the repo tree.
function runNodeFixtureAtRepoPaths(...repoRelativeFiles) {
  const collectorDir = mkdtempSync(
    join(tmpdir(), "voice-offline-results-node-real-repo-"),
  );
  try {
    const collector = join(collectorDir, "__collect__.mjs");
    writeFileSync(
      collector,
      `
import { run } from "node:test";
const events = [];
for await (const event of run({ files: ${JSON.stringify(repoRelativeFiles)} })) events.push(event);
process.stdout.write(JSON.stringify(events));
`,
    );
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const stdout = execFileSync(process.execPath, [collector], {
      cwd: process.cwd(),
      timeout: 10_000,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env,
    });
    return JSON.parse(stdout);
  } finally {
    rmSync(collectorDir, { recursive: true, force: true });
  }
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

// `collectNodeTestIdentities` takes `{ file, children }` registration trees
// (README.md:46's "flat `node:test` registration" interception), never the
// real `run()` event stream `mapNodeTestResults` reads - the two calls
// below are fed structurally incompatible inputs, not just the same stream
// with its status fields discarded. This builds that tree for real, from a
// *separate* recording API - never `node:test` itself, never a loader hook
// replacing it, and never anything that skips a real `node:test` run
// anywhere else in this file - whose own `describe` runs its callback body
// synchronously for real (so real nesting produces real ancestry, with no
// breadth-first reconstruction involved at all) while its `it`/`test` never
// invokes the case callback, so no case body - and none of its own
// assertions - ever executes during this collection. `source` must import
// `describe`/`it`/`test` from the literal specifier
// `./__registration_recorder__.mjs`; this writes that recorder next to it
// in `dir` and returns the tree via a plain dynamic `import()` in this same
// process, no subprocess and no module customization hook involved.
async function collectNodeRegistrationTree(dir, filename, source) {
  const recorderPath = join(dir, "__registration_recorder__.mjs");
  writeFileSync(
    recorderPath,
    `
let root = { children: [] };
let stack = [root];
export function describe(name, a, b) {
  const fn = typeof a === "function" ? a : b;
  const node = { type: "suite", name, children: [] };
  stack.at(-1).children.push(node);
  stack.push(node);
  try {
    if (fn) fn();
  } finally {
    stack.pop();
  }
}
function recordTest(name) {
  stack.at(-1).children.push({ type: "test", name });
}
export function test(name) {
  recordTest(name);
}
export const it = test;
export function __getTree() {
  return root.children;
}
`,
  );
  const registrationPath = join(
    dir,
    `__registration_${Math.random().toString(36).slice(2)}__.mjs`,
  );
  writeFileSync(registrationPath, source);
  const recorder = await import(pathToFileURL(recorderPath).href);
  await import(pathToFileURL(registrationPath).href);
  return { file: resolvePath(dir, filename), children: recorder.__getTree() };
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

      // The same `events` array that is about to be fed to the credited
      // execution (`mapNodeTestResults`) is execution-tainted evidence
      // (`test:pass`/`test:fail`/`test:summary` are all present in it) and
      // must be rejected outright by collection, never silently accepted
      // with its status fields merely ignored.
      assert.throws(
        () => collectNodeTestIdentities(events, [filename], { cwd: dir }),
        { name: "EvidenceError", code: "execution_event_in_collection" },
      );

      const registration = await collectNodeRegistrationTree(
        dir,
        filename,
        `
import { test } from "./__registration_recorder__.mjs";
test("passes");
test("skips");
test("fails");
`,
      );
      const identities = remapRows(
        collectNodeTestIdentities([registration], [filename], { cwd: dir }),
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
      const registration = await collectNodeRegistrationTree(
        dir,
        filename,
        `
import { test } from "./__registration_recorder__.mjs";
test("same title");
test("same title");
`,
      );
      const identities = remapRows(
        collectNodeTestIdentities([registration], [filename], { cwd: dir }),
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
        processOutcomeFor: () => "failed",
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

      // The top-level `throw` really does give the file's own synthetic
      // node a `test:start`/`test:fail` of its own (`data.name` equal to
      // the file string, `details.type: "test"`) - it must never surface
      // as a spurious extra case row named after the file itself.
      assert.ok(
        events.some(
          (event) =>
            event.type === "test:start" && event.data?.name === filename,
        ),
        "Node really does give the file's own synthetic node a test:start here",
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
      assert.equal(
        tests.length,
        1,
        "the file's own synthetic node must never leak in as a second, bogus case row",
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

test("a describe's own throwing after() fails that suite but can leave the file's own test:summary.success misleadingly true, and the mapper rejects the contradiction rather than trusting it", async () => {
  const filename = "node-suite-hook-fail.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-suite-hook-",
    {
      [filename]: `
import { describe, it, after } from "node:test";
describe("outer", () => {
  it("leaf", () => {});
  after(() => { throw new Error("boom"); });
});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const suiteFail = events.find(
        (event) =>
          event.type === "test:fail" && event.data?.details?.type === "suite",
      );
      assert.ok(suiteFail, "Node must report the suite's own hook failure");
      assert.equal(suiteFail.data.details.error.failureType, "hookFailed");
      const summary = events.find(
        (event) => event.type === "test:summary" && event.data?.file,
      );
      assert.equal(
        summary.data.success,
        true,
        "Node really does report this file's own summary as successful despite the suite failure",
      );

      assert.throws(
        () => mapNodeTestResults(events, [filename], { cwd: dir }),
        {
          name: "EvidenceError",
        },
      );
    },
  );
});

test("the same file reporting more than one of its own test:summary events is rejected rather than resolved by keeping the last one", async () => {
  const filename = "node-duplicate-summary.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-dup-summary-",
    {
      [filename]: `
import { test } from "node:test";
test("passes", () => {});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const doubled = [...events, ...events];
      assert.throws(
        () => mapNodeTestResults(doubled, [filename], { cwd: dir }),
        { name: "EvidenceError" },
      );
    },
  );
});

test("the final aggregate test:summary (no data.file) reporting success:false while every per-file and non-leaf outcome already read passing is a contradiction, not a silently skipped event", async () => {
  const filename = "node-aggregate-false.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-aggregate-false-",
    {
      [filename]: `
import { test } from "node:test";
test("passes", () => {});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const aggregateIndex = events.findIndex(
        (event) =>
          event.type === "test:summary" && typeof event.data?.file !== "string",
      );
      assert.ok(
        aggregateIndex !== -1,
        "real Node really does emit a final aggregate test:summary with no data.file",
      );
      assert.equal(
        events[aggregateIndex].data.success,
        true,
        "this run's own aggregate genuinely reads success:true before the mutation below",
      );
      const mutated = [...events];
      mutated[aggregateIndex] = {
        ...mutated[aggregateIndex],
        data: { ...mutated[aggregateIndex].data, success: false },
      };
      // Every per-file summary and non-leaf event this run produced still
      // reads passing; only the aggregate was mutated. Silently skipping
      // this aggregate (as a non-per-file event) would still return
      // files: [{ status: "passed" }] here.
      assert.throws(
        () => mapNodeTestResults(mutated, [filename], { cwd: dir }),
        { name: "EvidenceError", code: "contradictory_file_outcome" },
      );
    },
  );
});

test("the final aggregate test:summary appearing more than once is rejected rather than resolved by keeping the last one", async () => {
  const filename = "node-aggregate-duplicate.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-aggregate-duplicate-",
    {
      [filename]: `
import { test } from "node:test";
test("passes", () => {});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const aggregate = events.find(
        (event) =>
          event.type === "test:summary" && typeof event.data?.file !== "string",
      );
      assert.ok(aggregate, "real Node really does emit this aggregate");
      const duplicated = [...events, aggregate];
      assert.throws(
        () => mapNodeTestResults(duplicated, [filename], { cwd: dir }),
        { name: "EvidenceError", code: "duplicate_aggregate_summary" },
      );
    },
  );
});

test("a non-leaf test:fail event missing its own data.file is rejected rather than silently skipped", async () => {
  const filename = "node-suite-hook-fail-no-file.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-suite-hook-fail-no-file-",
    {
      [filename]: `
import { describe, it, after } from "node:test";
describe("outer", () => {
  it("leaf", () => {});
  after(() => { throw new Error("boom"); });
});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const suiteFailIndex = events.findIndex(
        (event) =>
          event.type === "test:fail" && event.data?.details?.type === "suite",
      );
      assert.ok(
        suiteFailIndex !== -1,
        "real Node really does report the suite's own hook failure as a non-leaf test:fail with data.file present",
      );
      assert.equal(typeof events[suiteFailIndex].data.file, "string");
      const mutated = [...events];
      const dataWithoutFile = { ...mutated[suiteFailIndex].data };
      delete dataWithoutFile.file;
      mutated[suiteFailIndex] = {
        ...mutated[suiteFailIndex],
        data: dataWithoutFile,
      };
      assert.throws(
        () => mapNodeTestResults(mutated, [filename], { cwd: dir }),
        { name: "EvidenceError", code: "non_leaf_fail_missing_file" },
      );
    },
  );
});

test('a hook thrown at a file\'s own top level (outside any describe) fails that file even though its own test:summary.success reads true, and details.type is undefined rather than "suite"', async () => {
  const filename = "node-top-level-hook-fail.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-top-level-hook-",
    {
      [filename]: `
import { test, after } from "node:test";
test("ok", () => {});
after(() => { throw new Error("boom"); });
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const hookFail = events.find(
        (event) =>
          event.type === "test:fail" &&
          event.data?.details?.error?.failureType === "hookFailed",
      );
      assert.ok(hookFail, "Node must report the top-level hook's own failure");
      assert.equal(
        hookFail.data.details.type,
        undefined,
        "a top-level hook failure carries no details.type at all, unlike a describe's own suite failure",
      );
      const summary = events.find(
        (event) => event.type === "test:summary" && event.data?.file,
      );
      assert.equal(
        summary.data.success,
        true,
        "Node really does report this file's own summary as successful despite the top-level hook failure",
      );

      assert.throws(
        () => mapNodeTestResults(events, [filename], { cwd: dir }),
        {
          name: "EvidenceError",
          code: "contradictory_file_outcome",
        },
      );
    },
  );
});

test("processOutcomeFor can only downgrade a file this run's own evidence already shows completed; it can never upgrade one already shown failed back to completed", async () => {
  const filename = "node-summary-false-override.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-summary-false-override-",
    {
      [filename]: `
import { test } from "node:test";
test("passes", () => {});
throw new Error("boom after registration");
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const { files } = mapNodeTestResults(events, [filename], {
        cwd: dir,
        // A caller that always claims "completed" must never be able to
        // resurrect a file this run's own test:summary already shows
        // failed (success: false).
        processOutcomeFor: () => "completed",
      });
      assert.equal(files[0].status, "failed");
    },
  );
});

test("an unknown or missing processOutcomeFor return value is rejected even when this run's own evidence already shows the file failed, never silently short-circuited to 'failed' unvalidated", async () => {
  const filename = "node-summary-false-bogus-override.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-summary-false-bogus-override-",
    {
      [filename]: `
import { test } from "node:test";
test("passes", () => {});
throw new Error("boom after registration");
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      assert.throws(
        () =>
          mapNodeTestResults(events, [filename], {
            cwd: dir,
            processOutcomeFor: () => "bogus",
          }),
        { name: "EvidenceError", code: "unknown_process_outcome" },
      );
      assert.throws(
        () =>
          mapNodeTestResults(events, [filename], {
            cwd: dir,
            processOutcomeFor: () => undefined,
          }),
        { name: "EvidenceError", code: "unknown_process_outcome" },
      );
    },
  );
});

test("a suite and a sibling test sharing the same name and nesting are tracked independently: the failing test never inherits the passing suite's own status", async () => {
  const filename = "node-name-collision.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-name-collision-",
    {
      [filename]: `
import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
describe("foo", () => { it("inside", () => {}); });
test("foo", () => { assert.equal(1, 2); });
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      const { tests } = mapNodeTestResults(events, [filename], { cwd: dir });
      const topLevelFoo = tests.find(
        (row) => row.namePath.length === 1 && row.namePath[0] === "foo",
      );
      assert.ok(
        topLevelFoo,
        'the standalone test("foo", ...) must get its own row',
      );
      assert.equal(
        topLevelFoo.status,
        "failed",
        'it must never inherit the sibling describe("foo", ...) suite\'s own passing status',
      );
      const inside = tests.find((row) => row.namePath.at(-1) === "inside");
      assert.equal(inside.status, "passed");
      // Exactly two leaf rows: the suite "foo" itself is never a row.
      assert.equal(tests.length, 2);
    },
  );
});

test("a child cancelled by a throwing before() hook before it could even be enqueued still gets a row, mapped to cancelled rather than crashing the mapper", async () => {
  const filename = "node-before-throws.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-before-throws-",
    {
      [filename]: `
import { describe, it, before } from "node:test";
describe("s", () => {
  before(() => { throw new Error("boom"); });
  it("leaf", () => {});
});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      assert.ok(
        !events.some(
          (event) =>
            event.type === "test:enqueue" && event.data?.name === "leaf",
        ),
        "the real runner must never enqueue a child cancelled before registration",
      );
      const { tests, files } = mapNodeTestResults(events, [filename], {
        cwd: dir,
      });
      const leaf = tests.find((row) => row.namePath.at(-1) === "leaf");
      assert.ok(leaf, "the cancelled child must still get a row");
      assert.equal(leaf.status, "cancelled");
      assert.equal(files[0].status, "failed");
    },
  );
});

test("a before()-cancelled child sharing its (file, nesting, name) key with an unrelated sibling's nested describe keeps its own row rather than vanishing into that sibling's suite type", async () => {
  const filename = "node-before-throws-key-collision.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-before-throws-collision-",
    {
      [filename]: `
import { describe, it, before } from "node:test";
describe("s1", () => {
  before(() => { throw new Error("boom"); });
  it("leaf", () => {});
});
describe("s2", () => {
  describe("leaf", () => {
    it("x", () => {});
  });
});
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      // Real Node never enqueues `s1`'s cancelled child at all, but does
      // enqueue `s2`'s nested `describe("leaf", ...)` as a `"suite"` - both
      // share the exact same `(file, nesting: 1, name: "leaf")` key.
      assert.ok(
        !events.some(
          (event) =>
            event.type === "test:enqueue" &&
            event.data?.nesting === 1 &&
            event.data?.name === "leaf" &&
            event.data?.type === "test",
        ),
        "s1's cancelled leaf must never itself enqueue as a test",
      );
      assert.ok(
        events.some(
          (event) =>
            event.type === "test:enqueue" &&
            event.data?.nesting === 1 &&
            event.data?.name === "leaf" &&
            event.data?.type === "suite",
        ),
        "s2's nested describe('leaf', ...) must enqueue as a suite under the same key",
      );

      const { tests, files } = mapNodeTestResults(events, [filename], {
        cwd: dir,
      });
      const s1Leaf = tests.find(
        (row) => row.namePath.length === 2 && row.namePath[0] === "s1",
      );
      assert.ok(
        s1Leaf,
        "the cancelled s1>leaf row must not disappear because s2's same-keyed describe('leaf', ...) looks like a suite",
      );
      assert.equal(s1Leaf.status, "cancelled");
      const s2X = tests.find((row) => row.namePath.at(-1) === "x");
      assert.ok(s2X, "s2's real leaf case x must still get its own row");
      assert.equal(s2X.status, "passed");
      // Exactly two leaf rows: s2's own describe("leaf", ...) suite is
      // never a row, and s1's own describe("s1", ...) suite is never one
      // either.
      assert.equal(tests.length, 2);
      assert.equal(files[0].status, "failed");
    },
  );
});

test("two nested Node describes around one it produce exactly one leaf case end to end, verified against a genuine repository-relative path rather than remapRows' tmpdir substitution", async () => {
  const filename = "node-nested-describe.test.mjs";
  await withRealRepoFixtureDir(
    {
      [filename]: `
import { describe, it } from "node:test";
describe("outer", () => {
  describe("inner", () => {
    it("leaf", () => {});
  });
});
`,
    },
    async (dir) => {
      const file = join(dir, filename);
      const events = runNodeFixtureAtRepoPaths(file);
      const registration = await collectNodeRegistrationTree(
        dir,
        filename,
        `
import { describe, it } from "./__registration_recorder__.mjs";
describe("outer", () => {
  describe("inner", () => {
    it("leaf");
  });
});
`,
      );
      const identities = collectNodeTestIdentities([registration], [file]);
      assert.equal(identities.length, 1);
      assert.deepEqual(identities[0], {
        file,
        namePath: ["outer", "inner", "leaf"],
      });

      const plan = buildOfflinePlan({
        candidateSha,
        files: discoverOfflineFiles([file]),
        tests: identities,
        missingModules: [],
      });

      const { tests, files } = mapNodeTestResults(events, [file]);
      assert.equal(tests.length, 1);
      assert.deepEqual(tests[0].namePath, ["outer", "inner", "leaf"]);
      assert.equal(tests[0].status, "passed");
      assert.equal(files[0].status, "passed");

      const verdict = verifyOfflineReport(plan, {
        candidateSha,
        planSha256: plan.planSha256,
        status: "passed",
        files,
        tests,
      });
      assert.equal(verdict.offlinePassed, true);
      assert.deepEqual(verdict.issues, []);
    },
  );
});

test("two independently registered sibling describes keep each child under its own real parent end to end, against real Node's breadth-first, parent-less test:enqueue ordering for the exact same structure", async () => {
  const filename = "node-parallel-describe.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-parallel-describe-",
    {
      [filename]: `
import { describe, it } from "node:test";
describe("suiteA", () => { it("a1", () => {}); });
describe("suiteB", () => { it("b1", () => {}); });
`,
    },
    async (dir) => {
      const events = await runNodeFixture(dir, filename);
      // Real Node enqueues both nesting-0 siblings before either one's own
      // child enqueues at nesting 1 - breadth-first, with no parent
      // reference at all - which is exactly the ordering a flat "last seen
      // name at this nesting" reconstruction cannot tell apart.
      const enqueueOrder = events
        .filter((event) => event.type === "test:enqueue")
        .slice(1)
        .map((event) => ({
          nesting: event.data.nesting,
          name: event.data.name,
        }));
      assert.deepEqual(enqueueOrder, [
        { nesting: 0, name: "suiteA" },
        { nesting: 0, name: "suiteB" },
        { nesting: 1, name: "a1" },
        { nesting: 1, name: "b1" },
      ]);

      // Independent pre-collection: a *separate* recording API, never
      // node:test and never a loader hook replacing it. Its own `describe`
      // runs for real, giving each child its real parent through real
      // call nesting rather than a reconstructed flat key; its own `it`
      // never invokes the case callback below - if it ever did, the throw
      // would reject this very call and fail this test outright, proving
      // zero case-body execution during collection.
      const registration = await collectNodeRegistrationTree(
        dir,
        filename,
        `
import { describe, it } from "./__registration_recorder__.mjs";
describe("suiteA", () => {
  it("a1", () => { throw new Error("must never run during collection"); });
});
describe("suiteB", () => {
  it("b1", () => { throw new Error("must never run during collection"); });
});
`,
      );
      const identities = remapRows(
        collectNodeTestIdentities([registration], [filename], { cwd: dir }),
        filename,
      );
      assert.deepEqual(
        identities.map((row) => row.namePath).sort(),
        [
          ["suiteA", "a1"],
          ["suiteB", "b1"],
        ].sort(),
      );

      const { tests, files } = mapNodeTestResults(events, [filename], {
        cwd: dir,
      });
      assert.deepEqual(
        tests.map((row) => row.namePath).sort(),
        [
          ["suiteA", "a1"],
          ["suiteB", "b1"],
        ].sort(),
        "real execution must agree with independent pre-collection: neither sibling's child is misattributed to the other",
      );

      const plan = buildOfflinePlan({
        candidateSha,
        files: [asRepoFile(filename, filename)],
        tests: identities,
        missingModules: [],
      });
      const verdict = verifyOfflineReport(plan, {
        candidateSha,
        planSha256: plan.planSha256,
        status: "passed",
        files: remapRows(files, filename),
        tests: remapRows(tests, filename),
      });
      assert.equal(verdict.offlinePassed, true);
      assert.deepEqual(verdict.issues, []);
    },
  );
});

test("groupFiles never de-duplicates repeated file rows: the same relativeModuleId appearing twice in testModules produces two files rows, not one", () => {
  function fakeVitestModule(relativeModuleId, status) {
    const module = {
      type: "module",
      relativeModuleId,
      state: () => status,
    };
    const testCase = {
      type: "test",
      name: "case",
      parent: module,
      options: { mode: "run" },
      result: () => ({ state: status }),
    };
    module.children = { allTests: () => [testCase] };
    return module;
  }
  const mapped = mapVitestTestResults([
    fakeVitestModule("dup.test.ts", "passed"),
    fakeVitestModule("dup.test.ts", "passed"),
  ]);
  assert.equal(mapped.tests.length, 2);
  assert.equal(mapped.files.length, 2);
  assert.ok(mapped.files.every((row) => row.file === "dup.test.ts"));
});

test("an unrecognised Vitest module.state() is rejected rather than silently folded into failed", () => {
  const module = {
    type: "module",
    relativeModuleId: "weird.test.ts",
    state: () => "weird_unknown_state",
  };
  const testCase = {
    type: "test",
    name: "case",
    parent: module,
    options: { mode: "run" },
    result: () => ({ state: "passed" }),
  };
  module.children = { allTests: () => [testCase] };
  assert.throws(() => mapVitestTestResults([module]), {
    name: "EvidenceError",
  });
});

test("two TestModule instances sharing a relativeModuleId but reporting different state() are tracked by their own position, never collapsed by a name-keyed Map", () => {
  function fakeVitestModule(relativeModuleId, moduleState) {
    const module = {
      type: "module",
      relativeModuleId,
      state: () => moduleState,
    };
    const testCase = {
      type: "test",
      name: "case",
      parent: module,
      options: { mode: "run" },
      // Every case still reads "passed" individually, exactly like a real
      // throwing afterAll: only the module's own state() disagrees.
      result: () => ({ state: "passed" }),
    };
    module.children = { allTests: () => [testCase] };
    return module;
  }
  const mapped = mapVitestTestResults([
    fakeVitestModule("dup.test.ts", "failed"),
    fakeVitestModule("dup.test.ts", "passed"),
  ]);
  assert.equal(mapped.tests.length, 2);
  assert.ok(mapped.tests.every((row) => row.status === "passed"));
  assert.equal(mapped.files.length, 2);
  const statuses = mapped.files.map((row) => row.status).sort();
  // A name-keyed Map would let the second ("passed") instance overwrite the
  // first ("failed") one, reporting both rows as passed.
  assert.deepEqual(statuses, ["failed", "passed"]);
});

test("Vitest's processOutcomeFor can only downgrade a module instance this run's own state() already shows passed; it can never upgrade one already shown failed back to completed", () => {
  const module = {
    type: "module",
    relativeModuleId: "always-failed.test.ts",
    state: () => "failed",
  };
  const testCase = {
    type: "test",
    name: "case",
    parent: module,
    options: { mode: "run" },
    result: () => ({ state: "passed" }),
  };
  module.children = { allTests: () => [testCase] };
  const mapped = mapVitestTestResults([module], {
    processOutcomeFor: () => "completed",
  });
  assert.equal(mapped.files[0].status, "failed");
});

test("an unknown or missing Vitest processOutcomeFor return value is rejected even when state() already shows the module failed, never silently short-circuited to 'failed' unvalidated", () => {
  function fakeFailedModule() {
    const module = {
      type: "module",
      relativeModuleId: "always-failed.test.ts",
      state: () => "failed",
    };
    const testCase = {
      type: "test",
      name: "case",
      parent: module,
      options: { mode: "run" },
      result: () => ({ state: "passed" }),
    };
    module.children = { allTests: () => [testCase] };
    return module;
  }
  assert.throws(
    () =>
      mapVitestTestResults([fakeFailedModule()], {
        processOutcomeFor: () => "bogus",
      }),
    { name: "EvidenceError", code: "unknown_process_outcome" },
  );
  assert.throws(
    () =>
      mapVitestTestResults([fakeFailedModule()], {
        processOutcomeFor: () => undefined,
      }),
    { name: "EvidenceError", code: "unknown_process_outcome" },
  );
});

test("a Node run covering only one of two independently tracked files is rejected end to end by discoverOfflineFiles(trackedFiles), never silently accepted", async () => {
  const present = "node-present.test.mjs";
  const dropped = "node-dropped.test.mjs";
  await withFixtureDir(
    "voice-offline-results-node-e2e-missing-file-",
    {
      [present]: `
import { test } from "node:test";
test("passes", () => {});
`,
    },
    async (dir) => {
      // Only `present` is ever independently registered; `dropped` is part
      // of the independently known (COMPOSE-supplied) file tree but
      // produced no registration at all, exactly like a runner that
      // silently drops a whole tracked file.
      const registration = await collectNodeRegistrationTree(
        dir,
        present,
        `
import { test } from "./__registration_recorder__.mjs";
test("passes");
`,
      );
      const identities = remapRows(
        collectNodeTestIdentities([registration], [present], { cwd: dir }),
        present,
      );
      const trackedFiles = [
        asRepoFile(present, present),
        asRepoFile(dropped, dropped),
      ];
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
        // `ctx.collect()` resolves every module and case without running
        // any case body at all (verified against Vitest 4.1.4: every case
        // and its module both still read "pending"); this - never a second
        // `ctx.start()` whose results happen to get read for names only -
        // is the genuinely independent, pre-execution collection call.
        const { testModules: collectionModules } = await ctx.collect();
        assert.ok(
          collectionModules.every((module) => module.state() === "pending"),
          "ctx.collect() must never execute a case body",
        );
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

        // The plan's file denominator comes from the independent tracked
        // file tree, never from `filesFromTests(identities)`.
        const trackedFiles = [asRepoFile(filename, filename)];
        const plan = buildOfflinePlan({
          candidateSha,
          files: discoverOfflineFiles(trackedFiles),
          tests: identities,
          missingModules: [],
        });

        await ctx.start();
        const executionModules = [...ctx.state.getTestModules()];
        const mapped = mapVitestTestResults(executionModules);
        const tests = remapRows(mapped.tests, filename);
        const files = remapRows(mapped.files, filename);
        const byTestId = new Map(tests.map((row) => [row.testId, row.status]));
        assert.equal(
          new Set(eachRows.map((row) => byTestId.get(row.testId))).size,
          1,
        );
        assert.ok(
          eachRows.every((row) => byTestId.get(row.testId) === "passed"),
        );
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
        assert.deepEqual(verdict.issues, [
          "file_not_passed",
          "test_not_passed",
        ]);
        assert.equal(verdict.passed, 2);
        assert.equal(verdict.failed, 1);
        assert.equal(verdict.skipped, 1);
      } finally {
        await ctx.close();
        process.exitCode = exitCodeBefore;
      }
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

test("a Vitest collection covering only one of two independently tracked files is rejected end to end by discoverOfflineFiles(trackedFiles), never silently accepted", async () => {
  const { createVitest } = await import("vitest/node");
  const present = "vitest-present.test.ts";
  const dropped = "vitest-dropped.test.ts";
  await withFixtureDir(
    "voice-offline-results-vitest-e2e-missing-file-",
    {
      [present]: `
import { it, expect } from "vitest";
it("passes", () => { expect(true).toBe(true); });
`,
    },
    async (dir) => {
      const ctx = await createVitest("test", {
        root: dir,
        watch: false,
        reporters: [],
        include: [present, dropped],
      });
      try {
        // `dropped` never exists on disk, exactly like a runner whose own
        // file resolution silently drops a whole tracked file: Vitest's
        // own collection simply never reports it, resolving only `present`.
        const { testModules } = await ctx.collect();
        assert.deepEqual(
          testModules.map((module) => module.relativeModuleId),
          [present],
        );
        const identities = remapRows(
          collectVitestTestIdentities(testModules),
          present,
        );
        const trackedFiles = [
          asRepoFile(present, present),
          asRepoFile(dropped, dropped),
        ];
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
      } finally {
        await ctx.close();
      }
    },
  );
});

// Reproduces the exact scenarios the review flagged against a real
// `unittest.TestResult` subclass that tracks `addSuccess` itself (the base
// class has no such attribute at all): an empty suite, a suite that only
// ran one of two collected ids, a case run twice, subtests whose own params
// repr or message contain parentheses, and a `tearDownClass` that raises.
function runPythonProbe() {
  const script = `
import json, unittest

class Sample(unittest.TestCase):
    def test_a(self):
        pass
    def test_b(self):
        with self.subTest(i=1):
            self.skipTest("sub skip")
    def test_pair(self):
        with self.subTest(pair=(1, 2)):
            self.fail("nested paren params")
    def test_msg_pair(self):
        with self.subTest(msg="m (x)", pair=(1, 2)):
            self.fail("msg and nested paren params")

class TearDownClassFails(unittest.TestCase):
    def test_ok(self):
        pass
    @classmethod
    def tearDownClass(cls):
        raise RuntimeError("boom in tearDownClass")

class CustomResult(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.started = []
        self.successes = []
        self.events = {"failures": [], "errors": [], "skipped": []}
    def startTest(self, test):
        super().startTest(test)
        self.started.append(test.id())
        self.offsets = {k: len(getattr(self, k)) for k in self.events}
    def addSuccess(self, test):
        super().addSuccess(test)
        self.successes.append(test.id())
    def stopTest(self, test):
        for key, start in self.offsets.items():
            for item, _ in getattr(self, key)[start:]:
                event = dict(id=item.id(), run=len(self.started)-1)
                if isinstance(item, unittest.case._SubTest):
                    if item.test_case is not test:
                        raise ValueError("wrong parent")
                    event["parentId"] = item.test_case.id()
                elif item is not test:
                    raise ValueError("unknown test")
                self.events[key].append(event)
        super().stopTest(test)

def summarize(result):
    # Class and module fixtures run outside startTest/stopTest.
    for key in ("errors", "skipped"):
        for item, _ in getattr(result, key):
            if isinstance(item, unittest.suite._ErrorHolder):
                result.events[key].append(dict(fixtureId=item.id()))
    return {
        "testsRun": result.testsRun,
        "wasSuccessful": result.wasSuccessful(),
        "started": result.started,
        "successes": result.successes,
        **result.events,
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
test_pair = [t for t in full if t.id().endswith("test_pair")][0]
test_msg_pair = [t for t in full if t.id().endswith("test_msg_pair")][0]
tdc_tests = list(loader.loadTestsFromTestCase(TearDownClassFails))

print(json.dumps({
    "testIds": test_ids,
    "empty": run([]),
    "onlyA": run([test_a]),
    "aTwice": run([test_a, test_a]),
    "full": run(full),
    "subtestParens": run([test_pair]),
    "subtestMsgParens": run([test_msg_pair]),
    "tearDownClassFails": run(tdc_tests),
}))
`;
  const stdout = execFileSync("python3", ["-B", "-c", script], {
    timeout: 15_000,
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

test("Python's wasSuccessful/testsRun never substitute for a per-case recorded outcome: a partially-run suite leaves the un-run id absent rather than defaulting it to passed", () => {
  const probe = runPythonProbe();
  const [testA, testB] = probe.testIds;
  const file = `${fixtureRoot}/test_sample.py`;

  // Naive logic ("nothing failed/skipped/errored, so it must have passed")
  // is exactly what the review reproduced: both real scenarios below report
  // `wasSuccessful: true`, yet neither genuinely ran every collected case.
  assert.equal(probe.empty.wasSuccessful, true);
  assert.equal(probe.empty.testsRun, 0);
  assert.equal(probe.onlyA.wasSuccessful, true);
  assert.equal(probe.onlyA.testsRun, 1);
  assert.equal(probe.aTwice.testsRun, 2);

  // An empty suite resolves zero cases at all - the mapper itself rejects
  // that directly, independent of whatever `buildOfflinePlan` later does
  // with the (still independently collected) `testIds`.
  assert.throws(
    () => mapPythonTestResults(file, probe.testIds, probe.empty, "completed"),
    { name: "EvidenceError" },
    "an empty suite must not credit either collected case",
  );

  // `testB` never ran: it is simply absent from `onlyA.tests` rather than
  // defaulted to passed. Its absence is still rejected end to end, but by
  // `buildOfflinePlan`'s own `missing_test` detection against the
  // independently collected identities - never by this mapper guessing at
  // a status for an id it never saw any evidence for.
  const onlyA = mapPythonTestResults(
    file,
    probe.testIds,
    probe.onlyA,
    "completed",
  );
  assert.deepEqual(
    onlyA.tests.map((row) => row.namePath.at(-1)),
    [testA.split(".").pop()],
  );
  const identities = collectPythonTestIdentities(file, probe.testIds);
  const plan = buildOfflinePlan({
    candidateSha,
    files: [file],
    tests: identities,
    missingModules: [],
  });
  const onlyAVerdict = verifyOfflineReport(plan, {
    candidateSha,
    planSha256: plan.planSha256,
    status: "passed",
    files: onlyA.files,
    tests: onlyA.tests,
  });
  assert.equal(onlyAVerdict.offlinePassed, false);
  assert.ok(onlyAVerdict.issues.includes("missing_test"));

  // Running the same collected id twice is genuine, duplicated evidence -
  // both runs are kept as their own row, not merged into one, so a
  // single-case plan correctly flags the second occurrence as a duplicate
  // rather than crediting it quietly.
  const dup = mapPythonTestResults(file, [testA], probe.aTwice, "completed");
  assert.equal(dup.tests.length, 2);
  assert.ok(dup.tests.every((row) => row.status === "passed"));
  const dupPlan = buildOfflinePlan({
    candidateSha,
    files: [file],
    tests: [{ file, namePath: pythonNamePath(testA) }],
    missingModules: [],
  });
  const dupVerdict = verifyOfflineReport(dupPlan, {
    candidateSha,
    planSha256: dupPlan.planSha256,
    status: "passed",
    files: dup.files,
    tests: dup.tests,
  });
  assert.equal(dupVerdict.offlinePassed, false);
  assert.ok(dupVerdict.issues.includes("duplicate_test"));

  // Only the native subTest event identifies the skipped parent.
  assert.deepEqual(probe.full.started, probe.testIds);
  assert.deepEqual(probe.full.skipped, [
    { id: `${testB} (i=1)`, parentId: testB, run: 1 },
  ]);
  const full = mapPythonTestResults(
    file,
    probe.testIds,
    probe.full,
    "completed",
  );
  const byLeaf = new Map(
    full.tests.map((row) => [row.namePath.at(-1), row.status]),
  );
  assert.equal(byLeaf.get(testA.split(".").pop()), "passed");
  assert.equal(byLeaf.get(testB.split(".").pop()), "skipped");
});

function pythonNamePath(testId) {
  return testId.split(".");
}

test("a subtest whose own params repr nests parentheses, or combines a [msg] segment with nested parentheses, still folds onto its real parent id rather than failing to match at all", () => {
  const probe = runPythonProbe();
  const file = `${fixtureRoot}/test_sample.py`;
  const pairId = probe.testIds.find((id) => id.endsWith("test_pair"));
  const msgPairId = probe.testIds.find((id) => id.endsWith("test_msg_pair"));

  const pair = mapPythonTestResults(
    file,
    [pairId],
    probe.subtestParens,
    "completed",
  );
  assert.equal(pair.tests.length, 1);
  assert.deepEqual(pair.tests[0].namePath, pythonNamePath(pairId));
  assert.equal(pair.tests[0].status, "failed");

  const msgPair = mapPythonTestResults(
    file,
    [msgPairId],
    probe.subtestMsgParens,
    "completed",
  );
  assert.equal(msgPair.tests.length, 1);
  assert.deepEqual(msgPair.tests[0].namePath, pythonNamePath(msgPairId));
  assert.equal(msgPair.tests[0].status, "failed");
});

test("an _ErrorHolder id for a raised tearDownClass is never mistaken for a real case; it fails the whole file even though the real case inside it passed", () => {
  const probe = runPythonProbe();
  const file = `${fixtureRoot}/test_sample.py`;
  const testIds = ["__main__.TearDownClassFails.test_ok"];

  assert.deepEqual(probe.tearDownClassFails.started, testIds);
  assert.deepEqual(probe.tearDownClassFails.errors, [
    { fixtureId: "tearDownClass (__main__.TearDownClassFails)" },
  ]);
  const mapped = mapPythonTestResults(
    file,
    testIds,
    probe.tearDownClassFails,
    "completed",
  );
  assert.equal(mapped.tests.length, 1);
  assert.equal(mapped.tests[0].status, "passed");
  assert.equal(
    mapped.files[0].status,
    "failed",
    "the raised tearDownClass must fail the file even though its real case passed",
  );
});

test("an unknown or missing processOutcome is rejected even when a raised fixture (tearDownClass etc.) is about to force the file to failed anyway", () => {
  const probe = runPythonProbe();
  const file = `${fixtureRoot}/test_sample.py`;
  const testIds = ["__main__.TearDownClassFails.test_ok"];

  // Passing the literal "failed" fallback through `fileStatus` whenever
  // `fixtureFailed` is true must never substitute for validating the
  // caller's own `processOutcome` argument: an unknown string or a missing
  // value there has to be rejected regardless of what the fixture failure
  // would otherwise force the file's status to.
  for (const badOutcome of [undefined, "bogus"]) {
    assert.throws(
      () =>
        mapPythonTestResults(
          file,
          testIds,
          probe.tearDownClassFails,
          badOutcome,
        ),
      { name: "EvidenceError", code: "unknown_process_outcome" },
    );
  }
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

  const { tests, files } = mapPythonTestResults(
    file,
    testIds,
    outcome,
    "completed",
  );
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
  // Each file is its own Python process with its own `TestResult`; the two
  // outcomes are kept separate (never a single shared object) so neither
  // call's rows can pick up the other file's id.
  const outcomeA = { successes: ["a.Sample.test_case"] };
  const outcomeB = { successes: ["b.Sample.test_case"] };

  const identitiesA = collectPythonTestIdentities(fileA, testIdsA);
  const identitiesB = collectPythonTestIdentities(fileB, testIdsB);
  assert.deepEqual(identitiesA[0].namePath, ["a", "Sample", "test_case"]);
  assert.deepEqual(identitiesB[0].namePath, ["b", "Sample", "test_case"]);

  const mappedA = mapPythonTestResults(fileA, testIdsA, outcomeA, "completed");
  const mappedB = mapPythonTestResults(fileB, testIdsB, outcomeB, "completed");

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
