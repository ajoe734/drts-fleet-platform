import { isDeepStrictEqual } from "node:util";
import { assessRecovery, FAULT_KINDS } from "./fault-policy.mjs";

// This module executes a `scheduleFaults` trigger at most once per run. It
// never schedules, injects RTP, drives a scenario timeline, or owns a
// compose entrypoint -- it only guards the boundary call that `VOICE-E2E-
// FAULT-001` (or its caller) performs for a trigger that is already
// `status: "triggered"`. The guard lives in process memory for the life of
// one `ledger`; it proves nothing across a process restart, so a caller that
// needs cross-process idempotency still needs its own durable dedupe (for
// example a DB unique constraint keyed the same way as `executionKey`
// below) before this module is in a position to help.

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

function assertLedger(ledger) {
  if (!ledger || !(ledger.byKey instanceof Map))
    throw new TypeError("invalid_ledger");
}

function assertTrigger(trigger) {
  if (!trigger || !FAULT_KINDS.includes(trigger.kind))
    throw new TypeError("invalid_trigger");
}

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
    trigger.callIdHash,
    trigger.sessionIdHash,
    trigger.generation,
    trigger.operationRef,
    trigger.kind,
    trigger.triggerId,
  ]);
}

export function createFaultExecutionLedger() {
  return { byKey: new Map() };
}

// Read-only lookup. Never registers or dispatches anything, so it is safe to
// call from a test or a caller's own diagnostics without affecting replay.
export function getFaultRecord(ledger, runIdHash, trigger) {
  assertLedger(ledger);
  if (!id(runIdHash)) throw new TypeError("invalid_run");
  assertTrigger(trigger);
  return ledger.byKey.get(executionKey(runIdHash, trigger)) ?? null;
}

function pendingRecord(key, trigger, nowMs) {
  return {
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
    callIdHash: trigger.callIdHash,
    sessionIdHash: trigger.sessionIdHash,
    generation: trigger.generation,
    operationRef: trigger.operationRef,
    registeredAtMs: nowMs,
    dispatchedAtMs: null,
    settledAtMs: null,
    cleanupDeadlineMs: trigger.cleanupDeadlineMs,
    cleanup: "pending",
    outcome: null,
    error: null,
    lateResult: null,
    promise: null,
  };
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
    cleanup: "pending",
    outcome: null,
    error: null,
    promise: null,
  };
}

// An uncalled boundary cannot have an unknown boundary outcome. Whether a
// sweep runs before the queued dispatch or the dispatch itself sees the late
// clock, keep its registered key and attribute the failure to dispatch.
function expireUndispatched(record, nowMs) {
  if (record.status !== "pending" || record.dispatched) return false;
  record.status = "ineligible";
  record.ok = false;
  record.firstFailedStage = "dispatch";
  record.reason = "recovery_timeout";
  record.settledAtMs = nowMs;
  record.cleanup = nowMs < record.cleanupDeadlineMs ? "clean" : "timeout";
  return true;
}

// Shared by sweepFaultLedger (bulk) and awaitFaultSettlement (single record).
// A late boundary result cannot overwrite the original deadline verdict.
function markTimedOutIfPending(record, nowMs) {
  if (record.status !== "pending" || nowMs < record.cleanupDeadlineMs)
    return false;
  if (!record.dispatched) return expireUndispatched(record, nowMs);
  record.status = "unknown";
  record.ok = false;
  record.cleanup = "timeout";
  record.firstFailedStage ??= "boundary";
  record.reason ??= "cleanup_deadline_exceeded";
  return true;
}

function settleBoundary(record, now, outcome, rejected, error) {
  const settledAtMs = readClock(now);
  // Classification is based on settlement time, not on which microtask won
  // the race between the deadline signal and the boundary continuation.
  markTimedOutIfPending(record, settledAtMs);
  record.settledAtMs = settledAtMs;
  if (record.status === "unknown") {
    // Preserve the deadline verdict and the stage reached *at that time*.
    // The actual late result remains inspectable without granting success.
    record.lateResult = {
      status: rejected
        ? error instanceof FaultExecutionCancelled
          ? "cancelled"
          : "failed"
        : "succeeded",
      outcome,
      error,
      settledAtMs,
    };
    return record;
  }
  record.cleanup = "clean";
  if (rejected) {
    record.firstFailedStage ??= "boundary";
    record.error = error;
    record.status =
      error instanceof FaultExecutionCancelled ? "cancelled" : "failed";
    record.ok = false;
    record.reason = error?.message || "boundary_rejected";
  } else {
    record.status = "succeeded";
    record.ok = true;
    record.lastSuccessfulStage = "settled";
    record.outcome = outcome;
  }
  return record;
}

