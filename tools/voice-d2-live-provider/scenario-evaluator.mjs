import { evaluateSameTurnResults } from "./same-turn-results.mjs";
import { PREPARED_CASE_IDS } from "./prepared-case-requirements.mjs";
import { evaluatePreparedCase } from "./prepared-case-caller.mjs";
import { D2_CASE_IDS } from "./offline-contract.mjs";

// Every call/connection/turn identity on both sides (native-provider-
// observation.ts's `digest()` and api-observer-proxy.mjs's `hashOpaqueId`)
// is a sha256 hex digest -- 64 lowercase hex characters. A value that is
// merely non-empty (e.g. a single space, or a literal "turn-1") was never
// actually produced by either hashing path and must not be accepted as
// proof of identity.
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const isHexDigest = (value) =>
  typeof value === "string" && HEX_DIGEST.test(value);

// VA-R01 (OpenAI) requires honest, single-call evidence: argument_delta ->
// arguments_complete -> tool_dispatched -> api_response_received ->
// tool_result_sent, all tied to the SAME provider call.
//
// The provider's own wire-level stages (argument_delta, arguments_complete,
// tool_result_sent -- native-provider-observation.ts) carry call_id_sha256,
// connection_sha256, sequence (a strictly increasing per-connection counter)
// and provider_turn_sha256 directly; arguments_complete/tool_result_sent
// also carry tool_name (argument_delta never does). Each event must supply
// ITS OWN copy of the fields it is contractually required to carry -- a
// sibling event in the same call group supplying a value (or a Set that
// simply ignores `undefined`) is not proof that the event missing it was
// ever genuinely emitted with that context (e.g. native-provider-
// observation.ts's MAX_BINDINGS eviction can emit a tool_result_sent with no
// bound tool_name/turn even though arguments_complete for the same call id
// had both).
//
// tool_dispatched and api_response_received are a DIFFERENT source
// (live-observation-bridge.mjs onApiRequest/onApiObservation) and NEVER
// carry call_id_sha256, connection_sha256, tool_name or `sequence` -- only a
// correlation_sha256 (the request's call_id_sha256, or a session-scoped
// fallback when no call id was present) and an optional generation number.
// Treating that correlation as call proof on its own would let a session-
// scoped fallback masquerade as a specific call, so these two markers are
// bound to a call ONLY through the apiObservations entry that already
// proved the formal backend dispatch: correlation_sha256 must equal that
// entry's own call_id_sha256, and generation must equal that entry's own
// (genuine, positive-integer) generation -- never by treating "both sides
// omitted generation" as a match, since a dispatch that never recorded a
// connection generation is not proof the SAME generation was witnessed.
//
// The apiObservations tool_execution record itself (case_id + call_id_sha256
// match; a 2xx status_code with a non-failure outcome; a genuine positive
// providerConnectionGeneration; a genuine provider_turn_sha256 -- never the
// per-call `resp_${callId}` default api-observer-proxy.mjs explicitly
// excludes) is the sole authority that the call was actually dispatched --
// the timeline's tool_dispatched/api_response_received markers only prove
// WHEN, relative to the provider wire stages, that dispatch was witnessed.
// Ambiguity (more than one apiObservations entry, or more than one bridge
// marker of the same kind, sharing this call's identity -- regardless of
// which one's tool_name happens to match) is itself a witnessed violation,
// checked BEFORE filtering by tool/generation, so a second dispatch for the
// same call can never be silently dropped by that filter. A call group with
// no matching apiObservations entry (or only a failed/duplicated one, or
// duplicated bridge markers) must never pass.
//
// A global findIndex across the whole case let four unrelated calls splice
// into a fake pass; this groups provider-wire events by call identity first,
// and now additionally requires at least one argument_delta actually be
// present in the group (not just absent-from-a-`.some()` check) before it
// can ever be considered for a pass. That delta requirement -- like a
// sibling row's missing fields -- only blocks a PASS for the group; it must
// never short-circuit the duplicate-dispatch, ordering, or API-outcome
// checks below, since a call missing its delta (or missing a field on one
// row) can still carry a fully witnessed violation on the rows that ARE
// present.
//
// Every pairwise ordering constraint between whatever stages ARE present
// (argument_delta < arguments_complete < tool_dispatched <
// api_response_received < tool_result_sent) is checked on both array
// position and -- where both sides carry it -- `sequence`, and checked
// BEFORE gating on completeness or field validity. A missing final stage
// (e.g. no tool_result_sent yet), a sibling row's missing fields, or a
// missing delta must never hide an already-witnessed reordering among the
// stages that did arrive, and array position alone is not authoritative:
// `sequence` is the real per-connection ordering signal, so two events
// swapped only on `sequence` (not array position) must still fail. This
// also applies within the SAME stage rank: multiple argument_delta chunks
// for one call are compared against each other too, so two deltas whose own
// `sequence` numbers disagree with the order they were witnessed in still
// fail even though neither is required to formally precede the other.
//
// It scans ALL call groups before deciding: a witnessed violation
// (contamination, order violation, or a failed/duplicated/unbound API
// dispatch) in ANY group fails the whole case even when a different call in
// the same case has a clean, bound pass -- a parallel successful call must
// never mask a witnessed violation. This is a dedicated algorithm for
// VA-R01's single-call lifecycle and must not be confused with
// evaluateSameTurnResults' VA-R03 cross-call same-turn match, which compares
// provider_turn_sha256 only within the provider's own wire events -- not
// against apiObservations' provider_turn_sha256, which the backend API hashes
// from a different raw input and is never byte-comparable to the provider's
// connection-scoped turn digest; here, apiObservations' provider_turn_sha256
// is only ever checked for genuine PRESENCE, never for value equality
// against the provider wire's turn.
const PROVIDER_CALL_STAGES = new Set([
  "argument_delta",
  "arguments_complete",
  "tool_result_sent",
]);
const DEDUPE_SENSITIVE_PROVIDER_STAGES = [
  "arguments_complete",
  "tool_result_sent",
];

