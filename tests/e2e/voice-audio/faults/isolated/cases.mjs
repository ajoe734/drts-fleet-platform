// The faults of one run. Each case is one call: it books for real, schedules one
// fault from what was observed, injects it at a real boundary and reads the same
// booking back. Judging is done by fault-policy.mjs, from these observations.

import { randomUUID } from "node:crypto";
import {
  FaultExecutionCancelled,
  assessExecutedRecovery,
  createFaultExecutionLedger,
  executeFault,
} from "../fault-execution.mjs";
import { createFaultBoundaries } from "../fault-boundaries.mjs";
import { FAULT_KINDS, scheduleFaults } from "../fault-policy.mjs";
import { createRtpFaultControls } from "../fault-rtp-controls.mjs";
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
  mediaCapture,
  packetOnTime,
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
const notUsed = (name) => () => {
  throw new FaultExecutionCancelled(`${name}_not_in_this_case`);
};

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
 *   `runIdHash`, `readback`, `queryReceipt` and `seed`.
 */
export function createCases(run) {
  const { clock, databaseRun, db, hashId, readback, script, store } = run;
  const readCall = (call) =>
    db.readCall(databaseRun, ENDPOINT, call.channelId());

  // ---- The booking ---------------------------------------------------------------
  async function untilAnswerIsOpen(call) {
    await call.until("the provider session", () =>
      call.duplex.find(({ kind }) => kind === "session_ready"),
    );
    call.effectsBefore = await db.countEffects(databaseRun);
    call.play(script.request);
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
    const booking = await readback.createdBooking({
      sessionId: row.sessionId,
      intentId: presentation.proposal.intentId,
      proposalRef: presentation.proposal.proposalRef,
      confirmationId: trustedContext.confirmationUtterance.confirmationId,
      operationRef: presentation.proposal.operationRef,
      orderId: row.orderId,
      expectOffer: false,
      presentation: {
        ...presentation,
        assertedCallerPhone: call.admissionRequest().assertedCallerPhone,
        principalId: PRINCIPAL,
        sourceUtteranceRefs: trustedContext.sourceUtteranceRefs,
      },
    });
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
    const unused = (names) =>
      Object.fromEntries(names.map((name) => [name, notUsed(name)]));
    const media = { transcoded_sha256: run.interruptionSha256 };
    const controls = {
      connection: () => connection(call),
      hangup: {
        hangup: () => call.hangup(),
        ended: async (_trigger, { signal }) => {
          const { atMs } = await observe(signal, () => call.uaSaw("ended"));
          return { callIdHash: call.callIdHash, atMs };
        },
      },
      barge_in: { media, ...unused(["play", "started"]) },
      echo: { media, ...unused(["play", "started"]) },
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
  /** Schedules the fault from what was observed and hands it to its boundary. */
  function execute(call, kind, plan, event, observed) {
    const [trigger] = scheduleFaults(
      {
        seed: `${run.seed}:${kind}`,
        faults: [kind],
        startedAtMs: call.startedAtMs,
        handoff: null,
        ...LIMITS,
        triggerTimeoutMs: event.atMs - call.startedAtMs + 1000,
        ...plan,
      },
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
    const packet = await call.until("a packet that came on time", () =>
      packetOnTime(callerRtp(call.pcapPath).packets, observed.before.atMs),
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
    const { data } = await response.json();
    return { atMs: clock.now(), statusCode: response.status, reply: data };
  }

  /** The confirming request once more. It may lead to nothing but its receipt. */
  async function resend(call, authorization) {
    const { atMs, statusCode, reply } = await send(
      confirmingExchange(call).raw,
      authorization,
    );
    const { outcome, data } = reply ?? {};
    const same =
      outcome === "ok" &&
      data.idempotent_replay === true &&
      data.operation_ref === call.presentation.proposal.operationRef &&
      data.booking_ref === call.row.orderId;
    return {
      atMs,
      statusCode,
      outcome: same ? "idempotent_replay" : (outcome ?? "refused"),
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

  /** The same answer after its confirmation has expired, with a valid login. */
  async function resendExpired(call) {
    while (clock.now() <= call.presentation.expiresMs) await pause(1000);
    const authorization = await renewed(call);
    const { atMs, statusCode, outcome } = await resend(call, authorization);
    const { durableCommitCount } = await readCommands(call, authorization);
    return {
      afterExpiryMs: atMs - call.presentation.expiresMs,
      statusCode,
      outcome,
      durableCommitCount,
    };
  }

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
  const begin = async (call) => {
    call.startedAtMs = clock.now();
    call.boundaries = boundariesOf(call);
    await untilAnswerIsOpen(call);
    call.play(script.consent);
  };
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
    const { outcome, reason } = await call.attempt.promise;
    if (outcome?.status !== "succeeded")
      throw new Error(`Not injected: ${reason}`);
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

  /** The caller speaks, and the model's side is seen to hear it. */
  async function speaks(call) {
    const { interruption } = script;
    const heard = () =>
      call.peer.filter(
        ({ type, clip }) => type === "heard" && clip === interruption,
      );
    const before = heard().length;
    const played = call.ua.filter(({ type }) => type === "played").length;
    call.play(interruption);
    const note = await call.until(
      "the model heard the caller",
      () => heard()[before],
    );
    const { startedAtMs } = call.ua.filter(({ type }) => type === "played")[
      played
    ];
    return { startedAtMs, heardAtMs: note.atMs, share: note.heard };
  }

  /** The caller speaks through the impairment, and once more after it. */
  const rtpFault = (kind, type) => ({
    async active(call) {
      await begin(call);
      await answered(call);
      await call.until("the assistant is heard", () =>
        call.ua.findLast(({ type: seen }) => seen === "speech_started"),
      );
      await injectRtp(call, kind);
      const during = await speaks(call);
      const { outcome, reason } = await call.attempt.promise;
      if (outcome?.status !== "succeeded")
        throw new Error(`Not injected: ${reason}`);
      const at = {
        ...call.scope,
        ...call.stream,
        triggerId: call.trigger.triggerId,
      };
      call.observed.fault = { ...at, type, atMs: outcome.atMs };
      await call.until("the model answers", () =>
        call.peer.find(
          ({ type: seen, prompt }) => seen === "spoke" && prompt === "other",
        ),
      );
      await pause(700); // The answer is on its way to the caller.
      const after = await speaks(call);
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
        atMs: after.heardAtMs,
      };
      call.speech = { during, after };
    },
    measure(call) {
      const { observed, scope, speech, stream } = call;
      observed.mediaCapture = mediaCapture(call.pcap, {
        ...scope,
        channelIdHash: stream.channelIdHash,
      });
      const audio = (sinceMs, untilMs) =>
        assessCallerAudio(observed.mediaCapture, {
          sinceMs,
          untilMs,
          clipId: script.interruption,
          recognise: run.recognise,
        });
      const { echoAssessment, ...resumed } = audio(
        speech.after.startedAtMs,
        speech.after.heardAtMs,
      );
      Object.assign(observed.recovery, { echoAssessment });
      call.measured = {
        during: audio(speech.during.startedAtMs, speech.during.heardAtMs),
        resumed: { ...resumed, echoAssessment },
      };
    },
  });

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
     * never saw it in time, so nothing may be booked then either.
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
        await call.until("the model asked what became of it", () =>
          told(call, "get_operation_status"),
        );
      },
      async after(call) {
        const { expiresMs } = call.presentation;
        while (clock.now() <= expiresMs) await pause(1000);
        const authorization = await renewed(call);
        const before = await db.countEffects(databaseRun);
        const { atMs, statusCode, reply } = await send(
          call.late.raw,
          authorization,
        );
        const after = await db.countEffects(databaseRun);
        const row = await readCall(call);
        call.late = {
          afterExpiryMs: atMs - expiresMs,
          statusCode,
          outcome: reply?.outcome,
          errorCode: reply?.error?.code,
          wrote: Object.keys(after).filter((key) => after[key] !== before[key]),
          orderId: row.orderId,
          confirmationState: row.confirmationState,
        };
      },
    },

    hangup: {
      async active(call) {
        await broken(call, "hangup", "sip_bye");
        const closing = await call.until("the API knows of the hangup", () =>
          call.api.find(
            ({ pathname, reply }) =>
              pathname.endsWith("/pbx-handoff-carrier-close") && reply,
          ),
        );
        await reconcile(call, "receipt_reconciled");
        const { atMs, outcome, operationRef, orderId } = call.resent;
        call.observed.carrierEnded = {
          ...call.authority,
          atMs: closing.atMs,
          sessionClosed: closing.reply.data.session_closed,
        };
        call.observed.replay = {
          ...call.authority,
          atMs,
          outcome,
          operationRef,
          orderId,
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