// Executes `trigger` against `boundaries[trigger.kind]` at most once for this
// ledger. `boundaries` maps each of the nine `FAULT_KINDS` to the caller's
// real fault-injection entry point for that kind; this function only routes
// and deduplicates, it never builds its own scheduler and never fabricates a
// fault observation. A trigger whose `status` is not `"triggered"` (that is
// `"waiting"` or `"timeout"` from `scheduleFaults`) is never dispatched.
//
// Concurrent or sequential replay of the same trigger (same run, call,
// session, generation, operation, kind and triggerId) always returns the
// same record and, through it, the same promise -- the boundary runs once.
// The returned record's `promise` always resolves (never rejects) to the
// record itself, so callers can uniformly `await` it without a try/catch
// just to read the outcome; the boundary's own rejection is captured in
// `record.error` instead of being rethrown.
export function executeFault(ledger, runIdHash, trigger, boundaries, now) {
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

  if (
    !id(trigger.callIdHash) ||
    !id(trigger.sessionIdHash) ||
    !nat(trigger.generation) ||
    !id(trigger.operationRef) ||
    !id(trigger.triggerId) ||
    !nat(trigger.triggeredAtMs) ||
    !nat(trigger.recoveryDeadlineMs) ||
    !nat(trigger.cleanupDeadlineMs)
  )
    throw new TypeError("invalid_trigger");
  if (nowMs < trigger.triggeredAtMs) throw new RangeError("clock_regression");

  const boundary = boundaries[trigger.kind];
  if (!fn(boundary)) throw new TypeError("missing_boundary");

  // Freeze the context this call will dispatch with before any microtask
  // runs. The caller's own `trigger` object may be mutated afterward (for
  // example reused for a later generation) -- the key and the boundary call
  // must both stay pinned to what was true at registration, not to
  // whatever the live object looks like by the time the dispatch continuation
  // actually runs.
  const snapshot = Object.freeze({
    ...trigger,
    handoff: trigger.handoff && Object.freeze({ ...trigger.handoff }),
  });
  const key = executionKey(runIdHash, snapshot);
  // Registered (and possibly still in flight) keys are always replayed as-is
  // -- including re-evaluating a prefix whose observations already landed
  // inside the deadline. Only a brand-new key is subject to the recovery
  // deadline gate below.
  const existing = ledger.byKey.get(key);
  if (existing) return existing;

  // Once `nowMs` reaches the recovery deadline, no fault this call could
  // still produce would ever be assessable as timely (assessRecovery itself
  // rejects a fault observed at or after this same deadline), so dispatching
  // a brand-new occurrence this late would only cause a real side effect for
  // no possible recoverable outcome.
  if (nowMs >= snapshot.recoveryDeadlineMs) {
    const record = ineligibleRecord(snapshot, "recovery_timeout");
    record.promise = Promise.resolve(record);
    return record;
  }

  const record = pendingRecord(key, snapshot, nowMs);
  // Assessment must use the exact context sent to the boundary, not a later
  // schedule result (or a caller-mutated object). Keep this pin immutable even
  // though the observable record's status/cleanup fields evolve over time.
  Object.defineProperty(record, "triggerSnapshot", { value: snapshot });
  ledger.byKey.set(key, record);

  record.promise = Promise.resolve().then(() => {
    // A cancelFault call that landed in the gap between registration and
    // this microtask already turned the record into a tombstone; honor it
    // and never call the boundary.
    if (record.status !== "pending") return record;
    const dispatchAtMs = readClock(now);
    if (dispatchAtMs >= snapshot.recoveryDeadlineMs) {
      expireUndispatched(record, dispatchAtMs);
      return record;
    }
    record.dispatched = true;
    record.dispatchedAtMs = dispatchAtMs;
    record.lastSuccessfulStage = "dispatched";
    // Capture synchronous return (or throw) at the actual call time. Promise
    // and thenable results instead settle when their continuation runs.
    let result;
    try {
      result = boundary(snapshot);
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
            settleBoundary(record, now, outcome, false, null);
          const onRejected = (error) =>
            settleBoundary(record, now, null, true, error);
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
      return settleBoundary(record, now, null, true, error);
    }
    return settleBoundary(record, now, result, false, null);
  });

  return record;
}

// Use the official recovery assessment, but never credit an observation that
// predates this occurrence's first *actual* boundary call. Scheduling and
// settling (or replaying) are not evidence that a fault was injected then.
// A failed execution is returned as-is; only a succeeded execution is eligible
// for assessment, and the official evaluator still checks all other proofs.
export function assessExecutedRecovery(
  record,
  trigger,
  observed,
  nowMs,
  readback,
) {
  if (record.status !== "succeeded" || record.firstFailedStage) return record;
  const snapshot = record.triggerSnapshot;
  if (!snapshot) throw new TypeError("invalid_record");
  const assessment = assessRecovery(snapshot, observed, nowMs, readback);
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
  return assessment;
}

