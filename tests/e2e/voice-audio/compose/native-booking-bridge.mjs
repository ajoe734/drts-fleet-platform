// Offline VA-B01. One observer owns both sockets. C04 owns the booking.
import { createRequire } from "node:module";
import { isDeepStrictEqual as same } from "node:util";
import { digestBytes } from "../evidence/format.mjs";
import { createNativeBookingObserver } from "../provider/native-booking-observer.mjs";
import { bookingReadback } from "./drive-call.mjs";
import { createNativeProviderStageFactory } from "./native-readonly.mjs";

const proofs = new WeakMap();
const blocked = Object.freeze({
  status: "blocked",
  reason: "live_not_authorized",
});
function need(ok, code) {
  if (!ok) throw Object.assign(Error(code), { code });
}
function checkSlot(row, original) {
  // Work and job may progress. Order and presentation may not.
  for (const k of [
    "voice_session_id",
    "call_id",
    "confirmation_id",
    "proposal_ref",
    "effect",
    "route_matches",
    "timing",
    "proposal_id",
    "intent_id",
    "operation_ref",
    "readback_playback_id",
    "playback_generation",
    "armed_after_playback_seq",
    "input_epoch",
    "order_id",
    "decision",
    "state",
    "receipt_status",
  ])
    need(row?.[k] === original[k], "changed_booking");
}

// Only an actual observer run can issue a one-use proof. It is private to
// that stage and the collector passed to the original bookingReadback.
export function consumeNativeProof(proof, tools, pinned, answer, slot) {
  const evidence = proofs.get(proof);
  proofs.delete(proof);
  need(evidence && evidence.tools === tools, "unverified_native_observer");
  const { row, callId, events, expected } = evidence;
  need(
    same(expected, answer) &&
      answer.orderId === row.order_id &&
      pinned.recording.protocolId === callId &&
      pinned.presentation.callId === row.call_id &&
      same(events, tools.events) &&
      !tools.failures.length,
    "unbound_native_booking",
  );
  checkSlot(slot, row);
}

function join(summary, tools, results, exchanges, session, candidate) {
  const mainConn = summary.connections.find((x) => x.role === "main")?.sha256;
  const judgeConn = summary.connections.find((x) => x.role === "judge")?.sha256;
  need(
    summary.candidateSha === candidate &&
      summary.voiceSessionSha256 === digestBytes(session) &&
      summary.liveAuthorized === false &&
      summary.livePasses === 0 &&
      summary.connections.length === 2 &&
      Boolean(mainConn) &&
      Boolean(judgeConn) &&
      mainConn !== judgeConn &&
      summary.calls.length >= 4 &&
      summary.calls.length * 2 === tools.events.length &&
      results.length === summary.calls.length &&
      !tools.failures.length,
    "unbound_native_tools",
  );
  const calls = exchanges.filter((x) => x.kind === "tool_execution");
  need(
    calls.length >= 4 && calls.length <= summary.calls.length,
    "unbound_api",
  );
  let apiIndex = 0;
  for (const [i, c] of summary.calls.entries()) {
    const role = i === summary.calls.length - 1 ? "judge" : "main";
    const conn = role === "main" ? mainConn : judgeConn;
    const call = tools.events[i * 2],
      output = results[i];
    need(
      c.role === role &&
        c.connection === conn &&
        c.connection === call.sessionIdHash &&
        c.call === call.toolCallIdHash &&
        c.connection === output.connection_sha256 &&
        c.call === output.call_id_sha256 &&
        c.output === output.output_sha256,
      "unbound_native_tools",
    );
    // PR #5008 worker-local N1-N2 timing clarification emits needs_input
    // without calling the API; judgeNativeBooking already verified its exact
    // wire payload and absence of any API exchange/execution.
    if (c.outcome === "needs_input") {
      need(
        role === "main" &&
          call.toolName === "prepare_booking" &&
          i < summary.calls.length - 3,
        "unbound_native_tools",
      );
      continue;
    }
    const apiCall = calls[apiIndex++];
    need(
      c.outcome === "ok" &&
        apiCall?.name === call.toolName &&
        apiCall.data?.outcome === "ok",
      "unbound_native_tools",
    );
    if (role === "main") {
      const id = apiCall.context?.providerCallId;
      need(
        typeof id === "string" &&
          /^\d+:.+$/u.test(id) &&
          digestBytes(id.slice(id.indexOf(":") + 1)) === c.call,
        "unbound_native_tools",
      );
    } else {
      need(call.toolName === "respond_to_confirmation", "unbound_native_tools");
    }
  }
  need(
    apiIndex === calls.length &&
      calls.filter((x) => x.name === "prepare_booking").length === 1,
    "unbound_api",
  );
}

