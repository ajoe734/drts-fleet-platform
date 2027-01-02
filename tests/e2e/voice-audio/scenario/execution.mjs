import {
  CANCELLATION_READBACK,
  SCENARIO_REASONS,
} from "./scenario-segments.mjs";
import {
  REJECTIONS,
  applyEvent,
  beginWait,
  compileCase,
  createTimelineState,
  runTimeline,
} from "./timeline.mjs";

// Only bind observations the timeline actually understands. A reference to a
// fault, audit or human check is not permission to execute or simulate it.
export const eventTypes = new Map([
  ["authoritative_readback", "proposal_presented"],
  ["async_tool_result", "tool_call_completed"],
  ["operation_accepted_event", "tool_call_completed"],
  ["durable_application_event", "receipt_committed"],
  ["pstn_hangup", "sip_bye"],
]);

// The cursor describes the case inputs only. All call/proposal/lease state is
// owned by timeline.mjs. Each yield consumes exactly one new observation.
function* instructions(steps) {
  yield { target: { type: "session_ready" } };
  let readback;
  let operationIdHash;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const { modality, event_ref: eventRef } = step;
    if (step.release) {
      // The question clip is out. The answer waits for the offer it led to,
      // with a fee that the formal API reported, and then for its readback. A
      // sound that answers nothing waits for any offer that is open for a reply.
      const isAnswer = step.release === CANCELLATION_READBACK;
      const offered = yield {
        step,
        target: {
          type: "proposal_presented",
          ...(isAnswer ? { effect: "cancel_booking" } : { awaitsReply: true }),
        },
      };
      if (!offered.playbackGeneration)
        return { step, reason: "missing_playback_generation" };
      if (
        isAnswer &&
        (!Number.isSafeInteger(offered.feeMinor) || offered.feeMinor < 0)
      )
        return { step, reason: "fee_not_measured" };
      yield { step, readback: offered, directReply: true, heardInFull: true };
      continue;
    }
    if (step.media) {
      // A clarification can change the assistant clip, but it cannot renew
      // the proposal or release an unbound confirmation (VA-C10).
      const directReply = steps[i - 1]?.modality === "authoritative_readback";
      yield { step, readback, directReply };
      continue;
    }

    const next = steps[i + 1];
    if (
      (modality === "authoritative_readback" &&
        next?.modality === "audio_speech_barge_in") ||
      modality === "dialogue_clarification"
    ) {
      // This reference belongs to the actual assistant audio. In particular,
      // VA-C04 interrupts a readback before a proposal can be presented.
      yield { step: next, eventRef };
      // The same audio observation covers the prompt and the caller turn.
      i++;
      continue;
    }
    if (modality === "sip_answer_and_takeover") {
      const request = yield { step, target: { type: "handoff_requested" } };
      yield {
        step,
        target: {
          type: "handoff_media_ack",
          eventRef,
          attemptIdHash: request.attemptIdHash,
        },
        expiresMs: request.deadlineMs,
      };
      continue;
    }
    const type = eventTypes.get(modality);
    if (!type) return { step, reason: "unsupported_event_ref" };
    const target = { type, eventRef };
    if (type === "receipt_committed") target.operationIdHash = operationIdHash;
    // The caller really hangs up. Only the observed BYE completes the step.
    const observed = yield { step, target, hangup: type === "sip_bye" };
    if (type === "proposal_presented") {
      if (!observed.playbackGeneration)
        return { step, reason: "missing_playback_generation" };
      readback = observed;
    }
    if (type === "tool_call_completed") {
      operationIdHash = observed.operationIdHash;
      if (typeof operationIdHash !== "string" || !operationIdHash)
        return { step, reason: "missing_operation_id" };
    }
  }
}

// Two lines of one turn differ only in their role, so diagnostics name it.
const turnOf = ({ step, turn_id, role }) => ({
  step,
  turn_id,
  ...(role && { role }),
});

