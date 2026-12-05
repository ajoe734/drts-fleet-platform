import { setTimeout as delay } from "node:timers/promises";
import type { StasisCallController } from "../pbx/stasis-call-controller";
import type { RecordingConfirmationLedger } from "../recording/confirmed-manifest";
import type { RecordingContinuation } from "../recording/recording-continuation";
import type { CarrierReadback } from "./pbx-booking-readback";
import { createPbxBookingReadbackEvidencePublisher } from "./pbx-booking-readback-evidence";
import type { PbxBookingReceipt, VoiceApiClient } from "./voice-api-client";

/** The command worker owns retries. Follow its existing durable receipt
 * briefly on the same call so a pending acknowledgement can settle. */
async function waitForBookingReceipt(
  receipt: PbxBookingReceipt,
  read: (signal: AbortSignal) => Promise<PbxBookingReceipt | null>,
  signal: AbortSignal,
): Promise<PbxBookingReceipt> {
  if (receipt.status !== "pending") return receipt;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
  for (const interval of [150, 300, 600]) {
    let current: PbxBookingReceipt | null;
    try {
      await delay(interval, undefined, { signal: bounded, ref: false });
      current = await read(bounded);
    } catch {
      signal.throwIfAborted();
      return receipt;
    }
    signal.throwIfAborted();
    if (!current) continue;
    if (
      current.commandId !== receipt.commandId ||
      current.resultVersion < receipt.resultVersion ||
      (current.status !== "pending" &&
        current.resultVersion === receipt.resultVersion)
    )
      throw new Error("voice_booking_receipt_identity_changed");
    receipt = current;
    if (receipt.status !== "pending") break;
  }
  return receipt;
}

export function createPbxBookingCompleter(
  carrier: Pick<
    StasisCallController,
    "bookingRecordingScope" | "readActivePairedRecording"
  >,
  api: Pick<
    VoiceApiClient,
    | "issueCapability"
    | "recordPbxBookingReadback"
    | "createRecordingCheckpoint"
    | "acceptPbxBookingConfirmation"
    | "readPbxBookingReceipt"
    | "submitPbxBookingCommand"
  >,
  continuation: Pick<RecordingContinuation, "sealConfirmedCheckpoint">,
  ledger: RecordingConfirmationLedger,
) {
  const publish = createPbxBookingReadbackEvidencePublisher(carrier, api);
  return async (readback: CarrierReadback, signal: AbortSignal) => {
    const { sessionId, mediaEpoch } = readback.binding;
    const { confirmationId, readbackPlaybackId, snapshotHash } = readback.plan;
    const scope = carrier.bookingRecordingScope(sessionId, readback.captureId);
    if (!scope || scope.legId !== readback.completed.carrierLegId) {
      throw new Error("voice_readback_recording_scope_unavailable");
    }
    signal.throwIfAborted();
    const capability = await api.issueCapability(
      {
        voiceSessionId: sessionId,
        resourceScopeId: readback.binding.resourceScopeId,
        routeProfileVersion: readback.binding.routeProfileVersion,
        leaseEpoch: readback.binding.leaseEpoch,
        scopes: ["session_execute"],
      },
      signal,
    );
    const capabilityToken = capability.token;
    signal.throwIfAborted();

    const query = (querySignal = signal) =>
      api.readPbxBookingReceipt(
        sessionId,
        capabilityToken,
        confirmationId,
        querySignal,
      );
    const previous = await query();
    signal.throwIfAborted();
    if (previous) return waitForBookingReceipt(previous, query, signal);
    const evidence = await publish(readback, signal, capabilityToken);
    signal.throwIfAborted();
    const manifest = await continuation.sealConfirmedCheckpoint(
      sessionId,
      ledger,
      `Bearer ${capabilityToken}`,
      { scope, readbackPlaybackId, snapshotHash, mediaEpoch },
      evidence.recordedThroughMs,
      signal,
    );
    signal.throwIfAborted();
    const checkpointId = await api.createRecordingCheckpoint(
      sessionId,
      capabilityToken,
      {
        recordingId: scope.recordingId,
        manifestVersion: evidence.controlSequence + 2,
        manifest,
      },
      signal,
    );
    signal.throwIfAborted();
    await api.acceptPbxBookingConfirmation(
      sessionId,
      capabilityToken,
      { confirmationId, checkpointId },
      signal,
    );

    signal.throwIfAborted();
    try {
      await api.submitPbxBookingCommand(
        sessionId,
        capabilityToken,
        confirmationId,
        signal,
      );
    } catch (err) {
      signal.throwIfAborted();
      const committed = await query();
      if (committed) return waitForBookingReceipt(committed, query, signal);
      throw err;
    }
    signal.throwIfAborted();
    const receipt = await query();
    if (!receipt) throw new Error("voice_booking_receipt_unavailable");
    return waitForBookingReceipt(receipt, query, signal);
  };
}
