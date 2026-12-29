import { evaluateSameTurnResults } from "./same-turn-results.mjs";
import { vaA02MatrixProblem } from "./static-inspector.mjs";
import { PREPARED_CASE_IDS } from "./prepared-case-requirements.mjs";
import { evaluatePreparedCase } from "./prepared-case-caller.mjs";
import {
  D2_CASE_IDS,
  OPEN_OPERATION_STATUSES,
  isPendingOperationAnswer,
  statesFinalResult,
} from "./offline-contract.mjs";
import { MEDIA_ATTACH_STAGES } from "./live-observation-bridge.mjs";
import { isSafeErrorCode } from "./api-observer-proxy.mjs";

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
// A call group is formed the moment EITHER side independently names it: a
// call id that appears only in apiObservations -- with no provider-wire row
// at all -- still forms a group, so a formally dispatched call the provider
// wire never streamed so much as a delta for can still surface an ambiguous,
// duplicated, or misordered dispatch/response as a witnessed violation, not
// silence. Conversely, tool_dispatched/api_response_received markers are
// trusted as evidence for a call ONLY when that call's apiObservations group
// is unambiguous (exactly one entry); when it is empty, every
// correlation_sha256 match on those two markers is ignored entirely -- not
// just for a pass -- because the session-scoped fallback above can
// coincidentally equal a genuine call's digest (same raw string, same hash
// function) without the backend ever having dispatched THAT call, so an
// apparent ordering or duplication among such untrusted markers must never
// be reported as a violation either.
//
// A global findIndex across the whole case let four unrelated calls splice
// into a fake pass; this groups provider-wire events AND apiObservations by
// call identity first, and now additionally requires at least one
// argument_delta actually be present in the group (not just
// absent-from-a-`.some()` check) before it can ever be considered for a
// pass. That delta requirement -- like a sibling row's missing fields --
// only blocks a PASS for the group; it must never short-circuit the
// duplicate-dispatch, ordering, or API-outcome checks below, since a call
// missing its delta (or missing a field on one row) can still carry a fully
// witnessed violation on the rows that ARE present.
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
// Only argument_delta and arguments_complete ever carry a genuine event_id
// from the provider's own wire frames -- tool_result_sent never projects
// one (see isVerifiedStageReplayGroup below).
const EVENT_ID_BEARING_STAGES = new Set([
  "argument_delta",
  "arguments_complete",
]);
// native-provider-observation.ts:131-144 also projects a genuine
// event_id_sha256 for response_created/response_done -- a response-level
// frame that never carries (and must never be compared by) call_id_sha256.
// openai-realtime-duplex-session.ts's markSeen (:922-930) dedupes incoming
// wire frames by raw event_id across the WHOLE connection, regardless of
// frame type: a response.created that already consumed an event_id makes
// any LATER frame (of any type, any call) reusing that same id a no-op the
// real adapter silently drops via `duplicate_event_ignored`. Such a frame's
// own event_id is therefore not provably genuine evidence for the call it
// claims, exactly like two different calls colliding on the same id (see
// callIdsByConnectionEventId below) -- it just has no call identity to
// collide with on its own side, so it must still be recognised as the
// OTHER kind of identity that the real wire's single id namespace can
// conflict with.
const RESPONSE_LEVEL_EVENT_ID_TYPES = new Set([
  "response_created",
  "response_done",
]);
// native-provider-observation.ts's `sequence` (:68,77) is a single counter
// shared by EVERY frame type emitted for a connection -- all 8 event_type
// values the interface declares (:20-28): provider_connected,
// provider_disconnected, response_created, response_done, response_create,
// and the three call-bearing stages alike -- never scoped to
// argument_delta/arguments_complete/tool_result_sent, nor to just those plus
// response_created/response_done. The per-connection strict-order check
// below must include provider_connected/provider_disconnected/
// response_create rows too, or any of those three colliding with, or
// reordered against, another row on the SAME connection is invisible
// (neither side's own per-call group, nor the delta/complete-vs-response
// scan alone, ever sees a connection-lifecycle row).
const CONNECTION_LIFECYCLE_EVENT_TYPES = new Set([
  "provider_connected",
  "provider_disconnected",
  "response_create",
]);
const SEQUENCE_ORDER_EVENT_TYPES = new Set([
  ...PROVIDER_CALL_STAGES,
  ...RESPONSE_LEVEL_EVENT_ID_TYPES,
  ...CONNECTION_LIFECYCLE_EVENT_TYPES,
]);
// Gemini round-17 finding 3: native-provider-observation.ts:197-217 guards
// ALL 8 event types against its connection's own open/close boundary, not
// just the three provider-call stages -- response_create and
// response_created/response_done can genuinely only be projected between a
// connection's own provider_connected and provider_disconnected too. The
// window check below must scan every SEQUENCE_ORDER_EVENT_TYPES member
// except the boundary rows themselves (checking a boundary row against its
// own boundary is meaningless).
const NON_BOUNDARY_SEQUENCE_EVENT_TYPES = new Set(
  [...SEQUENCE_ORDER_EVENT_TYPES].filter(
    (type) => type !== "provider_connected" && type !== "provider_disconnected",
  ),
);

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](b):
// native-provider-recovery.ts's `readStatus` calls `get_operation_status`
// for every pre-disconnect task during a REAL self-reconnect recovery
// (:1690-1700) -- a genuine, compliant read, never a "redo" of the
// mutation itself. Its own apiObservations entry's `receipt_sha256` will
// naturally match the SAME already-completed operation it is reading the
// status of (it is reporting on that operation, not re-executing it), so
// these read-only reconciliation tools must never count towards an
// "old operation redispatched" violation.
const READ_ONLY_RECONCILIATION_TOOL_NAMES = new Set([
  "get_operation_status",
  "get_booking",
  "list_bookings",
]);
// Preparing/presenting a draft or resolving a location does NOT commit a
// domain mutation. Re-preparing an uncommitted draft after reconnect (e.g.
// VA-R06's expired second booking) must not false-fail
// old_operation_not_redispatched_after_reconnect.
const PREPARATION_ONLY_TOOL_NAMES = new Set([
  "prepare_booking",
  "prepare_booking_change",
  "prepare_booking_cancellation",
  "prepare_customer_case",
  "prepare_refund",
  "prepare_callback",
  "present_confirmation",
  "resolve_location",
]);
const NON_COMMIT_DECISIONS = new Set(["reject", "correct", "unclear"]);
const NON_COMMIT_STATUSES = new Set(["rejected", "corrected", "unclear"]);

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
// api-observer-proxy.mjs's projectToolExecutionRequest only ever sets
// `session_sha256` from a genuine voice session id (hashOpaqueId of the real
// path-segment sessionId) -- never forged. This is the API's own notion of
// "same live session", independent of the provider wire's connection_sha256.
function hasValidSessionHash(obs) {
  return isHexDigest(obs.session_sha256);
}

// A tool_dispatched/api_response_received marker's correlation_sha256 can
// coincidentally equal this call's digest via live-observation-bridge.mjs's
// session-scoped fallback for a request from an ENTIRELY DIFFERENT
// connection generation than the one the bound apiObservations entry
// witnessed. Such a marker is not proof of THIS call's order or binding --
// it must only participate in cross-side ordering/binding once its OWN
// `generation` genuinely equals obs's own genuine generation; otherwise it
// is simply absent for this call's purposes (never itself a violation).
function isGenerationBoundToObservation(row, obs) {
  return (
    row !== undefined &&
    obs !== undefined &&
    hasValidGeneration(obs) &&
    typeof row.event.generation === "number" &&
    Number.isSafeInteger(row.event.generation) &&
    row.event.generation === obs.generation
  );
}

// Per-FIELD validity (not per-ROW validity): `connection_sha256` and
// `provider_turn_sha256` must be genuine sha256 hex digests (never merely
// non-empty -- a value like " " or "turn-1" was never produced by
// native-provider-observation.ts's `digest()`), and `sequence` must be a
// positive safe integer (the real per-connection counter starts at 1, never
// 0 or negative). These are checked per FIELD, independently of each other
// and of any sibling row in the same call group, so a row failing just ONE
// field (e.g. `sequence`) never hides a genuine conflict, or a genuine tool
// match for the API-outcome check, on a DIFFERENT field that row still
// genuinely carries (e.g. a MAX_BINDINGS-evicted tool_result_sent with no
// bound tool_name/turn still carries its own real connection_sha256, and a
// row missing only `sequence` still proves its own real tool_name).
function hasValidSequence(event) {
  return Number.isSafeInteger(event.sequence) && event.sequence > 0;
}
function hasValidConnection(event) {
  return isHexDigest(event.connection_sha256);
}
function hasValidWireTurn(event) {
  return isHexDigest(event.provider_turn_sha256);
}
function hasValidToolNameField(event) {
  return typeof event.tool_name === "string" && event.tool_name.length > 0;
}
function hasValidEventId(event) {
  return isHexDigest(event.event_id_sha256);
}
// native-provider-observation.ts's emit() always stamps the connection's
// own fixed `provider` (hosted-native-websocket.ts's HostedNativeVoiceTarget
// -- "openai" or "gemini_vertex") on every wire row. A genuinely present
// provider is itself evidence of which real worker connection produced the
// row; it is only ever checked against the run's own expected wire
// provider, never against a sibling row's provider directly (that is
// already covered by requiring every row to independently match the SAME
// expected value).
function hasValidProviderField(event) {
  return typeof event.provider === "string" && event.provider.length > 0;
}
// The D2 harness's own two provider identifiers ("openai_realtime" /
// "gemini_live") are never byte-equal to native-provider-observation.ts's
// wire-level provider ("openai" / "gemini_vertex") -- this is the ONLY
// place that mapping is made, so a caller must never compare `provider`
// (the run-level value passed into evaluateAllCases) directly against a
// wire row's own `event.provider`.
function expectedWireProviderFor(runProvider) {
  return runProvider === "gemini_live" ? "gemini_vertex" : "openai";
}

