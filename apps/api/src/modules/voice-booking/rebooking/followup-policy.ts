import {
  type VoiceOperationReceiptView,
  voiceOperationReceiptViewSchema,
} from "@drts/contracts";
import { computePayloadHash } from "../../../common/idempotency/canonical-json";

/** From the verified preflight and both session-scoped intents, never the callback. */
export type RebookAttempt = {
  voiceSessionId: string;
  brandId: string;
  callId: string;
  taskRef: string;
  attemptRef: string;
  bookingRef: string;
  cancelIntentId: string;
  createIntentId: string;
  /** The create intent's boundOrderId, independent of the receipt under review. */
  replacementOrderId: string | null;
};

type RebookReceipts = {
  cancellation: VoiceOperationReceiptView | null;
  creation: VoiceOperationReceiptView | null;
};

function validRef(value: string) {
  return (
    typeof value === "string" && value.length > 0 && value.trim() === value
  );
}

function verifiedAttempt(attempt: RebookAttempt) {
  const { replacementOrderId, ...refs } = attempt;
  return (
    Object.values(refs).every(validRef) &&
    attempt.cancelIntentId !== attempt.createIntentId &&
    (replacementOrderId === null ||
      (validRef(replacementOrderId) &&
        replacementOrderId !== attempt.bookingRef))
  );
}

function matchesReceipt(
  attempt: RebookAttempt,
  receipt: VoiceOperationReceiptView,
  effect: "cancel_booking" | "create_booking",
) {
  const cancelling = effect === "cancel_booking";
  // #3887 rebookRefs binds both operations to one preflight, even when
  // the same task has been corrected and another attempt exists.
  const operationRef = cancelling
    ? `op_cancel_${attempt.attemptRef}`
    : `op_new_${attempt.attemptRef}`;
  const action = cancelling ? "cancel_booking" : "create_owned_order";
  const intentId = cancelling ? attempt.cancelIntentId : attempt.createIntentId;
  const actionKey = `${attempt.brandId}:${attempt.callId}:${intentId}:${action}`;
  const orderId = cancelling ? attempt.bookingRef : attempt.replacementOrderId;
  return (
    voiceOperationReceiptViewSchema.safeParse(receipt).success &&
    receipt.taskRef === attempt.taskRef &&
    receipt.operationRef === operationRef &&
    receipt.effect === effect &&
    // mapOperationReceiptRow uses operationRef for intent-only projections.
    (receipt.actionKey === operationRef || receipt.actionKey === actionKey) &&
    (receipt.resourceType === "order" || receipt.resourceType === null) &&
    (receipt.resourceRef === null
      ? receipt.state !== "succeeded"
      : receipt.resourceType === "order" && receipt.resourceRef === orderId)
  );
}

function undetermined(
  reason: string,
  cancellation: VoiceOperationReceiptView | null = null,
) {
  return {
    reason,
    cancellation,
    creation: null,
    needsFollowup: null,
    followupKey: null,
  };
}

/** A key identifies the follow-up need only. It is never an issued receipt. */
export function assessRebookFollowup(
  attempt: RebookAttempt | null,
  { cancellation, creation }: RebookReceipts,
) {
  if (!attempt || !verifiedAttempt(attempt))
    return undetermined("unverified_attempt");
  if (!cancellation || !matchesReceipt(attempt, cancellation, "cancel_booking"))
    return undetermined("unverified_cancellation");
  if (cancellation.state !== "succeeded")
    return undetermined("cancellation_not_succeeded", cancellation);
  if (creation && !matchesReceipt(attempt, creation, "create_booking"))
    return undetermined("unverified_creation", cancellation);

  const followupKey = `rebook_followup_${computePayloadHash([
    attempt.voiceSessionId,
    attempt.taskRef,
    attempt.attemptRef,
    attempt.bookingRef,
  ])}`;
  return {
    cancellation,
    creation,
    needsFollowup: creation?.state !== "succeeded",
    followupKey,
  };
}