function matchesAudio(audio, pending, call) {
  const { step, eventRef, readback } = pending;
  const { playbackGeneration, playbackIdHash, atMs } = audio;
  if (eventRef && audio.eventRef !== eventRef) return false;

  if (step.modality === "audio_speech_barge_in") {
    return (
      audio.phase === "playing" &&
      !Object.values(call.proposals).some(
        (p) => p.playbackIdHash === playbackIdHash,
      ) &&
      Number.isSafeInteger(audio.startedAtMs) &&
      audio.startedAtMs >= pending.startedAtMs &&
      atMs > audio.startedAtMs &&
      (step.barge_in_offset_ms === null ||
        atMs - audio.startedAtMs === step.barge_in_offset_ms)
    );
  }
  if (audio.phase !== "completed") return false;
  if (!readback) return true;
  if (pending.heardInFull && audio.readbackHeard !== true) return false;
  return (
    (!pending.directReply || playbackIdHash === readback.playbackIdHash) &&
    playbackGeneration === readback.playbackGeneration &&
    audio.proposalIdHash === readback.proposalIdHash &&
    audio.proposalVersion === readback.proposalVersion
  );
}

/**
 * Run one case against an in-process observation source. The clock, source
 * and command receiver use synchronous callbacks (see execution.md). Resolves
 * with step diagnostics only, never a verdict about a call or business result.
 * `scenario` picks the call of a case that describes more than one.
 */
