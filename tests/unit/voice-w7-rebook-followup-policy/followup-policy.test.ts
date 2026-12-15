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

const bound = { ...attempt, replacementOrderId: "replacement" };
const pending: VoiceOperationReceiptView = {
  ...failed,
  state: "pending",
  actionKey: "brand-1:call-1:create-1:create_owned_order",
};
const succeeded: VoiceOperationReceiptView = {
  ...pending,
  state: "succeeded",
  resourceType: "order",
  resourceRef: bound.replacementOrderId,
  receiptVersion: 2,
};

describe("VA-B11 rebooking follow-up", () => {
  it.each(["failed", "unknown"] as const)(
    "preserves the cancellation and the %s creation without claiming acceptance",
    (state) => {
      const creation = { ...failed, state };
      expect(assessRebookFollowup(attempt, { cancellation, creation })).toEqual(
        {
          kind: "assessed",
          cancellation,
          creation,
          needsFollowup: true,
          followupKey: expect.stringMatching(/^rebook_followup_/),
        },
      );
    },
  );

  it("keeps one key from a missing receipt through late success and replay", () => {
    const missing = assessRebookFollowup(attempt, {
      cancellation,
      creation: null,
    });
    expect(missing).toMatchObject({
      cancellation,
      creation: null,
      needsFollowup: true,
    });
    const waiting = assessRebookFollowup(
      attempt,
      { cancellation, creation: pending },
      missing,
    );
    expect(waiting).toMatchObject({
      creation: pending,
      needsFollowup: true,
      followupKey: missing.followupKey,
    });
    const resolved = assessRebookFollowup(
      bound,
      { cancellation, creation: succeeded },
      waiting,
    );
    expect(resolved).toMatchObject({
      cancellation,
      creation: succeeded,
      needsFollowup: false,
      followupKey: missing.followupKey,
    });
    for (const creation of [succeeded, pending, failed, null]) {
      expect(
        assessRebookFollowup(bound, { cancellation, creation }, resolved),
      ).toEqual(resolved);
    }
  });

  it("does not close on stale success, even with a later timestamp", () => {
    const latest = { ...pending, receiptVersion: 3 };
    const stale = { ...succeeded, updatedAt: "2026-12-13T01:01:00.000Z" };
    expect(
      assessRebookFollowup(
        bound,
        { cancellation, creation: stale },
        { cancellation, creation: latest },
      ),
    ).toMatchObject({ cancellation, creation: latest, needsFollowup: true });
  });

  it("checks cancellation and creation versions independently", () => {
    const rejected = {
      ...cancellation,
      state: "rejected",
      receiptVersion: 2,
    } as const;
    expect(
      assessRebookFollowup(
        bound,
        { cancellation, creation: succeeded },
        { cancellation: rejected, creation: null },
      ),
    ).toMatchObject({
      cancellation: rejected,
      needsFollowup: null,
      followupKey: null,
    });
  });

  it("does not choose between conflicting commands at the same version", () => {
    const rejected = {
      ...pending,
      state: "rejected",
      receiptVersion: 2,
    } as const;
    for (const [creation, prior] of [
      [rejected, succeeded],
      [succeeded, rejected],
    ] as const) {
      expect(
        assessRebookFollowup(
          bound,
          { cancellation, creation },
          { cancellation, creation: prior },
        ),
      ).toMatchObject({
        cancellation,
        creation: null,
        needsFollowup: null,
        followupKey: null,
      });
    }
  });
});