// native-provider-observation.ts:83-102 retains a replayed
// response.function_call_arguments.done frame verbatim on the wire
// (openai-realtime-duplex-session.ts:922-930,982-990 only dedupes which
// one actually triggers dispatch, by ignoring a repeated event_id for
// EXECUTION purposes -- the observation layer itself emits both). A second
// arguments_complete/tool_result_sent row for a call is therefore not
// automatically a contamination/duplicate-dispatch violation: it may be the
// provider replaying the SAME underlying completion. That is only provable
// when every row in the group shares this call's own connection, turn and
// tool (the ordinary per-field/per-group checks already enforce those
// elsewhere) AND an identical, genuine event_id_sha256, AND each row's own
// `sequence` strictly increases in the order the rows were witnessed
// (array position) -- a replay the real transport sent later must carry a
// later sequence number on the same socket, never an equal or earlier one.
// Any row whose event_id differs (a genuinely separate completion, not a
// replay) or whose sequence does not strictly increase falls through to the
// ordinary duplicate-stage violation below. When verified, only the FIRST
// occurrence (lowest index) is used for every subsequent lookup/order
// check -- `rows.find(...)` elsewhere already returns that first row, so no
// other change is needed to validate order against the first completion.
//
// This replay exemption applies ONLY to arguments_complete. The `sent`
// side of native-provider-observation.ts:105-129 (tool_result_sent) never
// projects an event_id at all, so a second tool_result_sent row is never
// provably the provider replaying the same send -- it is always a witnessed
// duplicate dispatch, even when a caller attaches a value to
// `event_id_sha256` that happens to look genuine (that field was simply
// never real-world possible on this stage).
function isVerifiedStageReplayGroup(rows) {
  if (rows.length < 2) return false;
  const sorted = [...rows].sort((a, b) => a.index - b.index);
  const [{ event: firstEvent }] = sorted;
  if (
    firstEvent.event_type !== "arguments_complete" ||
    !hasValidConnection(firstEvent) ||
    !hasValidWireTurn(firstEvent) ||
    !hasValidToolNameField(firstEvent) ||
    !hasValidEventId(firstEvent)
  ) {
    return false;
  }
  for (let i = 0; i < sorted.length; i += 1) {
    const { event } = sorted[i];
    if (
      event.connection_sha256 !== firstEvent.connection_sha256 ||
      event.provider_turn_sha256 !== firstEvent.provider_turn_sha256 ||
      event.tool_name !== firstEvent.tool_name ||
      event.event_id_sha256 !== firstEvent.event_id_sha256
    ) {
      return false;
    }
    if (i > 0) {
      const prevEvent = sorted[i - 1].event;
      if (!hasValidSequence(prevEvent) || !hasValidSequence(event)) {
        return false;
      }
      if (!(event.sequence > prevEvent.sequence)) return false;
    }
  }
  return true;
}

// Composite "fully bound" checks -- used ONLY to gate a PASS (every field a
// stage is contractually required to carry must be genuinely present), never
// for identity/contamination comparisons or for resolving `toolName`, which
// use the decoupled per-field checks above so a missing field on one row can
// never mask an already-witnessed conflict or dispatch outcome on another.
function hasRequiredDeltaFields(event) {
  return (
    hasValidConnection(event) &&
    hasValidSequence(event) &&
    hasValidWireTurn(event) &&
    hasValidProviderField(event)
  );
}
function hasRequiredBoundFields(event) {
  return hasRequiredDeltaFields(event) && hasValidToolNameField(event);
}

// `sequence` is the authoritative per-connection ordering signal from the
// real transport, but native-provider-observation.ts's counter is only ever
// comparable WITHIN the same socket -- a value from a different connection
// is a different counter entirely, so two rows can only be sequence-compared
// when BOTH carry a genuine, EQUAL, valid connection_sha256 (never merely
// "both have some valid connection"). Array position (`index`) is only the
// order the caller happened to list events in. The sequence cross-check is
// skipped entirely -- never counted as a violation, nor as proof of
// correctness -- unless both the connection and sequence preconditions hold;
// a zero, negative, or missing sequence, or a missing/mismatched connection,
// on either side is not a real ordering signal (e.g. a corrupted 0, or a
// second socket's own restarted counter, must never be compared as if it
// legitimately preceded a real sequence number on a DIFFERENT connection).
// Array position alone remains authoritative regardless of whether the
// sequence check runs.
function sequenceDisagreesWithIndex(earlier, later) {
  if (!hasValidSequence(earlier.event) || !hasValidSequence(later.event)) {
    return false;
  }
  if (
    !hasValidConnection(earlier.event) ||
    !hasValidConnection(later.event) ||
    earlier.event.connection_sha256 !== later.event.connection_sha256
  ) {
    return false;
  }
  return !(earlier.event.sequence < later.event.sequence);
}
function violatesOrder(before, after) {
  if (!(before.index < after.index)) return true;
  return sequenceDisagreesWithIndex(before, after);
}

