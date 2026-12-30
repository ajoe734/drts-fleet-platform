// Loopback only. The worker must issue every tool request and supply the
// evidence for both confirmations. Neither fake has access to the caller clock.
import { randomUUID } from "node:crypto";
import { computeUlawRms } from "../voice-d2-live-provider/synthetic-audio.mjs";

export function executeBookingTool(
  session,
  orders,
  { toolCall, trustedContext },
) {
  const { name, args } = toolCall;
  const result = (data, outcome = "ok", error_code) => ({
    tool: name,
    outcome,
    data,
    error_code,
    correlation_ref: trustedContext.executionRef,
  });
  const proposal = session.proposal;
  switch (name) {
    case "resolve_location": {
      const location = {
        field: args.field,
        location_task_ref: "geo_" + args.field,
      };
      return args.mode === "search"
        ? result(
            {
              ...location,
              resolution_version: 1,
              candidates: [{ candidate_ref: "candidate_" + args.field }],
            },
            "needs_input",
          )
        : result({
            ...location,
            resolution_version: 2,
            location_ref: "loc_" + args.field,
          });
    }
    case "prepare_booking":
    case "prepare_booking_cancellation": {
      const cancel = name === "prepare_booking_cancellation";
      const target =
        cancel &&
        orders.find(
          (o) => o.order_id === args.booking_ref && o.status === "active",
        );
      if (cancel && !target)
        return result({}, "rejected", "RESOURCE_NOT_ACCESSIBLE");
      const refs = {
        proposal_ref: randomUUID(),
        operation_ref: randomUUID(),
        task_ref: randomUUID(),
        effect: cancel ? "cancel_booking" : "create_booking",
      };
      session.proposal = { refs, target };
      return result(refs);
    }
    case "present_confirmation": {
      if (proposal?.refs.proposal_ref !== args.proposal_ref)
        return result({}, "rejected", "PROPOSAL_EXPIRED");
      proposal.id = randomUUID();
      delete proposal.armed;
      return result({
        ...proposal.refs,
        confirmation_id: proposal.id,
        authoritative_readback: proposal.target
          ? "測試取消確認"
          : "測試叫車確認",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    case "respond_to_confirmation": {
      const evidence = trustedContext.confirmationUtterance;
      if (!proposal?.armed || proposal.refs.proposal_ref !== args.proposal_ref)
        return result({}, "rejected", "CONFIRMATION_NOT_ARMED");
      if (
        args.decision !== "confirm" ||
        !evidence?.echoFiltered ||
        evidence.callerLegId !== session.voiceSessionId ||
        evidence.confirmationId !== proposal.id ||
        evidence.startedAfterPlaybackSeq !== proposal.armed.playbackSequence ||
        evidence.playbackGeneration !== proposal.armed.playbackGeneration ||
        !trustedContext.sourceUtteranceRefs.includes(
          evidence.sourceUtteranceRef,
        )
      )
        return result({}, "rejected", "CONFIRMATION_SOURCE_AMBIGUOUS");
      const order = proposal.target || {
        order_id: randomUUID(),
        status: "active",
      };
      if (proposal.target) order.status = "cancelled";
      else orders.push(order);
      delete session.proposal;
      return result({
        ...proposal.refs,
        booking_ref: order.order_id,
        receipt_status: "succeeded",
      });
    }
    default:
      return result({}, "unavailable", "CAPABILITY_UNAVAILABLE");
  }
}

const stops = ["pickup", "dropoff"];
const utterance = "我確認";
const usage = { total_tokens: 60, input_tokens: 45, output_tokens: 15 };

// Realtime uses PCMU. Live sends PCM16 at 16 kHz and receives 24 kHz.
export function bookingProtocol({
  provider,
  send,
  reply,
  stats,
  hypothetical,
}) {
  const openai = provider === "openai_realtime";
  stats.timingClarifications ??= 0;
  stats.protocolEvents ??= [];
  const locations = {};
  let bookingRef;
  let proposalRef;
  let waitingForAnswer = false;
  let awaitingTimingAnswer = false;
  let mainDialogueTranscription = openai;
  let isolated = false;
  let heardAudio = false;
  let speaking = false;
  let quiet = 0;
  let next;
  function sendReply(calls = [], metadata) {
    if (!isolated && calls.length === 0)
      stats.protocolEvents.push("model_audio");
    reply(calls, metadata);
  }
  function prepareBookingCall() {
    return [
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: locations.pickup.location_ref,
          dropoff_location_ref: locations.dropoff.location_ref,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
    ];
  }
  function respond() {
    const action = next;
    next = undefined;
    if (action) sendReply(action);
  }
  function result({ tool, data, outcome }) {
    if (tool === "resolve_location") {
      stats.protocolEvents.push(`resolve_location:${outcome}`);
      locations[data.field] = data;
      if (stops.every((f) => locations[f]?.location_ref)) {
        next = prepareBookingCall();
      } else if (stops.every((f) => locations[f]?.candidates)) {
        // S4 has one unambiguous route and no caller selection turn. Default
        // no-transcript Gemini also selects on Turn 1 so N1 asks on Turn 1 and
        // the real Turn 2 caller utterance unlocks the retry.
        next =
          hypothetical || (!openai && !mainDialogueTranscription)
            ? locationCalls()
            : [];
      }
    } else if (
      tool === "prepare_booking" ||
      tool === "prepare_booking_cancellation"
    ) {
      if (
        tool === "prepare_booking" &&
        outcome === "needs_input" &&
        data?.reason === "timing_mode_mismatch"
      ) {
        if (data?.proposal_ref !== undefined) {
          throw new Error("timing_mode_mismatch must not include proposal_ref");
        }
        stats.timingClarifications++;
        stats.protocolEvents.push("prepare_booking:timing_mode_mismatch");
        awaitingTimingAnswer = true;
        next = [];
      } else if (
        outcome === "ok" &&
        typeof data?.proposal_ref === "string" &&
        data.proposal_ref.length > 0
      ) {
        proposalRef = data.proposal_ref;
        stats.protocolEvents.push(`${tool}:ok`);
        next = [
          { name: "present_confirmation", args: { proposal_ref: proposalRef } },
        ];
      } else {
        stats.protocolEvents.push(`${tool}:${outcome ?? "error"}`);
        next = [];
      }
    } else if (tool === "present_confirmation") {
      stats.protocolEvents.push(`${tool}:${outcome ?? "error"}`);
    } else if (tool === "respond_to_confirmation") {
      stats.protocolEvents.push(
        `${isolated ? "isolated_" : ""}respond_to_confirmation:${outcome ?? "error"}`,
      );
      if (outcome === "ok") bookingRef = data.booking_ref;
      waitingForAnswer = false;
      next = [];
    }
    if (!openai && !isolated) respond();
  }
  function callerTurn() {
    stats.callerTurns++;
    stats.protocolEvents.push("caller_turn");
    if (waitingForAnswer) return; // Only the worker can initiate an isolated decision.
    if (awaitingTimingAnswer) {
      awaitingTimingAnswer = false;
      return sendReply(prepareBookingCall());
    }
    if (bookingRef && hypothetical) return sendReply();
    if (bookingRef)
      return sendReply([
        {
          name: "prepare_booking_cancellation",
          args: { booking_ref: bookingRef },
        },
      ]);
    sendReply(locationCalls());
  }

  function locationCalls() {
    return stops.map((field) => {
      const location = locations[field];
      return {
        name: "resolve_location",
        args: location
          ? {
              field,
              mode: "select",
              location_task_ref: location.location_task_ref,
              expected_resolution_version: location.resolution_version,
              candidate_ref: location.candidates[0].candidate_ref,
            }
          : { field, mode: "search", description: "test " + field },
      };
    });
  }
  function decide(metadata) {
    stats.decisions++;
    stats.protocolEvents.push("isolated_decision");
    sendReply(
      [
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
      ],
      metadata,
    );
  }

  return (msg) => {
    if (msg.setup || msg.type === "session.update") {
      if (openai) {
        isolated = msg.session.audio?.input?.turn_detection === null;
        if (!isolated) {
          mainDialogueTranscription = Boolean(
            msg.session?.audio?.input?.transcription,
          );
          stats.mainDialogueInputTranscription = mainDialogueTranscription;
        }
        send({ type: "session.updated", session: msg.session });
      } else {
        isolated =
          msg.setup.realtimeInputConfig?.automaticActivityDetection
            ?.disabled === true;
        if (!isolated) {
          mainDialogueTranscription = Boolean(
            msg.setup.inputAudioTranscription,
          );
          stats.mainDialogueInputTranscription = mainDialogueTranscription;
        }
        if (isolated)
          proposalRef = JSON.parse(
            msg.setup.systemInstruction.parts[0].text.split("\n").at(-1),
          ).proposal_ref;
        send({ setupComplete: { sessionId: randomUUID() } });
      }
      return;
    }
    const encoded = openai ? msg.audio : msg.realtimeInput?.audio?.data;
    if (encoded) {
      const bytes = Buffer.from(encoded, "base64");
      const voiced = openai
        ? computeUlawRms(bytes) > 0.01
        : bytes.some((b) => b !== 0);
      heardAudio ||= voiced;
      if (isolated) return;
      if (voiced) {
        speaking = true;
        quiet = 0;
      } else if (speaking && ++quiet >= 12) {
        speaking = false;
        callerTurn();
      }
      return;
    }
    if (isolated && heardAudio && msg.type === "input_audio_buffer.commit") {
      const item_id = randomUUID();
      send({ type: "input_audio_buffer.committed", item_id });
      send({
        type: "conversation.item.input_audio_transcription.completed",
        item_id,
        content_index: 0,
        transcript: utterance,
        usage: {
          ...usage,
          type: "tokens",
          input_token_details: { text_tokens: 0, audio_tokens: 45 },
        },
      });
    } else if (isolated && heardAudio && msg.realtimeInput?.activityEnd) {
      send({
        serverContent: {
          inputTranscription: { text: utterance, finished: true },
        },
      });
      decide();
    } else if (msg.type === "response.create") {
      const metadata = msg.response?.metadata;
      if (
        metadata?.confirmation_request_id &&
        msg.response.input?.[0]?.content?.[0]?.audio
      )
        decide(metadata);
      else respond();
    } else if (msg.item?.type === "function_call_output")
      result(JSON.parse(msg.item.output));
    else if (msg.toolResponse) {
      for (const r of msg.toolResponse.functionResponses) result(r.response);
    } else {
      const text =
        msg.item?.content?.[0]?.text ??
        msg.clientContent?.turns?.[0]?.parts?.[0]?.text;
      if (
        text?.startsWith("[APPLICATION_EVENT:confirmation_readback_completed]")
      ) {
        stats.protocolEvents.push("readback_completed");
        waitingForAnswer = true;
        sendReply();
      } else if (text?.startsWith("[CONFIRMATION_RESULT] "))
        result(JSON.parse(text.slice("[CONFIRMATION_RESULT] ".length)));
    }
  };
}
