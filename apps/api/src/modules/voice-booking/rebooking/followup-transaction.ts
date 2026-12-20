import type { TrustedExecutionContext } from "@drts/contracts";
import type { VoiceBookingRepository } from "../voice-booking.repository";
import {
  readRebookFollowupProgress,
  syncRebookFollowupEvents,
} from "./followup-events";
import type { VerifiedRebookPreflight } from "./followup-readback";
import { buildRebookFollowupResponse } from "./followup-response";

type FollowupContext = Pick<
  TrustedExecutionContext,
  | "voiceSessionId"
  | "resourceScopeId"
  | "routeProfileVersion"
  | "controlOwner"
  | "leaseEpoch"
  | "sessionVersion"
  | "executionRef"
>;

function runFollowupTransaction(
  repo: VoiceBookingRepository,
  context: FollowupContext,
  verified: VerifiedRebookPreflight | null,
  mode: "sync" | "read",
) {
  const { voiceSessionId } = context;
  return repo.withTransaction(async (tx) => {
    // Serialize writes with confirmation and ownership changes. Reconnect
    // reads take no write lock and never accept caller-cached receipts.
    const session =
      verified &&
      (await repo.findSessionById(voiceSessionId, tx, mode === "sync"));
    const current =
      session &&
      session.voiceSessionId === voiceSessionId &&
      session.resourceScopeId === context.resourceScopeId &&
      session.routeProfileVersion === context.routeProfileVersion &&
      session.controlOwner === context.controlOwner &&
      session.leaseEpoch === context.leaseEpoch &&
      session.sessionVersion === context.sessionVersion
        ? verified
        : null;

    return mode === "sync"
      ? syncRebookFollowupEvents(repo, tx, voiceSessionId, current, {
          causationRef: context.executionRef,
        })
      : readRebookFollowupProgress(repo, tx, voiceSessionId, current);
  });
}

/**
 * VOICE-W7-REBOOK-FOLLOWUP-20261212: call from handleRespondToConfirmation
 * only after the creation transaction has committed or rolled back. Supply
 * the current authorized context (confirmation can advance sessionVersion)
 * and the server-verified proposal pair. Only response is passenger-facing.
 */
export async function syncRebookFollowupAfterCreation(
  repo: VoiceBookingRepository,
  context: FollowupContext,
  verified: VerifiedRebookPreflight | null,
) {
  let progress;
  try {
    progress = await runFollowupTransaction(repo, context, verified, "sync");
  } catch {
    // COMMIT may have succeeded despite a lost acknowledgement. Discard all
    // provisional results. If the fresh read also fails, propagate the error.
    return readRebookFollowupOnReconnect(repo, context, verified);
  }
  return { progress, response: buildRebookFollowupResponse(progress) };
}

/** For authorized get_operation_status / reconnect, including lost replies. */
export async function readRebookFollowupOnReconnect(
  repo: VoiceBookingRepository,
  context: FollowupContext,
  verified: VerifiedRebookPreflight | null,
) {
  const progress = await runFollowupTransaction(
    repo,
    context,
    verified,
    "read",
  );
  return { progress, response: buildRebookFollowupResponse(progress) };
}
