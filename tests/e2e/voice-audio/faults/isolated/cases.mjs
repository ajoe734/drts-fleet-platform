// The faults of one run. Each case is one call: it books for real, schedules one
// fault from what was observed, injects it at a real boundary and reads the same
// booking back. Judging is done by fault-policy.mjs, from these observations.

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  FaultExecutionCancelled,
  assessExecutedRecovery,
  createFaultExecutionLedger,
  executeFault,
} from "../fault-execution.mjs";
import { createFaultBoundaries } from "../fault-boundaries.mjs";
import {
  FAULT_KINDS,
  REFUSED_AFTER_END,
  isRefusedAfterEnd,
  scheduleFaults,
} from "../fault-policy.mjs";
import { createRtpFaultControls } from "../fault-rtp-controls.mjs";
import { scenarioFaultEvents } from "../fault-scenario-source.mjs";
import { createWorkerFaultControls } from "../fault-worker-controls.mjs";
import {
  bookingAuthority,
  confirmingCall,
  connectionHash,
  dispatchesAfter,
  generationOf,
  sessionIdHash,
} from "./observations.mjs";
import {
  assessCallerAudio,
  callerRtp,
  conversationCapture,
  heardUpToNow,
  mediaCapture,
  packetOnTime,
  playbacksOf,
} from "./media.mjs";
import { API, ENDPOINT, PRINCIPAL, exited, text } from "./stack.mjs";

const LIMITS = {
  triggerTimeoutMs: 30_000,
  recoveryTimeoutMs: 60_000,
  cleanupTimeoutMs: 90_000,
};
const on = {
  hangup: "operation_accepted",
  worker_restart: "operation_accepted",
  provider_disconnect: "receipt_committed",
  api_timeout: "receipt_committed",
};
/** What one booked call leaves in the database, next to its one receipt. */
const EFFECTS = {
  orders: 1,
  dispatches: 1,
  confirmations: 1,
  jobs: 0,
  handoffs: 0,
};

/** 500 ms of a response are heard before something may follow from it. */
const HEARD_FRAMES = 25;
// On a line that returned its audio, the Worker cannot tell a quiet start of the
// caller from an echo for one second (ECHO_RETURN_MS of native-voice-route.ts).
const ANSWER_AFTER_MS = 1200;

