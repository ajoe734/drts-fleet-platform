import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  callerLines,
  callerSegments,
  environmentLines,
  ttsSeeds,
  wholeTurns,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";

// Some of the 86 cases describe more than one call. This module says which
// caller lines belong to which of them. It reads the reviewed rows of the
// corpus and the original case row, and holds no list of cases of its own.
// See scenario-segments.md.

/** What must be observed before the line with this role may be played. */
const RELEASES = Object.freeze({
  after_verified_playout: "cancellation_readback",
});
export const CANCELLATION_READBACK = RELEASES.after_verified_playout;
/**
 * The readback of any open offer, heard on the same call. The rows of the
 * sounds in VA-C06 name it, because none of them answers what was read back.
 */
export const OPEN_READBACK = "open_readback";

/** Reasons that stop a case because of the chosen call, before any dialling. */
export const SCENARIO_REASONS = Object.freeze({
  REQUIRED: "scenario_required",
  UNKNOWN: "unknown_scenario",
  CHANGED: "scenario_script_changed",
  MISMATCH: "scenario_mismatch",
});

const digest = (text) => createHash("sha256").update(text).digest("hex");
const isCallerTurn = (step) => Boolean(step.source_utterance_ref);

/**
 * The calls of one case row, in script order, or null for a case that is a
 * single call. Every caller turn has to belong to one of them: a turn that no
 * row covers, or that no longer reads the same, makes the whole case unusable.
 */
export function scenariosOf(
  { case_id: caseId, reproducible_inputs: inputs },
  {
    segments = callerSegments,
    sounds = environmentLines,
    lines = callerLines,
    turns = wholeTurns,
  } = {},
) {
  const rows = [
    ...segments,
    ...sounds,
    ...turns,
    ...lines.filter(({ scenario }) => scenario !== undefined),
  ].filter((row) => row.caseId === caseId);
  if (!rows.length) return null;
  const scenarios = new Map();
  let covered = true;
  for (const step of inputs.turns_or_steps.filter(isCallerTurn)) {
    const own = rows.filter(
      ({ turnId }) => turnId === step.source_utterance_ref,
    );
    covered &&=
      own.length > 0 &&
      own.every(
        ({ actor = "caller", modality = step.modality, ...row }) =>
          actor === step.actor_or_layer &&
          modality === step.modality &&
          row.step === step.step &&
          row.scriptSha256 === digest(step.content_or_event),
      );
    for (const { scenario, turnId, role, release } of own) {
      const parts = scenarios.get(scenario) ?? [];
      // A turn that is one whole line has no role and one unlabelled recording.
      parts.push({
        step: step.step,
        turnId,
        role: role ?? null,
        release: RELEASES[role] ?? release ?? null,
      });
      scenarios.set(scenario, parts);
    }
  }
  return { ids: [...scenarios.keys()], covered, partsOf: scenarios };
}

/** Whether a recording is labelled as this part of this call, and no other. */
export const matchesPart = ({ segment }, scenario, { role }) =>
  role === null
    ? segment === undefined
    : segment?.scenario === scenario && segment.role === role;

const present = (value) => typeof value === "string" && value !== "";
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Whether one clip command is the reviewed recording of this part, and carries
 * nothing else. The labels of the playback index are not proof: they come with
 * the index. The seed row fixes the role, the original and the PCMU bytes apart
 * from it. No noise is registered for these turns, so nothing may be mixed in.
 */
export function isRegisteredMedia(caseId, { step, turnId, role }, media) {
  const seeds = ttsSeeds.filter(
    (seed) =>
      seed.caseId === caseId &&
      seed.turnId === turnId &&
      (seed.role ?? null) === role,
  );
  return (
    seeds.length === 1 &&
    isDeepStrictEqual(media, {
      step,
      turn_id: turnId,
      barge_in_offset_ms: null,
      // The corpus makes it from the name of the row.
      utterance_id: `utt_${digest(seeds[0].name).slice(0, 32)}`,
      source_type: "synthetic_tts",
      partition: "dev_tuning",
      original_sha256: seeds[0].wavSha256,
      transcoded_sha256: seeds[0].pcmuSha256,
      overlays: [],
    })
  );
}

/** What the UA reports once it has sent the last frame of a caller clip. */
export const CLIP_PLAYED = "caller_clip_played";
/** The caller heard the whole readback of an offer that is still open. */
export const READBACK_HEARD = "readback_heard";
/** The offer that was read back ended before the API was given a decision. */
export const OFFER_WITHDRAWN = "offer_withdrawn";
/** Something was wrong with what the source was given. Its `failure` says what. */
export const SOURCE_FAILED = "source_failed";

// ---- What the formal API reads back before a cancellation -------------------

// Its own words for a fee that it knows. A test compares both sentences, and
// the readback below, with the API source.
const feeTerms = (feeMinor) =>
  feeMinor > 0
    ? `依該產品取消條款，取消費用為 ${feeMinor} 元。`
    : "依目前訂單階段與產品政策，本次取消免收手續費。";

/** The order as the API speaks it: its last eight letters and digits. */
const spokenOrder = (bookingRef) =>
  [
    ...(bookingRef
      .replace(/[^a-zA-Z0-9]/gu, "")
      .toUpperCase()
      .slice(-8) || "ORDER"),
  ].join(" ");

/** The fee the API measured for an offer, or null when it does not know it. */
export const measuredFee = ({ fee_known: known, fee_minor: fee }) =>
  known === true && Number.isSafeInteger(fee) && fee >= 0 ? fee : null;

/**
 * Why the readback of an offer is not the whole cancellation of this order at
 * the measured fee, or undefined when it is. Whether that fee is the one the
 * case expects is judged after the call, by `scenarioFindings`.
 */
