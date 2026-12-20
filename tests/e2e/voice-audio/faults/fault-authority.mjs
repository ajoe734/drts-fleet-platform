// The caller supplies normalized observations from the scenario, the private
// provider trace and the independent API observer. Wire and API turn hashes
// use different domains. Pin both to their own source, never to each other.
const digest = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const id = (value) => typeof value === "string" && value.trim().length > 0;
const positive = (value) => Number.isSafeInteger(value) && value > 0;

const hashes = [
  "callIdHash", "sessionIdHash", "connectionIdHash", "providerTurnIdHash",
  "apiTurnIdHash", "itemIdHash", "toolCallIdHash",
];
const refs = ["turnId", "taskRef", "operationRef", "receiptId", "confirmationId"];
const versions = ["generation", "proposalVersion", "playbackGeneration"];
const fields = [...hashes, ...refs, ...versions];

export function validAuthority(source) {
  return hashes.every((key) => digest(source?.[key])) &&
    refs.every((key) => id(source[key])) &&
    versions.every((key) => positive(source[key]));
}

export function authorityFields(source) {
  return Object.fromEntries(fields.map((key) => [key, source[key]]));
}

export function sameAuthority(source, row) {
  return validAuthority(source) && fields.every((key) => row?.[key] === source[key]);
}

function successful(row) {
  return Number.isInteger(row.statusCode) && row.statusCode >= 200 &&
    row.statusCode < 300 && !row.errorCode;
}

// Per-call trace in observation order. Do not search for a good subsequence:
// a second dispatch, even under another generation or name, is a conflict.
// Rejections are session history, including IDs rejected before this call.
export function authorizedToolEvent(plan, event) {
  if (!sameAuthority(plan, event) || !Array.isArray(event.toolEvents)) return false;
  const pending = event.replyPending === true;
  if (pending && event.type !== "receipt_committed") return false;
  const stages = ["arguments_complete", "tool_dispatched", "tool_execution"];
  if (!pending) stages.push("tool_result_sent");
  let next = 0;
  let sequence = 0;
  for (const row of event.toolEvents) {
    if (row?.type === "provider_schema_rejected") {
      if (row.sessionIdHash !== plan.sessionIdHash || !positive(row.generation) ||
          !digest(row.toolCallIdHash) || row.toolCallIdHash === plan.toolCallIdHash)
        return false;
      continue;
    }
    if (!sameAuthority(plan, row)) return false;
    if (row.type === "argument_delta") {
      if (next !== 0) return false;
    } else {
      if (sequence === 0 || next >= stages.length || row.type !== stages[next++] ||
          row.toolName !== "respond_to_confirmation") return false;
    }
    if (row.type === "tool_execution") {
      if (!successful(row) || !["ok", "accepted", "succeeded", "completed"].includes(row.outcome))
        return false;
    } else if (row.type !== "tool_dispatched") {
      if (!positive(row.sequence) || row.sequence <= sequence) return false;
      sequence = row.sequence;
    }
  }
  return next === stages.length;
}
