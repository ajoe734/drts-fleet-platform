import { isDeepStrictEqual } from "node:util";
import { authorityFields } from "./fault-authority.mjs";
import {
  assessRecovery,
  FAULT_KINDS,
  scheduledSnapshot,
} from "./fault-policy.mjs";
import {
  bindFaultStore,
  matchesFaultClaim,
  newClaim,
  pendingReconciliation,
  reconcileFault,
} from "./fault-reconciliation.mjs";

const stores = new WeakMap();
const attempts = new WeakMap();

const id = (value) => typeof value === "string" && value.trim().length > 0;
const nat = (value) => Number.isSafeInteger(value) && value >= 0;
const fn = (value) => typeof value === "function";

export const EXECUTION_STAGES = Object.freeze([
  "registered",
  "dispatched",
  "settled",
]);

// Thrown by a boundary implementation to mean "this specific occurrence must
// not run" (for example the call already hung up before the boundary could
// act). Distinct from an ordinary rejection: a cancellation is a decision,
// not evidence that the fault failed.
export class FaultExecutionCancelled extends Error {
  constructor(reason) {
    super(reason ?? "fault_execution_cancelled");
    this.name = "FaultExecutionCancelled";
  }
}

// An adapter that lost the acknowledgement cannot classify an injection
// as rejected. Leave its claim intact until an authoritative read resolves it.
export class FaultExecutionUnknown extends Error {}

function assertLedger(ledger) {
  if (!stores.has(ledger) || !(ledger.byKey instanceof Map))
    throw new TypeError("invalid_ledger");
}

function assertTrigger(trigger) {
  if (!trigger || !FAULT_KINDS.includes(trigger.kind))
    throw new TypeError("invalid_trigger");
}

// Registration, cancellation and lookup consume only an unaltered schedule
// result. In particular, changing the kind must not turn a media event into
// an authorized tool trigger.
function requireSnapshot(trigger) {
  const snapshot = scheduledSnapshot(trigger);
  if (!snapshot) throw new TypeError("invalid_trigger");
  return snapshot;
}

const succeeded = new WeakMap();

// Asynchronous dispatch cannot use a captured number as settlement evidence.
// The caller must supply a reader for the same monotonic clock throughout.
function readClock(now) {
  if (!fn(now)) throw new TypeError("invalid_clock");
  const value = now();
  if (!nat(value)) throw new TypeError("invalid_now");
  return value;
}

// A JSON array has unambiguous element boundaries (quoting and escaping),
// unlike a plain separator-joined string: if any field value itself embeds
// the separator, two different tuples can join to the same string. Two
// different occurrences must never collapse onto the same ledger entry.
function executionKey(runIdHash, trigger) {
  return JSON.stringify([
    runIdHash,
    authorityFields(trigger),
    trigger.kind,
    trigger.triggerId,
  ]);
}

export function createFaultExecutionLedger(store, readback) {
  const ledger = Object.freeze({ byKey: new Map() });
  stores.set(ledger, bindFaultStore(store, readback));
  return ledger;
}

// Read-only lookup. Never registers or dispatches anything, so it is safe to
// call from a test or a caller's own diagnostics without affecting replay.
export function getFaultRecord(ledger, runIdHash, trigger) {
  assertLedger(ledger);
  if (!id(runIdHash)) throw new TypeError("invalid_run");
  assertTrigger(trigger);
  const snapshot = scheduledSnapshot(trigger);
  if (!snapshot) return null;
  return ledger.byKey.get(executionKey(runIdHash, snapshot)) ?? null;
}

