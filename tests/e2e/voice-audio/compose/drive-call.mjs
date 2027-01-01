import {
  identifyBridge,
  validateBatchLegs,
  callerFilter,
} from "./concurrent-calls.mjs";
import { callbackAdapter, RACES } from "./callback-race.mjs";
import { positionBeforeCall } from "./dispatch-isolation.mjs";
import { bookingMaterials } from "./booking-caller.mjs";
import {
  saveBatchPresentation,
  saveBatchEvents,
  failedReadbackFrames,
  readbackLimitMs,
  requireBatchReadback,
  completedPlayback,
  checkTurns,
  saveRecording,
  monotonicMs,
  observeDuplexReadback,
  replyComplete,
} from "./booking-integration.mjs";
import {
  pairedObservation,
  readbackTimeoutObservation,
} from "./paired-observation.mjs";
import {
  useRefusal,
  rejectionClip,
  effectNames,
  checkRefusalPlayback,
  checkSpokenRefusal,
  refusalSnapshot,
} from "./rejection-call.mjs";
import {
  readBookingCapture,
  readPairedRecording,
  bookingDisclosure,
  readRecordingEvidence,
  completeDtmf,
} from "./booking-consent.mjs";
// Real PJSUA2 dialogs through the staged PBX and the image's main().
// Synthetic external boundaries are identity, geocoding and native sockets.
import { createServer as createHttpServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { isDeepStrictEqual } from "node:util";
import { wholeRecords } from "../faults/isolated/media.mjs";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readCapture } from "../asterisk/isolated/capture.mjs";
import { startIdentityServer } from "../asterisk/isolated/google-identity.mjs";
import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";
import { digestBytes, manifestSha256 } from "../evidence/format.mjs";
import {
  createReadonlyTools,
  readonlyReceipt,
} from "./readonly-observation.mjs";
import {
  loopbackCallerPorts,
  readCall,
  readUdpDatagrams,
} from "../rtp/pbx-capture.mjs";
import {
  decodeRtpPacket,
  parseSipMessage,
  extractSdpRtpTarget,
} from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import {
  listenBooking,
  listenProvider,
  sessionContent,
  sessionProfile,
} from "./provider-stage.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";

const uaPath = fileURLToPath(
  new URL("../asterisk/isolated/ua.py", import.meta.url),
);
function requireCheck(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}
async function waitFor(check, code, signal, limit = 8000) {
  const deadline = performance.now() + limit;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const value = await check();
    if (value) return value;
    await delay(25, undefined, { signal });
  }
  requireCheck(false, code);
}

// PT 0 is the static PCMU/8000/1 binding. Verify that the SDP ports and
// Call-ID match, then derive ptime from consecutive packets, not the config.
export function packetProfile(datagrams, callId, callerSlot) {
  const { sip: sipPort, rtp } = loopbackCallerPorts(
    callerSlot === undefined ? 0 : callerSlot,
  );
  let ua, pbx;
  for (const { from, to, payload } of datagrams) {
    if (![15060, sipPort].includes(from)) continue;
    const sip = parseSipMessage(payload);
    if (!callId || sip.headers["call-id"] !== callId) return;
    if (!sip.headers.cseq?.endsWith(" INVITE")) continue;
    const offer = from === sipPort && to === 15060 && sip.method === "INVITE";
    const answer = from === 15060 && to === sipPort && sip.statusCode === 200;
    if (!offer && !answer) continue;
    if (
      !/^m=audio \d+ RTP\/AVP (?:\d+ )*0(?: |\r?$)/mu.test(sip.body) ||
      /^a=rtpmap:0 (?!PCMU\/8000(?:\/1)?\r?$)/imu.test(sip.body)
    )
      return;
    const port = extractSdpRtpTarget(sip.body)?.port;
    if (offer) ua = port;
    else pbx = port;
  }
  if (!ua || !pbx || ua === pbx || (callerSlot !== undefined && ua !== rtp))
    return;
  const frames = datagrams
    .filter((d) => d.from === ua && d.to === pbx)
    .map((d) => decodeRtpPacket(d.payload));
  if (frames.length < 3) return;
  const size = frames[0]?.payload.length;
  if (
    !size ||
    !frames.every(
      (p, i) =>
        p?.payloadType === 0 &&
        p.payload.length === size &&
        p.ssrc === frames[0].ssrc &&
        (!i ||
          (((p.sequenceNumber - frames[i - 1].sequenceNumber) & 65535) === 1 &&
            (p.timestamp - frames[i - 1].timestamp) >>> 0 === size)),
    )
  )
    return;
  return {
    codec: "PCMU",
    sampleRateHz: 8000,
    channels: 1,
    packetizationMs: size / 8,
  };
}

export function checkBridge(events, callId) {
  const starts = events.filter((e) => e.type === "StasisStart");
  const caller = starts.find((e) =>
    e.channel.name.startsWith("PJSIP/spike-endpoint-"),
  );
  const media = starts.find((e) => e.channel.name.startsWith("WebSocket/"));
  requireCheck(
    starts.length === 2 &&
      caller?.channel.protocol_id === callId &&
      caller.asterisk_id === ENTITY_ID &&
      media?.asterisk_id === ENTITY_ID,
    "unbound_stasis",
  );
  const entries = events.filter((e) => e.type === "ChannelEnteredBridge");
  const bridge = entries.find((e) => e.channel.id === caller.channel.id)?.bridge
    .id;
  requireCheck(
    bridge &&
      entries.filter(
        (e) =>
          e.channel.id === caller.channel.id ||
          e.channel.id === media.channel.id,
      ).length === 2 &&
      caller.channel.id !== media.channel.id &&
      entries.some(
        (e) => e.channel.id === media.channel.id && e.bridge.id === bridge,
      ),
    "unbound_bridge",
  );
  return { caller: caller.channel.id, media: media.channel.id, bridge };
}

async function boundSession(run, fixture, readSlot, channel) {
  const slot = await readSlot(run, fixture, channel);
  requireCheck(
    slot?.voice_session_id &&
      slot.call_id &&
      slot.handoff_queued === false &&
      !slot.active_confirmation_id &&
      !slot.confirmation_id &&
      !slot.order_id,
    "unbound_read_only_session",
  );
  return slot;
}

// The production closePbxHandoffCarrier ends the inbound leg and closes the
// session in one transaction. Never infer closure from BYE.
async function inboundCarrier(run, fixture, channel, session) {
  const { rows } = await run.database.query(
    `SELECT leg_id, ended_at IS NOT NULL AND ended_at >= started_at AS ended
   FROM voice.call_leg WHERE voice_session_id=$1 AND provider_account_id=$2
     AND provider_leg_id=$3 AND leg_role='inbound_carrier'`,
    [session, fixture.providerAccountId, channel],
  );
  return rows.length === 1 ? rows[0] : undefined;
}

export async function carrierEnded(run, fixture, channel, session) {
  return (await inboundCarrier(run, fixture, channel, session))?.ended === true;
}

function checkEffects(counts, expected) {
  requireCheck(
    effectNames.every((name) => counts?.[name] === expected),
    "unexpected_booking",
  );
}

// A completed tool is a pair on one native connection. Check order at the
// time of the readback, before accepting an answer or looking for an order.
function completedTools({ events, failures }) {
  requireCheck(!failures.length && events.length % 2 === 0, "incomplete_tool");
  const names = [];
  const seen = new Set();
  for (let i = 0; i < events.length; i += 2) {
    const call = events[i],
      output = events[i + 1];
    const id = call.sessionIdHash + ":" + call.toolCallIdHash;
    requireCheck(
      call.kind === "tool_call" &&
        output.kind === "tool_output" &&
        call.sessionIdHash &&
        call.sessionIdHash === output.sessionIdHash &&
        call.toolCallIdHash &&
        call.toolCallIdHash === output.toolCallIdHash &&
        !seen.has(id) &&
        output.atMs >= call.atMs,
      "unbound_tool_output",
    );
    seen.add(id);
    names.push(call.toolName);
  }
  return names;
}

// Job creation and the offer commit separately. Assignment and task
// commit together, so a half offer, even during a lease, is invalid.
function checkBookingCounts(counts, hasJob, workStatus) {
  const awaitingOffer =
    ["pending", "leased"].includes(workStatus) &&
    counts?.assignments === 0 &&
    counts?.tasks === 0;
  for (const name of effectNames) {
    let expected = 1;
    if (name === "jobs") expected = Number(hasJob);
    if (name === "assignments" || name === "tasks")
      expected = Number(hasJob && !awaitingOffer);
    requireCheck(counts?.[name] === expected, "unexpected_booking");
  }
}

const missingRecording = {
  status: "blocked",
  reason: "missing_recording_proof",
};

// Give each smoke step its own cancellation and leave room for cleanup within
// the harness deadline. Only incomplete observations can be retried.
async function pollSettlement(signal, limit, read) {
  const deadline = performance.now() + limit;
  do {
    signal?.throwIfAborted();
    // A database or offer read may finish after the deadline. Stage all
    // evidence, including the pins used by the next step, until it returns.
    const attempt = { updates: [] };
    let result, remaining;
    try {
      result = await read(attempt);
    } finally {
      // A timely work_failed still replaces the previous pending report.
      // An exception must never commit the receipt, job, or recording pins.
      remaining = deadline - performance.now();
      if (!signal?.aborted && (limit === 0 || remaining > 0))
        attempt.diagnostic?.();
    }
    signal?.throwIfAborted();
    if (limit !== 0 && remaining <= 0) break;
    for (const publish of attempt.updates) publish();
    if (result) return result;
    if (limit === 0) break; // an explicit single read, with no retry
    await delay(Math.min(250, remaining), undefined, { signal });
  } while (performance.now() < deadline);
  return missingRecording;
}

// Bind the saved evidence to this call's ARI event. Recompute the same
// identity as StasisCallController.handleDtmf using the original creation
// string and the normalized end timestamp. The duration is not in that hash.
function pinRecording(channel, session, { events, proof } = {}) {
  const { consent, disclosure } = proof ?? {};
  const starts = events?.filter(
    (e) => e.type === "StasisStart" && e.channel?.id === channel,
  );
  const tones = events?.filter((e) => e.type === "ChannelDtmfReceived");
  const start = starts?.[0];
  const tone = tones?.[0];
  const created = start?.channel.creationtime;
  const at = Date.parse(tone?.timestamp);
  const origin = Date.parse(disclosure?.captureStartedAt);
  requireCheck(
    starts?.length === 1 &&
      tones?.length === 1 &&
      Number.isFinite(Date.parse(created)) &&
      tone.channel?.id === channel &&
      tone.asterisk_id === start.asterisk_id &&
      tone.digit === "1" &&
      tone.duration_ms === 160 &&
      Number.isFinite(at) &&
      consent?.voiceSessionId === session &&
      consent.channelId === channel &&
      consent.asteriskId === start.asterisk_id &&
      consent.digit === tone.digit &&
      consent.durationMs === tone.duration_ms &&
      consent.occurredAt === new Date(at).toISOString() &&
      consent.sourceEventId ===
        "asterisk-dtmf:" +
          digestBytes(
            JSON.stringify([
              session,
              channel,
              created,
              consent.occurredAt,
              tone.digit,
            ]),
          ) &&
      disclosure?.consentSourceEventId === consent.sourceEventId &&
      consent.carrierLegId &&
      consent.carrierLegId === disclosure.carrierLegId &&
      origin >= at &&
      Number.isSafeInteger(disclosure.endMs) &&
      disclosure.endMs > 0,
    "unbound_pbx_consent",
  );
  return {
    leg: consent.carrierLegId,
    asteriskId: consent.asteriskId,
    createdAt: Date.parse(created),
    protocolId: start.channel.protocol_id,
    origin,
    through: disclosure.endMs,
  };
}

function recordingClosure(
  journal,
  session,
  legId,
  brandId,
  apiCallId,
  recording,
  previous,
) {
  const [closure, ...others] = journal.filter((e) => e.kind === "closure");
  if (!closure) {
    requireCheck(!previous, "lost_recording");
    return;
  }
  const { endedAt, endMs } = closure.payload;
  const close = {
    voiceSessionId: session,
    pbxCarrierLegId: legId,
    endedAt,
    endMs,
  };
  requireCheck(
    !others.length &&
      closure.eventKey === "closure" &&
      closure.scope.brandId === brandId &&
      closure.scope.callId === apiCallId &&
      closure.scope.legId === legId &&
      closure.scope.recordingId ===
        digestBytes(JSON.stringify([session, legId])) &&
      Number.isSafeInteger(endMs) &&
      endMs >= recording.through &&
      Date.parse(endedAt) - recording.origin === endMs &&
      (!previous || isDeepStrictEqual(previous, close)),
    "unbound_recording",
  );
  return close;
}

