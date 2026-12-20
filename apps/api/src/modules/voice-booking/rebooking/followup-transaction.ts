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

function requireIndependentTransaction(repo: VoiceBookingRepository) {
  // Check the exact DatabaseService used by repo.withTransaction. An ambient
  // checkout turns COMMIT into RELEASE SAVEPOINT, even without an executor.
  // The repository currently keeps that dependency private.
  const db = repo["databaseService"];
  if (!db || db.getActiveTransactionClient()) {
    throw new Error("Rebook follow-up requires an independent transaction");
  }
}

function runFollowupTransaction(
  repo: VoiceBookingRepository,
  context: FollowupContext,
  verified: VerifiedRebookPreflight | null,
  mode: "sync" | "read",
) {
  const { voiceSessionId } = context;
  return repo.withTransaction(async (tx) => {
    // Read the lease, events and both receipts from one snapshot on recovery.
    // Writes instead serialize with confirmation and ownership changes.
    if (mode === "read") {
      await tx.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
      );
    }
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
          // V0147 allows 120 characters, while executionRef allows 160.
          // Never truncate an opaque reference into a different identifier.
          causationRef:
            context.executionRef.length <= 120 ? context.executionRef : null,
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
  // Reject before the recovery path can read the same uncommitted data.
  requireIndependentTransaction(repo);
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
  requireIndependentTransaction(repo);
  const progress = await runFollowupTransaction(
    repo,
    context,
    verified,
    "read",
  );
  return { progress, response: buildRebookFollowupResponse(progress) };
}
