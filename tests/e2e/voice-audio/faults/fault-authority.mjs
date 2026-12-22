import { isDeepStrictEqual } from "node:util";

// The caller supplies normalized observations from the scenario, the private
// provider trace and the independent API observer. Wire and API turn hashes
// use different domains. Pin both to their own source, never to each other.
const digest = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const id = (value) => typeof value === "string" && value.trim().length > 0;
const positive = (value) => Number.isSafeInteger(value) && value > 0;

const hashes = [
  "callIdHash",
  "sessionIdHash",
  "connectionIdHash",
  "providerTurnIdHash",
  "apiTurnIdHash",
  "itemIdHash",
  "toolCallIdHash",
  "playbackIdHash",
];
const refs = [
  "turnId",
  "taskRef",
  "operationRef",
  "receiptId",
  "confirmationId",
];
const versions = ["generation", "proposalVersion", "playbackGeneration"];
const fields = [...hashes, ...refs, ...versions];

export function validAuthority(source) {
  return (
    source != null &&
    fields.every((key) => Object.hasOwn(source, key)) &&
    hashes.every((key) => digest(source[key])) &&
    refs.every((key) => id(source[key])) &&
    versions.every((key) => positive(source[key]))
  );
}

export function authorityFields(source) {
  return Object.fromEntries(
    fields
      .filter((key) => Object.hasOwn(source, key))
      .map((key) => [key, source[key]]),
  );
}

export function sameAuthority(source, row) {
  return (
    validAuthority(source) &&
    row != null &&
    fields.every((key) => Object.hasOwn(row, key) && row[key] === source[key])
  );
}

function successful(row) {
  return (
    Number.isInteger(row.statusCode) &&
    row.statusCode >= 200 &&
    row.statusCode < 300 &&
    row.errorCode == null
  );
}

export function authorizedToolEvent(plan, event) {
  return (
    sameAuthority(plan, event) &&
    isToolEvent(event.type) &&
    authorizedToolTrace(plan, event)
  );
}

// A replay may differ only in its outer generation. Validate that generation
// with the rest of the envelope, then bind every trace row to the original plan.
function consistentToolReplay(plan, event) {
  return (
    validAuthority(event) &&
    fields.every((key) => key === "generation" || event[key] === plan[key]) &&
    authorizedToolTrace(plan, event)
  );
}

// Per-call trace in observation order. Do not search for a good subsequence:
// a second dispatch, even under another generation or name, is a conflict.
function authorizedToolTrace(plan, event) {
  if (
    (event.replyPending !== undefined &&
      typeof event.replyPending !== "boolean") ||
    !Array.isArray(event.toolEvents)
  )
    return false;
  const pending = event.replyPending === true;
  if (pending && event.type !== "receipt_committed") return false;
  const stages = ["arguments_complete", "tool_dispatched", "tool_execution"];
  if (!pending) stages.push("tool_result_sent");
  let next = 0;
  let sequence = 0;
  for (const row of event.toolEvents) {
    if (!sameAuthority(plan, row)) return false;
    if (row.type === "argument_delta") {
      if (
        next !== 0 ||
        (row.toolName !== undefined &&
          row.toolName !== "respond_to_confirmation")
      )
        return false;
    } else {
      if (
        sequence === 0 ||
        next >= stages.length ||
        row.type !== stages[next] ||
        row.toolName !== "respond_to_confirmation"
      )
        return false;
      next++;
    }
    if (row.type === "tool_execution") {
      if (
        !successful(row) ||
        !["ok", "accepted", "succeeded", "completed"].includes(row.outcome)
      )
        return false;
    } else if (row.type !== "tool_dispatched") {
      if (!positive(row.sequence) || row.sequence <= sequence) return false;
      sequence = row.sequence;
    }
  }
  return next === stages.length;
}

export function isToolEvent(type) {
  return type === "operation_accepted" || type === "receipt_committed";
}

// C07 rejections are independent session observations. Check the entire
// visible prefix, not just the first event eligible for a given fault.
export function toolHistory(plan, events, nowMs) {
  const rejected = new Set();
  let trace;
  for (const event of events) {
    if (event.atMs > nowMs) continue;
    if (event.type === "provider_schema_rejected") {
      if (event.sessionIdHash !== plan.sessionIdHash) continue;
      if (!digest(event.toolCallIdHash) || !positive(event.generation))
        return null;
      rejected.add(event.toolCallIdHash);
    } else if (isToolEvent(event.type)) {
      if (
        event.callIdHash !== plan.callIdHash ||
        event.sessionIdHash !== plan.sessionIdHash
      )
        continue;
      if (
        event.operationRef !== plan.operationRef &&
        event.toolCallIdHash !== plan.toolCallIdHash
      )
        continue;
      const consistent =
        event.generation === plan.generation
          ? authorizedToolEvent(plan, event)
          : consistentToolReplay(plan, event);
      if (!consistent || (trace && !isDeepStrictEqual(trace, event.toolEvents)))
        return null;
      trace = event.toolEvents;
    } else if (
      [
        "tool_dispatched",
        "tool_execution",
        "api_response_received",
        "tool_result_sent",
      ].includes(event.type) &&
      event.toolCallIdHash === plan.toolCallIdHash
    ) {
      // Check for a second dispatch or output before filtering generation.
      // The single observed chain must already be inside the bound trace.
      return null;
    }
  }
  return rejected.has(plan.toolCallIdHash)
    ? null
    : Object.freeze([...rejected]);
}

