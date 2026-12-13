import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  voicePbxBookingReadbackEvidenceSchema,
  type VoicePbxBookingReadbackEvidence,
} from "@drts/contracts";
import type { StasisCallController } from "../pbx/stasis-call-controller";
import { matchPbxRecordedAudio } from "../recording/pbx-recorded-playback";
import type { PbxPairedCapture } from "../recording/pbx-paired-pcm";
import type { CarrierReadback } from "./pbx-booking-readback";
import type { VoiceApiClient } from "./voice-api-client";

export function bindBookingReadbackToCapture(
  readback: CarrierReadback,
  capture: PbxPairedCapture,
): VoicePbxBookingReadbackEvidence | undefined {
  const { start, completed, answer, frames, plan, binding } = readback;
  if (
    capture.captureId !== readback.captureId ||
    capture.carrierChannelId !== completed.carrierChannelId ||
    start.carrierChannelId !== completed.carrierChannelId ||
    start.carrierLegId !== completed.carrierLegId ||
    answer.sessionId !== binding.sessionId ||
    answer.carrierChannelId !== completed.carrierChannelId ||
    answer.carrierLegId !== completed.carrierLegId ||
    !start.asteriskId ||
    start.asteriskId !== completed.asteriskId ||
    answer.asteriskId !== start.asteriskId ||
    frames.length === 0
  )
    return undefined;

  const origin = Date.parse(capture.utcStart);
  const startMs = Date.parse(start.occurredAt) - origin;
  const completedMs = Date.parse(completed.occurredAt) - origin;
  const answerMs = Date.parse(answer.occurredAt) - origin;
  if (
    ![startMs, completedMs, answerMs].every(Number.isSafeInteger) ||
    Date.parse(capture.utcEnd) !== origin + capture.endMs ||
    startMs < 0 ||
    completedMs <= startMs ||
    !Number.isSafeInteger(answer.durationMs) ||
    answer.durationMs < 1 ||
    answerMs - answer.durationMs <= completedMs ||
    answerMs > capture.endMs ||
    answer.digit !== plan.expectedDigit
  )
    return undefined;

  const encoded = Buffer.concat(frames);
  if (
    createHash("sha256").update(encoded).digest("hex") !== readback.audioSha256
  )
    return undefined;
  const match = matchPbxRecordedAudio(
    capture,
    encoded,
    start.occurredAt,
    completed.occurredAt,
  );
  if (!match) return undefined;
  const result = voicePbxBookingReadbackEvidenceSchema.safeParse({
    confirmationId: plan.confirmationId,
    readbackPlaybackId: plan.readbackPlaybackId,
    snapshotHash: plan.snapshotHash,
    readbackScriptHash: plan.readbackScriptHash,
    audioSha256: readback.audioSha256,
    mediaEpoch: binding.mediaEpoch,
    controlSequence: binding.controlSequence,
    sessionVersion: binding.sessionVersion,
    inputEpoch: binding.inputEpoch,
    captureId: capture.captureId,
    carrierLegId: completed.carrierLegId,
    carrierChannelId: completed.carrierChannelId,
    asteriskId: completed.asteriskId,
    markerId: completed.markerId,
    captureStartedAt: capture.utcStart,
    playbackCompletedAt: completed.occurredAt,
    readbackStartMs: match.startMs,
    readbackEndMs: match.endMs,
    recordedThroughMs: answerMs,
    answer: {
      sourceEventId: answer.sourceEventId,
      occurredAt: answer.occurredAt,
      durationMs: answer.durationMs,
      digit: answer.digit,
    },
  });
  return result.success ? result.data : undefined;
}

export function createPbxBookingReadbackEvidencePublisher(
  carrier: Pick<StasisCallController, "readActivePairedRecording">,
  api: Pick<VoiceApiClient, "issueCapability" | "recordPbxBookingReadback">,
) {
  return async (
    readback: CarrierReadback,
    signal: AbortSignal,
    issuedToken?: string,
  ) => {
    const { binding } = readback;
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
    let evidence: VoicePbxBookingReadbackEvidence | undefined;
    while (!evidence) {
      const capture = await carrier.readActivePairedRecording(
        binding.sessionId,
        readback.completed.carrierLegId,
        readSignal,
      );
      readSignal.throwIfAborted();
      if (
        capture.captureId !== readback.captureId ||
        capture.carrierChannelId !== readback.completed.carrierChannelId
      ) {
        throw new Error("voice_readback_capture_changed");
      }
      if (Date.parse(capture.utcEnd) < Date.parse(readback.answer.occurredAt)) {
        await delay(80, undefined, { signal: readSignal, ref: false });
        continue;
      }
      evidence = bindBookingReadbackToCapture(readback, capture);
      if (!evidence) throw new Error("voice_readback_audio_not_verified");
    }
    signal.throwIfAborted();
    const capabilityToken =
      issuedToken ??
      (
        await api.issueCapability(
          {
            voiceSessionId: binding.sessionId,
            resourceScopeId: binding.resourceScopeId,
            routeProfileVersion: binding.routeProfileVersion,
            leaseEpoch: binding.leaseEpoch,
            scopes: ["session_execute"],
          },
          signal,
        )
      ).token;
    signal.throwIfAborted();
    await api.recordPbxBookingReadback(
      binding.sessionId,
      capabilityToken,
      evidence,
      signal,
    );
    return evidence;
  };
}
