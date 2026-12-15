import { resolve } from "node:path";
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

// `files` is the independently known file set (what COMPOSE actually asked
// the runner to execute), never inferred from which files happen to appear
// in `tests`. A tracked file with zero captured cases still gets its own
// row here (`fileStatus([], ...)` is always "failed"); a case naming a file
// outside that known set is rejected rather than silently grouped in.
function groupFiles(files, tests, processOutcomeFor) {
  const byFile = new Map(files.map((file) => [file, []]));
  for (const { file, status } of tests) {
    check(byFile.has(file), "tests", "unexpected_file");
    byFile.get(file).push(status);
  }
  return [...byFile.entries()]
    .map(([file, statuses]) => ({
      file,
      status: fileStatus(statuses, processOutcomeFor(file)),
    }))
    .sort((a, b) => compare(a.file, b.file));
}

// Convenience only. This must never be fed back into `buildOfflinePlan`'s
// `files` as the plan's own denominator: that would make the plan's file
// set derived from the very cases it is supposed to check against, so a
// runner that silently drops an entire tracked file would still agree with
// itself. The independent file tree from `discoverOfflineFiles(trackedFiles)`
// is the only valid source for that.
export function filesFromTests(tests) {
  return [...new Set(tests.map(({ file }) => file))].sort();
}

// Collection and execution must come from two calls the controller triggers
// independently; this only rejects a drifted pairing after the fact. A
// missing or empty version on either side is never treated as agreement.
export function assertRunnerVersion(name, expected, actual) {
  check(
    typeof expected === "string" &&
      expected !== "" &&
      typeof actual === "string" &&
      actual !== "" &&
      expected === actual,
    `runnerVersion.${name}`,
    "version_mismatch",
  );
}

// ---------------------------------------------------------------------
// Node `node:test` run() events. Real behaviour (verified against Node
// 22.23.2): a skipped case still fires `test:pass` with `data.skip` set, and
// a todo case fires `test:pass` or `test:fail` with `data.todo` set; either
// key can hold an *empty string* reason, so presence of the key - not its
// truthiness - is what means skip/todo. A subtest cancelled by a timed-out
// or already-finished parent reports `test:fail` with
// `data.details.error.failureType` of `cancelledByParent` or
// `parentAlreadyFinished`. `test:start` always precedes the terminal event
// for every ancestor, including ones that themselves get skipped. Each file
// also gets its own `test:summary` event with `data.file` and
// `data.success`; a file whose process raised after registering passing
// cases still reports every case `test:pass` but `data.success: false` on
// that file's own summary, and a file that crashes before any summary can
// be emitted never reports one, so the default outcome below treats a
// missing summary the same as a failed one.
// -----------------------------------------------------------------------

function nodeCaseStatus(type, data) {
  const failureType = data.details?.error?.failureType;
  if (
    failureType === "cancelledByParent" ||
    failureType === "parentAlreadyFinished"
  )
    return "cancelled";
  if (Object.hasOwn(data, "todo")) return "todo";
  if (Object.hasOwn(data, "skip")) return "skipped";
  return type === "test:pass" ? "passed" : "failed";
}

// Node resolves whatever path strings were passed to `run({ files })` to an
// absolute `data.file` on every event, even when the caller (COMPOSE) only
// ever gave it repository-relative paths. `files` here must be the exact
// array passed to `run()`, and `cwd` the directory `run()` itself resolved
// against (normally the controller's own `process.cwd()`); this maps each
// event back to the original string rather than ever reporting the
// absolute path as the test's identity.
function resolveKnownFile(files, cwd, absoluteFile) {
  for (const file of files) {
    if (resolve(cwd, file) === absoluteFile) return file;
  }
  return undefined;
}

function nodeTestRows(events, files, cwd) {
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
    const file = resolveKnownFile(files, cwd, data.file);
    check(file !== undefined, "events", "unknown_file");
    if (event.type === "test:start") {
      const stack = ancestry.get(file) ?? [];
      stack.length = data.nesting;
      stack[data.nesting] = data.name;
      ancestry.set(file, stack);
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const stack = ancestry.get(file) ?? [];
    rows.push({
      file,
      namePath: [...stack.slice(0, data.nesting), data.name],
      status: nodeCaseStatus(event.type, data),
    });
  }
  return rows;
}

