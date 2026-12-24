import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assessRecovery, scheduledSnapshot } from "./fault-policy.mjs";

const nat = (value) => Number.isSafeInteger(value) && value >= 0;
const id = (value) => typeof value === "string" && value.trim().length > 0;
const validCommitTime = (value, decidedAtMs, nowMs) =>
  value === undefined || (nat(value) && decidedAtMs <= value && value <= nowMs);

// Bind the three operations to one authority for the whole ledger. No
// default process-local map: losing the ledger must never release a claim.
export function bindFaultStore(store, readback) {
  for (const method of ["read", "claim", "finish"]) {
    if (typeof store?.[method] !== "function")
      throw new TypeError("invalid_fault_store");
  }
  return Object.freeze({
    read: store.read.bind(store),
    claim: store.claim.bind(store),
    finish: store.finish.bind(store),
    now: typeof store.now === "function" ? store.now.bind(store) : undefined,
    readback,
  });
}

// The UUID correlates one attempt with the independent observation. It is
// never a lease that can be reacquired. Only the atomic insert winner may
// dispatch, even when a subsequent read finds no result for this claim.
export function newClaim(key, trigger, atMs, action) {
  return Object.freeze({
    key,
    claimId: randomUUID(),
    trigger,
    atMs,
    action,
  });
}

// Only a stop may carry the store's write time on the claim itself.
// A dispatch grant must still match the exact proposed row.
export function matchesFaultClaim(row, claim, nowMs) {
  if (claim.action === "dispatch" || row?.committedAtMs === undefined)
    return isDeepStrictEqual(row, claim);
  const { committedAtMs, ...stored } = row;
  return (
    validCommitTime(committedAtMs, claim.atMs, nowMs) &&
    isDeepStrictEqual(stored, claim)
  );
}

export function pendingReconciliation(reason, nowMs, trigger) {
  return {
    status: "unknown",
    ok: false,
    reason,
    firstFailedStage: "reconciliation",
    cleanup: nowMs >= trigger.cleanupDeadlineMs ? "timeout" : "pending",
  };
}

function dispatchedAt(dispatchedAtMs) {
  return {
    dispatched: true,
    dispatchedAtMs,
    lastSuccessfulStage: "dispatched",
  };
}

function stopped(status, atMs, trigger, committedAtMs, dispatchedAtMs = null) {
  const dispatched = dispatchedAtMs !== null;
  return {
    status,
    ok: false,
    reason: status === "ineligible" ? "recovery_timeout" : status,
    firstFailedStage: dispatched
      ? "boundary"
      : status === "ineligible"
        ? "dispatch"
        : null,
    lastSuccessfulStage: dispatched ? "dispatched" : "registered",
    dispatched,
    dispatchedAtMs,
    settledAtMs: atMs,
    cleanup: committedAtMs < trigger.cleanupDeadlineMs ? "clean" : "timeout",
  };
}

