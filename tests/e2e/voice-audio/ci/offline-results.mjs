import { check } from "../evidence/format.mjs";

// Pure conversion only. Nothing here runs a suite, starts a process, or
// decides whether a case was ever executed; COMPOSE still owns triggering
// the three runners and keeping their collection and execution calls
// independent of each other.

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A file is only "passed" when its own process finished normally and every
// observed case for it is "passed". An empty case list (nothing observed
// for a file that was supposed to run) never counts as passed.
function fileStatus(statuses, processOutcome) {
  if (processOutcome !== "completed") return "failed";
  if (statuses.length === 0) return "failed";
  return statuses.every((status) => status === "passed") ? "passed" : "failed";
}

function groupFiles(tests, processOutcomeFor) {
  const byFile = new Map();
  for (const { file, status } of tests) {
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(status);
  }
  return [...byFile.entries()]
    .map(([file, statuses]) => ({
      file,
      status: fileStatus(statuses, processOutcomeFor(file)),
    }))
    .sort((a, b) => compare(a.file, b.file));
}

export function filesFromTests(tests) {
  return [...new Set(tests.map(({ file }) => file))].sort();
}

// Collection and execution must come from two calls the controller triggers
// independently; this only rejects a drifted pairing after the fact.
export function assertRunnerVersion(name, expected, actual) {
  check(expected === actual, `runnerVersion.${name}`, "version_mismatch");
}

// ---------------------------------------------------------------------
// Node `node:test` run() events. Real behaviour (verified against Node
// 22.23.2): a skipped case still fires `test:pass` with `data.skip` set, and
// a todo case fires `test:pass` or `test:fail` with `data.todo` set. A
// subtest cancelled by a timed-out or already-finished parent reports
// `test:fail` with `data.details.error.failureType` of `cancelledByParent`
// or `parentAlreadyFinished`. `test:start` always precedes the terminal
// event for every ancestor, including ones that themselves get skipped.
// -----------------------------------------------------------------------

function nodeCaseStatus(type, data) {
  const failureType = data.details?.error?.failureType;
  if (
    failureType === "cancelledByParent" ||
    failureType === "parentAlreadyFinished"
  )
    return "cancelled";
  if (data.todo) return "todo";
  if (data.skip) return "skipped";
  return type === "test:pass" ? "passed" : "failed";
}

function nodeTestRows(events) {
  const ancestry = new Map();
  const rows = [];
  for (const event of events) {
    const data = event?.data;
    if (
      !data ||
      typeof data.file !== "string" ||
      !Number.isInteger(data.nesting)
    )
      continue;
    if (event.type === "test:start") {
      const stack = ancestry.get(data.file) ?? [];
      stack.length = data.nesting;
      stack[data.nesting] = data.name;
      ancestry.set(data.file, stack);
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const stack = ancestry.get(data.file) ?? [];
    rows.push({
      file: data.file,
      namePath: [...stack.slice(0, data.nesting), data.name],
      status: nodeCaseStatus(event.type, data),
    });
  }
  return rows;
}

// Identity only, discarding every status. Feed this from a collection call
// whose outcome is never reused as the credited execution.
export function collectNodeTestIdentities(events) {
  return nodeTestRows(events).map(({ file, namePath }) => ({ file, namePath }));
}

export function mapNodeTestResults(
  events,
  processOutcomeFor = () => "completed",
) {
  const tests = nodeTestRows(events);
  check(tests.length > 0, "events", "no_node_cases");
  return { tests, files: groupFiles(tests, processOutcomeFor) };
}

// ---------------------------------------------------------------------
// Vitest's public reporter task model (verified against Vitest 4.1.4).
// `testCase.id` is the native per-task id, stable across runs and distinct
// per expanded `it.each` row even when every row shares the same literal
// title. `testCase.options.mode` distinguishes a declared `skip`/`todo`
// case from one whose `result().state` is merely "skipped" because a
// sibling used `.only` or `ctx.skip()` ran dynamically; the latter still
// falls through to `result().state`.
// -----------------------------------------------------------------------

function vitestNamePath(testCase) {
  const segments = [];
  let node = testCase.parent;
  while (node && node.type === "suite") {
    segments.unshift(node.name);
    node = node.parent;
  }
  segments.push(testCase.name);
  return segments;
}

function vitestCaseStatus(testCase) {
  const { mode } = testCase.options;
  if (mode === "todo") return "todo";
  if (mode === "skip") return "skipped";
  const state = testCase.result().state;
  if (state === "pending") return "cancelled";
  check(
    state === "passed" || state === "failed" || state === "skipped",
    "vitest.result.state",
    "unknown_status",
  );
  return state;
}

function vitestTestRows(testCases) {
  return [...testCases].map((testCase) => ({
    file: testCase.module.relativeModuleId,
    namePath: vitestNamePath(testCase),
    testId: testCase.id,
    status: vitestCaseStatus(testCase),
  }));
}

export function collectVitestTestIdentities(testCases) {
  return vitestTestRows(testCases).map(({ file, namePath, testId }) => ({
    file,
    namePath,
    testId,
  }));
}

export function mapVitestTestResults(
  testCases,
  processOutcomeFor = () => "completed",
) {
  const tests = vitestTestRows(testCases);
  check(tests.length > 0, "testCases", "no_vitest_cases");
  return { tests, files: groupFiles(tests, processOutcomeFor) };
}

// ---------------------------------------------------------------------
// Python's base `unittest.TestResult` (verified against Python 3.12.3) never
// records a positive "it passed" list; only `failures`, `errors`, `skipped`,
// `expectedFailures` and `unexpectedSuccesses` are tracked, alongside
// `testsRun`. A case counts as passed only by elimination against the
// independently discovered `testIds`, never by assuming anything absent
// from those lists ran and passed.
// -----------------------------------------------------------------------

function pythonNamePath(testId) {
  const segments = testId.split(".");
  return segments.length > 1 ? segments.slice(-2) : segments;
}

function pythonCaseStatuses(outcome) {
  const failed = new Set([
    ...(outcome.failures ?? []),
    ...(outcome.errors ?? []),
    ...(outcome.unexpectedSuccesses ?? []),
  ]);
  const skipped = new Set(outcome.skipped ?? []);
  const todo = new Set(outcome.expectedFailures ?? []);
  return (id) => {
    if (failed.has(id)) return "failed";
    if (skipped.has(id)) return "skipped";
    if (todo.has(id)) return "todo";
    return "passed";
  };
}

export function collectPythonTestIdentities(file, testIds) {
  check(
    Array.isArray(testIds) && testIds.length > 0,
    "testIds",
    "no_python_cases",
  );
  return testIds.map((id) => ({ file, namePath: pythonNamePath(id) }));
}

export function mapPythonTestResults(
  file,
  outcome,
  processOutcome = "completed",
) {
  check(
    Array.isArray(outcome?.testIds) && outcome.testIds.length > 0,
    "outcome.testIds",
    "no_python_cases",
  );
  const statusFor = pythonCaseStatuses(outcome);
  const tests = outcome.testIds.map((id) => ({
    file,
    namePath: pythonNamePath(id),
    status: statusFor(id),
  }));
  return {
    tests,
    files: [
      {
        file,
        status: fileStatus(
          tests.map((t) => t.status),
          processOutcome,
        ),
      },
    ],
  };
}