// Each file's own `test:summary` event, independent of its cases. The final
// aggregate summary (no `data.file`) is not a per-file outcome and is
// skipped rather than mistaken for one.
function nodeFileOutcomes(events, files, cwd) {
  const outcomes = new Map();
  for (const event of events) {
    if (event.type !== "test:summary") continue;
    const data = event?.data;
    if (typeof data?.file !== "string") continue;
    const file = resolveKnownFile(files, cwd, data.file);
    check(file !== undefined, "events", "unknown_file");
    outcomes.set(file, data.success === true ? "completed" : "failed");
  }
  return outcomes;
}

// Identity only, discarding every status. Feed this from a collection call
// whose outcome is never reused as the credited execution. `files` must be
// the exact array passed to that collection's `run({ files })`.
export function collectNodeTestIdentities(
  events,
  files,
  { cwd = process.cwd() } = {},
) {
  return nodeTestRows(events, files, cwd).map(({ file, namePath }) => ({
    file,
    namePath,
  }));
}

export function mapNodeTestResults(
  events,
  files,
  { cwd = process.cwd(), processOutcomeFor } = {},
) {
  const tests = nodeTestRows(events, files, cwd);
  check(tests.length > 0, "events", "no_node_cases");
  // Default outcome comes from the run's own `test:summary` evidence: a
  // file that never reported one (crashed before Node could emit it) is
  // treated exactly like one that reported `success: false`, never like a
  // silent "completed". `processOutcomeFor` lets the caller substitute an
  // outcome it independently observed (e.g. the child process's own exit
  // status), but the default never assumes completion.
  const summaries = nodeFileOutcomes(events, files, cwd);
  const outcomeFor =
    processOutcomeFor ?? ((file) => summaries.get(file) ?? "failed");
  return { tests, files: groupFiles(files, tests, outcomeFor) };
}

// ---------------------------------------------------------------------
// Vitest's public reporter task model (verified against Vitest 4.1.4).
// `testCase.id` is the native per-task id, stable across runs and distinct
// per expanded `it.each` row even when every row shares the same literal
// title. `testCase.options.mode` distinguishes a declared `skip`/`todo`
// case from one whose `result().state` is merely "skipped" because a
// sibling used `.only` or `ctx.skip()` ran dynamically; the latter still
// falls through to `result().state`. `testModule.state()` reports the
// file's own run outcome ("passed" | "failed" | "skipped" | "pending" |
// "queued") independently of its cases: a module whose every case passed
// but whose own `afterAll` threw still reports every case `passed` while
// `state()` is `failed`, so callers must take `testModule`, not just its
// cases, as the input here.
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

// Walks `testModule.children.allTests()` itself rather than trusting an
// already-flattened list from the caller, and rejects anything that is not
// genuinely a module containing genuine leaf tests. A nested
// `describe` inside a `describe` is two real `suite` ancestors around one
// real `test`; only `allTests()` - never a raw `children.array()` that can
// also hand back `TestSuite` nodes - is accepted as the source of cases.
function vitestLeafRows(testModules) {
  const rows = [];
  for (const testModule of testModules) {
    check(testModule?.type === "module", "testModules", "unexpected_type");
    for (const testCase of testModule.children.allTests()) {
      check(testCase?.type === "test", "testModules", "unexpected_type");
      rows.push({
        file: testModule.relativeModuleId,
        namePath: vitestNamePath(testCase),
        testId: testCase.id,
        testCase,
      });
    }
  }
  return rows;
}

// Identity only, discarding every status; safe to call before `ctx.start()`
// runs any case (a not-yet-run case's own `result().state` is irrelevant
// here since this never reads it).
export function collectVitestTestIdentities(testModules) {
  return vitestLeafRows(testModules).map(({ file, namePath, testId }) => ({
    file,
    namePath,
    testId,
  }));
}

