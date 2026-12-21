import { randomUUID } from "node:crypto";
import {
  nativeConfirmationUtteranceSchema,
  type TrustedExecutionContext,
} from "@drts/contracts";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import { isSessionOriginOrderLink } from "./voice-booking-authorization.service";
import type {
  VoiceBookingRepository,
  VoiceConfirmationRecord,
  VoiceProposalRecord,
  VoiceQueryExecutor,
  VoiceSessionRecord,
} from "./voice-booking.repository";
import {
  type RebookBinding,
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
        // Zero means unknown transport. The output fence advances on every
        // clear, independently of reconnects, and is checked against the slot.
        !Number.isSafeInteger(context.providerConnectionGeneration) ||
        context.providerConnectionGeneration <= 0))
  )
    return null;
  return answer;
}

// The gateway's order list is a pre-check. Under the session lock, re-read
// the same three sources as VoiceBookingAuthorizationService, with shared
// row locks. The cancellation itself cannot turn a revocable grant into
// permanent permission for a second action via its new call_resource_link.
export async function hasRebookAccess(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor | undefined,
  session: VoiceSessionRecord,
  binding: RebookBinding,
  context: TrustedExecutionContext,
) {
  const { voiceSessionId: sid, resourceScopeId, callId } = session;
  const { bookingRef } = binding;
  if (
    context.voiceSessionId !== sid ||
    context.resourceScopeId !== resourceScopeId
  )
    return false;
  const scope = await repo.findResourceScopeById(resourceScopeId, tx);
  if (!scope || scope.scopeId !== resourceScopeId || scope.status !== "active")
    return false;
  const grants = await repo.listActiveIdentityGrants(sid, "booking_access", tx);
  if (
    grants.some(
      (g) =>
        g.voiceSessionId === sid &&
        g.purpose === "booking_access" &&
        g.grantRef === binding.identityGrantRef &&
        g.revokedAt === null &&
        Date.parse(g.expiresAt) > Date.now() &&
        g.allowedResourceRefs.includes(bookingRef),
    )
  )
    return true;

  const intents = await repo.listSessionIntents(sid, tx);
  const cancelOp = rebookRefs(binding.attemptRef).cancelOp;
  const cancellation = intents.find((i) => i.operationRef === cancelOp);
  const links = await repo.listCallResourceLinks(sid, "order", tx, !!tx);
  if (
    links.some(
      (l) =>
        l.voiceSessionId === sid &&
        l.callId === callId &&
        l.resourceType === "order" &&
        isSessionOriginOrderLink(l) &&
        l.resourceRef === bookingRef &&
        l.intentId !== cancellation?.intentId,
    )
  )
    return true;
  for (const intent of intents) {
    if (
      intent.voiceSessionId !== sid ||
      intent.boundOrderId !== bookingRef ||
      (intent.action !== "create_owned_order" &&
        intent.action !== "create_booking") ||
      intent.operationRef === cancelOp
    )
      continue;
    const receipt = await repo.findReceiptByActionKey(
      scope.brandId,
      callId,
      intent.intentId,
      intent.action,
      tx,
    );
    if (
      receipt?.status === "succeeded" &&
      receipt.orderId === bookingRef &&
      receipt.brandId === scope.brandId &&
      receipt.callId === callId &&
      receipt.intentId === intent.intentId &&
      receipt.action === intent.action
    )
      return true;
  }
  return false;
}

type RebookContext = {
  trustedContext: TrustedExecutionContext;
  authorizedOrderIds?: string[];
};

// Called under the session lock at presentation and again immediately before
// consumption. A plain cancellation prepared before a replacement request
// must not survive that request, even if the caller omits both references.
export async function canConfirmRebookStep(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  session: VoiceSessionRecord,
  proposal: VoiceProposalRecord,
  context: RebookContext,
  active?: VoiceConfirmationRecord,
) {
  return verifyStep(repo, tx, session, proposal, context, "current", active);
}