const SUCCESSFUL_DISPATCH_OUTCOMES = new Set([
  "ok",
  "accepted",
  "pending",
  "needs_input",
  "completed",
  "succeeded",
]);

// api-observer-proxy.mjs's projectToolExecutionObservation only ever sets
// `error_code` when the backend's own response body carried one (e.g.
// voice-location.service.ts's LOCATION_AMBIGUOUS on a 200/needs_input
// response -- cases-86.json's allowed_error_codes=[] for that case proves
// such a response is never an accepted outcome). A genuine error_code is
// itself proof the backend flagged this exact dispatch, regardless of how
// permissive status_code/outcome otherwise look.
function isSuccessfulDispatchObservation(obs) {
  return (
    typeof obs.status_code === "number" &&
    obs.status_code >= 200 &&
    obs.status_code < 300 &&
    SUCCESSFUL_DISPATCH_OUTCOMES.has(obs.outcome) &&
    !obs.error_code
  );
}

// api-observer-proxy.mjs's projectToolExecutionRequest only ever sets
// `generation` from a genuine positive-integer providerConnectionGeneration,
// and `provider_turn_sha256` from a genuine providerTurnId/providerResponseId
// (never the per-call `resp_${callId}` default). Their mere presence on an
// apiObservations entry is itself the evidence a real connection generation
// and turn marker were received -- callers must never byte-compare this
// value against the provider wire's own (differently-hashed) turn digest.
function hasValidGeneration(obs) {
  return (
    typeof obs.generation === "number" &&
    Number.isSafeInteger(obs.generation) &&
    obs.generation > 0
  );
}
function hasValidProviderTurn(obs) {
  return isHexDigest(obs.provider_turn_sha256);
}