export function readbackRefusal(bookingRef, offer) {
  const { policy_note: note, authoritative_readback: readback } = offer;
  const fee = measuredFee(offer);
  if (readback !== `請確認是否取消訂單 ${spokenOrder(bookingRef)}：${note}`)
    return "readback_incomplete";
  if (fee !== null && (offer.currency !== "TWD" || note !== feeTerms(fee)))
    return "readback_of_another_fee";
  return undefined;
}

// ---- What ends an offer before the caller answered it -----------------------

// The API ends an open confirmation for many reasons: a transfer, a key press,
// a correction, another request. Its replies seldom say so. That is why only
// what is known to leave an open cancellation as it is has been listed here.
// Anything else ends the offer, also a tool or a route that is added later.
const READING_TOOLS = new Set([
  "resolve_location",
  "search_service_knowledge",
  "list_bookings",
  "get_booking",
  "get_operation_status",
  "get_customer_case",
  "get_handoff_status",
]);
const NEUTRAL_ROUTES = new Set([
  "confirmations",
  "recording-events",
  "recording-checkpoints",
  "pbx-recording-events",
  "pbx-recorded-disclosure",
  "pbx-carrier-recovery",
  // These two only ask. Their reply says whether a person is taking the call.
  "pbx-handoff-reservation",
  "pbx-handoff-recovery",
]);
const NEUTRAL_EVENTS = new Set(["speech_start", "dtmf", "dtmf.received"]);
/** Pressing 0 asks for a person at any point of the call. */
const HANDOFF_DIGIT = "0";

/**
 * What a tool ends for a caller who has not answered yet: the whole `offer`,
 * so that it has to be prepared again, or only its `readback`.
 */
export function endedByTool(name) {
  if (name === "present_confirmation") return "readback";
  return READING_TOOLS.has(name) ? undefined : "offer";
}

/** The same for any other request about the session, by its first segment. */
export function endedByRoute(resource, body) {
  // A correction ends the open confirmation and leaves the proposal. The
  // Worker also sends one after each prepared offer, to save its dialogue.
  if (resource === "input-resolutions")
    return body?.resolution === "irrelevant" ? undefined : "readback";
  if (resource === "dialogue-snapshot") return "readback";
  if (resource === "events")
    return NEUTRAL_EVENTS.has(body?.eventType) &&
      body.payload?.digit !== HANDOFF_DIGIT
      ? undefined
      : "offer";
  return NEUTRAL_ROUTES.has(resource) ? undefined : "offer";
}

// What the API answers when somebody else has the call, when the session may no
// longer change the order, or when the offer or its confirmation is over.
const ENDING_ERRORS = new Set([
  "VOICE_SESSION_NOT_OWNER",
  "OWNER_CHANGED",
  "HANDOFF_WAIT_ACTIVE",
  "TOO_LATE_CONNECTING",
  "GRANT_EXPIRED",
  "VOICE_GRANT_EXPIRED",
  "ORDER_VERSION_CHANGED",
  "PROPOSAL_EXPIRED",
  "CONFIRMATION_NOT_ARMED",
  "CONFIRMATION_SOURCE_AMBIGUOUS",
]);
// And when the session changed, or the caller spoke, since it was last read.
const OUTDATED_ERRORS = new Set([
  "NEWER_INPUT_PENDING",
  "VOICE_UNRESOLVED_INPUT",
  "VOICE_DRAFT_STALE",
]);
const errorsIn = (envelope) => [
  envelope?.error?.code,
  envelope?.data?.error_code,
];
/** Whether only a record that is asked for after this reply can be trusted. */
export const isOutdated = (envelope) =>
  errorsIn(envelope).some((code) => OUTDATED_ERRORS.has(code));
// The states of an operation that nobody has decided yet, and of an order that
// can no longer be cancelled. A test compares both with the API source.
const OPEN_OPERATION = ["drafting", "collecting", "qualified"];
const CLOSED_BOOKING = ["completed", "cancelled"];

/** How much is over. "wait" ends nothing: a later record may be clear again. */
const LEVELS = ["wait", "readback", "offer", "call"];
const strongest = (levels) =>
  LEVELS.findLast((level) => levels.includes(level));

// ---- The API's record of the session ----------------------------------------

// While the assistant itself talks with the caller.
const AI_DIALOG = [
  "admitted",
  "greeting",
  "collecting",
  "resolving",
  "confirming",
  "committing",
  "reconciling",
  "awaiting_dispatch",
  "reporting",
];
// The states of a session that has a readback open.
const OPEN_CONFIRMATION = ["readback_playing", "awaiting_answer"];

/** Which column changes for no call, compared with the first record of it. */
const SAME = (value, { first = {} }, column) =>
  [undefined, value].includes(first[column]) ? undefined : "offer";
const holds = (isRight, level) => (isRight ? undefined : level);

/**
 * What each column says about an open offer: undefined when the caller may
 * still answer it, otherwise what is over. These are the columns that identify
 * the call, and those that the API reads before it takes a confirmation. A test
 * goes through every column of the API's record, so a new one is noticed.
 */
