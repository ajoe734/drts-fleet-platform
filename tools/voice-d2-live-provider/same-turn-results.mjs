const SLOW = "get_booking";
const FAST = "search_service_knowledge";
const DIGEST = /^[0-9a-f]{64}$/;
const hasDigest = (value) =>
  typeof value === "string" && value.length === 64 && DIGEST.test(value);
const hasIdentity = (row) =>
  hasDigest(row.provider_turn_sha256) && hasDigest(row.call_id_sha256);

// The provider observer must supply the original name and call ID, together
// with a session-bound provider-turn digest. A socket/correlation digest is
// not a provider call ID. The proxy records completions after boundary delays.
export function evaluateSameTurnResults(caseEvents, apiObservations) {
  function verdict(status, reason, subchecks = []) {
    return {
      status,
      reason,
      subchecks,
      evidence_refs: status === "not_run" ? [] : ["timeline.json#VA-R03"],
      observed_events_count: caseEvents.length,
    };
  }
  const missing = () => verdict("not_run", "no_hosted_evidence");
  const violation = () =>
    verdict("fail", "reverse_order_or_single_delivery_invariant_failed");
  const original = caseEvents.filter(
    (row) => row.event_type === "arguments_complete",
  );
  const sent = caseEvents.filter(
    (row) => row.event_type === "tool_result_sent",
  );
  const completed = apiObservations.filter(
    (row) => row.case_id === "VA-R03" && row.kind === "tool_execution",
  );
  const slow = original.find((row) => row.tool_name === SLOW);
  const fast = original.find((row) => row.tool_name === FAST);
  if (
    !slow ||
    !fast ||
    ![...original, ...completed, ...sent].every(hasIdentity)
  ) {
    return missing();
  }
  // The case was not exercised if the provider issued the two calls on
  // different turns or asked for the fast call first.
  if (
    slow.provider_turn_sha256 !== fast.provider_turn_sha256 ||
    original.indexOf(slow) > original.indexOf(fast)
  ) {
    return missing();
  }
  if (slow.call_id_sha256 === fast.call_id_sha256 || original.length !== 2) {
    return violation();
  }
  const byId = new Map([
    [slow.call_id_sha256, SLOW],
    [fast.call_id_sha256, FAST],
  ]);
  for (const rows of [completed, sent]) {
    const seen = new Set();
    for (const row of rows) {
      if (
        row.provider_turn_sha256 !== slow.provider_turn_sha256 ||
        !byId.has(row.call_id_sha256) ||
        seen.has(row.call_id_sha256) ||
        (row.tool_name !== undefined &&
          row.tool_name !== byId.get(row.call_id_sha256))
      ) {
        return violation();
      }
      seen.add(row.call_id_sha256);
    }
  }
  // A missing callback is inconclusive. A duplicate/foreign callback above
  // is a witnessed violation even when a different callback is absent.
  if (
    completed.length !== 2 ||
    sent.length !== 2 ||
    completed.some((row) => typeof row.tool_name !== "string")
  )
    return missing();
  if (
    completed[0].call_id_sha256 !== fast.call_id_sha256 ||
    sent[0].call_id_sha256 !== fast.call_id_sha256 ||
    caseEvents.indexOf(sent[0]) < caseEvents.indexOf(fast) ||
    caseEvents.indexOf(sent[1]) < caseEvents.indexOf(slow)
  )
    return violation();
  return verdict("pass", "verified_same_turn_reverse_order_call_results", [
    { name: "same_turn_distinct_provider_calls", passed: true },
    { name: "fast_tool_returned_before_slow_tool", passed: true },
    { name: "two_tool_results_sent_once_each", passed: true },
  ]);
}
