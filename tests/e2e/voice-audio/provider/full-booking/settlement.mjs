// What happens to a call after the caller hung up. The Worker closes, stores
// and finalizes the recording, and the API binds it and dispatches the order.
// Nothing here writes: it waits for the database, then compares the stored
// recording with what was really said on the call.
import { createHash } from "node:crypto";
import { ulawToPcm16Le } from "../../sip-to-llm-sim/audio-synth.mjs";
import { until } from "./conversation.mjs";
import { digitTone } from "./keypad.mjs";
import { scheduledDispatchExpectation } from "./policy.mjs";

// The Worker has 12 s to read the capture and 5 s to repeat its closure. The
// API polls and repeats its work with growing pauses of up to 16 s.
export const settleMs = 60_000;
export const noticeDigit = "1";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Hear the whole notice, then press the key it asks for. The PBX must have
 * reported the end of the notice, as an earlier key is no consent to it. */
export async function consentToRecording({
  rx,
  queue,
  playback,
  recorder,
  notice,
  report,
  signal,
}) {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  report.stage = "recording_notice";
  await until(
    bounded,
    () =>
      recorder.state.noticeEndedAt !== null &&
      playback.drained &&
      rx.since(0).includes(notice.bytes),
  );
  report.stage = "recording_consent";
  queue.push(...digitTone(noticeDigit));
  await until(bounded, () => {
    if (recorder.state.refused) throw Error("recording_refused");
    return recorder.capture;
  });
}

// The recorder may put a pause between two packets, so compare the samples
// that carry sound. 16-bit samples must also match at a sample boundary.
function sounding(pcm) {
  const kept = [];
  for (let i = 0; i < pcm.length; i += 2)
    if (pcm.readInt16LE(i) !== 0) kept.push(pcm.subarray(i, i + 2));
  return Buffer.concat(kept);
}
export function contains(recording, ulaw) {
  const whole = sounding(recording);
  const part = sounding(Buffer.from(ulawToPcm16Le(ulaw)));
  if (!part.length) return false;
  for (let at = whole.indexOf(part); at >= 0; at = whole.indexOf(part, at + 1))
    if (at % 2 === 0) return true;
  return false;
}

/** Compares the stored objects with the capture and with the call itself. */
export function describeRecording({
  recorder,
  objects,
  evidenceRef,
  notice,
  answer,
  readback,
}) {
  const { final, state } = recorder;
  const row = {
    media_path: "ari_loopback",
    source: "test_harness_capture",
    asterisk_evidence: false,
    notice_sha256: notice.sha256,
    consent_keys: state.digits.length,
    captured_ms: final?.endMs ?? null,
    captured_sha256: final ? digest(final.raw) : null,
    packets: null,
    stored_segments: 0,
    stored_matches_capture: false,
    manifest_sha256: null,
    manifest_lists_segments: false,
    answer_recorded: false,
    summary_recorded: false,
    notice_recorded: null,
    verified: false,
  };
  if (!final) return row;
  row.packets = {
    caller: recorder.capture.inbound.packets,
    system: recorder.capture.outbound.packets,
    caller_silence_filled_ms: recorder.capture.inbound.silentMs,
  };
  const segments = objects.filter(
    ({ metadata }) => metadata["x-amz-meta-source"] === "recording_fork",
  );
  const stored = (channel) =>
    Buffer.concat(
      segments
        .filter((item) => item.metadata["x-amz-meta-channel"] === channel)
        .sort(
          (a, b) =>
            Number(a.metadata["x-amz-meta-startms"]) -
            Number(b.metadata["x-amz-meta-startms"]),
        )
        .map(({ body }) => body),
    );
  const inbound = stored("inbound");
  const outbound = stored("outbound");
  row.stored_segments = segments.length;
  row.stored_matches_capture =
    inbound.equals(final.inbound) && outbound.equals(final.outbound);
  const manifest = objects.find(({ key }) => key === evidenceRef);
  if (manifest) {
    row.manifest_sha256 = digest(manifest.body);
    const listed = JSON.parse(manifest.body.toString()).segments;
    row.manifest_lists_segments =
      listed.length === segments.length &&
      segments.every((item) =>
        listed.some(
          (entry) =>
            entry.objectKey === item.key &&
            entry.objectVersion === item.versionId &&
            entry.checksum === digest(item.body),
        ),
      );
  }
  row.answer_recorded = contains(inbound, answer);
  row.summary_recorded = contains(outbound, readback);
  row.notice_recorded = contains(outbound, notice.bytes);
  row.verified =
    row.stored_matches_capture &&
    row.manifest_lists_segments &&
    row.answer_recorded &&
    row.summary_recorded &&
    !row.notice_recorded;
  return row;
}