function pendingRecord(key, trigger, nowMs, queryDeadlineMs = null) {
  const record = {
    key,
    status: "pending",
    ok: null,
    // Registered, but the boundary has not actually been called yet -- that
    // only happens once the queued dispatch microtask runs. A caller that
    // cancels in this gap must still be able to stop the call from ever
    // happening (see cancelFault).
    dispatched: false,
    lastSuccessfulStage: "registered",
    firstFailedStage: null,
    reason: null,
    kind: trigger.kind,
    triggerId: trigger.triggerId,
    ...authorityFields(trigger),
    registeredAtMs: nowMs,
    dispatchedAtMs: null,
    settledAtMs: null,
    cleanupDeadlineMs: trigger.cleanupDeadlineMs,
    waitDeadlineMs: queryDeadlineMs ?? trigger.cleanupDeadlineMs,
    // A post-deadline lookup can only recover proof of earlier cleanup.
    cleanup: queryDeadlineMs === null ? "pending" : "timeout",
    outcome: null,
    error: null,
    lateResult: null,
    promise: null,
  };
  Object.defineProperty(record, "triggerSnapshot", { value: trigger });
  attempts.set(record, {
    key,
    trigger,
    claimId: null,
    dispatchedAtMs: null,
    phase: "reconciliation",
    queryDeadlineMs,
    superseded: new Set(),
  });
  return record;
}

function ineligibleRecord(trigger, reason) {
  return {
    key: null,
    status: "ineligible",
    ok: null,
    dispatched: false,
    lastSuccessfulStage: null,
    firstFailedStage: null,
    reason,
    kind: trigger.kind,
    triggerId: trigger.triggerId ?? null,
    callIdHash: trigger.callIdHash ?? null,
    sessionIdHash: trigger.sessionIdHash ?? null,
    generation: trigger.generation ?? null,
    operationRef: trigger.operationRef ?? null,
    registeredAtMs: null,
    dispatchedAtMs: null,
    settledAtMs: null,
    cleanupDeadlineMs: null,
    waitDeadlineMs: null,
    cleanup: "pending",
    outcome: null,
    error: null,
    promise: null,
  };
}

// Only the verified insert winner can establish that nobody dispatched.
// Its grant may arrive after a provisional reconciliation timeout.
function expireUndispatched(record, settledAtMs, confirmedAtMs = settledAtMs) {
  record.status = "ineligible";
  record.ok = false;
  record.firstFailedStage = "dispatch";
  record.reason = "recovery_timeout";
  record.settledAtMs = settledAtMs;
  record.cleanup =
    confirmedAtMs < record.cleanupDeadlineMs ? "clean" : "timeout";
}

// Without a store clock or commit stamp the stop itself is known, but only
// a subsequent clock reading can bound when the consistent read completed.
function observeStopCleanup(record, nowMs, snapshot = record.triggerSnapshot) {
  if (
    attempts.get(record)?.unclocked &&
    record.cleanup === "pending" &&
    record.status !== "pending" &&
    record.status !== "unknown" &&
    nowMs >= record.registeredAtMs &&
    isDeepStrictEqual(record.triggerSnapshot, snapshot)
  )
    record.cleanup = nowMs < record.cleanupDeadlineMs ? "clean" : "timeout";
}

// Shared by sweepFaultLedger (bulk) and awaitFaultSettlement (single record).
// A late boundary result cannot overwrite the original deadline verdict.
function markTimedOutIfPending(record, nowMs) {
  // Replays of the same pinned schedule share one cleanup deadline. A
  // caller may still hold any earlier unknown reply, even after a later
  // query succeeded. Retain only those awaiting cleanup until that cutoff.
  const attempt = attempts.get(record);
  observeStopCleanup(record, nowMs);
  if (nowMs >= record.cleanupDeadlineMs && attempt?.superseded.size) {
    for (const earlier of attempt.superseded) earlier.cleanup = "timeout";
    attempt.superseded.clear();
  }
  if (nowMs < record.waitDeadlineMs) return;
  // A reply can settle the promise without settling cleanup. Keep its
  // diagnostic and dispatch evidence when the deadline signal arrives.
  if (record.status === "unknown" && record.cleanup === "pending") {
    record.cleanup = "timeout";
    return;
  }
  if (record.status !== "pending") return;
  // Until ownership is confirmed another worker may already have dispatched,
  // even if our own first read was empty or hasn't started yet.
  if (attempt.phase !== "boundary") {
    const reason =
      attempt.phase === "finish"
        ? "store_unconfirmed"
        : "reconciliation_timeout";
    Object.assign(
      record,
      pendingReconciliation(reason, nowMs, attempt.trigger),
    );
    return;
  }
  record.status = "unknown";
  record.ok = false;
  record.cleanup = "timeout";
  record.firstFailedStage ??= "boundary";
  record.reason ??= "cleanup_deadline_exceeded";
}

