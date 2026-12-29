import { describe, expect, it, vi } from "vitest";

import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterAssistRepository } from "../../../apps/api/src/modules/callcenter-assist/callcenter-assist.repository";
import { CallcenterAssistService } from "../../../apps/api/src/modules/callcenter-assist/callcenter-assist.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { loadVoiceCallResources } from "../../../apps/api/src/modules/callcenter/voice-call-resources";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";

function createVoiceRepoMock(options: {
  callId: string;
  voiceSessionId: string;
  conversationMode?: string;
  links?: Array<{
    linkId: string;
    voiceSessionId: string;
    callId: string;
    intentId: string | null;
    resourceType: "order" | "customer_case" | "refund" | "callback" | "operation";
    resourceRef: string;
    ownershipSource: string;
    createdAt: string;
  }>;
  intents?: Array<{
    intentId: string;
    voiceSessionId: string;
    action: string;
    currentDraftVersion: number;
    boundOrderId: string | null;
    status: string;
    taskRef?: string | null;
    operationRef?: string | null;
    effect?: string | null;
    targetResourceType?: string | null;
    targetResourceRef?: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
  receipts?: Record<
    string,
    {
      operationRef: string;
      taskRef: string;
      actionKey: string;
      effect: string;
      state: "accepted" | "pending" | "succeeded" | "rejected" | "failed";
      receiptVersion?: number;
      resourceType: string | null;
      resourceRef: string | null;
      errorCode: string | null;
      updatedAt: string;
    }
  >;
  actionReceiptByKey?: { status: string; orderId: string | null } | null;
}): VoiceBookingRepository {
  return {
    isEnabled: () => true,
    findSessionByCallId: vi.fn(async (callId: string) =>
      callId === options.callId
        ? {
            voiceSessionId: options.voiceSessionId,
            callId: options.callId,
            resourceScopeId: "scope-1",
            conversationMode: options.conversationMode ?? "active",
          }
        : null,
    ),
    findResourceScopeById: vi.fn(async () => ({
      resourceScopeId: "scope-1",
      brandId: "brand-1",
    })),
    findReceiptByActionKey: vi.fn(
      async () => options.actionReceiptByKey ?? null,
    ),
    listCallResourceLinks: vi.fn(
      async (_voiceSessionId: string, resourceType?: string) => {
        const all = options.links ?? [];
        return resourceType
          ? all.filter((item) => item.resourceType === resourceType)
          : all;
      },
    ),
    listSessionIntents: vi.fn(async () => options.intents ?? []),
    findOperationReceiptByExecutionRef: vi.fn(
      async (_voiceSessionId: string, operationRef: string) =>
        options.receipts?.[operationRef] ?? null,
    ),
  } as unknown as VoiceBookingRepository;
}

describe("F12 callcenter multi-resource reader & writer parity", () => {
  it.each([7, undefined])(
    "preserves only the public receipt fields through getDraft (receiptVersion %s)",
    async (receiptVersion) => {
      const callId = "call-r08";
      const voiceSessionId = "session-r08";
      const now = "2026-12-08T01:00:00Z";
      const receipt = {
        operationRef: "op-r08",
        taskRef: "task-r08",
        effect: "create_booking",
        resourceRef: "order-r08",
        ...(receiptVersion === undefined ? {} : { receiptVersion }),
      };
      const voiceRepo = createVoiceRepoMock({
        callId,
        voiceSessionId,
        intents: [
          {
            intentId: "intent-r08",
            voiceSessionId,
            action: "create_order",
            operationRef: receipt.operationRef,
            currentDraftVersion: 3,
            boundOrderId: null,
            status: "committed",
            createdAt: now,
            updatedAt: now,
          },
        ],
        receipts: {
          [receipt.operationRef]: {
            ...receipt,
            actionKey: "internal-action",
            state: "succeeded",
            resourceType: "order",
            errorCode: null,
            updatedAt: now,
          },
        },
      });
      const assist = new CallcenterAssistService(
        new CallcenterAssistRepository(),
        undefined,
        undefined,
        voiceRepo,
      );
      await assist.seedFromVoiceHandoff({
        callId,
        voiceSessionId,
        handoffId: "handoff-r08",
        fields: {},
      });

      const resources = await loadVoiceCallResources(voiceRepo, callId);
      const draft = await assist.getDraft(callId);
      expect(voiceRepo.findOperationReceiptByExecutionRef).toHaveBeenCalledWith(
        voiceSessionId,
        receipt.operationRef,
      );
      expect
        .soft(resources?.voiceTaskReceipts)
        .toStrictEqual([
          { ...receipt, status: "succeeded", resourceType: "order" },
        ]);
      expect(draft?.draftVersion).toBe(1);
      expect(draft?.submittedOrderIds).toEqual([receipt.resourceRef]);
      expect(draft?.authoritativeReceipts).toStrictEqual([
        { ...receipt, status: "succeeded" },
      ]);
    },
  );

  it("projects multi-order, multi-case, receipts, conversationMode, and strict mediaAckAt on getDraft and CallcenterService reads", async () => {
    const callId = "CALL-F12-READ-001";
    const voiceSessionId = "vs-f12-read-001";
    const assistRepo = new CallcenterAssistRepository();
    const queue = new VoiceHandoffQueueService();
    const handoff = await queue.enqueue({
      handoffId: "hoff-f12-1",
      voiceSessionId,
      callId,
      resourceScopeId: "scope-1",
      reason: "customer_requested",
    });
    // Simulate agent connected BEFORE media ACK lands (mediaAckAt remains unset).
    await queue.assignAgent(handoff.handoffId, "agent-1");
    await queue.requestBridge(handoff.handoffId);
    await queue.confirmBridge(handoff.handoffId);

    const voiceRepo = createVoiceRepoMock({
      callId,
      voiceSessionId,
      conversationMode: "connecting",
      links: [
        {
          linkId: "lnk-1",
          voiceSessionId,
          callId,
          intentId: "int-1",
          resourceType: "order",
          resourceRef: "ORD-VOICE-1",
          ownershipSource: "receipt_bound",
          createdAt: "2026-12-08T01:00:00Z",
        },
        {
          linkId: "lnk-2",
          voiceSessionId,
          callId,
          intentId: "int-2",
          resourceType: "order",
          resourceRef: "ORD-VOICE-2",
          ownershipSource: "receipt_bound",
          createdAt: "2026-12-08T01:01:00Z",
        },
        {
          linkId: "lnk-3",
          voiceSessionId,
          callId,
          intentId: "int-3",
          resourceType: "customer_case",
          resourceRef: "CASE-VOICE-1",
          ownershipSource: "receipt_bound",
          createdAt: "2026-12-08T01:02:00Z",
        },
        {
          linkId: "lnk-4",
          voiceSessionId,
          callId,
          intentId: "int-4",
          resourceType: "customer_case",
          resourceRef: "CASE-VOICE-2",
          ownershipSource: "receipt_bound",
          createdAt: "2026-12-08T01:03:00Z",
        },
      ],
      intents: [
        {
          intentId: "int-1",
          voiceSessionId,
          action: "create_order",
          currentDraftVersion: 1,
          boundOrderId: "ORD-VOICE-1",
          status: "committed",
          taskRef: "task-1",
          operationRef: "op-1",
          effect: "create_booking",
          targetResourceType: "order",
          targetResourceRef: "ORD-VOICE-1",
          createdAt: "2026-12-08T01:00:00Z",
          updatedAt: "2026-12-08T01:00:05Z",
        },
        {
          intentId: "int-3",
          voiceSessionId,
          action: "create_case",
          currentDraftVersion: 1,
          boundOrderId: null,
          status: "committed",
          taskRef: "task-2",
          operationRef: "op-2",
          effect: "create_customer_case",
          targetResourceType: "customer_case",
          targetResourceRef: "CASE-VOICE-1",
          createdAt: "2026-12-08T01:02:00Z",
          updatedAt: "2026-12-08T01:02:05Z",
        },
      ],
      receipts: {
        "op-1": {
          operationRef: "op-1",
          taskRef: "task-1",
          actionKey: "k1",
          effect: "create_booking",
          state: "succeeded",
          receiptVersion: 1,
          resourceType: "order",
          resourceRef: "ORD-VOICE-1",
          errorCode: null,
          updatedAt: "2026-12-08T01:00:05Z",
        },
        "op-2": {
          operationRef: "op-2",
          taskRef: "task-2",
          actionKey: "k2",
          effect: "create_customer_case",
          state: "succeeded",
          receiptVersion: 1,
          resourceType: "customer_case",
          resourceRef: "CASE-VOICE-1",
          errorCode: null,
          updatedAt: "2026-12-08T01:02:05Z",
        },
      },
    });

    const assist = new CallcenterAssistService(
      assistRepo,
      undefined,
      queue,
      voiceRepo,
    );
    await assist.seedFromVoiceHandoff({
      callId,
      handoffId: handoff.handoffId,
      voiceSessionId,
      fields: {},
    });

    const draftBeforeAck = await assist.getDraft(callId);
    expect(draftBeforeAck).not.toBeNull();
    expect(draftBeforeAck?.submittedOrderIds).toEqual([
      "ORD-VOICE-1",
      "ORD-VOICE-2",
    ]);
    expect(draftBeforeAck?.submittedCaseIds).toEqual([
      "CASE-VOICE-1",
      "CASE-VOICE-2",
    ]);
    expect(draftBeforeAck?.conversationMode).toBe("connecting");
    // Connected queue status alone must never fake mediaAcked = true.
    expect(draftBeforeAck?.handoffMediaAcked).toBe(false);
    expect(draftBeforeAck?.authoritativeReceipts).toHaveLength(2);

    // Once mediaAckAt is persisted, handoffMediaAcked becomes true.
    await queue.mutateItemWith(handoff.handoffId, async (item) => ({
      next: { ...item, mediaAckAt: "2026-12-08T01:04:00Z" },
      result: undefined,
    }));
    const draftAfterAck = await assist.getDraft(callId);
    expect(draftAfterAck?.handoffMediaAcked).toBe(true);

    const callcenter = new CallcenterService(
      new AuditNotificationService(),
      undefined,
      voiceRepo,
      undefined,
      queue,
    );
    callcenter.upsertExternalSession({
      callId,
      callType: "booking",
      callerPhone: "0912345678",
      agentId: "agent-1",
    });

    const sessionRead = await callcenter.getCallSessionForRead(callId);
    expect(sessionRead.voiceSessionId).toBe(voiceSessionId);
    expect(sessionRead.conversationMode).toBe("connecting");
    expect(sessionRead.handoffMediaAcked).toBe(true);
    expect(sessionRead.linkedOrderId).toBe("ORD-VOICE-1");
    expect(sessionRead.linkedOrderIds).toEqual([
      "ORD-VOICE-1",
      "ORD-VOICE-2",
    ]);
    expect(sessionRead.linkedCaseNo).toBe("CASE-VOICE-1");
    expect(sessionRead.linkedCaseNos).toEqual([
      "CASE-VOICE-1",
      "CASE-VOICE-2",
    ]);
    expect(sessionRead.voiceTaskReceipts).toHaveLength(2);

    const listed = await callcenter.listCallSessionsForRead();
    const listedTarget = listed.find((s) => s.callId === callId);
    expect(listedTarget?.linkedOrderIds).toEqual([
      "ORD-VOICE-1",
      "ORD-VOICE-2",
    ]);
    expect(listedTarget?.linkedCaseNos).toEqual([
      "CASE-VOICE-1",
      "CASE-VOICE-2",
    ]);
  });

  it("supports multi-order and multi-case linking while preserving default VOICE_ORDER_ALREADY_LINKED guard", async () => {
    const callId = "CALL-F12-WRITE-001";
    const voiceSessionId = "vs-f12-write-001";
    const voiceRepo = createVoiceRepoMock({
      callId,
      voiceSessionId,
      conversationMode: "active",
      links: [
        {
          linkId: "lnk-ord-1",
          voiceSessionId,
          callId,
          intentId: "int-1",
          resourceType: "order",
          resourceRef: "ORD-1",
          ownershipSource: "receipt_bound",
          createdAt: "2026-12-08T01:00:00Z",
        },
        {
          linkId: "lnk-ord-2",
          voiceSessionId,
          callId,
          intentId: "int-2",
          resourceType: "order",
          resourceRef: "ORD-2",
          ownershipSource: "receipt_bound",
          createdAt: "2026-12-08T01:01:00Z",
        },
      ],
      intents: [
        {
          intentId: "int-1",
          voiceSessionId,
          action: "create_order",
          currentDraftVersion: 1,
          boundOrderId: "ORD-1",
          status: "committed",
          createdAt: "2026-12-08T01:00:00Z",
          updatedAt: "2026-12-08T01:00:05Z",
        },
      ],
      actionReceiptByKey: { status: "succeeded", orderId: "ORD-1" },
    });

    const callcenter = new CallcenterService(
      new AuditNotificationService(),
      undefined,
      voiceRepo,
    );
    callcenter.upsertExternalSession({
      callId,
      callType: "booking",
      callerPhone: "0912000111",
      agentId: "agent-2",
    });

    const first = await callcenter.linkOrderToExistingSession(callId, {
      orderId: "ORD-1",
    });
    expect(first.linkedOrderId).toBe("ORD-1");
    expect(first.linkedOrderIds).toEqual(["ORD-1"]);

    // Unauthorized random third order still rejects with VOICE_ORDER_ALREADY_LINKED.
    await expect(
      callcenter.linkOrderToExistingSession(callId, { orderId: "ORD-ROGUE" }),
    ).rejects.toMatchObject({ code: "VOICE_ORDER_ALREADY_LINKED" });

    // Second order authorized by voice call_resource_link succeeds and appends.
    const second = await callcenter.linkOrderToExistingSession(callId, {
      orderId: "ORD-2",
    });
    expect(second.linkedOrderId).toBe("ORD-1");
    expect(second.linkedOrderIds).toEqual(["ORD-1", "ORD-2"]);

    // Explicit multi-order opt-in succeeds and appends.
    const third = await callcenter.linkOrderToExistingSession(callId, {
      orderId: "ORD-3",
      allowAdditionalOrder: true,
    });
    expect(third.linkedOrderId).toBe("ORD-1");
    expect(third.linkedOrderIds).toEqual(["ORD-1", "ORD-2", "ORD-3"]);

    // Multi-case linking keeps primary linkedCaseNo as latest while retaining full linkedCaseNos history.
    const caseOne = await callcenter.linkCaseToCallSession(callId, "CASE-1");
    expect(caseOne.linkedCaseNo).toBe("CASE-1");
    expect(caseOne.linkedCaseNos).toEqual(["CASE-1"]);

    const caseTwo = await callcenter.linkCaseToCallSession(callId, "CASE-2");
    expect(caseTwo.linkedCaseNo).toBe("CASE-2");
    expect(caseTwo.linkedCaseNos).toEqual(["CASE-1", "CASE-2"]);
  });
});
