import {
  nativeConfirmationUtteranceSchema,
  type TrustedExecutionContext,
} from "@drts/contracts";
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

// NativeVoiceRoute assigns a per-leg increasing local VAD sequence. A late
// provider item is an alias of speech, never a second local speech onset.
function onset(ref: string, sid: string) {
  const prefix = `utt_${sid}_`;
  if (!ref.startsWith(prefix)) return 0;
  const value = ref.slice(prefix.length);
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && String(n) === value ? n : 0;
}

function playbackAnswer(
  slot: VoiceConfirmationRecord,
  session: VoiceSessionRecord,
  context?: TrustedExecutionContext,
) {
  const sid = session.voiceSessionId;
  const evidence = slot.evidence as Record<string, unknown> | null;
  const armed = evidence?.armedAtInputEpoch;
  const prior = evidence?.priorUtteranceRefs;
  const sources = context
    ? context.sourceUtteranceRefs
    : slot.sourceUtteranceRefs;
  const parsed = nativeConfirmationUtteranceSchema.safeParse(
    context ? context.confirmationUtterance : evidence?.confirmationUtterance,
  );
  if (!parsed.success) return null;
  const answer = parsed.data;
  const sequence = onset(answer.sourceUtteranceRef, sid);
  if (
    typeof armed !== "number" ||
    !Number.isSafeInteger(armed) ||
    armed < 0 ||
    armed < slot.inputEpoch ||
    armed > session.inputEpoch ||
    !answer.echoFiltered ||
    answer.callerLegId !== sid ||
    answer.confirmationId !== slot.confirmationId ||
    answer.startedAfterPlaybackSeq !== slot.armedAfterPlaybackSeq ||
    answer.playbackGeneration !== slot.playbackGeneration ||
    sources?.length !== 1 ||
    sources[0] !== answer.sourceUtteranceRef ||
    !sequence ||
    !Array.isArray(prior) ||
    prior.some(
      (ref) => typeof ref !== "string" || onset(ref, sid) >= sequence,
    ) ||
    (context &&
      (context.voiceSessionId !== sid ||
        context.inputEpoch !== session.inputEpoch ||
        context.providerResponseId !== answer.providerResponseId ||
        context.providerCallId !== answer.providerCallId ||
        !Number.isSafeInteger(context.providerConnectionGeneration) ||
        context.providerConnectionGeneration < answer.playbackGeneration))
  )
    return null;
  return answer;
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

  const answer =
    active && playbackAnswer(active, session, context.trustedContext);
  if (
    active &&
    (!matchesPlayback(active, proposal, b.lease) ||
      session.activeConfirmationId !== active.confirmationId ||
      !answer)
  )
    return false;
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
  const first = previous && playbackAnswer(previous, session);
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
    !!first &&
    (!answer ||
      (onset(answer.sourceUtteranceRef, sid) >
        onset(first.sourceUtteranceRef, sid) &&
        answer.requestId !== first.requestId &&
        answer.providerItemId !== first.providerItemId &&
        answer.providerResponseId !== first.providerResponseId &&
        answer.providerCallId !== first.providerCallId))
  );
}