function finish(store, record, status, settledAtMs) {
  const { key, claimId, dispatchedAtMs } = attempts.get(record);
  return store.finish(key, { claimId, status, dispatchedAtMs, settledAtMs });
}

function boundaryStatus(outcome, rejected, error) {
  if (error instanceof FaultExecutionUnknown) return "unknown";
  if (rejected)
    return error instanceof FaultExecutionCancelled ? "cancelled" : "failed";
  const status = outcome?.status;
  if (status === "cancelled" || status === "failed") return status;
  // Plain return values still acknowledge the call. An explicit status
  // must confirm success, even if the transport resolved its promise.
  if (outcome?.ok === false || (status !== undefined && status !== "succeeded"))
    return "unknown";
  return "succeeded";
}

// Capture the boundary time in the first reaction. Do not expose success
// while a durable completion acknowledgement is still outstanding.
async function settleBoundary(store, record, now, outcome, rejected, error) {
  const settledAtMs = readClock(now);
  if (settledAtMs < attempts.get(record).dispatchedAtMs)
    throw new RangeError("clock_regression");
  markTimedOutIfPending(record, settledAtMs);
  const status = boundaryStatus(outcome, rejected, error);
  const late = { status, outcome, error, settledAtMs };
  record.settledAtMs = settledAtMs;
  if (record.cleanup === "timeout") record.lateResult = late;
  let confirmed = finish(
    store,
    record,
    record.cleanup === "timeout" ? "unknown" : status,
    settledAtMs,
  );
  if (fn(confirmed?.then)) confirmed = await confirmed;
  // A synchronous write can also cross the cutoff. Sample its return in
  // this reaction, independently of the earlier boundary settlement.
  const confirmedAtMs = readClock(now);
  if (confirmedAtMs < settledAtMs) throw new RangeError("clock_regression");
  markTimedOutIfPending(record, confirmedAtMs);
  if (confirmed !== true) throw new Error("completion_not_confirmed");
  if (record.cleanup === "timeout") {
    record.lateResult = late;
    return record;
  }

  record.status = status;
  record.ok = status === "succeeded";
  record.cleanup = status === "unknown" ? "pending" : "clean";
  if (record.ok) {
    record.lastSuccessfulStage = "settled";
    record.outcome = outcome;
    rememberSuccess(record);
  } else {
    record.firstFailedStage = "boundary";
    record.error = error;
    record.reason =
      status === "unknown"
        ? "receipt_pending"
        : error?.message || "boundary_rejected";
  }
  return record;
}