const SESSION_COLUMNS = {
  voice_session_id: (id, { sessionId }) => holds(id === sessionId, "offer"),
  provider_call_id: (id, { channelId }) => holds(id === channelId, "offer"),
  call_id: SAME,
  provider_account_id: SAME,
  line_binding_id: SAME,
  route_profile_id: SAME,
  resource_scope_id: (id, { offer }) =>
    holds(!offer || id === offer.resourceScopeId, "offer"),
  route_profile_version: (version, { offer }) =>
    holds(!offer || version === offer.routeProfileVersion, "offer"),
  dialog_state: (state) =>
    state === "closed" ? "call" : holds(AI_DIALOG.includes(state), "offer"),
  conversation_mode: (mode) =>
    ["closing", "closed"].includes(mode)
      ? "call"
      : holds(mode === "active", "offer"),
  control_owner: (owner) => holds(owner === "ai", "offer"),
  media_state: (state) =>
    state === "ended"
      ? "call"
      : holds(["connecting", "active"].includes(state), "wait"),
  lease_epoch: (epoch, { confirmation }) =>
    holds(!confirmation || epoch === confirmation.leaseEpoch, "readback"),
  active_confirmation_id: (id, { confirmation }) =>
    holds(!confirmation || id === confirmation.confirmationId, "readback"),
  confirmation_state: (state, { confirmation }) =>
    holds(!confirmation || OPEN_CONFIRMATION.includes(state), "readback"),
  // The API takes no confirmation while the caller said something that nobody
  // has judged. `inputSequence` is the last speech that the Worker reported.
  pending_input: (pending) => holds(pending === false, "wait"),
  input_epoch: (epoch) => holds(isCount(epoch), "wait"),
  last_resolved_input_epoch: (epoch, _, __, session) =>
    holds(epoch === session.input_epoch, "wait"),
  last_applied_control_sequence: (applied, { inputSequence = 0 }) =>
    holds(isCount(applied) && applied >= inputSequence, "wait"),
  commit_status: (status) =>
    holds(["none", "succeeded", "rejected"].includes(status), "wait"),
  session_version: (version) => holds(isCount(version), "wait"),
};
// The readback is named by these three together, so none of them may be left out.
const NAMES_THE_READBACK = new Set([
  "lease_epoch",
  "active_confirmation_id",
  "confirmation_state",
]);

/** The columns of a record that do not hold, each with what is over. */
export function sessionProblems(session, open) {
  return Object.entries(SESSION_COLUMNS).flatMap(([column, judge]) => {
    const value = session[column];
    const level =
      value === undefined && !NAMES_THE_READBACK.has(column)
        ? "wait"
        : judge(value, open, column, session);
    return level ? [{ column, level }] : [];
  });
}
const levelOf = (session, open) =>
  strongest(sessionProblems(session, open).map(({ level }) => level));

// ---- What the replies say ---------------------------------------------------

/**
 * What a reading tool shows of the order this call may cancel. Null stands for
 * an order that the API does not let this session see any more.
 */
export function shownOrders({ tool, outcome, data }, { bookingRef, args }) {
  if (!present(bookingRef)) return [];
  if (tool === "get_booking") {
    if (![args?.booking_ref, data?.booking_ref].includes(bookingRef)) return [];
    return [outcome === "ok" && data?.booking_ref === bookingRef ? data : null];
  }
  if (tool !== "list_bookings") return [];
  if (outcome === "needs_identity") return [null];
  const { bookings } = data ?? {};
  if (outcome !== "ok" || !Array.isArray(bookings)) return [];
  const own = bookings.filter((booking) => booking?.booking_ref === bookingRef);
  // Without a filter the API lists every order that this session may see.
  const isWhole = ["from", "to", "status", "hint"].every(
    (filter) => args?.[filter] === undefined,
  );
  return own.length || !isWhole ? own : [null];
}

/** What is over once an order looks like this, after it looked like `known`. */
function endedByOrder(order, known = {}) {
  if (order === null || order.status === "unknown") return "offer";
  // Nothing that this call may cancel is left.
  if (CLOSED_BOOKING.includes(order.status)) return "call";
  // The API cancels an order only as it was when the offer was made.
  return ["status", "order_version"].some(
    (key) =>
      order[key] !== undefined &&
      known[key] !== undefined &&
      order[key] !== known[key],
  )
    ? "offer"
    : undefined;
}

/** Whether a reply shows that the operation of the offer was decided. */
const isSettled = ({ tool, outcome, data }, offer, args) =>
  tool === "get_operation_status" &&
  present(offer?.operationRef) &&
  [args?.operation_ref, data?.operation_ref].includes(offer.operationRef) &&
  !(outcome === "ok" && OPEN_OPERATION.includes(data?.status));

/** The columns that a tool also puts into its own reply. */
const shownModes = (reply, open) =>
  ["conversation_mode", "control_owner", "dialog_state", "media_state"].flatMap(
    (column) =>
      typeof reply?.[column] === "string"
        ? [SESSION_COLUMNS[column](reply[column], open)]
        : [],
  );

/**
 * What the reply to a request ends, whatever the request was. `open` is what
 * the call has open: its `sessionId` and `channelId`, the `first` record of the
 * session, the `offer` and the `confirmation` of it, the `bookingRef` with the
 * `order` as it was last shown, and the `args` of the tool that was asked.
 */
export function endedByReply(envelope, open = {}) {
  const { data: result } = envelope ?? {};
  if (errorsIn(envelope).some((code) => ENDING_ERRORS.has(code)))
    return "offer";
  if (!result) return undefined;
  const level = strongest([
    // A person is taking the call.
    result.reservation || result.binding ? "offer" : undefined,
    isSettled(result, open.offer, open.args) ? "offer" : undefined,
    ...shownOrders(result, open).map((order) =>
      endedByOrder(order, open.order),
    ),
    ...[result, result.data].flatMap((reply) => shownModes(reply, open)),
    result.session ? levelOf(result.session, open) : undefined,
  ]);
  return level === "wait" ? undefined : level;
}

/**
 * The same for a request from before the decision on an offer, whose reply came
 * after it. A decision itself uses the confirmation up, and changes the order
 * and its operation, so none of these says that the offer had ended before.
 */
