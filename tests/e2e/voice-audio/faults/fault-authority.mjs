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
    hashes.every((key) => digest(source?.[key])) &&
    refs.every((key) => id(source[key])) &&
    versions.every((key) => positive(source[key]))
  );
}

export function authorityFields(source) {
  return Object.fromEntries(fields.map((key) => [key, source[key]]));
}

export function sameAuthority(source, row) {
  return (
    validAuthority(source) && fields.every((key) => row?.[key] === source[key])
  );
}

function successful(row) {
  return (
    Number.isInteger(row.statusCode) &&
    row.statusCode >= 200 &&
    row.statusCode < 300 &&
    !row.errorCode
  );
}

// Per-call trace in observation order. Do not search for a good subsequence:
// a second dispatch, even under another generation or name, is a conflict.
// Rejections are session history, including IDs rejected before this call.
export function authorizedToolEvent(plan, event) {
  if (!sameAuthority(plan, event) || !Array.isArray(event.toolEvents))
    return false;
  const pending = event.replyPending === true;
  if (pending && event.type !== "receipt_committed") return false;
  const stages = ["arguments_complete", "tool_dispatched", "tool_execution"];
  if (!pending) stages.push("tool_result_sent");
  let next = 0;
  let sequence = 0;
  for (const row of event.toolEvents) {
    if (row?.type === "provider_schema_rejected") {
      if (
        row.sessionIdHash !== plan.sessionIdHash ||
        !positive(row.generation) ||
        !digest(row.toolCallIdHash) ||
        row.toolCallIdHash === plan.toolCallIdHash
      )
        return false;
      continue;
    }
    if (!sameAuthority(plan, row)) return false;
    if (row.type === "argument_delta") {
      if (next !== 0) return false;
    } else {
      if (
        sequence === 0 ||
        next >= stages.length ||
        row.type !== stages[next++] ||
        row.toolName !== "respond_to_confirmation"
      )
        return false;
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
  const seen = new Set([
    trigger.toolCallIdHash,
    ...trigger.rejectedToolCallIds,
  ]);
  const restored = trigger.kind === "provider_disconnect";
  let reconciled = false;
  let last = restored ? recovery.snapshot.atMs : fault.atMs;
  for (const row of recovery.dispatches) {
    if (
      !sameConnection(recovery, row) ||
      !between(row.atMs, last, recovery.atMs) ||
      !digest(row.toolCallIdHash) ||
      seen.has(row.toolCallIdHash) ||
      !id(row.toolName) ||
      !transaction.every((key) => id(row[key]))
    )
      return false;
    seen.add(row.toolCallIdHash);
    last = row.atMs;
    // Other tasks can legitimately complete on the same call. Partial
    // overlap is evidence of a splice, not a reason to ignore the row.
    if (!transaction.some((key) => row[key] === trigger[key])) continue;
    if (!sameTransaction(trigger, row)) return false;
    if (["get_booking", "list_bookings"].includes(row.toolName)) continue;
    if (
      row.toolName !== "get_operation_status" ||
      !id(row.executionRef) ||
      row.correlationRef !== row.executionRef ||
      !successful(row) ||
      row.outcome !== "ok" ||
      row.effect !== "create_booking" ||
      row.status !== "succeeded" ||
      row.resourceRef !== booking.orderId
    )
      return false;
    reconciled = true;
  }
  return reconciled || !(restored || trigger.kind === "api_timeout");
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
        recovery.reconnectedAtMs ?? recovery.atMs,
      ) ||
      lostReply.outcome !== "lost"
    )
      return false;
  } else if (lostReply != null) return false;
  return reconciledDispatches(trigger, fault, recovery, booking);
}