// Cancels one specific, still-unsettled occurrence before its boundary call
// is known to have happened (for example the call hung up while a fault was
// still only "triggered" in the caller's view). Cancellation is scoped to
// this exact triggerId: a later, different triggerId for the same call and
// kind is a different occurrence and is unaffected.
//
// Two distinct "too late" cases are both refused the same way: a key that
// was never registered gets a fresh tombstone; a key that is registered but
// genuinely not yet dispatched (the boundary call has not actually started)
// is flipped to cancelled in place, which the queued dispatch continuation
// in executeFault honors and skips. Once the boundary has truly been
// dispatched (in flight or already settled), there is no "resend" here, so
// the existing record is returned unchanged rather than overwritten.
export function cancelFault(ledger, runIdHash, trigger, nowMs, reason) {
  assertLedger(ledger);
  if (!id(runIdHash)) throw new TypeError("invalid_run");
  assertTrigger(trigger);
  if (!nat(nowMs)) throw new TypeError("invalid_now");
  if (trigger.status !== "triggered") throw new TypeError("invalid_trigger");
  if (
    !id(trigger.callIdHash) ||
    !id(trigger.sessionIdHash) ||
    !nat(trigger.generation) ||
    !id(trigger.operationRef) ||
    !id(trigger.triggerId) ||
    !nat(trigger.cleanupDeadlineMs)
  )
    throw new TypeError("invalid_trigger");

  const key = executionKey(runIdHash, trigger);
  const existing = ledger.byKey.get(key);
  if (existing) {
    if (existing.status === "pending" && existing.dispatched === false) {
      existing.status = "cancelled";
      existing.ok = false;
      existing.reason = reason ?? "cancelled_before_dispatch";
      existing.settledAtMs = nowMs;
      existing.cleanup =
        nowMs < existing.cleanupDeadlineMs ? "clean" : "timeout";
    }
    return existing;
  }

  const record = {
    key,
    status: "cancelled",
    ok: false,
    dispatched: false,
    lastSuccessfulStage: null,
    firstFailedStage: null,
    reason: reason ?? "cancelled_before_dispatch",
    kind: trigger.kind,
    triggerId: trigger.triggerId,
    callIdHash: trigger.callIdHash,
    sessionIdHash: trigger.sessionIdHash,
    generation: trigger.generation,
    operationRef: trigger.operationRef,
    registeredAtMs: nowMs,
    dispatchedAtMs: null,
    settledAtMs: nowMs,
    cleanupDeadlineMs: trigger.cleanupDeadlineMs,
    cleanup: nowMs < trigger.cleanupDeadlineMs ? "clean" : "timeout",
    outcome: null,
    error: null,
    lateResult: null,
    promise: null,
  };
  record.promise = Promise.resolve(record);
  ledger.byKey.set(key, record);
  return record;
}

// A formal, bounded alternative to `await record.promise` when the caller
// cannot risk waiting on a boundary call that never settles: `deadlineSignal`
// is a promise the caller resolves (with their own current ms reading) once
// their own monotonic clock reaches whatever deadline they choose to race
// against (typically `record.cleanupDeadlineMs`). This module still owns no
// timer -- the caller's clock is what actually advances and resolves it.
// Whichever side wins, the same `record` object is returned; if the deadline
// wins while still pending it is marked exactly as sweepFaultLedger would,
// and a later real settlement still updates the same object in place.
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

// Bounded cleanup sweep. For every settled record it fixes `cleanup` to
// `"clean"` or `"timeout"` depending on whether settlement happened before
// `cleanupDeadlineMs`. For a record still `"pending"` once `nowMs` reaches
// its `cleanupDeadlineMs`, the outcome is not known -- the boundary call may
// still complete later and could still succeed or fail -- so the record
// moves to `"unknown"` rather than being guessed at or discarded; a late
// boundary result is retained separately as `lateResult` without overwriting
// the timeout verdict or its last successful stage.
//
// No entry is ever removed from the ledger: forgetting a key would let a
// later replay of the exact same trigger dispatch the boundary again, which
// is the one thing this module must never do. "Bounded" here means each
// record's cleanup status is settled within its own `cleanupDeadlineMs`
// window, not that the ledger's size is capped.
export function sweepFaultLedger(ledger, nowMs) {
  assertLedger(ledger);
  if (!nat(nowMs)) throw new TypeError("invalid_now");
  const report = { clean: [], timedOut: [], unknown: [], pending: [] };
  for (const record of ledger.byKey.values()) {
    if (record.status === "pending") {
      if (markTimedOutIfPending(record, nowMs)) {
        (record.status === "unknown" ? report.unknown : report.timedOut).push(
          record.key,
        );
      } else {
        report.pending.push(record.key);
      }
      continue;
    }
    if (record.cleanup === "pending")
      record.cleanup =
        record.settledAtMs !== null &&
        record.settledAtMs < record.cleanupDeadlineMs
          ? "clean"
          : "timeout";
    (record.cleanup === "timeout" ? report.timedOut : report.clean).push(
      record.key,
    );
  }
  return report;
}
