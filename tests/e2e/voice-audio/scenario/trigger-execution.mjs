import { isTriggerPlan } from "./audio-triggers.mjs";
import { REJECTIONS, applyEvent, createTimelineState } from "./timeline.mjs";

// Speaks the turns of one trigger plan over the call that createCallSource
// watches. Each clip waits for what the plan asks to be observed on this same
// call. The caller can only speak a clip or hang up. No result here is a verdict
// about the case: see audio-triggers.md.

const CONFIRM = "respond_to_confirmation";
const STATUS = "get_operation_status";
const present = (value) => typeof value === "string" && value !== "";
const generationAt = (value) => Number.isSafeInteger(value) && value > 0;

/** Seen by the harness, not by the call source. A run has to offer each one. */
export const EXTERNAL_OBSERVATIONS = Object.freeze([
  "proposal_expiry_staged",
  "provider_disconnected",
  "session_reconnected",
  "snapshot_loaded",
  "grant_expired",
  "geo_candidates_expired",
]);

const CONNECTION = [
  "provider_disconnected",
  "session_reconnected",
  "snapshot_loaded",
];

export const HANGUP_BASES = Object.freeze({
  // The API answered "pending" and a separate read found the open command.
  PENDING: "accepted_pending",
  // The booking is committed, and the Worker has not been told yet.
  COMMITTED: "committed_unannounced",
});

/**
 * @param plan Of prepare() in audio-triggers.mjs.
 * @param source,send Of createCallSource for this call.
 * @param timeoutMs The longest wait for each turn and for the ending.
 * @param observations `{ provides, subscribe({ event, error }) }` for the
 *   EXTERNAL_OBSERVATIONS of this run. subscribe returns its unsubscribe.
 * @param hangupBasis Of HANGUP_BASES, for a plan that ends with a hangup. The
 *   two are different findings, so the run has to say which one it is after.
 * @param hashId The function that createCallSource got, for a lost reply.
 */
