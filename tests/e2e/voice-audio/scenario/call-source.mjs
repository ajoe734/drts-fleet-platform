import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { eventTypes } from "./execution.mjs";
import {
  announcedMinutes,
  answerOf,
  authorityOf,
  CANCELLATION_READBACK,
  CLIP_PLAYED,
  endedByReply,
  endedByRoute,
  endedByTool,
  endedUndecided,
  fieldsOf,
  isInquiry,
  isOfferRequest,
  isOutdated,
  isReplyTo,
  measuredFee,
  OFFER_WITHDRAWN,
  READBACK_HEARD,
  readbackRefusal,
  SCENARIO_REASONS,
  sessionProblems,
  shownOrders,
  SOURCE_FAILED,
} from "./scenario-segments.mjs";
import { compileCase } from "./timeline.mjs";

// Turns what the selected UA, Asterisk, the formal Voice API and the Worker's
// provider observer really reported about one call into the `source` and `send`
// that executeCase already takes. Each input can only produce the event types
// it can witness, and nothing here has a way to submit text, a tool result or
// a business success. See call-source.md.

const STAGES = [
  "sip_invite",
  "sip_answer",
  "bridge_join",
  "rtp_first_frame",
  "session_ready",
];
const RTP_STAGE = STAGES.indexOf("rtp_first_frame");
/** The caller joins one bridge once. After any of these it is not there. */
const OFF_THE_BRIDGE = new Set([
  "ChannelLeftBridge",
  "StasisEnd",
  "ChannelHangupRequest",
  "ChannelDestroyed",
]);
const VOICE_API = /^(?:\/api)?\/callcenter\/voice\/(.+)$/u;
const CLIP_REFUSED = "clip_not_allowed";
const present = (value) => typeof value === "string" && value !== "";
const accepted = (status) => status >= 200 && status < 300;
const denied = (status) => [401, 403, 404].includes(status);

/**
 * A run clock in whole milliseconds. Node's hrtime and Python's
 * time.monotonic() both read CLOCK_MONOTONIC, so a UA on the same host can
 * report the instant it heard something instead of the instant we read it.
 */
export function createRunClock() {
  const origin = process.hrtime.bigint();
  const now = () => Number((process.hrtime.bigint() - origin) / 1_000_000n);
  return {
    now,
    at(deadline, wake) {
      let timer;
      // A Node timer can fire a fraction early. Never wake before the deadline.
      const arm = () => {
        const left = deadline - now();
        if (left <= 0 && timer !== undefined) wake();
        else timer = setTimeout(arm, Math.max(left, 0));
      };
      arm();
      return () => clearTimeout(timer);
    },
    fromMonotonicUs: (us) => Math.floor((us - Number(origin / 1000n)) / 1000),
  };
}

/** Which event or assistant playback each case reference stands for. */
function references(steps) {
  const events = new Map();
  const prompts = new Map();
  const readbackTurns = [];
  const offsets = new Map();
  const add = (type, ref) =>
    events.set(type, [...(events.get(type) ?? []), ref]);
  steps.forEach((step, index) => {
    const next = steps[index + 1];
    if (step.turn_id) {
      if (step.modality === "audio_speech_barge_in")
        offsets.set(step.turn_id, step.barge_in_offset_ms);
      return;
    }
    const readback = step.modality === "authoritative_readback";
    if (readback) readbackTurns.push(next?.turn_id ?? null);
    if (
      step.modality === "dialogue_clarification" ||
      (readback && next?.modality === "audio_speech_barge_in")
    )
      prompts.set(next?.turn_id, step.event_ref);
    else if (step.modality === "sip_answer_and_takeover")
      add("handoff_media_ack", step.event_ref);
    else if (eventTypes.has(step.modality))
      add(eventTypes.get(step.modality), step.event_ref);
  });
  return { events, prompts, readbackTurns, offsets };
}

/** The verifier's outcome vocabulary for one formal tool response. */
function toolOutcome(name, status, result) {
  if (!accepted(status)) return denied(status) ? "denied" : "failed";
  const { outcome, data = {} } = result ?? {};
  if (outcome === "needs_identity") return "denied";
  if (["needs_input", "needs_confirmation", "pending"].includes(outcome))
    return name === "resolve_location" && outcome === "needs_input"
      ? "succeeded"
      : "pending";
  if (outcome !== "ok") return "failed";
  if (name !== "respond_to_confirmation" || data.receipt_status !== "succeeded")
    return "succeeded";
  return data.idempotent_replay === true ? "replayed" : "committed";
}

function parseBody(body) {
  try {
    return JSON.parse(String(body));
  } catch {
    return undefined;
  }
}

