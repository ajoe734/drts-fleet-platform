import { describe, expect, it, vi } from "vitest";

import { AuditNotificationService } from "../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterRepository } from "../../apps/api/src/modules/callcenter/callcenter.repository";
import { CallcenterService } from "../../apps/api/src/modules/callcenter/callcenter.service";
import type { VoiceBookingRepository } from "../../apps/api/src/modules/voice-booking/voice-booking.repository";

type FakeVoiceFixture = {
  session?: { voiceSessionId: string; resourceScopeId: string } | null;
  intent?: {
    intentId: string;
    action: string;
    boundOrderId: string | null;
  } | null;
  resourceScope?: { brandId: string } | null;
  receipt?: {
    status: "pending" | "succeeded" | "rejected";
    orderId: string | null;
  } | null;
};

/**
 * A minimal `VoiceBookingRepository` double for exercising
 * `CallcenterService`'s SD §7.4 link-order fence without a real database --
 * only the four read methods `resolveVoiceOrderFence` actually calls.
 */
function createFakeVoiceBookingRepository(fixture: FakeVoiceFixture) {
  return {
    isEnabled: () => true,
    findSessionByCallId: vi.fn(async () => fixture.session ?? null),
    listSessionIntents: vi.fn(async () =>
      fixture.intent ? [fixture.intent] : [],
    ),
    findResourceScopeById: vi.fn(async () => fixture.resourceScope ?? null),
    findReceiptByActionKey: vi.fn(async () => fixture.receipt ?? null),
  } as unknown as VoiceBookingRepository;
}