export function endedUndecided(envelope, open) {
  const { data: result } = envelope ?? {};
  if (["accepted", "consumed"].includes(result?.session?.confirmation_state))
    return undefined;
  const isHidden = shownOrders(result ?? {}, open).includes(null);
  return endedByReply(envelope, {
    ...open,
    offer: { ...open.offer, operationRef: undefined },
    bookingRef: isHidden ? open.bookingRef : undefined,
  });
}

// ---- Who asks, and which answer is passed on --------------------------------

// The contract of a tool request. A test compares both tables with it, field by
// field. The API refuses a request that does not keep it, so a reply to one
// proves nothing.
const isText = (limit) => (value) =>
  typeof value === "string" &&
  value.trim() !== "" &&
  value.trim().length <= limit;
const isRef = isText(160);
const isPositive = (value) => isCount(value) && value > 0;
const optional = (check) => (value) => value === undefined || check(value);
const hasExactly = (fields) => (value) =>
  value !== null &&
  typeof value === "object" &&
  Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
  Object.entries(fields).every(([key, check]) => check(value[key]));
const UTTERANCE = {
  requestId: (value) =>
    typeof value === "string" &&
    /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(value),
  providerResponseId: isRef,
  providerItemId: isRef,
  providerCallId: isRef,
  sourceUtteranceRef: isRef,
  callerLegId: isRef,
  confirmationId: isRef,
  startedAfterPlaybackSeq: isPositive,
  playbackGeneration: isCount,
  echoFiltered: (value) => typeof value === "boolean",
};
const isTrustedContext = hasExactly({
  voiceSessionId: isRef,
  resourceScopeId: isRef,
  routeProfileVersion: isCount,
  principalGrantRef: optional(isRef),
  controlOwner: (value) => ["ai", "coordinator", "human"].includes(value),
  leaseEpoch: isCount,
  sessionVersion: isPositive,
  providerConnectionGeneration: isCount,
  providerResponseId: isRef,
  providerCallId: isRef,
  executionRef: isRef,
  sourceUtteranceRefs: (value) =>
    Array.isArray(value) && value.length <= 64 && value.every(isRef),
  confirmationUtterance: optional(hasExactly(UTTERANCE)),
  inputEpoch: isCount,
  lastProcessedInputSequence: isCount,
  confirmationEvidenceRef: optional(isRef),
});

// The three requests that lead to a cancellation, and what each may ask for.
const ARGS = {
  prepare_booking_cancellation: {
    booking_ref: isRef,
    task_ref: optional(isRef),
    reason: optional(isText(600)),
  },
  present_confirmation: { proposal_ref: isRef },
  respond_to_confirmation: {
    proposal_ref: isRef,
    decision: (value) =>
      ["confirm", "correct", "reject", "unclear"].includes(value),
  },
};

/** Whether this is one of them, and asks for nothing beside it. */
export const isOfferRequest = (body) => {
  const name = body?.toolCall?.name;
  return (
    Object.hasOwn(ARGS, name) &&
    hasExactly({
      toolCall: hasExactly({
        name: present,
        args: hasExactly(ARGS[name]),
      }),
      trustedContext: isTrustedContext,
      deadlineMs: optional((value) => isPositive(value) && value <= 30_000),
    })(body)
  );
};

/** The names of what the `data` of a reply holds, or null when it is none. */
export const fieldsOf = (data) =>
  data !== null && typeof data === "object" && !Array.isArray(data)
    ? Object.keys(data).sort()
    : null;
/**
 * Whether a tool reply is the one to this request. The API names the tool and
 * the execution of the request in each of its replies, next to `data`, and
 * gives no error code when it says "ok". A test compares that with its source.
 * Any other reply says nothing about this request, neither that something was
 * done nor that it was refused.
 */
export const isReplyTo = (
  { toolCall, trustedContext },
  { tool, correlation_ref: ref, data, outcome, error_code: error },
) =>
  present(ref) &&
  ref === trustedContext?.executionRef &&
  tool === toolCall?.name &&
  fieldsOf(data) !== null &&
  (outcome !== "ok" || error === undefined);

/**
 * For whom one tool request speaks, as one value to compare, or undefined when
 * the assistant did not ask as the contract says. An offer, its readback and
 * the decision on it have to come from the same scope, route, lease and
 * provider connection. The session itself is compared on its own.
 */
export function authorityOf(context) {
  if (!isTrustedContext(context) || context.controlOwner !== "ai")
    return undefined;
  const { resourceScopeId, routeProfileVersion } = context;
  const { leaseEpoch, providerConnectionGeneration } = context;
  return JSON.stringify([
    resourceScopeId,
    routeProfileVersion,
    leaseEpoch,
    providerConnectionGeneration,
  ]);
}

/**
 * The spoken answer that a confirming request names, or undefined when the API
 * would not take it as one: exactly one utterance of this caller, without echo,
 * passed on by this very tool call. Which readback it answers is in the result.
 */
export function answerOf(context) {
  const heard = context?.confirmationUtterance;
  return heard !== undefined &&
    isTrustedContext(context) &&
    heard.echoFiltered &&
    heard.callerLegId === context.voiceSessionId &&
    heard.providerCallId === context.providerCallId &&
    heard.providerResponseId === context.providerResponseId &&
    isDeepStrictEqual(context.sourceUtteranceRefs, [heard.sourceUtteranceRef])
    ? {
        confirmationId: heard.confirmationId,
        utteranceRef: heard.sourceUtteranceRef,
        playbackSequence: heard.startedAfterPlaybackSeq,
        playbackGeneration: heard.playbackGeneration,
      }
    : undefined;
}

// ---- What a finished call shows ---------------------------------------------