export async function settle({
  run,
  fixture,
  live,
  report,
  recorder,
  objects,
  notice,
  answer,
  signal,
  store,
  timeoutMs = settleMs,
  lifecycle = null,
  dispatchExpectation = scheduledDispatchExpectation,
}) {
  const scenario = report.scenario;
  const booked = scenario === "B01" || scenario === "B02";
  const needsDispatch =
    scenario === "B01" ||
    (scenario === "B02" && dispatchExpectation === "immediate_offer");
  const started = performance.now();
  const row = (report.settlement = {
    recording: null,
    recording_attempts: null,
    recording_error: null,
    dispatch: null,
    dispatch_attempts: null,
    dispatch_error: null,
    order_bound: null,
    session_open: null,
    waited_ms: null,
  });
  report.stage = "recording_final";
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let last;
  try {
    last = await until(bounded, async () => {
      const state = await store.readSettlement(run, live.mediaSession);
      Object.assign(row, state.report);
      row.waited_ms = Math.round(performance.now() - started);
      // Neither job is ever taken up again from these two states.
      for (const status of [row.recording, row.dispatch])
        if (status === "failed" || status === "dead_letter")
          throw Error("work_failed");
      if (row.recording !== "completed" || !state.evidenceRef) return;
      if (needsDispatch && row.dispatch !== "completed") return;
      if (booked && !row.order_bound) return;
      return state;
    });
  } catch (error) {
    report.stall_code ??=
      row.recording !== "completed"
        ? "recording_not_finalized"
        : "dispatch_not_completed";
    throw error;
  } finally {
    report.recording = describeRecording({
      recorder,
      objects,
      evidenceRef: last?.evidenceRef,
      notice,
      answer,
      readback: live.readback ?? Buffer.alloc(0),
    });
  }
  if (scenario === "B01-reject") return;
  if (scenario === "B01") {
    report.stage = "createdBooking";
    const slot = await store.readSlot(
      run,
      fixture,
      live.channel,
      live.booking.presented,
    );
    report.booking = await store.offered(
      run,
      fixture,
      slot,
      live.booking.presentation,
      {
        voiceSessionId: live.mediaSession,
        pbxCarrierLegId: last.legId,
        endedAt: recorder.final.endedAt,
        endMs: recorder.final.endMs,
      },
    );
    return;
  }
  if (scenario === "B02") {
    report.stage = "readScheduledBooking";
    const result = await store.readScheduledBooking(run, fixture, {
      channel: live.channel,
      presented: live.booking.presented,
      presentation: live.booking.presentation,
      hangup: {
        voiceSessionId: live.mediaSession,
        pbxCarrierLegId: last.legId,
        endedAt: recorder.final.endedAt,
        endMs: recorder.final.endMs,
      },
      expectedPickupAt: lifecycle.b02PickupAt,
      dispatchExpectation,
    });
    report.booking = result.summary;
    return {
      orderId: result.orderId,
      orderVersion: result.orderVersion,
      orderStatus: result.orderStatus,
      b02ProposalRef: result.proposalRef,
      taskId: result.taskId,
      dispatchResources: result.dispatchResources ?? null,
      dispatchExpectation,
      pickupAt: result.pickupAt,
      reservationWindowEnd: result.reservationWindowEnd,
      passengerHash: result.passengerHash,
      orderImmutableHash: result.orderImmutableHash,
      holdStatus: result.holdStatus,
      holdId: result.holdId,
      holdExpiresAt: result.holdExpiresAt,
      orderSnapshot: result.orderSnapshot,
    };
  }
  if (scenario === "B03") {
    report.stage = "readChangedBooking";
    const result = await store.readChangedBooking(run, fixture, {
      channel: live.channel,
      presented: live.booking.presented,
      presentation: live.booking.presentation,
      previousOrderId: lifecycle.orderId,
      previousOrderVersion: lifecycle.orderVersion,
      previousProposalRef: lifecycle.b02ProposalRef,
      previousHold: lifecycle.holdId
        ? {
            holdId: lifecycle.holdId,
            holdExpiresAt: lifecycle.holdExpiresAt,
          }
        : undefined,
      previousOrder: lifecycle.orderSnapshot,
      previousDispatch: lifecycle.dispatchResources ?? null,
      expectedPickupAt: lifecycle.b03PickupAt,
      dispatchExpectation,
      requireCrossCallGrant: true,
    });
    report.change = result.summary;
    return {
      orderVersion: result.orderVersion,
      orderStatus: result.orderStatus,
      dispatchResources:
        result.dispatchResources ?? lifecycle.dispatchResources ?? null,
      dispatchExpectation,
      pickupAt: result.pickupAt,
      reservationWindowEnd: result.reservationWindowEnd,
      passengerHash: result.passengerHash,
      orderImmutableHash: result.orderImmutableHash,
      holdStatus: result.holdStatus,
      holdId: result.holdId,
      holdExpiresAt: result.holdExpiresAt,
      orderSnapshot: result.orderSnapshot,
    };
  }
  if (scenario === "C01-B04") {
    report.stage = "readCancelledBooking";
    const result = await store.readCancelledBooking(run, fixture, {
      channel: live.channel,
      presented: live.booking.presented,
      presentation: live.booking.presentation,
      previousOrderId: lifecycle.orderId,
      previousOrderVersion: lifecycle.orderVersion,
      previousOrder: lifecycle.orderSnapshot,
      previousPickupAt: lifecycle.pickupAt,
      previousWindowEnd: lifecycle.reservationWindowEnd ?? null,
      previousHold: lifecycle.holdId
        ? {
            holdId: lifecycle.holdId,
            holdExpiresAt: lifecycle.holdExpiresAt,
          }
        : undefined,
      previousDispatch: lifecycle.dispatchResources ?? null,
      dispatchExpectation,
      requireCrossCallGrant: true,
    });
    report.cancel = result.summary;
    return {
      orderVersion: result.orderVersion,
      orderStatus: result.orderStatus,
      pickupAt: result.pickupAt,
      passengerHash: result.passengerHash,
    };
  }
}
