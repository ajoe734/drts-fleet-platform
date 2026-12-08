import { describe, expect, it } from "vitest";

import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { createVoiceHandoffCoordinationPort } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";
import type {
  VoiceBookingRepository,
  VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import type { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";

function makeMemorySessionRepo(initial: VoiceSessionRecord) {
  let current = { ...initial };
  const repo = {
    invalidateActiveConfirmationForSession: async () => undefined,
    findSessionById: async (id: string) =>
      id === current.voiceSessionId ? { ...current } : null,
    casUpdateSessionControl: async (
      voiceSessionId: string,
      expectedVersion: number,
      patch: Partial<VoiceSessionRecord>,
    ) => {
      if (
        voiceSessionId !== current.voiceSessionId ||
        expectedVersion !== current.sessionVersion
      ) {
        return null;
      }
      current = {
        ...current,
        ...patch,
        sessionVersion: current.sessionVersion + 1,
      };
      return { ...current };
    },
  };
  return {
    getCurrent: () => ({ ...current }),
    setSession: (next: VoiceSessionRecord) => {
      current = { ...next };
    },
    repo: repo as unknown as VoiceSessionRepository,
  };
}

function makeCtx(
  voiceSessionId: string,
  leaseEpoch = 1,
): VoiceVerifiedExecutionContext {
  return {
    trusted: {
      voiceSessionId,
      resourceScopeId: "scope-taxi-1",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-1",
      providerCallId: "pcall-1",
      executionRef: "exec-handoff-1",
      sourceUtteranceRefs: [],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    },
    conversationMode: "active",
    grant: null,
    activeTaskRef: null,
  };
}

describe("VCS-HANDOFF-001 queue, cancel, takeover/media-ack gate, and callback replacement", () => {
  it("keeps dialogue active in handoff_wait on enqueue, gates connected on mediaAckAt, and handles cancel-vs-takeover cleanly (VA-H01..H06, VA-H11, VA-H12)", async () => {
    const queueSvc = new VoiceHandoffQueueService();
    const { repo, getCurrent } = makeMemorySessionRepo({
      voiceSessionId: "vs-ho-1",
      callId: "call-ho-1",
      resourceScopeId: "scope-taxi-1",
      providerAccountId: "acct-1",
      callerPhone: "0912345678",
      dialogState: "collecting",
      conversationMode: "assistant",
      controlOwner: "ai",
      leaseEpoch: 1,
      inputEpoch: 1,
      lastAppliedControlSequence: 0,
      pendingInput: false,
      confirmationState: "none",
      activeConfirmationId: null,
      commitStatus: "none",
      sessionVersion: 1,
      createdAt: new Date().toISOString(),
    } as unknown as VoiceSessionRecord);

    const bookingRepo = {
      findLatestDialogueSnapshot: async () => null,
    } as unknown as VoiceBookingRepository;
    const handoffSvc = new VoiceHandoffService(
      repo,
      {} as VoiceSessionService,
      bookingRepo,
      queueSvc,
    );
    const port = createVoiceHandoffCoordinationPort(handoffSvc);
    const ctx = makeCtx("vs-ho-1", 1);

    const req = await port.requestHandoff(
      {
        initiated_by: "customer_request",
        reason_summary: "乘客要求真人協助",
        customer_goal: "確認行程與車資",
      },
      ctx,
    );
    expect(req.outcome).toBe("ok");
    expect(req.data.status).toBe("queued");
    expect(req.data.conversation_mode).toBe("handoff_wait");
    expect(req.data.can_continue_dialogue).toBe(true);
    expect(getCurrent().controlOwner).toBe("ai");

    const handoffRef = String(req.data.handoff_ref);

    // Repeating request reuses same open handoff without duplicating queue entries.
    const dup = await port.requestHandoff(
      {
        initiated_by: "customer_request",
        reason_summary: "乘客再次詢問真人何時接",
        customer_goal: "確認等候",
      },
      ctx,
    );
    expect(dup.outcome).toBe("ok");
    expect(dup.data.handoff_ref).toBe(handoffRef);

    // Replacing waiting handoff for callback withdraws cleanly under valid leaseEpoch.
    const replaced = await port.replaceOpenHandoffForCallback({
      voiceSessionId: "vs-ho-1",
      handoffRef,
      callbackRef: "cb-101",
      expectedLeaseEpoch: 1,
    });
    expect(replaced).toEqual({ replaced: true, status: "cancelled" });

    // Re-enqueue on new session and simulate takeover -> must NOT claim connected before mediaAckAt.
    const { repo: repo2, setSession: setSession2, getCurrent: getCurrent2 } =
      makeMemorySessionRepo({
        ...getCurrent(),
        voiceSessionId: "vs-ho-2",
        callId: "call-ho-2",
        controlOwner: "ai",
        dialogState: "collecting",
        conversationMode: "assistant",
        leaseEpoch: 1,
        sessionVersion: 1,
      } as unknown as VoiceSessionRecord);
    const queueSvc2 = new VoiceHandoffQueueService();
    const handoffSvc2 = new VoiceHandoffService(
      repo2,
      {} as VoiceSessionService,
      bookingRepo,
      queueSvc2,
    );
    const port2 = createVoiceHandoffCoordinationPort(handoffSvc2);

    const req2 = await port2.requestHandoff(
      {
        initiated_by: "assistant_judgment",
        reason_summary: "需要人工覆核",
        customer_goal: "核對路線",
      },
      makeCtx("vs-ho-2", 1),
    );
    const handoffRef2 = String(req2.data.handoff_ref);

    // Begin takeover rebinds same attempt to leaseEpoch=2 and enters connecting.
    const takeover = await handoffSvc2.beginTakeover({
      voiceSessionId: "vs-ho-2",
      handoffRef: handoffRef2,
      agentId: "agent-lin",
      expectedLeaseEpoch: 1,
    });
    expect(takeover.reboundLeaseEpoch).toBe(2);
    expect(takeover.handoff.handoffStatus).toBe("connecting");

    const preAckStatus = await port2.getHandoffStatus(
      { handoff_ref: handoffRef2 },
      makeCtx("vs-ho-2", 2),
    );
    expect(preAckStatus.outcome).toBe("ok");
    expect(preAckStatus.data.status).toBe("connecting");
    expect(preAckStatus.data.media_acked).toBe(false);

    // Cancel and callback replacement fail closed once takeover began (TOO_LATE_CONNECTING).
    const lateCancel = await port2.cancelHandoff(
      { handoff_ref: handoffRef2 },
      makeCtx("vs-ho-2", 2),
    );
    expect(lateCancel.outcome).toBe("rejected");
    expect(lateCancel.error_code).toBe("TOO_LATE_CONNECTING");

    const lateReplace = await port2.replaceOpenHandoffForCallback({
      voiceSessionId: "vs-ho-2",
      handoffRef: handoffRef2,
      callbackRef: "cb-202",
      expectedLeaseEpoch: 2,
    });
    expect(lateReplace).toEqual({
      replaced: false,
      status: "connecting",
      reason: "TOO_LATE_CONNECTING",
    });

    // Simulate human owner + durable media activation ack -> only NOW status becomes connected.
    setSession2({ ...getCurrent2(), controlOwner: "human" });
    await handoffSvc2.recordMediaActivationAck({
      voiceSessionId: "vs-ho-2",
      handoffRef: handoffRef2,
      expectedLeaseEpoch: 2,
      mediaAckVersion: 1,
    });
    const ackedStatus = await port2.getHandoffStatus(
      { handoff_ref: handoffRef2 },
      makeCtx("vs-ho-2", 2),
    );
    expect(ackedStatus.data.status).toBe("connected");
    expect(ackedStatus.data.media_acked).toBe(true);
  });

  it("allows PBX reserve during ai/handoff_wait, preserves bridgeAttempt on takeover, rebinds proofs, and rejects stale leaseEpoch (F07)", async () => {
    const prevEndpoints = process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS;
    process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS = JSON.stringify([
      {
        brandId: "brand-1",
        operatorId: "agent-lin",
        endpointName: "op-lin-1",
      },
    ]);
    try {
      const queueSvc = new VoiceHandoffQueueService();
      const { repo } = makeMemorySessionRepo({
        voiceSessionId: "vs-ho-f07",
        callId: "call-ho-f07",
        resourceScopeId: "scope-taxi-1",
        providerAccountId: "acct-1",
        providerCallId: "carrier-ch-1",
        routeProfileVersion: 1,
        mediaState: "active",
        callerPhone: "0912345678",
        dialogState: "collecting",
        conversationMode: "active",
        controlOwner: "ai",
        leaseEpoch: 1,
        inputEpoch: 1,
        lastAppliedControlSequence: 0,
        pendingInput: false,
        confirmationState: "none",
        activeConfirmationId: null,
        commitStatus: "none",
        sessionVersion: 1,
        createdAt: new Date().toISOString(),
      } as unknown as VoiceSessionRecord);

      const bookingRepo = {
        findLatestDialogueSnapshot: async () => null,
        findResourceScopeById: async () => ({
          resourceScopeId: "scope-taxi-1",
          brandId: "brand-1",
          status: "active",
        }),
      } as unknown as VoiceBookingRepository;
      const handoffSvc = new VoiceHandoffService(
        repo,
        {} as VoiceSessionService,
        bookingRepo,
        queueSvc,
      );
      const port = createVoiceHandoffCoordinationPort(handoffSvc);
      const ctx = makeCtx("vs-ho-f07", 1);

      const enqueued = await port.requestHandoff(
        {
          initiated_by: "customer_request",
          reason_summary: "乘客排隊轉接測試",
          customer_goal: "測試 F07",
        },
        ctx,
      );
      const handoffId = String(enqueued.data.handoff_ref);
      await queueSvc.assignAgent(handoffId, "agent-lin");

      // While AI still controls session in handoff_wait, PBX worker can reserve!
      const reserved = await handoffSvc.reservePbxHandoff({
        voiceSessionId: "vs-ho-f07",
        resourceScopeId: "scope-taxi-1",
        routeProfileVersion: 1,
        leaseEpoch: 1,
        carrierChannelId: "carrier-ch-1",
      });
      expect(reserved).not.toBeNull();
      expect(reserved!.expectedBridgeAttempt).toBe(1);
      expect(reserved!.leaseEpoch).toBe(1);
      expect(reserved!.endpointName).toBe("op-lin-1");

      // Seed a planned proof from attempt 1 and verify beginTakeover preserves
      // bridgeAttempts=1 and rebinds proof to the new leaseEpoch=2 and sessionVersion.
      const dialPlanProof = {
        carrierChannelId: "carrier-ch-1",
        agentChannelId: "agent-ch-1",
        endpointName: "op-lin-1",
      };
      await queueSvc.updateSummaryWith(handoffId, async () => ({
        result: true,
        summary: {
          pbxDialPlan: {
            bridgeAttempt: 1,
            agentId: "agent-lin",
            leaseEpoch: 1,
            sessionVersion: reserved!.expectedSessionVersion,
            proof: dialPlanProof,
          },
        },
      }));

      const takeover = await handoffSvc.beginTakeover({
        voiceSessionId: "vs-ho-f07",
        handoffRef: handoffId,
        agentId: "agent-lin",
        expectedLeaseEpoch: 1,
      });
      expect(takeover.reboundLeaseEpoch).toBe(2);
      expect(takeover.expectedBridgeAttempt).toBe(1);
      expect(takeover.handoff.bridgeAttempts).toBe(1);
      expect(takeover.session.controlOwner).toBe("coordinator");
      expect(takeover.session.dialogState).toBe("handoff_pending");
      expect(
        (takeover.handoff.summary as Record<string, unknown>).pbxDialPlan,
      ).toEqual({
        bridgeAttempt: 1,
        agentId: "agent-lin",
        leaseEpoch: 2,
        sessionVersion: takeover.expectedSessionVersion,
        proof: dialPlanProof,
      });

      // Stale pre-takeover leaseEpoch=1 fails closed on reportPbxDialFailure & reserve.
      await expect(
        handoffSvc.reportPbxDialFailure({
          voiceSessionId: "vs-ho-f07",
          handoffId,
          resourceScopeId: "scope-taxi-1",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          expectedBridgeAttempt: 1,
          agentId: "agent-lin",
          carrierChannelId: "carrier-ch-1",
          reason: "no_answer",
        }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    } finally {
      if (prevEndpoints === undefined) {
        delete process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS;
      } else {
        process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS = prevEndpoints;
      }
    }
  });
});