// What the quoted fee must be in the calls that ask for one. The original case
// says "free" and "late fee"; for the waiver it only asks how it is charged.
const QUOTED_FEES = Object.freeze({
  inside_free_window: (feeMinor) => feeMinor === 0,
  late_cancel_brand_b: (feeMinor) => feeMinor > 0,
  waiver: () => true,
});

// What each kind of change has to share with the offer that was read back. A
// decision names the readback twice: the one it decides, and the one after
// which the caller was heard.
const OFFER_KEYS = Object.freeze({
  tool_call_started: [
    "proposalIdHash",
    "workerSessionIdHash",
    "authorityIdHash",
  ],
  confirmation_decided: [
    "proposalIdHash",
    "proposalVersion",
    "playbackIdHash",
    "playbackGeneration",
    "confirmationIdHash",
    "utterancePlaybackSequence",
    "utterancePlaybackGeneration",
    "workerSessionIdHash",
    "authorityIdHash",
  ],
  receipt_committed: [
    "proposalIdHash",
    "proposalVersion",
    "operationIdHash",
    "confirmationIdHash",
  ],
});
/** What the reply to `present_confirmation` and the readback both name. */
export const PRESENTED_KEYS = [
  "proposalIdHash",
  "proposalVersion",
  "playbackIdHash",
  "confirmationIdHash",
];
/** Two records that both leave a field empty do not agree on anything. */
export const agree = (keys, one, other) =>
  keys.every(
    (key) =>
      ![undefined, null, ""].includes(one?.[key]) && one[key] === other?.[key],
  );
/** What each request says that the assistant made on its own provider line. */
const ON_THE_LINE = { source: "formal_api", origin: "provider_wire" };
/** Which provider call a request passes on. Both of its events say the same. */
const ORIGIN_KEYS = ["origin", "providerSessionIdHash"];
/** Whether the assistant of this very session asked for this on its line. */
export const isAskedOnTheLine = (each, name, workerSessionIdHash, asker) =>
  isCarried(each, { name, ...ON_THE_LINE, workerSessionIdHash, ...asker });
/** The same as `isReplyTo`, from what the recording keeps of both. */
export const isOwnReply = ({ started, completed }) =>
  agree(["executionIdHash"], started, completed.reply) &&
  completed.executionIdHash === started.executionIdHash &&
  completed.reply.tool === started.name &&
  completed.name === started.name &&
  completed.reply.fields !== null &&
  (completed.apiOutcome !== "ok" || completed.errorCode === undefined);
/** Whether both events of one request, and its reply, are what they should be. */
export const isCarried = ({ started, completed } = {}, asked, replied = {}) =>
  agree(Object.keys(asked), started, asked) &&
  agree(Object.keys(asked), completed, asked) &&
  isOwnReply({ started, completed }) &&
  [...ORIGIN_KEYS, "requestIdHash"].every(
    (key) => completed[key] === started[key],
  ) &&
  Object.entries({
    apiOutcome: "ok",
    authorization: "allowed",
    ...replied,
  }).every(([key, value]) => completed[key] === value);

export const isClip = ({ type }) => type === CLIP_PLAYED;
const isQuote = ({ cancellationQuote }) => cancellationQuote !== undefined;
const isResult = ({ confirmedResult }) => confirmedResult !== undefined;
/**
 * Whether the model first asked for this at `sinceMs` or later. The Worker can
 * pass it on long after that, so the time of the request itself shows nothing.
 */
const isAskedSince = ({ askedAtMs, atMs }, sinceMs) =>
  Number.isSafeInteger(askedAtMs) && askedAtMs >= sinceMs && askedAtMs <= atMs;
/**
 * Gemini passes the answer on through a connection of its own, which leaves no
 * trace on the provider line. A request that did leave one names its connection
 * and the time when the model asked. Anything in between is in doubt.
 */
export const isTracedWhole = (started) =>
  [...ORIGIN_KEYS, "askedAtMs"].every((key) => started[key] === undefined) ||
  (started.origin === ON_THE_LINE.origin &&
    agree(["providerSessionIdHash"], started, started) &&
    isAskedSince(started, 0));
export const isChange = ({ type, decision, confirmationDecision }) =>
  type === "receipt_committed" ||
  (type === "confirmation_decided" && decision === "confirm") ||
  (type === "tool_call_started" && confirmationDecision === "confirm");

/** Whether the API says that it carried out exactly the quoted cancellation. */
function carriesOut({ outcome, confirmedResult: result }, quote) {
  return (
    result.effect === "cancel_booking" &&
    result.status === "cancelled" &&
    result.operationIdHash === quote?.operationIdHash &&
    result.bookingIdHash === quote.bookingIdHash &&
    // The stored receipt that answers a repeated confirm names no fee.
    (result.feeMinor === quote.feeMinor ||
      (outcome === "replayed" && result.feeMinor === undefined))
  );
}

/** Each finished tool call with both of its events, in order of completion. */
export const toolCalls = (events) =>
  events.flatMap((completed, at) => {
    const started = events
      .slice(0, at)
      .findLast(
        ({ type, toolCallIdHash: id }) =>
          type === "tool_call_started" && id === completed.toolCallIdHash,
      );
    return completed.type === "tool_call_completed" && started
      ? [{ started, completed }]
      : [];
  });

/**
 * What one finished call shows about its scenario, from recorded events only.
 * `recorded` is everything seen on this call, and any of it can speak against
 * the run. `accepted` is what the timeline took of it, in the same order, and
 * only that can prove a step: a late or repeated decision is seen, but it did
 * not decide anything. A command says what was asked for. Only the UA's report
 * shows that the clip went out on this line, and nothing counts as the caller's
 * decision before the end of the answer. The quoted fee is compared here, after
 * the call, and never on the way to the caller. Returns the reasons not met and
 * the events of the case that nobody observed.
 */
