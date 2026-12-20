import type { VoiceOperationReceiptView } from "@drts/contracts";
import { describe, expect, it } from "vitest";
import {
  readRebookFollowupProgress,
  syncRebookFollowupEvents,
} from "../../../apps/api/src/modules/voice-booking/rebooking/followup-events";
import type { VerifiedRebookPreflight } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-readback";
import { buildRebookFollowupResponse } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-response";
import type {
  VoiceApplicationEventRecord,
  VoiceBookingRepository,
  VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";

const voiceSessionId = "session-private";
const attemptRef = "rebook_private";
const bookingRef = "original-private";
const replacement = "replacement-private";
const callId = "call-private";
const now = "2026-12-12T03:00:00.000Z";
const step = {
  voiceSessionId,
  taskRef: "task_rebook_private",
  resourceRefs: [bookingRef],
  resourceVersions: { [bookingRef]: "7" },
};
const verified: VerifiedRebookPreflight = {
  binding: { callId, attemptRef, bookingRef, originalVersion: 7 },
  cancellation: {
    ...step,
    intentId: "cancel-private",
    operationRef: `op_cancel_${attemptRef}`,
    effect: "cancel_booking",
  },
  creation: {
    ...step,
    intentId: "create-private",
    operationRef: `op_new_${attemptRef}`,
    effect: "create_booking",
  },
};

function receipt(
  operation: "cancellation" | "creation",
  state: VoiceOperationReceiptView["state"],
  receiptVersion = 1,
): VoiceOperationReceiptView {
  const { taskRef, operationRef, effect } = verified[operation];
  const resourceRef =
    operation === "cancellation"
      ? bookingRef
      : state === "succeeded"
        ? replacement
        : null;
  return {
    taskRef,
    operationRef,
    effect,
    actionKey: operationRef,
    state,
    receiptVersion,
    resourceRef,
    resourceType: resourceRef ? "order" : null,
    updatedAt: now,
  };
}

// Stub only repository I/O. The real readback, receipt policy and event
// reconciliation run on each call, with no in-process previous assessment.
function fixture(events: VoiceApplicationEventRecord[] = []) {
  const receipts: Record<
    "cancellation" | "creation",
    VoiceOperationReceiptView | null
  > = {
    cancellation: receipt("cancellation", "succeeded"),
    creation: null,
  };
  const tx: VoiceQueryExecutor = {
    query() {
      throw new Error("Unexpected SQL");
    },
  };
  const repo = {
    async findSessionById() {
      return { voiceSessionId, callId, resourceScopeId: "scope-private" };
    },
    async findResourceScopeById() {
      return { scopeId: "scope-private", brandId: "brand-private" };
    },
    async findIntentByOperationRef(_: string, ref: string) {
      if (ref === verified.cancellation.operationRef) {
        return {
          ...verified.cancellation,
          action: "cancel_booking",
          status: "committed",
          targetResourceType: "order",
          targetResourceRef: bookingRef,
          boundOrderId: bookingRef,
        };
      }
      const boundOrderId =
        receipts.creation?.state === "succeeded" ? replacement : null;
      return {
        ...verified.creation,
        action: "create_owned_order",
        status: boundOrderId ? "committed" : "drafting",
        boundOrderId,
      };
    },
    async findOperationReceiptByExecutionRef(_: string, ref: string) {
      return ref === verified.cancellation.operationRef
        ? receipts.cancellation
        : receipts.creation;
    },
    async listApplicationEvents() {
      return structuredClone(events);
    },
    async appendApplicationEvent(
      input: Parameters<VoiceBookingRepository["appendApplicationEvent"]>[0],
    ) {
      const event = {
        taskRef: null,
        operationRef: null,
        handoffRef: null,
        resourceVersion: null,
        causationRef: null,
        ...input,
        applicationEventId: `private-${events.length + 1}`,
        eventSequence: events.length + 1,
        createdAt: now,
      };
      events.push(structuredClone(event));
      return event;
    },
  } as unknown as VoiceBookingRepository;
  return {
    events,
    receipts,
    read: () => readRebookFollowupProgress(repo, tx, voiceSessionId, verified),
    sync: () =>
      syncRebookFollowupEvents(repo, tx, voiceSessionId, verified, {
        occurredAt: now,
      }),
  };
}

describe("VA-B11 passenger rebooking response", () => {
  it("keeps both the missing creation and the unsaved follow-up unconfirmed", async () => {
    const progress = await fixture().read();
    expect(progress).toMatchObject({
      kind: "pending",
      needsFollowup: true,
      cancellation: { state: "succeeded" },
      creation: null,
      pendingEvent: null,
    });
    expect(buildRebookFollowupResponse(progress)).toEqual({
      cancellation: "原訂單已取消。",
      creation: "新訂單的建立結果待確認。",
      followup: "是否已登記後續追蹤仍待確認。",
      message:
        "原訂單已取消。新訂單的建立結果待確認。是否已登記後續追蹤仍待確認。",
    });
  });
});