const sameConnection = (source, row) =>
  row?.callIdHash === source.callIdHash &&
  row.sessionIdHash === source.sessionIdHash &&
  row.connectionIdHash === source.connectionIdHash &&
  row.generation === source.generation;

const transaction = ["taskRef", "operationRef", "receiptId"];
const sameTransaction = (source, row) =>
  transaction.every((key) => row[key] === source[key]);

const between = (time, start, end) =>
  Number.isSafeInteger(time) && time >= start && time <= end;

// NativeProviderRecovery.run may skip a generation on failed socket setup.
// restore reads the existing operation on a *new* connection. It does not
// replay the original provider turn or re-arm its confirmation.
function restoredSession(trigger, fault, recovery, booking) {
  const { reconnectedAtMs, snapshot, staleConfirmation } = recovery;
  return (
    digest(recovery.connectionIdHash) &&
    recovery.connectionIdHash !== trigger.connectionIdHash &&
    positive(recovery.generation) &&
    recovery.generation > trigger.generation &&
    recovery.callIdHash === trigger.callIdHash &&
    recovery.sessionIdHash === trigger.sessionIdHash &&
    sameTransaction(trigger, recovery) &&
    between(reconnectedAtMs, fault.atMs + 1, recovery.atMs) &&
    sameConnection(recovery, snapshot) &&
    sameTransaction(trigger, snapshot) &&
    between(snapshot.atMs, reconnectedAtMs, recovery.atMs) &&
    snapshot.orderId === booking.orderId &&
    snapshot.confirmationArmed === false &&
    sameAuthority(trigger, staleConfirmation) &&
    between(staleConfirmation.atMs, reconnectedAtMs, recovery.atMs) &&
    staleConfirmation.outcome === "rejected" &&
    staleConfirmation.reason === "stale_generation"
  );
}

// The API observation covers *all* dispatches after the original write,
// including attempts that never produced another durable commit. A new call
// ID alone cannot distinguish a retry from a read of the old receipt.
function reconciledDispatches(trigger, fault, recovery, booking) {
  if (!Array.isArray(recovery.dispatches)) return false;
  const seenTools = new Set([
    trigger.toolCallIdHash,
    ...trigger.rejectedToolCallIds,
  ]);
  const statusExecutions = new Set();
  const creationReceipts = new Map([[booking.orderId, booking.receiptId]]);
  const restored = trigger.kind === "provider_disconnect";
  let reconciled = false;
  let last = restored ? recovery.snapshot.atMs : fault.atMs;
  for (const row of recovery.dispatches) {
    if (
      !sameConnection(recovery, row) ||
      !between(row.atMs, last, recovery.atMs) ||
      !digest(row.toolCallIdHash) ||
      seenTools.has(row.toolCallIdHash) ||
      !id(row.toolName) ||
      !transaction.every((key) => id(row[key]))
    )
      return false;
    seenTools.add(row.toolCallIdHash);
    last = row.atMs;
    // Native status reads each get a fresh execution on this connection,
    // including reads for other tasks. Check the normalized opaque ref and
    // its reply before filtering by transaction so either splice order fails.
    const statusRead = row.toolName === "get_operation_status";
    if (statusRead) {
      const { executionRef } = row;
      if (
        !id(executionRef) ||
        executionRef.trim() !== executionRef ||
        executionRef.length > 160 ||
        row.correlationRef !== executionRef ||
        statusExecutions.has(executionRef)
      )
        return false;
      statusExecutions.add(executionRef);
    }
    // A fresh status execution can read the same durable command again.
    // Check every successful creation against its order before isolating
    // tasks, even when none of the transaction identifiers overlap.
    const createdOrder =
      statusRead &&
      successful(row) &&
      row.outcome === "ok" &&
      row.effect === "create_booking" &&
      row.status === "succeeded" &&
      id(row.resourceRef);
    if (createdOrder) {
      const receipt = creationReceipts.get(row.resourceRef);
      if (receipt !== undefined && receipt !== row.receiptId) return false;
      creationReceipts.set(row.resourceRef, row.receiptId);
    }
    // Other tasks can legitimately complete on the same call. Partial
    // overlap is evidence of a splice, not a reason to ignore the row.
    if (!transaction.some((key) => row[key] === trigger[key])) continue;
    if (!sameTransaction(trigger, row)) return false;
    if (["get_booking", "list_bookings"].includes(row.toolName)) continue;
    if (!createdOrder || row.resourceRef !== booking.orderId) return false;
    reconciled = true;
  }
  return (
    !(restored || trigger.kind === "api_timeout") ||
    (reconciled && recovery.lookup === "get_operation_status")
  );
}

export function authorizedRecovery(trigger, fault, recovery, booking) {
  if (trigger.kind === "provider_disconnect") {
    if (!restoredSession(trigger, fault, recovery, booking)) return false;
  } else if (!sameAuthority(trigger, recovery)) return false;
  const { lostReply } = recovery;
  if (trigger.replyPending) {
    if (
      !sameAuthority(trigger, lostReply) ||
      !between(
        lostReply.atMs,
        fault.atMs,
        trigger.kind === "provider_disconnect"
          ? recovery.reconnectedAtMs
          : recovery.atMs,
      ) ||
      lostReply.outcome !== "lost"
    )
      return false;
  } else if (lostReply != null) return false;
  return reconciledDispatches(trigger, fault, recovery, booking);
}