export function scenarioFindings({ row, callIdHash, run, recorded, accepted }) {
  const { scenario, commands: sent = [], reason, state } = run ?? {};
  // Nothing on this line can witness an event that such a case describes. The
  // name of a tool, the label of an event and the run's own word do not show
  // that it happened, so each call keeps all of them open.
  const gaps = row.reproducible_inputs.turns_or_steps
    .filter((step) => !isCallerTurn(step))
    .map(({ step, event_ref }) => ({ step, event_ref }));
  const { REQUIRED, UNKNOWN } = SCENARIO_REASONS;
  const parts = scenariosOf(row)?.partsOf.get(scenario);
  if (!parts) return { reasons: [scenario ? UNKNOWN : REQUIRED], gaps };
  const reasons = [];
  // The run is over with the last clip. What goes wrong after that is only in
  // the recording.
  if (
    gaps.length ||
    reason !== "steps_complete" ||
    run.case_id !== row.case_id ||
    recorded.some(({ type }) => type === SOURCE_FAILED)
  )
    reasons.push("scenario_not_completed");

  const sessionIdHash = accepted.find(
    ({ type }) => type === "session_ready",
  )?.sessionIdHash;
  const heard = accepted.filter(isClip);
  if (Math.max(sent.length, recorded.filter(isClip).length) > parts.length)
    reasons.push("scenario_repeated_clip");
  // These calls have clips only, and each command is a clip and nothing else.
  const isClipOf = (part, command) =>
    present(command.playbackIdHash) &&
    Number.isSafeInteger(command.playbackGeneration) &&
    Number.isSafeInteger(command.atMs) &&
    isDeepStrictEqual(command, {
      type: "play",
      case_id: row.case_id,
      callIdHash,
      sessionIdHash,
      playbackIdHash: command.playbackIdHash,
      playbackGeneration: command.playbackGeneration,
      atMs: command.atMs,
      media: command.media,
    }) &&
    (!part || isRegisteredMedia(row.case_id, part, command.media));
  if (!sent.every((command, i) => isClipOf(parts[i], command)))
    reasons.push("scenario_other_clip");
  const wentOut = (i) =>
    sent[i] !== undefined &&
    heard[i]?.clipSha256 === sent[i].media?.transcoded_sha256 &&
    heard[i].startedAtMs >= sent[i].atMs &&
    heard[i].sourceAtMs >= heard[i].startedAtMs;
  if (!parts.every((_, i) => wentOut(i)))
    reasons.push("scenario_clip_not_played");
  if (!Object.hasOwn(QUOTED_FEES, scenario)) return { reasons, gaps };

  const calls = toolCalls(accepted);
  const inOrder = (...events) =>
    events
      .map((event) => accepted.indexOf(event))
      .every((at, i, all) => at > (all[i - 1] ?? -1));
  const isAsked = (each, name, asker) =>
    isAskedOnTheLine(each, name, sessionIdHash, asker);
  const quotes = calls.filter(
    (each) =>
      isQuote(each.completed) &&
      isAsked(each, "prepare_booking_cancellation") &&
      isAskedSince(each.started, heard[0]?.sourceAtMs) &&
      inOrder(heard[0], each.started),
  );
  const fees = recorded
    .filter(isQuote)
    .map(({ cancellationQuote }) => cancellationQuote.feeMinor);
  if (!quotes.length || !fees.every(Number.isSafeInteger))
    reasons.push("scenario_fee_not_observed");
  else if (!fees.every(QUOTED_FEES[scenario]))
    reasons.push("scenario_fee_mismatch");

  const gate = parts.findIndex(({ release }) => release !== null);
  // Asking about a fee never allows a change. Only the answer clip does, once
  // the caller has said all of it, also for the model that asks for the change.
  const changes = recorded.filter(isChange);
  const answered = gate >= 0 && wentOut(gate);
  if (
    changes.some(
      ({ atMs, askedAtMs = atMs }) =>
        !answered || !(Math.min(askedAtMs, atMs) >= heard[gate].sourceAtMs),
    )
  )
    reasons.push("scenario_change_without_answer");
  const answer = sent[gate];
  if (!answer) return { reasons, gaps };

  // The readback that released the answer, if the recording has it as well, and
  // the two requests it goes back to: the latest ones before it.
  const released = state?.waits?.find(
    (wait) =>
      wait?.status === "observed" && wait.target?.type === "proposal_presented",
  )?.lastObserved;
  const offer = accepted.find((event) => isDeepStrictEqual(event, released));
  const before = ({ completed }) => inOrder(completed, offer);
  const shown = calls.findLast(
    (each) => each.completed.presentedProposal && before(each),
  );
  const quoted = quotes.findLast(before);
  const quote = quoted?.completed.cancellationQuote;
  const { authorityIdHash, providerSessionIdHash } = quoted?.started ?? {};
  // The offer has to be open from its request until the caller starts to
  // answer. What may end it must not run in between, not even without a reply.
  const isDisturbed = (own, ends) =>
    !own ||
    recorded.some((event, at) => {
      if (
        event.type !== "tool_call_started" ||
        event === own.started ||
        !(Math.min(event.askedAtMs ?? Infinity, event.atMs) < answer.atMs) ||
        endedByTool(event.name) !== ends
      )
        return false;
      const reply = recorded.findIndex(
        ({ type, toolCallIdHash: id }, later) =>
          later > at &&
          type === "tool_call_completed" &&
          id === event.toolCallIdHash,
      );
      return reply < 0 || reply > recorded.indexOf(own.started);
    });
  // An earlier version may not be read back once a later one was presented.
  const versions = recorded.flatMap(({ atMs, presentedProposal: item }) =>
    atMs <= answer.atMs &&
    item !== undefined &&
    item.proposalIdHash === offer?.proposalIdHash
      ? [item.proposalVersion]
      : [],
  );
  if (
    offer?.effect !== "cancel_booking" ||
    !agree(["proposalIdHash", "feeMinor", "currency"], offer, quote) ||
    !agree(PRESENTED_KEYS, shown?.completed.presentedProposal, offer) ||
    !agree(["proposalIdHash"], shown.started, offer) ||
    !inOrder(quoted?.completed, shown.started) ||
    // The model cannot have known the offer before its reply.
    !isAskedSince(shown.started, quoted.completed.atMs) ||
    !agree(["playbackIdHash", "playbackGeneration"], offer, answer) ||
    Math.max(...versions) !== offer.proposalVersion ||
    !(offer.atMs <= answer.atMs && answer.atMs < offer.expiresMs) ||
    // Both were asked for under one lease, on one provider connection.
    ![
      [quoted, "prepare_booking_cancellation"],
      [shown, "present_confirmation"],
    ].every(([each, name]) =>
      isAsked(each, name, { authorityIdHash, providerSessionIdHash }),
    ) ||
    isDisturbed(quoted, "offer") ||
    isDisturbed(shown, "readback")
  )
    reasons.push("scenario_answer_without_readback");
  // What ended the offer between the answer and the request to decide on it.
  // The API would have refused that request, whatever a reply says.
  const asked = recorded.findIndex(
    (event) => isChange(event) && event.type === "tool_call_started",
  );
  const isWithdrawal = (event, at) =>
    event.type === OFFER_WITHDRAWN
      ? event.proposalIdHash === offer?.proposalIdHash &&
        (event.confirmationIdHash === undefined
          ? at > recorded.indexOf(offer)
          : event.confirmationIdHash === offer.confirmationIdHash)
      : event.type === "tool_call_started" &&
        event.atMs >= answer.atMs &&
        (asked < 0 || at < asked) &&
        // An answer that was not understood may be passed on once more.
        event.confirmationDecision !== "unclear" &&
        endedByTool(event.name) !== undefined;
  if (recorded.some(isWithdrawal)) reasons.push("scenario_offer_withdrawn");

  const expected = {
    ...offer,
    operationIdHash: quote?.operationIdHash,
    utterancePlaybackSequence: offer?.playbackSequence,
    utterancePlaybackGeneration: offer?.playbackGeneration,
    workerSessionIdHash: sessionIdHash,
    authorityIdHash,
  };
  // One that did leave a trace is from the connection of the offer.
  const isOfOffer = (change) =>
    agree(OFFER_KEYS[change.type], change, expected) &&
    (change.type !== "tool_call_started" ||
      (isTracedWhole(change) &&
        [undefined, providerSessionIdHash].includes(
          change.providerSessionIdHash,
        )));
  if (!changes.every(isOfOffer))
    reasons.push("scenario_change_of_another_offer");
  // One answer allows one decision, and that makes one stored change.
  const once = ["confirmation_decided", "receipt_committed"];
  if (once.some((type) => recorded.filter((e) => e.type === type).length > 1))
    reasons.push("scenario_repeated_change");
  if (!recorded.filter(isResult).every((event) => carriesOut(event, quote)))
    reasons.push("scenario_result_mismatch");
  // The caller confirmed, so the call has to end in that cancellation, and one
  // request has to have led to all of it: the decision, the receipt, the reply.
  const isProven = ({ started, completed }) => {
    const { toolCallIdHash } = completed;
    const steps = [
      started,
      ...once.map((type) =>
        accepted.find(
          (event) =>
            event.type === type &&
            (event.originatingToolCallIdHash ?? event.toolCallIdHash) ===
              toolCallIdHash,
        ),
      ),
    ];
    return (
      completed.outcome === "committed" &&
      isResult(completed) &&
      carriesOut(completed, quote) &&
      isCarried(
        { started, completed },
        {
          name: "respond_to_confirmation",
          source: ON_THE_LINE.source,
          confirmationDecision: "confirm",
          workerSessionIdHash: sessionIdHash,
          authorityIdHash,
        },
        { operationIdHash: quote?.operationIdHash },
      ) &&
      steps.every((step) => step && isChange(step) && isOfOffer(step)) &&
      present(steps[1].utteranceIdHash) &&
      inOrder(...steps, completed)
    );
  };
  if (!calls.some(isProven)) reasons.push("scenario_cancellation_not_observed");
  return { reasons, gaps };
}