// The store joins the original claim to a separately observed boundary
// receipt. A local completion, even "succeeded", cannot attest recovery.
// Never pass a deserialized schedule to assessRecovery as a trusted trigger.
export function reconcileFault(row, expected, nowMs, readback) {
  const { key, trigger, claimId, dispatchedAtMs } = expected;
  let dispatch;
  const unknown = (reason) => ({
    ...pendingReconciliation(reason, nowMs, trigger),
    ...dispatch,
  });
  // The decision can precede the write by an arbitrary amount. A consistent
  // read is an upper bound on commit time if the store has no timestamp.
  const stop = (status, atMs, committedAtMs, sent = null) => {
    if (!validCommitTime(committedAtMs, atMs, nowMs))
      return unknown("commit_time_mismatch");
    const result = stopped(status, atMs, trigger, committedAtMs ?? nowMs, sent);
    // A standalone cancellation may know only when it was requested.
    if (
      expected.unclocked &&
      committedAtMs === undefined &&
      nowMs < trigger.cleanupDeadlineMs
    )
      result.cleanup = "pending";
    return result;
  };
  if (
    !scheduledSnapshot(trigger) ||
    !id(row?.claimId) ||
    !nat(row.atMs) ||
    row.atMs < trigger.triggeredAtMs ||
    row.atMs > nowMs
  )
    return unknown("claim_mismatch");

  // Only completion and receipt can be joined after the insert. Check the
  // remaining fields exactly as on first acquisition, including the rule
  // that committedAtMs belongs only to stop claims.
  const { completion, receipt, ...stored } = row;
  const claim = {
    key,
    claimId: claimId ?? row.claimId,
    trigger,
    atMs: row.atMs,
    action: row.action,
  };
  if (!matchesFaultClaim(stored, claim, nowMs))
    return unknown("claim_mismatch");

  if (row.action === "cancelled" || row.action === "ineligible") {
    if (
      dispatchedAtMs != null ||
      receipt != null ||
      completion != null ||
      (row.action === "ineligible" && row.atMs < trigger.recoveryDeadlineMs)
    )
      return unknown("claim_mismatch");
    return stop(row.action, row.atMs, row.committedAtMs);
  }
  if (row.action !== "dispatch" || row.atMs >= trigger.recoveryDeadlineMs)
    return unknown("claim_mismatch");

  let conflictingStop = false;
  const validDispatch = (atMs) =>
    nat(atMs) &&
    row.atMs <= atMs &&
    atMs < trigger.recoveryDeadlineMs &&
    (dispatchedAtMs == null || dispatchedAtMs === atMs);
  if (completion != null) {
    const { status, dispatchedAtMs: sent, settledAtMs: end } = completion;
    if (
      completion.claimId !== row.claimId ||
      !nat(end) ||
      end < row.atMs ||
      end > nowMs ||
      (sent === null && dispatchedAtMs != null) ||
      (sent !== null && (!validDispatch(sent) || end < sent))
    )
      return unknown("completion_mismatch");
    if (
      status === "cancelled" ||
      (status === "failed" && sent !== null) ||
      (status === "ineligible" &&
        sent === null &&
        end >= trigger.recoveryDeadlineMs)
    ) {
      if (receipt == null)
        return stop(status, end, completion.committedAtMs, sent);
      // A stop and an independent recovery receipt cannot both be the
      // outcome. Still verify the receipt before retaining its dispatch time.
      conflictingStop = true;
    } else {
      if (!["succeeded", "unknown"].includes(status) || sent === null)
        return unknown("completion_mismatch");
      if (!validCommitTime(completion.committedAtMs, end, nowMs))
        return unknown("commit_time_mismatch");
      dispatch = dispatchedAt(sent);
      if (end >= trigger.cleanupDeadlineMs)
        return unknown("cleanup_deadline_exceeded");
      if (completion.committedAtMs >= trigger.cleanupDeadlineMs)
        return unknown("completion_timeout");
    }
  }

  if (receipt == null) return unknown("receipt_pending");
  const { observed, booking, dispatchedAtMs: sent, settledAtMs: end } = receipt;
  if (
    receipt.status !== "succeeded" ||
    receipt.key !== key ||
    receipt.claimId !== row.claimId ||
    !isDeepStrictEqual(receipt.trigger, trigger) ||
    !validDispatch(sent) ||
    !nat(end) ||
    end < sent ||
    end > nowMs ||
    end >= trigger.cleanupDeadlineMs ||
    (completion?.dispatchedAtMs != null &&
      completion.dispatchedAtMs !== sent) ||
    (completion?.status === "succeeded" && completion.settledAtMs !== end) ||
    !booking ||
    !isDeepStrictEqual(booking, observed?.before?.booking) ||
    !nat(observed?.fault?.atMs) ||
    observed.fault.atMs < sent
  )
    return unknown("receipt_mismatch");
  const assessment = assessRecovery(trigger, observed, nowMs, readback, {
    dispatchedAtMs: sent,
  });
  if (!assessment.ok) return unknown(assessment.reason);
  if (conflictingStop)
    return { ...unknown("completion_mismatch"), ...dispatchedAt(sent) };
  return {
    status: "succeeded",
    ok: true,
    reason: null,
    firstFailedStage: null,
    lastSuccessfulStage: "settled",
    dispatched: true,
    dispatchedAtMs: sent,
    settledAtMs: end,
    cleanup: "clean",
    outcome: assessment,
  };
}

// Offline fixture only. Share one instance across fresh ledgers. Clone rows
// so no live references cross the simulated restart. COMPOSE supplies the
// transactional adapter shared by all workers.
export function createOfflineFaultStore(now) {
  const rows = new Map();
  // Sample the shared clock here, after any adapter delay, never when the
  // caller constructs the decision. Without a clock, omit the evidence.
  const stamp = (value) => {
    const copy = structuredClone(value);
    if (now) copy.committedAtMs = now();
    return copy;
  };
  return {
    rows,
    now,
    claim(row) {
      if (rows.has(row.key)) return false;
      rows.set(
        row.key,
        row.action === "dispatch" ? structuredClone(row) : stamp(row),
      );
      return true;
    },
    finish(key, completion) {
      const row = rows.get(key);
      if (!row || row.claimId !== completion.claimId || row.completion)
        return false;
      row.completion = stamp(completion);
      return true;
    },
    read(key) {
      return structuredClone(rows.get(key) ?? null);
    },
  };
}