export async function executeCase({
  caseId,
  scenario,
  playbackIndex,
  callIdHash,
  source,
  clock,
  timeoutMs,
  send,
  signal,
}) {
  const plan = compileCase(caseId, playbackIndex, { scenario });
  const commands = [];
  const rejections = [];
  const mediaWaits = [];
  let state = createTimelineState();
  const result = (reason, gaps) => ({
    case_id: caseId,
    ...(scenario !== undefined && { scenario }),
    reason,
    gaps,
    commands,
    rejections,
    mediaWaits,
    state,
  });
  if (plan.gaps.length) {
    const [{ reason }] = plan.gaps;
    const unusable = Object.values(SCENARIO_REASONS).includes(reason);
    return result(unusable ? reason : "missing_material", plan.gaps);
  }
  if (signal?.aborted) return result("cancelled", []);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new TypeError("A positive bounded timeoutMs is required");
  // The source knows which call it dials. Two different calls never mix.
  if (source.scenario !== scenario)
    return result(SCENARIO_REASONS.MISMATCH, [
      { reason: SCENARIO_REASONS.MISMATCH },
    ]);

  const cursor = instructions(plan.steps);
  const retired = new Set();
  let latestGeneration = 1;
  let settled;
  let done;
  let stopped = false;
  let pending;
  let disarm;
  let unsubscribe;
  let sending = false;
  let deferred;

  function settle(completion) {
    if (settled) return;
    stopped = true;
    // Block callbacks immediately. Only a normal return from send commits
    // the nested outcome. A throw reaches the outer guard after sending ends.
    if (sending) {
      deferred ??= completion;
      return;
    }
    settled = completion;
    if (completion.ok) done?.resolve(completion.value);
    else done?.reject(completion.error);
  }

  function finish(reason, gaps = []) {
    if (stopped) return;
    if (pending?.mediaWait) pending.mediaWait.endedAtMs ??= state.atMs;
    settle({ ok: true, value: result(reason, gaps) });
  }
  function stopWaiting(reason) {
    const { step, mediaWait } = pending;
    const gaps = mediaWait
      ? [{ reason, ...turnOf(step) }]
      : runTimeline([], state).gaps;
    finish(reason, gaps);
  }

  function cancelAlarm() {
    // Consume the handle before invoking the clock, even if it throws.
    const cancelCurrent = disarm;
    disarm = undefined;
    cancelCurrent?.();
  }

  function advance(event) {
    cancelAlarm();
    const { value, done: complete } = cursor.next(event);
    if (complete) {
      if (value) {
        // Each call of a case reports every event it did not observe itself.
        const later =
          scenario === undefined
            ? []
            : plan.steps
                .slice(plan.steps.indexOf(value.step) + 1)
                .filter((step) => step.event_ref);
        finish(
          value.reason,
          [value.step, ...later].map((step) => ({
            reason: value.reason,
            step: step.step,
            event_ref: step.event_ref,
          })),
        );
      } else finish("steps_complete");
      return;
    }
    pending = value;
    const { target, step, readback } = pending;
    const bound = pending.expiresMs ?? readback?.expiresMs ?? Infinity;
    if (bound <= state.atMs)
      return finish(readback ? "expired_proposal" : "event_timeout");
    pending.startedAtMs = state.atMs;
    pending.deadlineMs = Math.min(state.atMs + timeoutMs, bound);
    if (!Number.isSafeInteger(pending.deadlineMs))
      throw new TypeError("Invalid wait deadline");
    if (target) {
      state = beginWait(
        state,
        { ...target, callIdHash },
        pending.deadlineMs - state.atMs,
      );
    } else {
      pending.mediaWait = {
        ...turnOf(step),
        startedAtMs: state.atMs,
        deadlineMs: pending.deadlineMs,
        lastObserved: null,
        endedAtMs: null,
      };
      mediaWaits.push(pending.mediaWait);
    }
    disarm = clock.at(pending.deadlineMs, wake);
    if (pending.hangup)
      dispatch({
        type: "hangup",
        case_id: caseId,
        callIdHash,
        sessionIdHash: state.calls[callIdHash].sessionIdHash,
        atMs: state.atMs,
      });
  }

  function dispatch(command) {
    commands.push(command);
    sending = true;
    try {
      send(structuredClone(command));
    } finally {
      sending = false;
    }
    if (deferred) settle(deferred);
  }

  // Rejected events leave reducer time untouched. Always advance it from
  // the monotonic clock, including on silence and delayed callbacks.
  function tick(now) {
    if (now < state.atMs) throw new RangeError("Non-monotonic clock");
    if (now !== state.atMs)
      state = applyEvent(state, { type: "tick", atMs: now }).state;
    if (now >= pending.deadlineMs) {
      const attempt = state.handoffs[pending.target?.attemptIdHash];
      if (attempt?.state === "expired" && attempt.answeredAtMs === null)
        stopWaiting("no_answer");
      else if (pending.deadlineMs === pending.readback?.expiresMs)
        stopWaiting("expired_proposal");
      else stopWaiting("event_timeout");
    }
  }

  // Only an in-window event for this call reaches the reducer. Return its
  // boolean verdict to the recording tap, leaving ignored events undefined.
  function observe(event, now) {
    if (event.callIdHash !== callIdHash) return tick(now);
    if (event.atMs > now || event.type === "tick")
      throw new TypeError("Expected an observed timeline event");
    const reduced = applyEvent(state, event);
    if (!reduced.outcome.accepted) {
      rejections.push(reduced.outcome);
      tick(now);
      // Never authorize further playback if a terminal observation arrived
      // out of order. Preserve the rejection instead of rewriting its time.
      if (
        reduced.outcome.code === REJECTIONS.NON_MONOTONIC_CLOCK &&
        (event.type === "sip_bye" || event.type === "handoff_withdrawn")
      )
        finish(reduced.outcome.code);
      return false;
    }
    state = reduced.state;
    tick(now);
    afterAcceptedEvent(event);
    return true;
  }

  function afterAcceptedEvent(event) {
    const wait = state.waits.at(-1);
    const observed = pending.target && wait.status === "observed";
    // A hangup the case asked for leads to its next step. Any other BYE ends it.
    if (event.type === "sip_bye" && !(pending.hangup && observed))
      return finish("call_ended");
    if (event.type === "handoff_withdrawn") return finish("handoff_withdrawn");
    const { readback } = pending;
    if (
      readback &&
      (event.type === "proposal_presented" ||
        state.calls[callIdHash].proposals[readback.proposalIdHash].decided)
    )
      return finish("stale_generation");
    if (observed) advance(wait.lastObserved);
  }

  function playback() {
    // Read the live binding, not a playback snapshot retained by a callback.
    const audio = source.currentPlayback(callIdHash);
    if (stopped || !audio || audio.callIdHash !== callIdHash) return;
    const { step, mediaWait } = pending;
    const call = state.calls[callIdHash];
    const { atMs, playbackGeneration, playbackIdHash, turnId } = audio;
    if (
      !Number.isSafeInteger(atMs) ||
      atMs < (mediaWait?.lastObserved?.atMs ?? pending.startedAtMs) ||
      atMs > state.atMs ||
      typeof playbackIdHash !== "string" ||
      !playbackIdHash ||
      retired.has(playbackIdHash) ||
      !Number.isSafeInteger(playbackGeneration) ||
      playbackGeneration < latestGeneration ||
      playbackGeneration < (call?.playbackGeneration ?? 1)
    )
      return;
    latestGeneration = playbackGeneration;
    if (audio.phase === "cancelled") retired.add(playbackIdHash);
    // A synchronous send can invalidate later playback. The current wait
    // already ended, so keep its observation intact and never dispatch twice.
    if (sending || !mediaWait) return;
    mediaWait.lastObserved = {
      atMs,
      playbackGeneration,
      playbackIdHash,
      turnId,
      phase: audio.phase,
    };
    if (
      step.modality === "audio_speech_barge_in" &&
      audio.phase === "completed"
    ) {
      retired.add(playbackIdHash);
      return;
    }
    if (!matchesAudio(audio, pending, call)) return;
    if (turnId !== step.turn_id)
      return finish("unavailable_branch", [
        { step: step.step, reason: "unavailable_branch" },
      ]);

    tick(clock.now());
    if (stopped || signal?.aborted) return;
    const command = {
      type: "play",
      case_id: caseId,
      callIdHash,
      sessionIdHash: call.sessionIdHash,
      playbackGeneration,
      playbackIdHash,
      atMs: state.atMs,
      media: step.media,
    };
    // Consume before invoking user code, including a re-entrant callback.
    retired.add(playbackIdHash);
    mediaWait.endedAtMs = state.atMs;
    dispatch(command);
    if (!stopped) advance();
  }

  function guard(action) {
    return (input) => {
      if (stopped) return;
      try {
        const now = clock.now();
        // Allow the reducer to see the source timestamp before clock time
        // unless the absolute deadline has already elapsed.
        if (now >= pending.deadlineMs) return tick(now);
        return action(input, now);
      } catch (error) {
        settle({ ok: false, error });
      }
    };
  }
  function onClock(action) {
    return guard((_, now) => {
      tick(now);
      action?.();
    });
  }
  const wake = onClock();
  const cancel = onClock(() => finish("cancelled"));
  let removeAbortListener;
  let outcome;
  const cleanupErrors = [];
  try {
    if (signal) {
      signal.addEventListener("abort", cancel, { once: true });
      removeAbortListener = () => signal.removeEventListener("abort", cancel);
    }
    state = applyEvent(state, { type: "tick", atMs: clock.now() }).state;
    advance();
    if (!settled) {
      unsubscribe = source.subscribe({
        event: guard(observe),
        playback: onClock(playback),
        end: onClock(() => stopWaiting("missing_event")),
        error: onClock(() => finish("source_error")),
        // Lets the source refuse a clip once this run has stopped, even
        // before the subscription ends.
        running: () => !stopped,
      });
    }
    if (settled) {
      if (!settled.ok) throw settled.error;
      outcome = settled.value;
    } else {
      done = Promise.withResolvers();
      outcome = await done.promise;
    }
  } finally {
    stopped = true;
    for (const cleanup of [removeAbortListener, cancelAlarm, unsubscribe]) {
      try {
        cleanup?.();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }
  // An execution failure propagates unchanged through finally. Only replace
  // a resolved outcome when cleanup itself failed.
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1)
    throw new AggregateError(cleanupErrors, "Scenario cleanup failed");
  return outcome;
}