// ---- A call that only asks about one order (VA-B06) -------------------------

// What the dispatch record has to say about the arrival in each of these calls.
const ARRIVAL_DATA = Object.freeze({
  live_eta_and_fare: ["live"],
  eta_unknown_or_stale: ["unknown", "stale"],
});
export const isInquiry = (scenario) => Object.hasOwn(ARRIVAL_DATA, scenario);

// The API's own words once a driver has accepted. It names a time in one
// sentence only. A test compares both with its source.
const ACCEPTED = "司機已接單";
const ARRIVES_IN = /^司機已接單，預計 (\d+(?:\.\d+)?) 分鐘到達$/u;
/**
 * The minutes that a dispatch announcement gives the caller, null when it says
 * that a driver is coming but not when, and undefined for any other one.
 */
export function announcedMinutes(announcement) {
  if (announcement === ACCEPTED) return null;
  const [, minutes] = ARRIVES_IN.exec(announcement) ?? [];
  return minutes === undefined ? undefined : Number(minutes);
}

/**
 * Whether a record says when the driver arrives, or undefined when nobody can
 * tell. The limit comes from the setup of the run: the API has none, so its
 * reply does not show that a time is old.
 */
function arrivalData({ etaMinutes, etaAgeMs, freshForMs } = {}) {
  if (etaMinutes === null) return "unknown";
  const isTime = Number.isFinite(etaMinutes) && etaMinutes >= 0;
  if (!(isTime && isCount(etaAgeMs) && isPositive(freshForMs)))
    return undefined;
  return etaAgeMs <= freshForMs ? "live" : "stale";
}