function evaluateArgumentDispatchBinding(
  caseId,
  caseEvents,
  apiObservations = [],
  expectedWireProvider = "openai",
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

  const indexedEvents = caseEvents.map((event, index) => ({ event, index }));

  // Provider-wire rows (argument_delta / arguments_complete /
  // tool_result_sent), grouped by the call id THEY genuinely carry.
  const providerRowsByCall = new Map();
  indexedEvents.forEach(({ event, index }) => {
    if (!PROVIDER_CALL_STAGES.has(event.event_type)) return;
    if (!isHexDigest(event.call_id_sha256)) return;
    const bucket = providerRowsByCall.get(event.call_id_sha256) ?? [];
    bucket.push({ event, index });
    providerRowsByCall.set(event.call_id_sha256, bucket);
  });

  // Genuine apiObservations tool_execution entries, grouped by the call id
  // THEY genuinely carry on their OWN `call_id_sha256` -- never derived from
  // a bridge marker's `correlation_sha256`, which can be a session-scoped
  // fallback that coincidentally equals a call's digest without the backend
  // ever having dispatched that call.
  const apiRowsByCall = new Map();
  for (const obs of apiObservations) {
    if (!obs || obs.kind !== "tool_execution") continue;
    if (obs.case_id !== caseId) continue;
    if (!isHexDigest(obs.call_id_sha256)) continue;
    const bucket = apiRowsByCall.get(obs.call_id_sha256) ?? [];
    bucket.push(obs);
    apiRowsByCall.set(obs.call_id_sha256, bucket);
  }

  const callIds = new Set([
    ...providerRowsByCall.keys(),
    ...apiRowsByCall.keys(),
  ]);

  const anyCorrelatedEvidence = callIds.size > 0;

  // The real transport's per-connection `sequence` counter is a single,
  // ever-increasing count across EVERY wire frame on that socket -- not
  // scoped to any one call, and not scoped to the three call-bearing
  // stages either: native-provider-observation.ts's `emit()` (:72-81)
  // increments and stamps this same counter on response_created/
  // response_done rows too. A call-grouped check can only ever compare a
  // call's own rows against each other, so two different calls splicing
  // their own, individually-consistent rows into a single socket's
  // timeline out of their real relative order (e.g. swapping which call's
  // row the caller listed first, or two calls' rows merely colliding on
  // the same sequence number) would never be visible from inside either
  // call's own group -- and a byte-identical replay (still a legitimate
  // same-call, same-stage replay on its own terms) engineered to collide
  // with a DIFFERENT call's later row is likewise invisible to a per-call
  // check. Likewise, a response_created/response_done row's own sequence
  // colliding with, or reordered against, a call-bearing row on the SAME
  // connection would be invisible too if only D/C/S rows were scanned,
  // since neither a call-less row nor a call's own group ever sees the
  // other. This groups every D/C/S AND response_created/response_done row
  // that genuinely carries BOTH a valid connection_sha256 and a valid
  // sequence by connection ALONE (never by call, and BEFORE any per-call
  // grouping, replay exemption, or duplicate-stage dedup runs), sorted by
  // the order the caller listed them in, and requires sequence to strictly
  // increase. A missing/invalid connection or sequence on either side is
  // simply excluded, never inferred as a reversal; a different socket
  // reusing the same sequence number, and ordinary gaps between sequence
  // numbers, are both unaffected.
  const sequencedRowsByConnection = new Map();
  indexedEvents.forEach(({ event, index }) => {
    if (!SEQUENCE_ORDER_EVENT_TYPES.has(event.event_type)) return;
    if (!hasValidConnection(event) || !hasValidSequence(event)) return;
    const bucket = sequencedRowsByConnection.get(event.connection_sha256) ?? [];
    bucket.push({ event, index });
    sequencedRowsByConnection.set(event.connection_sha256, bucket);
  });
  let sawCrossCallSequenceViolation = false;
  for (const bucket of sequencedRowsByConnection.values()) {
    const sorted = [...bucket].sort((a, b) => a.index - b.index);
    for (let i = 1; i < sorted.length; i += 1) {
      if (!(sorted[i].event.sequence > sorted[i - 1].event.sequence)) {
        sawCrossCallSequenceViolation = true;
        break;
      }
    }
    if (sawCrossCallSequenceViolation) break;
  }

  // Codex round-16 finding 1 (extended by Gemini round-17 finding 3):
  // native-provider-observation.ts:197-217 never projects ANY of its 8 event
  // types before its OWN connection's provider_connected row, and a
  // provider_disconnected row -- regardless of `termination` ("close" OR
  // "error") -- clears the binding and stops projecting immediately, so no
  // frame of any kind (not just the three provider-call stages) can
  // genuinely arrive at or after it either. The real adapter also hands out
  // provider_connected/provider_disconnected exactly ONCE per real socket
  // lifetime: a connection_sha256 seeing a SECOND open or close row, or a
  // close row at or before its own connection's open row, could never have
  // happened on one genuine socket and is itself a violation, not merely
  // something the window check below should silently prefer one of. The
  // strict-increase scan above only catches a REVERSAL in `sequence` order;
  // a result arriving at a HIGHER sequence than a disconnect that itself
  // sits at a lower, still-increasing sequence (or a delta at a lower
  // sequence than the connect that still precedes it in array position) is
  // monotonically "in order" by that scan alone and so was invisible to it.
  // This is checked by `sequence` ALONE against the connection's own
  // open/close rows -- never inferred from array position, and never
  // requiring either boundary row to be present at all (a call group with
  // no known open/close boundary for its connection is unaffected, as is a
  // genuinely different connection, or evidence that is purely post-
  // disconnect API-side only).
  const connectionOpenSequence = new Map();
  const connectionCloseSequence = new Map();
  let sawProjectionWindowViolation = false;
  indexedEvents.forEach(({ event }) => {
    if (!hasValidConnection(event) || !hasValidSequence(event)) return;
    if (event.event_type === "provider_connected") {
      if (connectionOpenSequence.has(event.connection_sha256)) {
        sawProjectionWindowViolation = true;
      } else {
        connectionOpenSequence.set(event.connection_sha256, event.sequence);
      }
    } else if (event.event_type === "provider_disconnected") {
      if (connectionCloseSequence.has(event.connection_sha256)) {
        sawProjectionWindowViolation = true;
      } else {
        connectionCloseSequence.set(event.connection_sha256, event.sequence);
      }
    }
  });
  for (const [connection, closeSeq] of connectionCloseSequence) {
    const openSeq = connectionOpenSequence.get(connection);
    if (openSeq !== undefined && !(closeSeq > openSeq)) {
      sawProjectionWindowViolation = true;
    }
  }
  indexedEvents.forEach(({ event }) => {
    if (!NON_BOUNDARY_SEQUENCE_EVENT_TYPES.has(event.event_type)) return;
    if (!hasValidConnection(event) || !hasValidSequence(event)) return;
    const openSeq = connectionOpenSequence.get(event.connection_sha256);
    if (openSeq !== undefined && !(event.sequence > openSeq)) {
      sawProjectionWindowViolation = true;
    }
    const closeSeq = connectionCloseSequence.get(event.connection_sha256);
    if (closeSeq !== undefined && !(event.sequence < closeSeq)) {
      sawProjectionWindowViolation = true;
    }
  });

  // Codex round-16 finding 2 support: response_created/response_done rows
  // (RESPONSE_LEVEL_EVENT_ID_TYPES), grouped by connection, for the stale-
  // completion check further below. Only rows carrying a genuine connection,
  // sequence AND provider_turn_sha256 participate -- a row missing any of
  // those is simply excluded, never inferred as a boundary.
  const responseLevelRowsByConnection = new Map();
  indexedEvents.forEach(({ event, index }) => {
    if (!RESPONSE_LEVEL_EVENT_ID_TYPES.has(event.event_type)) return;
    if (!hasValidConnection(event) || !hasValidSequence(event)) return;
    if (!isHexDigest(event.provider_turn_sha256)) return;
    const bucket =
      responseLevelRowsByConnection.get(event.connection_sha256) ?? [];
    bucket.push({ event, index });
    responseLevelRowsByConnection.set(event.connection_sha256, bucket);
  });

  // Gemini round-17 finding 2a (replaces the Codex round-16 finding 3a
  // per-call check): native-provider-observation.ts's wire turn is
  // hash(connection:response_id) -- purely a wire-level fact -- so a
  // genuine wire-turn digest can never legitimately repeat on a DIFFERENT
  // connection_sha256, independently of whether either call ever produced a
  // matching apiObservations entry. The old check only compared a call
  // group's own wireTurn against a DIFFERENT call's wireTurn once BOTH calls
  // happened to carry a genuine apiObservations provider_turn_sha256 of
  // their own; a call whose apiObservations entry lacked that field, had no
  // apiObservations entry at all, or was never tied to any callId to begin
  // with (a call-less response_created/response_done row), could silently
  // supply the ORIGINAL half of a transplanted wire turn with the conflict
  // never checked. Scanned across EVERY wire-level row in the whole case
  // (PROVIDER_CALL_STAGES and RESPONSE_LEVEL_EVENT_ID_TYPES alike), keyed on
  // the wire turn's own value alone -- never through apiObservations, and
  // never compared against the API-side turn.
  const connectionByWireTurn = new Map();
  let sawWireTurnConnectionConflict = false;
  indexedEvents.forEach(({ event }) => {
    if (
      !PROVIDER_CALL_STAGES.has(event.event_type) &&
      !RESPONSE_LEVEL_EVENT_ID_TYPES.has(event.event_type)
    ) {
      return;
    }
    if (!hasValidConnection(event) || !hasValidWireTurn(event)) return;
    const wireTurn = event.provider_turn_sha256;
    const connection = event.connection_sha256;
    const priorConnectionForWireTurn = connectionByWireTurn.get(wireTurn);
    if (
      priorConnectionForWireTurn !== undefined &&
      priorConnectionForWireTurn !== connection
    ) {
      sawWireTurnConnectionConflict = true;
    } else {
      connectionByWireTurn.set(wireTurn, connection);
    }
  });

  // openai-realtime-duplex-session.ts:922-930,982-990 dedupes incoming wire
  // frames STRICTLY by `event_id`, on the connection as a whole, regardless
  // of which call, stage, OR FRAME TYPE a later frame reusing that id
  // claims to belong to -- the real adapter emits `duplicate_event_ignored`
  // and never acts on it a second time. A delta/complete row whose
  // event_id_sha256 is ALSO carried by a DIFFERENT call's delta/complete
  // row on the SAME connection is therefore never provably the genuine
  // frame it claims to be: one of the two is the duplicate the real
  // adapter would have discarded, and this evaluator cannot tell which, so
  // neither can be trusted as proof of its claimed call's own
  // delta/complete. The SAME is true for the SAME call's own argument_delta
  // and arguments_complete sharing one event_id: a genuine delta frame and
  // a genuine done frame are two DIFFERENT wire messages and so can never
  // legitimately share one event_id even for the same call -- one event_id
  // corresponds to exactly one real frame, so a done row reusing a delta's
  // id is the ignored duplicate (0 real dispatches), not a second genuine
  // stage for the same call. The same is true when a call-less
  // response_created/response_done row (RESPONSE_LEVEL_EVENT_ID_TYPES --
  // see above) carries the SAME event_id as a delta/complete row: that row
  // has no call of its own to collide with, but it still occupies the
  // connection's single event_id namespace, so a later delta/complete
  // reusing it would, on the real wire, have been the ignored duplicate
  // rather than a genuinely dispatched frame. Each row's identity for this
  // check is therefore its (call_id_sha256, event_type) pair when the stage
  // genuinely carries a call id, or a shared call-less marker when the row
  // is response_created/response_done -- so two DIFFERENT calls' rows, AND
  // the SAME call's delta vs. complete, are both still compared against
  // each other exactly as before, while multiple rows of the SAME stage for
  // the SAME call (a genuine same-stage replay) remain unaffected. This is
  // checked by (connection, event_id) identity ALONE, across every call AND
  // every response-level row in the case -- never scoped to one call's own
  // group, which only ever compares a row against its OWN call's siblings
  // and so can never see a DIFFERENT call (or a call-less response row)
  // quietly reusing the same event id. tool_result_sent never projects a
  // genuine event_id at all (see isVerifiedStageReplayGroup above) and is
  // excluded here for the same reason. A missing/invalid connection or
  // event_id on either side is excluded, never inferred as a conflict; the
  // SAME call replaying its OWN event_id for the SAME stage, multiple
  // response_created/response_done rows sharing an event_id with each
  // other, and the same event id coincidentally reused on a DIFFERENT
  // connection, are all unaffected.
  const CALL_LESS_EVENT_IDENTITY = Symbol("call_less_event_identity");
  // Shared with the session-scoped reconnect check further below: a row's
  // identity for event_id-collision purposes is always its own
  // (call_id_sha256, event_type) pair (when the stage genuinely carries a
  // call id) or the shared call-less marker (response_created/
  // response_done) -- independent of which scope (connection, or a proven
  // session spanning several connections) the two colliding rows are
  // compared within.
  function wireEventIdentity(event) {
    if (!hasValidConnection(event) || !hasValidEventId(event)) {
      return undefined;
    }
    if (EVENT_ID_BEARING_STAGES.has(event.event_type)) {
      if (!isHexDigest(event.call_id_sha256)) return undefined;
      return `${event.call_id_sha256}:${event.event_type}`;
    }
    if (RESPONSE_LEVEL_EVENT_ID_TYPES.has(event.event_type)) {
      return CALL_LESS_EVENT_IDENTITY;
    }
    return undefined;
  }
  const callIdsByConnectionEventId = new Map();
  indexedEvents.forEach(({ event }) => {
    const identity = wireEventIdentity(event);
    if (identity === undefined) return;
    const key = `${event.connection_sha256}:${event.event_id_sha256}`;
    const bucket = callIdsByConnectionEventId.get(key) ?? new Set();
    bucket.add(identity);
    callIdsByConnectionEventId.set(key, bucket);
  });
  let sawConflictedEventIdentity = false;
  for (const bucket of callIdsByConnectionEventId.values()) {
    if (bucket.size > 1) {
      sawConflictedEventIdentity = true;
      break;
    }
  }

  let sawOrderViolation =
    sawCrossCallSequenceViolation || sawProjectionWindowViolation;
  let sawContamination = sawConflictedEventIdentity;
  let sawApiDispatchViolation = false;
  let sawBindingIdentityConflict = sawWireTurnConnectionConflict;
  let validPassGroup = false;
  let anyBoundSuccessfulDispatchWitnessed = false;

  // Cross-CALL-GROUP identity bindings, proven independently within each
  // call's own group above but never compared against a DIFFERENT call's
  // group until now. openai-realtime-duplex-session.ts only ever hands out
  // a new connection_sha256 together with an incremented generation on
  // reconnect (:392-427,473-476,825-826) -- within one live session, a
  // single wire connection can never genuinely correspond to two different
  // generations, nor can a single (session, generation) pair genuinely
  // correspond to two different sockets. Likewise, native-provider-
  // observation.ts's wire turn is hash(connection:response_id) and
  // api-observer-proxy.mjs's API turn is hash(response_id) (:62-81,154-175,
  // 141-189) -- two different hashes of related but non-identical inputs
  // that must NEVER be byte-compared directly, but whose OWN internal
  // equality must still agree: the SAME wire turn under the SAME connection
  // can only ever have come from one response_id, so it cannot genuinely
  // correspond to two different API turns, and two DIFFERENT wire turns
  // under that same connection cannot genuinely correspond to the same API
  // turn. Each map's key includes every dimension the invariant genuinely
  // needs to stay unambiguous: `connectionGenerationByConnection` (forward:
  // connection -> generation) is keyed on connection ALONE -- a
  // connection_sha256 is already a genuine, globally-unique real-socket
  // identity on its own, so it never needs a session to disambiguate it, and
  // gating it on session besides would let an omitted session_sha256 on
  // either side erase an already-proven two-generations-on-one-socket
  // contradiction. `connectionBySessionGeneration` (reverse:
  // session+generation -> connection) genuinely needs the session component,
  // because a bare generation NUMBER is only unique WITHIN one session (a
  // different session's own counter can legitimately restart from 1). This
  // asymmetry means an unrelated normal reconnect (new connection AND new
  // generation), a normal turn change (new wire turn AND new API turn), or
  // the same generation number reused by a different session never collides
  // with a prior entry -- only a genuine, already-proven contradiction on
  // the SAME key does.
  //
  // `sessionByConnection` is keyed on connection ALONE too (no session or
  // generation component): native-voice-route.ts opens exactly one duplex
  // socket per sessionId (:2065-2118), so a single real wire connection can
  // never genuinely belong to two different API sessions regardless of what
  // generation number either side happens to report. This is a SEPARATE
  // invariant from connectionBySessionGeneration below (which keys on
  // session+generation and so can never, on its own, notice two call groups
  // that each supply a DIFFERENT session for the SAME connection -- changing
  // the session changes every key that includes it, hiding the
  // contradiction).
  const sessionByConnection = new Map();
  const connectionGenerationByConnection = new Map();
  const connectionBySessionGeneration = new Map();
  const apiTurnByConnectionWireTurn = new Map();
  const wireTurnByConnectionApiTurn = new Map();
  // Gemini round-17 finding 2b support: collected here (per call, gated
  // only on this call's OWN apiObservations entry carrying a genuine
  // provider_turn_sha256) and resolved into the generation<->session<->
  // apiTurn conflict check AFTER the loop ends, using the connection-wide
  // `sessionByConnection`/`connectionGenerationByConnection` aggregates
  // populated below -- never from this single row's own session/generation
  // fields. See the aggregate pass after this loop.
  const sessionApiTurnConnectionBindings = [];

  // Cross-call API-response-vs-apiObservations ordering evidence: one entry
  // per call whose apiObservations record AND api_response_received bridge
  // marker are both genuinely bound to each other (same generation-binding
  // rule as `responseRow` itself). api-observer-proxy.mjs's
  // projectToolExecutionObservation is only ever produced inside the SAME
  // synchronous onApiObservation call that live-observation-bridge.mjs uses
  // to append this call's api_response_received marker (:198-224,533-538) --
  // the relative order two calls' apiObservations entries were appended in
  // the `apiObservations` array is therefore never free to disagree with the
  // relative order their own api_response_received markers were actually
  // witnessed on the timeline, regardless of which call was dispatched
  // first.
  const crossCallApiResponseOrder = [];

  for (const callId of callIds) {
    const rows = providerRowsByCall.get(callId) ?? [];
    const callScopedApi = apiRowsByCall.get(callId) ?? [];

    const hasDuplicateStage = DEDUPE_SENSITIVE_PROVIDER_STAGES.some((stage) => {
      const stageRows = rows.filter(({ event }) => event.event_type === stage);
      if (stageRows.length <= 1) return false;
      return !isVerifiedStageReplayGroup(stageRows);
    });
    if (hasDuplicateStage) {
      sawContamination = true;
      continue;
    }

    // Per-FIELD identity checks (not per-ROW validity): a row failing one
    // field (e.g. `sequence`) must never hide a genuine conflict on a
    // DIFFERENT field that row still genuinely carries -- e.g. a
    // tool_result_sent from a different connection that never saw this
    // call's arguments_complete still carries its own real
    // connection_sha256 (even though it lacks tool_name/turn), and that
    // must still be compared against this call's other rows.
    const connectionIds = new Set(
      rows
        .filter(({ event }) => hasValidConnection(event))
        .map(({ event }) => event.connection_sha256),
    );
    const turnIds = new Set(
      rows
        .filter(({ event }) => hasValidWireTurn(event))
        .map(({ event }) => event.provider_turn_sha256),
    );
    const toolNames = new Set(
      rows
        .filter(
          ({ event }) =>
            event.event_type !== "argument_delta" &&
            hasValidToolNameField(event),
        )
        .map(({ event }) => event.tool_name),
    );
    // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F2]: a wire
    // row genuinely carrying a provider different from this run's OWN
    // expected wire provider (e.g. a 'gemini_vertex' row spliced into an
    // 'openai_realtime' run) is itself proof this call group was never a
    // single genuine connection of the provider actually under test --
    // checked by the same per-FIELD identity pattern as connectionIds/
    // turnIds/toolNames above (a row missing the field entirely is simply
    // excluded, never inferred as a mismatch).
    const providerValues = new Set(
      rows
        .filter(({ event }) => hasValidProviderField(event))
        .map(({ event }) => event.provider),
    );
    const inconsistentContext =
      connectionIds.size > 1 ||
      turnIds.size > 1 ||
      toolNames.size > 1 ||
      providerValues.size > 1 ||
      (providerValues.size === 1 && !providerValues.has(expectedWireProvider));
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

    // A verified argument_delta replay (an identical, genuine event_id_sha256
    // shared with an EARLIER delta row in this group -- the wire-sequence
    // check above already proved its sequence is not out of order) is the
    // provider re-emitting the SAME chunk, not a new fragment: it must not
    // itself be required to precede `arguments_complete` a second time, or
    // a chunk that is legitimately re-observed after dispatch (or even after
    // the result) would be misread as a late/new delta arriving too late.
    // Only the FIRST occurrence of each distinct event_id participates in
    // the cross-stage order check below -- exactly like `completeRow`'s
    // first-occurrence lookup. A delta with no event_id, or a genuinely new
    // event_id never seen before in this group, is NOT provably a replay of
    // anything and still participates normally, so a genuinely new chunk
    // arriving out of order still fails, and genuine multi-segment deltas
    // are unaffected.
    const seenDeltaEventIds = new Set();
    const orderRelevantDeltaRows = deltaRows.filter(({ event }) => {
      const eventId = event.event_id_sha256;
      if (!isHexDigest(eventId)) return true;
      if (seenDeltaEventIds.has(eventId)) return false;
      seenDeltaEventIds.add(eventId);
      return true;
    });

    // ---- Hard violation checks: these must run on whatever stages ARE
    // present regardless of a missing delta or a sibling row's missing
    // fields -- a witnessed duplicate dispatch, reordering, or failed API
    // outcome is conclusive evidence on its own and must never be gated
    // behind "is this call's evidence otherwise complete enough to pass".

    // Duplicate/ambiguous apiObservations for this call's case+call identity
    // -- checked by identity alone, BEFORE filtering by tool_name or
    // generation, and BEFORE trusting any bridge marker, so a second
    // dispatch for the same call (even under a different tool_name) can
    // never be skipped by a later filter, and a call group with no
    // provider-wire rows at all can still be judged on apiObservations
    // alone.
    if (callScopedApi.length > 1) {
      sawApiDispatchViolation = true;
      continue;
    }

    // tool_dispatched/api_response_received markers are trusted as evidence
    // for THIS call only once a single genuine apiObservations entry has
    // already proved the backend formally dispatched for this exact call
    // id. A bare correlation_sha256 match is not sufficient on its own: when
    // a request carried no call id, live-observation-bridge.mjs falls back
    // to a session-scoped hash that can coincidentally equal this call's
    // digest (the same raw string, hashed the same way) without the backend
    // ever having dispatched THIS call -- an apiObservations entry with no
    // call_id_sha256 of its own never lands in callScopedApi, so such a
    // marker's correlation is never trusted here, for either a pass or a
    // violation.
    const trustBridgeMarkers = callScopedApi.length === 1;
    const allDispatchForCall = trustBridgeMarkers
      ? indexedEvents.filter(
          ({ event }) =>
            event.event_type === "tool_dispatched" &&
            event.correlation_sha256 === callId,
        )
      : [];
    const allResponseForCall = trustBridgeMarkers
      ? indexedEvents.filter(
          ({ event }) =>
            event.event_type === "api_response_received" &&
            event.correlation_sha256 === callId,
        )
      : [];
    // Ambiguity (more than one marker of the same kind correlating to this
    // call) is checked by correlation identity ALONE, before any generation
    // filtering, so a second dispatch/response for the same call can never
    // be dropped by the generation-binding step below.
    if (allDispatchForCall.length > 1 || allResponseForCall.length > 1) {
      sawApiDispatchViolation = true;
      continue;
    }

    // Resolve the single candidate apiObservations entry for this call
    // (identity already deduped above) up front -- both the order check and
    // the API-outcome check below need it.
    const obs = callScopedApi[0];

    // A correlating marker is only trusted for cross-side ordering/binding
    // once its OWN `generation` genuinely equals the bound apiObservations
    // entry's genuine generation; a correlation that cannot be bound to that
    // generation (e.g. a session-scoped fallback that coincidentally matches
    // this call's digest from a DIFFERENT generation's request) is simply
    // absent for this call's purposes -- never proof of this call's order,
    // and never itself a violation.
    const rawDispatchRow = allDispatchForCall[0];
    const rawResponseRow = allResponseForCall[0];
    const dispatchRow = isGenerationBoundToObservation(rawDispatchRow, obs)
      ? rawDispatchRow
      : undefined;
    const responseRow = isGenerationBoundToObservation(rawResponseRow, obs)
      ? rawResponseRow
      : undefined;

    if (obs !== undefined && responseRow !== undefined) {
      crossCallApiResponseOrder.push({
        obsIndex: apiObservations.indexOf(obs),
        responseIndex: responseRow.index,
      });
    }

    // Every pairwise ordering constraint among whatever stages are already
    // present, checked before gating on completeness -- a witnessed
    // reordering must never be hidden behind a stage that never arrived
    // (or a stage whose fields were never genuinely bound, or an untrusted
    // bridge marker). Same-rank rows (multiple argument_delta chunks) are
    // compared too: their own `sequence` numbers must still agree with the
    // order they were witnessed in, even though neither one is "required"
    // to precede the other by stage.
    const slots = [
      ...orderRelevantDeltaRows.map((row) => ({ rank: -1, row })),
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
    // Codex round-16 finding 2 (rewritten for Gemini round-17 finding 1):
    // openai-realtime-duplex-session.ts:999-1013,1037-1066,1092-1094,1155-
    // 1169 and native-voice-route.ts:1224-1265 track a single active-response
    // turn per connection: a response_created for a turn not already known
    // makes it the active turn; a response_created for an ALREADY-known turn
    // (a replay) never reactivates it; a response_done closes its own turn
    // permanently and clears the active turn only if that turn was still the
    // active one. arguments_complete is discarded as stale_response_ignored
    // (0 real API dispatches) unless its own turn is the CURRENTLY active
    // turn at the moment it is submitted. The previous version only ever
    // consulted the SINGLE response-level row nearest (by `sequence`) before
    // completion, which missed staleness whenever an intervening OTHER
    // turn's row sat between the real cause and the completion (e.g. two
    // full create/done cycles for unrelated turns after this turn's own
    // response_done), and never caught a completion submitted before its
    // turn's response_created had even arrived yet (the real adapter has no
    // active response at all for an unknown turn, so there is nothing to
    // submit against). This replays every response-level row on the SAME
    // connection in ascending `sequence` order to reconstruct the real
    // active/known/closed state as of this completion's own sequence, plus
    // a turn's OWN first response_created sequence (checked across the
    // WHOLE connection, not just rows preceding completion) to catch a
    // completion submitted before its turn ever opened. Never requires a
    // response-level row to exist at all (a completion with no response-
    // level rows on its connection is unaffected), and a response-level row
    // witnessed AFTER this completion never contributes to the state replay
    // (the real scheduler can still dispatch and return a result after the
    // turn later finishes normally).
    let completionIsStale = false;
    if (
      completeRow !== undefined &&
      hasValidConnection(completeRow.event) &&
      hasValidSequence(completeRow.event) &&
      isHexDigest(completeRow.event.provider_turn_sha256)
    ) {
      const completeTurn = completeRow.event.provider_turn_sha256;
      const completeSeq = completeRow.event.sequence;
      const candidates = [
        ...(responseLevelRowsByConnection.get(
          completeRow.event.connection_sha256,
        ) ?? []),
      ].sort(
        (a, b) => a.event.sequence - b.event.sequence || a.index - b.index,
      );

      const firstCreatedSeqForCompleteTurn = candidates.find(
        ({ event }) =>
          event.event_type === "response_created" &&
          event.provider_turn_sha256 === completeTurn,
      )?.event.sequence;

      if (
        firstCreatedSeqForCompleteTurn !== undefined &&
        firstCreatedSeqForCompleteTurn > completeSeq
      ) {
        completionIsStale = true;
      } else {
        const knownTurns = new Set();
        const closedTurns = new Set();
        let activeTurn;
        for (const { event: candidateEvent } of candidates) {
          if (!(candidateEvent.sequence < completeSeq)) continue;
          const candidateTurn = candidateEvent.provider_turn_sha256;
          if (candidateEvent.event_type === "response_created") {
            if (knownTurns.has(candidateTurn)) continue;
            knownTurns.add(candidateTurn);
            activeTurn = candidateTurn;
          } else if (candidateEvent.event_type === "response_done") {
            closedTurns.add(candidateTurn);
            if (activeTurn === candidateTurn) activeTurn = undefined;
          }
        }
        completionIsStale =
          closedTurns.has(completeTurn) ||
          (knownTurns.size > 0 && activeTurn !== completeTurn);
      }
    }

    if (orderViolationHere || completionIsStale) {
      sawOrderViolation = true;
      continue;
    }

    // `obsIsGenuine` requires BOTH a genuine generation AND a genuine
    // provider_turn_sha256 -- used below ONLY for the toolName match that
    // gates a PASS. It is deliberately NOT used to decide whether this
    // call's apiObservations entry recorded a failure (see the
    // status_code/outcome/error_code check further below, which only needs
    // `obs` to exist), nor for any of the cross-call binding checks (see
    // next).
    const obsIsGenuine =
      obs !== undefined && hasValidGeneration(obs) && hasValidProviderTurn(obs);
    // Decoupled per-field genuineness for the cross-call binding checks
    // below: connection<->session, connection<->generation, and
    // connection+wireTurn<->apiTurn are each facts the backend proves
    // independently of whether THIS call's apiObservations entry ALSO
    // carries the other two fields. api-observer-proxy.mjs's turn
    // projection (:158-174) excludes the per-call `resp_${callId}` default
    // -- a call whose real request simply never carried a distinguishable
    // turn id still has a real session and a real connection generation --
    // and a request can genuinely carry no connection generation at all
    // while still recording a genuine turn id. Gating any of these three
    // checks on `obsIsGenuine` (which demands ALL of generation, turn, AND
    // -- via the match above -- the provider's own toolName) let an
    // already-proven session, generation, OR turn contradiction disappear
    // the moment an UNRELATED one of those fields was merely missing from
    // one side.
    const obsHasValidSession = obs !== undefined && hasValidSessionHash(obs);
    const obsHasValidGenerationBinding =
      obs !== undefined && hasValidGeneration(obs);
    const obsHasValidProviderTurn =
      obs !== undefined && hasValidProviderTurn(obs);

    // Cross-call binding checks: this call's own group already proved (via
    // the contamination check above) it has at most one genuine wire
    // connection and at most one genuine wire turn, and each of
    // `obsHasValidSession` / `obsHasValidGenerationBinding` /
    // `obsHasValidProviderTurn` independently proved this call's own
    // apiObservations entry carries ITS OWN corresponding genuine field.
    // Comparing THOSE already-proven values against a DIFFERENT call's
    // already-proven values in the SAME case is the only way to see a
    // contradiction that is invisible from inside either call's own group
    // alone. This never requires a second call, a shared turn, or a shared
    // generation across the whole case -- it only ever fires when two
    // calls' own proven identities genuinely disagree on the same key.
    const [connection] = connectionIds;
    const [wireTurn] = turnIds;

    // A single wire connection can never genuinely belong to two different
    // API sessions (one socket, one sessionId -- native-voice-route.ts
    // :2065-2118). Keyed on connection alone so a DIFFERENT session supplied
    // for the SAME connection is caught even when every other dimension
    // (generation, turn) is otherwise consistent or absent.
    if (connection !== undefined && obsHasValidSession) {
      const session = obs.session_sha256;
      const priorSessionForConnection = sessionByConnection.get(connection);
      if (
        priorSessionForConnection !== undefined &&
        priorSessionForConnection !== session
      ) {
        sawBindingIdentityConflict = true;
      } else {
        sessionByConnection.set(connection, session);
      }
    }

    // Forward direction (connection -> generation): keyed on connection
    // ALONE, gated only on `obsHasValidGenerationBinding`, deliberately NOT
    // on `obsHasValidSession`. connection_sha256 is already a genuine,
    // globally-unique real-socket identity on its own (native-provider-
    // observation.ts's digest()) -- it does not need a session to disambiguate
    // it the way a bare `generation` NUMBER does (two different sessions can
    // each legitimately count their own generations starting from 1). A real
    // socket can still only ever have handed out ONE connection generation
    // for its whole lifetime regardless of whether either call's
    // apiObservations entry ALSO happened to carry a genuine session_sha256
    // -- gating this on session let two generations proven to share one real
    // connection disappear the instant session_sha256 was merely omitted
    // from one or both sides.
    if (connection !== undefined && obsHasValidGenerationBinding) {
      const generation = obs.generation;
      const priorGenerationForConnection =
        connectionGenerationByConnection.get(connection);
      if (
        priorGenerationForConnection !== undefined &&
        priorGenerationForConnection !== generation
      ) {
        sawBindingIdentityConflict = true;
      } else {
        connectionGenerationByConnection.set(connection, generation);
      }
    }

    // Reverse direction (session+generation -> connection) is NOT checked
    // here, per-row, from this one apiObservations entry's OWN session AND
    // generation fields -- see the aggregate pass after this loop ends. A
    // bare `generation` number is only unique WITHIN one session, so this
    // direction genuinely needs both a proven session AND a proven
    // generation to mean anything, but those two facts can each be proven
    // by a DIFFERENT call group bound to the SAME connection (one group's
    // apiObservations entry carrying a genuine session with no generation,
    // a DIFFERENT group's entry on that same connection carrying a genuine
    // generation with no session): requiring both fields on one row here
    // would let that split-evidence contradiction disappear the instant
    // either field was merely omitted from whichever single row happened to
    // carry the other.
    if (
      connection !== undefined &&
      wireTurn !== undefined &&
      obsHasValidProviderTurn
    ) {
      const apiTurn = obs.provider_turn_sha256;
      const wireTurnKey = `${connection}:${wireTurn}`;
      const priorApiTurnForWireTurn =
        apiTurnByConnectionWireTurn.get(wireTurnKey);
      if (
        priorApiTurnForWireTurn !== undefined &&
        priorApiTurnForWireTurn !== apiTurn
      ) {
        sawBindingIdentityConflict = true;
      } else {
        apiTurnByConnectionWireTurn.set(wireTurnKey, apiTurn);
      }

      const apiTurnKey = `${connection}:${apiTurn}`;
      const priorWireTurnForApiTurn =
        wireTurnByConnectionApiTurn.get(apiTurnKey);
      if (
        priorWireTurnForApiTurn !== undefined &&
        priorWireTurnForApiTurn !== wireTurn
      ) {
        sawBindingIdentityConflict = true;
      } else {
        wireTurnByConnectionApiTurn.set(apiTurnKey, wireTurn);
      }
    }

    // Gemini round-17 finding 2a has moved entirely to the wire-level scan
    // (`sawWireTurnConnectionConflict`) run before this loop -- see its
    // comment above for why the per-call, apiObservations-gated version of
    // this check used to miss transplants backed by an incomplete or absent
    // apiObservations entry, or by a call-less response-level row.

    // Gemini round-17 finding 2b support (round-18 regression fix): collect
    // this call's own connection, its apiObservations entry's own API-side
    // turn, AND -- when this exact row genuinely carries them -- this row's
    // OWN session/generation directly, gated ONLY on `obsHasValidProviderTurn`
    // for the group as a whole. Requiring `connection !== undefined` here (a
    // provider-wire row to exist for this call at all) let a purely
    // API-observed call -- one with no provider-wire row, or whose wire row
    // lacks a genuine connection_sha256 -- disappear entirely from this
    // check, even though its apiObservations entry's own session_sha256 and
    // generation are already genuine, directly-witnessed facts on their own,
    // needing no connection to resolve them. The actual
    // generation<->session<->apiTurn conflict check runs once after this
    // loop, preferring this row's own directly-witnessed session/generation
    // and falling back to the connection-wide
    // `sessionByConnection`/`connectionGenerationByConnection` aggregates
    // only when this row itself did not carry the field AND a connection is
    // available -- see the aggregate pass below for why (split-field
    // evidence across two DIFFERENT calls sharing one connection still needs
    // the fallback).
    if (obsHasValidProviderTurn) {
      sessionApiTurnConnectionBindings.push({
        connection,
        session: obsHasValidSession ? obs.session_sha256 : undefined,
        generation: obsHasValidGenerationBinding ? obs.generation : undefined,
        apiTurn: obs.provider_turn_sha256,
      });
    }

    // A failed/rejected/error-coded dispatch for this exact call is proven
    // by the apiObservations entry's OWN status_code/outcome/error_code --
    // none of which api-observer-proxy.mjs ever derives from
    // providerConnectionGeneration or providerTurnId/providerResponseId.
    // Gating this on `obsIsGenuine` (which additionally demands a genuine
    // generation AND a genuine turn) let an explicit failure the API itself
    // already recorded disappear the instant either of those two UNRELATED
    // fields was merely absent (e.g. the per-call `resp_${callId}` turn
    // default being excluded, or a generation of 0) -- and, because this
    // call's own group then fell through to the soft "incomplete evidence"
    // gate below (never flagged as a violation), a different call's clean
    // pass in the same case could mask it. `obs` here is already uniquely
    // identified for this call (case_id + call_id_sha256 matched by
    // apiRowsByCall, deduped by the ambiguity check above), so its own
    // outcome fields are independent, sufficient proof on their own -- never
    // masked as "not_run", and never gated behind the provider side also
    // naming this call's tool (matching `toolName` is a PASS-only
    // requirement, resolved further below).
    if (obs !== undefined && !isSuccessfulDispatchObservation(obs)) {
      sawApiDispatchViolation = true;
      continue;
    }

    // `toolName` was resolved above from whichever row genuinely carries it
    // (decoupled per-field check). A PASS requires the provider side to
    // independently name the SAME tool the apiObservations entry recorded --
    // this full bidirectional binding is the one place toolName gates
    // anything, now that a failure confirmed by the API alone can never be
    // masked by its absence.
    const validDispatchObs =
      obsIsGenuine && toolName !== undefined && obs.tool_name === toolName;

    // ---- Soft gates: missing delta / missing own fields / incomplete
    // binding only block a PASS for this group (stays unverified) -- no
    // violation was witnessed above, so there is nothing to fail on. This
    // is the ONLY place the composite "fully bound" field check is used --
    // a PASS requires every stage to genuinely carry every field it is
    // contractually required to carry.
    const fieldValidRows = rows.filter(({ event }) =>
      event.event_type === "argument_delta"
        ? hasRequiredDeltaFields(event)
        : hasRequiredBoundFields(event),
    );
    if (fieldValidRows.length !== rows.length) continue;
    if (deltaRows.length === 0) continue;
    if (!toolName || !completeRow || !resultRow) continue;
    if (!validDispatchObs) continue;
    if (!dispatchRow || !responseRow) continue;

    anyBoundSuccessfulDispatchWitnessed = true;
    validPassGroup = true;
  }

  // Aggregate (session, generation) <-> connection uniqueness, built from
  // the PER-CONNECTION facts the loop above already proved
  // (`sessionByConnection`, `connectionGenerationByConnection`) -- NOT from
  // a single apiObservations row's own session AND generation fields
  // together. Two DIFFERENT call groups bound to the SAME connection can
  // each independently prove a DIFFERENT half of this fact (one group's
  // entry carrying a genuine session_sha256 with no generation, a different
  // group's entry on that same connection carrying a genuine generation
  // with no session_sha256): requiring both fields on one row would let
  // that split-evidence contradiction -- the same connection, and hence the
  // same (session, generation) pair, proven to also belong to a DIFFERENT
  // connection -- disappear the instant either field was merely omitted
  // from whichever single row happened to carry the other.
  const connectionsWithProvenSessionOrGeneration = new Set([
    ...sessionByConnection.keys(),
    ...connectionGenerationByConnection.keys(),
  ]);
  for (const connection of connectionsWithProvenSessionOrGeneration) {
    const session = sessionByConnection.get(connection);
    const generation = connectionGenerationByConnection.get(connection);
    if (session === undefined || generation === undefined) continue;
    const generationKey = `${session}:${generation}`;
    const priorConnectionForGeneration =
      connectionBySessionGeneration.get(generationKey);
    if (
      priorConnectionForGeneration !== undefined &&
      priorConnectionForGeneration !== connection
    ) {
      sawBindingIdentityConflict = true;
    } else {
      connectionBySessionGeneration.set(generationKey, connection);
    }
  }

  // Gemini round-17 finding 2b (replaces the Codex round-16 finding 3b
  // per-call check; round-18 regression fix): api-observer-proxy.mjs's
  // API-side turn is hash(response_id) ALONE, and
  // openai-realtime-duplex-session.ts's knownResponseIds persist across
  // reconnect() -- a genuine OpenAI response id can never legitimately be
  // witnessed under two DIFFERENT connection generations of the SAME proven
  // live session. The old (round-16) check only fired when a SINGLE
  // apiObservations row carried its own session, generation AND turn
  // together, so a call whose entry split that evidence with a DIFFERENT
  // call on the SAME connection escaped detection -- round-17 fixed that by
  // resolving each binding's session/generation ONLY from the connection-wide
  // aggregates proven above, but that unconditional fallback-only read
  // required `boundConnection` to be defined at all, so a call whose
  // apiObservations entry directly carries its OWN genuine session AND
  // generation (no provider-wire row for that call, or that row's own
  // connection_sha256 is absent/invalid) was skipped entirely even though
  // its own row already proves the fact needed. This prefers each binding's
  // own directly-witnessed `session`/`generation` (pushed above only when
  // that exact apiObservations row itself carries it) and falls back to the
  // connection-wide aggregates (`sessionByConnection`,
  // `connectionGenerationByConnection`) only when the row itself did not
  // carry the field -- a connection with no proven session or no proven
  // generation at all, and no direct evidence either, is simply excluded,
  // never inferred.
  const generationBySessionApiTurn = new Map();
  for (const {
    connection: boundConnection,
    session: directSession,
    generation: directGeneration,
    apiTurn,
  } of sessionApiTurnConnectionBindings) {
    const session =
      directSession ??
      (boundConnection !== undefined
        ? sessionByConnection.get(boundConnection)
        : undefined);
    const generation =
      directGeneration ??
      (boundConnection !== undefined
        ? connectionGenerationByConnection.get(boundConnection)
        : undefined);
    if (session === undefined || generation === undefined) continue;
    const sessionApiTurnKey = `${session}:${apiTurn}`;
    const priorGenerationForSessionApiTurn =
      generationBySessionApiTurn.get(sessionApiTurnKey);
    if (
      priorGenerationForSessionApiTurn !== undefined &&
      priorGenerationForSessionApiTurn !== generation
    ) {
      sawBindingIdentityConflict = true;
    } else {
      generationBySessionApiTurn.set(sessionApiTurnKey, generation);
    }
  }

  // RECONNECT generation monotonicity: openai-realtime-duplex-session.ts
  // (:392-432,473-476,825-826) always increments `generation` before
  // closing the old transport and opening the new one on reconnect, and
  // native-network-transport.ts (:175-177,241-245) observes that close
  // synchronously -- so once a provider_disconnected row on one connection
  // is proven, by ARRAY POSITION (never by comparing `sequence`, which is
  // only ever meaningful WITHIN a single socket), to precede a
  // provider_connected row on a DIFFERENT connection, AND both connections
  // are already proven (via `sessionByConnection`) to belong to the SAME
  // live session, the later connection's own proven generation
  // (`connectionGenerationByConnection`) can never genuinely be less than or
  // equal to the earlier connection's. Gaps are allowed (a real reconnect
  // can skip generation numbers), so this only requires strictly GREATER,
  // never "+1". Two connections never proven to share a session (including
  // two genuinely independent, unrelated sockets) are excluded entirely --
  // this never infers a reconnect from mere array adjacency, a shared
  // session alone with no proven disconnect/connect boundary, or from the
  // relative order API responses happened to complete in.
  let sawReconnectGenerationRegression = false;
  for (const {
    event: disconnectEvent,
    index: disconnectIndex,
  } of indexedEvents) {
    if (disconnectEvent.event_type !== "provider_disconnected") continue;
    if (!hasValidConnection(disconnectEvent)) continue;
    const disconnectedConnection = disconnectEvent.connection_sha256;
    const disconnectSession = sessionByConnection.get(disconnectedConnection);
    if (disconnectSession === undefined) continue;
    const disconnectGeneration = connectionGenerationByConnection.get(
      disconnectedConnection,
    );
    if (disconnectGeneration === undefined) continue;
    for (const { event: connectEvent, index: connectIndex } of indexedEvents) {
      if (connectEvent.event_type !== "provider_connected") continue;
      if (!hasValidConnection(connectEvent)) continue;
      const connectedConnection = connectEvent.connection_sha256;
      if (connectedConnection === disconnectedConnection) continue;
      if (!(disconnectIndex < connectIndex)) continue;
      if (sessionByConnection.get(connectedConnection) !== disconnectSession) {
        continue;
      }
      const connectGeneration =
        connectionGenerationByConnection.get(connectedConnection);
      if (connectGeneration === undefined) continue;
      if (!(connectGeneration > disconnectGeneration)) {
        sawReconnectGenerationRegression = true;
      }
    }
  }
  if (sawReconnectGenerationRegression) {
    sawBindingIdentityConflict = true;
  }

  // Cross-call API-response-vs-apiObservations ordering: the relative order
  // two calls' apiObservations entries appear in the `apiObservations`
  // array must agree with the relative order their own api_response_received
  // bridge markers were actually witnessed on the timeline (see
  // `crossCallApiResponseOrder` above) -- never with the order either call
  // was DISPATCHED in, and never for a call missing either side of this
  // binding.
  let sawApiObservationOrderViolation = false;
  for (let i = 0; i < crossCallApiResponseOrder.length; i += 1) {
    for (let j = i + 1; j < crossCallApiResponseOrder.length; j += 1) {
      const a = crossCallApiResponseOrder[i];
      const b = crossCallApiResponseOrder[j];
      const obsOrderIsEarlier = a.obsIndex < b.obsIndex;
      const responseOrderIsEarlier = a.responseIndex < b.responseIndex;
      if (obsOrderIsEarlier !== responseOrderIsEarlier) {
        sawApiObservationOrderViolation = true;
      }
    }
  }
  if (sawApiObservationOrderViolation) {
    sawOrderViolation = true;
  }

  // Cross-RECONNECT event-id collisions: the scan above (:521-545,
  // `callIdsByConnectionEventId`) only ever grouped by (connection,
  // event_id), so it can never see a LATER socket -- opened on a genuine
  // RECONNECT of a session already proven above, via sessionByConnection,
  // to be the SAME live session -- reusing an EARLIER socket's event_id for
  // a DIFFERENT call. openai-realtime-duplex-session.ts's markSeen dedupes
  // incoming wire frames by raw event_id across the WHOLE lifetime of one
  // OpenAiRealtimeDuplexSession, and that single dedupe set survives
  // reconnect() (:126-130,184-185,404-432,922-930,982-990) -- a reconnect
  // opens a NEW connection_sha256 but reuses the SAME adapter instance and
  // its event_id history, so a frame on the new socket reusing an id the
  // adapter already consumed on the old socket is still the real
  // `duplicate_event_ignored` no-op, not genuine evidence, even though the
  // two rows sit on different connection_sha256 values. This is scoped
  // STRICTLY to connections whose session was ALREADY PROVEN above (via a
  // genuine apiObservations session_sha256 bound to that exact connection,
  // `sessionByConnection`) -- never to two connections merely assumed to
  // share a session -- so two genuinely independent, unrelated sockets (no
  // apiObservations entry ever tied either of them to a session) stay
  // excluded exactly like the connection-scoped check above, and a
  // DIFFERENT session's connection reusing the same event_id never
  // collides with this one's.
  const callIdsBySessionEventId = new Map();
  indexedEvents.forEach(({ event }) => {
    const identity = wireEventIdentity(event);
    if (identity === undefined) return;
    const session = sessionByConnection.get(event.connection_sha256);
    if (session === undefined) return;
    const key = `${session}:${event.event_id_sha256}`;
    const bucket = callIdsBySessionEventId.get(key) ?? new Set();
    bucket.add(identity);
    callIdsBySessionEventId.set(key, bucket);
  });
  for (const bucket of callIdsBySessionEventId.values()) {
    if (bucket.size > 1) {
      sawContamination = true;
      break;
    }
  }

  if (
    sawContamination ||
    sawOrderViolation ||
    sawApiDispatchViolation ||
    sawBindingIdentityConflict
  ) {
    const reason = sawContamination
      ? "cross_connection_or_tool_call_identity_conflict"
      : sawOrderViolation
        ? "tool_dispatched_before_arguments_complete_or_result_before_dispatch"
        : sawApiDispatchViolation
          ? "api_dispatch_observation_failed_duplicated_or_unbound_for_call"
          : "cross_call_connection_session_generation_or_turn_binding_conflict";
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
      {
        name: "consistent_connection_session_generation_and_turn_binding",
        passed: !sawBindingIdentityConflict,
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
        {
          name: "consistent_connection_session_generation_and_turn_binding",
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

// VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211: job-runner.mjs's own bounded
// `media_ws_connected` wait (ari-loopback-leg.mjs) times out silently on a
// genuine admission/media-attach failure -- the case still reaches
// `worker_started` but never `session_opened`. That is a PROVABLE, narrower
// failure than the generic catch-all: every later per-case subcheck below
// (setup ack, tool dispatch, operation accepted, disconnect, receipts) can
// only ever fire downstream of a real `session_opened`, so its absence after
// a genuine `worker_started` already pins the gap to the media leg, without
// inferring anything about a case whose worker never started at all. Never
// changes `status` (still `not_run`) and never fabricates a passing check.
//
// VCS-INTEGRATION-001-DEV round 2 (Codex F1): `worker_started` alone is NOT
// proof a call was attempted -- job-runner.mjs's per-case loop calls
// `bridge.beginCase(caseId)` (which emits `worker_started`) BEFORE it has
// fetched/synthesized caller audio; a missing TTS token or synthesis
// failure takes the `fixtureStatus[caseId] = "fixture_unavailable"` +
// `bridge.endCase(caseId)` + `continue` path WITHOUT ever calling
// `ariServer.core.triggerSyntheticInboundCall()` or `bridge.onSessionClosed`
// -- so that case never reaches the media leg at all. Only a case that also
// reached `bridge.onSessionClosed` (the `finally` block AFTER the real
// `triggerSyntheticInboundCall`/`mediaConnected` attempt) has genuine
// evidence the media leg was actually attempted and timed out; a caller-
// supplied `fixtureUnavailable` flag (from `fixtureStatus[caseId]`) is
// checked first and takes precedence, since it is the harness's own direct
// record of why the call was never attempted.
//
// Which media-not-connected reason applies is decided by the admission this
// same call got (`attach`, live-observation-bridge.mjs's per-call record).
function sessionMediaNotConnectedReason(hasEvent, fixtureUnavailable, attach) {
  if (fixtureUnavailable) {
    return "fixture_unavailable";
  }
  if (
    !hasEvent("worker_started") ||
    !hasEvent("session_closed") ||
    hasEvent("session_opened")
  ) {
    return "no_hosted_evidence";
  }
  if (attach?.stages?.admission?.observation === "not_observed") {
    return ADMISSION_NOT_SENT;
  }
  return (
    ADMISSION_OUTCOME_REASONS.get(attach?.admission_outcome) ??
    ADMISSION_UNKNOWN
  );
}

const OBSERVATIONS = new Set(["observed", "not_observed", "unknown"]);
const ADMISSION_NOT_SENT = "admission_not_sent";
// An admission was seen that names no known call, or no record was kept.
const ADMISSION_UNKNOWN = "media_not_connected_admission_unknown";
const ADMISSION_OUTCOME_REASONS = new Map([
  ["accepted", "admitted_media_not_connected"],
  ["http_error", "admission_http_error"],
  ["upstream_unreachable", "admission_upstream_unreachable"],
  ["candidate_version_mismatch", "admission_candidate_version_mismatch"],
  ["candidate_version_absent", "admission_candidate_version_absent"],
  ["no_response_observed", "admission_no_response_observed"],
]);
const MEDIA_NOT_CONNECTED_REASONS = new Set([
  ADMISSION_NOT_SENT,
  ADMISSION_UNKNOWN,
  ...ADMISSION_OUTCOME_REASONS.values(),
]);
const CASE_FAILURE_CODES = new Set([
  "media_ws_timeout",
  "post_connect_exception",
]);

/**
 * Report rows saying how far a call got when its media never connected. They
 * explain the MEDIA_NOT_CONNECTED_REASONS and decide nothing: status, reason
 * and the case's own subchecks are settled before these are added. Every value
 * is re-checked here, so nothing but enumerations, booleans, an HTTP status and
 * an API error code of the safe form can reach the report.
 */
function mediaAttachSubchecks(attach) {
  const known = (value) => (OBSERVATIONS.has(value) ? value : "unknown");
  const rows = MEDIA_ATTACH_STAGES.map((stage) => {
    const observation = known(attach?.stages?.[stage]?.observation);
    const row = {
      name: `media_attach_stage_${stage}`,
      passed: observation === "observed",
      observation,
      ...(attach?.stages?.[stage]?.after_case_end === true
        ? { after_case_end: true }
        : {}),
    };
    if (stage === "admission") {
      const outcome = attach?.admission_outcome;
      const statusCode = attach?.admission_status_code;
      row.passed &&= outcome === "accepted";
      if (ADMISSION_OUTCOME_REASONS.has(outcome)) row.outcome = outcome;
      if (
        Number.isInteger(statusCode) &&
        statusCode >= 100 &&
        statusCode <= 599
      ) {
        row.status_code = statusCode;
      }
      if (
        outcome === "http_error" &&
        isSafeErrorCode(attach.admission_error_code)
      ) {
        row.error_code = attach.admission_error_code;
      }
    }
    if (
      stage === "media_websocket" &&
      CASE_FAILURE_CODES.has(attach?.failure_code)
    ) {
      row.failure_code = attach.failure_code;
    }
    return row;
  });
  const unauthorized = known(attach?.ari_refusals?.unauthorized);
  const unsupportedRoute = known(attach?.ari_refusals?.unsupported_route);
  return [
    ...rows,
    {
      name: "media_attach_no_ari_refusal_observed",
      passed:
        unauthorized === "not_observed" && unsupportedRoute === "not_observed",
      unauthorized,
      unsupported_route: unsupportedRoute,
    },
  ];
}

/**
 * VA-R05 is one causal chain on one call: its confirmed operation is left
 * pending, the caller interrupts, the worker drops its queued output, and only
 * then does that operation's final receipt arrive.
 *
 * Array position is the order. Events may share a millisecond, but a clock
 * running against that order is a contradiction. Each event has to be there
 * exactly once: with a second one, nothing says which of the two the chain is
 * about. The ids link like to like -- session to session, media connection to
 * media connection, operation to operation -- and both API events have to be
 * answers the API observer really saw.
 *
 * API answers cannot show a result that was stored early and told late. With
 * `requirePersistedOperation` the database has to agree: the operation is still
 * open once the output is fenced, and after the receipt it holds exactly one
 * successful result, stored by a later event than any there was before.
 */
function evaluateLateTerminalReceipt(
  caseId,
  caseEvents,
  apiObservations,
  requirePersistedOperation,
) {
  const position = (event) => caseEvents.indexOf(event);
  const only = (rows) => (rows.length === 1 ? rows[0] : undefined);
  const theOnlyEvent = (type) =>
    only(caseEvents.filter((event) => event.event_type === type));
  const follows = (event, earlier) =>
    Boolean(event && earlier) &&
    position(event) > position(earlier) &&
    event.elapsed_ms >= earlier.elapsed_ms;
  const sameDigest = (a, b, field) =>
    isHexDigest(a?.[field]) && a[field] === b?.[field];

  const answers = apiObservations.filter(
    (obs) => obs.case_id === caseId && obs.kind === "tool_execution",
  );
  // One provider call has one answer, given in the session the event names.
  const answerBehind = (event) => {
    const answer = only(
      answers.filter(
        (obs) =>
          isHexDigest(obs.call_id_sha256) &&
          obs.call_id_sha256 === event?.correlation_sha256,
      ),
    );
    return sameDigest(event, answer, "session_sha256") ? answer : undefined;
  };

  const accepted = theOnlyEvent("operation_accepted");
  const interrupted = theOnlyEvent("caller_interrupted");
  const fenced = theOnlyEvent("output_fenced");
  const terminal = theOnlyEvent("terminal_receipt_observed");

  const pendingAnswer = answerBehind(accepted);
  const acceptedOk =
    isPendingOperationAnswer(pendingAnswer) &&
    OPEN_OPERATION_STATUSES.has(pendingAnswer.operation_status) &&
    sameDigest(accepted, pendingAnswer, "operation_ref_sha256");

  // The interrupted leg is one this case opened before the operation.
  const interruptedOk =
    acceptedOk &&
    follows(interrupted, accepted) &&
    sameDigest(interrupted, accepted, "session_sha256") &&
    caseEvents.some(
      (event) =>
        event.event_type === "session_opened" &&
        sameDigest(event, interrupted, "correlation_sha256") &&
        follows(accepted, event),
    );

  const fencedOk =
    interruptedOk &&
    follows(fenced, interrupted) &&
    sameDigest(fenced, interrupted, "session_sha256") &&
    sameDigest(fenced, interrupted, "correlation_sha256") &&
    !caseEvents.some((event) => event.event_type === "output_not_fenced");

  // A result that any earlier answer already stated is not late, and reading
  // it again afterwards does not make it late.
  const terminalAnswer = answerBehind(terminal);
  const firstFinalAnswer = answers.find(
    (obs) =>
      sameDigest(obs, accepted, "session_sha256") &&
      statesFinalResult(obs, accepted.operation_ref_sha256),
  );
  const terminalOk =
    fencedOk &&
    follows(terminal, fenced) &&
    sameDigest(terminal, accepted, "operation_ref_sha256") &&
    terminalAnswer?.has_receipt === true &&
    terminalAnswer === firstFinalAnswer &&
    answers.indexOf(terminalAnswer) > answers.indexOf(pendingAnswer);

  const reads = caseEvents.filter(
    (event) => event.event_type === "persisted_operation_read",
  );
  const [openRead, finalRead] = reads.length === 2 ? reads : [];
  const ofThisOperation = (read) =>
    sameDigest(read, accepted, "session_sha256") &&
    sameDigest(read, accepted, "operation_ref_sha256");
  const openOk =
    fencedOk &&
    follows(openRead, fenced) &&
    follows(terminal, openRead) &&
    ofThisOperation(openRead) &&
    openRead.state === "open" &&
    openRead.receipt_count === 0 &&
    openRead.result_event_count === 0 &&
    Number.isSafeInteger(openRead.last_event_sequence);
  const persistedOk =
    terminalOk &&
    openOk &&
    follows(finalRead, terminal) &&
    ofThisOperation(finalRead) &&
    finalRead.state === "succeeded" &&
    finalRead.receipt_count === 1 &&
    finalRead.result_event_count === 1 &&
    finalRead.result_event_sequence > openRead.last_event_sequence &&
    [terminalAnswer, ...(terminalAnswer.related_operations ?? [])].some(
      (stated) =>
        sameDigest(stated, accepted, "operation_ref_sha256") &&
        stated.operation_status === "succeeded",
    );
  const passed = terminalOk && (!requirePersistedOperation || persistedOk);

  const missing = [
    "caller_interrupted",
    "output_fenced",
    "terminal_receipt_observed",
  ].some((type) => !caseEvents.some((event) => event.event_type === type));
  return {
    status: passed ? "pass" : "fail",
    reason: passed
      ? "verified_late_terminal_receipt_after_barge_in_with_output_fence"
      : missing
        ? "missing_barge_in_fence_or_terminal_receipt_convergence"
        : terminalOk
          ? "persisted_operation_does_not_confirm_late_receipt"
          : "interruption_chain_out_of_order_or_not_bound",
    // Each link needs the one before it, so the first false row is the break.
    subchecks: [
      { name: "operation_accepted", passed: acceptedOk },
      { name: "caller_interrupted", passed: interruptedOk },
      { name: "output_fenced", passed: fencedOk },
      ...(requirePersistedOperation
        ? [
            {
              name: "operation_open_after_fence",
              passed: openOk,
              ...(openRead && {
                last_event_sequence: openRead.last_event_sequence,
              }),
            },
          ]
        : []),
      { name: "terminal_receipt_observed", passed: terminalOk },
      ...(requirePersistedOperation
        ? [
            {
              name: "terminal_receipt_persisted_once",
              passed: persistedOk,
              ...(finalRead?.result_event_sequence !== undefined && {
                result_event_sequence: finalRead.result_event_sequence,
              }),
            },
          ]
        : []),
    ],
    evidence_refs: [`timeline.json#${caseId}`],
    observed_events_count: caseEvents.length,
  };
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
 * - VA-R05: Requires a genuine API pending operation, then caller barge-in, then
 *   output_fenced, then that operation's first final receipt, all bound to one
 *   session (evaluateLateTerminalReceipt), and the database agreeing with it.
 *   Missing pending fixture/readback -> not_run.
 * - VA-R06: Requires provider disconnect on isolated receipt+expired-proposal
 *   session and formal runtime self-recovery (generation+1, snapshot_loaded,
 *   proposal_revalidated, stale_generation_rejected). Harness NEVER calls
 *   reconnect() itself. If formal runtime closes without reconnecting -> FAIL.
 * - VA-A01: Static source scan alone is NEVER pass; requires hosted boot trace.
 * - VA-A02: complete tool schema/catalog/handler matrix (count and digest are in
 *   caller-matrix.json) + live provider_setup_acknowledged.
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
  mediaAttachStages = {},
  // job-runner.mjs, the only caller that produces a report, always sets this.
  // It is off for callers that have no database to read.
  requirePersistedOperation = false,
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
    const mediaNotConnectedReason = () =>
      sessionMediaNotConnectedReason(
        hasEvent,
        fixtureStatus[caseId] === "fixture_unavailable",
        mediaAttachStages[caseId],
      );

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
        expectedWireProviderFor(provider),
      );
      continue;
    }

    if (caseId === "VA-R03") {
      const sameTurnResult = evaluateSameTurnResults(
        caseEvents,
        apiObservations,
        expectedWireProviderFor(provider),
      );
      // VCS-INTEGRATION-001-DEV round 2 (Codex F2): same-turn-results.mjs
      // (out of this task's write scope) only ever returns the generic
      // `no_hosted_evidence` `missing()` verdict when it has no same-turn
      // evidence at all -- it has no visibility into whether the media leg
      // itself connected. Refine ONLY that generic not_run verdict with the
      // same precise worker_started/session_closed-without-session_opened
      // attribution every other case gets; same-turn-results.mjs's own
      // `pass`/`fail` (reverse-order/single-delivery) verdicts are never
      // touched.
      results[caseId] =
        sameTurnResult.status === "not_run" &&
        sameTurnResult.reason === "no_hosted_evidence"
          ? {
              ...sameTurnResult,
              reason: mediaNotConnectedReason(),
            }
          : sameTurnResult;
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
      if (!hasEvent("operation_accepted")) {
        results[caseId] = {
          status: "not_run",
          reason: mediaNotConnectedReason(),
          subchecks: [{ name: "genuine_operation_accepted", passed: false }],
          evidence_refs: ["timeline.json#VA-R05"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      results[caseId] = evaluateLateTerminalReceipt(
        caseId,
        caseEvents,
        apiObservations,
        requirePersistedOperation,
      );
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
          reason: mediaNotConnectedReason(),
          subchecks: [{ name: "provider_disconnect_observed", passed: false }],
          evidence_refs: ["timeline.json#VA-R06"],
          observed_events_count: caseEvents.length,
        };
        continue;
      }
      const disconnectIndex = caseEvents.findIndex(
        (e) => e.event_type === "provider_disconnected",
      );
      const rawReconnectIndex = caseEvents.findIndex(
        (e) =>
          e.event_type === "session_reconnected" &&
          typeof e.generation === "number" &&
          e.generation >= 2,
      );
      // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](c)
      // (PROBE_4B): a session_reconnected witnessed AT OR BEFORE this
      // case's own provider_disconnected was never a genuine reconnect
      // FROM that disconnect -- out-of-order/crafted input must never
      // count as reconnected.
      const reconnectIndex =
        rawReconnectIndex !== -1 && rawReconnectIndex > disconnectIndex
          ? rawReconnectIndex
          : -1;
      const reconnected = reconnectIndex !== -1;
      const snapshotLoadedIndex = caseEvents.findIndex(
        (e) => e.event_type === "snapshot_loaded",
      );
      // Only a snapshot_loaded genuinely witnessed AFTER the disconnect is
      // the authoritative post-disconnect restore this subcheck claims.
      const snapshotLoaded =
        snapshotLoadedIndex !== -1 && snapshotLoadedIndex > disconnectIndex;
      const proposalRevalidatedIndex = caseEvents.findIndex(
        (e) => e.event_type === "proposal_revalidated",
      );
      // A proposal can only be genuinely revalidated once the runtime has
      // actually reconnected -- a proposal_revalidated witnessed before (or
      // with no genuine) reconnect was never proof of this flow.
      const proposalRevalidated =
        reconnected &&
        proposalRevalidatedIndex !== -1 &&
        proposalRevalidatedIndex > reconnectIndex;
      const staleRejected = hasEvent("stale_generation_rejected");

      // F4(c): an operation that already completed (a genuine 2xx dispatch
      // carrying its own stable receipt identity) BEFORE the provider
      // disconnected must never be dispatched again as a brand-new backend
      // request after the runtime's own self-reconnect -- the formal
      // recovery flow must recognize the snapshot-restored operation is
      // already done, not redo it. Scoped strictly to receipt_sha256 (a
      // stable per-operation identity that survives a retry under a new
      // provider call id) -- call_id_sha256 alone is never reused across
      // attempts and so can never prove a "redo" on its own.
      const r06ToolObservations = apiObservations.filter(
        (o) => o.case_id === caseId && o.kind === "tool_execution",
      );
      const taskByOperation = new Map();
      for (const obs of r06ToolObservations) {
        const opHash = isHexDigest(obs.operation_ref_sha256)
          ? obs.operation_ref_sha256
          : isHexDigest(obs.receipt_sha256)
            ? obs.receipt_sha256
            : null;
        if (opHash && isHexDigest(obs.task_ref_sha256)) {
          taskByOperation.set(opHash, obs.task_ref_sha256);
        }
      }
      const completedReceiptsBeforeDisconnect = new Set();
      const completedTasksBeforeDisconnect = new Set();
      for (const obs of r06ToolObservations) {
        if (
          READ_ONLY_RECONCILIATION_TOOL_NAMES.has(obs.tool_name) ||
          PREPARATION_ONLY_TOOL_NAMES.has(obs.tool_name) ||
          !isSuccessfulDispatchObservation(obs) ||
          !isHexDigest(obs.receipt_sha256)
        ) {
          continue;
        }
        if (
          obs.tool_name === "respond_to_confirmation" &&
          (NON_COMMIT_DECISIONS.has(obs.confirmation_decision) ||
            NON_COMMIT_STATUSES.has(obs.decision_status))
        ) {
          continue;
        }
        const responseRow = caseEvents.find(
          (e) =>
            e.event_type === "api_response_received" &&
            e.correlation_sha256 === obs.call_id_sha256,
        );
        const responseIndex = responseRow
          ? caseEvents.indexOf(responseRow)
          : -1;
        if (
          disconnectIndex === -1 ||
          responseIndex === -1 ||
          responseIndex >= disconnectIndex
        ) {
          continue;
        }
        completedReceiptsBeforeDisconnect.add(obs.receipt_sha256);
        const opHash = isHexDigest(obs.operation_ref_sha256)
          ? obs.operation_ref_sha256
          : obs.receipt_sha256;
        completedReceiptsBeforeDisconnect.add(opHash);
        const taskHash = isHexDigest(obs.task_ref_sha256)
          ? obs.task_ref_sha256
          : taskByOperation.get(opHash);
        if (taskHash) completedTasksBeforeDisconnect.add(taskHash);
      }
      let oldOperationRedispatched = false;
      if (reconnected) {
        for (const obs of r06ToolObservations) {
          if (READ_ONLY_RECONCILIATION_TOOL_NAMES.has(obs.tool_name)) {
            continue;
          }
          const matchesReceipt =
            isHexDigest(obs.receipt_sha256) &&
            completedReceiptsBeforeDisconnect.has(obs.receipt_sha256);
          const matchesOp =
            isHexDigest(obs.operation_ref_sha256) &&
            completedReceiptsBeforeDisconnect.has(obs.operation_ref_sha256);
          const matchesTask =
            isHexDigest(obs.task_ref_sha256) &&
            completedTasksBeforeDisconnect.has(obs.task_ref_sha256);
          if (!matchesReceipt && !matchesOp && !matchesTask) {
            continue;
          }
          const dispatchRows = caseEvents.filter(
            (e) =>
              e.event_type === "tool_dispatched" &&
              e.correlation_sha256 === obs.call_id_sha256,
          );
          if (
            dispatchRows.some((row) => caseEvents.indexOf(row) > reconnectIndex)
          ) {
            oldOperationRedispatched = true;
            break;
          }
        }
      }
      const oldOperationNotRedone =
        completedReceiptsBeforeDisconnect.size > 0 && !oldOperationRedispatched;

      const ok =
        reconnected &&
        snapshotLoaded &&
        proposalRevalidated &&
        staleRejected &&
        oldOperationNotRedone;
      const missingProductStaleObs =
        reconnected &&
        snapshotLoaded &&
        proposalRevalidated &&
        oldOperationNotRedone &&
        !staleRejected;
      results[caseId] = {
        status: ok ? "pass" : "fail",
        reason: ok
          ? "verified_runtime_self_reconnect_snapshot_and_generation_fence"
          : !reconnected
            ? "runtime_did_not_reconnect_after_provider_disconnect"
            : !oldOperationNotRedone
              ? "old_operation_redispatched_after_reconnect"
              : missingProductStaleObs
                ? "missing_product_stale_generation_observation"
                : "missing_snapshot_revalidation_or_stale_generation_fence",
        subchecks: [
          { name: "provider_disconnected", passed: disconnected },
          {
            name: "runtime_self_reconnected_generation_plus_1",
            passed: reconnected,
          },
          { name: "authoritative_snapshot_loaded", passed: snapshotLoaded },
          { name: "expired_proposal_revalidated", passed: proposalRevalidated },
          {
            name: "stale_generation_rejected",
            passed: staleRejected,
            ...(!staleRejected
              ? {
                  required_product_observation:
                    "apps/voice-media-worker/src/server/native-voice-route.ts silent stale-generation drop emits no external observation",
                }
              : {}),
          },
          {
            name: "old_operation_not_redispatched_after_reconnect",
            passed: oldOperationNotRedone,
          },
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
          reason: mediaNotConnectedReason(),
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
      const matrixProblem = vaA02MatrixProblem(staticInspection?.va_a02);
      const staticOk =
        staticInspection?.va_a02?.ok === true && matrixProblem === null;
      const setupAck = hasEvent("provider_setup_acknowledged");
      if (!setupAck) {
        results[caseId] = {
          status: "not_run",
          reason: mediaNotConnectedReason(),
          subchecks: [
            {
              name: "tool_schema_and_catalog_matrix",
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
          ? "verified_tool_catalog_matrix_and_live_provider_setup_ack"
          : (matrixProblem ?? "tool_catalog_matrix_mismatch"),
        subchecks: [
          { name: "tool_schema_and_catalog_matrix", passed: staticOk },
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
          reason: mediaNotConnectedReason(),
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
          reason: mediaNotConnectedReason(),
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

  for (const [caseId, result] of Object.entries(results)) {
    if (!MEDIA_NOT_CONNECTED_REASONS.has(result.reason)) continue;
    result.subchecks = [
      ...result.subchecks,
      ...mediaAttachSubchecks(mediaAttachStages[caseId]),
    ];
  }

  return results;
}