// Each provider-wire event must carry its OWN required fields; a Set across
// the whole call group would let one event's value paper over a sibling
// event that never actually carried it. `connection_sha256` and
// `provider_turn_sha256` must be genuine sha256 hex digests (never merely
// non-empty -- a value like " " or "turn-1" was never produced by
// native-provider-observation.ts's `digest()`), and `sequence` must be a
// positive safe integer (the real per-connection counter starts at 1, never
// 0 or negative).
function hasRequiredDeltaFields(event) {
  return (
    isHexDigest(event.connection_sha256) &&
    Number.isSafeInteger(event.sequence) &&
    event.sequence > 0 &&
    isHexDigest(event.provider_turn_sha256)
  );
}
function hasRequiredBoundFields(event) {
  return (
    hasRequiredDeltaFields(event) &&
    typeof event.tool_name === "string" &&
    event.tool_name.length > 0
  );
}

// `sequence` is the authoritative per-connection ordering signal from the
// real transport; array position (`index`) is only the order the caller
// happened to list events in. An ordering is honest only when both agree
// wherever `sequence` is present on both sides.
function sequenceDisagreesWithIndex(earlier, later) {
  return (
    typeof earlier.event.sequence === "number" &&
    typeof later.event.sequence === "number" &&
    !(earlier.event.sequence < later.event.sequence)
  );
}
function violatesOrder(before, after) {
  if (!(before.index < after.index)) return true;
  return sequenceDisagreesWithIndex(before, after);
}

