import { isDeepStrictEqual } from "node:util";
import type {
  VoiceBookingRepository,
  VoiceIntentRecord,
  VoiceProposalRecord,
  VoiceQueryExecutor,
} from "../voice-booking.repository";
import { assessRebookFollowup, type RebookAttempt } from "./followup-policy";

type RebookStep = Pick<
  VoiceProposalRecord,
  | "voiceSessionId"
  | "taskRef"
  | "intentId"
  | "operationRef"
  | "effect"
  | "resourceRefs"
  | "resourceVersions"
>;

/** Server-side projection of #3887's verifiedBinding and its two verified proposals. */
export type VerifiedRebookPreflight = {
  binding: {
    callId: string;
    attemptRef: string;
    bookingRef: string;
    originalVersion: number;
  };
  cancellation: RebookStep;
  creation: RebookStep;
};

type Attempt = RebookAttempt & { originalVersion: number };
type VerifiedReadback = Extract<
  ReturnType<typeof assessRebookFollowup>,
  { kind: "assessed" }
> & { attempt: Attempt };

function matchesStep(
  step: RebookStep,
  intent: VoiceIntentRecord,
  binding: VerifiedRebookPreflight["binding"],
  action: "cancel_booking" | "create_owned_order",
) {
  return (
    intent.voiceSessionId === step.voiceSessionId &&
    intent.taskRef === step.taskRef &&
    intent.intentId === step.intentId &&
    intent.operationRef === step.operationRef &&
    intent.effect === step.effect &&
    intent.action === action &&
    step.resourceRefs?.length === 1 &&
    step.resourceRefs[0] === binding.bookingRef &&
    step.resourceVersions?.[binding.bookingRef] ===
      String(binding.originalVersion)
  );
}

async function readAttempt(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  voiceSessionId: string,
  verified: VerifiedRebookPreflight | null,
): Promise<Attempt | null> {
  if (!verified?.binding || !verified.cancellation || !verified.creation)
    return null;
  const { binding, cancellation, creation } = verified;
  const { callId, attemptRef, bookingRef, originalVersion } = binding;
  const { taskRef } = cancellation;
  if (
    !tx ||
    !voiceSessionId?.trim() ||
    !/^task_rebook_\S+$/.test(taskRef) ||
    !/^rebook_\S+$/.test(attemptRef) ||
    !Number.isSafeInteger(originalVersion) ||
    originalVersion < 1 ||
    cancellation.voiceSessionId !== voiceSessionId ||
    creation.voiceSessionId !== voiceSessionId ||
    creation.taskRef !== taskRef ||
    cancellation.effect !== "cancel_booking" ||
    creation.effect !== "create_booking" ||
    cancellation.operationRef !== `op_cancel_${attemptRef}` ||
    creation.operationRef !== `op_new_${attemptRef}`
  )
    return null;

  const session = await repo.findSessionById(voiceSessionId, tx);
  if (
    !session ||
    session.voiceSessionId !== voiceSessionId ||
    session.callId !== callId ||
    !session.resourceScopeId
  )
    return null;
  const scope = await repo.findResourceScopeById(session.resourceScopeId, tx);
  if (!scope || scope.scopeId !== session.resourceScopeId) return null;

  const cancel = await repo.findIntentByOperationRef(
    voiceSessionId,
    cancellation.operationRef,
    tx,
  );
  const create = await repo.findIntentByOperationRef(
    voiceSessionId,
    creation.operationRef,
    tx,
  );
  if (
    !cancel ||
    !create ||
    !matchesStep(cancellation, cancel, binding, "cancel_booking") ||
    !matchesStep(creation, create, binding, "create_owned_order") ||
    // Both writers bind the order at commit. A receipt cannot repair a
    // contradictory binding, even when it names the expected order.
    cancel.status !== "committed" ||
    cancel.targetResourceType !== "order" ||
    cancel.targetResourceRef !== bookingRef ||
    cancel.boundOrderId !== bookingRef ||
    (create.status === "committed") !== (create.boundOrderId !== null) ||
    (create.targetResourceType != null &&
      create.targetResourceType !== "order") ||
    (create.targetResourceRef != null &&
      create.targetResourceRef !== create.boundOrderId)
  )
    return null;

  return {
    voiceSessionId,
    brandId: scope.brandId,
    callId: session.callId,
    taskRef,
    attemptRef,
    bookingRef,
    originalVersion,
    cancelIntentId: cancel.intentId,
    createIntentId: create.intentId,
    replacementOrderId: create.boundOrderId,
  };
}

/**
 * The confirmation or recovery caller supplies its session transaction and
 * the last verified readback. Never use callback fields to fill missing rows.
 * Only an assessed result can replace that pair. Its key is not a receipt.
 */
export async function readRebookFollowup(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  voiceSessionId: string,
  verified: VerifiedRebookPreflight | null,
  previous?: VerifiedReadback,
) {
  let attempt = await readAttempt(repo, tx, voiceSessionId, verified);
  // Intent projections use operationRef alone as actionKey. Bind replays to
  // the entire attempt, allowing only the first binding of the new order.
  if (attempt && previous) {
    const prior = previous.attempt;
    if (
      previous.kind !== "assessed" ||
      !prior ||
      (prior.replacementOrderId !== null &&
        prior.replacementOrderId !== attempt.replacementOrderId) ||
      !isDeepStrictEqual(
        { ...prior, replacementOrderId: attempt.replacementOrderId },
        attempt,
      )
    )
      attempt = null;
  }

  const current =
    attempt && verified
      ? {
          cancellation: await repo.findOperationReceiptByExecutionRef(
            voiceSessionId,
            verified.cancellation.operationRef,
            tx,
          ),
          creation: await repo.findOperationReceiptByExecutionRef(
            voiceSessionId,
            verified.creation.operationRef,
            tx,
          ),
        }
      : { cancellation: null, creation: null };
  const result = assessRebookFollowup(attempt, current, previous);
  return result.kind === "assessed" ? { ...result, attempt: attempt! } : result;
}
