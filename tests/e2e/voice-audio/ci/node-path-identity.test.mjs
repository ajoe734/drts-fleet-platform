import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildOfflinePlan,
  discoverOfflineFiles,
  verifyOfflineReport,
} from "./discovery.mjs";
import {
  collectNodeTestIdentities,
  mapNodeTestResults,
} from "./offline-results.mjs";

const file = "tests/e2e/voice-audio/ci/probe.test.mjs";
const relative = "./" + file;
const files = discoverOfflineFiles([file]);
const candidateSha = "ab".repeat(20);
const ordinary = 'test("ordinary", () => {});';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "voice-node-path-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  return cwd;
}

// Intercept only registration. Execute the same declarations separately with
// node:test, including the real case callbacks and any module-level failure.
async function collect(cwd, declarations) {
  const module = join(cwd, "register.mjs");
  writeFileSync(
    module,
    `export default (test, describe) => { ${declarations} };`,
  );
  const { default: register } = await import(pathToFileURL(module).href);
  const children = [];
  let parent = children;
  const record = (name) => parent.push({ type: "test", name });
  record.skip = record;
  register(record, (name, body) => {
    const suite = { type: "suite", name, children: [] };
    parent.push(suite);
    const previous = parent;
    parent = suite.children;
    body();
    parent = previous;
  });
  const tests = collectNodeTestIdentities(
    [{ file: join(cwd, file), children }],
    files,
    { cwd },
  );
  return buildOfflinePlan({ candidateSha, files, tests, missingModules: [] });
}

function execute(cwd, source, options = { files }) {
  // A hoisted import allows a real declaration at the wrapper's own 1:1.
  writeFileSync(
    join(cwd, file),
    source + '\nimport { test, describe } from "node:test";',
  );
  const collector = join(cwd, "run.mjs");
  writeFileSync(
    collector,
    `
    import { run } from "node:test";
    const events = [];
    for await (const event of run(${JSON.stringify(options)})) events.push(event);
    process.stdout.write(JSON.stringify(events));
  `,
  );
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return JSON.parse(
    execFileSync(process.execPath, [collector], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 10_000,
    }),
  );
}

function verify(snapshot, mapped, status = "passed") {
  return verifyOfflineReport(snapshot, {
    candidateSha,
    planSha256: snapshot.planSha256,
    status,
    ...mapped,
  });
}

const row = (status, ...namePath) => ({ file, namePath, status });

test("a path-named skip is observed, not passed or missing, with and without a file process", async (t) => {
  const cwd = fixture(t);
  const source = `${ordinary}\ntest.skip('${relative}');`;
  const snapshot = await collect(cwd, source);
  for (const options of [{ files, isolation: "none" }, { files }]) {
    const events = execute(cwd, source, options);
    const passes = events.filter(({ type }) => type === "test:pass");
    assert.deepEqual(
      passes.map(({ data }) => [data.name, data.skip]),
      [
        ["ordinary", undefined],
        [relative, true],
      ],
    );
    const summaries = events.filter(({ type }) => type === "test:summary");
    assert.deepEqual(
      summaries.map(({ data }) => [data.file, data.success]),
      options.isolation === "none"
        ? [[undefined, true]]
        : [
            [join(cwd, file), true],
            [undefined, true],
          ],
    );
    const mapped = mapNodeTestResults(events, files, { cwd });
    assert.deepEqual(mapped.tests, [
      row("passed", "ordinary"),
      row("skipped", relative),
    ]);
    assert.deepEqual(mapped.files, [{ file, status: "failed" }]);
    const verdict = verify(snapshot, mapped);
    assert.equal(verdict.offlinePassed, false);
    assert.equal(verdict.expected, 2);
    assert.equal(verdict.executed, 1);
    assert.equal(verdict.passed, 1);
    assert.equal(verdict.skipped, 1);
    assert.deepEqual(verdict.missing.tests, []);
  }

  const partial = mapNodeTestResults(execute(cwd, ordinary), files, { cwd });
  const missing = verify(snapshot, partial);
  assert.equal(missing.offlinePassed, false);
  assert.equal(missing.skipped, 0);
  assert.deepEqual(missing.missing.tests, [{ file, namePath: [relative] }]);
  assert.deepEqual(missing.issues, ["missing_test"]);
});