function dispatch(store, record, claim, boundary, now, dispatchAtMs) {
  const snapshot = claim.trigger;
  const attempt = attempts.get(record);
  attempt.phase = "boundary";
  attempt.dispatchedAtMs = dispatchAtMs;
  record.dispatched = true;
  record.dispatchedAtMs = dispatchAtMs;
  record.lastSuccessfulStage = "dispatched";
  // Capture synchronous return (or throw) at the actual call time. Promise
  // and thenable results instead settle when their continuation runs.
  let result;
  try {
    result = boundary(snapshot, claim);
    // Read `then` only once. Promise.resolve(result) would read it again
    // for a foreign thenable; an accessor can return different functions
    // on successive reads (including undefined) and silently lose a reject.
    // Native promises already assimilated their result. Attach the first
    // reaction directly: wrapping one in another Promise would add a
    // microtask before reading the clock, allowing a deadline to overtake
    // an already-observable boundary result. Foreign thenables still need
    // Promise assimilation (including nested thenables), with their `then`
    // getter read only once and their original receiver preserved.
    if (result !== null && result !== undefined) {
      const then = result.then;
      if (fn(then)) {
        const onFulfilled = (outcome) =>
          settleBoundary(store, record, now, outcome, false, null);
        const onRejected = (error) =>
          settleBoundary(store, record, now, null, true, error);
        if (result instanceof Promise && then === Promise.prototype.then)
          return then.call(result, onFulfilled, onRejected);
        return Promise.resolve({
          then(resolve, reject) {
            then.call(result, resolve, reject);
          },
        }).then(onFulfilled, onRejected);
      }
    }
  } catch (error) {
    return settleBoundary(store, record, now, null, true, error);
  }
  return settleBoundary(store, record, now, result, false, null);
}

function rememberSuccess(record, booking = null) {
  const { key, dispatchedAtMs, settledAtMs } = record;
  succeeded.set(record, { key, dispatchedAtMs, settledAtMs, booking });
}

function restore(record, row, nowMs, store) {
  if (record.status !== "pending") return record;
  const expected = attempts.get(record);
  const result = reconcileFault(row, expected, nowMs, store.readback);
  if (result.reason !== "claim_mismatch") expected.claimId ??= row.claimId;
  if (result.dispatched) expected.dispatchedAtMs ??= result.dispatchedAtMs;
  Object.assign(record, result);
  if (result.ok) rememberSuccess(record, structuredClone(row.receipt.booking));
  return record;
}

function cancelRecord(record, cancellation, confirmedAtMs) {
  if (
    confirmedAtMs !== undefined &&
    cancellation.atMs < record.cleanupDeadlineMs
  )
    markTimedOutIfPending(record, confirmedAtMs);
  if (record.cleanup === "timeout") {
    record.lateResult = {
      status: "cancelled",
      reason: cancellation.reason,
      settledAtMs: cancellation.atMs,
    };
    return;
  }
  record.status = "cancelled";
  record.ok = false;
  record.reason = cancellation.reason;
  record.settledAtMs = cancellation.atMs;
  if (cancellation.atMs >= record.cleanupDeadlineMs) record.cleanup = "timeout";
  else if (confirmedAtMs !== undefined) record.cleanup = "clean";
}

