const SLOW = "get_booking";
const FAST = "search_service_knowledge";
const DIGEST = /^[0-9a-f]{64}$/;
const hasDigest = (value) =>
  typeof value === "string" && value.length === 64 && DIGEST.test(value);
const hasIdentity = (row) =>
  hasDigest(row.provider_turn_sha256) && hasDigest(row.call_id_sha256);

// The D2 harness's own two run-level provider identifiers ("openai_realtime"
// / "gemini_live") are never byte-equal to native-provider-observation.ts's
// wire-level provider ("openai" / "gemini_vertex" -- see hosted-native-
// websocket.ts's HostedNativeVoiceTarget). scenario-evaluator.mjs's
// evaluateAllCases maps this before calling in, so this module only ever
// deals with the wire-level value.
const SUCCESSFUL_API_OUTCOMES = new Set([
  "ok",
  "accepted",
  "pending",
  "needs_input",
  "completed",
  "succeeded",
]);
// api-observer-proxy.mjs's projectToolExecutionObservation only ever sets
// `error_code` when the backend's response body actually carried one, and
// only ever sets `status_code`/`outcome` from the real upstream response --
// a genuine 2xx status with a non-failure outcome and no error_code is the
// sole proof this exact dispatch was accepted, never inferred from a
// sibling row.
function isGenuineToolCompletion(obs) {
  return (
    typeof obs.status_code === "number" &&
    obs.status_code >= 200 &&
    obs.status_code < 300 &&
    SUCCESSFUL_API_OUTCOMES.has(obs.outcome) &&
    !obs.error_code
  );
}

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
export function evaluateSameTurnResults(
  caseEvents,
  apiObservations,
  expectedWireProvider = "openai",
) {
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

  // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F3]: `slow` and
  // `fast` must be genuinely witnessed on the SAME real wire connection,
  // and that connection's own `provider` must match the provider this run
  // is actually exercising -- a same-turn pair spliced from two different
  // sockets, or a foreign-provider connection, was never a real same-turn
  // dispatch. A connection id or provider merely ABSENT on either side is
  // inconclusive (not_run); a connection id or provider genuinely PRESENT
  // but disagreeing is a witnessed contamination (fail).
  if (
    !hasDigest(slow.connection_sha256) ||
    !hasDigest(fast.connection_sha256)
  ) {
    return missing();
  }
  if (slow.connection_sha256 !== fast.connection_sha256) {
    return violation();
  }
  if (
    typeof slow.provider !== "string" ||
    slow.provider.length === 0 ||
    typeof fast.provider !== "string" ||
    fast.provider.length === 0
  ) {
    return missing();
  }
  if (
    slow.provider !== expectedWireProvider ||
    fast.provider !== expectedWireProvider
  ) {
    return violation();
  }
  const sharedConnection = slow.connection_sha256;

  const byId = new Map([
    [slow.call_id_sha256, SLOW],
    [fast.call_id_sha256, FAST],
  ]);
  for (const rows of [completed, sent]) {
    // `sent` is wire-side (native-provider-observation.ts, same connection
    // as slow/fast) so comparing its own provider_turn_sha256, connection
    // and provider directly against slow/fast's own values is valid.
    // `completed` is API-side (api-observer-proxy.mjs) and must NEVER be
    // byte-compared against the wire turn or carry a connection/provider
    // field at all -- see the module comment above.
    const isWireSide = rows === sent;
    const seen = new Set();
    for (const row of rows) {
      if (
        (isWireSide &&
          (row.provider_turn_sha256 !== slow.provider_turn_sha256 ||
            row.connection_sha256 !== sharedConnection ||
            row.provider !== expectedWireProvider)) ||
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

  // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F3]: every row
  // genuinely carrying BOTH a valid connection_sha256 AND a valid
  // `sequence` on the SAME shared connection must strictly increase in
  // `sequence` in the order the caller listed them -- a real wire tamper or
  // splice that reorders `sequence` against array position on this one
  // connection is caught here even when every other per-row check above
  // happens to pass. A row missing either field is simply excluded, never
  // inferred as a reversal.
  const hasValidSequence = (row) =>
    Number.isSafeInteger(row.sequence) && row.sequence > 0;
  const sharedConnectionRows = caseEvents.filter(
    (row) =>
      row.connection_sha256 === sharedConnection && hasValidSequence(row),
  );
  for (let i = 1; i < sharedConnectionRows.length; i += 1) {
    if (
      !(sharedConnectionRows[i].sequence > sharedConnectionRows[i - 1].sequence)
    ) {
      return violation();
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
  // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F3]: both API
  // completions must be genuine 2xx non-error dispatches (never an HTTP
  // 500/error outcome masquerading as a completed same-turn call), and must
  // share the SAME session_sha256 and the SAME genuine positive-integer
  // generation -- api-observer-proxy.mjs's projectToolExecutionObservation
  // only ever sets these from the real request/response, so two calls
  // genuinely dispatched within one same-turn pair can never disagree on
  // either. A session or generation merely ABSENT on either side is
  // inconclusive; present-but-disagreeing is a witnessed cross-session or
  // cross-generation contamination.
  if (!completed.every(isGenuineToolCompletion)) {
    return violation();
  }
  const hasValidSession = (obs) => hasDigest(obs.session_sha256);
  const hasValidGeneration = (obs) =>
    Number.isSafeInteger(obs.generation) && obs.generation > 0;
  if (
    !completed.every(hasValidSession) ||
    !completed.every(hasValidGeneration)
  ) {
    return missing();
  }
  if (
    completed[0].session_sha256 !== completed[1].session_sha256 ||
    completed[0].generation !== completed[1].generation
  ) {
    return violation();
  }
  if (
    completed[0].call_id_sha256 !== fast.call_id_sha256 ||
    sent[0].call_id_sha256 !== fast.call_id_sha256 ||
    caseEvents.indexOf(sent[0]) < caseEvents.indexOf(fast) ||
    caseEvents.indexOf(sent[1]) < caseEvents.indexOf(slow)
  )
    return violation();

  // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F3]: each
  // call's genuine api_response_received bridge marker (live-observation-
  // bridge.mjs's onApiObservation, correlated by call_id_sha256) must have
  // been witnessed BEFORE that call's own tool_result_sent -- the backend
  // can never hand the result back to the provider before it itself
  // received the API's response. A marker merely absent is inconclusive
  // (the harness's observation window may have started after it); present
  // but out of order is a witnessed violation.
  for (const callId of [fast.call_id_sha256, slow.call_id_sha256]) {
    const sentRow = sent.find((row) => row.call_id_sha256 === callId);
    const apiResponseRow = caseEvents.find(
      (row) =>
        row.event_type === "api_response_received" &&
        row.correlation_sha256 === callId,
    );
    if (!apiResponseRow) return missing();
    if (caseEvents.indexOf(apiResponseRow) >= caseEvents.indexOf(sentRow)) {
      return violation();
    }
  }

  // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F3]: only a
  // response_create genuinely witnessed on the SAME shared connection,
  // under the SAME provider, counts as this turn's own next-turn trigger --
  // a foreign-connection/foreign-provider response_create (e.g. spliced in
  // from an unrelated call) is itself a witnessed contamination, never
  // silently excluded.
  const responseCreates = caseEvents.filter(
    (row) => row.event_type === "response_create",
  );
  const foreignResponseCreates = responseCreates.filter(
    (row) =>
      row.connection_sha256 !== sharedConnection ||
      row.provider !== expectedWireProvider,
  );
  if (foreignResponseCreates.length > 0) return violation();

  // The real OpenAI Realtime flow issues exactly one `response.create` for
  // the NEXT turn once both reversed-order tool results are submitted
  // (native-provider-observation.ts's outbound response.create projection).
  // A response_create witnessed BETWEEN the two results (after the FIRST
  // result was sent but before the SECOND) is a premature next-turn
  // trigger -- the protocol requires both results delivered first -- and is
  // a witnessed violation, never silently ignored. Zero valid next-turn
  // dispatches AFTER both results is inconclusive -- the harness's
  // observation window may simply have ended before the worker issued it;
  // more than one is a witnessed duplicate next-turn dispatch.
  const firstResultIndex = Math.min(
    caseEvents.indexOf(sent[0]),
    caseEvents.indexOf(sent[1]),
  );
  const lastResultIndex = Math.max(
    caseEvents.indexOf(sent[0]),
    caseEvents.indexOf(sent[1]),
  );
  const prematureCreates = responseCreates.filter((row) => {
    const index = caseEvents.indexOf(row);
    return index > firstResultIndex && index < lastResultIndex;
  });
  if (prematureCreates.length > 0) return violation();
  const nextTurnCreates = responseCreates.filter(
    (row) => caseEvents.indexOf(row) > lastResultIndex,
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