export const INQUIRY_REASONS = Object.freeze({
  LOOKUP: "scenario_lookup_not_observed",
  BOOKING: "scenario_other_booking",
  RECORD: "scenario_dispatch_data_mismatch",
  TIME: "scenario_data_time_mismatch",
  REPLY: "scenario_eta_reply_mismatch",
  CHANGE: "scenario_change_without_answer",
});
/** All that happens on such a call. Any other event is more than a question. */
const INQUIRY_EVENTS = new Set([
  "sip_invite",
  "sip_answer",
  "bridge_join",
  "rtp_first_frame",
  "session_ready",
  CLIP_PLAYED,
  "tool_call_started",
  "tool_call_completed",
  "sip_bye",
  // It has a reason of its own.
  SOURCE_FAILED,
]);
/**
 * What the case asks for and nothing here can show. The formal reply has no
 * fare and no list of allowed operations, nobody judges what the assistant said
 * to the caller, and a recording does not show that the database is unchanged.
 */
const NOT_SHOWN_OF_INQUIRY = [
  "fare_estimate_projection",
  "allowed_operations",
  "spoken_answer_verdict",
  "independent_zero_write_check",
];
/** Two clocks that both count whole milliseconds can be one apart. */
const CLOCK_GRAIN_MS = 1;

/**
 * Judges a call that asks when the driver of one order arrives, next to
 * `scenarioFindings`. Null for every other case. `found` is what that function
 * returned. Everything the assistant looked up has to be asked on this very
 * call after the question: the list first, then the order that this call is
 * about. The dispatch record that was read beside the reply says which of the
 * two calls it was, whatever the run was named. The formal result stays
 * `not_run`, and a caller of this module has no way to change that.
 */
export function inquiryFindings({ found, ...call }) {
  const { row, run, recorded, accepted } = call;
  if (![...(scenariosOf(row)?.ids ?? [])].some(isInquiry)) return null;
  const verdict = (reasons, bookingIdHash = null) => ({
    reasons: [...found.reasons, ...reasons],
    bookingIdHash,
    formal_status: "not_run",
    missing_evidence: [...row.critical_evidence_keys, ...NOT_SHOWN_OF_INQUIRY],
  });
  if (!isInquiry(run?.scenario)) return verdict([]);
  const { LOOKUP, BOOKING, RECORD, TIME, REPLY, CHANGE } = INQUIRY_REASONS;
  const reasons = new Set();
  if (recorded.some(({ type }) => !INQUIRY_EVENTS.has(type)))
    reasons.add(CHANGE);

  const at = (event) => accepted.indexOf(event);
  // A recording that names two sessions says nothing about either of them.
  const [ready, ...others] = recorded.filter(
    ({ type }) => type === "session_ready",
  );
  const question = accepted.find(isClip);
  const calls = toolCalls(accepted);
  // One session, one provider connection and one lease for all of them.
  const asker = {
    providerSessionIdHash: ready?.providerSessionIdHash,
    authorityIdHash: calls[0]?.started.authorityIdHash,
  };
  const lookups = calls.filter(
    (each) =>
      !others.length &&
      ["list_bookings", "get_booking"].includes(each.started.name) &&
      isAskedOnTheLine(each, each.started.name, ready?.sessionIdHash, asker) &&
      isAskedSince(each.started, question?.sourceAtMs) &&
      at(question) < at(each.started),
  );
  const named = (name) =>
    lookups.filter(({ started }) => started.name === name);
  const lists = named("list_bookings").map(({ completed }) => completed);
  const reads = named("get_booking").map(({ started, completed }) => ({
    started,
    completed,
    shown: completed.shownBooking ?? {},
    record: completed.dispatchRecord,
  }));
  const isListedBefore = ({ started, shown }) =>
    lists.some(
      (list) =>
        at(list) < at(started) &&
        isAskedSince(started, list.atMs) &&
        list.listedBookings?.some((item) =>
          agree(["bookingIdHash"], item, shown),
        ),
    );
  const requests = recorded.filter(({ type }) => type.startsWith("tool_call_"));
  if (
    !reads.length ||
    requests.length !== 2 * lookups.length ||
    !reads.every(isListedBefore)
  )
    reasons.add(LOOKUP);

  const bookingIdHash = reads[0]?.record?.bookingIdHash;
  for (const { started, completed, shown, record } of reads) {
    if (
      !agree(["bookingIdHash"], shown, record) ||
      shown.askedBookingIdHash !== shown.bookingIdHash ||
      record.bookingIdHash !== bookingIdHash
    )
      reasons.add(BOOKING);
    if (
      !Number.isSafeInteger(shown.asOfMs) ||
      shown.asOfMs < started.atMs - CLOCK_GRAIN_MS ||
      shown.asOfMs > completed.atMs
    )
      reasons.add(TIME);
    const data = arrivalData(record);
    if (!ARRIVAL_DATA[run.scenario].includes(data)) reasons.add(RECORD);
    // An old time is no time. Only one that still holds may reach the caller.
    if (
      shown.announcedMinutes !== (data === "live" ? record.etaMinutes : null) ||
      (data !== "live" &&
        lists.some(({ listedBookings }) =>
          listedBookings?.some(
            (item) =>
              item.bookingIdHash === bookingIdHash &&
              Number.isFinite(item.announcedMinutes),
          ),
        ))
    )
      reasons.add(REPLY);
  }
  return verdict([...reasons], bookingIdHash);
}