// Read first so a restarted worker only queries an existing occurrence.
// The read is never a lock. claim must insert atomically and return true
// only to the inserter. Check its acknowledgement against the exact row,
// then check cancellation and the clock again after the last store await.
async function runAttempt(store, record, now, boundary, readOnly = false) {
  const attempt = attempts.get(record);
  const { key, trigger } = attempt;
  let lastMs = record.registeredAtMs;
  const time = () => {
    const current = Math.max(
      now ? readClock(now) : lastMs,
      attempt.cancel?.atMs ?? 0,
      record.cleanup === "timeout" ? trigger.cleanupDeadlineMs : 0,
    );
    if (current < lastMs) throw new RangeError("clock_regression");
    lastMs = current;
    return current;
  };
  try {
    // A queued attempt can start after a sweep and still fence an expired
    // key. A lookup interrupted by the deadline must not initiate a write.
    const pendingAtRead = record.status === "pending";
    let row = store.read(key);
    if (fn(row?.then)) row = await row;
    if (pendingAtRead && record.status === "unknown") return record;
    const atMs = time();
    if (attempt.queryDeadlineMs !== null) {
      // The read can return after its budget even before the caller's
      // deadline signal runs. Never fall through to claim, even on null.
      if (atMs >= attempt.queryDeadlineMs) markTimedOutIfPending(record, atMs);
      return restore(record, row, atMs, store);
    }
    if (readOnly || row !== null) return restore(record, row, atMs, store);

    const action = attempt.cancel
      ? "cancelled"
      : atMs >= trigger.recoveryDeadlineMs
        ? "ineligible"
        : "dispatch";
    const claim = newClaim(key, trigger, attempt.cancel?.atMs ?? atMs, action);
    let acquired = store.claim(claim);
    if (fn(acquired?.then)) acquired = await acquired;
    if (typeof acquired !== "boolean") throw new Error("invalid_claim_result");
    // Replays during a stalled claim must not pin the contender's proposed ID.
    if (acquired) attempt.claimId = claim.claimId;
    row = store.read(key);
    if (fn(row?.then)) row = await row;
    const dispatchAtMs = time();
    if (!acquired) return restore(record, row, dispatchAtMs, store);
    if (!matchesFaultClaim(row, claim, dispatchAtMs))
      throw new Error("claim_mismatch");
    if (action === "cancelled") {
      cancelRecord(
        record,
        attempt.cancel,
        now ? dispatchAtMs : row.committedAtMs,
      );
      return record;
    }
    if (action === "ineligible") {
      expireUndispatched(record, dispatchAtMs);
      return record;
    }

    const cancellation = attempt.cancel;
    if (!cancellation && dispatchAtMs < trigger.recoveryDeadlineMs) {
      if (record.status !== "pending") return record;
      return await dispatch(store, record, claim, boundary, now, dispatchAtMs);
    }

    // The durable row still says "dispatch". Until finish confirms the
    // change, a different ledger cannot tell that this worker stopped.
    attempt.phase = "finish";
    let finished = finish(
      store,
      record,
      cancellation ? "cancelled" : "ineligible",
      cancellation?.atMs ?? dispatchAtMs,
    );
    if (fn(finished?.then)) finished = await finished;
    if (finished !== true) throw new Error("completion_not_confirmed");
    const confirmedAtMs = time();
    if (cancellation) cancelRecord(record, cancellation, confirmedAtMs);
    else expireUndispatched(record, dispatchAtMs, confirmedAtMs);
  } catch (error) {
    record.error = error;
    if (record.status === "pending") {
      try {
        time();
      } catch {
        // A failing clock cannot advance the last trusted observation.
      }
      Object.assign(
        record,
        pendingReconciliation("store_unconfirmed", lastMs, trigger),
      );
      record.outcome = null;
    }
  }
  return record;
}

// Every fresh ledger, including a replay after the deadline, goes through
// the same durable decision. Same-ledger duplicates share the in-flight
// promise. An unresolved attempt can only perform another read. Opting into
// a separate query budget after cleanup never extends a running attempt.
export function executeFault(
  ledger,
  runIdHash,
  trigger,
  boundaries,
  now,
  { reconciliationTimeoutMs } = {},
) {
  assertLedger(ledger);
  if (!id(runIdHash)) throw new TypeError("invalid_run");
  assertTrigger(trigger);
  if (!boundaries || typeof boundaries !== "object")
    throw new TypeError("invalid_boundaries");
  const nowMs = readClock(now);

  if (trigger.status !== "triggered") {
    const record = ineligibleRecord(
      trigger,
      trigger.status === "waiting" || trigger.status === "timeout"
        ? trigger.status
        : "not_triggered",
    );
    record.promise = Promise.resolve(record);
    return record;
  }
  const snapshot = requireSnapshot(trigger);
  if (nowMs < snapshot.triggeredAtMs) throw new RangeError("clock_regression");
  const boundary = boundaries[snapshot.kind];
  if (!fn(boundary)) throw new TypeError("missing_boundary");

  const key = executionKey(runIdHash, snapshot);
  const existing = ledger.byKey.get(key);
  if (existing) observeStopCleanup(existing, nowMs, snapshot);
  if (
    existing &&
    (existing.status !== "unknown" ||
      existing.reason === "cleanup_deadline_exceeded" ||
      !isDeepStrictEqual(existing.triggerSnapshot, snapshot))
  )
    return existing;

  let queryDeadlineMs = null;
  if (reconciliationTimeoutMs !== undefined) {
    if (!nat(reconciliationTimeoutMs) || reconciliationTimeoutMs === 0)
      throw new RangeError("invalid_reconciliation_timeout");
    if (nowMs >= snapshot.cleanupDeadlineMs) {
      queryDeadlineMs = nowMs + reconciliationTimeoutMs;
      if (!nat(queryDeadlineMs))
        throw new RangeError("invalid_reconciliation_timeout");
    }
  }
  const record = pendingRecord(key, snapshot, nowMs, queryDeadlineMs);
  if (existing) {
    const previous = attempts.get(existing);
    const attempt = attempts.get(record);
    attempt.superseded = previous.superseded;
    if (existing.cleanup === "pending") attempt.superseded.add(existing);
    attempt.claimId = previous.claimId;
    attempt.dispatchedAtMs = previous.dispatchedAtMs;
    if (previous.dispatchedAtMs !== null) {
      record.dispatched = true;
      record.dispatchedAtMs = previous.dispatchedAtMs;
      record.lastSuccessfulStage = "dispatched";
    }
  }
  ledger.byKey.set(key, record);
  record.promise = Promise.resolve().then(() =>
    runAttempt(stores.get(ledger), record, now, boundary, Boolean(existing)),
  );
  return record;
}

