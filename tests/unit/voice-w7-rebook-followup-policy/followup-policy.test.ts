import type { VoiceOperationReceiptView } from "@drts/contracts";
import { describe, expect, it } from "vitest";
import { assessRebookFollowup } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-policy";

const attempt = {
  voiceSessionId: "session-1",
  brandId: "brand-1",
  callId: "call-1",
  taskRef: "task_rebook_a",
  attemptRef: "rebook_123",
  bookingRef: "original",
  cancelIntentId: "cancel-1",
  createIntentId: "create-1",
  replacementOrderId: null,
};

const cancellation: VoiceOperationReceiptView = {
  operationRef: "op_cancel_rebook_123",
  taskRef: attempt.taskRef,
  actionKey: "op_cancel_rebook_123",
  effect: "cancel_booking",
  state: "succeeded",
  receiptVersion: 1,
  resourceType: "order",
  resourceRef: attempt.bookingRef,
  updatedAt: "2026-12-12T01:00:00.000Z",
};

const failed: VoiceOperationReceiptView = {
  operationRef: "op_new_rebook_123",
  taskRef: attempt.taskRef,
  actionKey: "op_new_rebook_123",
  effect: "create_booking",
  state: "failed",
  receiptVersion: 1,
  resourceType: null,
  resourceRef: null,
  updatedAt: "2026-12-12T01:01:00.000Z",
};

describe("VA-B11 rebooking follow-up", () => {
  it.each(["failed", "unknown"] as const)(
    "preserves the cancellation and the %s creation without claiming acceptance",
    (state) => {
      const creation = { ...failed, state };
      expect(assessRebookFollowup(attempt, { cancellation, creation })).toEqual(
        {
          cancellation,
          creation,
          needsFollowup: true,
          followupKey: expect.stringMatching(/^rebook_followup_/),
        },
      );
    },
  );
});