function evaluateArgumentDispatchBinding(
  caseId,
  caseEvents,
  apiObservations = [],
) {
  const evidenceRefs = [`timeline.json#${caseId}`];
  function verdict(status, reason, subchecks) {
    return {
      status,
      reason,
      subchecks,
      evidence_refs: status === "not_run" ? [] : evidenceRefs,
      observed_events_count: caseEvents.length,
    };
  }

  const byCall = new Map();
  caseEvents.forEach((event, index) => {
    if (!PROVIDER_CALL_STAGES.has(event.event_type)) return;
    if (!isHexDigest(event.call_id_sha256)) return;
    const bucket = byCall.get(event.call_id_sha256) ?? [];
    bucket.push({ event, index });
    byCall.set(event.call_id_sha256, bucket);
  });

  const indexedEvents = caseEvents.map((event, index) => ({ event, index }));

  const anyCorrelatedEvidence = byCall.size > 0;
  let sawOrderViolation = false;
  let sawContamination = false;
  let sawApiDispatchViolation = false;
  let validPassGroup = false;
  let anyBoundSuccessfulDispatchWitnessed = false;

  for (const [callId, rows] of byCall.entries()) {
    const stageCounts = new Map();
    for (const { event } of rows) {
      stageCounts.set(
        event.event_type,
        (stageCounts.get(event.event_type) ?? 0) + 1,
      );
    }
    const hasDuplicateStage = DEDUPE_SENSITIVE_PROVIDER_STAGES.some(
      (stage) => (stageCounts.get(stage) ?? 0) > 1,
    );
    if (hasDuplicateStage) {
      sawContamination = true;
      continue;
    }

    // Per-event field presence (not a group-wide Set that ignores
    // `undefined`): a call whose own fields were never genuinely emitted
    // stays unverified -- but ONLY blocks a pass, it must never short-
    // circuit the violation checks below, which must still fire on
    // whatever rows ARE present even when a sibling row in this same group
    // is missing fields or was evicted (e.g. a MAX_BINDINGS tool_result_sent
    // with no bound tool_name/turn must never swallow an already-witnessed
    // dispatch-before-complete reordering among the OTHER rows).
    const fieldValidRows = rows.filter(({ event }) =>
      event.event_type === "argument_delta"
        ? hasRequiredDeltaFields(event)
        : hasRequiredBoundFields(event),
    );
    const allRowsFieldValid = fieldValidRows.length === rows.length;

    // Context consistency is only meaningful across rows that actually
    // carry their own required fields -- a row missing a field must never
    // be read as "a different value" from a sibling that genuinely has one.
    const connectionIds = new Set(
      fieldValidRows.map(({ event }) => event.connection_sha256),
    );
    const turnIds = new Set(
      fieldValidRows.map(({ event }) => event.provider_turn_sha256),
    );
    const toolNames = new Set(
      fieldValidRows
        .filter(({ event }) => event.event_type !== "argument_delta")
        .map(({ event }) => event.tool_name),
    );
    const inconsistentContext =
      connectionIds.size > 1 || turnIds.size > 1 || toolNames.size > 1;
    if (inconsistentContext) {
      sawContamination = true;
      continue;
    }

    const deltaRows = rows.filter(
      ({ event }) => event.event_type === "argument_delta",
    );
    const completeRow = rows.find(
      ({ event }) => event.event_type === "arguments_complete",
    );
    const resultRow = rows.find(
      ({ event }) => event.event_type === "tool_result_sent",
    );
    const [toolName] = toolNames;

    // ---- Hard violation checks: these must run on whatever stages ARE
    // present regardless of a missing delta or a sibling row's missing
    // fields -- a witnessed duplicate dispatch, reordering, or failed API
    // outcome is conclusive evidence on its own and must never be gated
    // behind "is this call's evidence otherwise complete enough to pass".

    // Duplicate bridge markers for this call's correlation -- checked
    // BEFORE any generation filtering, so a second dispatch/response for
    // the same call can never be dropped by a generation mismatch filter.
    const allDispatchForCall = indexedEvents.filter(
      ({ event }) =>
        event.event_type === "tool_dispatched" &&
        event.correlation_sha256 === callId,
    );
    const allResponseForCall = indexedEvents.filter(
      ({ event }) =>
        event.event_type === "api_response_received" &&
        event.correlation_sha256 === callId,
    );
    if (allDispatchForCall.length > 1 || allResponseForCall.length > 1) {
      sawApiDispatchViolation = true;
      continue;
    }
    const dispatchRow = allDispatchForCall[0];
    const responseRow = allResponseForCall[0];

    // Duplicate/ambiguous apiObservations for this call's case+call identity
    // -- checked by identity alone, BEFORE filtering by tool_name, so a
    // second dispatch for the same call (even under a different tool_name)
    // can never be skipped by that filter.
    const callScopedApi = apiObservations.filter(
      (obs) =>
        obs &&
        obs.kind === "tool_execution" &&
        obs.case_id === caseId &&
        obs.call_id_sha256 === callId,
    );
    if (callScopedApi.length > 1) {
      sawApiDispatchViolation = true;
      continue;
    }

    // Every pairwise ordering constraint among whatever stages are already
    // present, checked before gating on completeness -- a witnessed
    // reordering must never be hidden behind a stage that never arrived
    // (or a stage whose fields were never genuinely bound). Same-rank rows
    // (multiple argument_delta chunks) are compared too: their own
    // `sequence` numbers must still agree with the order they were
    // witnessed in, even though neither one is "required" to precede the
    // other by stage.
    const slots = [
      ...deltaRows.map((row) => ({ rank: -1, row })),
      completeRow && { rank: 0, row: completeRow },
      dispatchRow && { rank: 1, row: dispatchRow },
      responseRow && { rank: 2, row: responseRow },
      resultRow && { rank: 3, row: resultRow },
    ].filter(Boolean);
    let orderViolationHere = false;
    for (let i = 0; i < slots.length; i += 1) {
      for (let j = i + 1; j < slots.length; j += 1) {
        const a = slots[i];
        const b = slots[j];
        if (a.rank < b.rank) {
          if (violatesOrder(a.row, b.row)) orderViolationHere = true;
        } else if (b.rank < a.rank) {
          if (violatesOrder(b.row, a.row)) orderViolationHere = true;
        } else {
          const [earlier, later] =
            a.row.index < b.row.index ? [a.row, b.row] : [b.row, a.row];
          if (sequenceDisagreesWithIndex(earlier, later)) {
            orderViolationHere = true;
          }
        }
      }
    }
    if (orderViolationHere) {
      sawOrderViolation = true;
      continue;
    }

    // Resolve the single candidate apiObservations entry for this call
    // (identity already deduped above) and validate it against THIS call's
    // own tool, independent of whether the provider-side timeline is itself
    // fully bracketed -- a witnessed dispatch failure must never be masked
    // merely because e.g. tool_result_sent never arrived for this call.
    const obs = callScopedApi[0];
    const validDispatchObs =
      obs !== undefined &&
      toolName !== undefined &&
      obs.tool_name === toolName &&
      hasValidGeneration(obs) &&
      hasValidProviderTurn(obs);

    if (validDispatchObs && !isSuccessfulDispatchObservation(obs)) {
      // A failed/rejected/error-coded dispatch for this exact call
      // contradicts a timeline that claims tool_result_sent -- never masked
      // as "not_run".
      sawApiDispatchViolation = true;
      continue;
    }

    // ---- Soft gates: missing delta / missing own fields / incomplete
    // binding only block a PASS for this group (stays unverified) -- no
    // violation was witnessed above, so there is nothing to fail on.
    if (!allRowsFieldValid) continue;
    if (deltaRows.length === 0) continue;
    if (!toolName || !completeRow || !resultRow) continue;
    if (!validDispatchObs) continue;
    if (!dispatchRow || !responseRow) continue;
    if (
      dispatchRow.event.generation !== obs.generation ||
      responseRow.event.generation !== obs.generation
    ) {
      // The bridge markers' own generation must equal the bound
      // apiObservations entry's generation -- never a wildcard match on
      // "both sides omitted it".
      continue;
    }

    anyBoundSuccessfulDispatchWitnessed = true;
    validPassGroup = true;
  }

  if (sawContamination || sawOrderViolation || sawApiDispatchViolation) {
    const reason = sawContamination
      ? "cross_connection_or_tool_call_identity_conflict"
      : sawOrderViolation
        ? "tool_dispatched_before_arguments_complete_or_result_before_dispatch"
        : "api_dispatch_observation_failed_duplicated_or_unbound_for_call";
    return verdict("fail", reason, [
      { name: "same_call_identity_across_stages", passed: !sawContamination },
      { name: "correct_dispatch_order", passed: !sawOrderViolation },
      {
        name: "bound_successful_api_dispatch_observation",
        // Honest even on the failing path: only true when SOME call group
        // in this case actually confirmed a bound successful dispatch --
        // never defaulted to true merely because this violation category
        // was never reached (e.g. a different violation short-circuited
        // the loop before apiObservations were ever checked).
        passed: anyBoundSuccessfulDispatchWitnessed && !sawApiDispatchViolation,
      },
    ]);
  }

  if (validPassGroup) {
    return verdict(
      "pass",
      "verified_single_call_argument_delta_gate_before_dispatch_and_result",
      [
        { name: "same_call_identity_across_stages", passed: true },
        { name: "consistent_connection_and_tool", passed: true },
        { name: "argument_delta_precedes_complete", passed: true },
        { name: "arguments_complete_precedes_dispatch", passed: true },
        { name: "tool_dispatched_precedes_api_response", passed: true },
        { name: "api_response_precedes_result", passed: true },
        {
          name: "bound_successful_api_dispatch_observation",
          passed: true,
        },
      ],
    );
  }

  return verdict("not_run", "no_hosted_evidence", [
    {
      name: "single_call_argument_delta_through_result_observed",
      passed: false,
    },
    {
      name: "call_identity_correlation_present",
      passed: anyCorrelatedEvidence,
    },
  ]);
}