// Use the official recovery assessment, forwarding record.dispatchedAtMs as
// the lower bound for measured RTP media verification, and never credit an
// observation that predates this occurrence's first *actual* boundary call.
// Scheduling and settling (or replaying) are not evidence that a fault was
// injected then. A failed execution is returned as-is; only a succeeded
// execution is eligible for assessment, and the official evaluator still
// checks all other proofs.
export function assessExecutedRecovery(
  record,
  trigger,
  observed,
  nowMs,
  readback,
) {
  if (record.status !== "succeeded" || record.firstFailedStage) return record;
  const snapshot = record.triggerSnapshot;
  const original = succeeded.get(record);
  if (
    !original ||
    original.key !== record.key ||
    original.dispatchedAtMs !== record.dispatchedAtMs ||
    original.settledAtMs !== record.settledAtMs ||
    !scheduledSnapshot(snapshot) ||
    record.dispatched !== true ||
    record.ok !== true ||
    record.kind !== snapshot.kind ||
    record.triggerId !== snapshot.triggerId ||
    !isDeepStrictEqual(authorityFields(record), authorityFields(snapshot))
  )
    throw new TypeError("invalid_record");
  const assessment = assessRecovery(
    snapshot,
    observed,
    nowMs,
    readback,
    nat(record.dispatchedAtMs)
      ? { dispatchedAtMs: record.dispatchedAtMs }
      : undefined,
  );
  if (!isDeepStrictEqual(trigger, snapshot)) {
    // A different scheduling context must not claim this occurrence's result,
    // even when its dedupe key happens to match. Never widen the original
    // handoff or deadlines on a replay. Keep cleanup from the original proof.
    // Force only the official trigger gate to fail so the category comes
    // from this occurrence's pinned kind, independently of missing baseline
    // or confirmation proofs in the caller's observations. Keep the real
    // assessment above for its independent cleanup verdict.
    const faultCategory = assessRecovery(
      { ...snapshot, status: "ineligible" },
      {},
      nowMs,
      readback,
    ).failureCategory;
    return {
      ...assessment,
      ok: false,
      lastSuccessfulStage: null,
      firstFailedStage: "trigger",
      failureCategory: faultCategory,
      reason: "execution_trigger_mismatch",
      recoveryMs: null,
    };
  }
  if (
    !nat(record.dispatchedAtMs) ||
    observed?.fault?.atMs < record.dispatchedAtMs
  ) {
    // Re-run only the fault gate with its observation withheld: this keeps
    // earlier baseline/confirmation failures ahead of the timing failure,
    // regardless of later receipt, handoff or cleanup errors. Cleanup remains
    // the independent verdict from the unmodified official assessment.
    const beforeFault = assessRecovery(
      snapshot,
      { ...observed, fault: null },
      nowMs,
      readback,
    );
    if (beforeFault.firstFailedStage === "fault")
      return {
        ...beforeFault,
        reason: "fault_before_dispatch",
        cleanup: assessment.cleanup,
      };
  }
  if (
    assessment.ok &&
    original.booking &&
    !isDeepStrictEqual(original.booking, observed?.before?.booking)
  ) {
    return {
      ...assessment,
      ok: false,
      lastSuccessfulStage: "trigger",
      firstFailedStage: "baseline",
      failureCategory: "TRANSACTION_RECEIPT",
      reason: "receipt_mismatch",
      recoveryMs: null,
    };
  }
  return assessment;
}

