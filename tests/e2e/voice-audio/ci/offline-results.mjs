import { resolve } from "node:path";
import { check } from "../evidence/format.mjs";

// Pure conversion only. Nothing here runs a suite, starts a process, or
// decides whether a case was ever executed; COMPOSE still owns triggering
// the three runners and keeping their collection and execution calls
// independent of each other.

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The only three terminal states a whole file's own process/lifecycle may
// report. Anything else - including a caller-supplied `processOutcomeFor`
// return value outside this set - is a contradiction, not a silent
// "failed", and is rejected rather than guessed at.
const PROCESS_OUTCOMES = new Set(["completed", "failed", "cancelled"]);

// A file is only "passed" when its own process finished normally and every
// observed case for it is "passed". An empty case list (nothing observed
// for a file that was supposed to run) never counts as passed.
function fileStatus(statuses, processOutcome) {
  check(
    PROCESS_OUTCOMES.has(processOutcome),
    "processOutcome",
    "unknown_process_outcome",
  );
  if (processOutcome !== "completed") return "failed";
  if (statuses.length === 0) return "failed";
  return statuses.every((status) => status === "passed") ? "passed" : "failed";
}

// `files` is the independently known file set (what COMPOSE actually asked
// the runner to execute), never inferred from which files happen to appear
// in `tests`. A tracked file with zero captured cases still gets its own
// row here (`fileStatus([], ...)` is always "failed"); a case naming a file
// outside that known set is rejected rather than silently grouped in.
// `files` itself is walked as given - including any repeated entry - so a
// runner that reports the same file twice produces two rows here rather
// than silently collapsing to one.
function groupFiles(files, tests, processOutcomeFor) {
  const casesByFile = new Map();
  for (const { file, status } of tests) {
    if (!casesByFile.has(file)) casesByFile.set(file, []);
    casesByFile.get(file).push(status);
  }
  const knownFiles = new Set(files);
  for (const file of casesByFile.keys())
    check(knownFiles.has(file), "tests", "unexpected_file");
  return files
    .map((file) => ({
      file,
      status: fileStatus(casesByFile.get(file) ?? [], processOutcomeFor(file)),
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
// 22.23.2): every registered suite and case first fires `test:enqueue` with
// an explicit `data.type` of `"suite"` or `"test"` - the only event that
// ever carries this distinction, and the only one that fires purely from
// registration, before any case body runs. The whole file itself is also
// enqueued as its own synthetic `type: "test"` node (named after the file)
// that never gets its own `test:start`; it is simply never looked up below
// since nothing is ever registered against its key. A skipped case still
// fires `test:pass` with `data.skip` set, and a todo case fires `test:pass`
// or `test:fail` with `data.todo` set; either key can hold an *empty
// string* reason, so presence of the key - not its truthiness - is what
// means skip/todo. A subtest cancelled by a timed-out or already-finished
// parent reports `test:fail` with `data.details.error.failureType` of
// `cancelledByParent` or `parentAlreadyFinished`. `test:start` always
// precedes the terminal event for every ancestor, including ones that
// themselves get skipped, but a case cancelled before its parent even
// finished still gets both its own `test:enqueue` and `test:start`/
// `test:fail` triple. Each file also gets its own `test:summary` event with
// `data.file` and `data.success`; a file whose process raised after
// registering passing cases still reports every case `test:pass` but
// `data.success: false` on that file's own summary, and a file that
// crashes before any summary can be emitted never reports one, so the
// default outcome below treats a missing summary the same as a failed one.
// A `describe` whose own hook (e.g. `after`) throws reports `test:fail` for
// that *suite* itself (`data.details.type: "suite"`,
// `data.details.error.failureType: "hookFailed"`) while the file's own
// `test:summary.success` can still read `true` - a genuine contradiction
// between the suite's own terminal event and the file summary, rejected
// below rather than trusted.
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

function nodeEventKey(file, nesting, name) {
  return `${file}\u0000${nesting}\u0000${name}`;
}

// Registration-only evidence: every suite and case gets exactly one
// `test:enqueue` per occurrence, carrying the only field that tells leaf
// cases apart from suites. Queued (not mapped) per key so duplicate titles
// at the same nesting each keep their own occurrence.
function nodeEnqueuedTypeQueues(events, files, cwd) {
  const queues = new Map();
  for (const event of events) {
    if (event.type !== "test:enqueue") continue;
    const data = event?.data;
    if (typeof data?.file !== "string" || !Number.isInteger(data?.nesting))
      continue;
    const file = resolveKnownFile(files, cwd, data.file);
    check(file !== undefined, "events", "unknown_file");
    const key = nodeEventKey(file, data.nesting, data.name);
    const queue = queues.get(key) ?? [];
    queue.push(data.type);
    queues.set(key, queue);
  }
  return queues;
}

function nodeTerminalStatusQueues(events, files, cwd) {
  const queues = new Map();
  for (const event of events) {
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const data = event?.data;
    if (typeof data?.file !== "string" || !Number.isInteger(data?.nesting))
      continue;
    const file = resolveKnownFile(files, cwd, data.file);
    check(file !== undefined, "events", "unknown_file");
    const key = nodeEventKey(file, data.nesting, data.name);
    const queue = queues.get(key) ?? [];
    queue.push(nodeCaseStatus(event.type, data));
    queues.set(key, queue);
  }
  return queues;
}

// Row identity comes only from `test:enqueue` (kept iff `type === "test"`)
// plus `test:start`'s own ancestry - never from whether a `test:pass`/
// `test:fail` happened to arrive. A case whose process crashed before its
// own terminal event still gets a row here, defaulted to "failed" rather
// than silently dropped; a node tagged `type: "suite"` by its own
// `test:enqueue` is never a row here, no matter how its own `test:pass`/
// `test:fail` reads.
function nodeTestRows(events, files, cwd) {
  const typeQueues = nodeEnqueuedTypeQueues(events, files, cwd);
  const statusQueues = nodeTerminalStatusQueues(events, files, cwd);
  const ancestry = new Map();
  const rows = [];
  for (const event of events) {
    if (event.type !== "test:start") continue;
    const data = event?.data;
    if (typeof data?.file !== "string" || !Number.isInteger(data?.nesting))
      continue;
    const file = resolveKnownFile(files, cwd, data.file);
    check(file !== undefined, "events", "unknown_file");
    const stack = ancestry.get(file) ?? [];
    stack.length = data.nesting;
    stack[data.nesting] = data.name;
    ancestry.set(file, stack);

    const key = nodeEventKey(file, data.nesting, data.name);
    const types = typeQueues.get(key);
    check(
      Array.isArray(types) && types.length > 0,
      "events",
      "unregistered_test_start",
    );
    if (types.shift() !== "test") continue;

    const statuses = statusQueues.get(key);
    const status = statuses?.shift() ?? "failed";
    rows.push({
      file,
      namePath: [...stack.slice(0, data.nesting), data.name],
      status,
    });
  }
  return rows;
}

// Each file's own `test:summary` event, independent of its cases, plus the
// suite-level `test:fail` events that can contradict it. The final
// aggregate summary (no `data.file`) is not a per-file outcome and is
// skipped rather than mistaken for one. A file reporting more than one of
// its own `test:summary` events is unexpected evidence, not something to
// silently resolve by keeping the last one.
function nodeFileOutcomes(events, files, cwd) {
  const outcomes = new Map();
  const suiteFailed = new Set();
  for (const event of events) {
    const data = event?.data;
    if (event.type === "test:fail" && data?.details?.type === "suite") {
      if (typeof data?.file !== "string") continue;
      const file = resolveKnownFile(files, cwd, data.file);
      check(file !== undefined, "events", "unknown_file");
      suiteFailed.add(file);
      continue;
    }
    if (event.type !== "test:summary") continue;
    if (typeof data?.file !== "string") continue;
    const file = resolveKnownFile(files, cwd, data.file);
    check(file !== undefined, "events", "unknown_file");
    check(!outcomes.has(file), "events", "duplicate_file_summary");
    outcomes.set(file, data.success === true ? "completed" : "failed");
  }
  for (const file of suiteFailed)
    check(
      outcomes.get(file) !== "completed",
      "events",
      "contradictory_file_outcome",
    );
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
  // status, which must itself be one of `completed`/`failed`/`cancelled`),
  // but the default never assumes completion, and a suite-level hook
  // failure contradicting a "success" summary is rejected regardless of
  // which outcome source is used.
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
// cases, as the input here. `ctx.collect()` resolves every module and case
// without running any case body at all (every case reads `result().state:
// "pending"` and `testModule.state(): "pending"`), making it the genuine
// pre-execution collection call - `ctx.start()` twice over is never a
// substitute for it.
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

const VITEST_MODULE_STATES = new Set([
  "passed",
  "failed",
  "skipped",
  "pending",
  "queued",
]);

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

// Identity only, discarding every status; safe to call on modules from
// `ctx.collect()`, before any case has run (a not-yet-run case's own
// `result().state` is irrelevant here since this never reads it).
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
    testModules.map((testModule) => {
      const state = testModule.state();
      check(
        VITEST_MODULE_STATES.has(state),
        "testModule.state",
        "unknown_module_state",
      );
      return [testModule.relativeModuleId, state];
    }),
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
// elimination against the independently collected `testIds`. Every row
// below comes directly from `outcome`'s own category lists, occurrence by
// occurrence - never filtered or de-duplicated against `testIds` - so a
// case genuinely run twice (e.g. the same `TestCase` instance appearing
// twice in a `TestSuite`) produces two rows, and an id never reported in
// any category simply never gets a row (left for `buildOfflinePlan`'s own
// `missing_test` detection, rather than this module guessing a status for
// it). No real case id ever contains a space; `_SubTest.id()` always
// returns `"{case_id} {description}"`, and `_ErrorHolder.id()` (reported
// for a raised `setUpClass`/`tearDownClass`/`setUpModule`/`tearDownModule`)
// always returns `"{method} ({module_or_class})"` - both are told apart by
// everything up to the *first* space, never by a regex over the trailing
// parenthesised group, which fails outright once a subtest's own params
// repr contains nested parentheses (e.g. `(pair=(1, 2))`) or an additional
// `[msg]` segment. A failing or skipping `subTest(...)` reports its own id
// with that suffix and never lets the parent case reach `addSuccess`; it is
// folded back onto its parent case's status (worst of every subtest result
// for that parent, plus the parent's own direct result if any) rather than
// becoming its own row or being ignored. A `_ErrorHolder` id is never a
// real case at all; it forces the whole file to fail instead of producing
// a row that could be mistaken for one.
// -----------------------------------------------------------------------

function pythonNamePath(testId) {
  return testId.split(".");
}

// The parent id is everything before the first space; no real case id ever
// contains one, regardless of how many (possibly nested) parentheses or
// `[msg]` segments the subtest description itself holds.
function pythonSubtestParentId(id) {
  const spaceIndex = id.indexOf(" ");
  return spaceIndex === -1 ? undefined : id.slice(0, spaceIndex);
}

const PYTHON_FIXTURE_HOLDERS = new Set([
  "setUpClass",
  "tearDownClass",
  "setUpModule",
  "tearDownModule",
]);

function isPythonFixtureHolderId(id) {
  const parentId = pythonSubtestParentId(id);
  return parentId !== undefined && PYTHON_FIXTURE_HOLDERS.has(parentId);
}

const PYTHON_SEVERITY = { failed: 3, skipped: 2, todo: 2, passed: 1 };
function worsePythonStatus(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return PYTHON_SEVERITY[a] >= PYTHON_SEVERITY[b] ? a : b;
}

// Builds every genuinely observed per-case row directly from `outcome`'s
// own category lists, plus whether any `_ErrorHolder` fixture id was seen
// (which must fail the whole file rather than produce a row).
function pythonExecutionRows(outcome) {
  const direct = [];
  let fixtureFailed = false;
  const subtestStatusByParent = new Map();
  const record = (ids, status) => {
    for (const rawId of ids ?? []) {
      if (isPythonFixtureHolderId(rawId)) {
        fixtureFailed = true;
        continue;
      }
      const parentId = pythonSubtestParentId(rawId);
      if (parentId === undefined) {
        direct.push({ id: rawId, status });
      } else {
        subtestStatusByParent.set(
          parentId,
          worsePythonStatus(subtestStatusByParent.get(parentId), status),
        );
      }
    }
  };
  record(outcome?.successes, "passed");
  record(outcome?.failures, "failed");
  record(outcome?.errors, "failed");
  record(outcome?.skipped, "skipped");
  record(outcome?.expectedFailures, "todo");
  record(outcome?.unexpectedSuccesses, "failed");

  const rows = direct.map(({ id, status }) => ({
    id,
    status: worsePythonStatus(status, subtestStatusByParent.get(id)),
  }));
  const consumedParents = new Set(direct.map(({ id }) => id));
  for (const [parentId, status] of subtestStatusByParent)
    if (!consumedParents.has(parentId)) rows.push({ id: parentId, status });
  return { rows, fixtureFailed };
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

export function mapPythonTestResults(file, testIds, outcome, processOutcome) {
  check(
    Array.isArray(testIds) && testIds.length > 0,
    "testIds",
    "no_python_cases",
  );
  const { rows, fixtureFailed } = pythonExecutionRows(outcome);
  check(rows.length > 0, "outcome", "no_python_results");
  const tests = rows.map(({ id, status }) => ({
    file,
    namePath: pythonNamePath(id),
    status,
  }));
  return {
    tests,
    files: [
      {
        file,
        status: fileStatus(
          tests.map((t) => t.status),
          fixtureFailed ? "failed" : processOutcome,
        ),
      },
    ],
  };
}