async function verifyStep(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  session: VoiceSessionRecord,
  proposal: VoiceProposalRecord,
  context: RebookContext,
  check: "current" | "expired" | "abandoned",
  active?: VoiceConfirmationRecord,
) {
  const replacing = isRebook(proposal);
  // A legacy summary may omit the payload. A replacement always needs it,
  // including when only the task, readback or proposal reference identifies it.
  if (replacing && !proposal.payload?.rebook) return false;
  // Unbound summaries cannot target an order. The domain effect also
  // requires a concrete bookingRef before it can read or cancel anything.
  if (
    !replacing &&
    (proposal.effect !== "cancel_booking" ||
      typeof proposal.payload?.bookingRef !== "string")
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
  const terminal =
    (check === "expired" && proposal.status === "expired") ||
    (check === "abandoned" && proposal.status === "invalidated");
  if (
    !request ||
    (check === "abandoned" && !terminal) ||
    (!terminal &&
      (active
        ? proposal.status !== "awaiting_confirmation"
        : !["prepared", "awaiting_confirmation"].includes(proposal.status)))
  )
    return false;
  const b = await verifiedBinding(repo, proposal, request, tx, check);
  if (
    !b ||
    b.callId !== session.callId ||
    b.lease !== session.leaseEpoch ||
    !context.authorizedOrderIds?.includes(b.bookingRef) ||
    !(await hasRebookAccess(repo, tx, session, b, context.trustedContext))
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
    computePayloadHash(
      await verifiedBinding(repo, other, request, tx, check),
    ) !== computePayloadHash(b)
  )
    return false;
  // Never execute a draft over an existing command, even if its intent
  // projection has fallen behind the durable receipt.
  const creation = await repo.findOperationReceiptByExecutionRef(
    sid,
    refs.createOp,
    tx,
  );
  if (
    terminal
      ? creation?.state !== "rejected" ||
        creation.operationRef !== refs.createOp ||
        creation.taskRef !== request.taskRef ||
        creation.effect !== "create_booking" ||
        creation.resourceRef != null
      : creation
  )
    return false;
  if (cancelling)
    return (
      proposal.payload.replacementHash === other.payloadHash &&
      !(await repo.findOperationReceiptByExecutionRef(sid, refs.cancelOp, tx))
    );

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
    (!answer || independentAnswer(sid, first, answer))
  );
}

type Answer = NonNullable<ReturnType<typeof playbackAnswer>>;
function independentAnswer(sid: string, first: Answer, answer: Answer) {
  return (
    onset(answer.sourceUtteranceRef, sid) >
      onset(first.sourceUtteranceRef, sid) &&
    answer.requestId !== first.requestId &&
    answer.providerItemId !== first.providerItemId &&
    answer.providerResponseId !== first.providerResponseId &&
    answer.providerCallId !== first.providerCallId
  );
}

// The lease on a historical playback belongs to the original proposals.
// Only a consumed creation has a second durable answer. A rollback restores
// the awaiting slot, so requiring two consumed answers would lose tracking.
export async function verifiedRebookAnswers(
  repo: VoiceBookingRepository,
  session: VoiceSessionRecord,
  lease: number,
  cancellation: VoiceProposalRecord,
  creation: VoiceProposalRecord,
) {
  const sid = session.voiceSessionId;
  async function consumed(proposal: VoiceProposalRecord) {
    const slot = await repo.findConsumedProposalConfirmation(
      sid,
      proposal.proposalId,
    );
    return slot?.state === "consumed" &&
      slot.decision === "confirm" &&
      matchesPlayback(slot, proposal, lease)
      ? playbackAnswer(slot, session)
      : null;
  }
  const first = await consumed(cancellation);
  if (!first) return false;
  if (creation.status !== "consumed")
    return [
      "prepared",
      "awaiting_confirmation",
      "expired",
      "invalidated",
    ].includes(creation.status);
  const second = await consumed(creation);
  return !!second && independentAnswer(sid, first, second);
}

function unsubmittedDetails(proposal: VoiceProposalRecord) {
  const binding = proposal.payload.rebook as RebookBinding;
  return {
    operation_ref: proposal.operationRef,
    cancellation_operation_ref: rebookRefs(binding.attemptRef).cancelOp,
    original_booking_ref: binding.bookingRef,
    original_status: "cancelled",
    submitted: false,
    effect: proposal.effect,
    receipt_status: "rejected",
  };
}

export const abandonedRebookMessage =
  "原單已取消。這次重訂已結束，新單未提交也未建立。請查詢兩筆操作，轉人工協助重新核對並另行確認。";