export function createTriggerRun({
  plan,
  callIdHash,
  source,
  send,
  clock,
  timeoutMs,
  signal,
  observations,
  hangupBasis,
  hashId,
}) {
  if (!isTriggerPlan(plan)) throw new TypeError("untrusted_trigger_plan");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new TypeError("A positive bounded timeoutMs is required");
  if (
    plan.ending === "hangup" &&
    !Object.values(HANGUP_BASES).includes(hangupBasis)
  )
    throw new TypeError("unknown_hangup_basis");
  if (plan.ending === "lost_reply" && typeof hashId !== "function")
    throw new TypeError("missing_hash_function");

  const { turns, detour } = plan;
  const commands = [];
  const rejections = [];
  let log = []; // Accepted observations, with the turns played before them.
  const answered = new Set(); // Proposals that got an answer. Never two.
  const effects = new Map(); // What each prepared proposal would do.
  const retired = new Set(); // Assistant playbacks that released something.
  const finished = Promise.withResolvers();
  let state = createTimelineState();
  let next = 0;
  let detoured = false;
  let heard = null;
  let lastProposal = null;
  let generation = null; // Of the connection that was lost last.
  let connectionAtMs = 0; // Of the last accepted event about a connection.
  let connectedAtMs = 0; // The earliest that the current connection can have begun.
  let lost = false; // No connection has followed the lost one yet.
  let ending = null;
  let result = null;
  let disarm;
  const cleanups = [];

  const call = () => state.calls[callIdHash];
  /** When the assistant last started to speak, judged or not. */
  const spokenAtMs = () => source.lastSpeechStartedAtMs(callIdHash) ?? -1;
  const gapOf = (reason, turn = turns[next]) => ({
    case_id: plan.case_id,
    role: turn?.role ?? plan.ending,
    reason,
  });

  function finish(
    reason,
    gaps = reason === "triggers_complete" ? [] : [gapOf(reason)],
  ) {
    if (result) return;
    result = {
      case_id: plan.case_id,
      kind: plan.kind,
      reference_case_id: plan.reference_case_id,
      transport_only: plan.transport_only,
      reason,
      gaps,
      commands,
      rejections,
      ending,
      // Nothing that a trigger does settles a probe of the case.
      probes: plan.probes,
      formal_status: "not_run",
      state,
    };
    disarm?.();
    for (const cleanup of cleanups.splice(0).reverse()) cleanup?.();
    finished.resolve(result);
  }
  function crash(error) {
    if (result) return;
    result = { error };
    disarm?.();
    for (const cleanup of cleanups.splice(0).reverse()) cleanup?.();
    finished.reject(error);
  }
  /** Runs an input of the run. Nothing gets in once it is over. */
  const guard =
    (action) =>
    (...input) => {
      if (result) return undefined;
      try {
        return action(...input);
      } catch (error) {
        crash(error);
        return undefined;
      }
    };

  function rearm() {
    disarm?.();
    disarm = clock.at(
      clock.now() + timeoutMs,
      guard(() => finish("event_timeout")),
    );
  }
  function dispatch(command) {
    commands.push(command);
    rearm();
    send(structuredClone(command));
  }

  // ---- What a turn waits for -------------------------------------------------------

  /**
   * The observations of `after`, in order, since the turn it counts from. Their
   * own times have to agree with that order, not only their arrival.
   */
  function followed({ after, since }, { proposalIdHash }) {
    const from =
      since === undefined
        ? next
        : turns.findIndex(({ role }) => role === since) + 1;
    let at = 0;
    let lastAtMs = 0;
    for (const { type, atMs, turn, subject } of log)
      if (
        turn >= from &&
        type === after[at] &&
        atMs >= lastAtMs &&
        (subject === undefined || subject === proposalIdHash)
      ) {
        at++;
        lastAtMs = atMs;
      }
    return at === after.length;
  }

  /** A proposal of this call that is open, current and was heard to its end. */
  function proposalHeard(audio, turn) {
    const { proposalIdHash, proposalVersion } = audio;
    const proposal = call()?.proposals[proposalIdHash];
    if (!proposal) return "unknown_proposal";
    if (answered.has(proposalIdHash) || proposal.decided)
      return "stale_generation";
    if (proposal.expired || clock.now() >= proposal.expiresMs)
      return "expired_proposal";
    if (
      proposal.lastVersion !== proposalVersion ||
      proposal.playbackIdHash !== audio.playbackIdHash ||
      proposal.playbackGeneration !== audio.playbackGeneration ||
      call().playbackGeneration !== audio.playbackGeneration
    )
      return "stale_generation";
    if (turn.effect && effects.get(proposalIdHash)?.effect !== turn.effect)
      return "unexpected_effect";
    return null;
  }

  function speak(turn, audio) {
    const proposalIdHash = turn.hear === "readback" && audio.proposalIdHash;
    if (audio) retired.add(audio.playbackIdHash);
    if (proposalIdHash) answered.add((lastProposal = proposalIdHash));
    heard = null;
    if (turn === detour) detoured = true;
    else {
      next = turns.indexOf(turn) + 1;
      if (turn.hear !== "readback") detoured = false;
    }
    dispatch({
      type: "play",
      case_id: plan.case_id,
      role: turn.role,
      callIdHash,
      sessionIdHash: call().sessionIdHash,
      ...(audio && {
        playbackIdHash: audio.playbackIdHash,
        playbackGeneration: audio.playbackGeneration,
      }),
      ...(proposalIdHash && { proposalIdHash }),
      atMs: clock.now(),
      media: turn.media,
    });
    // As in executeCase, the last clip was asked for and may still be playing.
    if (next === turns.length && !plan.ending) finish("triggers_complete");
  }

  function consider() {
    const turn = turns[next];
    if (result || !turn || call()?.stage !== "session_ready") return;
    if (!turn.hear) return speak(turn);
    // Something else was said since, so the kept reply is not the last word.
    if (heard && spokenAtMs() > heard.startedAtMs) heard = null;
    if (!heard) return;
    // What began on a lost connection cannot ask for the next clip.
    if (lost || heard.startedAtMs < connectedAtMs) return;
    if (heard.proposalIdHash) {
      const target = turn.unlessReadback ? turns[next + 1] : turn;
      if (target.hear !== "readback") return finish("unexpected_readback");
      const problem = proposalHeard(heard, target);
      if (problem) return finish(problem);
      return followed(target, heard) ? speak(target, heard) : undefined;
    }
    if (detour && turn.detour && heard.turnId === detour.key)
      // A second question for the same request needs a person to look at it.
      return detoured ? finish("unexpected_followup") : speak(detour, heard);
    if (turn.hear !== "prompt" || heard.turnId !== turn.key)
      return finish("unavailable_branch");
    if (followed(turn, heard)) speak(turn, heard);
  }

  // ---- Inputs ------------------------------------------------------------------------

  function tick(now) {
    if (now > state.atMs)
      state = applyEvent(state, { type: "tick", atMs: now }).state;
  }
  function note({ type, atMs }, name = type, subject) {
    log.push({ type: name, atMs, turn: next, subject });
  }

  function observe(event) {
    if (event.callIdHash !== callIdHash) return undefined;
    if (event.type === "tick" || event.atMs > clock.now())
      throw new TypeError("Expected an observed timeline event");
    const reduced = applyEvent(state, event);
    if (!reduced.outcome.accepted) {
      rejections.push(reduced.outcome);
      if (
        event.type === "sip_bye" &&
        reduced.outcome.code === REJECTIONS.NON_MONOTONIC_CLOCK
      )
        finish(reduced.outcome.code);
      return false;
    }
    state = reduced.state;
    react(event);
    return true;
  }

  function react(event) {
    const { type } = event;
    if (type === "sip_bye") return hungUp(event);
    if (type === "handoff_withdrawn") note(event);
    if (type === "handoff_requested") note(event);
    if (type === "receipt_committed" && event.proposalIdHash === lastProposal)
      note(event);
    if (type === "tool_call_completed") {
      if (event.preparedProposal)
        effects.set(
          event.preparedProposal.proposalIdHash,
          event.preparedProposal,
        );
      if (
        event.name === CONFIRM &&
        event.confirmationDecision === "confirm" &&
        event.operationIdHash &&
        event.operationIdHash === effects.get(lastProposal)?.operationIdHash
      )
        note(event, "operation_accepted");
    }
    if (next === turns.length && plan.ending)
      return ENDINGS[plan.ending](event);
    consider();
  }

  // One look at what was heard. The live binding counts, not a kept copy.
  function playback() {
    const audio = source.currentPlayback(callIdHash);
    if (!audio || audio.callIdHash !== callIdHash) return;
    tick(clock.now());
    if (
      audio.phase !== "completed" ||
      retired.has(audio.playbackIdHash) ||
      !present(audio.playbackIdHash) ||
      !generationAt(audio.playbackGeneration) ||
      audio.playbackGeneration < (call()?.playbackGeneration ?? 1) ||
      audio.atMs > clock.now() ||
      // Said before the caller's last clip, so it is no reply to that.
      !(audio.startedAtMs >= (commands.at(-1)?.atMs ?? 0))
    )
      return;
    heard = audio;
    consider();
  }

  /** The harness's own observations. Each one names this call and its subject. */
  function external(event) {
    if (event?.callIdHash !== callIdHash) return;
    const { type } = event;
    const refused = (code) =>
      void rejections.push({ accepted: false, code, event });
    function untimely() {
      refused(REJECTIONS.NON_MONOTONIC_CLOCK);
      // A refused loss changes nothing. But unless it is older than the current
      // connection, that one is gone, and what it reached cannot count either.
      if (
        type === "provider_disconnected" &&
        generation !== null &&
        generationAt(event.generation) &&
        event.generation > generation &&
        !(event.atMs < connectedAtMs)
      )
        finish(REJECTIONS.NON_MONOTONIC_CLOCK);
    }
    if (
      !EXTERNAL_OBSERVATIONS.includes(type) ||
      !observations.provides.includes(type)
    )
      return finish("unknown_observation");
    if (
      !Number.isSafeInteger(event.atMs) ||
      event.atMs < 0 ||
      event.atMs > clock.now()
    )
      return untimely();
    tick(clock.now());
    if (call()?.stage !== "session_ready")
      return refused(REJECTIONS.OUT_OF_ORDER_STAGE);
    if (type === "proposal_expiry_staged") {
      const known = call().proposals[event.proposalIdHash];
      if (!known || answered.has(event.proposalIdHash))
        return refused(REJECTIONS.UNKNOWN_PROPOSAL);
    }
    // Observations may arrive late, and several at once, so their own times
    // count. None is older than the last clip, and those about the connection
    // are not older than each other. Nothing refused here moves these limits.
    const connection = CONNECTION.includes(type);
    if (
      event.atMs < (commands.at(-1)?.atMs ?? 0) ||
      (connection && event.atMs < connectionAtMs)
    )
      return untimely();
    if (type === "provider_disconnected") {
      if (!generationAt(event.generation))
        return refused(REJECTIONS.MISSING_CORRELATION);
      // An old loss, seen again, would let its old snapshot count once more.
      if (generation !== null && event.generation <= generation)
        return refused(REJECTIONS.STALE_GENERATION);
      generation = event.generation;
      // Neither does what an earlier connection reached count for the next one.
      log = log.filter((entry) => !CONNECTION.includes(entry.type));
    }
    // The new connection follows the lost one, and its snapshot is its own.
    if (
      (type === "session_reconnected" || type === "snapshot_loaded") &&
      (generation === null || event.generation !== generation + 1)
    )
      return refused(REJECTIONS.STALE_GENERATION);
    if (connection) connectionAtMs = event.atMs;
    if (
      type === "provider_disconnected" ||
      (type === "session_reconnected" && lost)
    ) {
      connectedAtMs = event.atMs;
      lost = type === "provider_disconnected";
    }
    note(
      event,
      type,
      type === "proposal_expiry_staged" ? event.proposalIdHash : undefined,
    );
    consider();
  }

  // ---- How a plan ends -----------------------------------------------------------------

  const confirms = ({ type, name, confirmationDecision }) =>
    type === "tool_call_completed" &&
    name === CONFIRM &&
    confirmationDecision === "confirm";
  const operationOf = (proposal) => effects.get(proposal)?.operationIdHash;

  const ENDINGS = {
    // Hangs up while the API's reply waits for this very observer, so before the
    // Worker could say anything about it.
    hangup(event) {
      if (ending || !confirms(event)) return;
      const { operationIdHash } = event;
      const receipt = call().receipts[operationIdHash];
      const decided = call().proposals[lastProposal]?.decision === "confirm";
      if (
        !operationIdHash ||
        operationIdHash !== operationOf(lastProposal) ||
        !decided
      )
        return finish("operation_not_accepted");
      const basis = receipt
        ? HANGUP_BASES.COMMITTED
        : event.pendingCommandIdHash && event.eventRef
          ? HANGUP_BASES.PENDING
          : null;
      if (basis !== hangupBasis || (receipt && event.outcome !== "committed"))
        return finish(
          receipt ? "operation_already_committed" : "operation_not_verified",
        );
      ending = {
        type: "hangup",
        basis,
        proposalIdHash: lastProposal,
        operationIdHash,
        commandIdHash: event.pendingCommandIdHash ?? null,
        receiptIdHash: receipt?.receiptIdHash ?? null,
        decidedAtMs: event.atMs,
        requestedAtMs: clock.now(),
        byeAtMs: null,
        announced: null,
      };
      dispatch({
        type: "hangup",
        case_id: plan.case_id,
        callIdHash,
        sessionIdHash: call().sessionIdHash,
        atMs: clock.now(),
      });
    },

    // The reply is lost, and only the status query brings the receipt back.
    lost_reply(event) {
      const { type, name, atMs } = event;
      if (confirms(event) && !ending?.lostAtMs) {
        if (event.outcome !== "failed" || event.status !== undefined)
          return finish("reply_not_lost");
        if (!ending) return finish("reply_loss_not_authorized");
        ending.lostAtMs = atMs;
        return;
      }
      if (!ending?.lostAtMs) return;
      // The same answer once more is a replay. Anything new is a second attempt.
      if (
        type === "tool_call_started" &&
        (name.startsWith("prepare_") ||
          (name === CONFIRM && event.proposalIdHash !== ending.proposalIdHash))
      )
        return finish("second_effect_attempted");
      if (type === "tool_call_started" && name === STATUS)
        ending.queriedAtMs ??= atMs;
      if (type !== "receipt_committed") return;
      if (event.operationIdHash !== ending.operationIdHash)
        return finish("receipt_of_another_operation");
      if (!ending.queriedAtMs) return finish("receipt_without_query");
      ending.reconciledAtMs = atMs;
      ending.receiptIdHash = event.receiptIdHash;
      finish("triggers_complete");
    },
  };

  function hungUp(event) {
    if (ending?.type !== "hangup") return finish("call_ended");
    ending.byeAtMs = event.atMs;
    ending.byeStatus = event.status ?? null;
    // Whatever the assistant started to say in between may be the outcome.
    ending.announced = spokenAtMs() >= ending.decidedAtMs;
    finish("triggers_complete");
  }

  /**
   * To be asked while the confirming reply is held, before it is dropped. `row`
   * is a separate database read of this call: readCall() of faults/isolated,
   * with `transaction`: the xmin of the `receipt`, of the consumed
   * `confirmation` and of `audit`, the append-only row that names both the
   * command and its order, `startedAtMs`, when that transaction began, and
   * `orderCreatedAtMs`. The dispatch updates the order soon after the commit,
   * so the xmin of the order itself says nothing.
   */
  const authorizeReplyLoss = guard((row) => {
    const no = (reason) => ({ ok: false, reason });
    if (plan.ending !== "lost_reply" || next !== turns.length || !lastProposal)
      return no("answer_not_spoken");
    if (ending) return no("reply_already_decided");
    const same = (domain, raw, hash) =>
      present(raw) && hashId(domain, raw) === hash;
    const { receipt, confirmation, audit, startedAtMs, orderCreatedAtMs } =
      row?.transaction ?? {};
    if (
      !same("session", row?.sessionId, call()?.sessionIdHash) ||
      !same("proposal", row.proposalRef, lastProposal) ||
      !same("operation", row.operationRef, operationOf(lastProposal))
    )
      return no("booking_of_another_call");
    if (
      row.receiptStatus !== "succeeded" ||
      row.confirmationState !== "consumed" ||
      !present(row.orderId) ||
      !present(row.receiptId)
    )
      return no("booking_not_committed");
    if (
      !present(receipt) ||
      receipt !== confirmation ||
      receipt !== audit ||
      !Number.isFinite(startedAtMs) ||
      !(orderCreatedAtMs >= startedAtMs)
    )
      return no("not_one_transaction");
    ending = {
      type: "lost_reply",
      proposalIdHash: lastProposal,
      operationIdHash: operationOf(lastProposal),
      committedReceiptIdHash: hashId("receipt", row.receiptId),
      authorizedAtMs: clock.now(),
      lostAtMs: null,
      queriedAtMs: null,
      reconciledAtMs: null,
      receiptIdHash: null,
    };
    return { ok: true };
  });

  // ---- Start ---------------------------------------------------------------------------

  function start() {
    if (plan.missing.length) return finish("missing_material", plan.missing);
    if (signal?.aborted) return finish("cancelled");
    const lacking = turns.flatMap((turn) =>
      turn.after
        .filter(
          (type) =>
            EXTERNAL_OBSERVATIONS.includes(type) &&
            !observations?.provides.includes(type),
        )
        .map((observation) => ({
          ...gapOf("missing_observation", turn),
          observation,
        })),
    );
    if (lacking.length) return finish("missing_observation", lacking);
    if (signal) {
      const cancel = guard(() => finish("cancelled"));
      signal.addEventListener("abort", cancel, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", cancel));
    }
    rearm();
    if (observations)
      cleanups.push(
        observations.subscribe({
          event: guard(external),
          error: guard(() => finish("source_error")),
        }),
      );
    if (result) return;
    const unsubscribe = source.subscribe({
      event: guard(observe),
      playback: guard(playback),
      end: guard(() => finish("missing_event")),
      error: guard(() => finish("source_error")),
    });
    if (result) unsubscribe?.();
    else cleanups.push(unsubscribe);
  }
  guard(start)();
  return Object.freeze({
    done: finished.promise,
    authorizeReplyLoss,
    commands: () => structuredClone(commands),
  });
}

export const executeTriggers = (options) => createTriggerRun(options).done;

/**
 * Which clips the UA really spoke to their end. `played` is what
 * createCallSource recorded from the UA: a command alone is not a playback.
 */
export function countPlays({ commands }, played) {
  const left = [...played];
  const clips = commands
    .filter(({ type }) => type === "play")
    .map(({ role, media }) => {
      const at = left.findIndex(
        ({ sha256, startedAtMs, endedAtMs }) =>
          sha256 === media.transcoded_sha256 && endedAtMs > startedAtMs,
      );
      // The UA speaks in the order it was asked to.
      const [spoken] = at < 0 ? [] : left.splice(0, at + 1).slice(-1);
      return {
        role,
        pcmu_sha256: media.transcoded_sha256,
        spokenMs: spoken ? spoken.endedAtMs - spoken.startedAtMs : null,
      };
    });
  return {
    requested: clips.length,
    played: clips.filter(({ spokenMs }) => spokenMs !== null).length,
    clips,
  };
}

const pause = (clock, ms) =>
  new Promise((resolve) => clock.at(clock.now() + ms, resolve));

/**
 * Reads back what became of the one operation after its ending. Every check is
 * `observed`, `violated` or `missing`: a reader that this run does not have is
 * a missing one, never a passed one.
 *
 * @param readers Separate reads of this call, each optional and bounded:
 *   `readCall()` the CallRow of faults/isolated/database.ts,
 *   `readCarrier()` `{ legId, endedAtMs }` of the caller's row in
 *   voice.call_leg,
 *   `readEffects()` what the run wrote since before the call,
 *   `replay()` the confirming request once more: `{ outcome, orderId }`,
 *   `readMediaStop()` `{ lastCallerMs, lastAssistantMs, byeMs }` of the whole
 *   capture: readCall() of rtp/pbx-capture.mjs drops what follows the BYE,
 *   `readRecording()` `{ callIdHash, archived }` and
 *   `readFollowUp()` `{ operationIdHash, saved }`.
 */
export async function auditOutcome({
  result,
  hashId,
  clock,
  timeoutMs,
  readers = {},
  pollMs = 100,
  mediaToleranceMs = 40,
}) {
  const { ending, reason } = result;
  if (reason !== "triggers_complete" || !ending)
    throw new TypeError("The run has no ending to audit");
  const checks = {};
  const record = (name, ok, detail) =>
    (checks[name] = { status: ok ? "observed" : "violated", ...detail });
  async function check(name, reader, judge) {
    if (!readers[reader]) return void (checks[name] = { status: "missing" });
    try {
      const value = await readers[reader]();
      const [ok, detail] = judge(value ?? {});
      record(name, ok, detail);
    } catch {
      checks[name] = { status: "missing", reason: "read_failed" };
    }
  }

  const hangup = ending.type === "hangup";
  if (hangup) {
    record("bye", Number.isSafeInteger(ending.byeAtMs), {
      afterMs: ending.byeAtMs - ending.requestedAtMs,
    });
    record("not_announced", ending.announced === false);
  } else {
    record("reply_lost_after_commit", ending.lostAtMs >= ending.authorizedAtMs);
    record(
      "status_queried",
      ending.queriedAtMs >= ending.lostAtMs &&
        ending.reconciledAtMs >= ending.queriedAtMs,
    );
    record(
      "same_receipt",
      ending.receiptIdHash === ending.committedReceiptIdHash,
    );
  }

  // The operation and the call can settle after the BYE, but only so late.
  let row;
  let carrier;
  const deadline = clock.now() + timeoutMs;
  const settled = () =>
    row?.receiptStatus === "succeeded" && present(row.orderId);
  // The leg of the caller, not voice.session: the product keeps the session of
  // an ordinary hangup, see "掛斷重送" in faults/README.md.
  const ended = () =>
    present(carrier?.legId) &&
    carrier.legId === row?.carrierLegId &&
    Number.isFinite(carrier.endedAtMs);
  const read = async (name) => readers[name]?.().catch(() => undefined);
  for (;;) {
    row = await read("readCall");
    if (hangup) carrier = await read("readCarrier");
    if (settled() && (!hangup || ended())) break;
    // Waiting longer cannot help without the reader.
    if (!readers.readCall || clock.now() >= deadline) break;
    if (settled() && !readers.readCarrier) break;
    await pause(clock, pollMs);
  }
  if (row)
    record(
      "operation_settled",
      settled() &&
        present(row.operationRef) &&
        present(row.proposalRef) &&
        hashId("operation", row.operationRef) === ending.operationIdHash &&
        hashId("proposal", row.proposalRef) === ending.proposalIdHash,
      { receiptStatus: row.receiptStatus ?? null },
    );
  else checks.operation_settled = { status: "missing" };
  if (row && carrier)
    record("call_ended", ended(), {
      // What is left of the session, for the review of the case.
      dialogState: row.dialogState ?? null,
      mediaState: row.mediaState ?? null,
    });
  else if (hangup) checks.call_ended = { status: "missing" };
  await check("same_order_on_replay", "replay", ({ outcome, orderId }) => [
    outcome === "idempotent_replay" &&
      present(orderId) &&
      orderId === row?.orderId,
    { outcome: outcome ?? null },
  ]);
  // Last, so that whatever the replay wrote is counted too.
  await check("one_effect", "readEffects", (wrote) => [
    ["orders", "receipts", "confirmations", "dispatches"].every(
      (name) => wrote[name] === 1,
    ),
    { wrote },
  ]);
  if (hangup) {
    await check(
      "media_stopped",
      "readMediaStop",
      ({ lastCallerMs, lastAssistantMs, byeMs }) => [
        [lastCallerMs, lastAssistantMs, byeMs].every(Number.isFinite) &&
          Math.max(lastCallerMs, lastAssistantMs) <= byeMs + mediaToleranceMs,
        {
          callerMs: lastCallerMs - byeMs,
          assistantMs: lastAssistantMs - byeMs,
        },
      ],
    );
    await check("recording_archived", "readRecording", (recording) => [
      recording.archived === true &&
        commandCall(result) === recording.callIdHash,
    ]);
    await check("follow_up_saved", "readFollowUp", (followUp) => [
      followUp.saved === true &&
        followUp.operationIdHash === ending.operationIdHash,
    ]);
  }
  const by = (status) =>
    Object.keys(checks).filter((name) => checks[name].status === status);
  return {
    case_id: result.case_id,
    basis: ending.basis ?? ending.type,
    checks,
    violated: by("violated"),
    missing: by("missing"),
    // The case also needs the provider, environment and review of its D2 profile.
    formal_status: "not_run",
  };
}
const commandCall = ({ commands }) => commands[0]?.callIdHash;
