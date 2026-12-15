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
  const { replacementOrderId } = attempt;
  return (
    [
      attempt.voiceSessionId,
      attempt.brandId,
      attempt.callId,
      attempt.taskRef,
      attempt.attemptRef,
      attempt.bookingRef,
      attempt.cancelIntentId,
      attempt.createIntentId,
    ].every(validRef) &&
    attempt.cancelIntentId !== attempt.createIntentId &&
    (replacementOrderId === null ||
      (validRef(replacementOrderId) &&
        replacementOrderId !== attempt.bookingRef))
  );
}

function latestReceipt(
  attempt: RebookAttempt,
  effect: "cancel_booking" | "create_booking",
  current: VoiceOperationReceiptView | null,
  previous: VoiceOperationReceiptView | null = null,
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
  for (const receipt of [current, previous]) {
    if (receipt === null) continue;
    if (
      !voiceOperationReceiptViewSchema.safeParse(receipt).success ||
      receipt.taskRef !== attempt.taskRef ||
      receipt.operationRef !== operationRef ||
      receipt.effect !== effect ||
      (receipt.actionKey !== operationRef && receipt.actionKey !== actionKey) ||
      (receipt.resourceType !== "order" && receipt.resourceType !== null) ||
      (receipt.resourceRef === null
        ? receipt.state === "succeeded"
        : receipt.resourceType !== "order" || receipt.resourceRef !== orderId)
    )
      return "mismatch";
  }
  if (!current || !previous) return current ?? previous;
  if (current.receiptVersion !== previous.receiptVersion)
    return current.receiptVersion > previous.receiptVersion
      ? current
      : previous;

  // mapOperationReceiptRow projects an intent without a command at version 1
  // with actionKey = operationRef. The first durable command also starts at 1.
  if (current.actionKey !== previous.actionKey && current.receiptVersion === 1)
    return current.actionKey === actionKey ? current : previous;
  if (
    current.state !== previous.state ||
    current.resourceRef !== previous.resourceRef ||
    current.resourceType !== previous.resourceType ||
    current.actionKey !== previous.actionKey
  )
    return "conflict";
  return previous;
}

function undetermined(
  reason: string,
  cancellation: VoiceOperationReceiptView | null = null,
) {
  return {
    kind: "undetermined",
    reason,
    cancellation,
    creation: null,
    needsFollowup: null,
    followupKey: null,
  } as const;
}

/**
 * Supply the last verified pair on replay. An undetermined result must not
 * replace it or close a follow-up. The key identifies a need, never a receipt.
 */
export function assessRebookFollowup(
  attempt: RebookAttempt | null,
  current: RebookReceipts,
  previous?: RebookReceipts,
) {
  if (!attempt || !verifiedAttempt(attempt))
    return undetermined("unverified_attempt");
  const cancellation = latestReceipt(
    attempt,
    "cancel_booking",
    current.cancellation,
    previous?.cancellation,
  );
  if (cancellation === "conflict")
    return undetermined("cancellation_version_conflict");
  if (!cancellation || cancellation === "mismatch")
    return undetermined("unverified_cancellation");
  if (cancellation.state !== "succeeded")
    return undetermined("cancellation_not_succeeded", cancellation);
  const creation = latestReceipt(
    attempt,
    "create_booking",
    current.creation,
    previous?.creation,
  );
  if (creation === "conflict")
    return undetermined("creation_version_conflict", cancellation);
  if (creation === "mismatch")
    return undetermined("unverified_creation", cancellation);

  const followupKey = `rebook_followup_${computePayloadHash([
    attempt.brandId,
    attempt.callId,
    attempt.voiceSessionId,
    attempt.taskRef,
    attempt.attemptRef,
    attempt.bookingRef,
  ])}`;
  return {
    kind: "assessed",
    cancellation,
    creation,
    needsFollowup: creation?.state !== "succeeded",
    followupKey,
  } as const;
}
