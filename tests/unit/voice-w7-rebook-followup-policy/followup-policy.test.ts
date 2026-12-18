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
  it.each([
    failed,
    { ...failed, state: "unknown" },
    { ...failed, state: "accepted" },
    pending,
    { ...pending, state: "rejected", rejectionCode: "NOT_AVAILABLE" },
  ] satisfies VoiceOperationReceiptView[])(
    "preserves the cancellation and the $state creation without inventing a receipt",
    (creation) => {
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

  it("recognizes the first durable result after a version-one intent projection in either arrival order", () => {
    const unknown = { ...failed, state: "unknown" } as const;
    const committed = { ...succeeded, receiptVersion: 1 };
    const partial = assessRebookFollowup(attempt, {
      cancellation,
      creation: unknown,
    });
    const result = assessRebookFollowup(
      bound,
      { cancellation, creation: committed },
      partial,
    );
    expect(result).toMatchObject({
      creation: committed,
      needsFollowup: false,
      followupKey: partial.followupKey,
    });
    expect(
      assessRebookFollowup(bound, { cancellation, creation: unknown }, result),
    ).toEqual(result);
  });

  it("keeps one key from a missing receipt through late success and replay", () => {
    const missing = assessRebookFollowup(attempt, {
      cancellation,
      creation: null,
    });
    expect(missing).toMatchObject({
      cancellation,
      creation: null,
      needsFollowup: true,
      followupKey: expect.any(String),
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

  it("distinguishes a new preflight under the same task and order", () => {
    const original = assessRebookFollowup(attempt, {
      cancellation,
      creation: failed,
    });
    const op = "op_cancel_rebook_456";
    const next = assessRebookFollowup(
      { ...attempt, attemptRef: "rebook_456" },
      {
        cancellation: { ...cancellation, operationRef: op, actionKey: op },
        creation: null,
      },
    );
    expect(next.needsFollowup).toBe(true);
    expect(next.followupKey).not.toBe(original.followupKey);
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

  it("leaves a conflicting cancellation unresolved even with a successful creation", () => {
    expect(
      assessRebookFollowup(
        bound,
        { cancellation, creation: succeeded },
        { cancellation: { ...cancellation, state: "failed" }, creation: null },
      ),
    ).toMatchObject({
      kind: "undetermined",
      reason: "cancellation_version_conflict",
      cancellation: null,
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
        kind: "undetermined",
        reason: "creation_version_conflict",
        cancellation,
        creation: null,
        needsFollowup: null,
        followupKey: null,
      });
    }
  });
});

describe("rebooking evidence boundaries", () => {
  it("does not attribute an ambiguous composite action key to this call", () => {
    // The same string could also belong to brand 'brand-1:x', call 'call-1'.
    const creation = {
      ...succeeded,
      actionKey: "brand-1:x:call-1:create-1:create_owned_order",
    };
    expect(
      assessRebookFollowup(
        { ...bound, callId: "x:call-1" },
        { cancellation, creation },
      ),
    ).toMatchObject({
      kind: "undetermined",
      reason: "unverified_creation",
      cancellation,
      needsFollowup: null,
    });
  });

  it.each([
    null,
    { ...attempt, voiceSessionId: "" },
    { ...attempt, taskRef: "" },
    { ...attempt, attemptRef: " " },
    { ...attempt, bookingRef: "" },
    { ...attempt, createIntentId: attempt.cancelIntentId },
    { ...attempt, replacementOrderId: attempt.bookingRef },
  ])("requires independent attempt and order identities (%#)", (binding) => {
    expect(
      assessRebookFollowup(binding, { cancellation, creation: failed }),
    ).toMatchObject({
      kind: "undetermined",
      reason: "unverified_attempt",
      cancellation: null,
      creation: null,
      needsFollowup: null,
      followupKey: null,
    });
  });

  it.each([
    null,
    { ...cancellation, resourceRef: "other" },
    { ...cancellation, resourceRef: null },
    { ...cancellation, resourceType: "customer_case" },
    { ...cancellation, effect: "change_booking" },
    { ...cancellation, taskRef: "task_rebook_b" },
    {
      ...cancellation,
      operationRef: "op_cancel_rebook_456",
      actionKey: "op_cancel_rebook_456",
    },
    { ...cancellation, actionKey: "brand-1:call-1:create-1:cancel_booking" },
  ] satisfies (VoiceOperationReceiptView | null)[])(
    "cannot infer cancellation from an unrelated or missing receipt (%#)",
    (receipt) => {
      expect(
        assessRebookFollowup(bound, {
          cancellation: receipt,
          creation: succeeded,
        }),
      ).toMatchObject({
        kind: "undetermined",
        reason: "unverified_cancellation",
        cancellation: null,
        creation: null,
        needsFollowup: null,
        followupKey: null,
      });
    },
  );

  it.each(["failed", "unknown", "pending", "accepted", "rejected"] as const)(
    "does not open or close a partial-success follow-up for a %s cancellation",
    (state) => {
      const receipt = { ...cancellation, state };
      expect(
        assessRebookFollowup(attempt, {
          cancellation: receipt,
          creation: failed,
        }),
      ).toMatchObject({
        kind: "undetermined",
        reason: "cancellation_not_succeeded",
        cancellation: receipt,
        needsFollowup: null,
        followupKey: null,
      });
    },
  );

  it.each([
    { effect: "cancel_booking" },
    { taskRef: "task_rebook_b" },
    { operationRef: "op_new_rebook_456", actionKey: "op_new_rebook_456" },
    { operationRef: cancellation.operationRef },
    { actionKey: "brand-2:call-1:create-1:create_owned_order" },
    { actionKey: "brand-1:call-2:create-1:create_owned_order" },
    { actionKey: "brand-1:call-1:create-2:create_owned_order" },
    { actionKey: "brand-1:call-1:create-1:cancel_booking" },
    { resourceType: "customer_case" },
    { resourceType: null },
    { resourceRef: "another-order" },
    { resourceRef: attempt.bookingRef },
    { resourceRef: null },
    { receiptVersion: 0 },
  ] satisfies Partial<VoiceOperationReceiptView>[])(
    "retains only the known cancellation on mismatched creation evidence (%#)",
    (patch) => {
      const foreign = { ...succeeded, ...patch };
      const current = { cancellation, creation: foreign };
      const prior = { cancellation, creation: pending };
      for (const result of [
        assessRebookFollowup(bound, current, prior),
        assessRebookFollowup(bound, prior, current),
      ]) {
        expect(result).toMatchObject({
          kind: "undetermined",
          reason: "unverified_creation",
          cancellation,
          creation: null,
          needsFollowup: null,
          followupKey: null,
        });
      }
    },
  );

  it("requires the independent new order binding even for matching command keys", () => {
    const command = {
      ...cancellation,
      actionKey: "brand-1:call-1:cancel-1:cancel_booking",
    };
    const receipts = { cancellation: command, creation: succeeded };
    expect(assessRebookFollowup(attempt, receipts)).toMatchObject({
      kind: "undetermined",
      reason: "unverified_creation",
      cancellation: command,
      needsFollowup: null,
    });
    expect(assessRebookFollowup(bound, receipts)).toMatchObject({
      ...receipts,
      needsFollowup: false,
    });
  });
});