/**
 * Pure, deterministic evaluator for the 8 VCS-INTEGRATION-001 D2 cases.
 *
 * Strict honesty rules (per design §3 and Codex2 review):
 * - VA-R01: Gemini Live receives complete functionCalls[].args with no
 *   arguments-delta stream; when provider is gemini_live, MUST return
 *   status="not_run", reason="provider_protocol_has_no_arguments_delta".
 *   Network packet fragmentation NEVER counts as arguments-delta.
 * - VA-R03: Requires real provider same-turn get_booking + search_service_knowledge,
 *   reverse-order API completion (fast before slow), original call IDs preserved,
 *   each sent once. Missing two same-turn calls -> not_run.
 * - VA-R05: Requires genuine API accepted/pending operation, caller barge-in,
 *   output_fenced, and delayed terminal_receipt_observed back to same session.
 *   Missing pending fixture/readback -> not_run.
 * - VA-R06: Requires provider disconnect on isolated receipt+expired-proposal
 *   session and formal runtime self-recovery (generation+1, snapshot_loaded,
 *   proposal_revalidated, stale_generation_rejected). Harness NEVER calls
 *   reconnect() itself. If formal runtime closes without reconnecting -> FAIL.
 * - VA-A01: Static source scan alone is NEVER pass; requires hosted boot trace.
 * - VA-A02: 19-tool schema/catalog/handler matrix + live provider_setup_acknowledged.
 * - VA-A04: Unmodified main boot + live provider tool->API/DB->audible output +
 *   handoff subscription + negative subprocess check (missing provider config ->
 *   unavailable / HTTP 503, no fixture fallback).
 * - VA-A05: A/B/C/D/E formal caller matrix + isolated fixture API/DB receipts,
 *   explicitly listing unverified branches (never conflating synthetic leg with PSTN).
 */