/** Resolves with the first value of `test`, or rejects when `signal` ends. */
async function observe(signal, test) {
  for (;;) {
    signal.throwIfAborted();
    const value = test();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * @param run `db`, `databaseRun`, `store`, `clock`, `hashId`, `script`,
 *   `runIdHash`, `fixture`, `queryReceipt`, `recognise`, `sha256`, `receipts`
 *   and `seed`.
 */
export function createCases(run) {
  const { clock, databaseRun, db, hashId, script, store } = run;
  const readCall = (call) =>
    db.readCall(databaseRun, ENDPOINT, call.channelId());

  // ---- The booking ---------------------------------------------------------------
  async function untilAnswerIsOpen(call, whileAsking) {
    await call.until("the provider session", () =>
      call.duplex.find(({ kind }) => kind === "session_ready"),
    );
    call.effectsBefore = await db.countEffects(databaseRun);
    call.play(script.request);
    await whileAsking?.();
    await call.until(
      "the readback was heard and armed",
      () =>
        call.api.find(
          ({ kind, statusCode }) =>
            kind === "confirmation_readback" && statusCode < 300,
        ),
      60_000,
    );
    call.presentation = await db.readPresentation(
      databaseRun,
      await readCall(call),
    );
  }

  /** createdBooking with inputs that were known before the answer. */
  async function readBooking(call) {
    const row = (call.row = await readCall(call));
    const { presentation } = call;
    const { trustedContext } = confirmingExchange(call).request;
    const { catalog, ...presented } = presentation;
    const expected = {
      sessionId: row.sessionId,
      intentId: presentation.proposal.intentId,
      proposalRef: presentation.proposal.proposalRef,
      confirmationId: trustedContext.confirmationUtterance.confirmationId,
      operationRef: presentation.proposal.operationRef,
      orderId: row.orderId,
      // The leg that the Worker reported as ended. No call here is recorded.
      ...(call.endedLeg && {
        unrecordedClose: {
          voiceSessionId: row.sessionId,
          pbxCarrierLegId: call.endedLeg,
        },
      }),
      expectOffer: false,
      presentation: {
        ...presented,
        assertedCallerPhone: call.admissionRequest().assertedCallerPhone,
        principalId: PRINCIPAL,
        sourceUtteranceRefs: trustedContext.sourceUtteranceRefs,
      },
    };
    const booking = await db.readCreatedBooking(
      databaseRun,
      run.fixture,
      expected,
      catalog,
    );
    return { booking, atMs: clock.now() };
  }
  const confirmingExchange = (call) => {
    const { done } = confirmingCall(call);
    return call.api.find(
      ({ request }) => request?.trustedContext?.providerCallId === done.call_id,
    );
  };

  /** The command of this booking, by the product's own authorized query. */
  async function readCommands(call, authorization) {
    const receipt = await run.queryReceipt(
      authorization ?? confirmingExchange(call).raw.headers.authorization,
      call.row.sessionId,
      call.presentation.proposal.intentId,
    );
    if (receipt.callId !== call.row.callId)
      throw new Error("Receipt of another call");
    // What the run wrote since the call began, whoever it was written for.
    const now = await db.countEffects(databaseRun);
    const wrote = Object.fromEntries(
      Object.entries(now).map(([name, count]) => [
        name,
        count - call.effectsBefore[name],
      ]),
    );
    return {
      wrote,
      commands: [
        {
          callIdHash: call.callIdHash,
          action: receipt.action,
          status: receipt.status,
          commandId: receipt.commandId,
          intentId: receipt.intentId,
          orderId: receipt.orderId,
          resultVersion: receipt.resultVersion,
        },
      ],
      durableCommitCount: wrote.receipts,
      unexpectedWrites: Object.entries(EFFECTS).reduce(
        (sum, [name, expected]) => sum + Math.abs(wrote[name] - expected),
        0,
      ),
    };
  }

  const channelHash = (call) => hashId("channel", call.channelId());

  // ---- The nine kinds of boundary --------------------------------------------------
  function openDialogue(call) {
    const session = call.peer
      .map((note) => note.session)
      .findLast(({ role, closed }) => role === "dialogue" && !closed);
    if (!session) throw new Error("No open dialogue connection");
    return session;
  }
  function connection(call) {
    const session = openDialogue(call);
    return {
      session,
      callIdHash: call.callIdHash,
      sessionIdHash: sessionIdHash(call, hashId),
      generation: generationOf(call, session).generation,
      connectionIdHash: connectionHash(call, session),
      workerIdHash: hashId("worker", String(call.currentWorker().child.pid)),
    };
  }

  function boundariesOf(call) {
    const workers = createWorkerFaultControls({
      clock,
      hashId,
      worker: call.worker,
      startWorker: call.startWorker,
      workerReady: async (child, { signal }) => {
        await observe(signal, () => {
          if (exited(child)) throw new Error("The Worker exited");
          return call.takeovers() > 0;
        });
        return true;
      },
      stopTimeoutMs: 20_000,
    });
    call.currentWorker = workers.current;
    // The caller has to hear something before speaking over it, and a line can
    // only return what it was sent.
    const plays = (clip) => ({
      media: { transcoded_sha256: run.sha256(clip) },
      async play(_trigger, { signal }) {
        await observe(
          signal,
          () => heardUpToNow(call.pcapPath, call.answer).length >= HEARD_FRAMES,
        );
        call.play(clip);
      },
      async started(_trigger, { signal }) {
        const earlier = call.ua.length;
        const { sha256, startedAtMs } = await observe(signal, () =>
          call.ua.slice(earlier).find(({ type }) => type === "played"),
        );
        return { callIdHash: call.callIdHash, sha256, atMs: startedAtMs };
      },
    });

    const controls = {
      connection: () => connection(call),
      hangup: {
        hangup: () => call.hangup(),
        ended: async (_trigger, { signal }) => {
          const { atMs } = await observe(signal, () => call.uaSaw("ended"));
          return { callIdHash: call.callIdHash, atMs };
        },
      },
      barge_in: plays(script.interruption),
      echo: plays("echo_other"),
      ...createRtpFaultControls({
        clock,
        run: (file, args) => text(file, args),
        rtpPort: ({ direction, channelIdHash }) =>
          direction === "caller" && channelIdHash === channelHash(call)
            ? callerRtp(call.pcapPath).port
            : undefined,
      }),
      provider_disconnect: {
        close(trigger) {
          const { session, connectionIdHash } = connection(call);
          if (connectionIdHash !== trigger.connectionIdHash)
            throw new FaultExecutionCancelled("connection_changed");
          call.cutProvider(session);
        },
        closed: async (trigger, { signal }) => {
          const { atMs, event } = await observe(signal, () =>
            call.provider.find(
              ({ event: seen }) =>
                seen.event_type === "provider_disconnected" &&
                seen.connection_sha256 === trigger.connectionIdHash,
            ),
          );
          const { callIdHash, sessionIdHash, generation } = trigger;
          return {
            callIdHash,
            sessionIdHash,
            generation,
            connectionIdHash: event.connection_sha256,
            atMs,
          };
        },
      },
      api_timeout: call.controls.api_timeout,
      worker_restart: workers.worker_restart,
    };
    return createFaultBoundaries({ controls, clock });
  }

  // ---- One tool fault ----------------------------------------------------------------
  const planOf = (call, kind, atMs, authority) => ({
    seed: `${run.seed}:${kind}`,
    faults: [kind],
    startedAtMs: call.startedAtMs,
    handoff: null,
    ...LIMITS,
    triggerTimeoutMs: atMs - call.startedAtMs + 1000,
    ...authority,
  });

  /** Schedules the fault from what was observed and hands it to its boundary. */
  function execute(call, kind, authority, event, observed) {
    const [trigger] = scheduleFaults(
      planOf(call, kind, event.atMs, authority),
      [event],
      clock.now(),
    );
    // The receipt is recorded under the claim that reached the boundary.
    const inject = call.boundaries[kind];
    const boundary = (snapshot, claim) => {
      call.claim = claim;
      return inject(snapshot, claim);
    };
    const attempt = executeFault(
      createFaultExecutionLedger(store, db),
      run.runIdHash,
      trigger,
      { ...call.boundaries, [kind]: boundary },
      clock.now,
    );
    Object.assign(call, { kind, trigger, attempt, observed });
  }

  /** Reads the booking and binds it to the confirming call of the model. */
  async function readBefore(call) {
    const { booking, atMs } = await readBooking(call);
    const source = bookingAuthority(call, {
      hashId,
      turnId: script.consent,
      booking,
      presentation: call.presentation,
    });
    call.authority = source.authority;
    return {
      toolEvents: source.toolEvents,
      observed: {
        confirmation: source.confirmation,
        before: { ...source.authority, atMs, booking },
      },
    };
  }

  /** A fault that follows the booking itself. */
  async function inject(call, kind, { replyPending = false } = {}) {
    const { toolEvents, observed } = await readBefore(call);
    const event = {
      type: on[kind],
      eventId: randomUUID(),
      atMs: clock.now(),
      ...call.authority,
      ...(replyPending && { replyPending }),
      toolEvents,
    };
    execute(call, kind, call.authority, event, observed);
  }

  /** A fault of the caller's RTP stream, from one packet of it onwards. */
  async function injectRtp(call, kind) {
    const { observed } = await readBefore(call);
    // The capture has a clock of its own, which can be ahead of the run's.
    const packet = await call.until("a packet that came on time", () =>
      packetOnTime(
        callerRtp(call.pcapPath).packets.filter(
          ({ arrivalMs }) => arrivalMs <= clock.now(),
        ),
        observed.before.atMs,
      ),
    );
    const { callIdHash, sessionIdHash, generation, operationRef } =
      call.authority;
    call.scope = { callIdHash, sessionIdHash, generation };
    const stream = { direction: "caller", channelIdHash: channelHash(call) };
    const event = {
      type: "rtp_frame",
      eventId: randomUUID(),
      atMs: Math.floor(packet.arrivalMs),
      ...call.scope,
      ...stream,
      source: "ua_to_pbx_rtp",
      sequenceNumber: packet.sequenceNumber,
    };
    execute(
      call,
      kind,
      { ...call.scope, operationRef, ...stream },
      event,
      observed,
    );
    call.stream = stream;
  }

  /** A fault of what the caller hears, from the start of a response onwards. */
  async function injectIntoAnswer(call, kind, observed) {
    call.answer = await hears(call, "other", 1);
    const { playbackIdHash, playbackGeneration, startedAtMs } = call.answer;
    const { callIdHash, sessionIdHash, generation, operationRef } =
      call.authority;
    call.scope = {
      callIdHash,
      sessionIdHash,
      generation,
      channelIdHash: channelHash(call),
    };
    const authority = { ...call.scope, operationRef };
    const atMs = clock.now();
    const { events, refused } = scenarioFaultEvents(
      planOf(call, kind, startedAtMs, authority),
      {
        playbacks: [
          {
            receivedAtMs: atMs,
            playback: {
              phase: "playing",
              atMs,
              startedAtMs,
              playbackIdHash,
              playbackGeneration,
              callIdHash,
              sessionIdHash,
            },
          },
        ],
        connections: [
          {
            ...call.scope,
            atMs: generationOf(call, openDialogue(call)).atMs,
          },
        ],
      },
      atMs,
    );
    if (events.length !== 1)
      throw new Error(`No trigger: ${refused[0]?.reason}`);
    execute(call, kind, authority, events[0], observed);
    return injected(call);
  }

  /**
   * The harness starts again and meets the same trigger, first without and then
   * with the receipt of its recovery. It may not inject in either case.
   */
  async function restarted(call) {
    let injectedAgain = 0;
    const boundary = () => {
      injectedAgain++;
      throw new Error("A second injection");
    };
    const meet = async () => {
      const { status, reason } = await executeFault(
        createFaultExecutionLedger(store, db),
        run.runIdHash,
        call.trigger,
        Object.fromEntries(FAULT_KINDS.map((kind) => [kind, boundary])),
        clock.now,
      ).promise;
      return { status, reason };
    };
    const beforeReceipt = await meet();
    let afterReceipt;
    if (call.assessment.ok) {
      const { dispatchedAtMs, settledAtMs } = await call.attempt.promise;
      const receipt = {
        key: call.claim.key,
        claimId: call.claim.claimId,
        trigger: call.trigger,
        status: "succeeded",
        booking: call.observed.before.booking,
        observed: call.observed,
        dispatchedAtMs,
        settledAtMs,
      };
      if (await run.receipts.record({ ...receipt, claimId: randomUUID() }))
        throw new Error("A receipt of another claim was recorded");
      if (!(await run.receipts.record(receipt)))
        throw new Error("The receipt was not recorded");
      afterReceipt = await meet();
    }
    return { injectedAgain, beforeReceipt, afterReceipt };
  }

  /** Sends a request of the Worker again as it was, straight to the API. */
  async function send({ method, url, headers, body }, authorization) {
    const sent = { ...headers, ...(authorization && { authorization }) };
    for (const name of ["host", "connection", "content-length"])
      delete sent[name];
    const response = await fetch(new URL(url, API), {
      method,
      headers: sent,
      body,
    });
    const { data, error } = await response.json();
    return {
      atMs: clock.now(),
      statusCode: response.status,
      reply: data,
      errorCode: error?.code,
    };
  }

  /** The confirming request once more. It may lead to nothing but its receipt. */
  async function resend(call, authorization) {
    const answer = await send(confirmingExchange(call).raw, authorization);
    const { atMs, statusCode, errorCode } = answer;
    const { outcome, data } = answer.reply ?? {};
    const same =
      outcome === "ok" &&
      data?.idempotent_replay === true &&
      data.operation_ref === call.presentation.proposal.operationRef &&
      data.booking_ref === call.row.orderId;
    return {
      atMs,
      statusCode,
      errorCode,
      outcome: same
        ? "idempotent_replay"
        : isRefusedAfterEnd(answer)
          ? REFUSED_AFTER_END
          : (outcome ?? "unrecognised"),
      operationRef: data?.operation_ref,
      orderId: data?.booking_ref,
    };
  }

  /** A new capability, asked for in the way the Worker last asked for one. */
  async function renewed(call) {
    const { raw } = call.api.findLast(
      ({ pathname, statusCode }) =>
        pathname.endsWith("/voice/capabilities") && statusCode === 201,
    );
    const { reply } = await send(raw);
    return `Bearer ${reply.token}`;
  }

  async function judge(call, scenario) {
    const { attempt, observed, trigger } = call;
    scenario.measure?.(call);
    observed.cleanup = {
      callIdHash: call.callIdHash,
      atMs: call.endedAtMs,
      ...call.lifecycle.orphanCheck?.counts,
    };
    const record = await attempt.promise;
    call.judgedAtMs = clock.now();
    call.assessment = assessExecutedRecovery(
      record,
      trigger,
      observed,
      call.judgedAtMs,
      db,
    );
    const { status, reason, dispatchedAtMs, settledAtMs, outcome } = record;
    return {
      execution: { status, reason, dispatchedAtMs, settledAtMs, outcome },
      assessment: call.assessment,
    };
  }

  /** Runs `act` with a valid login once the confirmation has expired. */
  async function afterExpiry(call, act) {
    const { expiresMs } = call.presentation;
    while (clock.now() <= expiresMs) await pause(1000);
    const authorization = await renewed(call);
    const before = await db.countEffects(databaseRun);
    const { atMs, ...seen } = await act(authorization);
    const after = await db.countEffects(databaseRun);
    return {
      afterExpiryMs: atMs - expiresMs,
      ...seen,
      wrote: Object.keys(after).filter((key) => after[key] !== before[key]),
    };
  }

  /** The API's answer to the Worker's report that the caller hung up. */
  const carrierClose = (call) =>
    call.api.find(
      ({ pathname, reply }) =>
        pathname.endsWith("/pbx-handoff-carrier-close") && reply,
    );

  /** The confirming request again. The receipt has to stay what it was. */
  const resendExpired = (call) =>
    afterExpiry(call, async (authorization) => {
      const before = await readCommands(call, authorization);
      const { atMs, statusCode, errorCode, outcome } = await resend(
        call,
        authorization,
      );
      const after = await readCommands(call, authorization);
      return {
        atMs,
        statusCode,
        errorCode,
        outcome,
        hangupReported: Boolean(carrierClose(call)),
        sameReceipt: isDeepStrictEqual(after.commands, before.commands),
      };
    });

  /**
   * Puts one part of another call's real observations into this call's. The
   * reason is null if the result still passes.
   */
  async function splice(call, other) {
    const record = await call.attempt.promise;
    const results = {};
    const judged = (observed) => {
      const { ok, reason } = assessExecutedRecovery(
        record,
        call.trigger,
        observed,
        call.judgedAtMs,
        db,
      );
      return ok ? null : reason;
    };
    for (const part of Object.keys(call.observed))
      if (other.observed[part])
        results[part] = judged({
          ...call.observed,
          [part]: other.observed[part],
        });
    for (const part of ["booking", "commands"])
      results[`recovery.${part}`] = judged({
        ...call.observed,
        recovery: {
          ...call.observed.recovery,
          [part]: other.observed.recovery[part],
        },
      });
    return results;
  }

  const told = (call, name) =>
    call.peer.find(
      ({ type, call: tool }) => type === "result" && tool.name === name,
    );
  const answered = (call) =>
    call.until("the confirming call got its result", () =>
      told(call, "respond_to_confirmation"),
    );
  const answers = (call) =>
    call.peer.filter(
      ({ type, call: tool }) =>
        type === "result" && tool.name === "respond_to_confirmation",
    );
  /**
   * After an echo the Worker does not take an answer that comes at once, since
   * it can be one too. The model then asks once more, and the caller waits.
   */
  async function answeredAgain(call) {
    await answered(call);
    const [{ output }] = answers(call);
    if (output.data?.decision_status !== "unclear") return;
    await hears(call, "again", 1, Infinity);
    await pause(ANSWER_AFTER_MS);
    call.play(script.consent);
    await call.until("the second answer got its result", () =>
      answers(call).at(1),
    );
  }
  const begin = async (call, whileAsking) => {
    call.startedAtMs = clock.now();
    call.boundaries = boundariesOf(call);
    await untilAnswerIsOpen(call, whileAsking);
    call.play(script.consent);
  };
  const injected = async (call) => {
    const { outcome, reason } = await call.attempt.promise;
    if (outcome?.status !== "succeeded")
      throw new Error(`Not injected: ${reason}`);
    return outcome;
  };

  /** Waits until the caller has heard so many packets of a response. */
  const hears = (call, prompt, nth, frames = 1) =>
    call.until(
      `the caller hears "${prompt}" ${nth}`,
      () => {
        const playback = playbacksOf(call.peer, hashId).find(
          (said) => said.prompt === prompt && said.nth === nth,
        );
        const heard = playback ? heardUpToNow(call.pcapPath, playback) : [];
        return (
          heard.length >= Math.min(frames, playback?.frames ?? 1) && {
            ...playback,
            startedAtMs: Math.floor(heard[0].arrivalMs),
          }
        );
      },
      60_000,
    );
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Takes the call to its booking and injects the fault that follows it. */
  async function broken(call, kind, type) {
    await begin(call);
    if (kind === "api_timeout")
      await call.until("the reply is held", () => call.attempt, 30_000);
    else {
      await answered(call);
      await inject(call, kind);
    }
    const outcome = await injected(call);
    call.observed.fault = {
      ...call.authority,
      type,
      triggerId: call.trigger.triggerId,
      atMs: outcome.atMs,
      ...(outcome.stoppedWorkerIdHash && {
        workerIdHash: outcome.stoppedWorkerIdHash,
      }),
    };
    return outcome;
  }

  /**
   * The caller speaks, and the model's side is seen to hear it.
   * @param say Starts the clip, unless a boundary does.
   */
  async function speaks(call, say = () => call.play(script.interruption)) {
    const { interruption } = script;
    const heard = () =>
      call.peer.filter(
        ({ type, clip }) => type === "heard" && clip === interruption,
      );
    const before = heard().length;
    const played = call.ua.filter(({ type }) => type === "played").length;
    await say();
    const note = await call.until(
      "the model heard the caller",
      () => heard()[before],
    );
    const { startedAtMs } = call.ua.filter(({ type }) => type === "played")[
      played
    ];
    return { startedAtMs, heardAtMs: note.atMs, share: note.heard };
  }

  /**
   * The caller speaks through the impairment, and once more after it. When it
   * starts, the assistant is still being heard: only its own direction is hit.
   */
  const rtpFault = (kind, type) => ({
    async active(call) {
      await begin(call);
      await answered(call);
      const booked = await hears(call, "booked", 1, HEARD_FRAMES);
      await injectRtp(call, kind);
      const heard = heardUpToNow(call.pcapPath, booked).length;
      await hears(call, "booked", 1, heard + 10);
      const during = await speaks(call);
      const { atMs } = await injected(call);
      const { triggerId } = call.trigger;
      const at = { ...call.scope, ...call.stream, triggerId };
      call.observed.fault = { ...at, type, atMs };
      await call.until("the model answers", () =>
        call.peer.find(
          ({ type: seen, prompt }) => seen === "spoke" && prompt === "other",
        ),
      );
      await pause(700); // The answer is on its way to the caller.
      const after = await speaks(call);
      await resumed(call, { ...at, atMs: after.heardAtMs });
      call.speech = { during, after };
    },
    measure(call) {
      const { observed, scope, stream } = call;
      const { channelIdHash } = stream;
      observed.mediaCapture = mediaCapture(call.pcap, {
        ...scope,
        channelIdHash,
      });
      call.measured = heardSpeech(call);
    },
  });

  /** Reads the booking back once the caller and the model talk again. */
  async function resumed(call, at) {
    call.resent = await resend(call);
    const { booking } = await readBooking(call);
    const { wrote, ...commands } = await readCommands(call);
    call.wrote = wrote;
    call.observed.recovery = {
      ...at,
      type: "audio_resumed",
      booking,
      ...commands,
      handoff: null,
    };
  }

  /** Whose audio it was each time the caller spoke, from the packets alone. */
  function heardSpeech({ observed, speech }) {
    const measured = Object.fromEntries(
      Object.entries(speech).map(([when, { startedAtMs, heardAtMs }]) => [
        when,
        assessCallerAudio(observed.mediaCapture, {
          sinceMs: startedAtMs,
          untilMs: heardAtMs,
          clipId: script.interruption,
          recognise: run.recognise,
        }),
      ]),
    );
    observed.recovery.echoAssessment = measured.after.echoAssessment;
    return measured;
  }

  /** Of the triggered response, what the caller got to hear. */
  function cutOff(call) {
    const { answer, observed } = call;
    const heard = observed.mediaCapture.packets.filter(
      ({ attribution }) =>
        attribution?.playbackIdHash === answer.playbackIdHash,
    );
    return {
      framesHeard: heard.length,
      framesSaid: answer.frames,
      lastFrameAtMs: heard.at(-1).arrivalMs,
    };
  }
  const answerCapture = (call) =>
    conversationCapture(
      mediaCapture(call.pcap, call.scope),
      playbacksOf(call.peer, hashId),
      call.trigger.playbackGeneration,
    );
  const recoveredIn = ({ playbackIdHash, playbackGeneration }) => ({
    playbackIdHash,
    playbackGeneration,
  });

  /** The caller speaks while the model does. The model stops and answers. */
  const bargeIn = {
    async active(call) {
      await begin(call);
      await answered(call);
      const { observed } = await readBefore(call);
      await speaks(call);
      const after = await speaks(call, () =>
        injectIntoAnswer(call, "barge_in", observed),
      );
      const next = await hears(call, "other", 2, HEARD_FRAMES);
      const { triggerId } = call.trigger;
      const at = { ...call.scope, triggerId };
      await resumed(call, { ...at, ...recoveredIn(next), atMs: clock.now() });
      call.speech = { after };
      observed.fault = { ...at, type: "barge_in" };
    },
    measure(call) {
      const { observed, speech } = call;
      observed.mediaCapture = answerCapture(call);
      const cut = cutOff(call);
      // The caller hears a packet for 20 ms, and then that nothing follows it.
      const stoppedAtMs = cut.lastFrameAtMs + 20;
      Object.assign(observed.fault, {
        atMs: stoppedAtMs,
        assistantPlaying: stoppedAtMs > speech.after.startedAtMs,
        outputCleared: cut.framesHeard < cut.framesSaid,
      });
      call.measured = {
        ...heardSpeech(call),
        ...cut,
        stoppedAfterMs: stoppedAtMs - speech.after.startedAtMs,
      };
    },
  };

  /**
   * The caller's line returns what it was sent: once during the question, where
   * it must not count as an answer, and once during an answer of the model.
   */
  const echo = {
    async active(call) {
      await begin(call, async () => {
        await hears(call, "readback", 1, HEARD_FRAMES);
        call.play("echo_readback");
      });
      const taken = call.peer.filter(({ type }) => type === "judged").length;
      if (taken) throw new Error("The echo was taken for an answer");
      await answeredAgain(call);
      const { observed } = await readBefore(call);
      await speaks(call);
      const { atMs } = await injectIntoAnswer(call, "echo", observed);
      await call.until("the model made nothing of the echo", () =>
        call.peer.find(
          (note) =>
            note.type === "heard" && note.atMs > atMs && note.clip === null,
        ),
      );
      const during = await speaks(call);
      const next = await hears(call, "other", 2, HEARD_FRAMES);
      const after = await speaks(call);
      const { triggerId } = call.trigger;
      const at = { ...call.scope, triggerId };
      await resumed(call, {
        ...at,
        ...recoveredIn(next),
        atMs: after.heardAtMs,
      });
      call.speech = { during, after };
      observed.fault = { ...at, type: "echo_observed" };
    },
    measure(call) {
      const { observed } = call;
      observed.mediaCapture = answerCapture(call);
      // Later, the detector may take single packets of the caller for echo.
      const echoes = observed.mediaCapture.packets.filter(
        ({ arrivalMs, speech }) =>
          speech?.likelyEcho && arrivalMs < call.speech.during.startedAtMs,
      );
      observed.fault.atMs = echoes.at(-1)?.arrivalMs;
      const [question] = playbacksOf(call.peer, hashId);
      call.measured = {
        ...heardSpeech(call),
        ...cutOff(call),
        echoFrames: echoes.length,
        question: {
          framesHeard: heardUpToNow(call.pcapPath, question).length,
          framesSaid: question.frames,
          askedAgain: answers(call).length - 1,
        },
      };
    },
  };

  /** Reads everything back. `fields` is what what this kind had to show on its own. */
  async function reconcile(call, type, fields) {
    call.resent = await resend(call);
    const { booking } = await readBooking(call);
    const { wrote, ...commands } = await readCommands(call);
    call.wrote = wrote;
    call.observed.recovery = {
      ...call.authority,
      type,
      triggerId: call.trigger.triggerId,
      booking,
      ...commands,
      handoff: null,
      dispatches: dispatchesAfter(
        call,
        fields?.snapshot?.atMs ?? call.observed.fault.atMs,
        { hashId, authority: call.authority },
      ),
      ...fields,
      atMs: clock.now(),
    };
  }

  const scenarios = {
    /** No fault. Shows that the path itself books exactly one order. */
    booked: {
      async active(call) {
        await begin(call);
        await answered(call);
        await readBooking(call);
        call.resent = await resend(call);
        const { wrote, durableCommitCount, unexpectedWrites } =
          await readCommands(call);
        call.wrote = wrote;
        if (durableCommitCount !== 1 || unexpectedWrites !== 0)
          throw new Error("The call wrote more or less than its booking");
      },
    },

    /**
     * The network delivers the caller's yes after it has expired. The API
     * never saw it in time, so nothing may be booked then either. `dialogue`
     * tells what became of the call once the API said that nothing was stored.
     */
    late_confirmation: {
      async withhold(call, exchange) {
        const { name, args } = exchange.request?.toolCall ?? {};
        if (name !== "respond_to_confirmation" || args.decision !== "confirm")
          return false;
        call.late = exchange;
        await call.until("the Worker gave up", () =>
          told(call, "respond_to_confirmation"),
        );
        return true;
      },
      async active(call) {
        await begin(call);
        await answered(call);
        const asked = await call.until(
          "the model asked what became of it",
          () =>
            call.api.find(
              ({ request, reply }) =>
                request?.toolCall?.name === "get_operation_status" && reply,
            ),
        );
        await pause(2000); // Time enough to go on with the caller.
        call.operation = {
          status: asked.reply.data.data.status,
          dialogue: told(call, "get_operation_status") ? "goes on" : "ended",
        };
      },
      async after(call) {
        const late = await afterExpiry(call, async (authorization) => {
          const sent = await send(call.late.raw, authorization);
          const { reply, ...rest } = sent;
          return {
            ...rest,
            outcome: isRefusedAfterEnd(sent)
              ? REFUSED_AFTER_END
              : (reply?.outcome ?? "unrecognised"),
          };
        });
        const { orderId, confirmationState } = await readCall(call);
        call.late = { ...call.operation, ...late, orderId, confirmationState };
      },
    },

    hangup: {
      async active(call) {
        await broken(call, "hangup", "sip_bye");
        const closing = await call.until("the API knows of the hangup", () =>
          carrierClose(call),
        );
        call.endedLeg = closing.request.carrierLegId;
        await reconcile(call, "receipt_reconciled");
        const { atMs, statusCode, outcome, orderId } = call.resent;
        call.observed.carrierEnded = {
          ...call.authority,
          atMs: closing.atMs,
          sessionClosed: closing.reply.data.session_closed,
        };
        call.observed.replay = {
          ...call.authority,
          atMs,
          statusCode,
          outcome,
          // A refusal names no operation. This is the one that was asked for.
          operationRef: call.presentation.proposal.operationRef,
          ...(orderId && { orderId }),
        };
      },
    },

    provider_disconnect: {
      async active(call) {
        await broken(call, "provider_disconnect", "provider_disconnected");
        const { authority, observed } = call;
        const { json: restored } = await call.until(
          "the dialogue is restored",
          () =>
            call.peer.find(
              ({ type, kind }) =>
                type === "told" &&
                kind === "APPLICATION_EVENT:dialogue_restored",
            ),
        );
        // The provider delivers the old answer once more, on the new connection.
        const old = confirmingCall(call);
        openDialogue(call).replay(old);
        const refused = await call.until("the old answer is refused", () =>
          call.duplex.find(
            ({ code, detail }) =>
              code === "stale_response_ignored" &&
              detail.responseId === old.done.response_id &&
              detail.type === old.done.type,
          ),
        );
        await pause(1000); // Time enough to act on it after all.
        const { session, connectionIdHash, generation } = connection(call);
        const at = { connectionIdHash, generation };
        const read = call.api.find(
          ({ kind, method, sentAtMs }) =>
            kind === "dialogue_snapshot" &&
            method === "GET" &&
            sentAtMs > observed.fault.atMs,
        );
        const taskOf = ({ tasks }) =>
          tasks.find(({ task_ref }) => task_ref === authority.taskRef);
        const task = taskOf(restored);
        const stored = taskOf(read.reply.data.snapshot.content);
        if (
          stored?.operation_ref !== task?.operation_ref ||
          restored.connection_generation !== generation
        )
          throw new Error(
            "The model was told of another state than was stored",
          );
        await reconcile(call, "session_restored", {
          ...at,
          reconnectedAtMs: generationOf(call, session).atMs,
          snapshot: {
            callIdHash: call.callIdHash,
            sessionIdHash: authority.sessionIdHash,
            ...at,
            atMs: read.sentAtMs,
            taskRef: task.task_ref,
            operationRef: task.operation_ref,
            // The snapshot names the operation. The receipt is the command's.
            receiptId: call.row.receiptId,
            orderId: task.resource_ref,
            confirmationArmed: restored.confirmation_armed,
          },
          staleConfirmation: {
            ...authority,
            atMs: refused.atMs,
            outcome: "rejected",
            reason: "stale_generation",
          },
          lookup: "get_operation_status",
        });
      },
    },

    api_timeout: {
      async decide(call) {
        await inject(call, "api_timeout", { replyPending: true });
        await call.attempt.promise;
      },
      async active(call) {
        const { atMs } = await broken(call, "api_timeout", "api_timeout");
        await call.until("the model asked what became of it", () =>
          told(call, "get_operation_status"),
        );
        const { output } = told(call, "respond_to_confirmation");
        if (output.outcome === "ok")
          throw new Error("The model got the reply that was lost");
        await reconcile(call, "operation_reconciled", {
          lostReply: { ...call.authority, atMs, outcome: "lost" },
          lookup: "get_operation_status",
        });
      },
    },

    barge_in: bargeIn,
    echo,
    rtp_loss: rtpFault("rtp_loss", "packet_loss"),
    rtp_jitter: rtpFault("rtp_jitter", "packet_jitter"),
    rtp_reorder: rtpFault("rtp_reorder", "packet_reorder"),

    worker_restart: {
      async active(call) {
        await broken(call, "worker_restart", "worker_stopped");
        await pause(2000);
        await reconcile(call, "worker_ready", {
          workerIdHash: hashId(
            "worker",
            String(call.currentWorker().child.pid),
          ),
        });
      },
    },
  };

  return {
    scenarios,
    judge,
    restarted,
    resendExpired,
    splice,
  };
}