function vitestTestRows(testModules) {
  return vitestLeafRows(testModules).map(
    ({ file, namePath, testId, testCase }) => ({
      file,
      namePath,
      testId,
      status: vitestCaseStatus(testCase),
    }),
  );
}

export function mapVitestTestResults(testModules, { processOutcomeFor } = {}) {
  const tests = vitestTestRows(testModules);
  check(tests.length > 0, "testModules", "no_vitest_cases");
  const files = testModules.map((testModule) => testModule.relativeModuleId);
  const moduleStateFor = new Map(
    testModules.map((testModule) => [
      testModule.relativeModuleId,
      testModule.state(),
    ]),
  );
  // Default outcome comes from the module's own run state, never from
  // whether its cases happen to all read "passed": a module can finish its
  // own lifecycle as "failed" (e.g. a throwing `afterAll`) while every case
  // it ran is individually "passed".
  const outcomeFor =
    processOutcomeFor ??
    ((file) =>
      moduleStateFor.get(file) === "passed" ? "completed" : "failed");
  return { tests, files: groupFiles(files, tests, outcomeFor) };
}

// ---------------------------------------------------------------------
// Python's base `unittest.TestResult` (verified against Python 3.12.3) never
// records a positive "it passed" list; only `failures`, `errors`, `skipped`,
// `expectedFailures` and `unexpectedSuccesses` are tracked, alongside
// `testsRun`. A custom `TestResult` subclass that also overrides
// `addSuccess` to append `test.id()` is the only way to get a positive
// per-case "it actually ran and passed" signal; `outcome.successes` here
// must come from exactly that, never be synthesized from `testsRun` or by
// elimination against the independently collected `testIds`. A case id
// absent from every one of these lists - `successes` included - is never
// anything but unresolved: an empty suite, a suite that only ran some of
// the collected ids, or a suite run twice all leave the un-run or
// not-yet-rerun ids absent from every list, and none of those may read as
// `passed`. A failing or skipping `subTest(...)` reports its own id with a
// `" (params)"` suffix and never lets the parent case reach `addSuccess`;
// that suffixed id is folded back onto its parent case's status rather than
// being ignored (which previously let the parent default to `passed`).
// -----------------------------------------------------------------------

function pythonNamePath(testId) {
  return testId.split(".");
}

// `TestCase.id()` subtest reporting appends ` (params)` to the parent id;
// only one such suffix is ever appended, so the parent is just that id with
// the trailing parenthesised group removed.
function pythonSubtestParentId(id) {
  const match = /^(.+) \([^()]*\)$/.exec(id);
  return match ? match[1] : undefined;
}

const PYTHON_SEVERITY = { failed: 3, skipped: 2, todo: 2, passed: 1 };
function worsePythonStatus(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return PYTHON_SEVERITY[a] >= PYTHON_SEVERITY[b] ? a : b;
}

function pythonCaseStatuses(outcome) {
  const statusById = new Map();
  const record = (ids, status) => {
    for (const rawId of ids ?? []) {
      const baseId = pythonSubtestParentId(rawId) ?? rawId;
      statusById.set(baseId, worsePythonStatus(statusById.get(baseId), status));
    }
  };
  record(outcome?.failures, "failed");
  record(outcome?.errors, "failed");
  record(outcome?.unexpectedSuccesses, "failed");
  record(outcome?.skipped, "skipped");
  record(outcome?.expectedFailures, "todo");
  record(outcome?.successes, "passed");
  return (id) => statusById.get(id);
}

// `testIds` is the independently collected identity list (from
// `TestLoader`, before anything ran); `outcome` is execution-only and never
// supplies the set of ids to score.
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
  testIds,
  outcome,
  processOutcome = "completed",
) {
  check(
    Array.isArray(testIds) && testIds.length > 0,
    "testIds",
    "no_python_cases",
  );
  const statusFor = pythonCaseStatuses(outcome);
  const tests = testIds.map((id) => {
    const status = statusFor(id);
    check(status !== undefined, "outcome", "unresolved_python_case");
    return { file, namePath: pythonNamePath(id), status };
  });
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
