import { resolve } from "node:path";
import { check, nat, shape } from "../evidence/format.mjs";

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
  // `index` is each file's position in the caller's own `files` array
  // (before the final sort below), never a position recomputed from
  // `tests`: two entries sharing the same file name but reported by two
  // distinct runner instances (e.g. the same Vitest module id appearing
  // twice) must still resolve their own outcome independently, rather than
  // both being looked up by the name they happen to share.
  return files
    .map((file, index) => ({
      file,
      status: fileStatus(
        casesByFile.get(file) ?? [],
        processOutcomeFor(file, index),
      ),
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
// Node `node:test` run() events (Node 22.23.2). Enqueues carry data.type,
// terminal events carry data.details.type. The process runner also wraps
// each file in a test of its own (see nodeCaseEvents).
// A skipped case still fires `test:pass` with `data.skip` set,
// and a todo case fires `test:pass` or `test:fail` with `data.todo` set;
// either key can hold an *empty string* reason, so presence of the key -
// not its truthiness - is what means skip/todo. A subtest cancelled by a
// timed-out or already-finished parent reports `test:fail` with
// `data.details.error.failureType` of `cancelledByParent` or
// `parentAlreadyFinished`; the latter can fire for a child whose own
// parent's `before()` hook threw *before the child was ever enqueued at
// all* - it still gets `test:start` and this terminal event, just no
// `test:enqueue`, so a row for it can only be built by falling back to
// this terminal event's own `data.details.type` rather than requiring an
// enqueue entry to exist. A suite and a case can legitimately share the
// same name at the same nesting depth in the same file (e.g. a `describe`
// and a sibling `test` both named the same); both get their own
// `test:enqueue`/`test:start`/terminal triple keyed identically, so the
// two queues of per-occurrence type and per-occurrence status must be
// drained together, one pair per `test:start`, regardless of which
// occurrence turns out to be the suite and which the case - never only
// draining the status queue for the occurrence that happens to look like
// a case, which would otherwise leave an unrelated occurrence's status at
// the front of the queue for the next same-keyed `test:start` to
// mistakenly inherit. Each file process also emits a `test:summary` event
// with `data.file` and `data.success`; a file whose process raised after
// registering passing cases still reports every case `test:pass` but
// `data.success: false` on that file's own summary, and a file that
// crashes before any summary can be emitted never reports one, so the
// default outcome below treats a missing summary the same as a failed one.
// A `describe` whose own hook (e.g. `after`) throws reports `test:fail` for
// that *suite* itself (`data.details.type: "suite"`), while a hook
// declared at the *top level* of a file (outside any `describe`) that
// throws reports `test:fail` with `data.details` holding no `type` field
// at all (`undefined`) - neither is `"test"`, so both are recognised the
// same way, by `data.details.type !== "test"`, rather than only matching
// the `"suite"` case. Either way the file's own `test:summary.success` can
// still read `true` - a genuine contradiction between that non-leaf
// terminal event and the file summary, rejected below rather than
// trusted.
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

function isNodeProcessExitError(error) {
  return error?.exitCode != null || error?.signal != null;
}

function isNodePostSummaryWrapperFailure(error) {
  const failureType = error?.failureType;
  return failureType === "testTimeoutFailure" || failureType === "testAborted";
}

function nodeLocationConflicts(start, end) {
  return (
    (start?.line != null && end?.line != null && start.line !== end.line) ||
    (start?.column != null &&
      end?.column != null &&
      start.column !== end.column)
  );
}

function enqueueMatches(item, start, terminal, terminalType, maxSeq) {
  return (
    (maxSeq === undefined || item.seq < maxSeq) &&
    !nodeLocationConflicts(item, start) &&
    !nodeLocationConflicts(item, terminal) &&
    (item.type === undefined ||
      terminalType === undefined ||
      item.type === terminalType)
  );
}

function consumeMatchingEnqueue(
  enqueued,
  key,
  start,
  terminal,
  terminalType,
  strictFifo,
  maxSeq,
) {
  const queue = enqueued.get(key);
  if (!queue || queue.length === 0) return { matched: false, item: undefined };
  if (strictFifo) {
    if (!enqueueMatches(queue[0], start, terminal, terminalType, maxSeq)) {
      return { matched: false, item: undefined };
    }
    return { matched: true, item: queue.shift() };
  }
  const index = queue.findIndex((item) =>
    enqueueMatches(item, start, terminal, terminalType, maxSeq),
  );
  if (index === -1) return { matched: false, item: undefined };
  return { matched: true, item: queue.splice(index, 1)[0] };
}

function nodeEnqTypeKey(key, type) {
  return `${key}\u0000${type ?? ""}`;
}

function completedSignature(item) {
  return JSON.stringify([
    item.type ?? null,
    item.line ?? null,
    item.column ?? null,
    item.testNumber ?? null,
    item.hasSkip,
    item.hasTodo,
    item.hasError,
    item.durationMs ?? null,
  ]);
}

function completeMatches(item, start, terminal, terminalType, nesting) {
  return (
    !nodeLocationConflicts(item, start) &&
    !nodeLocationConflicts(item, terminal) &&
    (item.type === undefined ||
      terminalType === undefined ||
      item.type === terminalType) &&
    (nesting === 0 ||
      item.testNumber == null ||
      (item.testNumber === start.childIndex &&
        (terminal?.testNumber == null ||
          item.testNumber === terminal.testNumber))) &&
    item.hasSkip === terminal.hasSkip &&
    item.hasTodo === terminal.hasTodo &&
    item.hasError === terminal.hasError &&
    (item.durationMs == null ||
      terminal.durationMs == null ||
      item.durationMs === terminal.durationMs)
  );
}

function maxFlow(nodeCount, edges, source, sink) {
  const adj = Array.from({ length: nodeCount }, () => []);
  for (const [from, to, cap] of edges) {
    if (cap <= 0) continue;
    const fwd = { to, rev: adj[to].length, cap };
    const bwd = { to: from, rev: adj[from].length, cap: 0 };
    adj[from].push(fwd);
    adj[to].push(bwd);
  }
  let flow = 0;
  const parentNode = new Int32Array(nodeCount);
  const parentEdge = new Int32Array(nodeCount);
  const queue = new Int32Array(nodeCount);
  while (true) {
    parentNode.fill(-1);
    parentNode[source] = source;
    let head = 0;
    let tail = 0;
    queue[tail++] = source;
    while (head < tail && parentNode[sink] === -1) {
      const u = queue[head++];
      const list = adj[u];
      for (let i = 0; i < list.length; i += 1) {
        const edge = list[i];
        if (edge.cap > 0 && parentNode[edge.to] === -1) {
          parentNode[edge.to] = u;
          parentEdge[edge.to] = i;
          queue[tail++] = edge.to;
        }
      }
    }
    if (parentNode[sink] === -1) break;
    let push = Infinity;
    for (let v = sink; v !== source; v = parentNode[v]) {
      const edge = adj[parentNode[v]][parentEdge[v]];
      if (edge.cap < push) push = edge.cap;
    }
    for (let v = sink; v !== source; v = parentNode[v]) {
      const u = parentNode[v];
      const edge = adj[u][parentEdge[v]];
      edge.cap -= push;
      adj[v][edge.rev].cap += push;
    }
    flow += push;
  }
  return flow;
}

// Node's FileTest enqueues first at 1:1. Its children report before the
// file summary. The wrapper can then report a start and terminal of its
// own (e.g. a module throw, non-zero exitCode, post-summary or pre-summary
// process timeout or abort, a pre-summary passing exit(0) without per-file
// summary, or an empty hook-only file — even if `test:complete` is absent
// alongside a zero-test per-file summary). Remove just those wrapper
// occurrences from all streams together: even a real test or suite at 1:1
// can have the identical title. A read-only pre-scan locates any unambiguous
// pre-summary wrapper timeout/abort `test:complete`, pre-summary passing
// wrapper `test:complete` (no per-file summary, no non-origin start, no
// subsequent child activity, and either no origin child enqueue or a single
// origin complete paired with an aggregate summary), or trailing wrapper-only
// `test:complete` (non-origin starts with no origin start/terminal/enqueue),
// keeping the wrapper's lifecycle slots completely separate from real 1:1
// child lifecycles. Wrapper process-exit and timeout/abort failures are also
// returned so `nodeFileOutcomes` still enforces file-level failure and
// contradiction checks without counting the wrapper as a leaf case.
function nodeCaseEvents(events, files, cwd, isolation) {
  const scanByFile = new Map();
  let hasAggregateSummary = false;
  for (let i = 0; i < events.length; i += 1) {
    const { type, data } = events[i];
    if (type === "test:summary" && typeof data?.file !== "string") {
      hasAggregateSummary = true;
      continue;
    }
    const file = data?.file;
    if (typeof file !== "string") continue;
    const atOrigin = data.nesting === 0 && data.line === 1 && data.column === 1;
    let scan = scanByFile.get(file);
    if (!scan) {
      if (type !== "test:enqueue") continue;
      const candidate =
        atOrigin &&
        data.type === "test" &&
        typeof data.name === "string" &&
        resolve(cwd, data.name) === file;
      scanByFile.set(
        file,
        candidate
          ? {
              wrapperName: data.name,
              hasSummary: false,
              hasOriginChildEnqueue: false,
              hasNonOriginStart: false,
              hasOriginStartOrTerminal: false,
              originTotalCompleteCount: 0,
              lastOriginFailureCompleteIndex: -1,
              hasChildActivityAfterLastFailureComplete: false,
              lastOriginPassCompleteIndex: -1,
              hasChildActivityAfterLastPassComplete: false,
            }
          : null,
      );
      continue;
    }
    if (type === "test:summary") {
      scan.hasSummary = true;
      continue;
    }
    const isOriginNamed = atOrigin && data.name === scan.wrapperName;
    if (type === "test:enqueue" && isOriginNamed) {
      scan.hasOriginChildEnqueue = true;
    }
    if (type === "test:start") {
      if (isOriginNamed) scan.hasOriginStartOrTerminal = true;
      else scan.hasNonOriginStart = true;
    }
    if ((type === "test:pass" || type === "test:fail") && isOriginNamed) {
      scan.hasOriginStartOrTerminal = true;
    }
    if (type === "test:complete" && isOriginNamed) {
      scan.originTotalCompleteCount += 1;
    }
    const isOriginFailureComplete =
      type === "test:complete" &&
      isOriginNamed &&
      isNodePostSummaryWrapperFailure(data.details?.error);
    const isOriginPassComplete =
      type === "test:complete" &&
      isOriginNamed &&
      !data.details?.error &&
      !Object.hasOwn(data, "skip") &&
      !Object.hasOwn(data, "todo");
    if (isOriginFailureComplete) {
      scan.lastOriginFailureCompleteIndex = i;
      scan.hasChildActivityAfterLastFailureComplete = false;
    } else if (
      scan.lastOriginFailureCompleteIndex !== -1 &&
      (type === "test:enqueue" ||
        type === "test:dequeue" ||
        type === "test:plan" ||
        type === "test:pass" ||
        type === "test:complete" ||
        ((type === "test:start" || type === "test:fail") && !isOriginNamed))
    ) {
      scan.hasChildActivityAfterLastFailureComplete = true;
    }
    if (isOriginPassComplete) {
      scan.lastOriginPassCompleteIndex = i;
      scan.hasChildActivityAfterLastPassComplete = false;
    } else if (
      scan.lastOriginPassCompleteIndex !== -1 &&
      (type === "test:enqueue" ||
        type === "test:dequeue" ||
        type === "test:plan" ||
        type === "test:fail" ||
        type === "test:complete" ||
        ((type === "test:start" || type === "test:pass") && !isOriginNamed))
    ) {
      scan.hasChildActivityAfterLastPassComplete = true;
    }
  }
  const preSummaryWrapperFailureCompleteIndex = new Map();
  const preSummaryWrapperPassCompleteIndex = new Map();
  const preSummaryWrapperOnlyCompleteIndex = new Map();
  for (const [file, scan] of scanByFile) {
    preSummaryWrapperFailureCompleteIndex.set(
      file,
      scan &&
        !scan.hasSummary &&
        scan.lastOriginFailureCompleteIndex !== -1 &&
        !scan.hasChildActivityAfterLastFailureComplete
        ? scan.lastOriginFailureCompleteIndex
        : -1,
    );
    preSummaryWrapperPassCompleteIndex.set(
      file,
      isolation !== "none" &&
        scan &&
        !scan.hasSummary &&
        scan.lastOriginPassCompleteIndex !== -1 &&
        !scan.hasChildActivityAfterLastPassComplete &&
        !scan.hasNonOriginStart &&
        (!scan.hasOriginChildEnqueue ||
          (scan.originTotalCompleteCount === 1 && hasAggregateSummary))
        ? scan.lastOriginPassCompleteIndex
        : -1,
    );
    preSummaryWrapperOnlyCompleteIndex.set(
      file,
      isolation !== "none" &&
        scan &&
        !scan.hasSummary &&
        scan.lastOriginPassCompleteIndex !== -1 &&
        !scan.hasChildActivityAfterLastPassComplete &&
        !scan.hasOriginChildEnqueue &&
        scan.hasNonOriginStart &&
        !scan.hasOriginStartOrTerminal
        ? scan.lastOriginPassCompleteIndex
        : -1,
    );
  }

  const wrappers = new Map();
  const synthetic = new Set();
  const wrapperFailedFiles = new Set();
  for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
    const event = events[eventIndex];
    const { type, data } = event;
    const file = data?.file;
    if (typeof file !== "string") continue;
    const wrapper = wrappers.get(file);
    const atOrigin = data.nesting === 0 && data.line === 1 && data.column === 1;
    if (type === "test:enqueue") {
      if (!wrappers.has(file)) {
        const candidate =
          atOrigin &&
          data.type === "test" &&
          typeof data.name === "string" &&
          resolve(cwd, data.name) === file;
        let resolvedFile;
        if (candidate) {
          resolvedFile = resolveKnownFile(files, cwd, file);
          check(resolvedFile !== undefined, "events", "unknown_file");
        }
        wrappers.set(
          file,
          candidate
            ? {
                enqueue: event,
                dequeue: undefined,
                file: resolvedFile,
                hasChildren: false,
                hasOriginChildEnqueue: false,
                summarized: false,
                summaryTests: undefined,
                completed: false,
                preSummaryPassCompleteSeen: false,
                emptyStart: undefined,
                failureCompleteSeen: false,
                failureStart: undefined,
                postSummaryStart: undefined,
                terminalHandled: false,
              }
            : null,
        );
      } else if (wrapper) {
        wrapper.hasChildren = true;
        if (atOrigin && data.name === wrapper.enqueue.data.name) {
          wrapper.hasOriginChildEnqueue = true;
        }
      }
      continue;
    }
    if (!wrapper) continue;
    if (type === "test:dequeue") {
      if (
        !wrapper.hasOriginChildEnqueue &&
        !wrapper.dequeue &&
        !wrapper.summarized &&
        !wrapper.terminalHandled &&
        atOrigin &&
        data.name === wrapper.enqueue.data.name
      ) {
        wrapper.dequeue = event;
      }
      continue;
    }
    if (type === "test:summary") {
      synthetic.add(wrapper.enqueue);
      if (wrapper.dequeue) synthetic.add(wrapper.dequeue);
      wrapper.summarized = true;
      wrapper.emptyStart = undefined;
      wrapper.postSummaryStart = undefined;
      wrapper.failureCompleteSeen = false;
      wrapper.failureStart = undefined;
      wrapper.preSummaryPassCompleteSeen = false;
      if (typeof data.counts?.tests === "number")
        wrapper.summaryTests = data.counts.tests;
      continue;
    }
    if (wrapper.terminalHandled) {
      if (type === "test:start") {
        check(false, "events", "post_summary_test_event");
      }
      if (type === "test:pass" || type === "test:fail") {
        check(false, "events", "unpaired_terminal_event");
      }
    }
    if (!atOrigin || data.name !== wrapper.enqueue.data.name) continue;
    if (type === "test:complete") {
      const isWrapperFailureComplete =
        !wrapper.terminalHandled &&
        (isNodeProcessExitError(data.details?.error) ||
          (isolation !== "none" &&
            isNodePostSummaryWrapperFailure(data.details?.error) &&
            (wrapper.summarized === true ||
              eventIndex === preSummaryWrapperFailureCompleteIndex.get(file))));
      const isWrapperPassComplete =
        !wrapper.terminalHandled &&
        !data.details?.error &&
        eventIndex === preSummaryWrapperPassCompleteIndex.get(file);
      const isWrapperOnlyComplete =
        !wrapper.terminalHandled &&
        !data.details?.error &&
        eventIndex === preSummaryWrapperOnlyCompleteIndex.get(file);
      if (isWrapperFailureComplete) {
        wrapper.failureCompleteSeen = true;
        wrapper.failureStart = undefined;
        synthetic.add(event);
      } else if (isWrapperPassComplete) {
        wrapper.completed = true;
        wrapper.preSummaryPassCompleteSeen = true;
        wrapper.emptyStart = undefined;
        synthetic.add(event);
      } else if (isWrapperOnlyComplete) {
        synthetic.add(wrapper.enqueue);
        if (wrapper.dequeue) synthetic.add(wrapper.dequeue);
        synthetic.add(event);
      } else if (!wrapper.hasChildren || wrapper.summarized) {
        if (!data.details?.error) wrapper.completed = true;
        synthetic.add(event);
      }
      continue;
    }
    if (type === "test:start") {
      if (wrapper.failureCompleteSeen && wrapper.failureStart === undefined) {
        wrapper.failureStart = event;
      } else if (
        !wrapper.terminalHandled &&
        wrapper.emptyStart === undefined &&
        (wrapper.preSummaryPassCompleteSeen ||
          (!wrapper.hasChildren && (wrapper.summarized || wrapper.completed)))
      ) {
        wrapper.emptyStart = event;
      } else if (
        wrapper.summarized &&
        !wrapper.terminalHandled &&
        !wrapper.failureCompleteSeen &&
        wrapper.postSummaryStart === undefined
      ) {
        wrapper.postSummaryStart = event;
      }
      continue;
    }
    if (type !== "test:pass" && type !== "test:fail") continue;
    const isWrapperFailureTerminal =
      type === "test:fail" &&
      nodeCaseStatus(type, data) === "failed" &&
      (isNodeProcessExitError(data.details?.error) ||
        (isolation !== "none" &&
          isNodePostSummaryWrapperFailure(data.details?.error) &&
          (wrapper.summarized === true ||
            wrapper.failureCompleteSeen === true)));
    if (
      !wrapper.terminalHandled &&
      wrapper.failureCompleteSeen &&
      isWrapperFailureTerminal &&
      wrapper.failureStart === undefined
    ) {
      check(false, "events", "unpaired_terminal_event");
    }
    const failureStart = wrapper.failureStart ?? wrapper.postSummaryStart;
    const exited =
      !wrapper.terminalHandled &&
      failureStart !== undefined &&
      isWrapperFailureTerminal &&
      (wrapper.failureCompleteSeen ||
        isNodeProcessExitError(data.details?.error) ||
        wrapper.summarized === true);
    const empty =
      !wrapper.terminalHandled &&
      isolation !== "none" &&
      wrapper.emptyStart !== undefined &&
      (wrapper.summarized
        ? !wrapper.hasChildren &&
          (wrapper.summaryTests === undefined || wrapper.summaryTests === 0)
        : wrapper.preSummaryPassCompleteSeen ||
          (!wrapper.hasChildren && wrapper.completed)) &&
      nodeCaseStatus(type, data) === "passed";
    if (exited || empty) {
      wrapper.terminalHandled = true;
      synthetic.add(wrapper.enqueue);
      if (wrapper.dequeue) synthetic.add(wrapper.dequeue);
      synthetic.add(exited ? failureStart : wrapper.emptyStart);
      synthetic.add(event);
      if (exited) wrapperFailedFiles.add(wrapper.file);
    }
  }
  return {
    caseEvents: events.filter((event) => !synthetic.has(event)),
    wrapperFailedFiles,
  };
}

// A hook declared at a file's top level (outside any `describe`) that throws
// or times out emits `test:fail` with no `test:start`, `details.type` of
// `undefined`, `failureType: "hookFailed"`, `nesting: 0`, and `data.name`
// resolving to `data.file`. `nodeFileOutcomes` still inspects this event and
// rejects any contradictory passing file summary.
function isNodeTopLevelHookFail(event, cwd) {
  const data = event?.data;
  return (
    event.type === "test:fail" &&
    data?.details?.type === undefined &&
    data?.details?.error?.failureType === "hookFailed" &&
    data.nesting === 0 &&
    typeof data.name === "string" &&
    resolve(cwd, data.name) === data.file
  );
}

// Walk `events` once in chronological order, recording `test:enqueue`,
// `test:dequeue`, and `test:complete` entries (with event sequence index) as
// they arrive and tracking each file's active frames in a per-file stack
// indexed by `nesting` depth. Every nested `test:start` must have a live open
// parent at `nesting - 1` (no lingering closed-parent ancestry), so an orphan
// child can never inherit a closed sibling suite's name. Pairing a `test:pass`
// or `test:fail` requires an open frame at the exact same `(file, nesting,
// name)` with no conflicting source location (`line`/`column`), valid
// per-parent `testNumber` (unique per parent scope, and matching the parent's
// child index for `nesting > 0`; `nesting === 0` only enforces per-file-root
// uniqueness because multi-file `isolation: "none"` continues top-level
// numbering across files), consistent `test:plan` child counts
// (`plannedParent.startedChildren === data.count` when `test:plan` arrives and
// `parentScope.startedChildren <= parentScope.plannedChildren` on subsequent
// starts), and exact 1:1 matching in Phase B against `test:complete` entries
// for that key (source location, type, `skip`/`todo`/`error` flags,
// `duration_ms` when present on both sides, and `test:complete` `testNumber`
// vs `childIndex` for `nesting > 0` even when the terminal omits `testNumber`;
// `nesting === 0` skips `testNumber` equality because in multi-file isolated
// runs Node's parent runner renumbers `nesting === 0` terminal events globally
// while child `test:complete` keeps file-local numbering). Duplicate
// `test:complete` events emitted by Node's parent-runner bubble-up are
// constrained via a slack-aware pigeonhole flow network inside a joint
// per-file parent-child 1:1 CSP solver (constraint propagation + exact
// backtracking): every parent and descendant must simultaneously satisfy a
// single consistent 1:1 assignment of `test:dequeue` (ignoring `data.type`
// because Node emits `"suite"` when dequeuing skipped/todo leaf tests) and
// `test:complete` events where each child's events lie strictly inside every
// ancestor's `(dequeueSeq, completedSeq)` execution interval and before its
// own terminal or event-driven close boundary.
//
// Enqueue entries are consumed at terminal time (or when an in-stream parent
// closes an unfinished frame whose prior matching enqueue identifies a single
// unambiguous type prior to `closeSeq`, or in Pass 0.5 using Phase B's
// unambiguous `completedType`, or post-loop bounded by `entry.closedSeq`) so
// concurrent cross-parent suites that enqueue in reverse order of `test:start`
// match their own typed entry while closed parents never donate or leak
// evidence to later siblings.
// `nesting === 0` shares one file-root parent so it consumes strict FIFO to
// reject same-parent suite-to-leaf spoofing. Nested `cancelled` terminals
// (`status === "cancelled" && data.nesting > 0`) defer enqueue consumption to
// a post-loop surplus-reclamation pass (Pass 0): a child cancelled by its
// parent's throwing `before()` before it could be enqueued cannot exhaust a
// sibling parent's sole enqueue, while a suite that WAS enqueued before its
// parent timed out still reclaims its surplus enqueue instead of swallowing a
// later unfinished test. Remaining unfinished frames that observed child
// starts or a matching `test:plan` resolve against `"suite"` enqueues in
// Pass 1 (bounded by `entry.closedSeq`) before remaining unfinished frames
// fall back to any matching enqueue entry in Pass 2 (bounded by
// `entry.closedSeq`). Terminating a parent at depth `d`, starting a new node
// at depth `<= d`, or closing the file via its per-file `test:summary` closes
// any unclosed deeper/prior starts so a later suite can never consume an
// earlier suite's open child start. Any `test:start` arriving after a file's
// per-file `test:summary` is rejected outright so no post-summary wrapper can
// manufacture leaf credit. Any malformed leaf terminal event or terminal event
// without a matching active frame is rejected outright instead of being
// silently dropped. Non-leaf `test:fail` events missing `data.file` and
// top-level `hookFailed` failures (which carry no `test:start`) are deferred
// to `nodeFileOutcomes`, which preserves their exact validation and
// contradiction checks.
//
// Row identity comes from the paired terminal event's own `details.type` (kept
// iff `=== "test"`) when a terminal event exists, falling back to the consumed
// enqueue entry's `type` only when no terminal (`test:pass`/`test:fail`) was
// recorded for that exact occurrence. A case whose process crashed before its
// own terminal event (or whose parent closed without terminating it) still
// stays in `started` and gets a row defaulted to "failed" rather than silently
// dropped. Suites still contribute ancestry, never a row of their own.
function nodeTestRows(events, files, cwd) {
  const enqueued = new Map();
  const enqueuedFiles = new Set();
  const enqueuedTotal = new Map();
  const rawDequeued = new Map();
  const rawCompleted = new Map();
  const openFrames = new Map();
  const rootScopes = new Map();
  const summarizedFiles = new Set();
  const started = [];
  const getRootScope = (file) => {
    let scope = rootScopes.get(file);
    if (!scope) {
      scope = { startedChildren: 0, seenChildTestNumbers: new Set() };
      rootScopes.set(file, scope);
    }
    return scope;
  };
  const closeUnfinishedFrames = (
    frames,
    fromDepth,
    closeSeq,
    closedByEvent = true,
  ) => {
    if (!frames) return;
    for (let depth = fromDepth; depth < frames.length; depth += 1) {
      const closing = frames[depth];
      if (!closing || closing.terminal !== undefined) continue;
      closing.closedSeq = closeSeq;
      closing.closedByEvent = closedByEvent;
      if (closing.nesting === 0) {
        const match = consumeMatchingEnqueue(
          enqueued,
          closing.key,
          closing,
          undefined,
          undefined,
          true,
          closeSeq,
        );
        if (match.matched) closing.enqueuedType = match.item.type;
        continue;
      }
      const queue = enqueued.get(closing.key);
      if (!queue || queue.length === 0) continue;
      const matchingIndices = [];
      const matchingTypes = new Set();
      for (let i = 0; i < queue.length; i += 1) {
        if (enqueueMatches(queue[i], closing, undefined, undefined, closeSeq)) {
          matchingIndices.push(i);
          matchingTypes.add(queue[i].type);
        }
      }
      if (matchingIndices.length === 0) continue;
      if (matchingTypes.size === 1) {
        const claimed = queue.splice(matchingIndices[0], 1)[0];
        closing.enqueuedType = claimed.type;
      }
    }
    frames.length = fromDepth;
  };
  for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
    const event = events[eventIndex];
    const data = event?.data;
    if (event.type === "test:enqueue") {
      if (
        typeof data?.file === "string" &&
        Number.isInteger(data?.nesting) &&
        data.nesting >= 0
      ) {
        const file = resolveKnownFile(files, cwd, data.file);
        check(file !== undefined, "events", "unknown_file");
        enqueuedFiles.add(file);
        const key = nodeEventKey(file, data.nesting, data.name);
        const queue = enqueued.get(key) ?? [];
        queue.push({
          type: data.type,
          line: data.line,
          column: data.column,
          seq: eventIndex,
        });
        enqueued.set(key, queue);
        if (data.type !== undefined) {
          const enqTypeKey = nodeEnqTypeKey(key, data.type);
          enqueuedTotal.set(
            enqTypeKey,
            (enqueuedTotal.get(enqTypeKey) ?? 0) + 1,
          );
        }
      }
      continue;
    }
    if (event.type === "test:dequeue") {
      if (
        typeof data?.file === "string" &&
        Number.isInteger(data?.nesting) &&
        data.nesting >= 0 &&
        typeof data?.name === "string"
      ) {
        const file = resolveKnownFile(files, cwd, data.file);
        check(file !== undefined, "events", "unknown_file");
        const key = nodeEventKey(file, data.nesting, data.name);
        const list = rawDequeued.get(key) ?? [];
        list.push({
          file,
          line: data.line,
          column: data.column,
          seq: eventIndex,
        });
        rawDequeued.set(key, list);
      }
      continue;
    }
    if (event.type === "test:complete") {
      if (
        typeof data?.file === "string" &&
        Number.isInteger(data?.nesting) &&
        data.nesting >= 0 &&
        typeof data?.name === "string"
      ) {
        const file = resolveKnownFile(files, cwd, data.file);
        check(file !== undefined, "events", "unknown_file");
        const key = nodeEventKey(file, data.nesting, data.name);
        const item = {
          file,
          type: data.details?.type,
          line: data.line,
          column: data.column,
          testNumber: data.testNumber,
          hasSkip: Object.hasOwn(data, "skip"),
          hasTodo: Object.hasOwn(data, "todo"),
          hasError: Boolean(data.details?.error),
          durationMs: data.details?.duration_ms,
          seq: eventIndex,
        };
        item.sig = completedSignature(item);
        const list = rawCompleted.get(key) ?? [];
        list.push(item);
        rawCompleted.set(key, list);
      }
      continue;
    }
    if (event.type === "test:plan") {
      if (
        typeof data?.file === "string" &&
        Number.isInteger(data?.nesting) &&
        data.nesting >= 1
      ) {
        const file = resolveKnownFile(files, cwd, data.file);
        check(file !== undefined, "events", "unknown_file");
        const plannedParent = openFrames.get(file)?.[data.nesting - 1];
        if (plannedParent && !nodeLocationConflicts(plannedParent, data)) {
          if (Number.isInteger(data.count)) {
            check(
              data.count >= 0 &&
                plannedParent.startedChildren === data.count &&
                (plannedParent.plannedChildren === undefined ||
                  plannedParent.plannedChildren === data.count),
              "events",
              "unpaired_terminal_event",
            );
            plannedParent.plannedChildren = data.count;
          }
          plannedParent.sawChildPlan = true;
        }
      }
      continue;
    }
    if (event.type === "test:summary") {
      if (typeof data?.file === "string") {
        const file = resolveKnownFile(files, cwd, data.file);
        check(file !== undefined, "events", "unknown_file");
        closeUnfinishedFrames(openFrames.get(file), 0, eventIndex);
        openFrames.delete(file);
        summarizedFiles.add(file);
      }
      continue;
    }
    if (event.type === "test:start") {
      if (
        typeof data?.file !== "string" ||
        !Number.isInteger(data?.nesting) ||
        data.nesting < 0
      )
        continue;
      const file = resolveKnownFile(files, cwd, data.file);
      check(file !== undefined, "events", "unknown_file");
      check(!summarizedFiles.has(file), "events", "post_summary_test_event");
      const frames = openFrames.get(file) ?? [];
      check(frames.length >= data.nesting, "events", "orphan_test_start");
      closeUnfinishedFrames(frames, data.nesting, eventIndex);
      const parentScope =
        data.nesting === 0 ? getRootScope(file) : frames[data.nesting - 1];
      parentScope.startedChildren += 1;
      check(
        parentScope.plannedChildren === undefined ||
          parentScope.startedChildren <= parentScope.plannedChildren,
        "events",
        "unpaired_terminal_event",
      );

      const key = nodeEventKey(file, data.nesting, data.name);
      const entry = {
        file,
        key,
        nesting: data.nesting,
        name: data.name,
        line: data.line,
        column: data.column,
        namePath: [...frames.map((frame) => frame.name), data.name],
        parentScope,
        childIndex: parentScope.startedChildren,
        startedChildren: 0,
        plannedChildren: undefined,
        sawChildPlan: false,
        startSeq: eventIndex,
        closedSeq: undefined,
        closedByEvent: false,
        dequeueSeq: undefined,
        completedSeq: undefined,
        completedType: undefined,
        hadMatchingEnqueueAtTerminal: false,
        seenChildTestNumbers: new Set(),
        enqueuedType: undefined,
        terminal: undefined,
      };
      started.push(entry);
      frames[data.nesting] = entry;
      openFrames.set(file, frames);
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    if (
      event.type === "test:fail" &&
      data?.details?.type !== "test" &&
      typeof data?.file !== "string"
    )
      continue;
    check(
      typeof data?.file === "string" &&
        Number.isInteger(data?.nesting) &&
        data.nesting >= 0 &&
        typeof data?.name === "string",
      "events",
      "invalid_terminal_event",
    );
    const file = resolveKnownFile(files, cwd, data.file);
    check(file !== undefined, "events", "unknown_file");
    if (isNodeTopLevelHookFail(event, cwd)) continue;
    const frames = openFrames.get(file);
    const entry = frames?.[data.nesting];
    const terminalType = data.details?.type;
    const status = nodeCaseStatus(event.type, data);
    const testNumber = data.testNumber;
    const hasTestNumber = testNumber !== undefined;
    const validTestNumber =
      !hasTestNumber ||
      (Number.isInteger(testNumber) &&
        testNumber >= 1 &&
        !entry?.parentScope.seenChildTestNumbers.has(testNumber) &&
        (data.nesting === 0 || testNumber === entry?.childIndex));
    check(
      entry !== undefined &&
        entry.name === data.name &&
        !nodeLocationConflicts(entry, data) &&
        validTestNumber,
      "events",
      "unpaired_terminal_event",
    );
    if (status === "cancelled" && data.nesting > 0) {
      entry.hadMatchingEnqueueAtTerminal = (enqueued.get(entry.key) ?? []).some(
        (item) => enqueueMatches(item, entry, data, terminalType),
      );
    } else {
      const enqueueMatch = consumeMatchingEnqueue(
        enqueued,
        entry.key,
        entry,
        data,
        terminalType,
        data.nesting === 0,
      );
      check(
        enqueueMatch.matched ||
          !enqueuedFiles.has(file) ||
          status === "cancelled",
        "events",
        "unpaired_terminal_event",
      );
      if (enqueueMatch.matched) entry.enqueuedType = enqueueMatch.item.type;
    }
    if (hasTestNumber) entry.parentScope.seenChildTestNumbers.add(testNumber);
    entry.terminal = {
      type: terminalType,
      status,
      seq: eventIndex,
      line: data.line,
      column: data.column,
      testNumber: data.testNumber,
      hasSkip: Object.hasOwn(data, "skip"),
      hasTodo: Object.hasOwn(data, "todo"),
      hasError: Boolean(data.details?.error),
      durationMs: data.details?.duration_ms,
    };
    closeUnfinishedFrames(frames, data.nesting + 1, eventIndex);
    frames.length = data.nesting;
  }
  for (const frames of openFrames.values()) {
    closeUnfinishedFrames(frames, 0, events.length, false);
  }
  // Phase B: enqueue-independent pigeonhole dedup and joint per-file
  // parent-child 1:1 CSP solver (constraint propagation + exact backtracking).
  // Every parent and descendant must simultaneously satisfy a single
  // consistent 1:1 assignment of `test:dequeue` (ignoring `data.type` because
  // Node emits `"suite"` for queued skipped/todo leaf tests) and
  // `test:complete` (slack-aware pigeonhole flow) such that each child lies
  // strictly inside every ancestor's `(dequeueSeq, completedSeq)` interval and
  // before its own terminal or event-driven close boundary.
  const typedStartedCounts = new Map();
  const unknownStartedCounts = new Map();
  for (const entry of started) {
    const knownType = entry.terminal?.type ?? entry.enqueuedType;
    if (knownType !== undefined) {
      const enqTypeKey = nodeEnqTypeKey(entry.key, knownType);
      typedStartedCounts.set(
        enqTypeKey,
        (typedStartedCounts.get(enqTypeKey) ?? 0) + 1,
      );
    } else {
      unknownStartedCounts.set(
        entry.key,
        (unknownStartedCounts.get(entry.key) ?? 0) + 1,
      );
    }
  }
  const completedPools = new Map();
  for (const [key, rawItems] of rawCompleted) {
    const untypedItems = [];
    const byType = new Map();
    for (const item of rawItems) {
      if (item.type === undefined) {
        untypedItems.push(item);
        continue;
      }
      const bucket = byType.get(item.type) ?? [];
      bucket.push(item);
      byType.set(item.type, bucket);
    }
    const typedPools = new Map();
    for (const [type, items] of byType) {
      const sigGroups = new Map();
      for (const item of items) {
        let group = sigGroups.get(item.sig);
        if (!group) {
          group = { items: [], pool: undefined };
          sigGroups.set(item.sig, group);
        }
        group.items.push(item);
      }
      const file = items[0].file;
      const enqTypeKey = nodeEnqTypeKey(key, type);
      const enqTotal = enqueuedFiles.has(file)
        ? (enqueuedTotal.get(enqTypeKey) ?? 0)
        : 0;
      const startedForType = typedStartedCounts.get(enqTypeKey) ?? 0;
      const unknownForKey = enqueuedFiles.has(file)
        ? 0
        : (unknownStartedCounts.get(key) ?? 0);
      const budget = Math.max(enqTotal, startedForType + unknownForKey);
      const slack = Math.max(0, budget - sigGroups.size);
      const pool = { type, sigGroups, slack };
      for (const group of sigGroups.values()) group.pool = pool;
      typedPools.set(type, pool);
    }
    completedPools.set(key, { typedPools, untypedItems });
  }
  const unfinishedMatcherFor = (entry) => (item) =>
    !nodeLocationConflicts(item, entry) &&
    (entry.nesting === 0 ||
      item.testNumber == null ||
      item.testNumber === entry.childIndex) &&
    (entry.enqueuedType === undefined ||
      item.type === undefined ||
      item.type === entry.enqueuedType);
  const solveDeqFlow = (activeIndices, dList) => {
    if (activeIndices.length === 0) return 0;
    const source = 0;
    const sink = 1;
    let nextNode = 2;
    const edges = [];
    const deqNodes = new Map();
    for (const u of activeIndices) {
      const entryNode = nextNode++;
      edges.push([source, entryNode, 1]);
      for (const deq of dList[u]) {
        let dNode = deqNodes.get(deq);
        if (dNode === undefined) {
          dNode = nextNode++;
          deqNodes.set(deq, dNode);
          edges.push([dNode, sink, 1]);
        }
        edges.push([entryNode, dNode, 1]);
      }
    }
    return maxFlow(nextNode, edges, source, sink);
  };
  const solveCompFlow = (activeIndices, cList, itemGroup, forcedItem) => {
    if (activeIndices.length === 0) return 0;
    const forcedGroup = forcedItem ? itemGroup.get(forcedItem) : undefined;
    const source = 0;
    const sink = 1;
    let nextNode = 2;
    const edges = [];
    const itemNodes = new Map();
    const groupNodes = new Map();
    const slackNodes = new Map();
    const getGroupNode = (group) => {
      let node = groupNodes.get(group);
      if (node === undefined) {
        node = nextNode++;
        groupNodes.set(group, node);
        const primaryCap = group === forcedGroup ? 0 : 1;
        if (primaryCap > 0) edges.push([node, sink, primaryCap]);
        if (group.pool.slack > 0 && group.items.length > 1) {
          let sNode = slackNodes.get(group.pool);
          if (sNode === undefined) {
            sNode = nextNode++;
            slackNodes.set(group.pool, sNode);
            edges.push([sNode, sink, group.pool.slack]);
          }
          edges.push([node, sNode, group.items.length - 1]);
        }
      }
      return node;
    };
    const getItemNode = (item) => {
      let node = itemNodes.get(item);
      if (node === undefined) {
        node = nextNode++;
        itemNodes.set(item, node);
        const group = itemGroup.get(item);
        if (group) {
          edges.push([node, getGroupNode(group), 1]);
        } else {
          edges.push([node, sink, 1]);
        }
      }
      return node;
    };
    for (const u of activeIndices) {
      const entryNode = nextNode++;
      edges.push([source, entryNode, 1]);
      for (const item of cList[u]) {
        if (item === forcedItem) continue;
        edges.push([entryNode, getItemNode(item), 1]);
      }
    }
    return maxFlow(nextNode, edges, source, sink);
  };
  const entriesByFile = new Map();
  for (const entry of started) {
    const list = entriesByFile.get(entry.file) ?? [];
    list.push(entry);
    entriesByFile.set(entry.file, list);
  }
  const solveFilePhaseB = (fileEntries) => {
    const n = fileEntries.length;
    if (n === 0) return;
    const indexByEntry = new Map();
    for (let u = 0; u < n; u += 1) indexByEntry.set(fileEntries[u], u);
    const children = Array.from({ length: n }, () => []);
    const ancestors = Array.from({ length: n }, () => []);
    const ownBound = new Array(n);
    const keyFrames = new Map();
    for (let u = 0; u < n; u += 1) {
      const entry = fileEntries[u];
      ownBound[u] =
        entry.terminal !== undefined
          ? entry.terminal.seq
          : entry.closedByEvent && entry.closedSeq !== undefined
            ? entry.closedSeq
            : Infinity;
      const frames = keyFrames.get(entry.key) ?? [];
      frames.push(u);
      keyFrames.set(entry.key, frames);
      const parentIndex = indexByEntry.get(entry.parentScope);
      if (parentIndex !== undefined) children[parentIndex].push(u);
      let current = entry.parentScope;
      while (current && current.nesting !== undefined) {
        const ancIndex = indexByEntry.get(current);
        if (ancIndex !== undefined) ancestors[u].push(ancIndex);
        current = current.parentScope;
      }
    }
    const eligibleByKey = new Map();
    const itemGroupByKey = new Map();
    for (const key of keyFrames.keys()) {
      const keyPool = completedPools.get(key);
      if (!keyPool) continue;
      const eligibleItems = [];
      const itemGroup = new Map();
      for (const pool of keyPool.typedPools.values()) {
        for (const group of pool.sigGroups.values()) {
          const limit = pool.slack > 0 ? group.items.length : 1;
          for (let i = 0; i < limit; i += 1) {
            const item = group.items[i];
            eligibleItems.push(item);
            itemGroup.set(item, group);
          }
        }
      }
      for (const item of keyPool.untypedItems) eligibleItems.push(item);
      eligibleItems.sort((a, b) => a.seq - b.seq);
      eligibleByKey.set(key, eligibleItems);
      itemGroupByKey.set(key, itemGroup);
    }
    const hasCompPool = new Array(n);
    const reqC = new Array(n);
    const initC = Array.from({ length: n }, () => []);
    const hasDeqPool = new Array(n);
    const reqD = new Array(n);
    const initD = Array.from({ length: n }, () => []);
    const unfinishedPoolIndices = [];
    for (let u = 0; u < n; u += 1) {
      const entry = fileEntries[u];
      const eligibleItems = eligibleByKey.get(entry.key);
      hasCompPool[u] = eligibleItems !== undefined;
      reqC[u] = hasCompPool[u] && entry.terminal !== undefined;
      if (hasCompPool[u]) {
        const matcher =
          entry.terminal !== undefined
            ? (item) =>
                completeMatches(
                  item,
                  entry,
                  entry.terminal,
                  entry.terminal.type,
                  entry.nesting,
                )
            : unfinishedMatcherFor(entry);
        initC[u] = eligibleItems.filter(
          (item) => item.seq < ownBound[u] && matcher(item),
        );
        if (reqC[u] && initC[u].length === 0) {
          check(false, "events", "unpaired_terminal_event");
        }
        if (entry.terminal === undefined && initC[u].length > 0) {
          unfinishedPoolIndices.push(u);
        }
      }
      const deqList = rawDequeued.get(entry.key);
      hasDeqPool[u] = Boolean(deqList && deqList.length > 0);
      reqD[u] =
        hasDeqPool[u] &&
        ((entry.terminal !== undefined &&
          entry.terminal.status !== "cancelled") ||
          entry.startedChildren > 0 ||
          entry.sawChildPlan);
      if (hasDeqPool[u]) {
        initD[u] = deqList.filter(
          (deq) => !nodeLocationConflicts(deq, entry) && deq.seq < ownBound[u],
        );
        if (reqD[u] && initD[u].length === 0) {
          check(false, "events", "unpaired_terminal_event");
        }
      }
    }
    const cloneState = (state) => ({
      dList: state.dList.map((list) => list.slice()),
      cList: state.cList.map((list) => list.slice()),
      dNullAllowed: state.dNullAllowed.slice(),
      cNullAllowed: state.cNullAllowed.slice(),
    });
    const propagate = (state) => {
      const { dList, cList, dNullAllowed, cNullAllowed } = state;
      let changed = true;
      const filterField = (arr, u, isDeq, predicate) => {
        const list = arr[u];
        if (list.length === 0) return true;
        const next = list.filter(predicate);
        if (next.length !== list.length) {
          arr[u] = next;
          changed = true;
          const nullAllowed = isDeq ? dNullAllowed[u] : cNullAllowed[u];
          if (!nullAllowed && next.length === 0) return false;
        }
        return true;
      };
      while (changed) {
        changed = false;
        // Self bounds: dequeue must strictly precede complete when both are required.
        for (let u = 0; u < n; u += 1) {
          if (hasDeqPool[u] && !dNullAllowed[u]) {
            if (dList[u].length === 0) return false;
            if (hasCompPool[u]) {
              const minD = dList[u][0].seq;
              if (!filterField(cList, u, false, (item) => item.seq > minD)) {
                return false;
              }
            }
          }
          if (hasCompPool[u] && !cNullAllowed[u]) {
            if (cList[u].length === 0) return false;
            if (hasDeqPool[u]) {
              const maxC = cList[u][cList[u].length - 1].seq;
              if (!filterField(dList, u, true, (deq) => deq.seq < maxC)) {
                return false;
              }
            }
          }
        }
        // Ancestor <-> descendant execution interval bounds (top-down and bottom-up).
        for (let u = 0; u < n; u += 1) {
          for (const a of ancestors[u]) {
            if (hasDeqPool[a] && !dNullAllowed[a]) {
              if (dList[a].length === 0) return false;
              const minDa = dList[a][0].seq;
              if (
                hasDeqPool[u] &&
                !filterField(dList, u, true, (deq) => deq.seq > minDa)
              ) {
                return false;
              }
              if (
                hasCompPool[u] &&
                !filterField(cList, u, false, (item) => item.seq > minDa)
              ) {
                return false;
              }
            }
            if (hasCompPool[a] && !cNullAllowed[a]) {
              if (cList[a].length === 0) return false;
              const maxCa = cList[a][cList[a].length - 1].seq;
              if (
                hasDeqPool[u] &&
                !filterField(dList, u, true, (deq) => deq.seq < maxCa)
              ) {
                return false;
              }
              if (
                hasCompPool[u] &&
                !filterField(cList, u, false, (item) => item.seq < maxCa)
              ) {
                return false;
              }
            }
            if (hasDeqPool[u] && !dNullAllowed[u]) {
              if (dList[u].length === 0) return false;
              const minDu = dList[u][0].seq;
              const maxDu = dList[u][dList[u].length - 1].seq;
              if (
                hasDeqPool[a] &&
                !filterField(dList, a, true, (deq) => deq.seq < maxDu)
              ) {
                return false;
              }
              if (
                hasCompPool[a] &&
                !filterField(cList, a, false, (item) => item.seq > minDu)
              ) {
                return false;
              }
            }
            if (hasCompPool[u] && !cNullAllowed[u]) {
              if (cList[u].length === 0) return false;
              const minCu = cList[u][0].seq;
              const maxCu = cList[u][cList[u].length - 1].seq;
              if (
                hasDeqPool[a] &&
                !filterField(dList, a, true, (deq) => deq.seq < maxCu)
              ) {
                return false;
              }
              if (
                hasCompPool[a] &&
                !filterField(cList, a, false, (item) => item.seq > minCu)
              ) {
                return false;
              }
            }
          }
        }
        // Per-key singleton elimination and exact flow feasibility checks.
        for (const [key, frames] of keyFrames) {
          for (const u of frames) {
            if (hasDeqPool[u] && !dNullAllowed[u] && dList[u].length === 1) {
              const taken = dList[u][0];
              for (const v of frames) {
                if (v === u || !hasDeqPool[v]) continue;
                if (!filterField(dList, v, true, (deq) => deq !== taken)) {
                  return false;
                }
              }
            }
          }
          const reqDs = frames.filter((u) => hasDeqPool[u] && !dNullAllowed[u]);
          for (const u of reqDs) {
            if (dList[u].length === 0) return false;
          }
          if (reqDs.length > 1 && solveDeqFlow(reqDs, dList) !== reqDs.length) {
            return false;
          }
          for (const u of frames) {
            if (hasCompPool[u] && !cNullAllowed[u] && cList[u].length === 1) {
              const taken = cList[u][0];
              for (const v of frames) {
                if (v === u || !hasCompPool[v]) continue;
                if (!filterField(cList, v, false, (item) => item !== taken)) {
                  return false;
                }
              }
            }
          }
          const reqCs = frames.filter(
            (u) => hasCompPool[u] && !cNullAllowed[u],
          );
          for (const u of reqCs) {
            if (cList[u].length === 0) return false;
          }
          if (
            reqCs.length > 1 &&
            solveCompFlow(reqCs, cList, itemGroupByKey.get(key)) !==
              reqCs.length
          ) {
            return false;
          }
        }
      }
      return true;
    };
    const unfinishedKeyList = [
      ...new Set(unfinishedPoolIndices.map((u) => fileEntries[u].key)),
    ];
    let foundFeasible = false;
    let bestUnfMatched = -1;
    let optimalTypes = new Map();
    const recordUnfinishedType = (target, u, type) => {
      if (type === undefined) return;
      let set = target.get(u);
      if (!set) {
        set = new Set();
        target.set(u, set);
      }
      set.add(type);
    };
    const evaluateLeaf = (state) => {
      foundFeasible = true;
      if (unfinishedPoolIndices.length === 0) return;
      const { cList, cNullAllowed } = state;
      let totalMatched = 0;
      const keyEvaluations = [];
      for (const key of unfinishedKeyList) {
        const frames = keyFrames.get(key);
        const itemGroup = itemGroupByKey.get(key);
        const requiredForKey = frames.filter(
          (u) => hasCompPool[u] && !cNullAllowed[u],
        );
        const optLeavesForKey = frames.filter(
          (u) =>
            fileEntries[u].terminal === undefined &&
            hasCompPool[u] &&
            cNullAllowed[u] &&
            cList[u].length > 0,
        );
        const matchedUnfParents = requiredForKey.filter(
          (u) => fileEntries[u].terminal === undefined,
        );
        const activeForKey = [...requiredForKey, ...optLeavesForKey];
        const reqFlow = requiredForKey.length;
        const totalMax =
          optLeavesForKey.length === 0
            ? reqFlow
            : solveCompFlow(activeForKey, cList, itemGroup);
        totalMatched += matchedUnfParents.length + (totalMax - reqFlow);
        keyEvaluations.push({
          itemGroup,
          requiredForKey,
          optLeavesForKey,
          matchedUnfParents,
          activeForKey,
          reqFlow,
          totalMax,
        });
      }
      if (totalMatched < bestUnfMatched) return;
      if (totalMatched > bestUnfMatched) {
        bestUnfMatched = totalMatched;
        optimalTypes = new Map();
      }
      for (const ev of keyEvaluations) {
        for (const u of ev.matchedUnfParents) {
          recordUnfinishedType(optimalTypes, u, cList[u][0]?.type);
        }
        for (const u of ev.optLeavesForKey) {
          const remAll = ev.activeForKey.filter((w) => w !== u);
          for (const item of cList[u]) {
            const reqOk =
              ev.reqFlow === 0 ||
              solveCompFlow(ev.requiredForKey, cList, ev.itemGroup, item) ===
                ev.reqFlow;
            if (!reqOk) continue;
            const allOk =
              solveCompFlow(remAll, cList, ev.itemGroup, item) ===
              ev.totalMax - 1;
            if (allOk) recordUnfinishedType(optimalTypes, u, item.type);
          }
        }
      }
    };
    const search = (state) => {
      if (foundFeasible && unfinishedPoolIndices.length === 0) return;
      if (!propagate(state)) return;
      if (foundFeasible && unfinishedPoolIndices.length > 0) {
        let maxPossible = 0;
        for (const u of unfinishedPoolIndices) {
          if (state.cList[u].length > 0) maxPossible += 1;
        }
        if (maxPossible < bestUnfMatched) return;
      }
      let bestBranch = null;
      const consider = (u, isDeq, size) => {
        const nesting = fileEntries[u].nesting;
        if (
          !bestBranch ||
          size < bestBranch.size ||
          (size === bestBranch.size && nesting < bestBranch.nesting)
        ) {
          bestBranch = { u, isDeq, optional: false, size, nesting };
        }
      };
      for (let u = 0; u < n; u += 1) {
        const hasReqD =
          hasDeqPool[u] && !state.dNullAllowed[u] && state.dList[u].length > 1;
        const hasReqC =
          hasCompPool[u] && !state.cNullAllowed[u] && state.cList[u].length > 1;
        const overlapsSelf =
          hasReqD &&
          hasReqC &&
          state.dList[u][state.dList[u].length - 1].seq >=
            state.cList[u][0].seq;
        if (hasReqD && (children[u].length > 0 || overlapsSelf)) {
          consider(u, true, state.dList[u].length);
        }
        if (hasReqC && (children[u].length > 0 || overlapsSelf)) {
          consider(u, false, state.cList[u].length);
        }
      }
      if (!bestBranch && unfinishedPoolIndices.length > 0) {
        for (const u of unfinishedPoolIndices) {
          if (
            children[u].length > 0 &&
            state.cNullAllowed[u] &&
            state.cList[u].length > 0
          ) {
            const size = state.cList[u].length + 1;
            const nesting = fileEntries[u].nesting;
            if (
              !bestBranch ||
              size < bestBranch.size ||
              (size === bestBranch.size && nesting < bestBranch.nesting)
            ) {
              bestBranch = { u, isDeq: false, optional: true, size, nesting };
            }
          }
        }
      }
      if (!bestBranch) {
        evaluateLeaf(state);
        return;
      }
      const { u, isDeq, optional } = bestBranch;
      if (optional) {
        const items = state.cList[u];
        for (const item of items) {
          const next = cloneState(state);
          next.cNullAllowed[u] = false;
          next.cList[u] = [item];
          search(next);
        }
        const skipNext = cloneState(state);
        skipNext.cList[u] = [];
        search(skipNext);
        return;
      }
      const domain = isDeq ? state.dList[u] : state.cList[u];
      for (const value of domain) {
        const next = cloneState(state);
        if (isDeq) next.dList[u] = [value];
        else next.cList[u] = [value];
        search(next);
        if (foundFeasible && unfinishedPoolIndices.length === 0) return;
      }
    };
    // Preserve the top-down compulsory unfinished-parent invariant: if an
    // unfinished parent frame is strictly compulsory to maximize `test:complete`
    // matches at its `(depth, key)` (using only ancestor bounds, never forged
    // descendant completions), it cannot be skipped to drop its interval bound.
    for (const [key, frames] of keyFrames) {
      const itemGroup = itemGroupByKey.get(key);
      if (!itemGroup) continue;
      const active = frames.filter(
        (u) => hasCompPool[u] && initC[u].length > 0,
      );
      if (active.length === 0) continue;
      const unfParents = active.filter(
        (u) => fileEntries[u].terminal === undefined && children[u].length > 0,
      );
      if (unfParents.length === 0) continue;
      const totalMax = solveCompFlow(active, initC, itemGroup);
      for (const u of unfParents) {
        const rem = active.filter((w) => w !== u);
        if (solveCompFlow(rem, initC, itemGroup) < totalMax) {
          reqC[u] = true;
        }
      }
    }
    search({
      dList: initD,
      cList: initC,
      dNullAllowed: reqD.map((r) => !r),
      cNullAllowed: reqC.map((r) => !r),
    });
    check(foundFeasible, "events", "unpaired_terminal_event");
    for (const u of unfinishedPoolIndices) {
      const types = optimalTypes.get(u);
      if (types && types.size === 1) {
        [fileEntries[u].completedType] = types;
      }
    }
  };
  for (const fileEntries of entriesByFile.values()) {
    solveFilePhaseB(fileEntries);
  }
  const unresolvedByKey = new Map();
  for (const entry of started) {
    if (
      entry.terminal?.type === undefined &&
      entry.enqueuedType === undefined
    ) {
      unresolvedByKey.set(entry.key, (unresolvedByKey.get(entry.key) ?? 0) + 1);
    }
  }
  for (const entry of started) {
    if (
      entry.terminal?.status === "cancelled" &&
      entry.enqueuedType === undefined &&
      entry.nesting > 0 &&
      entry.hadMatchingEnqueueAtTerminal
    ) {
      const queue = enqueued.get(entry.key);
      const unresolved = unresolvedByKey.get(entry.key) ?? 0;
      if (queue && queue.length > unresolved) {
        const match = consumeMatchingEnqueue(
          enqueued,
          entry.key,
          entry,
          undefined,
          entry.terminal.type,
          false,
        );
        if (match.matched) entry.enqueuedType = match.item.type;
      }
    }
  }
  // Pass 0.5: unresolved frames whose Phase B `test:complete` evidence fixed a
  // single type claim their matching enqueue before the Pass 1 suite fallback.
  for (const entry of started) {
    if (
      entry.terminal === undefined &&
      entry.enqueuedType === undefined &&
      entry.completedType !== undefined
    ) {
      const match = consumeMatchingEnqueue(
        enqueued,
        entry.key,
        entry,
        undefined,
        entry.completedType,
        entry.nesting === 0,
        entry.closedSeq,
      );
      if (match.matched) entry.enqueuedType = match.item.type;
    }
  }
  for (const entry of started) {
    if (
      entry.terminal === undefined &&
      entry.enqueuedType === undefined &&
      (entry.startedChildren > 0 || entry.sawChildPlan)
    ) {
      const match = consumeMatchingEnqueue(
        enqueued,
        entry.key,
        entry,
        undefined,
        "suite",
        entry.nesting === 0,
        entry.closedSeq,
      );
      if (match.matched) entry.enqueuedType = match.item.type;
    }
  }
  const rows = [];
  for (const entry of started) {
    if (
      entry.terminal?.type === undefined &&
      entry.enqueuedType === undefined
    ) {
      const match = consumeMatchingEnqueue(
        enqueued,
        entry.key,
        entry,
        undefined,
        undefined,
        entry.nesting === 0,
        entry.closedSeq,
      );
      if (match.matched) entry.enqueuedType = match.item.type;
    }
    const type = entry.terminal?.type ?? entry.enqueuedType;
    check(type !== undefined, "events", "unregistered_test_start");
    if (type !== "test") continue;
    rows.push({
      file: entry.file,
      namePath: entry.namePath,
      status: entry.terminal?.status ?? "failed",
    });
  }
  return rows;
}

// Each file's own `test:summary` event, independent of its cases, plus any
// non-leaf `test:fail` event that can contradict it: a suite's own hook
// failure (`data.details.type: "suite"`), or a hook declared at the file's
// own top level, outside any `describe` (`data.details.type: undefined` -
// genuinely no `type` field at all, not `"suite"`). Both are recognised by
// the same `!== "test"` check, rather than only matching `"suite"`. Such a
// non-leaf failure always carries its own `data.file` in real Node; one
// that does not is unexpected evidence, rejected outright rather than
// silently skipped. The final aggregate summary (no `data.file`) is not a
// per-file outcome on its own and is never mapped to one, but its own
// `success` still has to agree with every per-file and non-leaf outcome
// already gathered: real Node genuinely reports `success: false` on this
// aggregate for a run where every per-file summary and non-leaf event this
// function already tracked reads as passing (e.g. a process-level failure
// outside any single file's own evidence), and that is a contradiction
// rejected here rather than ignored by `continue`. Seeing this aggregate
// more than once is also unexpected evidence, not something to resolve by
// keeping the last one. A file reporting more than one of its own
// `test:summary` events is likewise unexpected, not resolved by keeping
// the last one.
// wrapper process-exit failures detected by `nodeCaseEvents` are also seeded
// into `nonLeafFailed`, so a file whose per-file `test:summary.success` reads
// `true` while its child process exited non-zero/signalled is rejected as
// `contradictory_file_outcome` even in a multi-file run where another file
// also failed. When `data.counts` is present on a per-file summary (or on the
// aggregate summary when `isolation === "none"`), observed `passed`/`skipped`/
// `todo` totals may never exceed the summary's reported counts.
function nodeFileOutcomes(
  events,
  files,
  cwd,
  tests,
  wrapperFailedFiles = new Set(),
  isolation,
) {
  const outcomes = new Map();
  const summaryCounts = new Map();
  const nonLeafFailed = new Set(wrapperFailedFiles);
  let sawAggregateSummary = false;
  let aggregateFailed = false;
  let aggregateCounts;
  for (const event of events) {
    const data = event?.data;
    if (event.type === "test:fail" && data?.details?.type !== "test") {
      check(
        typeof data?.file === "string",
        "events",
        "non_leaf_fail_missing_file",
      );
      const file = resolveKnownFile(files, cwd, data.file);
      check(file !== undefined, "events", "unknown_file");
      nonLeafFailed.add(file);
      continue;
    }
    if (event.type !== "test:summary") continue;
    if (typeof data?.file !== "string") {
      check(!sawAggregateSummary, "events", "duplicate_aggregate_summary");
      sawAggregateSummary = true;
      if (data?.success !== true) aggregateFailed = true;
      if (
        isolation === "none" &&
        data?.counts &&
        typeof data.counts === "object"
      ) {
        aggregateCounts = data.counts;
      }
      continue;
    }
    const file = resolveKnownFile(files, cwd, data.file);
    check(file !== undefined, "events", "unknown_file");
    check(!outcomes.has(file), "events", "duplicate_file_summary");
    outcomes.set(file, data.success === true ? "completed" : "failed");
    if (data?.counts && typeof data.counts === "object") {
      summaryCounts.set(file, data.counts);
    }
  }
  const countsByFile = new Map();
  const totalCounts = { passed: 0, skipped: 0, todo: 0 };
  for (const { file, status } of tests) {
    let actual = countsByFile.get(file);
    if (!actual) {
      actual = { passed: 0, skipped: 0, todo: 0 };
      countsByFile.set(file, actual);
    }
    if (status === "passed" || status === "skipped" || status === "todo") {
      actual[status] += 1;
      totalCounts[status] += 1;
    }
  }
  for (const [file, counts] of summaryCounts) {
    const actual = countsByFile.get(file) ?? { passed: 0, skipped: 0, todo: 0 };
    check(
      (typeof counts.passed !== "number" || actual.passed <= counts.passed) &&
        (typeof counts.skipped !== "number" ||
          actual.skipped <= counts.skipped) &&
        (typeof counts.todo !== "number" || actual.todo <= counts.todo),
      "events",
      "contradictory_file_outcome",
    );
  }
  if (isolation === "none" && outcomes.size === 0 && aggregateCounts) {
    check(
      (typeof aggregateCounts.passed !== "number" ||
        totalCounts.passed <= aggregateCounts.passed) &&
        (typeof aggregateCounts.skipped !== "number" ||
          totalCounts.skipped <= aggregateCounts.skipped) &&
        (typeof aggregateCounts.todo !== "number" ||
          totalCounts.todo <= aggregateCounts.todo),
      "events",
      "contradictory_file_outcome",
    );
  }
  for (const file of nonLeafFailed)
    check(
      outcomes.get(file) !== "completed",
      "events",
      "contradictory_file_outcome",
    );
  if (aggregateFailed)
    check(
      // isolation:none has only an aggregate. A recorded failed case
      // explains its failure, but cannot supply a successful file summary.
      (outcomes.size === 0 &&
        tests.some(({ status }) => status === "failed")) ||
        nonLeafFailed.size > 0 ||
        [...outcomes.values()].some((outcome) => outcome !== "completed"),
      "events",
      "contradictory_file_outcome",
    );
  return outcomes;
}

const NODE_EXECUTION_EVENT_TYPES = new Set([
  "test:enqueue",
  "test:start",
  "test:pass",
  "test:fail",
  "test:summary",
]);

const NODE_REGISTRATION_NODE_TYPES = new Set(["suite", "test"]);

// A real `test:enqueue` stream orders siblings breadth-first within each
// file and carries no parent reference at all (verified against Node
// 22.23.2: two sibling `describe`s both enqueue at `nesting: 0` *before*
// either one's own children enqueue at `nesting: 1`, interleaved with
// execution rather than emitted eagerly up front). A single `(file,
// nesting)`-keyed "last seen name" stack - the only state a flat event
// stream exposes - cannot tell two same-depth siblings' children apart
// from each other in that ordering: the second sibling's enqueue
// overwrites the first's slot before either sibling's own children ever
// enqueue, so a child is matched against whichever sibling happened to
// enqueue last rather than its real parent. Reconstructing correct
// ancestry from that stream is therefore not a queue-draining bug to patch
// - it needs the real parent relationship, which flat `test:enqueue`
// events never carry. This function instead takes `registrations`: one
// entry per file, each `{ file, children }` where `children` is the real
// *synchronous call-nesting* structure README.md:46 describes COMPOSE's
// own "flat `node:test` registration" interception as producing - a
// `describe` callback body runs for real (so its own nested `describe`s and
// `it`s are recorded with their true parent already attached), but no `it`/
// `test` callback body is ever invoked, so no case's own assertions ever
// run during collection. Each node is `{ type: "suite", name, children }`
// or `{ type: "test", name }`; a node carrying a `status` field, or any
// top-level entry whose own `type` matches a real execution event name
// (`test:enqueue`/`test:start`/`test:pass`/`test:fail`/`test:summary`), is
// execution evidence leaking into collection and rejected outright, not
// silently accepted with that field ignored - so a caller can never hand
// this the same stream it fed to `mapNodeTestResults` and have it quietly
// work anyway. `files` must be the exact array the real collection and
// execution runs share, the same way `mapNodeTestResults` uses it.
function flattenNodeRegistrationNodes(file, nodes, prefix, rows) {
  check(Array.isArray(nodes), "registrations", "invalid_registration_node");
  for (const node of nodes) {
    check(
      node !== null && typeof node === "object",
      "registrations",
      "invalid_registration_node",
    );
    check(
      !NODE_EXECUTION_EVENT_TYPES.has(node.type) && !("status" in node),
      "registrations",
      "execution_event_in_collection",
    );
    check(
      NODE_REGISTRATION_NODE_TYPES.has(node.type) &&
        typeof node.name === "string" &&
        node.name !== "",
      "registrations",
      "invalid_registration_node",
    );
    const namePath = [...prefix, node.name];
    if (node.type === "test") {
      check(
        !("children" in node),
        "registrations",
        "invalid_registration_node",
      );
      rows.push({ file, namePath });
    } else {
      flattenNodeRegistrationNodes(file, node.children, namePath, rows);
    }
  }
}

export function collectNodeTestIdentities(
  registrations,
  files,
  { cwd = process.cwd() } = {},
) {
  check(Array.isArray(registrations), "registrations", "invalid_registrations");
  const rows = [];
  for (const registration of registrations) {
    check(
      registration !== null && typeof registration === "object",
      "registrations",
      "invalid_registration",
    );
    check(
      !NODE_EXECUTION_EVENT_TYPES.has(registration.type) &&
        !("status" in registration),
      "registrations",
      "execution_event_in_collection",
    );
    check(
      typeof registration.file === "string" &&
        Array.isArray(registration.children),
      "registrations",
      "invalid_registration",
    );
    const file = resolveKnownFile(files, cwd, registration.file);
    check(file !== undefined, "events", "unknown_file");
    flattenNodeRegistrationNodes(file, registration.children, [], rows);
  }
  check(rows.length > 0, "registrations", "no_node_cases");
  return rows;
}

export function mapNodeTestResults(
  events,
  files,
  { cwd = process.cwd(), processOutcomeFor, isolation } = {},
) {
  const { caseEvents, wrapperFailedFiles } = nodeCaseEvents(
    events,
    files,
    cwd,
    isolation,
  );
  const tests = nodeTestRows(caseEvents, files, cwd);
  check(tests.length > 0, "events", "no_node_cases");
  // Default outcome comes from the run's own `test:summary` evidence: a
  // file that never reported one (crashed before Node could emit it) is
  // treated exactly like one that reported `success: false`, never like a
  // silent "completed". `processOutcomeFor` lets the caller substitute an
  // outcome it independently observed (e.g. the child process's own exit
  // status, which must itself be one of `completed`/`failed`/`cancelled`),
  // but it can only ever *downgrade* a file this run's own evidence already
  // shows as "completed" - it can never upgrade one this evidence already
  // shows as failed (a missing/`success:false` summary, or a suite/hook
  // failure contradicting a "success" summary) back up to "completed". When
  // supplied, it is always called and its return value always validated
  // against `PROCESS_OUTCOMES` - even when this run's own evidence already
  // shows "failed" - rather than short-circuiting straight to "failed"
  // without ever looking at what the caller returned; only the *result* of
  // that downgrade-only rule, never the validation itself, is skipped once
  // intrinsic evidence already shows failure.
  const summaries = nodeFileOutcomes(
    events,
    files,
    cwd,
    tests,
    wrapperFailedFiles,
    isolation,
  );
  const outcomeFor = (file, index) => {
    const intrinsic = summaries.get(file) ?? "failed";
    const provided = processOutcomeFor
      ? processOutcomeFor(file, index)
      : intrinsic;
    check(
      PROCESS_OUTCOMES.has(provided),
      "processOutcome",
      "unknown_process_outcome",
    );
    return intrinsic === "failed" ? "failed" : provided;
  };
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
  // Kept as an array indexed the same way as `testModules`/`files` itself,
  // never a `Map` keyed by `relativeModuleId`: two distinct `TestModule`
  // instances can genuinely report the same `relativeModuleId` (the same
  // file run or reported twice), and a `Map` would let whichever instance
  // is iterated last silently overwrite an earlier instance's own state -
  // including overwriting a genuinely failed instance with a later
  // passing one that happens to share its name.
  const moduleStates = testModules.map((testModule) => {
    const state = testModule.state();
    check(
      VITEST_MODULE_STATES.has(state),
      "testModule.state",
      "unknown_module_state",
    );
    return state;
  });
  // Default outcome comes from this module instance's own run state, never
  // from whether its cases happen to all read "passed": a module can
  // finish its own lifecycle as "failed" (e.g. a throwing `afterAll`)
  // while every case it ran is individually "passed". `processOutcomeFor`
  // can only ever *downgrade* an instance this module's own `state()`
  // already shows as "passed" - it can never upgrade one already shown
  // failed back up to "completed". When supplied, it is always called and
  // its return value always validated against `PROCESS_OUTCOMES` - even
  // when `state()` already shows failed - rather than short-circuiting
  // straight to "failed" without ever looking at what the caller returned.
  const outcomeFor = (file, index) => {
    const intrinsic = moduleStates[index] === "passed" ? "completed" : "failed";
    const provided = processOutcomeFor
      ? processOutcomeFor(file, index)
      : intrinsic;
    check(
      PROCESS_OUTCOMES.has(provided),
      "processOutcome",
      "unknown_process_outcome",
    );
    return intrinsic === "failed" ? "failed" : provided;
  };
  return { tests, files: groupFiles(files, tests, outcomeFor) };
}

// ---------------------------------------------------------------------
// Python unittest. Only addSuccess supplies positive evidence. A plain
// string is always a complete direct ID, even when it looks exactly like a
// subtest display name. Never infer parentage from the plan or ID syntax.
// -----------------------------------------------------------------------

function pythonId(id, path) {
  check(typeof id === "string" && id.trim() !== "", path, "invalid_python_id");
}

function pythonNamePath(testId) {
  pythonId(testId, "testId");
  // Dots can belong to a dynamic method name, including adjacent or final dots.
  return [testId];
}

const pythonEvent = shape({ id: pythonId, run: nat }, { parentId: pythonId });
const pythonFixture = shape({ fixtureId: pythonId });

// unittest can report several failures/skips (and a tearDown error) for
// one startTest. Group only within that invocation, never across repeated
// executions of the same case. The collector checks object identity before
// serializing _SubTest.test_case. Validate its ID against startTest as well.
function pythonExecutionRows(outcome) {
  const rows = [];
  const byRun = new Map();
  let fixtureFailed = false;

  function record(category, status) {
    const entries = outcome?.[category];
    if (entries === undefined) return;
    const path = `outcome.${category}`;
    check(Array.isArray(entries), path, "invalid_python_results");
    for (const entry of entries) {
      if (typeof entry === "string") {
        pythonId(entry, path);
        rows.push({ id: entry, status });
        continue;
      }
      if (entry?.fixtureId !== undefined) {
        pythonFixture(entry, path);
        check(
          category === "errors" || category === "skipped",
          path,
          "invalid_python_fixture",
        );
        fixtureFailed = true;
        continue;
      }

      check(
        category === "failures" ||
          category === "errors" ||
          category === "skipped",
        path,
        "invalid_python_event",
      );
      pythonEvent(entry, path);
      const { id, parentId, run } = entry;
      check(
        Array.isArray(outcome.started) &&
          outcome.started[run] === (parentId ?? id),
        path,
        "python_run_mismatch",
      );
      if (parentId !== undefined) {
        // Consistency check only. The description can contain arbitrary
        // spaces, nested parameters and messages, including newlines.
        check(
          id.startsWith(parentId + " ") && id.length > parentId.length + 1,
          path,
          "python_parent_mismatch",
        );
      }
      const row = byRun.get(run);
      if (!row) {
        const first = { id: parentId ?? id, status };
        byRun.set(run, first);
        rows.push(first);
      } else if (status === "failed") {
        row.status = "failed";
      }
    }
  }

  record("successes", "passed");
  record("failures", "failed");
  record("errors", "failed");
  record("skipped", "skipped");
  record("expectedFailures", "todo");
  record("unexpectedSuccesses", "failed");

  // A start is never a pass. Where supplied, it must agree one-for-one
  // with the reported invocations, independent of the category ordering.
  if (outcome?.started !== undefined) {
    const { started } = outcome;
    const ids = rows.map(({ id }) => id).sort();
    check(
      Array.isArray(started) &&
        started.length === ids.length &&
        [...started].sort().every((id, index) => id === ids[index]),
      "outcome.started",
      "python_run_mismatch",
    );
  }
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
  // `processOutcome` itself must always be a genuine, known outcome, even
  // when a fixture failure is about to force the file to "failed" anyway:
  // checking the literal `"failed"` fallback instead of this parameter
  // would let an unknown or missing `processOutcome` (e.g. `undefined` or
  // `"bogus"`) slip through unvalidated whenever `fixtureFailed` happens to
  // be true.
  check(
    PROCESS_OUTCOMES.has(processOutcome),
    "processOutcome",
    "unknown_process_outcome",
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