function recordingSnapshot(closureSeen, report, evidenceRef) {
  const work = report.recording;
  return {
    closureSeen,
    // The settlement query joins the work item. A null row means that the
    // item does not exist yet, which differs from a state nobody has read.
    recordingWork: work === null ? "missing" : work,
    completed: work === undefined ? null : work === "completed",
    orderBound: report.order_bound,
    evidenceSeen:
      evidenceRef === null
        ? false
        : typeof evidenceRef === "string"
          ? Boolean(evidenceRef.trim())
          : null,
  };
}

// The C04 store reads the current run's database. Keep the original
// presentation in memory. Never reconstruct one from a consumed row.
export function bookingReadback(run, fixture, store, tools) {
  let pinned, accepted;
  const effects = async (n) => checkEffects(await store.effects(run), n);
  async function reread() {
    const { channel, armed, presentation: p } = pinned;
    const s = await store.readSlot(run, fixture, channel, armed.confirmation);
    requireCheck(
      s?.voice_session_id === armed.session &&
        s.call_id === p.callId &&
        s.confirmation_id === armed.confirmation &&
        s.proposal_ref === p.proposal.proposalRef &&
        s.proposal_id === p.proposal.proposalId &&
        s.intent_id === p.proposal.intentId &&
        s.operation_ref === p.proposal.operationRef &&
        s.readback_playback_id === p.playbackId &&
        s.playback_generation === p.playbackGeneration &&
        s.armed_after_playback_seq != null &&
        Number(s.armed_after_playback_seq) === p.playbackSequence &&
        s.effect === "create_booking" &&
        s.route_matches &&
        s.timing === "on_demand",
      "unbound_presentation",
    );
    return s;
  }
  // Ordinary PBX hangup closes the session but leaves the recording alone.
  // Use the Worker's persisted recorder cutoff, never the BYE time or the
  // length of our packet capture. C04 verifies it again in createdBooking.
  async function recorderClose(legId) {
    const { channel, armed, presentation } = pinned;
    const carrier = await inboundCarrier(run, fixture, channel, armed.session);
    requireCheck(
      carrier?.ended === true && legId && carrier.leg_id === legId,
      "unbound_carrier",
    );
    requireCheck(pinned.recording.leg === legId, "unbound_recording");
    const journal = await new store.VoiceBookingRepository(
      run.database,
    ).readRecordingContinuation(armed.session);
    return recordingClosure(
      journal,
      armed.session,
      legId,
      fixture.brandId,
      presentation.callId,
      pinned.recording,
      pinned.close,
    );
  }

  async function settlement(trace, attempt) {
    const state = await store.readSettlement(run, pinned.armed.session);
    const { report } = state;
    attempt.diagnostic = () => {
      trace.settlement = { ...report };
    };
    for (const status of [report.recording, report.dispatch])
      requireCheck(!["failed", "dead_letter"].includes(status), "work_failed");
    const close = await recorderClose(state.legId);
    attempt.updates.push(() => {
      if (close) {
        pinned.close = close;
        trace.closure = digestBytes(JSON.stringify(close));
      }
    });
    return { ...state, close };
  }
  return Object.freeze({
    async beforeAnswer(channel, armed, evidence) {
      const names = completedTools(tools);
      const main = structuredClone(tools.events);
      const binding = structuredClone(armed);
      const firstPrepare = names.indexOf("prepare_booking");
      requireCheck(
        !pinned &&
          channel &&
          armed?.session &&
          armed.confirmation &&
          names.length >= 3 &&
          firstPrepare >= 1 &&
          names.slice(0, firstPrepare).every((n) => n === "resolve_location") &&
          names.slice(firstPrepare, -1).every((n) => n === "prepare_booking") &&
          names.at(-2) === "prepare_booking" &&
          names.at(-1) === "present_confirmation" &&
          tools.events.every(
            (e) => e.sessionIdHash === tools.events[0].sessionIdHash,
          ),
        "invalid_booking_sequence",
      );
      const recording = pinRecording(channel, armed.session, evidence);
      const slot = await store.readSlot(run, fixture, channel);
      const presentation = structuredClone(
        await store.capturePresentation(run, slot, armed),
      );
      await effects(0);
      requireCheck(
        !pinned &&
          !tools.failures.length &&
          isDeepStrictEqual(main, tools.events) &&
          isDeepStrictEqual(binding, armed),
        "changed_presentation",
      );
      pinned = structuredClone({
        main,
        channel,
        armed,
        presentation,
        names,
        recording,
      });
      return presentation;
    },
    // A refusal still needs the original recording. It must never acquire
    // a command, an order binding or dispatch work during finalization.
    async verifyRefusalRecording(signal, trace, limit = 8000) {
      requireCheck(pinned && !accepted && pinned.rejected, "missing_refusal");
      const result = await pollSettlement(signal, limit, async (attempt) => {
        const { close, report, evidenceRef } = await settlement(trace, attempt);
        requireCheck(
          report.order_bound == null && report.dispatch == null,
          "unexpected_booking",
        );
        if (!close || report.recording !== "completed") return;
        requireCheck(
          report.recording_error == null &&
            typeof evidenceRef === "string" &&
            evidenceRef.trim() &&
            (!pinned.recordingRef || pinned.recordingRef === evidenceRef),
          "lost_recording",
        );
        await effects(0);
        attempt.updates.push(() => {
          pinned.recordingRef = evidenceRef;
          trace.recordingRefSha256 = digestBytes(evidenceRef);
        });
        return true;
      });
      requireCheck(result === true, "missing_recording_proof");
    },
    async booking(answer, nativeProof) {
      if (!pinned) {
        await effects(0);
        return { status: "blocked", reason: "missing_booking_playback" };
      }
      const names = completedTools(tools);
      requireCheck(
        !accepted &&
          names.length === pinned.names.length + 1 &&
          pinned.names.every((n, i) => names[i] === n) &&
          names.at(-1) === "respond_to_confirmation" &&
          answer?.confirmation === pinned.armed.confirmation &&
          answer.session === pinned.armed.session &&
          answer.receivedFrames > 0 &&
          // The API treats the epoch as a concurrency fence. Only the
          // authenticated Worker's post-playback utterance proves onset.
          Number.isSafeInteger(answer.inputEpoch) &&
          answer.inputEpoch >= pinned.presentation.armedAtInputEpoch &&
          isDeepStrictEqual(pinned.main, tools.events.slice(0, -2)),
        "unconfirmed_booking",
      );
      if (nativeProof === undefined) {
        requireCheck(
          tools.events.every(
            (e) => e.sessionIdHash === tools.events[0].sessionIdHash,
          ) && names.indexOf("prepare_booking") === names.length - 3,
          "unconfirmed_booking",
        );
      }
      const s = await reread();
      if (nativeProof !== undefined) {
        const { consumeNativeProof } =
          await import("./native-booking-bridge.mjs");
        consumeNativeProof(nativeProof, tools, pinned, answer, s);
      }
      requireCheck(s.input_epoch === answer.inputEpoch, "stale_epoch");
      if (answer.decision === "reject") {
        await checkSpokenRefusal(run, s, answer, pinned.armed);
        await effects(0);
        requireCheck(
          s.state === "invalidated" &&
            s.decision === "reject" &&
            s.confirmation_state === "invalidated" &&
            !s.order_id &&
            !s.active_confirmation_id,
          "invalid_rejection",
        );
        pinned.rejected = true;
        return { status: "blocked", reason: "booking_rejected" };
      }
      const attestation = answer.utterance;
      requireCheck(
        attestation?.echoFiltered === true &&
          attestation.callerLegId === answer.session &&
          attestation.confirmationId === answer.confirmation &&
          attestation.startedAfterPlaybackSeq ===
            pinned.presentation.playbackSequence &&
          attestation.playbackGeneration ===
            pinned.presentation.playbackGeneration &&
          attestation.sourceUtteranceRef === answer.sourceUtteranceRefs?.[0] &&
          answer.principalId &&
          answer.sourceUtteranceRefs?.length === 1 &&
          answer.sourceUtteranceRefs[0],
        "unconfirmed_booking",
      );
      requireCheck(
        answer.decision === "confirm" &&
          s.state === "consumed" &&
          s.decision === "confirm" &&
          s.receipt_status === "succeeded" &&
          s.order_id &&
          s.order_id === answer.orderId,
        "unconfirmed_booking",
      );
      const presentation = {
        ...pinned.presentation,
        assertedCallerPhone: "+886900000123",
        principalId: answer.principalId,
        sourceUtteranceRefs: answer.sourceUtteranceRefs,
      };
      // Pin the command and work even if the runner already created a job.
      // This read precedes BYE and must not assume any recorder closure.
      const snapshot = await store
        .bindVoiceAudioReadback(run, fixture)
        .createdBooking({
          sessionId: s.voice_session_id,
          confirmationId: s.confirmation_id,
          intentId: s.intent_id,
          proposalRef: s.proposal_ref,
          operationRef: s.operation_ref,
          orderId: s.order_id,
          expectOffer: false,
          presentation,
        });
      const job = snapshot.dispatchJobs[0]?.id;
      requireCheck(
        snapshot.orderId === s.order_id &&
          snapshot.receiptId &&
          snapshot.dispatchWorkId &&
          snapshot.dispatchJobs.length <= 1 &&
          (!s.job_id || job === s.job_id),
        "unbound_receipt",
      );
      if (snapshot.dispatchWorkStatus === "pending" && !job)
        store.assertAwaitingFirstDispatch(snapshot);
      const counts = await store.effects(run);
      // A runner may start or finish the first offer after this snapshot.
      // Only dispatch() can award credit for a verified offer.
      checkBookingCounts(
        counts,
        Boolean(job || counts.jobs),
        snapshot.dispatchWorkStatus,
      );
      accepted = structuredClone({
        presentation,
        job,
        order: s.order_id,
        receipt: snapshot.receiptId,
        work: snapshot.dispatchWorkId,
      });
      return { status: "passed" };
    },
    async afterHangup(signal, trace, limit = 8000, observation) {
      if (!accepted) {
        await effects(0);
        return { status: "blocked", reason: "booking_rejected" };
      }
      trace.command = digestBytes(accepted.receipt);
      trace.work = digestBytes(accepted.work);
      let snapshot, events;
      const result = await pollSettlement(signal, limit, async (attempt) => {
        // Only inspect the ARI log already available when this read starts.
        // Never fetch more evidence after the last poll.
        if (observation) {
          try {
            events = observation.events().slice();
          } catch {
            events = undefined;
          }
        }
        const { close, report, evidenceRef } = await settlement(trace, attempt);
        attempt.updates.push(() => {
          snapshot = recordingSnapshot(Boolean(close), report, evidenceRef);
        });
        // Closure records the cutoff. Finalization and the order binding
        // commit later. Keep the existing deadline while waiting for both.
        if (
          !close ||
          report.recording !== "completed" ||
          report.recording_error != null ||
          report.order_bound !== true ||
          typeof evidenceRef !== "string" ||
          !evidenceRef.trim()
        )
          return;
        requireCheck(
          !accepted.recordingRef || accepted.recordingRef === evidenceRef,
          "lost_recording",
        );
        attempt.updates.push(() => {
          accepted.recordingRef = evidenceRef;
          trace.recordingRefSha256 = digestBytes(evidenceRef);
        });
        return { status: "passed" };
      });
      if (observation && result.reason === "missing_recording_proof") {
        const { channel, recording } = pinned;
        let call;
        try {
          const capture = observation.call;
          if (capture?.callId && digestBytes(capture.callId) === trace.call)
            call = capture;
        } catch {
          // Diagnostics must not replace the original failure.
        }
        trace.pairedObservation = pairedObservation(
          call,
          events,
          channel,
          recording.asteriskId,
          snapshot,
          {
            createdAt: recording.createdAt,
            protocolId: recording.protocolId ?? call?.callId,
          },
        );
      }
      return result;
    },
    async dispatch(signal, limit = 38_000, trace = {}) {
      if (!accepted) {
        await effects(0);
        return { status: "blocked", reason: "missing_booking_receipt" };
      }
      const { order, presentation, receipt, work } = accepted;
      return pollSettlement(signal, limit, async (attempt) => {
        const { close, report, evidenceRef } = await settlement(trace, attempt);
        if (accepted.recordingRef !== undefined) {
          requireCheck(
            evidenceRef === accepted.recordingRef &&
              report.recording === "completed" &&
              report.recording_error == null &&
              report.order_bound === true,
            "lost_recording",
          );
          attempt.updates.push(() => {
            trace.recordingRefSha256 = digestBytes(evidenceRef);
          });
        }
        const s = await reread();
        requireCheck(
          s.order_id === order &&
            s.state === "consumed" &&
            s.decision === "confirm" &&
            s.receipt_status === "succeeded" &&
            (!accepted.job || s.job_id === accepted.job),
          "dispatch_mismatch",
        );
        const { rows } = await run.database.query(
          `SELECT w.status FROM voice.command_receipt r
            JOIN voice.work_item w ON w.command_id=r.command_id
              AND w.voice_session_id=$1 AND w.work_type='request_dispatch'
            WHERE r.command_id=$2 AND r.call_id=$3 AND r.intent_id=$4
              AND r.action='create_owned_order' AND r.status='succeeded'
              AND r.order_id=$5 AND w.work_id=$6`,
          [s.voice_session_id, receipt, s.call_id, s.intent_id, order, work],
        );
        requireCheck(
          rows.length === 1 &&
            ["pending", "leased", "completed"].includes(rows[0].status),
          "dispatch_mismatch",
        );
        const counts = await store.effects(run);
        // Pin even a job first observed under lease. A later poll must
        // reconcile the same job, receipt and work, including the offer.
        const job = accepted.job ?? s.job_id;
        attempt.updates.push(() => {
          trace.effects = { ...counts };
          if (job) accepted.job ??= job;
        });
        checkBookingCounts(counts, Boolean(job || counts.jobs), rows[0].status);
        // A commit may land between reads. Re-read until the work, slot and
        // settlement agree, then use the transactional offer verifier.
        if (
          report.dispatch !== rows[0].status ||
          s.work_status !== rows[0].status ||
          Boolean(s.job_id) !== Boolean(counts.jobs)
        )
          return;
        if (
          !close ||
          typeof evidenceRef !== "string" ||
          !evidenceRef.trim() ||
          report.recording !== "completed" ||
          report.recording_error != null ||
          report.order_bound !== true ||
          report.dispatch_error != null ||
          report.dispatch !== "completed" ||
          !s.job_id
        )
          return;
        // A late finalization cannot retroactively pass a blocked step 2.
        // Still check the original command, work and all effects above.
        if (!accepted.recordingRef) return missingRecording;
        const offer = await store.offered(run, fixture, s, presentation, close);
        requireCheck(
          offer.order_sha256 === digestBytes(order) &&
            offer.receipt_sha256 === digestBytes(receipt) &&
            offer.work_sha256 === digestBytes(work) &&
            offer.work === "completed" &&
            offer.job_sha256 === digestBytes(s.job_id) &&
            offer.confirmation_sha256 ===
              digestBytes(pinned.armed.confirmation) &&
            offer.task_sha256 &&
            offer.assignment_sha256,
          "dispatch_mismatch",
        );
        await effects(1);
        attempt.updates.push(() => {
          trace.offer = offer;
        });
        return { status: "passed" };
      });
    },
  });
}