// Cancellation competes for the very same unique key. A local cancellation
// during an asynchronous claim also stops this worker before dispatch.
export function cancelFault(ledger, runIdHash, trigger, nowMs, reason) {
  assertLedger(ledger);
  if (!id(runIdHash)) throw new TypeError("invalid_run");
  assertTrigger(trigger);
  if (!nat(nowMs)) throw new TypeError("invalid_now");
  const snapshot = requireSnapshot(trigger);
  if (nowMs < snapshot.triggeredAtMs) throw new RangeError("clock_regression");
  const key = executionKey(runIdHash, snapshot);
  const existing = ledger.byKey.get(key);
  const record = existing ?? pendingRecord(key, snapshot, nowMs);
  if (record.status !== "pending" || record.dispatched) return record;
  const attempt = attempts.get(record);
  attempt.cancel ??= {
    atMs: nowMs,
    reason: reason ?? "cancelled_before_dispatch",
  };
  if (!existing) {
    ledger.byKey.set(key, record);
    record.lastSuccessfulStage = null;
    const store = stores.get(ledger);
    attempt.unclocked = !store.now;
    record.promise = runAttempt(store, record, store.now);
  }
  return record;
}

// A formal, bounded alternative to `await record.promise` when the caller
// cannot risk waiting on a boundary call that never settles: `deadlineSignal`
// is a promise the caller resolves (with their own current ms reading) once
// their own monotonic clock reaches `record.waitDeadlineMs`. Only a new
// read-only query can have a deadline later than cleanup. This module owns no
// timer -- the caller's clock is what actually advances and resolves it.
// Both paths return the same record. The deadline handler also runs when
// an unknown reply wins the race but leaves cleanup pending.
export function awaitFaultSettlement(record, deadlineSignal) {
  if (!record || !(record.promise instanceof Promise))
    throw new TypeError("invalid_record");
  if (!(deadlineSignal instanceof Promise))
    throw new TypeError("invalid_deadline_signal");
  return Promise.race([
    record.promise,
    deadlineSignal.then((deadlineNowMs) => {
      if (!nat(deadlineNowMs)) throw new TypeError("invalid_now");
      markTimedOutIfPending(record, deadlineNowMs);
      return record;
    }),
  ]);
}

// Sweep every outstanding record but report the current state once per key.
// A later read-only query may still be pending after the cleanup cutoff.
// Sweeping never releases a claim or discards a late boundary result.
export function sweepFaultLedger(ledger, nowMs) {
  assertLedger(ledger);
  if (!nat(nowMs)) throw new TypeError("invalid_now");
  const report = { clean: [], timedOut: [], unknown: [], pending: [] };
  for (const record of ledger.byKey.values()) {
    const pending =
      record.status === "pending" ||
      (record.status === "unknown" && record.cleanup === "pending");
    markTimedOutIfPending(record, nowMs);
    if (pending) {
      report[record.status].push(record.key);
      continue;
    }
    if (record.cleanup === "pending") {
      report.pending.push(record.key);
      continue;
    }
    (record.cleanup === "timeout" ? report.timedOut : report.clean).push(
      record.key,
    );
  }
  return report;
}
