import { createHash } from "node:crypto";
import { VoiceConfirmationController } from "../dialogue/confirmation/confirmation-controller";
import type { PbxPlaybackFence } from "../pbx/external-media-socket";
import type { PbxGateway } from "../pbx/pbx-gateway";
import type {
  PbxCarrierDtmfEvent,
  PbxRecordingNoticeTime,
} from "../pbx/stasis-call-controller";
import type {
  NativeVoiceReadbackOutput,
  NativeVoiceReadbackPlayer,
} from "./native-voice-route";
import type { NativeBookingReceiptRenderer } from "./native-booking-output";
import type { PbxBookingReceipt, VoiceApiClient } from "./voice-api-client";

type ReadbackPbx = Pick<
  PbxGateway,
  | "capturePlaybackFence"
  | "awaitRecordingNoticeBoundary"
  | "isRecordingNoticeCurrent"
  | "flush"
> & {
  on(
    event: "call.carrier_dtmf",
    listener: (event: PbxCarrierDtmfEvent) => void,
  ): unknown;
  off(
    event: "call.carrier_dtmf",
    listener: (event: PbxCarrierDtmfEvent) => void,
  ): unknown;
  controller: Pick<
    PbxGateway["controller"],
    "bookingPlaybackContext" | "observeRecordingNoticeTime"
  >;
};

export type CarrierReadback = {
  plan: NativeVoiceReadbackOutput["plan"];
  binding: NativeVoiceReadbackOutput["binding"];
  captureId: string;
  audioSha256: string;
  frames: readonly Uint8Array[];
  start: PbxRecordingNoticeTime;
  completed: PbxRecordingNoticeTime & { markerId: string };
  answer: PbxCarrierDtmfEvent;
};