export function evaluateAllCases({
  selectedCases,
  dryRun = true,
  provider = "gemini_live",
  events = [],
  apiObservations = [],
  mediaAudioSummaries = {},
  staticInspection = {},
  negativeConfigCheck = null,
  fixtureStatus = {},
}) {
  const selectedSet = new Set(selectedCases);
  const results = {};

  for (const caseId of [
    ...D2_CASE_IDS,
    ...PREPARED_CASE_IDS.filter((id) => selectedSet.has(id)),
  ]) {
    if (!selectedSet.has(caseId)) {
      results[caseId] = {
        status: "not_run",
        reason: "not_selected",
        subchecks: [],
        evidence_refs: [],
        observed_events_count: 0,
      };
      continue;
    }

    if (dryRun) {
      results[caseId] = {
        status: "not_run",
        reason: "dry_run",
        subchecks: [
          {
            name: "dry_run_no_provider_session",
            passed: true,
          },
        ],
        evidence_refs: [],
        observed_events_count: 0,
      };
      continue;
    }

    const caseEvents = events.filter((e) => e.case_id === caseId);
    const hasEvent = (type) => caseEvents.some((e) => e.event_type === type);

    if (PREPARED_CASE_IDS.includes(caseId)) {
      results[caseId] = evaluatePreparedCase(
        caseId,
        caseEvents,
        apiObservations,
        fixtureStatus[caseId],
      );
      continue;
    }

    if (caseId === "VA-R01") {
      if (provider === "gemini_live") {
        results[caseId] = {
          status: "not_run",
          reason: "provider_protocol_has_no_arguments_delta",
          subchecks: [
            {
              name: "gemini_live_no_arguments_delta_protocol_boundary",
              passed: false,
            },
          ],
          evidence_refs: ["timeline.json#VA-R01"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }

      results[caseId] = evaluateArgumentDispatchBinding(
        caseId,
        caseEvents,
        apiObservations,
      );
      continue;
    }

    if (caseId === "VA-R03") {
      results[caseId] = evaluateSameTurnResults(caseEvents, apiObservations);
      continue;
    }

    if (caseId === "VA-R05") {
      if (fixtureStatus["VA-R05"] === "fixture_unavailable") {
        results[caseId] = {
          status: "not_run",
          reason: "fixture_unavailable",
          subchecks: [],
          evidence_refs: ["timeline.json#VA-R05"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const accepted = hasEvent("operation_accepted");
      const interrupted = hasEvent("caller_interrupted");
      const fenced = hasEvent("output_fenced");
      const terminal = hasEvent("terminal_receipt_observed");
      if (!accepted) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [{ name: "genuine_operation_accepted", passed: false }],
          evidence_refs: ["timeline.json#VA-R05"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const ok = accepted && interrupted && fenced && terminal;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_late_terminal_receipt_after_barge_in_with_output_fence"
          : "missing_barge_in_fence_or_terminal_receipt_convergence",
        subchecks: [
          { name: "operation_accepted", passed: accepted },
          { name: "caller_interrupted", passed: interrupted },
          { name: "output_fenced", passed: fenced },
          { name: "terminal_receipt_observed", passed: terminal },
        ],
        evidence_refs: ["timeline.json#VA-R05"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-R06") {
      if (fixtureStatus["VA-R06"] === "fixture_unavailable") {
        results[caseId] = {
          status: "not_run",
          reason: "fixture_unavailable",
          subchecks: [],
          evidence_refs: ["timeline.json#VA-R06"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const disconnected = hasEvent("provider_disconnected");
      if (!disconnected) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [{ name: "provider_disconnect_observed", passed: false }],
          evidence_refs: ["timeline.json#VA-R06"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const reconnected = caseEvents.some(
        (e) =>
          e.event_type === "session_reconnected" &&
          typeof e.generation === "number" &&
          e.generation >= 2,
      );
      const snapshotLoaded = hasEvent("snapshot_loaded");
      const proposalRevalidated = hasEvent("proposal_revalidated");
      const staleRejected = hasEvent("stale_generation_rejected");
      const ok =
        reconnected && snapshotLoaded && proposalRevalidated && staleRejected;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_runtime_self_reconnect_snapshot_and_generation_fence"
          : !reconnected
            ? "runtime_did_not_reconnect_after_provider_disconnect"
            : "missing_snapshot_revalidation_or_stale_generation_fence",
        subchecks: [
          { name: "provider_disconnected", passed: disconnected },
          {
            name: "runtime_self_reconnected_generation_plus_1",
            passed: reconnected,
          },
          { name: "authoritative_snapshot_loaded", passed: snapshotLoaded },
          { name: "expired_proposal_revalidated", passed: proposalRevalidated },
          { name: "stale_generation_rejected", passed: staleRejected },
        ],
        evidence_refs: ["timeline.json#VA-R06"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-A01") {
      const staticOk = staticInspection?.va_a01?.ok === true;
      const bootObserved =
        hasEvent("worker_started") && hasEvent("session_opened");
      if (!bootObserved) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            {
              name: "static_sole_entry_and_no_legacy_router",
              passed: staticOk,
            },
            { name: "hosted_formal_main_boot_trace", passed: false },
          ],
          evidence_refs: ["caller-matrix.json#va_a01", "timeline.json#VA-A01"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const ok = staticOk && bootObserved;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_sole_formal_entry_static_and_hosted_boot"
          : "static_caller_chain_or_legacy_router_violation",
        subchecks: [
          { name: "static_sole_entry_and_no_legacy_router", passed: staticOk },
          { name: "hosted_formal_main_boot_trace", passed: bootObserved },
        ],
        evidence_refs: ["caller-matrix.json#va_a01", "timeline.json#VA-A01"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-A02") {
      const staticOk = staticInspection?.va_a02?.ok === true;
      const setupAck = hasEvent("provider_setup_acknowledged");
      if (!setupAck) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            {
              name: "nineteen_tool_schema_and_catalog_matrix",
              passed: staticOk,
            },
            { name: "live_provider_setup_acknowledged", passed: false },
          ],
          evidence_refs: ["caller-matrix.json#va_a02", "timeline.json#VA-A02"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const ok = staticOk && setupAck;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_19_tool_catalog_matrix_and_live_provider_setup_ack"
          : "tool_catalog_matrix_mismatch",
        subchecks: [
          { name: "nineteen_tool_schema_and_catalog_matrix", passed: staticOk },
          { name: "live_provider_setup_acknowledged", passed: setupAck },
        ],
        evidence_refs: ["caller-matrix.json#va_a02", "timeline.json#VA-A02"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-A04") {
      const workerStarted = hasEvent("worker_started");
      const toolExecuted =
        hasEvent("tool_dispatched") && hasEvent("tool_result_sent");
      const audioSummary = mediaAudioSummaries["VA-A04"];
      const audibleOutput =
        hasEvent("audio_output_observed") &&
        audioSummary?.outbound_audible === true;
      const handoffObserved = hasEvent("handoff_event_observed");
      const negativeRejected =
        negativeConfigCheck?.ok === true &&
        negativeConfigCheck?.ready_status_code === 503;

      if (!workerStarted || !toolExecuted) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            {
              name: "formal_main_started_without_test_factory",
              passed: workerStarted,
            },
            { name: "live_provider_tool_loop_executed", passed: toolExecuted },
            {
              name: "negative_missing_config_rejected_503",
              passed: negativeRejected,
            },
          ],
          evidence_refs: ["timeline.json#VA-A04"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const ok =
        workerStarted &&
        toolExecuted &&
        audibleOutput &&
        handoffObserved &&
        negativeRejected;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_formal_main_live_provider_loop_and_negative_config_rejection"
          : "missing_audible_output_handoff_or_negative_config_rejection",
        subchecks: [
          {
            name: "formal_main_started_without_test_factory",
            passed: workerStarted,
          },
          { name: "live_provider_tool_loop_executed", passed: toolExecuted },
          { name: "audible_non_silent_provider_output", passed: audibleOutput },
          {
            name: "handoff_event_subscription_observed",
            passed: handoffObserved,
          },
          {
            name: "negative_missing_config_rejected_503",
            passed: negativeRejected,
          },
        ],
        evidence_refs: ["timeline.json#VA-A04"],
        observed_events_count: caseEvents.length,
      };
      continue;
    }

    if (caseId === "VA-A05") {
      const staticOk = staticInspection?.va_a05?.ok === true;
      const receipts = apiObservations.filter(
        (o) =>
          o.case_id === "VA-A05" &&
          o.kind === "tool_execution" &&
          o.status_code >= 200 &&
          o.status_code < 300,
      );
      const unverifiedBranches =
        staticInspection?.va_a05?.default_unverified_branches ?? [];
      if (receipts.length === 0) {
        results[caseId] = {
          status: "not_run",
          reason: "no_hosted_evidence",
          subchecks: [
            { name: "static_abcde_formal_caller_matrix", passed: staticOk },
            {
              name: "isolated_fixture_api_db_invocation_observed",
              passed: false,
            },
          ],
          evidence_refs: ["caller-matrix.json#va_a05", "timeline.json#VA-A05"],
          observed_events_count: caseEvents.length,
          unverified_branches: unverifiedBranches,
        };
        continue;
      }
      const ok = staticOk && receipts.length > 0;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_selective_reuse_caller_matrix_and_isolated_api_receipts"
          : "static_caller_matrix_or_memory_fallback_violation",
        subchecks: [
          { name: "static_abcde_formal_caller_matrix", passed: staticOk },
          {
            name: "isolated_fixture_api_db_invocation_observed",
            passed: receipts.length > 0,
          },
        ],
        evidence_refs: ["caller-matrix.json#va_a05", "timeline.json#VA-A05"],
        observed_events_count: caseEvents.length,
        unverified_branches: unverifiedBranches,
      };
    }
  }

  return results;
}