test("a real first-column test and an absolute title both survive the file wrapper", async (t) => {
  const cwd = fixture(t);
  const absolute = join(cwd, file);
  const source = `test('${file}', () => {});\ntest(${JSON.stringify(absolute)}, () => {});`;
  const snapshot = await collect(cwd, source);
  const events = execute(cwd, source);
  const mapped = mapNodeTestResults(events, files, { cwd });
  assert.deepEqual(mapped.tests, [
    row("passed", file),
    row("passed", absolute),
  ]);
  assert.equal(verify(snapshot, mapped).offlinePassed, true);
  const shared = mapNodeTestResults(
    execute(cwd, source, { files, isolation: "none" }),
    files,
    {
      cwd,
      processOutcomeFor: () => "completed",
    },
  );
  assert.deepEqual(shared.tests, mapped.tests);
  assert.deepEqual(shared.files, [{ file, status: "failed" }]);
  assert.equal(verify(snapshot, shared).offlinePassed, false);
});

test("explicit non-isolated collection distinguishes a lone 1:1 pass from an empty process", async (t) => {
  const cwd = fixture(t);
  const source = `test('${file}', () => {});`;
  const snapshot = await collect(cwd, source);
  const isolation = "none";
  const events = execute(cwd, source, { files, isolation });
  const mapped = mapNodeTestResults(events, files, { cwd, isolation });
  assert.deepEqual(mapped.tests, [row("passed", file)]);
  assert.deepEqual(verify(snapshot, mapped).issues, ["file_not_passed"]);
});

test("the wrapper, a suite and its failing sibling may share the absolute title", async (t) => {
  const cwd = fixture(t);
  const absolute = join(cwd, file);
  const title = JSON.stringify(absolute);
  const source = `describe(${title}, () => test("inside", () => {}));
test(${title}, () => { throw Error("case"); });`;
  const snapshot = await collect(cwd, source);
  for (const options of [{ files: [absolute] }, { files, isolation: "none" }]) {
    const events = execute(cwd, source, options);
    const mapped = mapNodeTestResults(events, files, { cwd });
    assert.deepEqual(mapped.tests, [
      row("passed", absolute, "inside"),
      row("failed", absolute),
    ]);
    const verdict = verify(snapshot, mapped, "failed");
    assert.equal(verdict.offlinePassed, false);
    assert.equal(verdict.failed, 1);
    assert.equal(verdict.passed, 1);
    assert.deepEqual(verdict.missing.tests, []);
    assert.deepEqual(verdict.issues, [
      "file_not_passed",
      "run_not_passed",
      "test_not_passed",
    ]);
  }
});

test("interruption leaves the real suite and case enqueue types in order", (t) => {
  const cwd = fixture(t);
  const source = `describe('${file}', () => test("inside", () => {}));
test('${file}', () => {});`;
  // Drop just the top-level terminals to exercise the enqueue fallback.
  const interrupted = execute(cwd, source).filter(
    ({ type, data }) => !(type === "test:pass" && data.nesting === 0),
  );
  const mapped = mapNodeTestResults(interrupted, files, { cwd });
  assert.deepEqual(mapped.tests, [
    row("passed", file, "inside"),
    row("failed", file),
  ]);
  assert.deepEqual(mapped.files, [{ file, status: "failed" }]);
});

test("a top-level throw after an identically located pass fails the file only", async (t) => {
  const cwd = fixture(t);
  const source = `test('${relative}', () => {});`;
  const snapshot = await collect(cwd, source);
  const events = execute(cwd, source + '\nthrow Error("module");', {
    files: [relative],
  });
  const terminals = events.filter(
    ({ type }) => type === "test:pass" || type === "test:fail",
  );
  assert.deepEqual(
    terminals.map(({ type, data }) => [
      type,
      data.name,
      data.line,
      data.column,
    ]),
    [
      ["test:pass", relative, 1, 1],
      ["test:fail", relative, 1, 1],
    ],
  );
  const mapped = mapNodeTestResults(events, files, {
    cwd,
    processOutcomeFor: () => "completed",
  });
  assert.deepEqual(mapped.tests, [row("passed", relative)]);
  assert.deepEqual(mapped.files, [{ file, status: "failed" }]);
  const verdict = verify(snapshot, mapped, "failed");
  assert.equal(verdict.offlinePassed, false);
  assert.deepEqual(verdict.issues, ["file_not_passed", "run_not_passed"]);
});

test("empty and crashed processes never supply a case", (t) => {
  const cwd = fixture(t);
  for (const source of [
    "",
    'throw Error("before registration");',
    "process.exit(2);",
  ]) {
    const events = execute(cwd, source);
    assert.ok(
      events.some(
        ({ type, data }) => type === "test:start" && data.name === file,
      ),
    );
    assert.throws(() => mapNodeTestResults(events, files, { cwd }), {
      code: "no_node_cases",
    });
    assert.throws(
      () => mapNodeTestResults(events, ["other.test.mjs"], { cwd }),
      {
        code: "unknown_file",
      },
    );
  }
});