export function createPbxBookingReadbackPlayer(
  gateway: ReadbackPbx,
  api: Pick<VoiceApiClient, "getSession">,
  onCarrierAnswer: (
    readback: CarrierReadback,
    signal: AbortSignal,
  ) => Promise<PbxBookingReceipt | void>,
  renderReceipt?: NativeBookingReceiptRenderer,
): NativeVoiceReadbackPlayer {
  return async ({ plan, frames, binding }, transmit, signal) => {
    const { sessionId } = binding;
    const carrier = gateway.controller.bookingPlaybackContext(sessionId);
    if (!carrier?.disclosureReady) return;

    const isSessionCurrent = async () => {
      signal.throwIfAborted();
      const { session } = await api.getSession(sessionId, signal);
      signal.throwIfAborted();
      return (
        session.voiceSessionId === sessionId &&
        session.controlOwner === "ai" &&
        typeof session.dialogState === "string" &&
        session.dialogState !== "closed" &&
        session.confirmationState === "readback_playing" &&
        session.pendingInput === false &&
        session.resourceScopeId === binding.resourceScopeId &&
        session.routeProfileVersion === binding.routeProfileVersion &&
        session.leaseEpoch === binding.leaseEpoch &&
        session.sessionVersion === binding.sessionVersion &&
        session.inputEpoch === binding.inputEpoch &&
        session.lastAppliedControlSequence === binding.controlSequence
      );
    };
    const isSameCarrier = (
      observed: Pick<
        PbxRecordingNoticeTime,
        "carrierChannelId" | "carrierLegId"
      >,
    ) =>
      observed.carrierChannelId === carrier.carrierChannelId &&
      observed.carrierLegId === carrier.carrierLegId;
    const isCarrierCurrent = () => {
      const current = gateway.controller.bookingPlaybackContext(sessionId);
      return (
        !!current?.disclosureReady &&
        current.captureId === carrier.captureId &&
        isSameCarrier(current)
      );
    };

    if (!(await isSessionCurrent()) || !isCarrierCurrent()) return;
    let fence: PbxPlaybackFence | undefined;
    let start: PbxRecordingNoticeTime | undefined;
    let completed: CarrierReadback["completed"] | undefined;
    let wake: (() => void) | undefined;
    const answers: PbxCarrierDtmfEvent[] = [];
    const remember = (event: PbxCarrierDtmfEvent) => {
      if (
        event.sessionId !== sessionId ||
        event.carrierChannelId !== carrier.carrierChannelId ||
        event.carrierLegId !== carrier.carrierLegId ||
        !event.asteriskId ||
        !event.sourceEventId ||
        !Number.isSafeInteger(event.durationMs) ||
        event.durationMs < 1 ||
        answers.some(
          (candidate) => candidate.sourceEventId === event.sourceEventId,
        )
      )
        return;
      if (answers.length >= 16) return;
      answers.push(event);
      wake?.();
    };
    const isPlaybackCurrent = () =>
      !!fence &&
      isCarrierCurrent() &&
      gateway.isRecordingNoticeCurrent(sessionId, fence);
    const controller = new VoiceConfirmationController({
      play: async (_plan, controllerSignal) => {
        const playbackSignal = AbortSignal.any([signal, controllerSignal]);
        fence = gateway.capturePlaybackFence(sessionId);
        start = await gateway.controller.observeRecordingNoticeTime(
          sessionId,
          carrier.carrierLegId,
          playbackSignal,
        );
        playbackSignal.throwIfAborted();
        if (
          !isSameCarrier(start) ||
          !start.asteriskId ||
          !isPlaybackCurrent() ||
          !Number.isFinite(Date.parse(start.occurredAt))
        )
          throw new Error("voice_readback_carrier_changed");
        for (const frame of frames) {
          if (!isPlaybackCurrent())
            throw new Error("voice_readback_carrier_changed");
          await transmit(frame, playbackSignal);
        }
        const boundary = await gateway.awaitRecordingNoticeBoundary(
          sessionId,
          carrier.carrierLegId,
          fence,
          playbackSignal,
        );
        playbackSignal.throwIfAborted();
        if (
          !isPlaybackCurrent() ||
          !isSameCarrier(boundary) ||
          !boundary.markerId ||
          boundary.sessionId !== sessionId ||
          boundary.connectionId !== fence.connectionId ||
          boundary.asteriskId !== start.asteriskId ||
          !(Date.parse(boundary.occurredAt) > Date.parse(start.occurredAt))
        )
          throw new Error("voice_readback_boundary_invalid");
        completed = boundary;
      },
      clear: () => {
        if (!completed && isPlaybackCurrent()) gateway.flush(sessionId);
      },
      // The API owns durable invalidation. This player's cancellation is
      // local and no carrier proof is submitted after it.
      invalidate: async () => {},
    });
    gateway.on("call.carrier_dtmf", remember);
    try {
      await controller.readback(plan);
      signal.throwIfAborted();
      if (
        !start ||
        !completed ||
        !controller.playbackCompleted({
          playbackId: plan.readbackPlaybackId,
          eventId: completed.markerId,
          source: "provider_playback",
          outcome: "completed",
        })
      )
        return;

      const boundary = completed;
      const afterPlayback = () =>
        answers.find(
          (event) =>
            event.asteriskId === boundary.asteriskId &&
            Date.parse(event.occurredAt) - event.durationMs >
              Date.parse(boundary.occurredAt),
        );
      const answer =
        afterPlayback() ??
        (await new Promise<PbxCarrierDtmfEvent>((resolve, reject) => {
          signal.throwIfAborted();
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          wake = () => {
            const event = afterPlayback();
            if (!event) return;
            signal.removeEventListener("abort", abort);
            resolve(event);
          };
        }));
      if (
        answer.digit !== plan.expectedDigit ||
        !isPlaybackCurrent() ||
        !(await isSessionCurrent()) ||
        !isPlaybackCurrent()
      ) {
        return;
      }
      const hash = createHash("sha256");
      for (const frame of frames) hash.update(frame);
      const readback = {
        plan,
        binding,
        frames,
        captureId: carrier.captureId,
        audioSha256: hash.digest("hex"),
        start,
        completed,
        answer,
      };
      const receipt = await controller.requestConfirmation(
        plan.readbackPlaybackId,
        false,
        () => onCarrierAnswer(readback, signal),
      );
      if (!receipt || !renderReceipt || !isPlaybackCurrent()) return;
      const receiptSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(5_000),
      ]);
      const announcement = await renderReceipt(binding, receipt, receiptSignal);
      if (!announcement?.length) return;
      const playbackId = `booking-receipt:${receipt.commandId}`;
      for (const frame of announcement) {
        receiptSignal.throwIfAborted();
        if (!isPlaybackCurrent()) return;
        await transmit(frame, receiptSignal, playbackId);
      }
    } finally {
      gateway.off("call.carrier_dtmf", remember);
      await controller.interrupt(
        signal.aborted ? "disconnect" : "unknown_input",
      );
    }
  };
}
