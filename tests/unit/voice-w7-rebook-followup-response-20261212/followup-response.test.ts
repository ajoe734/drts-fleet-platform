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
const verified = {
  binding: { callId, attemptRef, bookingRef, originalVersion: 7 },
  cancellation: {
    ...step,
    intentId: "cancel-private",
    operationRef: `op_cancel_${attemptRef}`,
    effect: "cancel_booking" as const,
  },
  creation: {
    ...step,
    intentId: "create-private",
    operationRef: `op_new_${attemptRef}`,
    effect: "create_booking" as const,
  },
} satisfies VerifiedRebookPreflight;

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

  it.each([
    ["accepted", "已收到建立新訂單的請求，結果待確認。"],
    ["pending", "新訂單仍在建立中。"],
    ["failed", "新訂單建立失敗。"],
    ["rejected", "建立新訂單的請求被拒絕。"],
    ["unknown", "新訂單的建立結果待確認。"],
  ] as const)(
    "reports %s creation separately from tracking and case intake",
    async (state, creation) => {
      const f = fixture();
      f.receipts.creation = {
        ...receipt("creation", state),
        pendingReason: "測試乘客 0900000000",
        rejectionCode: "private-code",
      };
      const before = await f.read();
      expect(buildRebookFollowupResponse(before).message).toBe(
        `原訂單已取消。${creation}是否已登記後續追蹤仍待確認。`,
      );
      const first = await f.sync();
      expect(first).toMatchObject({
        kind: "pending",
        eventAction: "recorded",
        formalCaseAccepted: false,
      });
      const snapshot = structuredClone(first);
      const response = buildRebookFollowupResponse(first);
      expect(response).toEqual({
        cancellation: "原訂單已取消。",
        creation,
        followup: "已登記後續追蹤。",
        message: `原訂單已取消。${creation}已登記後續追蹤。`,
      });
      expect(first).toEqual(snapshot);
      const replay = await f.sync();
      expect(replay.eventAction).toBe("reused");
      expect(buildRebookFollowupResponse(replay)).toEqual(response);
      expect(f.events).toHaveLength(1);

      // No live creation receipt on restart. The verified event retains it.
      const restart = fixture(structuredClone(f.events));
      const progress = await restart.read();
      expect(progress.eventAction).toBe("none");
      expect(buildRebookFollowupResponse(progress)).toEqual(response);
    },
  );

  it("distinguishes a successful retry from a durable resolution, including on restart", async () => {
    const f = fixture();
    const initial = await f.sync();
    expect(buildRebookFollowupResponse(initial).message).toBe(
      "原訂單已取消。新訂單的建立結果待確認。已登記後續追蹤。",
    );
    f.receipts.creation = receipt("creation", "failed");
    expect(buildRebookFollowupResponse(await f.sync()).creation).toBe(
      "新訂單建立失敗。",
    );
    f.receipts.creation = receipt("creation", "succeeded", 2);
    const progress = await f.read();
    expect(progress).toMatchObject({ kind: "resolved", resolvedEvent: null });
    expect(buildRebookFollowupResponse(progress).message).toBe(
      "原訂單已取消。新訂單已建立。已有追蹤紀錄，是否完成追蹤仍待確認。",
    );
    const resolved = await f.sync();
    expect(resolved).toMatchObject({
      kind: "resolved",
      eventAction: "recorded",
    });
    const response = buildRebookFollowupResponse(resolved);
    expect(response.message).toBe(
      "原訂單已取消。新訂單已建立。後續追蹤已完成。",
    );
    expect(buildRebookFollowupResponse(await f.sync())).toEqual(response);
    expect(f.events).toHaveLength(2);
    const restart = fixture(structuredClone(f.events));
    restart.receipts.creation = receipt("creation", "succeeded", 2);
    expect(buildRebookFollowupResponse(await restart.read())).toEqual(response);
  });

  it("does not invent a resolved event for first-attempt success", async () => {
    const f = fixture();
    f.receipts.creation = receipt("creation", "succeeded");
    const result = await f.sync();
    expect(result.kind).toBe("not_needed");
    expect(buildRebookFollowupResponse(result).message).toBe(
      "原訂單已取消。新訂單已建立。無需後續追蹤。",
    );
    expect(f.events).toHaveLength(0);
  });

  it.each([
    ["accepted", "已收到取消原訂單的請求，結果待確認。"],
    ["pending", "原訂單的取消仍在處理中。"],
    ["rejected", "取消原訂單的請求被拒絕。"],
    ["failed", "原訂單取消失敗。"],
    ["unknown", "原訂單的取消結果待確認。"],
    [null, "原訂單的取消結果待確認。"],
  ] as const)(
    "does not infer cancellation from intent or creation when cancellation is %s",
    async (state, cancellation) => {
      const f = fixture();
      f.receipts.cancellation = state && receipt("cancellation", state);
      f.receipts.creation = receipt("creation", "succeeded");
      const result = await f.sync();
      expect(result.kind).toBe("undetermined");
      expect(buildRebookFollowupResponse(result).message).toBe(
        `${cancellation}新訂單的建立結果待確認。後續追蹤狀態待確認。`,
      );
      expect(f.events).toHaveLength(0);
    },
  );

  it("does not trust a consumed proposal or a case claim in a conflicting event", async () => {
    const f = fixture();
    await f.sync();
    const [event] = f.events;
    if (!event) throw new Error("Expected a persisted pending event");
    event.publicProjection = {
      ...event.publicProjection,
      proposalStatus: "consumed",
      formalCaseAccepted: true,
    };
    const result = await fixture(f.events).read();
    expect(result).toMatchObject({
      kind: "undetermined",
      reason: "invalid_followup_event",
      cancellation: null,
    });
    expect(buildRebookFollowupResponse(result).message).toBe(
      "原訂單的取消結果待確認。新訂單的建立結果待確認。後續追蹤狀態待確認。",
    );
  });

  it.each(["cancellation", "creation"] as const)(
    "only states facts retained after a same-version %s conflict",
    async (operation) => {
      const f = fixture();
      f.receipts.creation = receipt("creation", "failed");
      await f.sync();
      f.receipts[operation] = receipt(operation, "rejected");
      const result = await f.read();
      expect(result).toMatchObject({
        kind: "undetermined",
        reason: `${operation}_version_conflict`,
      });
      const cancellation =
        operation === "creation"
          ? "原訂單已取消。"
          : "原訂單的取消結果待確認。";
      expect(buildRebookFollowupResponse(result).message).toBe(
        `${cancellation}新訂單的建立結果待確認。後續追蹤狀態待確認。`,
      );
    },
  );
});
