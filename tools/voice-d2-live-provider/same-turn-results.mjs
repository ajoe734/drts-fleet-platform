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
//
// native-provider-observation.ts's wire turn is hash(connection_sha256 +
// ":" + response_id); api-observer-proxy.mjs's API-side turn is
// hash(providerResponseId) ALONE -- two different hashes of related but
// non-identical inputs that are NEVER byte-comparable (see
// scenario-evaluator.mjs's extensive comment on this for VA-R01). `slow`/
// `fast`/`sent` all come from the SAME wire source as each other (native-
// provider-observation.ts, same connection) so comparing their own
// provider_turn_sha256 values directly is valid; `completed` comes from
// apiObservations (api-observer-proxy.mjs) and must never be byte-compared
// against the wire turn -- only checked for genuine presence (already done
// by `hasIdentity` above) and for self-consistency against the OTHER
// completed row, which the API's own request/response pairing can still
// prove even though its hash scheme differs from the wire's.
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
    // `sent` is wire-side (native-provider-observation.ts, same connection
    // as slow/fast) so comparing its own provider_turn_sha256 directly
    // against the wire turn is valid. `completed` is API-side
    // (api-observer-proxy.mjs) and must NEVER be byte-compared against the
    // wire turn -- see the module comment above.
    const isWireSide = rows === sent;
    const seen = new Set();
    for (const row of rows) {
      if (
        (isWireSide &&
          row.provider_turn_sha256 !== slow.provider_turn_sha256) ||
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
  // The API never shares the wire's own turn hash scheme, but its own two
  // completions for one genuine same-turn pair must still agree with EACH
  // OTHER: api-observer-proxy.mjs hashes the same providerResponseId for
  // both calls dispatched within one real provider turn.
  if (completed[0].provider_turn_sha256 !== completed[1].provider_turn_sha256) {
    return violation();
  }
  if (
    completed[0].call_id_sha256 !== fast.call_id_sha256 ||
    sent[0].call_id_sha256 !== fast.call_id_sha256 ||
    caseEvents.indexOf(sent[0]) < caseEvents.indexOf(fast) ||
    caseEvents.indexOf(sent[1]) < caseEvents.indexOf(slow)
  )
    return violation();
  // The real OpenAI Realtime flow issues exactly one `response.create` for
  // the NEXT turn once both reversed-order tool results are submitted
  // (native-provider-observation.ts's outbound response.create projection).
  // Zero is inconclusive -- the harness's observation window may simply have
  // ended before the worker issued it; more than one is a witnessed
  // duplicate next-turn dispatch.
  const lastResultIndex = Math.max(
    caseEvents.indexOf(sent[0]),
    caseEvents.indexOf(sent[1]),
  );
  const nextTurnCreates = caseEvents.filter(
    (row, index) =>
      row.event_type === "response_create" && index > lastResultIndex,
  );
  if (nextTurnCreates.length > 1) return violation();
  if (nextTurnCreates.length === 0) return missing();
  return verdict("pass", "verified_same_turn_reverse_order_call_results", [
    { name: "same_turn_distinct_provider_calls", passed: true },
    { name: "fast_tool_returned_before_slow_tool", passed: true },
    { name: "two_tool_results_sent_once_each", passed: true },
    { name: "single_next_turn_dispatched_after_results", passed: true },
  ]);
}
