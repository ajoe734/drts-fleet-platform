import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  callerLines,
  callerSegments,
  ttsSeeds,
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
  { segments = callerSegments, lines = callerLines } = {},
) {
  const rows = [
    ...segments,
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
        (row) =>
          row.step === step.step &&
          row.scriptSha256 === digest(step.content_or_event),
      );
    for (const { scenario, turnId, role } of own) {
      const parts = scenarios.get(scenario) ?? [];
      // A turn that is one whole line has no role and one unlabelled recording.
      parts.push({
        turnId,
        role: role ?? null,
        release: RELEASES[role] ?? null,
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

/**
 * Whether one clip command is the reviewed recording of this part. The labels
 * of the playback index are not proof: they come with the index. The seed row
 * fixes the role, the original and the PCMU bytes apart from it. No noise is
 * registered for these turns, so nothing may be mixed in either.
 */
export function isRegisteredMedia(caseId, { turnId, role }, media) {
  const seeds = ttsSeeds.filter(
    (seed) =>
      seed.caseId === caseId &&
      seed.turnId === turnId &&
      (seed.role ?? null) === role,
  );
  return (
    seeds.length === 1 &&
    media?.turn_id === turnId &&
    media.source_type === "synthetic_tts" &&
    media.original_sha256 === seeds[0].wavSha256 &&
    media.transcoded_sha256 === seeds[0].pcmuSha256 &&
    media.overlays?.length === 0
  );
}

/** What the UA reports once it has sent the last frame of a caller clip. */
export const CLIP_PLAYED = "caller_clip_played";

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

const LOST_SESSION = new Set([
  "VOICE_SESSION_NOT_OWNER",
  "OWNER_CHANGED",
  "HANDOFF_WAIT_ACTIVE",
]);
// The states of an operation that nobody has decided yet, and of an order that
// can no longer be cancelled. A test compares both with the API source.
const OPEN_OPERATION = ["drafting", "collecting", "qualified"];
const CLOSED_BOOKING = ["completed", "cancelled"];
// The states of a session that has a readback open.
const OPEN_CONFIRMATION = ["readback_playing", "awaiting_answer"];

/** Whether a reading tool shows that the order or its operation is settled. */
function isSettled({ tool, outcome, data }, offer, args) {
  if (tool === "get_operation_status")
    return (
      [args?.operation_ref, data?.operation_ref].includes(offer.operationRef) &&
      !(outcome === "ok" && OPEN_OPERATION.includes(data.status))
    );
  return [data, ...(data?.bookings ?? [])].some(
    (booking) =>
      booking?.booking_ref === offer.bookingRef &&
      CLOSED_BOOKING.includes(booking.status),
  );
}

/**
 * The same for the reply to a request, whatever the request was. `open` is what
 * the call has open: its `sessionId`, the `offer`, the `confirmation` of it, and
 * the `args` of the tool that was asked. A session record is the API's own word
 * on what may be answered, so it has to name this very confirmation.
 */
export function endedByReply({ data: result, error } = {}, open = {}) {
  if (LOST_SESSION.has(error?.code) || LOST_SESSION.has(result?.error_code))
    return "offer";
  // A person is taking the call.
  if (result?.reservation || result?.binding) return "offer";
  if (result && open.offer && isSettled(result, open.offer, open.args))
    return "offer";
  const session = result?.session;
  const states = [result, result?.data, session].filter(Boolean);
  if (
    states.some(
      ({
        conversation_mode: mode,
        control_owner: owner,
        dialog_state: state,
      }) =>
        ![undefined, "active"].includes(mode) ||
        ![undefined, "ai"].includes(owner) ||
        state === "closed",
    )
  )
    return "offer";
  if (!session) return undefined;
  if (![undefined, open.sessionId].includes(session.voice_session_id))
    return "offer";
  // Without a readback there is nothing to end. A later one needs its own proof.
  return !open.confirmation || isShownOpen(session, open.confirmation)
    ? undefined
    : "readback";
}

/** Whether a session record of the API shows this confirmation as the open one. */
export const isShownOpen = (session, { confirmationId, leaseEpoch }) =>
  session?.active_confirmation_id === confirmationId &&
  session?.lease_epoch === leaseEpoch &&
  OPEN_CONFIRMATION.includes(session?.confirmation_state);

// ---- Who asks, and which answer is passed on --------------------------------

const present = (value) => typeof value === "string" && value !== "";

/**
 * For whom one tool request speaks, as one value to compare, or undefined when
 * it does not say. An offer, its readback and the decision on it have to come
 * from the same scope, route, lease and provider connection. The session itself
 * is compared on its own.
 */
export function authorityOf({
  resourceScopeId,
  routeProfileVersion,
  controlOwner,
  leaseEpoch,
  providerConnectionGeneration,
} = {}) {
  return present(resourceScopeId) &&
    controlOwner === "ai" &&
    [routeProfileVersion, leaseEpoch, providerConnectionGeneration].every(
      Number.isSafeInteger,
    )
    ? JSON.stringify([
        resourceScopeId,
        routeProfileVersion,
        leaseEpoch,
        providerConnectionGeneration,
      ])
    : undefined;
}

/**
 * The spoken answer that a confirming request names, or undefined when the API
 * would not take it as one: exactly one utterance of this caller, without echo,
 * passed on by this very tool call. Which readback it answers is in the result.
 */
export function answerOf({
  voiceSessionId,
  providerCallId,
  providerResponseId,
  sourceUtteranceRefs,
  confirmationUtterance: heard,
} = {}) {
  return heard?.echoFiltered === true &&
    [
      heard.confirmationId,
      heard.sourceUtteranceRef,
      heard.providerCallId,
      heard.providerResponseId,
    ].every(present) &&
    heard.callerLegId === voiceSessionId &&
    heard.providerCallId === providerCallId &&
    heard.providerResponseId === providerResponseId &&
    isDeepStrictEqual(sourceUtteranceRefs, [heard.sourceUtteranceRef])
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
const PRESENTED_KEYS = [
  "proposalIdHash",
  "proposalVersion",
  "playbackIdHash",
  "confirmationIdHash",
];
const agree = (keys, one, other) =>
  keys.every((key) => one?.[key] !== undefined && one[key] === other?.[key]);
/** What each request says that the assistant made on its own provider line. */
const ON_THE_LINE = { source: "formal_api", origin: "provider_wire" };
/** Whether both events of one request, and its reply, are what they should be. */
const isCarried = ({ started, completed } = {}, asked, replied = {}) =>
  agree(Object.keys(asked), started, asked) &&
  agree(Object.keys(asked), completed, asked) &&
  Object.entries({
    apiOutcome: "ok",
    authorization: "allowed",
    ...replied,
  }).every(([key, value]) => completed[key] === value);

const isClip = ({ type }) => type === CLIP_PLAYED;
const isQuote = ({ cancellationQuote }) => cancellationQuote !== undefined;
const isResult = ({ confirmedResult }) => confirmedResult !== undefined;
const isChange = ({ type, decision, confirmationDecision }) =>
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
const toolCalls = (events) =>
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
  const { scenario, commands: sent = [], reason, state } = run;
  const parts = scenariosOf(row)?.partsOf.get(scenario);
  if (!parts) return { reasons: [SCENARIO_REASONS.UNKNOWN], gaps: [] };
  const reasons = [];
  // Nothing on this line can witness an event that such a case describes. The
  // name of a tool, the label of an event and the run's own word do not show
  // that it happened, so each call keeps all of them open.
  const gaps = row.reproducible_inputs.turns_or_steps
    .filter((step) => !isCallerTurn(step))
    .map(({ step, event_ref }) => ({ step, event_ref }));
  if (gaps.length || reason !== "steps_complete" || run.case_id !== row.case_id)
    reasons.push("scenario_not_completed");

  const sessionIdHash = accepted.find(
    ({ type }) => type === "session_ready",
  )?.sessionIdHash;
  const heard = accepted.filter(isClip);
  if (Math.max(sent.length, recorded.filter(isClip).length) > parts.length)
    reasons.push("scenario_repeated_clip");
  if (
    sent.some(
      (command, i) =>
        // These calls have clips only. Nothing else may have been sent.
        command.type !== "play" ||
        command.case_id !== row.case_id ||
        command.callIdHash !== callIdHash ||
        command.sessionIdHash !== sessionIdHash ||
        (parts[i] && !isRegisteredMedia(row.case_id, parts[i], command.media)),
    )
  )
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
  /** Whether the assistant of this very session asked for this on its line. */
  const isAsked = (each, name, asker) =>
    isCarried(each, {
      name,
      ...ON_THE_LINE,
      workerSessionIdHash: sessionIdHash,
      ...asker,
    });
  const quotes = calls.filter(
    (each) =>
      isQuote(each.completed) &&
      isAsked(each, "prepare_booking_cancellation") &&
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
  // the caller has said all of it.
  const changes = recorded.filter(isChange);
  const answered = gate >= 0 && wentOut(gate);
  if (
    changes.some(({ atMs }) => !answered || !(atMs >= heard[gate].sourceAtMs))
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
        !(event.atMs < answer.atMs) ||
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

  const expected = {
    ...offer,
    operationIdHash: quote?.operationIdHash,
    utterancePlaybackSequence: offer?.playbackSequence,
    utterancePlaybackGeneration: offer?.playbackGeneration,
    workerSessionIdHash: sessionIdHash,
    authorityIdHash,
  };
  // Gemini passes the answer on through a connection of its own, which leaves
  // no trace on the provider line. One that did leave a trace is the same one.
  const isOfOffer = (change) =>
    agree(OFFER_KEYS[change.type], change, expected) &&
    [undefined, providerSessionIdHash].includes(change.providerSessionIdHash);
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