// The transport and API sources are in-process fixtures. No authorization,
// live socket, dispatch command or smoke credit can be obtained here.
export function createOfflineNativeBookingStage({
  projection,
  transport,
  buildInstructions,
  observeResources,
  openDialog,
}) {
  return createNativeProviderStageFactory({
    observeResources,
    async open({ runId, candidateSha, approvedScope, ctx }) {
      const approved = structuredClone(approvedScope);
      const dependencies = ["api_db", "asterisk", "worker"].map((k) => [
        k,
        ctx.resources.get(k),
      ]);
      need(
        approved.provider === "gemini_live" &&
          approved.caseId === "VA-B01" &&
          approved.candidateSha === candidateSha &&
          approved.liveAuthorized === false &&
          /^[0-9a-f]{40}$/u.test(candidateSha) &&
          !!runId,
        "invalid_offline_scope",
      );
      const { native } = ctx.resources.get("worker");
      const { database, dbRunId } = ctx.resources.get("api_db");
      need(
        native?.offline === true &&
          native.runId === runId &&
          native.candidateSha === candidateSha,
        "foreign_worker",
      );
      const { createNativeToolEvidenceCollector } = createRequire(
        import.meta.url,
      )("../provider/native-tool-events.ts");
      const tools = createNativeToolEvidenceCollector(),
        results = [],
        sessions = [];
      const observer = createNativeBookingObserver({
        projection,
        transport,
        signal: ctx.signal,
        timeoutMs: 30000,
      });
      let answer,
        snapshot,
        unsubscribe,
        scope,
        readback,
        pin,
        ack,
        capture,
        receipt,
        closing,
        phase = "open";
      const close = () => {
        phase = "closed";
        return (closing ??= Promise.resolve().then(async () => {
          try {
            observer.dispose();
            unsubscribe?.();
          } finally {
            await capture?.close();
          }
        }));
      };
      function check(signal, expected) {
        signal?.throwIfAborted();
        need(phase === expected, "booking_stage_order");
        ctx.signal?.throwIfAborted();
        need(
          dependencies.every(
            ([id, resource]) => ctx.resources.get(id) === resource,
          ) &&
            ctx.resources.get("worker")?.native === native &&
            native.offline === true &&
            native.runId === runId &&
            native.candidateSha === candidateSha &&
            ctx.resources.get("api_db").database === database &&
            ctx.resources.get("api_db").dbRunId === dbRunId &&
            (!scope ||
              (scope.run.database === database &&
                scope.run.runId === dbRunId)) &&
            same(approved, approvedScope),
          "changed_scope",
        );
      }
      async function present({
        run,
        fixture,
        store,
        channel,
        armed,
        recording,
        callId,
        ack: observedAck,
      }) {
        check(ctx.signal, "open");
        phase = "presenting";
        need(
          typeof callId === "string" &&
            !!callId.trim() &&
            sessions.length === 1 &&
            sessions[0].instructions_kind === "main_dialogue",
          "missing_main",
        );
        need(
          database &&
            run.database === database &&
            dbRunId &&
            run.runId === dbRunId,
          "foreign_database",
        );
        scope = { run, fixture, store, channel };
        ack = structuredClone(observedAck);
        pin = {
          runId,
          candidateSha,
          callId,
          session: armed.session,
          confirmation: armed.confirmation,
          sequence: armed.sequence,
          generation: armed.generation,
        };
        readback = bookingReadback(run, fixture, store, tools);
        const p = await readback.beforeAnswer(channel, armed, recording);
        check(ctx.signal, "presenting");
        need(
          sessions.length === 1 && same(ack, observedAck),
          "changed_presentation",
        );
        pin.dbCallId = p.callId;
        phase = "presented";
        return p;
      }
      try {
        unsubscribe = transport.subscribeNativeProviderObservation(
          (e) => {
            tools.observe(e, () => Math.floor(performance.now()));
            if (e.event_type === "tool_result_sent") results.push({ ...e });
          },
          (s) => sessions.push({ ...s }),
        );
        capture = await openDialog({
          wrap: observer.wrapTransportFactory,
          beforeAnswer: present,
        });
        check(ctx.signal, "presented");
        need(
          typeof capture?.close === "function" &&
            same(capture.identity(), pin) &&
            sessions.length === 2 &&
            sessions[0].baseline_instructions_sha256 ===
              approved.promptSha256 &&
            sessions[0].tool_schema_sha256 === approved.toolSchemaSha256,
          "unbound_dialog",
        );
        answer = structuredClone(capture.answer);
        snapshot = structuredClone(tools.events);
      } catch (e) {
        await close();
        throw e;
      }
      const { run, fixture, store, channel } = scope;
      const read = () =>
        store.readSlot(run, fixture, channel, pin.confirmation);
      let row, api, playback;
      async function stable(signal, expected, offer) {
        check(signal, expected);
        const current = structuredClone(await read());
        checkSlot(current, row);
        if (offer)
          need(
            current.work_status === "completed" &&
              current.job_id &&
              digestBytes(current.job_id) === offer.job_sha256,
            "changed_booking",
          );
        const latest = await capture.observeApi();
        need(
          same(api, latest) &&
            same(playback, await capture.observeReadback()) &&
            same(pin, capture.identity()) &&
            same(answer, capture.answer) &&
            !tools.failures.length &&
            same(snapshot, tools.events) &&
            sessions.length === 2,
          "changed_evidence",
        );
        check(signal, expected);
      }
      return Object.freeze({
        runId,
        candidateSha,
        close,
        contentDigests: () => ({
          promptSha256: sessions[0].baseline_instructions_sha256,
          toolSchemaSha256: sessions[0].tool_schema_sha256,
        }),
        diagnose: async () => {
          throw Error("live_not_authorized");
        },
        diagnostic: () => Object.freeze({ phase, liveAuthorized: false }),
        async book(signal) {
          check(signal, "presented");
          phase = "booking";
          need(
            same(pin, capture.identity()) &&
              same(answer, capture.answer) &&
              answer?.decision === "confirm",
            "unbound_dialog",
          );
          const summary = await observer.judge({
            approved,
            buildInstructions,
            voiceSessionId: pin.session,
            async observeReadback() {
              playback = structuredClone(await capture.observeReadback());
              return structuredClone(playback);
            },
            async observeApi() {
              api = structuredClone(await capture.observeApi());
              return structuredClone(api);
            },
            async observeSlot() {
              row = structuredClone(await read());
              return structuredClone(row);
            },
          });
          check(signal, "booking");
          need(
            row.call_id === pin.dbCallId &&
              row.order_id === answer.orderId &&
              same(ack, playback.armed.ack) &&
              playback.armed.sequence === pin.sequence &&
              playback.armed.generation === pin.generation &&
              playback.armed.confirmation === pin.confirmation &&
              playback.judgment.decision === "confirm",
            "unbound_playback",
          );
          for (const k of [
            "callerLegId",
            "confirmationId",
            "requestId",
            "providerCallId",
            "providerResponseId",
            "providerItemId",
            "sourceUtteranceRef",
            "playbackGeneration",
            "startedAfterPlaybackSeq",
            "echoFiltered",
          ])
            need(
              playback.judgment[k] === answer.utterance?.[k],
              "unbound_utterance",
            );
          const ledger = api.exchanges.filter(
            (e) =>
              e.kind === "tool_execution" || e.kind === "confirmation_readback",
          );
          need(
            ledger.at(-3)?.name === "present_confirmation" &&
              same(ledger.at(-2), ack) &&
              ledger.at(-1)?.name === "respond_to_confirmation",
            "unbound_ack",
          );
          need(
            ledger.at(-1).context.inputEpoch === answer.inputEpoch &&
              row.input_epoch === answer.inputEpoch,
            "unbound_epoch",
          );
          join(
            summary,
            tools,
            results,
            api.exchanges,
            pin.session,
            candidateSha,
          );
          const proof = {};
          proofs.set(proof, {
            tools,
            row,
            events: snapshot,
            expected: structuredClone(answer),
            callId: pin.callId,
          });
          const result = await readback.booking(answer, proof);
          check(signal, "booking");
          need(result.status === "passed", "missing_booking");
          await stable(signal, "booking");
          const trace = {};
          const closed = await readback.afterHangup(signal, trace);
          await stable(signal, "booking");
          need(
            closed.status === "passed" &&
              [
                trace.command,
                trace.work,
                trace.closure,
                trace.recordingRefSha256,
              ].every((s) => /^[a-f0-9]{64}$/u.test(s)),
            "missing_recording",
          );
          receipt = trace;
          phase = "recording_verified";
          return blocked;
        },
        async dispatch(signal) {
          check(signal, "recording_verified");
          phase = "dispatching";
          await stable(signal, "dispatching");
          const trace = {};
          const result = await readback.dispatch(signal, undefined, trace);
          await stable(signal, "dispatching", trace.offer);
          need(
            result.status === "passed" &&
              trace.offer?.order_sha256 === digestBytes(row.order_id) &&
              trace.offer.receipt_sha256 === receipt.command &&
              trace.offer.work_sha256 === receipt.work &&
              trace.closure === receipt.closure &&
              trace.recordingRefSha256 === receipt.recordingRefSha256,
            "changed_receipt",
          );
          phase = "dispatch_verified";
          return blocked;
        },
      });
    },
  });
}