async function finish(child, command) {
  if (!child?.pid) return;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (!exited()) {
    if (command) child.stdin.write(command + "\n");
    else child.kill("SIGTERM");
    try {
      await once(child, "exit", { signal: AbortSignal.timeout(5500) });
    } catch {
      if (!exited()) {
        child.kill("SIGKILL");
        await once(child, "exit", { signal: AbortSignal.timeout(1500) });
      }
      requireCheck(false, "forced_child_stop");
    }
  }
  requireCheck(child.exitCode === 0, "child_failed");
}

function startCapture(system, pcap, callerSlot) {
  return system.spawn(
    "tcpdump",
    [
      ..."-n -U --immediate-mode -B 32768 -s 0 -i lo -w".split(" "),
      pcap,
      callerSlot !== undefined
        ? callerFilter(callerSlot)
        : "ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port 15060 or port 15061 or portrange 16000-16019)",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
}

export async function openCall({
  runId,
  candidateSha,
  ctx,
  current,
  system,
  email,
}) {
  const { database, dbRunId, api } = ctx.resources.get("api_db");
  const run = { database, runId: dbRunId };
  const product = system.loadProduct();
  const modules = product.loadCallModules();
  const cutReturn = system.environment.VOICE_COMPOSE_FAULT === "cut_return";
  const profile = modules.resolveWorkerProfile(current.workerEnv);
  requireCheck(
    profile.routeEnabled &&
      !profile.hostedTransportConfigured &&
      profile.provider === "openai_realtime",
    "unsafe_worker_profile",
  );
  const directory = `${current.settings.logs}/call-${runId}`;
  mkdirSync(directory, { mode: 0o700 });
  const pcap = `${directory}/call.pcap`;
  let identity,
    peer,
    capture,
    ua,
    failed = false,
    ready = false;
  const caller = {};
  let closing;
  async function close() {
    try {
      await endDialog();
    } finally {
      await identity?.close();
    }
  }
  function endDialog(order = "abort") {
    return (closing ??= (async () => {
      const errors = [];
      for (const release of [
        () => finish(ua, order),
        async () => {
          if (capture) {
            await delay(300);
            await finish(capture);
          }
        },
        async () => {
          if (peer && ready)
            await waitFor(() => !peer.state.peer.stats().open, "open_session");
        },
        () => peer?.close(),
      ]) {
        try {
          await release();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw errors[0];
    })());
  }

  const check = () => {
    requireCheck(
      !ctx.cancelled() &&
        !current.gap &&
        !failed &&
        !peer.state.failed &&
        capture.exitCode === null &&
        capture.signalCode === null &&
        (!ua || (ua.exitCode === null && ua.signalCode === null)),
      "interrupted_call",
    );
  };
  const audioProfile = () =>
    packetProfile(readUdpDatagrams(readFileSync(pcap)), caller.call_id);
  try {
    identity = await startIdentityServer({ port: 18093, email });
    peer = await listenProvider({
      key: current.workerEnv.VOICE_MEDIA_INTERNAL_KEY,
      cutReturn,
      profile,
      tools: createReadonlyTools(modules, () => Math.floor(system.now())),
      formatTime: modules.formatTaipeiCurrentTimeContext,
    });
    capture = startCapture(system, pcap);
    capture.on("error", () => {
      failed = true;
    });
    let listening = false;
    capture.stderr.on("data", (chunk) => {
      if (chunk.toString().includes("listening on lo")) listening = true;
    });
    await waitFor(
      () => {
        check();
        return listening;
      },
      "capture_timeout",
      undefined,
      2000,
    );
    ua = system.spawn("python3", ["-B", uaPath, directory, "+886900000123"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    ua.on("error", () => {
      failed = true;
    });
    ua.stdin.on("error", () => {});
    createInterface({ input: ua.stdout }).on("line", (line) => {
      if (!line.startsWith("{")) return; // PJSIP also writes a startup banner.
      try {
        Object.assign(caller, JSON.parse(line));
      } catch {
        failed = true;
      }
    });
    const negotiated = await waitFor(() => {
      check();
      if (!caller.call_id || !peer.state.id || !peer.state.session)
        return false;
      try {
        return audioProfile();
      } catch {
        return false;
      } // a write in flight
    }, "negotiation_timeout");
    ready = true;
    const state = peer.state;
    const baseline = { content: state.content, audioProfile: negotiated };
    let booking, library;
    async function triggerScenario(id, signal, race) {
      requireCheck(
        booking &&
          closing &&
          !current.batch &&
          !cutReturn &&
          !current.gap &&
          current.candidateSha === candidateSha &&
          system.environment.VOICE_ISOLATED_CANDIDATE_SHA === candidateSha,
        "invalid_trigger_scope",
      );
      const { loadScenarioTriggers, prepareScenario } =
        await import("./scenario-triggers.mjs");
      if (!library) {
        library = await loadScenarioTriggers({
          candidateSha,
          env: system.environment,
          grantCases: system.grantCases,
          grantedClips: system.grantedClips,
        });
        await current.useTriggerApi(signal);
      }
      const callback =
        id === "VA-H11"
          ? await callbackAdapter({ run, modules, current, race })
          : undefined;
      const context = await prepareScenario({
        callback,
        library,
        id,
        feeds: system.triggerFeeds,
      });
      const trace = context.trace;
      if (race) trace.race = race;
      trace.candidateSha = candidateSha;
      trace.runNamespaceHash = current.runNamespaceHash;
      try {
        if (!trace.gaps.length)
          await runTriggerDialog({
            context,
            run,
            fixture: current.triggerFixture,
            modules,
            current,
            system,
            directory,
            profile,
            baseline,
            signal,
          });
      } catch (error) {
        trace.failure = /^[a-z_]{1,64}$/u.test(error?.code)
          ? error.code
          : "trigger_failed";
        throw error;
      } finally {
        writeFileSync(
          directory + "/trigger-" + id + (race ? "-" + race : "") + ".json",
          JSON.stringify(trace, null, 2),
          { mode: 0o600, flag: "wx" },
        );
      }
    }
    return Object.freeze({
      ...(!current.batch &&
        !cutReturn &&
        !system.environment.VOICE_COMPOSE_REJECTION_DIAGNOSTIC && {
          triggerScenario,
          triggerDelay: (id) => current.observer.dialDelay?.(id) ?? 0,
        }),
      runId,
      candidateSha,
      close,
      async book(signal) {
        requireCheck(!booking && closing, "unexpected_dialog");
        if (current.batch) {
          booking = await batchDialogs({
            runId,
            candidateSha,
            modules,
            current,
            system,
            directory,
            profile,
            baseline,
            signal,
          });
          return booking.booked;
        }
        if (current.bookingPair) await current.useBookingApi(signal);
        booking = await runBooking({
          runId,
          candidateSha,
          run: current.bookingPair?.run ?? run,
          fixture: api.bookingFixture,
          modules,
          current,
          system,
          directory,
          profile,
          baseline,
          signal,
        });
        return booking.booked;
      },
      async dispatch(signal) {
        requireCheck(booking, "missing_booking");
        return booking.verifyDispatch(signal);
      },
      audioProfile: () => negotiated,
      content: () => structuredClone(baseline.content),
      profile: () => sessionProfile(state),
      async diagnose(signal) {
        check();
        const before = await modules.effects(run);
        checkEffects(before, 0);
        signal.throwIfAborted();
        peer.activate();
        await waitFor(
          () => {
            check();
            return cutReturn ? state.outputBytes > 0 : caller.frames >= 80;
          },
          "return_timeout",
          signal,
          12000,
        );
        // Let the full two-second reply drain before BYE. 80 heard frames
        // is an audibility threshold, not the end of playback.
        await delay(cutReturn ? 2400 : 800, undefined, { signal });
        const links = checkBridge(current.events, caller.call_id);
        const receipt = await boundSession(
          run,
          api.fixture,
          modules.readSlot,
          links.caller,
        );
        await endDialog("hangup");
        const bytes = readFileSync(pcap);
        const captured = readCapture(bytes);
        requireCheck(
          captured.callId === caller.call_id &&
            captured.hangupCause === 16 &&
            caller.event === "ended" &&
            caller.order === "hangup" &&
            !current.gap &&
            state.outputBytes > 0 &&
            captured.uaToPbx.counters.callerToneFrames >= 6 &&
            captured.uaToPbx.counters.lostPackets === 0 &&
            captured.pbxToUa.counters.lostPackets === 0 &&
            (cutReturn
              ? caller.frames === 0 &&
                captured.pbxToUa.counters.replyToneFrames === 0
              : caller.frames >= 80 &&
                captured.pbxToUa.counters.replyToneFrames >= 80) &&
            !readCall(bytes).afterBye,
          "media_mismatch",
        );
        await waitFor(
          async () => {
            const ended = await boundSession(
              run,
              api.fixture,
              modules.readSlot,
              links.caller,
            );
            return (
              ended.voice_session_id === receipt.voice_session_id &&
              ended.call_id === receipt.call_id &&
              (await carrierEnded(
                run,
                api.fixture,
                links.caller,
                receipt.voice_session_id,
              )) &&
              (await current.emptyPbx(signal))
            );
          },
          "hangup_incomplete",
          signal,
        );
        const observation = readonlyReceipt({
          state,
          api: await current.observer.readonly(),
          session: receipt.voice_session_id,
          channel: links.caller,
          candidateSha,
        });
        const effects = await modules.effects(run);
        checkEffects(effects, 0);
        const track = (name) => {
          const { wav, counters } = captured[name];
          if (!wav && cutReturn && name === "pbxToUa") return counters;
          writeFileSync(`${directory}/${name}.wav`, wav, {
            mode: 0o600,
            flag: "wx",
          });
          return { ...counters, sha256: digestBytes(wav) };
        };
        const hash = (value) => digestBytes(runId + ":" + value);
        writeFileSync(
          `${directory}/media.json`,
          JSON.stringify(
            {
              candidateSha,
              runId,
              profile: "media_only_deterministic",
              call: hash(caller.call_id),
              channel: hash(links.caller),
              bridge: hash(links.bridge),
              media: hash(links.media),
              session: hash(receipt.voice_session_id),
              cutReturn,
              events: state.tools.events,
              observation,
              before,
              effects,
              provider: state.peer.stats(),
              outputBytes: state.outputBytes,
              pcap: digestBytes(bytes),
              caller: track("uaToPbx"),
              assistant: track("pbxToUa"),
              uaFrames: caller.frames,
              hangupCause: captured.hangupCause,
            },
            null,
            2,
          ),
          { mode: 0o600, flag: "wx" },
        );
        requireCheck(!cutReturn, "return_truncated");
      },
    });
  } catch (error) {
    await close();
    throw error;
  }
}

// The first three steps use the same stack and a recorded synthetic booking.
export async function driveCall({
  step,
  profile,
  scenarioId,
  race,
  resources,
  runId,
  candidateSha,
  signal,
}) {
  const call = resources.get("provider");
  requireCheck(
    call?.runId === runId && call.candidateSha === candidateSha,
    "cross_run",
  );
  if (scenarioId !== undefined) {
    const { triggerRows } = await import("../scenario/audio-triggers.mjs");
    requireCheck(
      !step &&
        profile === "media_only_deterministic" &&
        triggerRows().some((row) => row.id === scenarioId) &&
        (scenarioId === "VA-H11" ? RACES.includes(race) : race === undefined) &&
        typeof call.triggerScenario === "function",
      "invalid_trigger",
    );
    signal.throwIfAborted();
    await call.triggerScenario(scenarioId, signal, race);
    return { status: "not_run" };
  }
  requireCheck(SMOKE_STEP_IDS[step.order - 1] === step.id, "step_mismatch");
  signal.throwIfAborted();
  if (step.id === "sip_basic") {
    await call.diagnose(signal);
    return { status: "passed" };
  }
  if (step.id === "booking_happy_path") return call.book(signal);
  if (step.id === "dispatch_readback") return call.dispatch(signal);
  return { status: "blocked", reason: "live_not_authorized" };
}

// A new SIP dialog on the same PBX and Worker. Paired diagnostics switch to
// the pre-seeded database only after the read-only smoke has ended.
async function runBooking({
  leg,
  runId,
  candidateSha,
  run,
  fixture,
  modules,
  current,
  system,
  directory,
  profile,
  baseline,
  signal,
}) {
  const { createBookingReturnCheck } = await import("./booking-return.mjs");
  const { audioTurns } =
    await import("../../../fixtures/voice-audio-e2e/sources.mjs");
  const { createUaCaller } = await import("../scenario/ua-caller.mjs");

  const assetRoot = new URL(
    "../../../fixtures/voice-audio-e2e/",
    import.meta.url,
  );
  const material = await bookingMaterials(current.corpus.manifest);
  const { playbackAssets } = material;
  const script = {
    request: "utt_b01_01",
    consent: "utt_b01_02",
    stops: { pickup: "松壽路20號", dropoff: "南港軟體園區二期" },
  };
  const rejecting = useRefusal(
    leg
      ? {
          ...system.environment,
          VOICE_COMPOSE_REJECTION_DIAGNOSTIC:
            leg.outcome === "refusal" ? "1" : "",
        }
      : system.environment,
    candidateSha,
  );
  const observer = leg?.observer ?? current.observer;
  const { rtp } = loopbackCallerPorts(leg?.slot ?? 0);
  const clips = [script.request, script.consent].map((id) => {
    const { case_id, transcoded } = playbackAssets.find(
      (t) => t.turn_id === id && t.case_id === "VA-B01",
    );
    return {
      id,
      text: audioTurns.get(case_id).get(id).content_or_event,
      sha256: transcoded.sha256,
      ulaw: current.corpus.files[transcoded.location],
    };
  });
  if (rejecting) {
    const clip = rejectionClip(
      playbackAssets,
      current.corpus.files,
      audioTurns,
    );
    script.reject = clip.id;
    clips.push(clip);
  }
  const answerClip = rejecting ? clips[2] : clips[1];
  const clock = {
    now: monotonicMs,
    fromMonotonicUs: (us) => Math.floor(us / 1000),
  };
  const callId =
    leg?.input.callBinding ??
    current.bookingPair?.input.callBinding ??
    randomUUID() + "@compose";
  const offset = current.events.length;
  const frames = [];
  const pcap = directory + "/booking.pcap";
  const wire = observeDuplexReadback();
  const trace = {
    candidateSha,
    run: digestBytes(runId),
    namespace: current.runNamespaceHash,
    uncovered: material.rows
      .filter((row) => !row.media)
      .map((row) => row.branch),
    playbackSource: "deterministic_peer_marker",
    liveAuthorized: false,
    livePasses: 0,
    clips: [clips[0], answerClip].map((c) => c.sha256),
    answer: answerClip.id,
    call: digestBytes(callId),
    database: digestBytes(run.runId),
  };
  const ua = createUaCaller({
    ...(leg
      ? {
          callerSlot: leg.slot,
          numberedLine: leg.slot !== 0,
          onLifecycle: (event) => leg.caller.push(event),
        }
      : {}),
    directory,
    playbackAssets,
    assetRoot,
    clock,
    onFrame: (frame) => frames.push(frame),
  });
  const [notice, disclosure] = Array.from(
    current.notices,
    ([sha256, audio]) => ({ sha256, audio }),
  );
  const requireApi = createRequire(
    new URL("../../../../apps/api/package.json", import.meta.url),
  );
  const { voicePbxRecordedDisclosureSchema: schema } =
    requireApi("@drts/contracts");
  let observedNotice,
    disclosed,
    disclosureFailed = false,
    removeObserver;
  let peer,
    capture,
    primaryError,
    started = false,
    hangup = false;
  try {
    peer = await listenBooking({
      ...(leg ? { listenPort: 0 } : {}),
      hasDisclosure: () => Boolean(disclosed && !disclosureFailed),
      key: current.workerEnv.VOICE_MEDIA_INTERNAL_KEY,
      clips,
      script,
      profile,
      now: clock.now,
      makeTools: () =>
        wire.attach(
          modules.createNativeToolEvidenceConnection("openai", clock.now),
        ),
      checkSession: (session) =>
        requireCheck(
          isDeepStrictEqual(
            sessionContent(session, modules.formatTaipeiCurrentTimeContext),
            baseline.content,
          ),
          "session_drift",
        ),
    });
    const { state } = peer;
    const readback = bookingReadback(run, fixture, modules, state.tools);
    const wait = (check, code, limit) =>
      waitFor(
        () => {
          requireCheck(
            !state.failed &&
              !current.gap &&
              !disclosureFailed &&
              !frames.some((f) => f.type === "malformed"),
            "booking_interrupted",
          );
          return check();
        },
        code,
        signal,
        limit,
      );
    capture = startCapture(system, pcap, leg?.slot);
    let listening = false;
    capture.stderr.on("data", (chunk) => {
      if (chunk.toString().includes("listening on lo")) listening = true;
    });
    capture.on("error", () => {
      state.failed = true;
    });
    await wait(() => listening, "capture_timeout", 2000);
    if (current.bookingPair || leg) {
      trace.position = await positionBeforeCall({
        run,
        fixture,
        store: modules,
      });
      signal.throwIfAborted();
    }
    if (leg) await leg.dialTogether(leg, peer);
    ua.dial(callId, { pairedClock: true });
    started = true;
    let links;
    await wait(() => {
      if (!frames.some((f) => f.type === "answered")) return false;
      const events = current.events.slice(offset);
      if (leg) links = identifyBridge(events, callId, checkBridge);
      else if (
        events.filter((e) => e.type === "ChannelEnteredBridge").length >= 2
      )
        links = checkBridge(events, callId);
      return Boolean(links);
    }, "booking_setup");
    // The relay appends new events after the initial bridge is known.
    if (leg) {
      leg.links = links;
      leg.events.push(
        ...current.events
          .slice(offset)
          .filter(
            (e) =>
              e.channel?.id === links.caller || e.channel?.id === links.media,
          ),
      );
    }
    const ownEvents = () => (leg ? leg.events : current.events.slice(offset));
    trace.channel = digestBytes(links.caller);
    const read = (presented) =>
      modules.readSlot(run, fixture, links.caller, presented);

    const observe = () => readRecordingEvidence(run, fixture, links.caller);
    removeObserver = observer.onDisclosure(async (exchange) => {
      try {
        const proof = await observe();
        const pinned = proof.disclosure;
        const received = bookingDisclosure(exchange, pinned, schema);
        requireCheck(
          !disclosed &&
            received?.applied === true &&
            received.deduped === false &&
            pinned?.audioSha256 === disclosure.sha256 &&
            isDeepStrictEqual(proof.notice, observedNotice) &&
            proof.notice?.audioSha256 === notice.sha256 &&
            proof.consent?.digit === "1" &&
            proof.consent?.channelId === links.caller,
          "booking_disclosure",
        );
        disclosed = proof;
      } catch (error) {
        disclosureFailed = true;
        throw error;
      }
    });
    await wait(() => {
      const packets = readUdpDatagrams(wholeRecords(readFileSync(pcap)));
      const outgoing = packets.filter(
        (d) => d.from === rtp && decodeRtpPacket(d.payload)?.payloadType === 0,
      );
      const port = outgoing.at(-1)?.to;
      if (outgoing.length < 3) return false;
      return (
        packets.filter(
          (d) =>
            d.from === port &&
            d.to === rtp &&
            decodeRtpPacket(d.payload)?.payloadType === 0,
        ).length >= 3
      );
    }, "booking_no_rtp");
    requireCheck(
      isDeepStrictEqual(
        packetProfile(
          readUdpDatagrams(wholeRecords(readFileSync(pcap))),
          callId,
          leg?.slot,
        ),
        baseline.audioProfile,
      ),
      "booking_codec",
    );
    const consent = await completeDtmf({
      ua,
      callId,
      frames,
      wait,
      events: leg?.events ?? current.events,
      channelId: links.caller,
      notice: {
        ...notice,
        read: async () => {
          observedNotice = (await observe()).notice;
          return observedNotice;
        },
      },
      disclosure,
      signal,
    });
    trace.consent = consent;
    await wait(() => disclosed && state.ready, "business_session", 10000);
    const heard = () =>
      frames.filter(
        (f) => f.type === "speech_ended" && !consent.speechIds.includes(f.id),
      );
    const initial = await read();
    requireCheck(
      initial?.voice_session_id === disclosed.notice.voiceSessionId &&
        initial.call_id === disclosed.notice.callId,
      "recording_session",
    );
    let playback = { phase: "admitted" },
      epoch = initial.input_epoch;
    const caller = material.bind({
      ua,
      frames,
      directory,
      clock,
      signal,
      run,
      fixture,
      modules,
      callId,
      channel: links.caller,
      sessionId: initial.voice_session_id,
      dbCallId: initial.call_id,
      observer: observer,
      currentPlayback() {
        const last = frames.findLast(
          (f) => f.type === "speech_started" || f.type === "speech_ended",
        );
        const busy = last?.type !== "speech_ended";
        return {
          ...playback,
          callId,
          sessionId: initial.voice_session_id,
          inputEpoch: epoch,
          ready: state.ready,
          busy,
          drained:
            !busy &&
            (playback.phase === "admitted"
              ? last.id === consent.speechIds.at(-1)
              : last.id === playback.speechId),
          interrupted: Boolean(state.failed || current.gap || disclosureFailed),
        };
      },
      intent: () => (rejecting ? "reject" : "confirm"),
      readback: {
        async beforeAnswer(channel, armed) {
          requireCheck(
            ownEvents().filter((e) => e.type === "ChannelEnteredBridge")
              .length === 2,
            "booking_bridge",
          );
          const presentation = await readback.beforeAnswer(channel, armed, {
            events: ownEvents(),
            proof: disclosed,
          });
          if (leg)
            trace.presentation = saveBatchPresentation(
              current.batch,
              leg.slot,
              callId,
              armed,
              presentation,
            );
          trace.before = await modules.effects(run);
          checkEffects(trace.before, 0);
        },
      },
    });
    const send = async (clip) => {
      const row = await caller.reply();
      trace.caller = caller.evidence();
      requireCheck(
        row.status === "sent" && row.transcoded_sha256 === clip.sha256,
        row.reason ?? "wrong_caller_clip",
      );
    };
    await send(clips[0]);
    const start = monotonicMs();
    const timing = {};
    trace.readbackTiming = timing;
    const slot = await wait(
      async () => {
        const speech = heard();
        if (leg) current.batch.router.guard();
        if (speech.length) timing.speechEndedMs ??= speech[0].atMs - start;
        const ack = observer.exchanges.find(
          (e) =>
            e.kind === "confirmation_readback" &&
            e.session_id === initial.voice_session_id &&
            e.data?.armed === true,
        );
        if (ack) timing.ackMs ??= ack.completedMs - start;
        // No answer can be armed until the Worker has completed playback.
        // Do not poll PostGIS on every tick of the 12 s incoming request.
        if (!speech.length || (leg && !ack)) return false;
        const s = await read();
        if (s?.state === "awaiting_answer")
          timing.awaitingMs ??= monotonicMs() - start;
        if (leg && monotonicMs() - start >= readbackLimitMs) return false;
        return s?.state === "awaiting_answer" && s;
      },
      "readback_timeout",
      readbackLimitMs,
    );
    requireCheck(
      state.notes.some((n) => n.type === "heard" && n.clip === script.request),
      "unheard_request",
    );
    const { received, observation, marker } = completedPlayback({
      pcap,
      rtp,
      wire,
      notes: state.notes,
      frames,
      slot,
      exchanges: observer.exchanges,
    });
    const receivedFrames = received.length;
    if (rejecting) checkRefusalPlayback(received);
    trace.receivedFrames = receivedFrames;
    if (leg) requireBatchReadback(trace);
    requireCheck(
      slot.voice_session_id === disclosed.notice.voiceSessionId &&
        slot.call_id === disclosed.notice.callId,
      "recording_session",
    );
    trace.session = digestBytes(slot.voice_session_id);
    if (leg) leg.sessionHash = trace.session;
    trace.apiCall = digestBytes(slot.call_id);
    const hash = createCorrelationHasher(randomBytes(32));
    trace.identity = {
      runIdHash: hash("run", runId),
      collectorIdHash: hash("collector", "compose-vm"),
      correlation: {
        attemptIdHash: hash("attempt", runId),
        callIdHash: hash("sip_call", callId),
        workerSessionIdHash: hash("worker_session", slot.voice_session_id),
        channelIdHash: hash("channel", links.caller),
      },
    };
    const exchanges = observer.exchanges;
    const [ack, ...others] = exchanges.filter(
      (e) =>
        e.kind === "confirmation_readback" &&
        e.session_id === slot.voice_session_id &&
        e.confirmation_id === slot.confirmation_id,
    );
    requireCheck(
      ack?.data?.armed === true && !others.length,
      "missing_playback_ack",
    );
    const armed = {
      session: ack.session_id,
      confirmation: ack.confirmation_id,
      sequence: ack.data.playback_sequence ?? ack.data.playbackSequence,
      generation: ack.data.playback_generation ?? ack.data.playbackGeneration,
    };
    playback = observation;
    epoch = slot.input_epoch;
    signal.throwIfAborted();
    const answerOffset = state.notes.length;
    const responseForSession = (e) =>
      e.name === "respond_to_confirmation" && e.session_id === armed.session;
    await send(answerClip);
    const result = await wait(
      async () => {
        // The database commit may become visible before the observer
        // receives the HTTP response. Keep the original deadline.
        if (
          !exchanges.some(responseForSession) ||
          !state.notes
            .slice(answerOffset)
            .some(
              (n) =>
                n.type === "result" &&
                n.call?.name === "respond_to_confirmation",
            )
        )
          return false;
        const s = await read(armed.confirmation);
        if (s?.state === "invalidated" && s.decision === "reject") return s;
        return s?.state === "consumed" && s.receipt_status === "succeeded" && s;
      },
      "booking_timeout",
      12500,
    );
    const [decision, ...extra] = state.notes.filter((n) => n.type === "judged");
    const rejected = result.state === "invalidated";
    requireCheck(
      !extra.length &&
        rejected === rejecting &&
        decision?.clip === answerClip.id &&
        decision.decision === (rejected ? "reject" : "confirm") &&
        result.decision === decision.decision &&
        (rejected ? !result.order_id : result.order_id) &&
        result.voice_session_id === armed.session,
      "unbound_answer",
    );
    const [exchange, ...duplicates] = exchanges.filter(responseForSession);
    const context = exchange?.context;
    const heardByWorker = context?.confirmationUtterance;
    const called = state.notes.find(
      (n) => n.type === "called" && n.call?.name === "respond_to_confirmation",
    );
    requireCheck(
      !duplicates.length &&
        context?.voiceSessionId === armed.session &&
        exchange.decision === decision.decision &&
        exchange.data?.outcome === "ok" &&
        called?.call?.args?.decision === decision.decision &&
        called.call.args.proposal_ref === slot.proposal_ref &&
        called.call.done.call_id === context.providerCallId &&
        called.call.done.response_id === context.providerResponseId &&
        (rejected
          ? heardByWorker === undefined
          : heardByWorker?.providerCallId === context.providerCallId &&
            heardByWorker?.providerResponseId === context.providerResponseId &&
            heardByWorker?.confirmationId === armed.confirmation &&
            heardByWorker.playbackGeneration === armed.generation &&
            heardByWorker.startedAfterPlaybackSeq === armed.sequence &&
            context.sourceUtteranceRefs?.length === 1 &&
            context.sourceUtteranceRefs[0] ===
              heardByWorker.sourceUtteranceRef),
      "decision_drift",
    );
    if (!rejected) trace.order = digestBytes(result.order_id);
    trace.providerCall = digestBytes(context.providerCallId);
    trace.providerResponse = digestBytes(context.providerResponseId);
    trace.proposal = digestBytes(slot.proposal_ref);
    trace.confirmation = digestBytes(armed.confirmation);
    trace.receipt = result.receipt_status;
    trace.decision = result.decision;
    trace.effects = await modules.effects(run);
    if (rejected) {
      trace.afterAnswer = trace.effects;
      refusalSnapshot(slot, result, trace.afterAnswer);
    } else {
      const reply = await wait(
        () =>
          replyComplete(frames, state.notes, answerOffset, answerClip.sha256),
        "booking_response_timeout",
        7000,
      );
      trace.reply = { id: reply.id, sha256: reply.audio.sha256 };
    }
    requireCheck(
      frames.filter((f) => f.type === "played").length === 2 &&
        frames.some(
          (f) => f.type === "played" && f.sha256 === answerClip.sha256,
        ),
      "unplayed_answer",
    );
    await ua.spoken();
    const answer = {
      session: armed.session,
      confirmation: armed.confirmation,
      decision: decision.decision,
      orderId: result.order_id,
      receivedFrames,
      inputEpoch: result.input_epoch,
      ...(rejecting
        ? { refusal: { exchange, events: state.notes.slice(answerOffset) } }
        : {}),
      utterance: heardByWorker,
      principalId: "isolated-voice-media-worker",
      sourceUtteranceRefs: context.sourceUtteranceRefs,
    };
    trace.armedEpoch = slot.input_epoch;
    trace.answerEpoch = result.input_epoch;
    const confirmation = await readback.booking(answer);
    if (rejected) {
      trace.apiStatus = exchange.statusCode;
      trace.decisionStatus = exchange.data.data.decision_status;
      trace.recognizedShare = decision.heard;
    }
    ua.hangup();
    hangup = true;
    await wait(() => frames.some((f) => f.type === "closed"), "ua_not_closed");
    requireCheck((await ua.exited).code === 0, "booking_ua_failed");
    await delay(300, undefined, { signal });
    await finish(capture);
    capture = undefined;
    const bytes = readFileSync(pcap),
      media = readBookingCapture(bytes, leg?.slot),
      captureData = readCall(bytes, leg?.slot);
    requireCheck(
      media.event.digit === consent.digit &&
        media.event.durationMs === consent.durationMs &&
        ownEvents().filter((e) => e.type === "ChannelDtmfReceived").length ===
          1 &&
        media.callId === callId &&
        media.hangupCause === 16 &&
        !captureData.afterBye,
      "booking_hangup",
    );
    trace.pcap = digestBytes(bytes);
    const verify = (reply) =>
      checkTurns(
        captureData.packets,
        clips[0].ulaw,
        marker,
        answerClip.ulaw,
        reply,
      );
    trace.readbackSha256 = digestBytes(marker);
    writeFileSync(directory + "/readback.pcmu", marker, {
      flag: "wx",
      mode: 0o600,
    });
    if (rejected) verify();
    if (!rejected) {
      // Match the entire peer reply on this leg, in addition to DEV-35's
      // independent UA segmentation, echo, API and post-confirmation checks.
      const reply = state.notes
        .slice(answerOffset)
        .filter((n) => n.type === "spoke");
      requireCheck(
        reply.length === 1 && reply[0].prompt === "booked",
        "unexpected_booking_response",
      );
      const packets = verify(reply[0].audio);
      writeFileSync(directory + "/reply.pcmu", reply[0].audio, {
        flag: "wx",
        mode: 0o600,
      });
      trace.reply.pcmuSha256 = digestBytes(reply[0].audio);
      trace.reply.frames = packets.length;
      const checker = createBookingReturnCheck({
        run,
        fixture,
        modules: { ...modules, readBookingCapture },
        callerSlot: leg?.slot,
        runId,
        candidateSha,
        signal,
        callId,
        channel: links.caller,
        media: links.media,
        bridge: links.bridge,
        session: armed.session,
        confirmation: armed.confirmation,
        confirm: answerClip,
        frames,
        directory,
        ari: ownEvents(),
        readApi: () => observer.readonly(),
      });
      trace.returnProof = await checker.inspectWindow(bytes);
      requireCheck(
        trace.returnProof.reason === "transport_only" &&
          packets[0].atUs >= (trace.returnProof.transport.api_ms + 2) * 1000 &&
          packets.at(-1).atUs <
            trace.returnProof.transport.speech_end_ms * 1000 &&
          trace.returnProof.transport.ua_sha256 === trace.reply.sha256 &&
          trace.returnProof.transport.order_sha256 === trace.order &&
          trace.returnProof.transport.proposal_sha256 === trace.proposal &&
          trace.returnProof.transport.operation_sha256 ===
            digestBytes(slot.operation_ref),
        "booking_return_" + trace.returnProof.reason,
      );
    }
    for (const name of ["uaToPbx", "pbxToUa"]) {
      const track = media[name];
      requireCheck(track.wav && !track.counters.lostPackets, "booking_media");
      writeFileSync(directory + "/booking-" + name + ".wav", track.wav, {
        flag: "wx",
        mode: 0o600,
      });
      trace[name] = { ...track.counters, sha256: digestBytes(track.wav) };
    }
    await wait(
      async () =>
        !peer.open() &&
        (await carrierEnded(run, fixture, links.caller, armed.session)) &&
        (leg || (await current.emptyPbx(signal))),
      "booking_not_closed",
    );
    const booked = await readback.afterHangup(signal, trace, undefined, {
      call: captureData,
      events: ownEvents,
    });
    requireCheck(
      !state.failed &&
        !current.gap &&
        (rejected
          ? confirmation.reason === "booking_rejected" &&
            booked.reason === confirmation.reason
          : confirmation.status === "passed"),
      "booking_interrupted",
    );
    const readPair = async (receipt) => {
      const journal = await new modules.VoiceBookingRepository(
        run.database,
      ).readRecordingContinuation(armed.session);
      const objects = current.recordingStore.objects;
      const paired = await readPairedRecording({
        modules,
        objects,
        journal,
        brandId: fixture.brandId,
        disclosure: disclosed.disclosure,
        audio: disclosure.audio,
        recordingRefSha256: receipt.recordingRefSha256,
        closureSha256: receipt.closure,
      });
      if (receipt === trace) saveRecording(directory, journal, objects, paired);
      return paired;
    };
    if (leg) {
      trace.recordingIdSha256 = digestBytes(
        digestBytes(
          JSON.stringify([armed.session, disclosed.consent.carrierLegId]),
        ),
      );
      if (rejected) await readback.verifyRefusalRecording(signal, trace);
    }
    if (booked.status === "passed" || (leg && rejected)) {
      const ends = current.events
        .slice(offset)
        .filter(
          (e) => e.type === "StasisEnd" && e.channel?.id === links.caller,
        );
      trace.paired = await readPair(trace);
      requireCheck(
        ends.length === 1 &&
          ends[0].asterisk_id === disclosed.consent.asteriskId &&
          Date.parse(ends[0].timestamp) >=
            Date.parse(disclosed.disclosure.captureStartedAt) +
              trace.paired.durationMs,
        "recording_stasis_end",
      );
    }
    trace.booking = booked.status;
    trace.effects = await modules.effects(run);
    if (rejected) {
      trace.rejected = refusalSnapshot(
        slot,
        await read(armed.confirmation),
        trace.effects,
      );
    }
    return {
      booked,
      async verifyDispatch(dispatchSignal) {
        const dispatchTrace = {
          call: trace.call,
          session: trace.session,
          run: trace.run,
          candidateSha,
          namespace: trace.namespace,
          bookingSha256: digestBytes(readFileSync(directory + "/booking.json")),
        };
        try {
          const result = await readback.dispatch(
            dispatchSignal,
            booked.status === "passed" ? undefined : 0,
            dispatchTrace,
          );
          if (rejected) {
            dispatchTrace.rejected = refusalSnapshot(
              slot,
              await read(armed.confirmation),
              await modules.effects(run),
            );
            requireCheck(
              isDeepStrictEqual(dispatchTrace.rejected, trace.rejected),
              "late_refusal_change",
            );
          }
          if (leg && rejected)
            await readback.verifyRefusalRecording(
              dispatchSignal,
              dispatchTrace,
            );
          if (result.status === "passed" || (leg && rejected)) {
            dispatchTrace.paired = await readPair(dispatchTrace);
            requireCheck(
              isDeepStrictEqual(dispatchTrace.paired, trace.paired),
              "lost_recording",
            );
          }
          dispatchTrace.result = result;
          return result;
        } finally {
          writeFileSync(
            directory + "/dispatch.json",
            JSON.stringify(dispatchTrace, null, 2),
            {
              flag: "wx",
              mode: 0o600,
            },
          );
        }
      },
    };
  } catch (error) {
    primaryError = error;
    // A line number in this pinned checkout locates failed invariants
    // without exporting a stack, a database value or a provider payload.
    if (leg) leg.stopBatch(error);
    if (/^[a-z_]{1,64}$/u.test(error?.code)) trace.failedGate = error.code;
    if (error?.code === "business_session")
      trace.business = {
        disclosed: Boolean(disclosed),
        disclosureFailed,
        ready: Boolean(peer?.state.ready),
      };
    trace.failedAt =
      /\/(drive-call\.mjs|booking-integration\.mjs|rejection-call\.mjs|readback\.ts|database\.ts):(\d+):/u
        .exec(error?.stack)
        ?.slice(1);
    throw error;
  } finally {
    if (peer) {
      trace.events = peer.state.tools.events;
      trace.notes = peer.state.notes.map((n) => ({
        type: n.type,
        prompt: n.prompt,
        clip: n.clip,
        tool: n.call?.name,
        outcome: n.output?.outcome,
      }));
    }
    removeObserver?.();
    if (started && !hangup) ua.hangup();
    const releases = await Promise.allSettled([
      started
        ? ua.exited.then((result) =>
            requireCheck(result.code === 0, "booking_ua_failed"),
          )
        : null,
      (async () => {
        try {
          // Keep capturing the BYE on failure too. Let the Worker close its
          // socket before tearing down the peer to avoid a TCP reset.
          if (started && peer)
            await waitFor(
              () => !peer.open(),
              "booking_peer_open",
              undefined,
              2500,
            );
        } finally {
          await peer?.close();
        }
      })(),
      (async () => {
        try {
          if (capture && started) await ua.exited;
        } finally {
          await finish(capture);
        }
      })(),
    ]);
    recordReadbackFailure(trace, {
      pcap,
      rtp,
      callId,
      callerSlot: leg ? (leg.slot ?? -1) : 0,
    });
    if (leg) {
      trace.lifecycle = leg.caller.map(({ at_us, type, status }) => ({
        at_us,
        type,
        status,
      }));
      trace.speech = frames
        .filter((f) =>
          ["speech_started", "speech_ended", "played"].includes(f.type),
        )
        .map(({ atMs, type, id }) => ({ atMs, type, id }));
    }
    trace.cleanup = releases.map((r) => r.status);
    writeFileSync(directory + "/booking.json", JSON.stringify(trace, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    checkRelease(releases, primaryError, "booking_cleanup");
  }
}

// What the closed capture and the run's own clock still tell about a readback
// that was never answered. Neither can complete the failed step.
export function recordReadbackFailure(
  trace,
  { pcap, rtp, callId, callerSlot },
) {
  const timing = trace.readbackTiming;
  if (!timing) return;
  if (trace.receivedFrames === undefined)
    timing.prefixFrames = failedReadbackFrames(pcap, rtp);
  if (trace.failedGate === "readback_timeout")
    Object.assign(
      timing,
      readbackTimeoutObservation(
        () => readCall(readFileSync(pcap), callerSlot),
        callId,
        timing,
      ),
    );
}

// Every dialog reports its own clean-up. It may fail a call that succeeded so
// far, but never replaces the first error of one that had already failed.
export function checkRelease(releases, primaryError, code) {
  if (!primaryError)
    requireCheck(
      releases.every((r) => r.status === "fulfilled"),
      code,
    );
}

// apps/api gives one service identity 60 requests to one route in any minute,
// then refuses that route for five minutes. Every call of the Worker uses the
// same identity, so calls dialed back to back can exhaust it together.
export const API_LIMIT = Object.freeze({ requests: 60, windowMs: 60_000 });
// The most requests one diagnostic call has sent to one route, with a margin.
const CALL_REQUESTS = { "VA-H06": 25, "VA-H07": 25, "VA-H11": 40 };
// They are spread over the call. No call has sent a route more requests than
// this many plus one for every second since the dial.
const CALL_BURST = 8;
export function apiRoom(now) {
  const routes = new Map();
  return {
    count(method, path) {
      const route =
        method +
        " " +
        path.replace(/\/[0-9a-f]{8}-[0-9a-f-]{27}(?=\/|$)/giu, "/:id");
      const times = routes.get(route) ?? [];
      times.push(now());
      routes.set(route, times.slice(-API_LIMIT.requests));
    },
    /** Milliseconds until every route has room for this case. */
    delay(id) {
      const due = [...routes.values()].flatMap((times) =>
        Array.from(
          { length: CALL_REQUESTS[id] ?? 15 },
          // An older request must have expired when this one is sent, not yet
          // at the dial. One second covers the time from this proxy to the API.
          (_, sent) =>
            (times.at(sent - API_LIMIT.requests) ?? -Infinity) +
            API_LIMIT.windowMs +
            1000 -
            Math.max(0, sent + 1 - CALL_BURST) * 1000,
        ),
      );
      return Math.max(0, Math.ceil(Math.max(...due) - now()));
    },
  };
}

// The Worker keeps the original audience. The observer only forwards API
// requests in this network, with the existing upstream SHA check enabled.
export async function observeBookingApi({
  baseUrl,
  candidateSha,
  port,
  inline = false,
}) {
  const { createApiObserverCore, classifyVoiceApiEndpoint } =
    await import("../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs");
  let checkDisclosure, observeVoice;
  const exchanges = [];
  const admissions = [];
  const requests = [];
  const executions = [];
  const lifetime = new AbortController();
  const room = apiRoom(monotonicMs);
  if (inline) {
    const target = new URL(baseUrl);
    requireCheck(
      port === 0 &&
        target.protocol === "http:" &&
        target.hostname === "127.0.0.1" &&
        Number(target.port) > 0 &&
        target.pathname === "/api" &&
        !target.search &&
        !target.hash &&
        !target.username &&
        !target.password,
      "invalid_batch_upstream",
    );
  }
  const core = createApiObserverCore({
    upstreamBaseUrl: baseUrl,
    ...(inline
      ? {
          fetchImpl: (url, options) =>
            fetch(url, {
              ...options,
              redirect: "error",
              signal: AbortSignal.any([
                lifetime.signal,
                AbortSignal.timeout(10000),
              ]),
            }),
        }
      : {}),
    expectedCandidateSha: candidateSha,
    onRequest(request) {
      // Count even attempts that never obtain a usable upstream response.
      if (request.kind === "tool_execution")
        requests.push(Math.floor(performance.now()));
    },
    onObservation(row) {
      if (row.kind === "pbx_admission") admissions.push(row);
      if (row.kind === "tool_execution")
        executions.push({ ...row, atMs: Math.floor(performance.now()) });
    },
  });
  // A concurrent call uses the same observer and the same API as a
  // single call. The shared listener has already read the request body.
  async function forward(req, body) {
    lifetime.signal.throwIfAborted();
    const path = new URL(req.url, baseUrl).pathname;
    const endpoint = classifyVoiceApiEndpoint(req.method, path);
    const requestedMs = monotonicMs();
    room.count(req.method, path);
    const request = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    };
    const forwardOnce = () => core.handleRequest(request);
    // The source sees the exact request and only the proxy's SHA-checked reply.
    // R09 can hold that reply here, before any byte is written to the Worker.
    const reply = observeVoice
      ? await observeVoice(new URL(path, baseUrl).href, request, forwardOnce)
      : await forwardOnce();
    if (
      ["tool_execution", "confirmation_readback"].includes(endpoint.kind) &&
      reply.statusCode >= 200 &&
      reply.statusCode < 300
    ) {
      const request = JSON.parse(body);
      const { data, meta } = JSON.parse(reply.body);
      exchanges.push({
        requestedMs,
        completedMs: monotonicMs(),
        ...endpoint,
        statusCode: reply.statusCode,
        requestIdHash: meta?.request_id && digestBytes(meta.request_id),
        argumentsHash:
          request.toolCall?.name === "search_service_knowledge"
            ? manifestSha256(request.toolCall.args)
            : undefined,
        name: request.toolCall?.name,
        decision: request.toolCall?.args?.decision,
        context: request.trustedContext,
        data,
      });
    }
    if (checkDisclosure && path.endsWith("/pbx-recorded-disclosure"))
      await checkDisclosure({ method: req.method, path, body, reply });
    return reply;
  }
  const server = inline
    ? undefined
    : createHttpServer(async (req, res) => {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const body = Buffer.concat(chunks);
          const reply = await forward(req, body);
          res.writeHead(reply.statusCode, reply.headers);
          res.end(reply.body);
        } catch {
          res.destroy();
        }
      });
  if (server) {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
  }
  return {
    port: server ? server.address().port : Number(new URL(baseUrl).port),
    ...(inline ? { forward } : {}),
    exchanges,
    dialDelay: room.delay,
    onVoice(observe) {
      requireCheck(
        !observeVoice && typeof observe === "function",
        "duplicate_voice_observer",
      );
      observeVoice = observe;
      return () => {
        observeVoice = undefined;
      };
    },
    onDisclosure(check) {
      requireCheck(
        !checkDisclosure && typeof check === "function",
        "duplicate_disclosure_observer",
      );
      checkDisclosure = check;
      return () => {
        checkDisclosure = undefined;
      };
    },
    // The first dialog owns this observer from admission through teardown.
    // Check the entire window before opening B01, without filtering by ID.
    async readonly() {
      await core.waitForIdle();
      return {
        admissions,
        requests,
        executions,
        exchanges,
        sha: core.getShaStatus(),
      };
    },
    async close() {
      lifetime.abort();
      if (server) {
        const done = once(server, "close");
        server.close();
        server.closeAllConnections();
        await done;
      } else {
        await core.waitForIdle();
      }
      requireCheck(!core.getShaStatus().sha_mismatch_detected, "api_sha_drift");
    },
  };
}

// Notify every line before cleanup closes the peer. Otherwise a socket
// error during shutdown can conceal the failure that stopped the call.
export function bookingBarrier(signal, routes, guard) {
  const abort = new AbortController(),
    both = AbortSignal.any([signal, abort.signal]);
  const gate = Promise.withResolvers();
  const cancel = () => gate.reject(both.reason);
  gate.promise.catch(() => {});
  if (both.aborted) cancel();
  else both.addEventListener("abort", cancel, { once: true });
  const ready = new Set();
  return {
    signal: both,
    stopBatch(error) {
      abort.abort(error);
    },
    async dialTogether(leg, peer) {
      try {
        both.throwIfAborted();
        requireCheck(
          routes.slots[leg.slot] === leg && !ready.has(leg.slot),
          "invalid_batch_participant",
        );
        routes.register(leg.slot, peer.port);
        ready.add(leg.slot);
        if (ready.size === routes.slots.length) {
          both.removeEventListener("abort", cancel);
          gate.resolve();
        }
        await gate.promise;
        both.throwIfAborted();
        guard();
      } catch (error) {
        abort.abort(error);
        throw error;
      }
    },
    async finishAll(work) {
      const settled = await Promise.allSettled(work);
      both.throwIfAborted();
      const failed = settled.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
      return settled.map((r) => r.value);
    },
  };
}

async function batchDialogs({
  runId,
  candidateSha,
  modules,
  current,
  system,
  directory,
  profile,
  baseline,
  signal,
}) {
  const batch = current.batch;
  await current.useBookingApi(signal);
  const { guard, routes } = batch.router;
  const offset = current.events.length;
  const legs = routes.slots;
  const {
    dialTogether,
    stopBatch,
    finishAll,
    signal: both,
  } = bookingBarrier(signal, routes, guard);
  const dialogs = await finishAll(
    legs.map(async (leg) => {
      try {
        const dir = directory + "/line-" + leg.slot;
        mkdirSync(dir, { mode: 0o700 });
        const config = batch.lines[leg.slot];
        Object.assign(leg, {
          caller: [],
          events: [],
          outcome: config.expectedOutcome,
          dialTogether,
          stopBatch,
        });
        return await runBooking({
          leg,
          runId,
          candidateSha,
          modules,
          current,
          system,
          profile,
          baseline,
          run: config.run,
          fixture: leg.input.fixture,
          directory: dir,
          signal: both,
        });
      } catch (error) {
        stopBatch(error);
        throw error;
      }
    }),
  );
  guard();
  routes.verify();
  const validate = () =>
    validateBatchLegs(current.events.slice(offset), legs, checkBridge);
  validate();
  const expected = (r, i, dispatch) => {
    const consent = legs[i].outcome === "consent";
    requireCheck(
      consent
        ? r?.status === "passed"
        : r?.status === "blocked" &&
            r.reason ===
              (dispatch ? "missing_booking_receipt" : "booking_rejected"),
      "batch_decision",
    );
  };
  dialogs.forEach((d, i) => expected(d.booked, i, false));
  const positive = legs.findIndex((l) => l.outcome === "consent");
  requireCheck(positive >= 0, "missing_consent");
  const final = await waitFor(
    async () => {
      const status = await current.pbxInventory(signal);
      return status?.channels === 0 && status.bridges === 0 && status;
    },
    "batch_still_active",
    signal,
  );
  const calls = legs.filter(
    (leg) => !leg.caller.some((event) => event.type === "ended"),
  ).length;
  requireCheck(calls === 0, "live_caller");
  saveBatchEvents(
    batch,
    legs.map((l) => l.caller),
    { ...final, calls },
  );
  return {
    booked: dialogs[positive].booked,
    async verifyDispatch(dispatchSignal) {
      const results = await finishAll(
        dialogs.map((d) => d.verifyDispatch(dispatchSignal)),
      );
      results.forEach((r, i) => expected(r, i, true));
      guard();
      routes.verify();
      validate();
      requireCheck(
        !current.gap && (await current.emptyPbx(dispatchSignal)),
        "batch_cleanup",
      );
      return results[positive];
    },
  };
}

// The isolated peer may ask the Worker for a tool only after receiving the
// corresponding PCMU on this same connection. The Worker owns execution,
// permissions, the reservation poll and the PBX leg.
async function observeTransfer({
  context,
  run,
  fixture,
  modules,
  line,
  peer,
  seat,
  proof,
  wait,
  api,
  frames,
}) {
  const { plan, trace, hashId } = context;
  const notes = peer.state.notes;
  const heard = async (turn) => {
    // The reservation can precede the end of the assistant's prompt. Wait
    // for this clip to finish before starting the peer's silence window.
    await wait(
      () =>
        line.diagnostics().played.some((p) => p.sha256 === turn.pcmu_sha256),
      "trigger_not_played",
      18_000,
    );
    return wait(
      () => notes.find((n) => n.type === "heard" && n.clip === turn.key),
      "trigger_unheard",
    );
  };
  const first = await heard(plan.turns[0]);
  const session = first.session;
  session.call("request_handoff", {
    initiated_by: "customer_request",
    reason_summary: "Synthetic isolated call",
    customer_goal: "Synthetic route assistance",
  });
  const result = async (name) => {
    const note = await wait(
      () =>
        notes.find(
          (n) =>
            n.type === "result" &&
            n.session === session &&
            n.call?.name === name,
        ),
      "missing_trigger_tool",
    );
    requireCheck(
      note.output.outcome === "ok" && note.output.data?.handoff_ref,
      "trigger_tool_refused",
    );
    return note.output.data;
  };
  const request = await result("request_handoff");
  const repository = new modules.VoiceHandoffQueueRepository(run.database);
  const queue = new modules.VoiceHandoffQueueService(repository);
  const read = async () => {
    const row = await repository.find(request.handoff_ref);
    requireCheck(
      row &&
        row.voiceSessionId === proof.voiceSessionId &&
        row.callId === proof.callId &&
        row.resourceScopeId === fixture.scopeId &&
        row.target === fixture.handoffQueueTarget,
      "foreign_trigger_queue",
    );
    return row;
  };
  requireCheck((await read()).status === "queued", "trigger_not_queued");
  const claim = await queue.claimSession({
    callId: proof.callId,
    operatorId: fixture.agentId,
  });
  requireCheck(
    claim?.handoffId === request.handoff_ref && claim.status === "assigned",
    "foreign_trigger_claim",
  );
  const reserved = await wait(
    () => line.recording().find((e) => e.type === "handoff_requested"),
    "missing_trigger_reservation",
  );
  await wait(() => seat.seen("ringing"), "missing_trigger_ring");
  const ringing = await read();
  requireCheck(
    trace.seatChannel &&
      ringing.status === "bridging" &&
      ringing.assignedAgentId === fixture.agentId &&
      reserved.ownerIdHash === hashId("owner", fixture.agentId) &&
      reserved.attemptIdHash ===
        hashId(
          "handoff_attempt",
          request.handoff_ref + "/" + ringing.bridgeAttempts,
        ),
    "foreign_trigger_reservation",
  );
  trace.transfer = {
    attempt: reserved.attemptIdHash,
    lease: reserved.leaseIdHash,
    ringing: true,
    queue: ringing.status,
  };
  if (plan.case_id === "VA-H11")
    return context.observations.callback.run({
      context,
      request,
      reserved,
      reservation: api.reservation(),
      heard,
      session,
      peer,
      seat,
      wait,
      line,
      frames,
    });
  if (plan.case_id === "VA-H06") {
    const withdrawal = await heard(plan.turns[1]);
    requireCheck(
      withdrawal.session === session && withdrawal.atMs >= reserved.atMs,
      "foreign_trigger_withdrawal",
    );
    session.call("cancel_handoff", { handoff_ref: request.handoff_ref });
    const reply = await result("cancel_handoff");
    const cancelled = await read();
    const event = line.recording().find((e) => e.type === "handoff_withdrawn");
    requireCheck(
      reply.handoff_ref === request.handoff_ref &&
        reply.status === "cancelled" &&
        cancelled.status === "cancelled" &&
        cancelled.handoffStatus === "cancelled" &&
        cancelled.assignedAgentId === null &&
        event?.attemptIdHash === reserved.attemptIdHash &&
        event.atMs >= withdrawal.atMs,
      "trigger_withdrawal_failed",
    );
    await wait(() => seat.seen("ended"), "trigger_seat_not_released");
    trace.transfer.withdrawn = event.atMs;
    trace.transfer.queue = cancelled.status;
  }
  requireCheck(!seat.seen("answered"), "unexpected_trigger_takeover");
}

// Keep the trigger's existing 25 ms poll and health checks. The extra journal
// read is diagnostic only. Sample at most once a second while still pending.
export async function waitForTriggerArchive({
  wait,
  signal,
  trace,
  modules,
  run,
  session,
  brandId,
  apiCallId,
  recording,
  events,
  channel,
  callId,
  capture,
}) {
  const limit = 8000;
  const deadline = performance.now() + limit;
  let nextSample = 0,
    sampling = false,
    generation = 0,
    closureSeen,
    snapshot,
    observedEvents;
  // Do not wait for the diagnostic query on the settlement path. Only one
  // probe may be in flight. Invalidate it on a leg mismatch or on exit.
  async function sample(generationAtStart) {
    sampling = true;
    let seen;
    try {
      const journal = await new modules.VoiceBookingRepository(
        run.database,
      ).readRecordingContinuation(session);
      seen = Boolean(
        recordingClosure(
          journal,
          session,
          recording.leg,
          brandId,
          apiCallId,
          recording,
        ),
      );
    } catch {
      // A failed query or foreign cutoff is not an empty journal.
      seen = undefined;
    } finally {
      sampling = false;
    }
    if (
      generation === generationAtStart &&
      !signal.aborted &&
      performance.now() < deadline
    )
      closureSeen = seen;
  }
  try {
    return await wait(
      async () => {
        if (performance.now() >= deadline) return false;
        observedEvents = Array.isArray(events) ? events.slice() : undefined;
        const s = await modules.readSettlement(run, session);
        signal.throwIfAborted();
        if (performance.now() >= deadline) return false;
        if (s.report.recording === "completed") return s;
        if (s.legId !== recording.leg) {
          generation++;
          snapshot = undefined;
          closureSeen = undefined;
          return false;
        }
        if (!sampling && performance.now() >= nextSample) {
          nextSample = performance.now() + 1000;
          void sample(generation);
        }
        signal.throwIfAborted();
        if (performance.now() < deadline)
          snapshot = recordingSnapshot(undefined, s.report, s.evidenceRef);
        return false;
      },
      "missing_trigger_archive",
      limit,
    );
  } catch (error) {
    if (error?.code === "missing_trigger_archive" && !signal.aborted) {
      let call;
      try {
        const c = capture();
        if (c?.callId === callId) call = c;
      } catch {
        // Keep the first failure even if the closed capture cannot be read.
      }
      trace.pairedObservation = pairedObservation(
        call,
        observedEvents,
        channel,
        recording.asteriskId,
        snapshot && { ...snapshot, closureSeen },
        {
          createdAt: recording.createdAt,
          protocolId: recording.protocolId ?? callId,
        },
      );
    }
    throw error;
  } finally {
    generation++;
  }
}

async function runTriggerDialog({
  context,
  run,
  fixture,
  modules,
  current,
  system,
  directory,
  profile,
  baseline,
  signal,
}) {
  const {
    createScenarioCall,
    auditScenario,
    triggerApi,
    triggerReaders,
    reservedSeat,
  } = await import("./scenario-triggers.mjs");
  const { startSeat } = await import("../scenario/api-seat.mjs");
  const { matchesHeardNoticeAudio } = await import("../scenario/ua-caller.mjs");
  const { plan, clock, callId, hashId, trace } = context;
  const callback = context.observations.callback;
  const transfer = ["VA-H06", "VA-H07", "VA-H11"].includes(plan.case_id);
  const root =
    directory + "/" + plan.case_id + (trace.race ? "-" + trace.race : "");
  mkdirSync(root, { mode: 0o700 });
  const pcap = root + "/call.pcap";
  const events = [];
  const controller = new AbortController();
  const active = AbortSignal.any([signal, controller.signal]);
  const { rtp } = loopbackCallerPorts(0);
  const [notice, disclosure] = Array.from(
    current.notices,
    ([sha256, audio]) => ({ sha256, audio }),
  );
  const schema = createRequire(
    new URL("../../../../apps/api/package.json", import.meta.url),
  )("@drts/contracts").voicePbxRecordedDisclosureSchema;
  let peer,
    seat,
    capture,
    links,
    observedNotice,
    proof,
    trigger,
    api,
    connected,
    detach,
    detachDisclosure,
    primaryError,
    failed;
  const fail = (error) => {
    failed ??= error;
    controller.abort();
  };
  const wait = (read, code, ms) =>
    waitFor(
      () => {
        requireCheck(!current.gap, "trigger_ari_gap");
        requireCheck(!peer?.state.failed, "trigger_peer_failed");
        requireCheck(!failed, "trigger_interrupted");
        dialog.healthy();
        return read();
      },
      code,
      active,
      ms,
    );
  const before = await modules.triggerDb.countEffects(run);
  trace.before = await modules.effects(run);
  async function readRow() {
    const row = await modules.triggerDb.readCall(
      run,
      fixture.providerAccountId,
      links.caller,
    );
    requireCheck(
      row &&
        row.sessionId === proof.disclosure.voiceSessionId &&
        row.callId === proof.disclosure.callId &&
        row.carrierLegId === proof.disclosure.carrierLegId,
      "foreign_trigger_call",
    );
    return row;
  }
  const dialog = createScenarioCall(context, {
    directory: root,
    signal: active,
    expectedSession() {
      requireCheck(
        !current.gap && peer.state.ready && !peer.state.failed,
        "trigger_connection_lost",
      );
      return hashId("session", proof.disclosure.voiceSessionId);
    },
    handoff: { queueId: fixture.handoffQueueTarget, ringTimeoutMs: 20_000 },
    async readReceipt({
      sessionId,
      operationRef,
      proposalRef,
      confirmationId,
      data,
    }) {
      if (callback)
        return callback.callbackReceipt({
          sessionId,
          operationRef,
          proposalRef,
          confirmationId,
          data,
        });
      const row = await readRow();
      if (
        row.sessionId === sessionId &&
        row.operationRef === operationRef &&
        row.receiptStatus === "succeeded" &&
        (!proposalRef || row.proposalRef === proposalRef) &&
        (!confirmationId || row.confirmationId === confirmationId)
      )
        return { operationRef, receiptId: row.receiptId };
    },
    readPendingBooking: ({ channelId }) =>
      channelId === links.caller ? readRow() : undefined,
    judge(audio) {
      if (!connected || !audio) return;
      const marker = peer.state.notes.find(
        (n) => n.type === "spoke" && n.prompt === "other",
      );
      if (!marker || (!callback && plan.case_id !== "VA-H06")) return;
      const bytes = readFileSync(audio.path);
      requireCheck(
        digestBytes(bytes) === audio.sha256 &&
          matchesHeardNoticeAudio(bytes, marker.audio).matched,
        "unknown_trigger_prompt",
      );
      trace.prompt = audio.sha256;
      return callback ? "VA-H11/requestCallback" : "VA-H06/withdrawHandoff";
    },
  });
  const { line, ua, frames, clips } = dialog;
  const observe = () => readRecordingEvidence(run, fixture, links.caller);
  let business;
  try {
    requireCheck(
      !current.triggerAri && (await current.emptyPbx(active)),
      "active_trigger_line",
    );
    current.triggerAri = (text) => {
      try {
        const event = JSON.parse(text);
        events.push(event);
        if (
          reservedSeat(
            event,
            api?.reservation(),
            proof?.disclosure,
            fixture,
            links?.caller,
          )
        ) {
          requireCheck(
            transfer && event.asterisk_id === ENTITY_ID && !trace.seatChannel,
            "unexpected_trigger_seat",
          );
          trace.seatChannel = hashId("channel", event.channel.id);
        } else {
          line.observeAri(text);
          dialog.healthy();
        }
      } catch (error) {
        fail(error);
      }
    };
    detach = current.observer.onVoice((...input) => api.observe(...input));
    detachDisclosure = current.observer.onDisclosure(async (exchange) => {
      try {
        const stored = await observe();
        const received = bookingDisclosure(exchange, stored.disclosure, schema);
        requireCheck(
          !proof &&
            received?.applied === true &&
            received.deduped === false &&
            isDeepStrictEqual(stored.notice, observedNotice) &&
            stored.disclosure.audioSha256 === disclosure.sha256 &&
            stored.consent.channelId === links.caller &&
            stored.consent.digit === "1",
          "trigger_disclosure",
        );
        proof = stored;
      } catch (error) {
        fail(error);
        throw error;
      }
    });
    if (transfer) {
      seat = startSeat(clock, callback ? root : undefined);
      await seat.until("listening", 4000);
    }
    // Reuse the loopback peer, including its PCMU recogniser and separate
    // consent connection. Only the business socket may advance this source.
    peer = await listenBooking({
      hasDisclosure: () => Boolean(proof),
      key: current.workerEnv.VOICE_MEDIA_INTERNAL_KEY,
      profile,
      clips,
      script: callback
        ? { consent: plan.turns[2].key }
        : plan.ending
          ? {
              request: plan.turns[0].key,
              consent: plan.turns[1].key,
              stops: { pickup: "松壽路20號", dropoff: "南港軟體園區二期" },
            }
          : {},
      now: clock.now,
      makeTools() {
        const main = proof && !business;
        if (main) business = true;
        const source = modules.createNativeToolEvidenceConnection(
          "openai",
          clock.now,
        );
        const collector = callback ? callback.wire.attach(source) : source;
        const project = modules.createNativeProviderProjection(
          "openai",
          (event) => {
            if (!main) return;
            if (event.event_type === "provider_connected") connected = event;
            else if (event.event_type === "arguments_complete")
              line.observeProvider(event);
          },
        );
        return {
          ...collector,
          hook(phase, data) {
            project(phase, data);
            collector.hook(phase, data);
          },
        };
      },
      checkSession: (session) =>
        requireCheck(
          isDeepStrictEqual(
            sessionContent(session, modules.formatTaipeiCurrentTimeContext),
            baseline.content,
          ),
          "session_drift",
        ),
    });
    capture = startCapture(system, pcap, 0);
    let listening = false;
    capture.stderr.on("data", (chunk) => {
      if (chunk.toString().includes("listening on lo")) listening = true;
    });
    capture.on("error", fail);
    await wait(() => listening, "trigger_capture_timeout", 2000);
    trigger = dialog.start();
    api = triggerApi({
      context,
      line,
      healthy: dialog.healthy,
      trigger,
      readCall: readRow,
      query: (...args) => run.database.query(...args),
      wait,
      onFailure: fail,
    });
    // Observe rejections even when setup fails before the next await.
    trigger.done.then((result) => {
      trace.reason = result.reason;
      trace.gaps = result.gaps;
      if (result.reason !== "triggers_complete" || result.rejections.length) {
        trace.rejections = result.rejections.map((r) => r.code);
        fail(
          Object.assign(Error("trigger_incomplete"), {
            code: "trigger_incomplete",
          }),
        );
      }
    }, fail);
    await wait(() => {
      if (events.filter((e) => e.type === "ChannelEnteredBridge").length >= 2)
        links = checkBridge(events, callId);
      return links && frames.some((f) => f.type === "answered");
    }, "trigger_setup");
    await wait(() => {
      const packets = readUdpDatagrams(wholeRecords(readFileSync(pcap)));
      return (
        isDeepStrictEqual(
          packetProfile(packets, callId, 0),
          baseline.audioProfile,
        ) &&
        packets.some(
          (p) => p.to === rtp && decodeRtpPacket(p.payload)?.payloadType === 0,
        )
      );
    }, "trigger_no_rtp");
    const consent = await completeDtmf({
      ua,
      callId,
      frames,
      wait,
      events,
      channelId: links.caller,
      notice: {
        ...notice,
        read: async () => {
          observedNotice = (await observe()).notice;
          return observedNotice;
        },
      },
      disclosure,
      signal: active,
    });
    trace.consent = consent;
    await wait(
      () => proof && connected && peer.state.ready,
      "trigger_session_ready",
    );
    const session = proof.disclosure.voiceSessionId;
    const recording = pinRecording(links.caller, session, { events, proof });
    const initial = await readRow();
    requireCheck(
      initial.sessionId === session &&
        !initial.confirmationId &&
        !initial.orderId,
      "trigger_session_binding",
    );
    if (callback) await callback.originalContact(initial);
    line.observeProvider(connected);
    const first = trigger.commands()[0];
    requireCheck(
      first?.sessionIdHash === hashId("session", session),
      "foreign_trigger_session",
    );
    trace.sessionIdHash = first.sessionIdHash;
    trace.channel = hashId("channel", links.caller);
    trace.bridge = hashId("bridge", links.bridge);
    if (transfer)
      await observeTransfer({
        context,
        run,
        fixture,
        modules,
        line,
        peer,
        seat,
        proof: proof.disclosure,
        api,
        frames,
        wait,
      });
    const result = await trigger.done;
    active.throwIfAborted();
    await wait(
      () =>
        line.diagnostics().played.length ===
        result.commands.filter((c) => c.type === "play").length,
      "trigger_not_played",
    );
    if (!plan.ending)
      await wait(
        () =>
          clips.every((c) =>
            peer.state.notes.some(
              (n) =>
                n.type ===
                  (callback && c.id === plan.turns[2].key
                    ? "judged"
                    : "heard") && n.clip === c.id,
            ),
          ),
        "trigger_unheard",
      );
    dialog.hangup();
    await wait(
      () => frames.some((f) => f.type === "ended"),
      "missing_trigger_bye",
      5000,
    );
    if (seat) await wait(() => seat.seen("ended"), "trigger_seat_not_released");
    await wait(
      async () =>
        !peer.open() &&
        (await current.emptyPbx(active)) &&
        (await carrierEnded(run, fixture, links.caller, session)),
      "trigger_cleanup_timeout",
    );
    await delay(300, undefined, { signal: active });
    await finish(capture);
    capture = null;
    const bytes = readFileSync(pcap);
    const captured = readBookingCapture(bytes, 0);
    requireCheck(
      captured.callId === callId && !current.gap,
      "foreign_trigger_media",
    );
    trace.pcap = digestBytes(bytes);
    trace.callerPackets = captured.caller.packets;
    trace.byeMs = captured.endedMs - captured.inviteMs;
    dialog.played(result);
    async function readRecording() {
      const state = await waitForTriggerArchive({
        wait,
        signal: active,
        trace,
        modules,
        run,
        session,
        brandId: fixture.brandId,
        apiCallId: proof.disclosure.callId,
        recording,
        events,
        channel: links.caller,
        callId,
        capture: () => readCall(bytes, 0),
      });
      requireCheck(
        state.legId === proof.disclosure.carrierLegId &&
          state.evidenceRef &&
          !state.report.recording_error &&
          (!plan.ending || state.report.order_bound === true),
        "foreign_trigger_archive",
      );
      const journal = await new modules.VoiceBookingRepository(
        run.database,
      ).readRecordingContinuation(session);
      const { endedAt, endMs } = journal.find(
        (e) => e.kind === "closure",
      ).payload;
      const close = {
        voiceSessionId: session,
        pbxCarrierLegId: state.legId,
        endedAt,
        endMs,
      };
      trace.recording = await readPairedRecording({
        modules,
        objects: current.recordingStore.objects,
        journal,
        brandId: fixture.brandId,
        disclosure: proof.disclosure,
        audio: disclosure.audio,
        recordingRefSha256: digestBytes(state.evidenceRef),
        closureSha256: digestBytes(JSON.stringify(close)),
      });
      if (callback)
        saveRecording(
          root,
          journal,
          current.recordingStore.objects,
          trace.recording,
        );
      return { callIdHash: line.callIdHash, archived: true };
    }
    // The Worker seals a recording after the hangup. Dial the next case only
    // once this one is sealed, or its late requests reach the wrong call.
    if (!plan.ending) await readRecording();
    if (callback) {
      callback.pairedRecording(trace.recording, {
        ends: events.filter(
          (e) => e.type === "StasisEnd" && e.channel?.id === links.caller,
        ),
        ...proof,
      });
      await callback.closed();
    }
    if (plan.ending) {
      const readers = triggerReaders({
        context,
        run,
        fixture,
        modules,
        channel: links.caller,
        proof: proof.disclosure,
        before,
        readCall: readRow,
        replay: api.replay,
        async readMediaStop() {
          const packets = readUdpDatagrams(bytes);
          return {
            lastCallerMs: packets.findLast((d) => d.from === rtp)?.atUs / 1000,
            lastAssistantMs: packets.findLast((d) => d.to === rtp)?.atUs / 1000,
            byeMs: readCall(bytes, 0).byeUs / 1000,
          };
        },
        readRecording,
      });
      await auditScenario(context, result, readers);
    } else
      requireCheck(
        isDeepStrictEqual(await modules.effects(run), {
          ...trace.before,
          consumed: trace.before.consumed + (trace.callback?.scheduled ?? 0),
        }),
        "trigger_unexpected_effect",
      );
  } catch (error) {
    primaryError = failed ?? error;
    trace.events = line
      .recording()
      .map(({ type, atMs, name, outcome, status }) => ({
        type,
        atMs,
        name,
        outcome,
        status,
      }));
    trace.notes = peer?.state.notes.map((n) => ({
      type: n.type,
      clip: n.clip,
      atMs: n.atMs,
    }));
    trace.frames = frames.map(({ type, atMs }) => ({ type, atMs }));
    trace.source = line.diagnostics().failure;
    throw primaryError;
  } finally {
    controller.abort();
    dialog.hangup();
    const closed = await Promise.allSettled([
      trace.dialed
        ? ua.exited.then((exit) =>
            requireCheck(exit.code === 0, "trigger_ua_exit"),
          )
        : null,
      seat
        ?.close()
        .then((exit) => requireCheck(exit.code === 0, "trigger_seat_exit")),
      peer?.close(),
      callback?.dispose(),
      capture ? finish(capture) : null,
    ]);
    detach?.();
    detachDisclosure?.();
    current.triggerAri = undefined;
    // Record the outcome first: the check below may throw.
    trace.released = closed.every((r) => r.status === "fulfilled");
    checkRelease(closed, primaryError, "trigger_release");
  }
}