/** The bytes of a recording, if these are still the ones it was named by. */
function bytesOf(audio) {
  try {
    const bytes = readFileSync(audio.path);
    const digest = createHash("sha256").update(bytes).digest("hex");
    return digest === audio.sha256 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param ua `dial(callId, { snapshots })`, `play(media)` and `hangup()` of the
 * selected UA. With `snapshots` it also reports speech that is still going on.
 * In a call whose clip waits for a readback, `report(n)` has to return the nth
 * thing it reported on this call. Without it that clip is never played.
 * @param selectTurn Judges which case turn the assistant audio asked for.
 * Without it only a readback bound by the formal API can release a reply.
 * @param readReceipt Reads the durable receipt of one operation and returns
 * `{ operationRef, receiptId }`. It must be bounded: the Worker's reply waits
 * for it. Without it no receipt is recorded, even if a response claims success.
 * @param readPendingBooking Bounded independent lookup by this call's ARI
 * channel. Returns the CallRow from faults/isolated/database.ts. Required
 * only to bind a pending-operation hangup, never to complete its audit.
 * @param handoff `{ queueId, ringTimeoutMs }` of this run's pinned setup.
 * @param scenario The call to make, for a case that describes more than one.
 * @param cancellation `{ bookingRef, hearsReadback }` of such a call. It names
 * the order this call may cancel, and judges whether the heard recordings hold
 * the whole readback. It gets their bytes, not their files. Without both, the
 * caller's answer is never played. See scenario-segments.md.
 * @param hearsReadback The same judgement in a call whose one clip answers
 * nothing (VA-C06). Without it that clip is never played.
 * @param inquiry `{ bookingRef, freshForMs, readDispatch }` of a call that only
 * asks about one order (VA-B06). It names that order and says how old an
 * arrival time may be, both from the pinned setup and never guessed.
 * `readDispatch` reads the dispatch record of the order past the assistant and
 * returns `{ bookingRef, etaMinutes, calculatedAt }`, with null for minutes that
 * the record does not have. It must be bounded, like `readReceipt`.
 */
export function createCallSource({
  caseId,
  scenario,
  playbackIndex,
  callId,
  hashId,
  clock,
  ua,
  selectTurn,
  readReceipt,
  readPendingBooking,
  handoff,
  cancellation,
  hearsReadback,
  inquiry,
  maxBargeInDelayMs = 20,
  wallNow = Date.now,
}) {
  const plan = compileCase(caseId, playbackIndex, { scenario });
  const refs = references(plan.steps);
  const clips = plan.steps.filter(({ media }) => media);
  // The clip that waits for a readback, in a call that has one. It is either
  // the caller's answer to a cancellation, or a sound that answers nothing.
  const gated = clips.find(({ release }) => release);
  const answer = gated?.release === CANCELLATION_READBACK ? gated : undefined;
  const isSoundOnly = gated !== undefined && !answer;
  // The executor compiles the same plan. Nothing may go out past it, so a case
  // that describes several calls is held to its plan here as well.
  const severalCalls =
    scenario !== undefined ||
    Object.values(SCENARIO_REASONS).includes(plan.gaps[0]?.reason);
  const callIdHash = hashId("call", callId);
  const recording = [];
  const turnChoices = [];
  const missing = new Set();
  const dialFailures = [];
  const lateBargeIns = [];
  const played = [];
  const foreign = { ari: 0, voiceApi: 0 };
  const unmatchedTools = [];
  const rtp = {};

  let observer;
  let failure = null;
  let blind = false;
  let dialled = false;

  // An observation path that broke is not a silent gap. The case stops.
  function fail(reason) {
    const isFirst = !blind && reason !== CLIP_REFUSED;
    failure ??= reason;
    blind ||= isFirst;
    observer?.error();
    // Once the last clip is sent, nobody waits for that error any more. The
    // check after the call has the recording only.
    if ((gated || isInquiry(scenario)) && isFirst)
      during(SOURCE_FAILED, { reason });
  }

  // ---- events -------------------------------------------------------------

  const usedRefs = new Map();
  function emit(type, fields = {}, sourceAtMs) {
    const used = usedRefs.get(type) ?? 0;
    // Keep every observed operation. Only a witnessed pending command
    // may release R09's hangup before the terminal reply.
    const eventRef =
      type === "tool_call_completed" &&
      (!fields.operationIdHash ||
        (caseId === "VA-R09" && !fields.pendingCommandIdHash))
        ? undefined
        : refs.events.get(type)?.[used];
    const event = Object.fromEntries(
      Object.entries({
        type,
        callIdHash,
        atMs: clock.now(),
        sourceAtMs,
        eventRef,
        ...fields,
      }).filter(([, value]) => value !== undefined),
    );
    recording.push(event);
    const verdict = observer?.event(structuredClone(event));
    if (verdict && eventRef) usedRefs.set(type, used + 1);
    return verdict;
  }

  // The feeds are independent, so a stage can be seen before the one it
  // depends on. Release it once every earlier stage is there. `atMs` is then
  // the later of the two and `sourceAtMs` keeps the original time.
  let stage = 0;
  const heldStages = new Map();
  const heldEvents = [];
  function reach(type, fields, sourceAtMs) {
    if (STAGES.indexOf(type) < stage || heldStages.has(type)) return;
    heldStages.set(type, [type, fields, sourceAtMs]);
    while (heldStages.has(STAGES[stage])) {
      const next = heldStages.get(STAGES[stage]);
      heldStages.delete(STAGES[stage++]);
      emit(...next);
    }
    if (stage < STAGES.length) return;
    for (const event of heldEvents.splice(0)) emit(...event);
  }
  function during(...event) {
    if (stage < STAGES.length) heldEvents.push(event);
    else return emit(...event);
  }

  // ---- identity: SIP Call-ID -> caller channel -> admitted session --------

  let callerChannelId;
  let provider;
  let providerSessionIdHash;
  // Goes up whenever a connection ends, so that none of its calls stays valid.
  let connections = 0;
  let callerBridgeId;
  // What the provider asked for, one entry for each connection, call and tool.
  const wireCalls = [];
  // When each response and each call was first seen, and in which order.
  const firstSigns = new Map();
  let signs = 0;
  // What may still turn out to ask for a tool: a response that has not ended, a
  // call that nobody can name yet, and a response that the Worker asked for.
  const unfinished = new Map();
  const dueResponses = new Map();
  const endedResponses = new Set();
  const admissions = new Map();
  const sessionId = () => admissions.get(callerChannelId);
  const sessionIdHash = () => hashId("session", sessionId());
  function readyWhenBound() {
    if (sessionId() && providerSessionIdHash)
      reach("session_ready", {
        sessionIdHash: sessionIdHash(),
        providerSessionIdHash,
      });
  }

  // ---- assistant playback, as heard by the caller -------------------------

  let live = null;
  let snapshot = null;
  let generation = 1;
  let confirmation = null;
  let presentations = 0;
  let cancelBargeIn;
  // An interruption without a fixed offset depends on what is being said, so
  // the assistant must be recognised while it is still speaking.
  const judgesWhilePlaying = [...refs.offsets.values()].includes(null);

  function publish(atMs = clock.now()) {
    const { bound, phase, startedAtMs, turnId } = live;
    snapshot = {
      callIdHash,
      atMs,
      turnId,
      phase,
      startedAtMs,
      playbackIdHash: bound?.playbackIdHash ?? live.playbackIdHash,
      playbackGeneration: generation,
      eventRef: refs.prompts.get(turnId),
      ...(bound?.armed && {
        proposalIdHash: bound.proposalIdHash,
        proposalVersion: bound.proposalVersion,
      }),
      ...(gated && { readbackHeard: mayRelease() }),
    };
    observer?.playback();
  }

  // ---- a call that asks for a cancellation fee ----------------------------

  // The one offer the caller may answer: prepared in this session after the
  // question was heard, for this call's order. `quoteRequest` and
  // `presentRequest` are the latest requests for it that have no reply yet.
  // It stays here after the answer, until the API is asked for the decision.
  let quote;
  let quoteRequest;
  let presentRequest;
  let clipsSent = 0;
  const quoteRefusals = [];
  // Requests without a reply that may end an offer. The API works on them in
  // any order, so nothing is certain about an offer while one is under way.
  const undecided = new Set();
  // The highest one seen in any request or reply. A lease never goes back.
  let leaseEpoch = 0;
  /** The highest version of each proposal that the API said it presented. */
  const presentedVersions = new Map();
  const presentedPlaybacks = new Set();
  // The caller is gone, the session is closed or the order is no longer there
  // to cancel. None of it comes back, so nothing more is offered or said.
  let callOver = false;
  // Counts the requests, so that a record can be put before or after another.
  let requests = 0;
  // The API's record of the session: its first word on each column, and the
  // newest one with the request that asked for it.
  let first = {};
  let known = {};
  let knownAt = 0;
  // The last time that the caller was heard to say something new. A record that
  // was asked for before that says nothing about it.
  let newInput = { at: 0, sequence: 0 };
  /** What the reading tools last showed of the order of this call. */
  let order = {};
  /** The offer that the API was asked to decide, and by which request. */
  let decided;

  const offerInWork = () => quote ?? quoteRequest?.offer ?? confirmation?.offer;
  const opened = (args) => ({
    sessionId: sessionId(),
    channelId: callerChannelId,
    first,
    offer: offerInWork(),
    confirmation,
    bookingRef: cancellation?.bookingRef,
    order,
    inputSequence: newInput.sequence,
    args,
  });
  /** How many clips of this call the UA has sent to their last frame. */
  function clipsPlayed() {
    const next = clips.findIndex(
      ({ media }, i) => played[i]?.sha256 !== media.transcoded_sha256,
    );
    return next < 0 ? clips.length : next;
  }
  /**
   * Whether the whole answer had been said when this many clips were out. A
   * model that decides sooner did not decide on it, however late it is passed on.
   */
  const isAnswerSaid = (count) =>
    answer !== undefined && count > clips.indexOf(answer);
  /** Whether a record from after the caller's last words shows it all open. */
  const isShownOpen = () =>
    knownAt > newInput.at && sessionProblems(known, opened()).length === 0;

  /** Kept in the recording, because it also counts after the answer. */
  function noteWithdrawn(offer, readback, reason) {
    during(OFFER_WITHDRAWN, {
      proposalIdHash: hashId("proposal", offer.proposalRef),
      confirmationIdHash:
        readback && hashId("confirmation", readback.confirmationId),
      reason,
    });
  }
  /** The readback counts no more. Only a new one can ask for the answer. */
  function withdrawReadback(name) {
    if (confirmation?.offer) {
      noteWithdrawn(confirmation.offer, confirmation, name);
      if (isSoundOnly) quoteRefusals.push(`withdrawn_by_${name}`);
    }
    confirmation = null;
    presentRequest = undefined;
  }
  /** The whole offer counts no more, and what it was is never restored. */
  function withdrawQuote(name) {
    if (quote) {
      quoteRefusals.push(`withdrawn_by_${name}`);
      if (!confirmation?.quote) noteWithdrawn(quote, undefined, name);
    }
    withdrawReadback(name);
    // A reply that is still under way comes too late as well.
    quote = undefined;
    quoteRequest = undefined;
  }
  function withdraw(what, name) {
    callOver ||= what === "call";
    if (["offer", "call"].includes(what)) withdrawQuote(name);
    if (what === "readback") withdrawReadback(name);
  }

  /** The Worker asks for one, by its lease, before each of its requests. */
  const asksForCapability = ({ scope, body }) =>
    scope === "capabilities" && body?.voiceSessionId === sessionId();
  const isNewInput = ({ ours, rest: [resource], body }) =>
    ours && resource === "events" && body?.eventType === "speech_start";
  /** What the assistant is asked to pass on about this very offer. */
  const decisionOn = ({ ours, wire, body }) => {
    const { name, args } = body?.toolCall ?? {};
    // Gemini judges the answer on a connection of its own, under another call
    // ID. Only there the request itself is the first that can be seen of it.
    const unseen = provider === "gemini_vertex" ? clipsPlayed() : undefined;
    return ours &&
      name === "respond_to_confirmation" &&
      isAnswerSaid(wire?.clipsPlayed ?? unseen) &&
      confirmation?.answered &&
      args?.proposal_ref === quote.proposalRef
      ? args.decision
      : undefined;
  };

  const signNow = () => ({
    // One millisecond can hold several, so the order is counted.
    sign: ++signs,
    askedAtMs: clock.now(),
    clipsPlayed: clipsPlayed(),
    quote,
    wasAnswered: confirmation?.answered === true,
  });
  /** Each provider numbers its responses and calls for one connection only. */
  const wireKeys = ({
    connection_sha256: connection,
    provider_turn_sha256: turn,
    call_id_sha256: call,
  }) => ({
    turn: present(turn) ? `${connection}/turn/${turn}` : undefined,
    call: present(call) ? `${connection}/call/${call}` : undefined,
  });
  /**
   * How far the call was when this provider response, or this call in it, was
   * first seen, or when the Worker asked for that response. The model answers
   * what it had heard by then, however late the rest of its request comes, and
   * however often the provider repeats it.
   */
  function firstSignOf(observation) {
    const { connection_sha256: connection } = observation;
    const { turn, call } = wireKeys(observation);
    const now = signNow();
    if (turn && !firstSigns.has(turn)) {
      firstSigns.set(turn, dueResponses.get(connection) ?? now);
      dueResponses.delete(connection);
    }
    if (call && !firstSigns.has(call)) firstSigns.set(call, now);
    return [turn, call]
      .flatMap((key) => firstSigns.get(key) ?? [])
      .reduce((first, one) => (one.sign < first.sign ? one : first), now);
  }
  /**
   * Keeps what the model has begun, until the provider ended it. The name of a
   * tool comes last, and one response can hold several calls, so before its end
   * nobody can say that a response asks for nothing.
   */
  function noteProgress(type, observation) {
    const { connection_sha256: connection } = observation;
    const { turn, call } = wireKeys(observation);
    const endAll = (isEnded) => {
      for (const [key, begun] of unfinished)
        if (isEnded(begun)) unfinished.delete(key);
    };
    switch (type) {
      case "response_create":
        if (!dueResponses.has(connection))
          dueResponses.set(connection, signNow());
        return;
      case "response_created":
      case "argument_delta":
      case "arguments_complete": {
        const isNamed = wireCalls.some((one) => wireKeys(one).call === call);
        // The Worker takes nothing of a response that has ended, so its start
        // counts once. A call that nobody has seen the end of still counts.
        if (turn && !endedResponses.has(turn))
          unfinished.set(turn, { connection, turn });
        if (call && !isNamed) unfinished.set(call, { connection, turn });
        if (type === "arguments_complete") unfinished.delete(call);
        return;
      }
      // Whatever it had begun to write and did not finish was never asked for.
      case "response_done":
        if (!turn) return;
        endedResponses.add(turn);
        return endAll((begun) => begun.turn === turn);
      case "tool_result_sent":
        return unfinished.delete(call);
      case "provider_disconnected":
        dueResponses.delete(connection);
        return endAll((begun) => begun.connection === connection);
    }
  }
  /** Whether the model may have asked for something that nobody knows yet. */
  const isModelBusy = () =>
    unfinished.size > 0 ||
    dueResponses.size > 0 ||
    wireCalls.some(({ isWaiting }) => isWaiting);
  /**
   * The model asked for a tool. The Worker may pass that on much later, so what
   * it ends is over from here on, and nothing is certain before the Worker sent
   * the request or turned the model down. What was first seen after the answer
   * is up to the API, except for a decision that did not wait for all of it.
   */
  function toolAsked(call) {
    const { tool_name: name } = call;
    call.isWaiting = endedByTool(name) !== undefined;
    if (
      !call.wasAnswered ||
      (name === "respond_to_confirmation" && !isAnswerSaid(call.clipsPlayed))
    )
      withdraw(endedByTool(name), name);
  }

  /** What this request may end in the API, and under which name. */
  function endedBy(exchange) {
    const { scope, id, rest, body, ours, read } = exchange;
    const [resource] = rest;
    const name = body?.toolCall?.name;
    if (exchange.foreign) return ["offer", name ?? scope];
    if (scope === "pbx" && id === "admissions")
      return [
        body?.providerCallId === callerChannelId ? "offer" : undefined,
        id,
      ];
    if (!ours || read) return [];
    if (resource !== "tool-executions")
      return [endedByRoute(resource, body), resource];
    // The assistant did not understand the answer, and may still pass it on.
    return [exchange.unclear ? undefined : endedByTool(name), name];
  }
  /** Whether a request speaks for somebody else than the one of the offer. */
  function isForeign(exchange) {
    const offer = offerInWork();
    const { body, ours, rest } = exchange;
    if (!offer) return false;
    if (asksForCapability(exchange))
      return ["resourceScopeId", "routeProfileVersion"].some(
        (key) => ![undefined, offer[key]].includes(body[key]),
      );
    const context = body?.trustedContext;
    return (
      ours &&
      rest[0] === "tool-executions" &&
      // A presentation in another name does not count, and says so itself.
      body?.toolCall?.name !== "present_confirmation" &&
      (context?.voiceSessionId !== sessionId() ||
        authorityOf(context) !== offer.authority)
    );
  }
  // It ends somewhere between the request and its reply, so both of them count,
  // and in between nothing can be answered.
  function offerAsked(exchange) {
    exchange.at = ++requests;
    const decision = decisionOn(exchange);
    if (decision === "confirm") return decisionAsked(exchange);
    exchange.unclear = decision === "unclear";
    exchange.foreign = isForeign(exchange);
    const [what, name] = endedBy(exchange);
    if (what || isNewInput(exchange)) undecided.add(exchange);
    if (isNewInput(exchange)) noteInput(exchange.body.sequence);
    withdraw(what, name);
    const { body } = exchange;
    if (exchange.ours) noteLease(body?.trustedContext?.leaseEpoch);
    if (asksForCapability(exchange)) noteLease(body.leaseEpoch);
  }
  // From here on it is up to the API, and its reply ends the offer. The API
  // takes no decision while the caller said something that nobody has judged.
  function decisionAsked({ at, body }) {
    const isUnheard = sessionProblems(known, opened()).some(({ column }) =>
      ["pending_input", "last_applied_control_sequence"].includes(column),
    );
    if (
      isUnheard ||
      !(knownAt > newInput.at) ||
      known.input_epoch !== body.trustedContext?.inputEpoch
    )
      return withdrawQuote("newer_input");
    decided = { at, offer: quote, confirmation };
    quote = undefined;
    confirmation = null;
  }
  // The latest request for an offer or for its readback is the exception:
  // nothing came in between. An assistant that the API turns away has none.
  function offerReplied(exchange, status) {
    undecided.delete(exchange);
    if (isNewInput(exchange)) noteInput(exchange.body.sequence);
    if (![quoteRequest, presentRequest].includes(exchange))
      withdraw(...endedBy(exchange));
    if (denied(status) && (exchange.ours || asksForCapability(exchange)))
      withdrawQuote("denial");
  }
  /** Whoever holds a new lease did not make the offer of the one before. */
  function noteLease(epoch) {
    if (!(epoch > leaseEpoch)) return;
    leaseEpoch = epoch;
    withdrawQuote("lease");
  }
  function noteInput(sequence) {
    newInput = {
      at: requests,
      sequence: Math.max(newInput.sequence, sequence || 0),
    };
  }
  /** The newest record counts, whichever reply comes last. */
  function noteRecord(session, askedAt) {
    if (!session || session.session_version < known.session_version) return;
    first = { ...session, ...first };
    known = { ...known, ...session };
    knownAt = Math.max(knownAt, askedAt);
  }
  /** What the reply says about the offer, whatever was asked for. */
  function offerShown({ scope, rest: [resource], body, at, tool }, envelope) {
    const result = envelope?.data;
    const { name = resource ?? scope, args } = body?.toolCall ?? {};
    noteLease(result?.session?.lease_epoch);
    // A request from before the decision can still show that it came too late.
    if (at < decided?.at) {
      const { offer, confirmation: readback } = decided;
      if (
        endedUndecided(envelope, {
          ...opened(args),
          offer,
          confirmation: readback,
        })
      )
        noteWithdrawn(offer, readback, name);
    }
    const open = opened(args);
    withdraw(endedByReply(envelope, open), name);
    if (isOutdated(envelope)) noteInput();
    // The reply to another request may end the offer, but it shows nothing else.
    if (tool && result && !isReplyTo(body, result)) return;
    for (const { status, order_version } of shownOrders(
      result ?? {},
      open,
    ).filter(Boolean))
      order = { ...order, status, ...(order_version && { order_version }) };
    noteRecord(result?.session, at);
  }

  function quoteRefusal(exchange, result, succeeded) {
    const { tool, data = {} } = result ?? {};
    if (quoteRequest !== exchange) return "superseded";
    if (!succeeded) return "not_prepared";
    if (callOver) return "call_over";
    if (
      !currentWire(exchange) ||
      !exchange.tool.authority ||
      !isOfferRequest(exchange.body)
    )
      return "other_session";
    if (exchange.body.trustedContext.leaseEpoch !== leaseEpoch)
      return "former_lease";
    if (
      tool !== "prepare_booking_cancellation" ||
      data.effect !== "cancel_booking" ||
      // Cancelling to book again reads back more than this caller asked for.
      data.replacement_proposal_ref !== undefined ||
      !present(data.proposal_ref) ||
      !present(data.operation_ref) ||
      !present(data.policy_note)
    )
      return "unexpected_reply";
    if (!present(cancellation?.bookingRef)) {
      missing.add("cancellation_booking");
      return "booking_not_pinned";
    }
    const { args } = exchange.body.toolCall;
    if (
      [args.booking_ref, data.booking_ref].some(
        (booking) => booking !== cancellation.bookingRef,
      )
    )
      return "other_booking";
    if (exchange.tool.wire.clipsPlayed < 1) return "question_not_played";
    if (!(Date.parse(data.expires_at) > wallNow())) return "offer_expired";
    return readbackRefusal(cancellation.bookingRef, data);
  }

  // Everything the clip needs, read again whenever it is about to be used.
  // Whatever ended the offer or its readback has also cleared `confirmation`.
  function mayRelease() {
    const item = confirmation;
    return (
      item?.offer !== undefined &&
      (!answer || item.quote.feeMinor !== null) &&
      // The API armed it, and its session names it as the open one.
      item.accepted &&
      item.heardInFull === true &&
      live?.bound === item &&
      undecided.size === 0 &&
      !isModelBusy() &&
      isShownOpen() &&
      clock.now() < item.expiresMs
    );
  }

  /** What was just observed may be the last thing the clip waited for. */
  function answerWhenReady() {
    if (gated && !snapshot?.readbackHeard && mayRelease()) publish();
  }

  function checkReadback(item) {
    if (!item.offer) return;
    const judges = answer ? cancellation?.hearsReadback : hearsReadback;
    if (!judges) {
      missing.add(answer ? "cancellation_readback_check" : "readback_check");
      return;
    }
    Promise.resolve()
      .then(() =>
        judges({
          audio: item.audio.slice(),
          readback: item.offer.readback,
        }),
      )
      .then((heard) => {
        item.heardInFull = heard === true;
        if (!item.heardInFull) return quoteRefusals.push("readback_not_heard");
        if (isSoundOnly) readbackHeard(item);
        if (mayRelease()) publish();
      })
      .catch(() =>
        fail(
          answer
            ? "cancellation_readback_check_failed"
            : "readback_check_failed",
        ),
      );
  }

  /** Puts the time of the readback beside that of the sound that follows it. */
  function readbackHeard(item) {
    if (confirmation !== item) return;
    emit(
      READBACK_HEARD,
      {
        proposalIdHash: item.proposalIdHash,
        confirmationIdHash: hashId("confirmation", item.confirmationId),
        playbackIdHash: item.playbackIdHash,
        playbackGeneration: item.playbackGeneration,
        startedAtMs: item.heardFromMs,
      },
      item.heardToMs,
    );
  }

  // The executor already picks each clip. This is the last place that can keep
  // a clip of another call, a second answer or an early one off the line. The
  // command has to be the whole next clip, with nothing mixed in, in reply to
  // what the caller heard last, from a run that has not stopped.
  function nextClip(command) {
    const step = clips[clipsSent];
    return (
      step !== undefined &&
      !blind &&
      !callOver &&
      observer?.running?.() === true &&
      live?.turnId === step.turn_id &&
      isDeepStrictEqual(command, {
        type: "play",
        case_id: caseId,
        atMs: command.atMs,
        callIdHash,
        sessionIdHash: sessionIdHash(),
        playbackGeneration: snapshot?.playbackGeneration,
        playbackIdHash: snapshot?.playbackIdHash,
        media: step.media,
      }) &&
      (step.release === null || mayRelease())
    );
  }

  function choose(turnId, reason, audio) {
    live.turnId = turnId;
    turnChoices.push({
      playbackIdHash: live.playbackIdHash,
      phase: live.phase,
      audioSha256: audio?.sha256 ?? null,
      turnId,
      reason,
    });
  }

  // A readback is known from the API: it was presented, then heard, and only
  // `readback-completed` arms it. Everything else needs a judgement of what
  // the assistant said.
  function bindReadback() {
    // Speech that ended before the presentation cannot have been its readback.
    if (live?.phase !== "playing" || live.bound) return;
    if (!confirmation || confirmation.armed) return;
    // Neither can speech that was already going on, whatever it still says.
    if (scenario !== undefined && live.startedAtMs < confirmation.presentedAtMs)
      return;
    live.bound = confirmation;
    choose(confirmation.turnId, "formal_readback");
    const offset = refs.offsets.get(confirmation.turnId);
    if (
      !Number.isSafeInteger(offset) ||
      live.startedAtMs < confirmation.presentedAtMs
    )
      return;
    const heard = live;
    const due = heard.startedAtMs + offset;
    cancelBargeIn = clock.at(due, () => {
      if (live !== heard || heard.phase !== "playing") return;
      const delayMs = clock.now() - due;
      // The assistant was still audible at `due`. Releasing the clip much
      // later would be a different interruption than the case describes.
      if (delayMs > maxBargeInDelayMs) lateBargeIns.push(delayMs);
      else publish(due);
    });
  }

  function judge(frame) {
    if (!selectTurn) {
      missing.add("turn_selection");
      return;
    }
    const heard = live;
    const { phase } = heard;
    heard.judging = true;
    Promise.resolve()
      .then(() => selectTurn({ phase, audio: frame.audio }))
      .then((choice) => {
        heard.judging = false;
        if (live !== heard || heard.phase !== phase || heard.bound) return;
        choose(choice?.turnId ?? null, choice?.reason ?? null, frame.audio);
        if (heard.turnId) publish();
      })
      .catch(() => fail("turn_selection_failed"));
  }

  function speechStarted(frame) {
    cancelBargeIn?.();
    live = {
      phase: "playing",
      startedAtMs: frame.atMs,
      playbackIdHash: hashId("playback", `${callId}/${frame.id}`),
      turnId: null,
      bound: null,
      judging: false,
      interrupted: false,
    };
    bindReadback();
  }

  /** All that was heard so far of speech that is still going on. */
  function speechHeard(frame) {
    if (!judgesWhilePlaying || live?.phase !== "playing") return;
    // While one snapshot is judged, the next ones repeat it and add to it.
    if (!live.bound && !live.turnId && !live.judging) judge(frame);
  }

  function speechEnded(frame) {
    if (!live) return;
    cancelBargeIn?.();
    live.phase = live.interrupted ? "cancelled" : "completed";
    if (live.interrupted) return publish();
    if (!live.bound) return judge(frame);
    choose(live.turnId, "formal_readback", frame.audio);
    if (gated) {
      const { sha256, duration_ms } = frame.audio;
      live.bound.audio.push({ sha256, duration_ms, wav: stretch.wav });
    }
    live.bound.heardFromMs ??= live.startedAtMs;
    live.bound.heardToMs = frame.atMs;
    if (live.bound.armed) readbackEnded(live.bound);
  }

  /** The readback is both armed by the formal API and no longer audible. */
  function readbackEnded(item) {
    publish();
    if (gated) checkReadback(item);
  }

  // ---- feeds --------------------------------------------------------------

  // How many reports of the UA have come in on this call.
  let reports = 0;
  /**
   * The UA's own record of the report that is next. What arrives here has gone
   * through other hands, so it may be of another call, or be changed later. It
   * counts only if the UA itself reported the same on this call.
   */
  function ownReport(frame) {
    const own = ua.report?.(reports++);
    // The UA leaves the call out of what it reports after it has dialled.
    const named = ({ callId: name = callId, ...said }) => ({ ...said, name });
    return own && isDeepStrictEqual(named(own), named(frame)) ? own : undefined;
  }

  // The stretch of speech that the UA reported last, with the bytes that were
  // recorded of it, and every recording that it has named so far.
  let stretch = { id: 0, atMs: 0, isOpen: false };
  const heardFiles = new Set();
  /**
   * Why this start or end of a stretch cannot be what the caller heard next, or
   * undefined when it can. The UA numbers the stretches, ends each one before
   * the next, and keeps a recording of its own for each.
   */
  function stretchProblem({ type, id, atMs, audio }) {
    const isOpen = type === "speech_started";
    const last = stretch;
    if (last.isOpen === isOpen || id !== last.id + (isOpen ? 1 : 0))
      return "ua_speech_mismatch";
    if (!Number.isSafeInteger(atMs) || atMs < last.atMs || atMs > clock.now())
      return "ua_speech_time_mismatch";
    const wav = isOpen || heardFiles.has(audio?.path) ? null : bytesOf(audio);
    if (!isOpen && !wav) return "ua_speech_audio_mismatch";
    if (!isOpen) heardFiles.add(audio.path);
    stretch = { id, atMs, isOpen, wav };
    return undefined;
  }

  /** One frame of the selected UA. `atMs` is on the run clock. */
  function observeUa(frame) {
    // The UA names the call when it dials, and need not repeat it. A frame that
    // names another one is no evidence of this call, whatever it reports.
    const isNamed = frame.type === "calling" || frame.callId !== undefined;
    if (isNamed && frame.callId !== callId) return fail("ua_call_id_mismatch");
    // A clip that waits for a readback goes by nothing but what the UA heard.
    if (gated) {
      const own = ownReport(frame);
      const isStretch = ["speech_started", "speech_ended"].includes(frame.type);
      const problem = isStretch && stretchProblem(frame);
      if (problem) return fail(problem);
      if (!own) return fail("ua_report_mismatch");
      frame = own;
    }
    switch (frame.type) {
      case "calling":
        return reach("sip_invite", {}, frame.atMs);
      case "answered":
        return reach("sip_answer", { status: frame.status }, frame.atMs);
      case "rtp": {
        const { direction, atMs } = frame;
        if (direction in rtp) return;
        rtp[direction] = atMs;
        if (stage === RTP_STAGE + 1)
          return emit("rtp_first_frame", { direction }, atMs);
        return reach("rtp_first_frame", { direction }, atMs);
      }
      case "speech_started":
        return speechStarted(frame);
      case "speech_heard":
        return speechHeard(frame);
      case "speech_ended":
        return speechEnded(frame);
      case "played":
        played.push({
          sha256: frame.sha256,
          startedAtMs: frame.startedAtMs,
          endedAtMs: frame.atMs,
        });
        // A command is only a request. This is the proof that it was spoken.
        if (scenario !== undefined)
          emit(
            CLIP_PLAYED,
            { clipSha256: frame.sha256, startedAtMs: frame.startedAtMs },
            frame.atMs,
          );
        return;
      case "ended":
        withdraw("call", "sip_bye");
        return emit("sip_bye", { status: frame.status }, frame.atMs);
      case "closed":
        withdraw("call", "caller_closed");
        return observer?.end();
      default:
        return fail("ua_unknown_frame");
    }
  }

  /** Whether the caller left the bridge of this call, or joined another. */
  function isCallerMoved({ type, channel, bridge }) {
    if (!present(channel?.id) || channel.id !== callerChannelId) return false;
    if (type !== "ChannelEnteredBridge") return OFF_THE_BRIDGE.has(type);
    callerBridgeId ??= bridge?.id;
    return bridge?.id !== callerBridgeId;
  }

  /** One raw message of the ARI event WebSocket. */
  function observeAri(message) {
    const event = parseBody(message);
    if (!present(event?.type)) return fail("ari_malformed_event");
    const { type, channel, bridge } = event;
    if (type === "ApplicationReplaced") return fail("ari_stream_replaced");
    if (type === "StasisStart" && channel?.protocol_id === callId) {
      callerChannelId ??= channel.id;
      return readyWhenBound();
    }
    if (scenario !== undefined && isCallerMoved(event)) withdraw("call", type);
    if (type === "ChannelEnteredBridge" && channel?.id === callerChannelId)
      return reach("bridge_join", {
        bridgeIdHash: hashId("bridge", bridge?.id),
        callerChannelIdHash: hashId("channel", channel.id),
      });
    if (
      type === "ChannelStateChange" &&
      channel?.state === "Up" &&
      attempt?.agentChannelId &&
      channel.id === attempt.agentChannelId
    )
      return during("handoff_connected", attemptFields());
    // ExternalMedia has no SIP dialog. Another one here is another call.
    if (type === "StasisStart" && present(channel?.protocol_id)) foreign.ari++;
  }

  /** One NativeProviderObservation. It names no call, so run one per Worker. */
  function observeProvider({ event_type: type, ...observation }) {
    provider = observation.provider;
    const { connection_sha256: connection } = observation;
    const isLost = (own) =>
      type === "provider_disconnected" && connection === own;
    const isReplaced =
      type === "provider_connected" && connection !== providerSessionIdHash;
    if (
      scenario !== undefined &&
      (isLost(providerSessionIdHash) || isReplaced)
    ) {
      // Gemini passes the answer on through a second connection of its own,
      // which it opens once the caller has said all of it.
      if (!isAnswerSaid(clipsPlayed())) withdrawQuote(type);
      connections += 1;
      // Until the next one is there, no request can come from this session.
      providerSessionIdHash = undefined;
    }
    // No offer survives its connection, also when that one comes back.
    if (quote && isLost(quote.connection)) withdrawQuote(type);
    if (type === "provider_connected") {
      providerSessionIdHash = connection;
      readyWhenBound();
    }
    observeCalls(type, observation);
    answerWhenReady();
  }

  function observeCalls(type, observation) {
    const { connection_sha256: connection, call_id_sha256: id } = observation;
    const sign = scenario === undefined ? {} : firstSignOf(observation);
    if (scenario !== undefined) noteProgress(type, observation);
    const known = wireCalls.filter(
      (call) => call.connection_sha256 === connection,
    );
    const sameCall = known.filter((call) => call.call_id_sha256 === id);
    if (
      type === "arguments_complete" &&
      !sameCall.some(({ tool_name: name }) => name === observation.tool_name)
    ) {
      const call = { ...observation, ...sign, connections };
      wireCalls.push(call);
      if (scenario !== undefined) toolAsked(call);
    }
    // The Worker answered the model by itself, or can send it nothing any more.
    if (type === "tool_result_sent")
      for (const call of sameCall) call.isWaiting = false;
    if (type === "provider_disconnected")
      for (const call of known) call.isWaiting = false;
  }

  // Gemini's adapter sends `<connection generation>:<wire ID>`. The provider
  // observation hashes the wire ID alone.
  function wireCallOf({ toolCall, trustedContext }) {
    const { providerCallId, providerConnectionGeneration } =
      trustedContext ?? {};
    const prefix =
      provider === "gemini_vertex" ? `${providerConnectionGeneration}:` : "";
    if (!present(providerCallId) || !providerCallId.startsWith(prefix))
      return undefined;
    const wireId = providerCallId.slice(prefix.length);
    const id = createHash("sha256").update(wireId).digest("hex");
    const call = wireCalls.findLast((one) => one.call_id_sha256 === id);
    return call?.tool_name === toolCall?.name ? call : undefined;
  }

  // ---- formal Voice API ---------------------------------------------------

  // The Worker sends camelCase bodies. Replies are read here before the Worker
  // converts them, so their keys are the snake_case names the API puts on the wire.

  const confirmations = new Map();
  const confirmedOperations = new Map();
  const receipts = new Set();
  let requestedHandoffId;
  let attempt;

  const proposalFields = (item) =>
    item && {
      proposalIdHash: item.proposalIdHash,
      proposalVersion: item.proposalVersion,
      playbackIdHash: item.playbackIdHash,
      playbackGeneration: item.playbackGeneration,
    };
  const attemptFields = (lease = attempt.leaseIdHash, agentId) => ({
    attemptIdHash: attempt.attemptIdHash,
    leaseIdHash: lease,
    ownerIdHash: hashId("owner", agentId ?? attempt.agentId),
    agentChannelIdHash: attempt.agentChannelId
      ? hashId("channel", attempt.agentChannelId)
      : undefined,
  });

  let preparedBooking;

  /** Who made an offer. The decision on it has to come from the same one. */
  const offerOf = ({ tool, body: { trustedContext: context } }) => ({
    authority: tool.authority,
    connection: tool.identity.providerSessionIdHash,
    resourceScopeId: context.resourceScopeId,
    routeProfileVersion: context.routeProfileVersion,
  });

  function currentWire(exchange) {
    const { identity } = exchange.tool;
    return (
      identity.origin === "provider_wire" &&
      exchange.tool.wire.connections === connections &&
      present(providerSessionIdHash) &&
      identity.providerSessionIdHash === providerSessionIdHash &&
      identity.workerSessionIdHash === sessionIdHash() &&
      exchange.body.trustedContext.voiceSessionId === sessionId()
    );
  }

  // Check the readback at the request boundary, not just after the API
  // responds. A later acknowledgement cannot authorize an early decision.
  function heardProposal() {
    if (
      !confirmation?.armed ||
      confirmation.booking !== preparedBooking ||
      !preparedBooking ||
      preparedBooking.proposalRef !== confirmation.proposalRef ||
      preparedBooking.connection !== providerSessionIdHash ||
      live?.bound !== confirmation ||
      live.phase !== "completed" ||
      live.startedAtMs < confirmation.presentedAtMs ||
      confirmation.playbackGeneration !== generation ||
      !(clock.now() < confirmation.expiresMs)
    )
      return;
    return confirmation;
  }

  async function pendingCommand(exchange, result) {
    const { decision, proposalRef } = exchange.tool;
    const offered = exchange.heard;
    const data = result?.data;
    if (
      !offered ||
      offered !== heardProposal() ||
      !currentWire(exchange) ||
      decision !== "confirm" ||
      proposalRef !== offered.proposalRef ||
      result.tool !== "respond_to_confirmation" ||
      result.outcome !== "pending" ||
      !present(data?.operation_ref) ||
      data.operation_ref !== offered.booking.operationRef ||
      !["pending", "unknown"].includes(data.receipt_status) ||
      data.idempotent_replay === true ||
      data.booking_ref != null ||
      receipts.has(data.operation_ref)
    )
      return;
    if (!readPendingBooking) {
      missing.add("pending_booking_readback");
      return;
    }
    const row = await readPendingBooking({ channelId: callerChannelId });
    if (
      !observer ||
      offered !== heardProposal() ||
      !currentWire(exchange) ||
      receipts.has(data.operation_ref) ||
      row?.sessionId !== sessionId() ||
      row.proposalRef !== proposalRef ||
      row.operationRef !== data.operation_ref ||
      row.confirmationId !== offered.confirmationId ||
      row.playbackId !== offered.playbackId ||
      row.playbackGeneration !== offered.playbackGeneration ||
      row.receiptStatus !== "pending" ||
      row.orderId !== null ||
      !present(row.receiptId)
    )
      return;
    return hashId("command", row.receiptId);
  }

  /** The session of a request, which need not be the one of its address. */
  const askingSessionIdHash = ({ voiceSessionId }) => {
    if (scenario === undefined) return sessionIdHash();
    return present(voiceSessionId)
      ? hashId("session", voiceSessionId)
      : undefined;
  };

  function toolStarted(exchange) {
    const { toolCall = {}, trustedContext = {} } = exchange.body ?? {};
    const { name, args = {} } = toolCall;
    const { providerCallId, executionRef } = trustedContext;
    if (!present(name) || !present(providerCallId))
      return fail("voice_api_malformed_tool_request");
    const decision =
      name === "respond_to_confirmation" ? args.decision : undefined;
    const toolCallIdHash = hashId("tool_call", providerCallId);
    const wireCall = exchange.wire;
    const authority =
      scenario === undefined ? undefined : authorityOf(trustedContext);
    if (!wireCall) unmatchedTools.push({ name, toolCallIdHash });
    exchange.tool = {
      name,
      decision,
      proposalRef: args.proposal_ref,
      wire: wireCall,
      authority,
      identity: {
        toolCallIdHash,
        requestIdHash: exchange.requestId
          ? hashId("request", exchange.requestId)
          : undefined,
        workerSessionIdHash: askingSessionIdHash(trustedContext),
        authorityIdHash: authority && hashId("authority", authority),
        // The reply has to name it again.
        executionIdHash:
          scenario !== undefined && present(executionRef)
            ? hashId("execution", executionRef)
            : undefined,
        // The connection that asked, which need not be the newest one.
        providerSessionIdHash: wireCall?.connection_sha256,
        source: "formal_api",
        origin: wireCall && "provider_wire",
      },
    };
    if (caseId === "VA-R09") {
      if (name === "prepare_booking") preparedBooking = undefined;
      if (name === "respond_to_confirmation" && currentWire(exchange))
        exchange.heard = heardProposal();
    }
    if (scenario !== undefined) {
      if (name === "present_confirmation") {
        presentRequest = exchange;
        // Nobody can present an offer that has not been made yet.
        exchange.quote = wireCall?.quote;
      }
      // A sound is tried on whatever is read back, so there is no fee to check.
      if (name === "prepare_booking_cancellation" && !isSoundOnly) {
        quoteRequest = exchange;
        exchange.offer = offerOf(exchange);
      }
    }
    during("tool_call_started", {
      ...exchange.tool.identity,
      name,
      // When the model asked, which may be long before this request.
      askedAtMs: wireCall?.askedAtMs,
      confirmationDecision: decision,
      proposalIdHash: present(args.proposal_ref)
        ? hashId("proposal", args.proposal_ref)
        : undefined,
    });
  }

  /** What a tool reply says of itself. None of it is taken from the request. */
  function replyOf({ tool, correlation_ref: ref, outcome, data }) {
    const {
      decision_status: decisionStatus,
      proposal_ref: proposal,
      confirmation_id: confirmationId,
    } = data ?? {};
    const isAnswer = decisionStatus !== undefined;
    const fields = fieldsOf(data);
    return {
      tool,
      ...(present(ref) && { executionIdHash: hashId("execution", ref) }),
      ...(isAnswer && {
        decisionStatus,
        ...(present(proposal) && {
          proposalIdHash: hashId("proposal", proposal),
        }),
        ...(present(confirmationId) && {
          confirmationIdHash: hashId("confirmation", confirmationId),
        }),
      }),
      // A reply that says nothing was done must not name anything that was.
      ...((isAnswer || outcome !== "ok" || !fields) && { fields }),
    };
  }

  /** One order as a reading tool showed it. No address and no name is kept. */
  const bookingShown = (booking) => ({
    ...(present(booking?.booking_ref) && {
      bookingIdHash: hashId("booking", booking.booking_ref),
    }),
    announcedMinutes: announcedMinutes(booking?.dispatch_announcement),
  });
  /** What the dispatch record says about the one order this call asks about. */
  async function dispatchRecord(asOf) {
    const { bookingRef, freshForMs, readDispatch } = inquiry ?? {};
    const isLimit = Number.isSafeInteger(freshForMs) && freshForMs > 0;
    if (!present(bookingRef)) missing.add("inquiry_booking");
    if (!isLimit) missing.add("arrival_freshness_limit");
    if (!readDispatch) missing.add("dispatch_record");
    if (!present(bookingRef) || !isLimit || !readDispatch) return undefined;
    const found = await readDispatch({ bookingRef });
    const { etaMinutes, calculatedAt } = found ?? {};
    if (
      found?.bookingRef !== bookingRef ||
      !(etaMinutes === null || (Number.isFinite(etaMinutes) && etaMinutes >= 0))
    ) {
      missing.add("dispatch_record");
      return undefined;
    }
    const ageMs = asOf - Date.parse(calculatedAt);
    return {
      bookingIdHash: hashId("booking", bookingRef),
      etaMinutes,
      etaAgeMs: Number.isFinite(ageMs) ? ageMs : null,
      freshForMs,
    };
  }
  /** What the caller of such a call may be told, and what it has to match. */
  async function inquiryShown({ tool, body }, data) {
    if (tool.name === "list_bookings" && Array.isArray(data.bookings))
      return { listedBookings: data.bookings.map(bookingShown) };
    if (tool.name !== "get_booking") return {};
    const { booking_ref: asked } = body.toolCall.args ?? {};
    const asOf = Date.parse(data.data_as_of);
    const shownBooking = {
      ...bookingShown(data),
      ...(present(asked) && { askedBookingIdHash: hashId("booking", asked) }),
      // The API says when it looked, by the clock on the wall.
      ...(Number.isFinite(asOf) && { asOfMs: clock.now() + asOf - wallNow() }),
    };
    return { shownBooking, dispatchRecord: await dispatchRecord(asOf) };
  }

  async function toolCompleted(exchange, status, result) {
    if (!exchange.tool) return;
    const { name, decision, proposalRef, identity } = exchange.tool;
    // What the reply to another request says was done, or refused, does not
    // count here. Its own words are kept, so that the check after the call sees
    // them as well. A request without any reply is judged by what it asked for.
    const isOwn =
      scenario === undefined || !result || isReplyTo(exchange.body, result);
    if (!isOwn) quoteRefusals.push("reply_of_another_request");
    const outcome = isOwn ? toolOutcome(name, status, result) : "failed";
    const data = result?.data ?? {};
    const succeeded = ["succeeded", "committed", "replayed"].includes(outcome);
    const operationIdHash =
      present(data.operation_ref) &&
      !["prepare_booking", "get_operation_status"].includes(name) &&
      ["committed", "replayed", "pending"].includes(outcome)
        ? hashId("operation", data.operation_ref)
        : undefined;
    let extra = {};

    if (
      caseId === "VA-R09" &&
      name === "prepare_booking" &&
      succeeded &&
      currentWire(exchange) &&
      result.tool === name &&
      data.effect === "create_booking" &&
      present(data.operation_ref) &&
      present(data.proposal_ref)
    )
      preparedBooking = {
        operationRef: data.operation_ref,
        proposalRef: data.proposal_ref,
        connection: providerSessionIdHash,
      };

    if (name === "prepare_booking" && succeeded)
      extra = {
        preparedProposal: {
          proposalIdHash: hashId("proposal", data.proposal_ref),
          operationIdHash: hashId("operation", data.operation_ref),
          effect: data.effect,
          timingMode: data.timing_mode,
        },
      };
    if (exchange.offer) {
      const refusal = quoteRefusal(exchange, result, succeeded);
      if (quoteRequest === exchange) quoteRequest = undefined;
      if (refusal) {
        if (isOwn) quoteRefusals.push(refusal);
      } else {
        quote = {
          ...exchange.offer,
          proposalRef: data.proposal_ref,
          operationRef: data.operation_ref,
          bookingRef: data.booking_ref,
          readback: data.authoritative_readback,
          // Null while the fee is unknown. It is never filled in here.
          feeMinor: measuredFee(data),
          currency: data.currency,
          expiresAt: Date.parse(data.expires_at),
        };
        extra = {
          cancellationQuote: {
            proposalIdHash: hashId("proposal", quote.proposalRef),
            operationIdHash: hashId("operation", quote.operationRef),
            bookingIdHash: hashId("booking", data.booking_ref),
            feeMinor: quote.feeMinor,
            currency: quote.currency,
          },
        };
      }
    }
    // Which of two overlapping requests the API took last is not known, so an
    // overtaken one neither counts nor leaves the other one in place.
    const overtaken = scenario !== undefined && presentRequest !== exchange;
    if (presentRequest === exchange) presentRequest = undefined;
    if (name === "present_confirmation" && succeeded) {
      const { proposal_version: version, confirmation_id: confirmationId } =
        data;
      const newest = Math.max(
        version,
        presentedVersions.get(data.proposal_ref) ?? version,
      );
      presentedVersions.set(data.proposal_ref, newest);
      const isCurrent =
        !overtaken &&
        currentWire(exchange) &&
        isOfferRequest(exchange.body) &&
        result.tool === name &&
        data.proposal_ref === proposalRef &&
        version === newest &&
        // Each presentation makes a confirmation and a playback of its own.
        present(confirmationId) &&
        present(data.readback_playback_id) &&
        !confirmations.has(confirmationId) &&
        !presentedPlaybacks.has(data.readback_playback_id);
      const offered =
        isCurrent &&
        quote !== undefined &&
        exchange.quote === quote &&
        exchange.tool.authority === quote.authority &&
        proposalRef === quote.proposalRef &&
        data.effect === "cancel_booking" &&
        data.authoritative_readback === quote.readback
          ? quote
          : undefined;
      // A sound may be tried on an offer of any kind. The assistant of this
      // session has to have asked for its readback, under the newest lease.
      const opened =
        isSoundOnly &&
        isCurrent &&
        exchange.tool.authority !== undefined &&
        exchange.body.trustedContext.leaseEpoch === leaseEpoch &&
        !callOver &&
        present(data.effect) &&
        present(data.authoritative_readback)
          ? {
              ...offerOf(exchange),
              proposalRef,
              effect: data.effect,
              readback: data.authoritative_readback,
            }
          : undefined;
      const offer = offered ?? opened;
      if (gated && !offer)
        quoteRefusals.push(overtaken ? "superseded" : "other_offer_presented");
      confirmation = {
        quote: offered,
        // What the caller may answer, or what a sound may be tried on.
        offer,
        audio: [],
        booking:
          caseId === "VA-R09" &&
          currentWire(exchange) &&
          result.tool === name &&
          proposalRef === data.proposal_ref
            ? preparedBooking
            : undefined,
        playbackId: data.readback_playback_id,
        confirmationId,
        leaseEpoch: exchange.body.trustedContext.leaseEpoch,
        proposalRef: data.proposal_ref,
        proposalIdHash: hashId("proposal", data.proposal_ref),
        proposalVersion: version,
        playbackIdHash: hashId("playback", data.readback_playback_id),
        presentedAtMs: clock.now(),
        // Neither the offer nor its confirmation may have run out.
        expiresMs:
          clock.now() +
          Math.floor(
            Math.min(
              Date.parse(data.expires_at),
              offered?.expiresAt ?? Infinity,
            ) - wallNow(),
          ),
        presentRequestIdHash: identity.requestIdHash,
        turnId:
          (gated
            ? offer && gated.turn_id
            : refs.readbackTurns[presentations++]) ?? null,
        armed: false,
        accepted: false,
      };
      confirmations.set(confirmationId, confirmation);
      presentedPlaybacks.add(data.readback_playback_id);
      const { proposalIdHash, proposalVersion, playbackIdHash } = confirmation;
      extra = {
        presentedProposal: {
          proposalIdHash,
          proposalVersion,
          playbackIdHash,
          ...(scenario !== undefined && {
            confirmationIdHash: hashId("confirmation", confirmationId),
          }),
        },
      };
    }
    if (name === "respond_to_confirmation") {
      // The request names a proposal. What was carried out is in the reply.
      // In a call with a quoted fee it also names the readback that the caller
      // answered, and the decision is about that one only.
      const spoken =
        scenario !== undefined &&
        decision === "confirm" &&
        isOfferRequest(exchange.body)
          ? answerOf(exchange.body.trustedContext)
          : undefined;
      const answered = [...confirmations.values()].findLast(
        (item) =>
          item.proposalRef === proposalRef &&
          (decision !== "confirm" ||
            ((item.quote === undefined ||
              item.quote.operationRef === data.operation_ref) &&
              (scenario === undefined ||
                (spoken && item.confirmationId === spoken.confirmationId)))),
      );
      const decided =
        ["confirm", "reject", "correct"].includes(decision) &&
        outcome !== "replayed" &&
        (succeeded || (outcome === "pending" && operationIdHash));
      const applied =
        decided &&
        during("confirmation_decided", {
          ...(proposalFields(answered) ?? {
            proposalIdHash: hashId("proposal", String(proposalRef)),
          }),
          decision,
          requestIdHash: identity.requestIdHash,
          workerSessionIdHash: identity.workerSessionIdHash,
          ...(scenario !== undefined && {
            toolCallIdHash: identity.toolCallIdHash,
            authorityIdHash: identity.authorityIdHash,
          }),
          ...(spoken && {
            confirmationIdHash: hashId("confirmation", spoken.confirmationId),
            utteranceIdHash: hashId("utterance", spoken.utteranceRef),
            utterancePlaybackSequence: spoken.playbackSequence,
            utterancePlaybackGeneration: spoken.playbackGeneration,
          }),
        });
      if (decided && decision === "confirm" && operationIdHash)
        confirmedOperations.set(data.operation_ref, answered);
      extra = { confirmationDecision: decision };
      if (
        scenario !== undefined &&
        decision === "confirm" &&
        succeeded &&
        result.tool === name
      )
        extra.confirmedResult = {
          effect: data.effect,
          status: data.status,
          ...(present(data.operation_ref) && {
            operationIdHash: hashId("operation", data.operation_ref),
          }),
          ...(present(data.booking_ref) && {
            bookingIdHash: hashId("booking", data.booking_ref),
          }),
          // Left out when the reply names no fee, null when it is not known.
          ...("fee_minor" in data && { feeMinor: measuredFee(data) }),
        };
      if (
        caseId === "VA-R09" &&
        applied &&
        operationIdHash &&
        outcome === "pending"
      ) {
        const command = await pendingCommand(exchange, result);
        if (command) extra.pendingCommandIdHash = command;
      }
    }
    if (isInquiry(scenario) && succeeded)
      extra = await inquiryShown(exchange, data);
    if (succeeded && outcome !== "replayed")
      await receiptCommitted(name, data, identity);
    during("tool_call_completed", {
      ...identity,
      ...extra,
      name,
      outcome,
      operationIdHash,
      status: status ?? undefined,
      apiOutcome: accepted(status) ? result?.outcome : undefined,
      reply: scenario !== undefined && result ? replyOf(result) : undefined,
      authorization: outcome === "denied" ? "denied" : "allowed",
      errorCode: result?.error_code,
    });
    if (name === "present_confirmation" && succeeded) bindReadback();
    if (name === "request_handoff" && succeeded)
      requestedHandoffId = data.handoff_ref;
    if (name === "cancel_handoff" && succeeded && attempt)
      during("handoff_withdrawn", {
        attemptIdHash: attempt.attemptIdHash,
        reason: "cancel_handoff",
      });
  }

  // A response that says "succeeded" is a claim. The receipt comes from the
  // durable record, read before the Worker sees the response.
  async function receiptCommitted(name, data, identity) {
    const operationRef = data.operation_ref;
    const terminal =
      name === "get_operation_status" ? data.status : data.receipt_status;
    if (
      terminal !== "succeeded" ||
      !present(operationRef) ||
      receipts.has(operationRef)
    )
      return;
    if (!readReceipt) {
      missing.add("durable_receipt");
      return;
    }
    const { confirmationId, proposalRef, proposalIdHash, proposalVersion } =
      confirmedOperations.get(operationRef) ?? {};
    const receipt = await readReceipt({
      sessionId: sessionId(),
      operationRef,
      confirmationId,
      proposalRef,
      data,
    });
    if (!present(receipt?.receiptId) || receipt.operationRef !== operationRef) {
      missing.add("durable_receipt");
      return;
    }
    receipts.add(operationRef);
    during("receipt_committed", {
      operationIdHash: hashId("operation", operationRef),
      receiptIdHash: hashId("receipt", receipt.receiptId),
      proposalIdHash,
      proposalVersion,
      originatingRequestIdHash: identity.requestIdHash,
      ...(scenario !== undefined && {
        originatingToolCallIdHash: identity.toolCallIdHash,
        confirmationIdHash:
          confirmationId && hashId("confirmation", confirmationId),
      }),
    });
  }

  function readbackCompleted(confirmationId, request, body) {
    const item = confirmations.get(confirmationId);
    // The API keeps one confirmation open and arms it once. Anything else says
    // that the one the caller heard is not that one any more.
    if (
      scenario !== undefined &&
      confirmation &&
      body?.armed === true &&
      (item !== confirmation || item.armed)
    )
      withdrawReadback("readback_completed");
    if (!item || body?.armed !== true || item.armed) return;
    // The reply names what it completed. One about another confirmation or
    // another playback says nothing about the readback the caller heard.
    if (
      scenario !== undefined &&
      (body.confirmation_id !== confirmationId ||
        body.playback_sequence !== request?.playbackSequence ||
        body.playback_generation !== request.playbackGeneration)
    ) {
      quoteRefusals.push("receipt_of_another_readback");
      return;
    }
    item.armed = true;
    item.playbackGeneration = generation = body.playback_generation;
    // False when the timeline refuses it, for example a version seen before.
    const verdict = during("proposal_presented", {
      ...proposalFields(item),
      expiresMs: item.expiresMs,
      presentRequestIdHash: item.presentRequestIdHash,
      ...(item === confirmation &&
        item.quote && {
          effect: "cancel_booking",
          feeMinor: item.quote.feeMinor,
          currency: item.quote.currency,
          confirmationIdHash: hashId("confirmation", confirmationId),
          playbackSequence: request.playbackSequence,
        }),
      // No clip of such a call is an answer, whatever was read back.
      ...(item === confirmation &&
        isSoundOnly &&
        item.offer && {
          awaitsReply: true,
          effect: item.offer.effect,
          confirmationIdHash: hashId("confirmation", confirmationId),
        }),
    });
    item.accepted = verdict === true;
    if (live?.bound === item && live.phase === "completed") readbackEnded(item);
  }

  // The API responses carry neither the queue nor the ring limit. Both must
  // come from the pinned setup. They are never guessed.
  function handoffReserved({ reservation } = {}) {
    if (!reservation || reservation.handoff_id !== requestedHandoffId) return;
    const {
      handoff_id: handoffId,
      agent_id: agentId,
      expected_bridge_attempt: bridgeAttempt,
      lease_epoch: leaseEpoch,
    } = reservation;
    const key = `${handoffId}/${bridgeAttempt}`;
    if (attempt?.key === key) return;
    const queueId = handoff?.queueId;
    const ringTimeoutMs = handoff?.ringTimeoutMs;
    if (!present(queueId)) missing.add("handoff_queue");
    if (!Number.isSafeInteger(ringTimeoutMs)) missing.add("handoff_deadline");
    if (!present(queueId) || !Number.isSafeInteger(ringTimeoutMs)) return;
    attempt = {
      key,
      handoffId,
      agentId,
      bridgeAttempt,
      leaseEpoch,
      reservedLeaseEpoch: leaseEpoch,
      attemptIdHash: hashId("handoff_attempt", key),
      leaseIdHash: hashId("lease", `${key}/${leaseEpoch}`),
    };
    during("handoff_requested", {
      ...attemptFields(),
      queueIdHash: hashId("queue", queueId),
      // Lets the verifier tell the seat's channel from the caller's own.
      callerChannelIdHash: hashId("channel", callerChannelId),
      deadlineMs: clock.now() + ringTimeoutMs,
    });
  }

  // The lease changes hands during takeover and completion. The ACK belongs to
  // this attempt only if the lease was rebound and the ACK carries its last epoch.
  function handoffProgress(handoffId, action, request, body) {
    if (action === "pbx-dial-failure") {
      dialFailures.push({ atMs: clock.now(), reason: request?.reason });
      return;
    }
    const known = attempt?.handoffId === handoffId;
    if (known && action === "pbx-dial-origin")
      attempt.agentChannelId ??= request?.proof?.agentChannelId;
    if (known && action === "pbx-takeover")
      attempt.leaseEpoch = body?.rebound_lease_epoch;
    if (known && action === "pbx-completion")
      attempt.leaseEpoch = body?.lease_epoch;
    if (action !== "pbx-media-ack") return;
    const { session, handoff: item } = body ?? {};
    if (item?.handoff_status !== "connected") return;
    if (!known)
      return during("handoff_media_ack", {
        attemptIdHash: hashId(
          "handoff_attempt",
          `${handoffId}/${item.bridge_attempts}`,
        ),
      });
    const bound =
      item.handoff_id === handoffId &&
      item.bridge_attempts === attempt.bridgeAttempt &&
      attempt.leaseEpoch > attempt.reservedLeaseEpoch &&
      session?.lease_epoch === attempt.leaseEpoch;
    during(
      "handoff_media_ack",
      attemptFields(
        bound
          ? attempt.leaseIdHash
          : hashId("lease", `${attempt.key}/unbound/${session?.lease_epoch}`),
        String(item.assigned_agent_id),
      ),
    );
  }

  function describe(url, init) {
    const [, route] = VOICE_API.exec(new URL(String(url)).pathname) ?? [];
    const read = (init.method ?? "GET") === "GET";
    // Reading the session can show that an offer has ended.
    if (!route || !(init.method === "POST" || scenario !== undefined))
      return null;
    const [scope, id, ...rest] = route.split("/").map(decodeURIComponent);
    return {
      scope,
      id,
      rest,
      read,
      body: parseBody(init.body),
      requestId: new Headers(init.headers).get("x-request-id"),
    };
  }

  function requested(exchange) {
    const { scope, id, rest, read } = exchange;
    exchange.ours = scope === "sessions" && id === sessionId();
    if (exchange.ours && rest[0] === "tool-executions" && exchange.body) {
      exchange.wire = wireCallOf(exchange.body);
      // From here on the request says what is under way.
      if (exchange.wire) exchange.wire.isWaiting = false;
    }
    if (scenario !== undefined) offerAsked(exchange);
    if (scope !== "sessions" || read) return;
    if (!exchange.ours) foreign.voiceApi++;
    else if (rest[0] === "tool-executions") toolStarted(exchange);
  }

  async function responded(exchange, status, envelope) {
    const { scope, id, rest, body, ours, read } = exchange;
    const result = envelope?.data;
    if (scenario !== undefined) offerReplied(exchange, status);
    if (scope === "pbx" && id === "admissions") {
      if (!accepted(status) || !present(result?.session_id)) return;
      admissions.set(body?.providerCallId, result.session_id);
      return readyWhenBound();
    }
    if (scenario !== undefined && (ours || asksForCapability(exchange)))
      offerShown(exchange, envelope);
    if (!ours) return;
    const [resource, resourceId, action] = rest;
    if (read) return;
    if (resource === "tool-executions")
      return toolCompleted(exchange, status, result);
    if (!accepted(status)) return;
    if (resource === "confirmations" && action === "readback-completed")
      readbackCompleted(resourceId, body, result);
    if (resource === "pbx-handoff-reservation") handoffReserved(result);
    if (resource === "handoffs")
      handoffProgress(resourceId, action, body, result);
  }

  /**
   * Wraps the fetch that carries the Worker's Voice API traffic, for example
   * `fetchImpl` of createApiObserverCore. The exchange passes through
   * unchanged, whatever happens to the observation.
   */
  function observeFetch(fetchImpl) {
    return async (url, init = {}) => {
      const exchange = describe(url, init);
      if (!exchange) return fetchImpl(url, init);
      const observe = async (step) => {
        try {
          await step();
        } catch {
          fail("voice_api_observation_failed");
        }
      };
      await observe(() => requested(exchange));
      let response;
      try {
        response = await fetchImpl(url, init);
      } catch (error) {
        await observe(() => responded(exchange, null, null));
        throw error;
      }
      await observe(async () => {
        await responded(
          exchange,
          response.status,
          parseBody(await response.clone().text()),
        );
        answerWhenReady();
      });
      return response;
    };
  }

  return {
    callIdHash,
    source: {
      scenario,
      subscribe(callbacks) {
        // Without the whole plan nobody is dialled, and one line is one call.
        if (severalCalls && (plan.gaps.length || dialled)) {
          callbacks.error();
          return () => {};
        }
        dialled = true;
        observer = callbacks;
        ua.dial(callId, { snapshots: judgesWhilePlaying });
        return () => {
          observer = undefined;
          cancelBargeIn?.();
        };
      },
      currentPlayback: (id) => (id === callIdHash ? snapshot : null),
      /** Also of speech that nobody judged, which has no snapshot. */
      lastSpeechStartedAtMs: (id) =>
        id === callIdHash ? live?.startedAtMs : undefined,
    },
    send(command) {
      if (command.type === "hangup") return ua.hangup();
      if (severalCalls && !nextClip(command)) return fail(CLIP_REFUSED);
      // One readback gets one answer. What ends the offer still counts until
      // the API is asked for the decision.
      if (clips[clipsSent]?.release) confirmation.answered = true;
      clipsSent += 1;
      if (live?.phase === "playing") live.interrupted = true;
      return ua.play(command.media);
    },
    observeUa,
    observeAri,
    observeProvider,
    observeFetch,
    /** Every event of the call, including those after the case stopped. */
    recording: () => structuredClone(recording),
    diagnostics: () =>
      structuredClone({
        failure,
        missing: [...missing],
        waitingFor: STAGES[stage] ?? null,
        held: [...heldStages.keys(), ...heldEvents.map(([type]) => type)],
        rtp,
        turnChoices,
        played,
        lateBargeIns,
        dialFailures,
        foreign,
        unmatchedTools,
        ...(scenario !== undefined && { quoteRefusals }),
      }),
  };
}
