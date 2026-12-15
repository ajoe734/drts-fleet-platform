import { FAULT_KINDS } from "./fault-policy.mjs";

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

// Isolates execution state by run, call, session, generation, operation,
// fault kind and the concrete triggering event. Two different calls (or two
// different generations of the same call) never share a key, so executing
// one can never block or leak into the other.
function executionKey(runIdHash, trigger) {
  return [
    runIdHash,
    trigger.callIdHash,
    trigger.sessionIdHash,
    trigger.generation,
    trigger.operationRef,
    trigger.kind,
    trigger.triggerId,
  ].join("\u0000");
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
    dispatched: true,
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
    settledAtMs: null,
    cleanupDeadlineMs: trigger.cleanupDeadlineMs,
    cleanup: "pending",
    outcome: null,
    error: null,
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
    settledAtMs: null,
    cleanupDeadlineMs: null,
    cleanup: "pending",
    outcome: null,
    error: null,
    promise: null,
  };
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
export function executeFault(ledger, runIdHash, trigger, boundaries, nowMs) {
  assertLedger(ledger);
  if (!id(runIdHash)) throw new TypeError("invalid_run");
  assertTrigger(trigger);
  if (!boundaries || typeof boundaries !== "object")
    throw new TypeError("invalid_boundaries");
  if (!nat(nowMs)) throw new TypeError("invalid_now");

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
    !nat(trigger.cleanupDeadlineMs)
  )
    throw new TypeError("invalid_trigger");
  if (nowMs < trigger.triggeredAtMs) throw new RangeError("clock_regression");

  const boundary = boundaries[trigger.kind];
  if (!fn(boundary)) throw new TypeError("missing_boundary");

  const key = executionKey(runIdHash, trigger);
  const existing = ledger.byKey.get(key);
  // The entry (and its in-flight promise, if any) is registered below before
  // the boundary is ever called. A replayed or racing caller that reaches
  // this line afterward always finds it here and attaches to it instead of
  // calling the boundary again -- including while the first call is still
  // pending, which is the exact double-dispatch this module exists to stop.
  if (existing) return existing;

  const record = pendingRecord(key, trigger, nowMs);
  ledger.byKey.set(key, record);

  record.promise = Promise.resolve()
    .then(() => {
      record.lastSuccessfulStage = "dispatched";
      return boundary(trigger);
    })
    .then((outcome) => {
      record.status = "succeeded";
      record.ok = true;
      record.lastSuccessfulStage = "settled";
      record.outcome = outcome;
      record.settledAtMs = nowMs;
      return record;
    })
    .catch((error) => {
      record.firstFailedStage =
        record.lastSuccessfulStage === "registered" ? "dispatch" : "boundary";
      record.settledAtMs = nowMs;
      record.error = error;
      if (error instanceof FaultExecutionCancelled) {
        record.status = "cancelled";
        record.ok = false;
        record.reason = error.message;
      } else {
        record.status = "failed";
        record.ok = false;
        record.reason = error?.message ?? "boundary_rejected";
      }
      return record;
    });

  return record;
}

// Cancels one specific, still-unsettled occurrence before its boundary call
// is known to have happened (for example the call hung up while a fault was
// still only "triggered" in the caller's view). Cancellation is scoped to
// this exact triggerId: a later, different triggerId for the same call and
// kind is a different occurrence and is unaffected.
//
// If the boundary has already been dispatched for this key, cancellation
// cannot retract it -- there is no "resend" here, so the existing record (be
// it pending, succeeded, failed or already cancelled) is returned unchanged
// rather than overwritten.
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
  if (existing) return existing;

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
    settledAtMs: nowMs,
    cleanupDeadlineMs: trigger.cleanupDeadlineMs,
    cleanup: "clean",
    outcome: null,
    error: null,
    promise: null,
  };
  record.promise = Promise.resolve(record);
  ledger.byKey.set(key, record);
  return record;
}

// Bounded cleanup sweep. For every settled record it fixes `cleanup` to
// `"clean"` or `"timeout"` depending on whether settlement happened before
// `cleanupDeadlineMs`. For a record still `"pending"` once `nowMs` reaches
// its `cleanupDeadlineMs`, the outcome is not known -- the boundary call may
// still complete later and could still succeed or fail -- so the record
// moves to `"unknown"` rather than being guessed at or discarded; if the
// boundary later does settle, the promise handlers above still update
// `status`/`ok`/`outcome` on the same record object, so `unknown` is only
// ever this sweep's snapshot, not a final verdict.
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
      if (nowMs >= record.cleanupDeadlineMs) {
        record.status = "unknown";
        record.cleanup = "timeout";
        report.unknown.push(record.key);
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