// Only invoked after verifying the active answer and consumed cancellation.
// Retire this exact intent. No further preparation may reuse the cancellation.
export async function abandonReplacement(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  proposal: VoiceProposalRecord,
  causationRef: string,
  decision: "correct" | "reject",
) {
  return recordRebookFailure(
    repo,
    tx,
    proposal,
    causationRef,
    null,
    {
      ...unsubmittedDetails(proposal),
      decision,
      message: abandonedRebookMessage,
    },
    "abandoned",
  );
}

// Verify both receipts and the same authorization even when reproducing a
// terminal result. A status read alone may never retire an open proposal.
export async function unsubmittedReplacement(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  session: VoiceSessionRecord,
  proposal: VoiceProposalRecord,
  context: RebookContext,
  mode: "retire" | "read",
) {
  const abandoned = proposal.status === "invalidated";
  if (
    proposal.effect !== "create_booking" ||
    !proposal.payload?.rebook ||
    (mode === "read" && !abandoned && proposal.status !== "expired") ||
    session.leaseEpoch !== context.trustedContext.leaseEpoch ||
    !(await verifyStep(
      repo,
      tx,
      session,
      proposal,
      context,
      abandoned ? "abandoned" : "expired",
    ))
  )
    return null;
  if (abandoned)
    return { ...unsubmittedDetails(proposal), message: abandonedRebookMessage };
  const data = {
    ...unsubmittedDetails(proposal),
    error_code: "PROPOSAL_EXPIRED",
  };
  if (proposal.status === "expired") return data;

  const active = await repo.findActiveSessionConfirmation(
    session.voiceSessionId,
    tx,
  );
  if (
    active?.proposalId === proposal.proposalId &&
    active.confirmationId === session.activeConfirmationId
  ) {
    await tx.query(
      `UPDATE voice.confirmation SET state = 'invalidated'
       WHERE confirmation_id = $1 AND state IN ('readback_playing', 'awaiting_answer')`,
      [active.confirmationId],
    );
    await tx.query(
      `UPDATE voice.session SET confirmation_state = 'invalidated',
         active_confirmation_id = NULL, session_version = session_version + 1
       WHERE voice_session_id = $1 AND active_confirmation_id = $2`,
      [session.voiceSessionId, active.confirmationId],
    );
  }
  await repo.updateProposalStatus(proposal.proposalId, "expired", tx);
  await recordRebookFailure(
    repo,
    tx,
    proposal,
    context.trustedContext.executionRef,
    data.error_code,
    data,
    "expired",
  );
  return data;
}

// The failure projection and event share the confirmation's session lock.
// A write/read error must roll the entire attempt back, including consumption.
export async function recordRebookFailure(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  proposal: VoiceProposalRecord,
  causationRef: string,
  errorCode: string | null,
  data: Record<string, unknown>,
  outcome: "failed" | "expired" | "abandoned" = "failed",
) {
  const { intentId, voiceSessionId, taskRef, operationRef, effect } = proposal;
  await repo.bindIntentResource(
    {
      intentId,
      status: outcome === "failed" ? "failed" : "abandoned",
      expectedUnboundStatus:
        effect === "create_booking" ? "drafting" : "collecting",
    },
    tx,
  );
  const receipt = await repo.findOperationReceiptByExecutionRef(
    voiceSessionId,
    operationRef,
    tx,
  );
  if (
    receipt?.state !== (outcome === "failed" ? "failed" : "rejected") ||
    receipt.effect !== effect ||
    receipt.operationRef !== operationRef ||
    receipt.taskRef !== taskRef
  )
    throw new Error("Rebooking failure receipt could not be verified");
  const projection = {
    ...data,
    effect,
    ...(errorCode ? { error_code: errorCode } : {}),
    receipt_status: receipt.state,
  };
  const event = await repo.appendApplicationEvent(
    {
      eventRef: `evt_${randomUUID().slice(0, 12)}`,
      voiceSessionId,
      taskRef,
      operationRef,
      resourceVersion: String(receipt.receiptVersion),
      causationRef,
      eventType: `${effect}_${outcome}`,
      publicProjection: projection,
      occurredAt: new Date().toISOString(),
    },
    tx,
  );
  if (
    event.voiceSessionId !== voiceSessionId ||
    event.operationRef !== operationRef ||
    event.eventType !== `${effect}_${outcome}` ||
    event.publicProjection.receipt_status !== receipt.state
  )
    throw new Error("Rebooking failure event could not be verified");
  return projection;
}
