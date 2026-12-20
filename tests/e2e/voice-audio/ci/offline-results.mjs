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

// Node's FileTest enqueues first at 1:1. Its children report before the
// file summary. The wrapper can then report a start and terminal of its
// own (e.g. a module throw, non-zero exitCode, post-summary process timeout or
// abort, or an empty hook-only file — even if `test:complete` is absent
// alongside a zero-test per-file summary). Remove just those wrapper
// occurrences from all three streams together: even a real test at 1:1 can
// have the identical title. `wrapper.openStarts` is cleared at each per-file
// summary and process-exit `test:complete` boundary so a post-summary wrapper
// can never steal an earlier real 1:1 test's `test:start`. Wrapper
// process-exit and post-summary timeout/abort failures are also returned so
// `nodeFileOutcomes` still enforces file-level failure/contradiction checks
// without counting the wrapper as a leaf case.
function nodeCaseEvents(events, files, cwd, isolation) {
  const wrappers = new Map();
  const synthetic = new Set();
  const wrapperFailedFiles = new Set();
  for (const event of events) {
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
                file: resolvedFile,
                openStarts: [],
                originChildEnqueues: 0,
                originChildTerminals: 0,
                wrapperFailureComplete: false,
              }
            : null,
        );
      } else if (wrapper) {
        wrapper.hasChildren = true;
        if (atOrigin && data.name === wrapper.enqueue.data.name) {
          wrapper.originChildEnqueues += 1;
        }
      }
      continue;
    }
    if (!wrapper) continue;
    if (type === "test:summary") {
      synthetic.add(wrapper.enqueue);
      wrapper.summarized = true;
      wrapper.openStarts.length = 0;
      if (typeof data.counts?.tests === "number")
        wrapper.summaryTests = data.counts.tests;
      continue;
    }
    if (type === "test:start" && wrapper.terminalHandled) {
      check(false, "events", "post_summary_test_event");
    }
    if (!atOrigin || data.name !== wrapper.enqueue.data.name) continue;
    // Both pre-summary crashes and post-summary exits/empty wrappers emit
    // their own complete -> start -> terminal sequence at 1:1. Track open
    // starts within each phase so popping on a wrapper terminal never steals
    // an earlier real 1:1 test's paired `test:start`.
    if (type === "test:complete") {
      const isWrapperFailureComplete =
        isNodeProcessExitError(data.details?.error) ||
        (isolation !== "none" &&
          isNodePostSummaryWrapperFailure(data.details?.error) &&
          (wrapper.summarized === true ||
            wrapper.originChildTerminals >= wrapper.originChildEnqueues));
      if (isWrapperFailureComplete) {
        wrapper.openStarts.length = 0;
        wrapper.wrapperFailureComplete = true;
      }
      if (
        !wrapper.hasChildren ||
        wrapper.summarized ||
        isWrapperFailureComplete
      ) {
        if (!data.details?.error) wrapper.completed = true;
        synthetic.add(event);
      }
      continue;
    }
    if (type === "test:start") {
      wrapper.openStarts.push(event);
      continue;
    }
    if (type !== "test:pass" && type !== "test:fail") continue;
    const exited =
      !wrapper.terminalHandled &&
      wrapper.openStarts.length > 0 &&
      type === "test:fail" &&
      nodeCaseStatus(type, data) === "failed" &&
      (isNodeProcessExitError(data.details?.error) ||
        (isolation !== "none" &&
          isNodePostSummaryWrapperFailure(data.details?.error) &&
          (wrapper.summarized === true ||
            (wrapper.wrapperFailureComplete === true &&
              wrapper.originChildTerminals >= wrapper.originChildEnqueues))));
    const empty =
      !wrapper.terminalHandled &&
      isolation !== "none" &&
      wrapper.openStarts.length > 0 &&
      !wrapper.hasChildren &&
      (wrapper.summarized
        ? wrapper.summaryTests === undefined || wrapper.summaryTests === 0
        : wrapper.completed) &&
      nodeCaseStatus(type, data) === "passed";
    if (exited || empty) {
      wrapper.terminalHandled = true;
      synthetic.add(wrapper.enqueue);
      synthetic.add(wrapper.openStarts.pop());
      synthetic.add(event);
      if (exited) wrapperFailedFiles.add(wrapper.file);
      continue;
    }
    if (!isNodeTopLevelHookFail(event, cwd) && wrapper.openStarts.length > 0) {
      wrapper.openStarts.shift();
      if (nodeCaseStatus(type, data) !== "cancelled") {
        wrapper.originChildTerminals += 1;
      }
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

// Walk `events` once in chronological order, recording `test:enqueue` and
// `test:complete` entries (with event sequence index) as they arrive and
// tracking each file's active frames in a per-file stack indexed by `nesting`
// depth. Every nested `test:start` must have a live open parent at
// `nesting - 1` (no lingering closed-parent ancestry), so an orphan child can
// never inherit a closed sibling suite's name. Pairing a `test:pass` or
// `test:fail` requires an open frame at the exact same `(file, nesting, name)`
// with no conflicting source location (`line`/`column`), valid per-parent
// `testNumber` (unique per parent scope, and matching the parent's child index
// for `nesting > 0`; `nesting === 0` only enforces per-file-root uniqueness
// because multi-file `isolation: "none"` continues top-level numbering across
// files), consistent `test:plan` child counts (`plannedParent.startedChildren
// === data.count` when `test:plan` arrives and `parentScope.startedChildren <=
// parentScope.plannedChildren` on subsequent starts), and consistency against
// any observed `test:complete` entries for that key (matching source location,
// type, `skip`/`todo`/`error` flags, `duration_ms` when present on both sides,
// single-use consumption, and `test:complete` `testNumber` vs `childIndex` for
// `nesting > 0` even when the terminal omits `testNumber`; `nesting === 0`
// skips `testNumber` equality because in multi-file isolated runs Node's
// parent runner renumbers `nesting === 0` terminal events globally while child
// `test:complete` keeps file-local numbering). Duplicate `test:complete` events
// emitted by Node's parent-runner bubble-up (identical signature once kept
// completions reach total `test:enqueue` count for that key and type) are
// deduplicated; if a distinct new completion arrives after a tentative
// duplicate filled the budget, the later duplicate copy is retroactively
// evicted (or rejected with `unpaired_terminal_event` if that duplicate was
// already consumed twice by forged terminals), so one child's completion can
// never be reused for a second occurrence without treating `duration_ms` as a
// global unique ID.
//
// Enqueue entries are consumed at terminal time (or when an in-stream parent
// closes an unfinished frame whose prior matching enqueue or prior matching
// `test:complete` entries identify a single unambiguous type prior to
// `closeSeq`, retiring a prior matching `test:complete` entry only when that
// retirement candidate is unique; or post-loop bounded by `entry.closedSeq`) so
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
  // Phase B: enqueue-independent pigeonhole dedup and top-down tree-causal
  // `test:complete` matching. Each child's completion must occur strictly
  // before every already-completed ancestor's first `test:complete` sequence
  // number, as well as before its own terminal or event-driven close boundary.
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
        untypedItems.push({ item, used: false });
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
          group = { items: [], nextIndex: 0 };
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
      typedPools.set(type, { type, sigGroups, slack });
    }
    completedPools.set(key, { typedPools, untypedItems });
  }
  const findPoolCandidates = (keyPool, upperBound, matcher) => {
    const candidates = [];
    for (const pool of keyPool.typedPools.values()) {
      for (const group of pool.sigGroups.values()) {
        if (group.nextIndex >= group.items.length) continue;
        if (group.nextIndex >= 1 && pool.slack <= 0) continue;
        const item = group.items[group.nextIndex];
        if (item.seq < upperBound && matcher(item)) {
          candidates.push({
            item,
            consume() {
              if (group.nextIndex >= 1) pool.slack -= 1;
              group.nextIndex += 1;
            },
          });
        }
      }
    }
    for (const slot of keyPool.untypedItems) {
      if (!slot.used && slot.item.seq < upperBound && matcher(slot.item)) {
        candidates.push({
          item: slot.item,
          consume() {
            slot.used = true;
          },
        });
      }
    }
    candidates.sort((a, b) => a.item.seq - b.item.seq);
    return candidates;
  };
  const ancestorCompletedSeq = (entry) => {
    let minSeq = Infinity;
    let current = entry.parentScope;
    while (current && current.nesting !== undefined) {
      if (current.completedSeq !== undefined && current.completedSeq < minSeq) {
        minSeq = current.completedSeq;
      }
      current = current.parentScope;
    }
    return minSeq;
  };
  const frameUpperBound = (entry) => {
    const ownBound =
      entry.terminal !== undefined
        ? entry.terminal.seq
        : entry.closedByEvent && entry.closedSeq !== undefined
          ? entry.closedSeq
          : Infinity;
    return Math.min(ancestorCompletedSeq(entry), ownBound);
  };
  const entriesByDepth = new Map();
  let maxNesting = -1;
  for (const entry of started) {
    const list = entriesByDepth.get(entry.nesting) ?? [];
    list.push(entry);
    entriesByDepth.set(entry.nesting, list);
    if (entry.nesting > maxNesting) maxNesting = entry.nesting;
  }
  const unfinishedMatcherFor = (entry) => (item) =>
    !nodeLocationConflicts(item, entry) &&
    (entry.nesting === 0 ||
      item.testNumber == null ||
      item.testNumber === entry.childIndex) &&
    (entry.enqueuedType === undefined ||
      item.type === undefined ||
      item.type === entry.enqueuedType);
  for (let depth = 0; depth <= maxNesting; depth += 1) {
    const depthEntries = entriesByDepth.get(depth);
    if (!depthEntries) continue;
    depthEntries.sort((a, b) => {
      const boundDiff = frameUpperBound(a) - frameUpperBound(b);
      if (boundDiff !== 0) return boundDiff;
      const termDiff =
        (a.terminal !== undefined ? 0 : 1) - (b.terminal !== undefined ? 0 : 1);
      if (termDiff !== 0) return termDiff;
      return a.startSeq - b.startSeq;
    });
    const deferredUnfinished = [];
    for (const entry of depthEntries) {
      const keyPool = completedPools.get(entry.key);
      if (!keyPool) continue;
      const upperBound = frameUpperBound(entry);
      if (entry.terminal !== undefined) {
        const candidates = findPoolCandidates(keyPool, upperBound, (item) =>
          completeMatches(
            item,
            entry,
            entry.terminal,
            entry.terminal.type,
            entry.nesting,
          ),
        );
        check(candidates.length > 0, "events", "unpaired_terminal_event");
        candidates[0].consume();
        entry.completedSeq = candidates[0].item.seq;
      } else {
        const candidates = findPoolCandidates(
          keyPool,
          upperBound,
          unfinishedMatcherFor(entry),
        );
        if (candidates.length === 1) {
          candidates[0].consume();
          entry.completedSeq = candidates[0].item.seq;
          if (candidates[0].item.type !== undefined) {
            entry.completedType = candidates[0].item.type;
          }
        } else if (candidates.length > 1) {
          deferredUnfinished.push(entry);
        }
      }
    }
    let madeProgress = true;
    while (madeProgress && deferredUnfinished.length > 0) {
      madeProgress = false;
      for (let i = deferredUnfinished.length - 1; i >= 0; i -= 1) {
        const entry = deferredUnfinished[i];
        const keyPool = completedPools.get(entry.key);
        const candidates = findPoolCandidates(
          keyPool,
          frameUpperBound(entry),
          unfinishedMatcherFor(entry),
        );
        if (candidates.length === 1) {
          candidates[0].consume();
          entry.completedSeq = candidates[0].item.seq;
          if (candidates[0].item.type !== undefined) {
            entry.completedType = candidates[0].item.type;
          }
          deferredUnfinished.splice(i, 1);
          madeProgress = true;
        }
      }
    }
    for (const entry of deferredUnfinished) {
      const keyPool = completedPools.get(entry.key);
      const candidates = findPoolCandidates(
        keyPool,
        frameUpperBound(entry),
        unfinishedMatcherFor(entry),
      );
      const candidateTypes = new Set();
      for (const candidate of candidates) {
        if (candidate.item.type !== undefined) {
          candidateTypes.add(candidate.item.type);
        }
      }
      if (candidateTypes.size === 1) {
        [entry.completedType] = candidateTypes;
      }
    }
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