describe("callcenter service", () => {
  it("opens, fetches, and closes a call session", () => {
    const auditService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditService);

    const session = callcenterService.openCallSession(
      {
        callType: "booking",
        callerPhone: "0911222333",
        agentId: "AGENT-0021",
      },
      "request-open",
    );

    expect(session.status).toBe("active");
    expect(session.flags).toContain("recording_pending");
    expect(callcenterService.getCallSession(session.callId).callId).toBe(
      session.callId,
    );

    const closedSession = callcenterService.closeCallSession(
      session.callId,
      {
        endedAt: "2026-04-10T10:20:00Z",
      },
      "request-close",
    );

    expect(closedSession.status).toBe("closed");
    expect(closedSession.endedAt).toBe("2026-04-10T10:20:00Z");
    expect(closedSession.flags).toContain("closed");
  });

  it("tracks identity, ETA reply, callback queue, and recording-missing state for operator workflow", async () => {
    const auditService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditService);

    const session = callcenterService.openCallSession({
      callType: "booking",
      callerPhone: "0911555666",
      agentId: "AGENT-0033",
      agentIdentityAnnounced: false,
    });

    const announced = callcenterService.announceAgentIdentity(session.callId, {
      agentId: "AGENT-0033",
      announcedAt: "2026-04-10T09:02:00Z",
    });
    const linked = await callcenterService.linkOrderToExistingSession(
      session.callId,
      {
        orderId: "order-demo-operator-001",
      },
    );
    const quoted = callcenterService.quoteEta(session.callId, {
      etaMinutes: 14,
      quotedAt: "2026-04-10T09:03:00Z",
    });
    const callback = callcenterService.createCallbackTask(session.callId, {
      dueAt: "2026-04-10T09:30:00Z",
      note: "Call back after dispatch board refresh",
    });
    const completed = callcenterService.completeCallbackTask(
      callback.callbackTaskId,
      {
        note: "Customer updated",
        completedAt: "2026-04-10T09:40:00Z",
      },
    );
    const closed = callcenterService.closeCallSession(session.callId, {
      endedAt: "2026-04-10T09:45:00Z",
    });

    expect(announced.agentIdentityAnnounced).toBe(true);
    expect(linked.linkedOrderId).toBe("order-demo-operator-001");
    expect(quoted.lastEtaQuotedMinutes).toBe(14);
    expect(callback.status).toBe("pending");
    expect(completed.status).toBe("completed");
    expect(closed.flags).toContain("recording_missing");
    expect(callcenterService.listCallbackTasks()).toHaveLength(1);
    expect(auditService.listAuditLogs()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actionName: "announce_agent_identity" }),
        expect.objectContaining({ actionName: "quote_call_eta" }),
        expect.objectContaining({ actionName: "create_callback_task" }),
        expect.objectContaining({ actionName: "complete_callback_task" }),
      ]),
    );
  });

  it("attaches a recording callback to a linked call session", () => {
    const auditService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditService);

    const session = callcenterService.linkOrderToCallSession({
      callId: "CALL-20260410-000501",
      callType: "booking",
      callerPhone: "0911222333",
      agentId: "AGENT-0021",
      linkedOrderId: "order-demo-001",
      recordingId: null,
    });

    const attached = callcenterService.attachRecordingCallback(
      session.callId,
      {
        recordingId: "REC-20260410-000501",
        providerRecordingRef: "cti-ref-501",
        recordingUrl: "https://recordings.example.com/REC-20260410-000501",
        startedAt: "2026-04-10T09:00:00Z",
        endedAt: "2026-04-10T09:20:00Z",
        agentId: "AGENT-0021",
      },
      "request-recording",
    );

    expect(attached.recordingId).toBe("REC-20260410-000501");
    expect(attached.flags).toContain("recording_bound");
    expect(attached.flags).not.toContain("recording_pending");
    expect(auditService.listAuditLogs()[0]?.actionName).toBe(
      "attach_recording_callback",
    );
  });

  it("keeps late-linked closed sessions in recording_pending when sandbox already marked recording pending", async () => {
    const auditService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditService);

    callcenterService.upsertExternalSession({
      callId: "cti-sandbox-call-001",
      callType: "booking",
      callerPhone: "0911000001",
      agentId: "ops-001",
      startedAt: "2026-05-19T05:00:00.000Z",
      endedAt: "2026-05-19T05:08:00.000Z",
    });

    const pending = callcenterService.markRecordingPending(
      "cti-sandbox-call-001",
      {
        agentId: "ops-001",
        startedAt: "2026-05-19T05:00:00.000Z",
        endedAt: "2026-05-19T05:08:00.000Z",
      },
    );
    const linked = await callcenterService.linkOrderToExistingSession(
      "cti-sandbox-call-001",
      {
        orderId: "order-late-link-001",
      },
    );

    expect(pending.recordingState).toBe("pending");
    expect(linked.recordingState).toBe("pending");
    expect(linked.flags).toContain("recording_pending");
    expect(linked.flags).not.toContain("recording_missing");
  });

  it("rehydrates persisted sessions and writes new sessions through the repository", async () => {
    const auditService = new AuditNotificationService();
    const upsertSession = vi.fn(async () => undefined);
    const repository = {
      loadSessions: vi.fn(async () => [
        {
          callId: "CALL-20260410-000099",
          callType: "booking",
          callerPhone: "0900111222",
          agentId: "AGENT-0099",
          agentIdentityAnnounced: true,
          agentIdentityAnnouncedAt: "2026-04-10T09:00:00Z",
          status: "active",
          startedAt: "2026-04-10T09:00:00Z",
          endedAt: null,
          recordingId: null,
          providerRecordingRef: null,
          recordingUrl: null,
          linkedOrderId: "order-demo-099",
          linkedCaseNo: null,
          lastEtaQuotedMinutes: null,
          lastEtaQuotedAt: null,
          callbackTask: null,
          flags: ["recording_pending"],
        },
      ]),
      upsertSession,
      reportPersistenceFailure: vi.fn(),
    } as unknown as CallcenterRepository;

    const callcenterService = new CallcenterService(auditService, repository);

    await callcenterService.onModuleInit();

    expect(
      callcenterService.getCallSession("CALL-20260410-000099").linkedOrderId,
    ).toBe("order-demo-099");

    const session = callcenterService.openCallSession({
      callType: "general_inquiry",
      callerPhone: "0911000222",
      agentId: "AGENT-0100",
    });

    await Promise.resolve();

    expect(session.callId).toBe("CALL-20260410-000100");
    expect(upsertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: "CALL-20260410-000100",
        callerPhone: "0911000222",
      }),
    );
  });

  describe("SD §7.4 voice fence on link-order", () => {
    it("rejects rebinding a call already bound to a different AI-originated order", async () => {
      const auditService = new AuditNotificationService();
      const voiceBookingRepository = createFakeVoiceBookingRepository({
        session: { voiceSessionId: "vs-001", resourceScopeId: "scope-001" },
        intent: {
          intentId: "intent-001",
          action: "create_owned_order",
          boundOrderId: "order-bound-001",
        },
        resourceScope: { brandId: "brand-001" },
        receipt: { status: "succeeded", orderId: "order-bound-001" },
      });
      const callcenterService = new CallcenterService(
        auditService,
        undefined,
        voiceBookingRepository,
      );
      callcenterService.upsertExternalSession({ callId: "call-fence-001" });

      await expect(
        callcenterService.linkOrderToExistingSession("call-fence-001", {
          orderId: "order-different-001",
        }),
      ).rejects.toMatchObject({ code: "VOICE_ORDER_ALREADY_LINKED" });
    });

    it("allows re-linking the same call to the order it is already bound to", async () => {
      const auditService = new AuditNotificationService();
      const voiceBookingRepository = createFakeVoiceBookingRepository({
        session: { voiceSessionId: "vs-002", resourceScopeId: "scope-002" },
        intent: {
          intentId: "intent-002",
          action: "create_owned_order",
          boundOrderId: "order-bound-002",
        },
        resourceScope: { brandId: "brand-002" },
        receipt: { status: "succeeded", orderId: "order-bound-002" },
      });
      const callcenterService = new CallcenterService(
        auditService,
        undefined,
        voiceBookingRepository,
      );
      callcenterService.upsertExternalSession({ callId: "call-fence-002" });

      const session = await callcenterService.linkOrderToExistingSession(
        "call-fence-002",
        { orderId: "order-bound-002" },
      );

      expect(session.linkedOrderId).toBe("order-bound-002");
    });

    it("rejects linking any order while an AI command is still pending reconciliation", async () => {
      const auditService = new AuditNotificationService();
      const voiceBookingRepository = createFakeVoiceBookingRepository({
        session: { voiceSessionId: "vs-003", resourceScopeId: "scope-003" },
        intent: {
          intentId: "intent-003",
          action: "create_owned_order",
          boundOrderId: null,
        },
        resourceScope: { brandId: "brand-003" },
        receipt: { status: "pending", orderId: null },
      });
      const callcenterService = new CallcenterService(
        auditService,
        undefined,
        voiceBookingRepository,
      );
      callcenterService.upsertExternalSession({ callId: "call-fence-003" });

      await expect(
        callcenterService.linkOrderToExistingSession("call-fence-003", {
          orderId: "order-manual-003",
        }),
      ).rejects.toMatchObject({ code: "VOICE_ACTION_PENDING" });
    });

    it("falls through to legacy behavior when the call has no voice session", async () => {
      const auditService = new AuditNotificationService();
      const voiceBookingRepository = createFakeVoiceBookingRepository({
        session: null,
      });
      const callcenterService = new CallcenterService(
        auditService,
        undefined,
        voiceBookingRepository,
      );
      callcenterService.upsertExternalSession({ callId: "call-fence-004" });

      const session = await callcenterService.linkOrderToExistingSession(
        "call-fence-004",
        { orderId: "order-manual-004" },
      );

      expect(session.linkedOrderId).toBe("order-manual-004");
    });
  });
});
