import type { TrustedExecutionContext } from "@drts/contracts";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import type {
  VoiceBookingRepository,
  VoiceConfirmationRecord,
  VoiceProposalRecord,
  VoiceQueryExecutor,
  VoiceSessionRecord,
} from "./voice-booking.repository";
import {
  isRebook,
  latestRequest,
  rebookRefs,
  verifiedBinding,
} from "./voice-rebook-preflight";

function matchesPlayback(
  slot: VoiceConfirmationRecord,
  proposal: VoiceProposalRecord,
  lease: number,
) {
  const evidence = slot.evidence as Record<string, unknown> | null;
  return (
    slot.voiceSessionId === proposal.voiceSessionId &&
    slot.intentId === proposal.intentId &&
    slot.proposalId === proposal.proposalId &&
    slot.action === proposal.effect &&
    slot.confirmationPurpose === proposal.effect &&
    slot.leaseEpoch === lease &&
    slot.snapshotHash === proposal.payloadHash &&
    slot.expiresAt === proposal.expiresAt &&
    slot.confirmationMethod === "speech_llm" &&
    !!slot.readbackPlaybackId &&
    slot.armedAfterPlaybackSeq != null &&
    slot.armedAfterPlaybackSeq >= 0 &&
    slot.playbackGeneration != null &&
    slot.playbackGeneration > 0 &&
    evidence?.proposalRef === proposal.proposalRef &&
    evidence.proposalVersion === proposal.proposalVersion &&
    evidence.effect === proposal.effect &&
    evidence.readbackVersion === proposal.readbackVersion &&
    evidence.authoritativeReadback === proposal.authoritativeReadback
  );
}

// Called under the session lock at presentation and again immediately before
// consumption. A plain cancellation prepared before a replacement request
// must not survive that request, even if the caller omits both references.
export async function canConfirmRebookStep(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  session: VoiceSessionRecord,
  proposal: VoiceProposalRecord,
  context: {
    trustedContext: TrustedExecutionContext;
    authorizedOrderIds?: string[];
  },
  active?: VoiceConfirmationRecord,
) {
  const replacing = isRebook(proposal);
  // Unbound summaries cannot target an order. The domain effect also
  // requires a concrete bookingRef before it can read or cancel anything.
  if (
    !replacing &&
    (proposal.effect !== "cancel_booking" ||
      typeof proposal.payload.bookingRef !== "string")
  )
    return true;
  const sid = session.voiceSessionId;
  const request = await latestRequest(
    repo,
    sid,
    {
      bookingRef: String(
        proposal.payload.bookingRef ?? proposal.resourceRefs[0],
      ),
      taskRef: proposal.taskRef,
    },
    tx,
  );
  if (!replacing) return !request;
  if (
    !request ||
    (active
      ? proposal.status !== "awaiting_confirmation"
      : !["prepared", "awaiting_confirmation"].includes(proposal.status))
  )
    return false;
  const b = await verifiedBinding(repo, proposal, request, tx);
  if (
    !b ||
    b.callId !== session.callId ||
    b.lease !== session.leaseEpoch ||
    !context.authorizedOrderIds?.includes(b.bookingRef)
  )
    return false;

  // The media worker sends a rolling window of source refs. The newest answer
  // must be new since this particular readback and distinct from cancellation.
  const lastAnswer = context.trustedContext.sourceUtteranceRefs.at(-1);
  if (active) {
    const prior = (active.evidence as { priorUtteranceRefs?: unknown } | null)
      ?.priorUtteranceRefs;
    if (
      !matchesPlayback(active, proposal, b.lease) ||
      session.activeConfirmationId !== active.confirmationId ||
      // NativeVoiceRoute clears the output generation at speech onset.
      // An answer may be newer than playback, never older.
      !Number.isSafeInteger(
        context.trustedContext.providerConnectionGeneration,
      ) ||
      active.playbackGeneration! >
        context.trustedContext.providerConnectionGeneration ||
      !lastAnswer ||
      !Array.isArray(prior) ||
      prior.includes(lastAnswer)
    )
      return false;
  }
  const refs = rebookRefs(b.attemptRef);
  const cancelling = proposal.effect === "cancel_booking";
  const other = await repo.findProposalByRef(
    cancelling ? refs.create : refs.cancel,
    tx,
  );
  if (
    !other ||
    other.intentId === proposal.intentId ||
    other.status !== (cancelling ? "prepared" : "consumed") ||
    computePayloadHash(await verifiedBinding(repo, other, request, tx)) !==
      computePayloadHash(b)
  )
    return false;
  if (cancelling) return proposal.payload.replacementHash === other.payloadHash;

  const receipt = await repo.findOperationReceiptByExecutionRef(
    sid,
    refs.cancelOp,
    tx,
  );
  const previous = await repo.findConsumedProposalConfirmation(
    sid,
    other.proposalId,
    tx,
  );
  return (
    other.payload.replacementHash === proposal.payloadHash &&
    receipt?.effect === "cancel_booking" &&
    receipt.operationRef === refs.cancelOp &&
    receipt.taskRef === request.taskRef &&
    receipt.state === "succeeded" &&
    receipt.resourceRef === b.bookingRef &&
    !!previous &&
    matchesPlayback(previous, other, b.lease) &&
    previous.decision === "confirm" &&
    !!previous.sourceUtteranceRefs?.length &&
    (!active ||
      (!!lastAnswer && !previous.sourceUtteranceRefs.includes(lastAnswer)))
  );
}
