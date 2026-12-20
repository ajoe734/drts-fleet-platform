import { describe, expect, it } from "vitest";
import {
  handoffPublicStatusSchema,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
} from "@drts/contracts";

import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import type { HandoffQueueItem } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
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

function makeToolCallCtx(voiceSessionId: string, leaseEpoch = 1) {
  const claims: VoiceCapabilityTokenClaims = {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 300,
    servicePrincipalId: "test-worker",
    voiceSessionId,
    resourceScopeId: "scope-taxi-1",
    routeProfileVersion: 1,
    leaseEpoch,
    scopes: ["session_execute", "handoff_request"],
  };
  return {
    claims,
    trustedContext: {
      voiceSessionId,
      resourceScopeId: "scope-taxi-1",
      routeProfileVersion: 1,
      controlOwner: "ai" as const,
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
    authorizedOrderIds: [],
    signal: new AbortController().signal,
  };
}

function makeDomainHandoffPort(
  bookingRepo: VoiceBookingRepository,
  handoffSvc: VoiceHandoffService,
) {
  const toolPorts = new VoiceHandoffToolPorts(bookingRepo, handoffSvc);
  const domainPorts = new VoiceDomainToolPorts(toolPorts, undefined, undefined);
  return {
    toolPorts,
    run: (
      toolCall: Extract<
        VoiceAgentToolCall,
        { name: "request_handoff" | "get_handoff_status" | "cancel_handoff" }
      >,
      voiceSessionId: string,
      leaseEpoch = 1,
    ) =>
      domainPorts.executeToolCall(
        toolCall,
        makeToolCallCtx(voiceSessionId, leaseEpoch),
      ),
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
      findSessionById: repo.findSessionById,
      findLatestDialogueSnapshot: async () => null,
    } as unknown as VoiceBookingRepository;
    const handoffSvc = new VoiceHandoffService(
      repo,
      {} as VoiceSessionService,
      bookingRepo,
      queueSvc,
    );
    const { run } = makeDomainHandoffPort(bookingRepo, handoffSvc);

    const req = await run(
      {
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "乘客要求真人協助",
          customer_goal: "確認行程與車資",
        },
      },
      "vs-ho-1",
      1,
    );
    expect(req.outcome).toBe("ok");
    expect(req.data.status).toBe("queued");
    expect(req.data.conversation_mode).toBe("handoff_wait");
    expect(req.data.can_continue_dialogue).toBe(true);
    expect(getCurrent().controlOwner).toBe("ai");

    const handoffRef = String(req.data.handoff_ref);

    // Repeating request reuses same open handoff without duplicating queue entries.
    const dup = await run(
      {
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "乘客再次詢問真人何時接",
          customer_goal: "確認等候",
        },
      },
      "vs-ho-1",
      1,
    );
    expect(dup.outcome).toBe("ok");
    expect(dup.data.handoff_ref).toBe(handoffRef);

    // Replacing waiting handoff for callback withdraws cleanly under valid leaseEpoch.
    const replaced = await handoffSvc.cancelHandoff({
      voiceSessionId: "vs-ho-1",
      handoffRef,
      expectedLeaseEpoch: 1,
      replacedByCallbackId: "cb-101",
    });
    expect(replaced).toMatchObject({ ok: true, status: "cancelled" });

    // Re-enqueue on new session and simulate takeover -> must NOT claim connected before mediaAckAt.
    const {
      repo: repo2,
      setSession: setSession2,
      getCurrent: getCurrent2,
    } = makeMemorySessionRepo({
      ...getCurrent(),
      voiceSessionId: "vs-ho-2",
      callId: "call-ho-2",
      controlOwner: "ai",
      dialogState: "collecting",
      conversationMode: "assistant",
      leaseEpoch: 1,
      sessionVersion: 1,
    } as unknown as VoiceSessionRecord);
    const bookingRepo2 = {
      findSessionById: repo2.findSessionById,
      findLatestDialogueSnapshot: async () => null,
    } as unknown as VoiceBookingRepository;
    const queueSvc2 = new VoiceHandoffQueueService();
    const handoffSvc2 = new VoiceHandoffService(
      repo2,
      {} as VoiceSessionService,
      bookingRepo2,
      queueSvc2,
    );
    const { run: run2 } = makeDomainHandoffPort(bookingRepo2, handoffSvc2);

    const req2 = await run2(
      {
        name: "request_handoff",
        args: {
          initiated_by: "assistant_judgment",
          reason_summary: "需要人工覆核",
          customer_goal: "核對路線",
        },
      },
      "vs-ho-2",
      1,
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

    const preAckStatus = await run2(
      { name: "get_handoff_status", args: { handoff_ref: handoffRef2 } },
      "vs-ho-2",
      2,
    );
    expect(preAckStatus.outcome).toBe("ok");
    expect(preAckStatus.data.status).toBe("connecting");
    expect(preAckStatus.data.media_acked).toBe(false);

    // Cancel and callback replacement fail closed once takeover began (TOO_LATE_CONNECTING).
    const lateCancel = await run2(
      { name: "cancel_handoff", args: { handoff_ref: handoffRef2 } },
      "vs-ho-2",
      2,
    );
    expect(lateCancel.outcome).toBe("rejected");
    expect(lateCancel.error_code).toBe("TOO_LATE_CONNECTING");

    const lateReplace = await handoffSvc2.cancelHandoff({
      voiceSessionId: "vs-ho-2",
      handoffRef: handoffRef2,
      expectedLeaseEpoch: 2,
      replacedByCallbackId: "cb-202",
    });
    expect(lateReplace).toMatchObject({
      ok: false,
      errorCode: "TOO_LATE_CONNECTING",
    });

    // Simulate human owner + durable media activation ack -> only NOW status becomes connected.
    setSession2({ ...getCurrent2(), controlOwner: "human" });
    await handoffSvc2.recordMediaActivationAck({
      voiceSessionId: "vs-ho-2",
      handoffRef: handoffRef2,
      expectedLeaseEpoch: 2,
      mediaAckVersion: 1,
    });
    const ackedStatus = await run2(
      { name: "get_handoff_status", args: { handoff_ref: handoffRef2 } },
      "vs-ho-2",
      2,
    );
    expect(ackedStatus.data.status).toBe("connected");
    expect(ackedStatus.data.media_acked).toBe(true);
  });

  it("reports ringing and can_cancel=true after operator claim via assignAgent, allows cancel_handoff before takeover, and fences late beginTakeover (VA-H05, VA-H06)", async () => {
    const queueSvc = new VoiceHandoffQueueService();
    const { repo, getCurrent } = makeMemorySessionRepo({
      voiceSessionId: "vs-ho-claim-1",
      callId: "call-ho-claim-1",
      resourceScopeId: "scope-taxi-1",
      providerAccountId: "acct-1",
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
      findSessionById: repo.findSessionById,
      findLatestDialogueSnapshot: async () => null,
    } as unknown as VoiceBookingRepository;
    const handoffSvc = new VoiceHandoffService(
      repo,
      {} as VoiceSessionService,
      bookingRepo,
      queueSvc,
    );
    const { run, toolPorts } = makeDomainHandoffPort(bookingRepo, handoffSvc);

    // 1. Enqueue waiting handoff -> queued, AI retains controlOwner
    const req = await run(
      {
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "乘客要求真人協助",
          customer_goal: "修改行程並確認車資",
        },
      },
      "vs-ho-claim-1",
      1,
    );
    expect(req.outcome).toBe("ok");
    expect(req.data.status).toBe("queued");
    expect(req.data.can_cancel).toBe(true);
    const handoffRef = String(req.data.handoff_ref);

    // 2. Operator claims the queue item via assignAgent (assigned / ringing, not yet beginTakeover)
    const assigned = await queueSvc.assignAgent(handoffRef, "agent-chen");
    expect(assigned.status).toBe("assigned");
    expect(assigned.handoffStatus).toBe("ringing");
    expect(assigned.assignedAgentId).toBe("agent-chen");
    expect(getCurrent().controlOwner).toBe("ai");

    // 3. get_handoff_status (service, VoiceDomainToolPorts, and VoiceHandoffToolPorts) MUST report ringing + can_cancel=true
    const serviceStatus = await handoffSvc.getHandoffStatus(
      "vs-ho-claim-1",
      handoffRef,
    );
    expect(serviceStatus).toMatchObject({
      handoffRef,
      status: "ringing",
      canCancel: true,
      mediaAcked: false,
      assignedAgentId: "agent-chen",
    });

    const domainStatus = await run(
      { name: "get_handoff_status", args: { handoff_ref: handoffRef } },
      "vs-ho-claim-1",
      1,
    );
    expect(domainStatus.outcome).toBe("ok");
    expect(handoffPublicStatusSchema.parse(domainStatus.data.status)).toBe(
      "ringing",
    );
    expect(domainStatus.data.can_cancel).toBe(true);
    expect(domainStatus.data.media_acked).toBe(false);
    expect(domainStatus.data.assigned_agent_id).toBe("agent-chen");

    const toolPortStatus = await toolPorts.executeHandoffTool(
      { name: "get_handoff_status", args: { handoff_ref: handoffRef } },
      makeToolCallCtx("vs-ho-claim-1", 1),
    );
    expect(toolPortStatus.outcome).toBe("ok");
    expect(toolPortStatus.data.status).toBe("ringing");
    expect(toolPortStatus.data.can_cancel).toBe(true);

    // Idempotent request_handoff during claim also reuses the ringing handoff with can_cancel=true
    const reused = await run(
      {
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "詢問真人進度",
          customer_goal: "確認是否有人接手",
        },
      },
      "vs-ho-claim-1",
      1,
    );
    expect(reused.outcome).toBe("ok");
    expect(reused.data.handoff_ref).toBe(handoffRef);
    expect(reused.data.status).toBe("ringing");
    expect(reused.data.can_cancel).toBe(true);

    // 4. cancel_handoff succeeds while claimed/ringing, clears assignment, restores active AI mode
    const cancelled = await run(
      { name: "cancel_handoff", args: { handoff_ref: handoffRef } },
      "vs-ho-claim-1",
      1,
    );
    expect(cancelled.outcome).toBe("ok");
    expect(cancelled.data.status).toBe("cancelled");
    expect(cancelled.data.conversation_mode).toBe("active");
    expect(getCurrent().controlOwner).toBe("ai");
    expect(getCurrent().conversationMode).toBe("active");

    const itemAfterCancel = await queueSvc.getHandoffItem(handoffRef);
    expect(itemAfterCancel?.status).toBe("cancelled");
    expect(itemAfterCancel?.handoffStatus).toBe("cancelled");
    expect(itemAfterCancel?.assignedAgentId).toBeNull();

    // 5. Late beginTakeover after cancel is fenced (VOICE_HANDOFF_INVALID_STATE)
    await expect(
      handoffSvc.beginTakeover({
        voiceSessionId: "vs-ho-claim-1",
        handoffRef,
        agentId: "agent-chen",
        expectedLeaseEpoch: 1,
      }),
    ).rejects.toMatchObject({ code: "VOICE_HANDOFF_INVALID_STATE" });
  });

  it("maps legacy/raw assigned queue items (without handoffStatus or with raw assigned/stale queued handoffStatus) to ringing with canCancel=true", async () => {
    const baseSession: VoiceSessionRecord = {
      voiceSessionId: "vs-ho-raw-assigned",
      callId: "call-ho-raw-assigned",
      resourceScopeId: "scope-taxi-1",
      providerAccountId: "acct-1",
      callerPhone: "0912345678",
      dialogState: "handoff_wait",
      conversationMode: "handoff_wait",
      controlOwner: "ai",
      leaseEpoch: 1,
      inputEpoch: 1,
      lastAppliedControlSequence: 0,
      pendingInput: false,
      confirmationState: "none",
      activeConfirmationId: null,
      commitStatus: "none",
      sessionVersion: 2,
      createdAt: new Date().toISOString(),
    } as unknown as VoiceSessionRecord;
    const { repo } = makeMemorySessionRepo(baseSession);
    const bookingRepo = {
      findSessionById: repo.findSessionById,
      findLatestDialogueSnapshot: async () => null,
    } as unknown as VoiceBookingRepository;

    for (const variant of [
      { handoffStatus: undefined },
      { handoffStatus: "assigned" },
      { handoffStatus: "queued" },
    ]) {
      const rawItem: HandoffQueueItem = {
        handoffId: "ho-raw-1",
        voiceSessionId: "vs-ho-raw-assigned",
        callId: "call-ho-raw-assigned",
        resourceScopeId: "scope-taxi-1",
        priority: "normal",
        reason: "customer_request",
        status: "assigned",
        ...(variant.handoffStatus !== undefined
          ? { handoffStatus: variant.handoffStatus }
          : {}),
        assignedAgentId: "agent-legacy",
        targetKind: "human_queue",
        target: "ops-default-queue",
        summary: null,
        enqueuedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        redispatchCount: 0,
        bridgeAttempts: 0,
        lastError: null,
      };
      const fakeQueue = {
        getHandoffItem: async () => ({ ...rawItem }),
        findActiveForSession: async () => ({ ...rawItem }),
      } as unknown as VoiceHandoffQueueService;
      const svc = new VoiceHandoffService(
        repo,
        {} as VoiceSessionService,
        bookingRepo,
        fakeQueue,
      );
      const { run } = makeDomainHandoffPort(bookingRepo, svc);

      const status = await run(
        { name: "get_handoff_status", args: { handoff_ref: "ho-raw-1" } },
        "vs-ho-raw-assigned",
        1,
      );
      expect(status.outcome).toBe("ok");
      expect(status.data.status).toBe("ringing");
      expect(status.data.can_cancel).toBe(true);

      // Even if a service stub returns raw status="assigned", VoiceHandoffToolPorts normalizes it to "ringing"
      const directHandoffSvc = {
        enqueueWaitingHandoff: svc.enqueueWaitingHandoff.bind(svc),
        cancelHandoff: svc.cancelHandoff.bind(svc),
        getHandoffStatus: async () => ({
          handoffRef: "ho-raw-1",
          status: "assigned" as never,
          conversationMode: "handoff_wait" as const,
          canCancel: true,
          mediaAcked: false,
          assignedAgentId: "agent-legacy",
        }),
      } as unknown as VoiceHandoffService;
      const { run: runDirect } = makeDomainHandoffPort(
        bookingRepo,
        directHandoffSvc,
      );
      const normalized = await runDirect(
        { name: "get_handoff_status", args: { handoff_ref: "ho-raw-1" } },
        "vs-ho-raw-assigned",
        1,
      );
      expect(normalized.data.status).toBe("ringing");
      expect(normalized.data.can_cancel).toBe(true);
    }
  });

  it("handles claimSession + callback replacement cleanly and probes concurrent cancel-vs-beginTakeover and lease rebind fencing (VA-H06, VA-H11)", async () => {
    // Part A: claimSession -> ringing -> cancelHandoff(replacedByCallbackId) succeeds before takeover
    const queueA = new VoiceHandoffQueueService();
    const { repo: repoA } = makeMemorySessionRepo({
      voiceSessionId: "vs-ho-race-a",
      callId: "call-ho-race-a",
      resourceScopeId: "scope-taxi-1",
      providerAccountId: "acct-1",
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
    const bookingRepoA = {
      findSessionById: repoA.findSessionById,
      findLatestDialogueSnapshot: async () => null,
    } as unknown as VoiceBookingRepository;
    const svcA = new VoiceHandoffService(
      repoA,
      {} as VoiceSessionService,
      bookingRepoA,
      queueA,
    );
    const { run: runA } = makeDomainHandoffPort(bookingRepoA, svcA);
    const reqA = await runA(
      {
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "要求專員協助",
          customer_goal: "確認行程",
        },
      },
      "vs-ho-race-a",
      1,
    );
    const handoffRefA = String(reqA.data.handoff_ref);

    // Concurrent claimSession by two operators -> strictly one succeeds
    const claimResults = await Promise.allSettled([
      queueA.claimSession({ callId: "call-ho-race-a", operatorId: "op-1" }),
      queueA.claimSession({ callId: "call-ho-race-a", operatorId: "op-2" }),
    ]);
    const fulfilledClaims = claimResults.filter(
      (r): r is PromiseFulfilledResult<HandoffQueueItem | null> =>
        r.status === "fulfilled",
    );
    const rejectedClaims = claimResults.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilledClaims).toHaveLength(1);
    expect(rejectedClaims).toHaveLength(1);
    expect(rejectedClaims[0]?.reason).toMatchObject({
      code: "VOICE_HANDOFF_ALREADY_ASSIGNED",
    });

    const claimedStatusA = await runA(
      { name: "get_handoff_status", args: { handoff_ref: handoffRefA } },
      "vs-ho-race-a",
      1,
    );
    expect(claimedStatusA.data.status).toBe("ringing");
    expect(claimedStatusA.data.can_cancel).toBe(true);

    const replacedA = await svcA.cancelHandoff({
      voiceSessionId: "vs-ho-race-a",
      handoffRef: handoffRefA,
      expectedLeaseEpoch: 1,
      replacedByCallbackId: "cb-claim-replace-1",
    });
    expect(replacedA).toMatchObject({ ok: true, status: "cancelled" });

    // Part B: Concurrent beginTakeover vs cancelHandoff on the same attempt & leaseEpoch=1
    const queueB = new VoiceHandoffQueueService();
    const {
      repo: repoB,
      getCurrent: getCurrentB,
      setSession: setSessionB,
    } = makeMemorySessionRepo({
      voiceSessionId: "vs-ho-race-b",
      callId: "call-ho-race-b",
      resourceScopeId: "scope-taxi-1",
      providerAccountId: "acct-1",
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
    const bookingRepoB = {
      findSessionById: repoB.findSessionById,
      findLatestDialogueSnapshot: async () => null,
    } as unknown as VoiceBookingRepository;
    const svcB = new VoiceHandoffService(
      repoB,
      {} as VoiceSessionService,
      bookingRepoB,
      queueB,
    );
    const { run: runB } = makeDomainHandoffPort(bookingRepoB, svcB);
    const reqB = await runB(
      {
        name: "request_handoff",
        args: {
          initiated_by: "assistant_judgment",
          reason_summary: "爭議協調",
          customer_goal: "人工覆核",
        },
      },
      "vs-ho-race-b",
      1,
    );
    const handoffRefB = String(reqB.data.handoff_ref);
    await queueB.assignAgent(handoffRefB, "agent-wu");

    // Trigger beginTakeover and cancelHandoff concurrently with the same leaseEpoch=1
    const [takeoverOutcome, cancelOutcome] = await Promise.all([
      svcB.beginTakeover({
        voiceSessionId: "vs-ho-race-b",
        handoffRef: handoffRefB,
        agentId: "agent-wu",
        expectedLeaseEpoch: 1,
      }),
      runB(
        { name: "cancel_handoff", args: { handoff_ref: handoffRefB } },
        "vs-ho-race-b",
        1,
      ),
    ]);

    // beginTakeover won the queue mutex first -> same attempt rebound to leaseEpoch=2
    expect(takeoverOutcome.reboundLeaseEpoch).toBe(2);
    expect(takeoverOutcome.handoff.handoffId).toBe(handoffRefB);
    expect(takeoverOutcome.handoff.reboundLeaseEpoch).toBe(2);
    expect(getCurrentB().leaseEpoch).toBe(2);
    expect(getCurrentB().controlOwner).toBe("coordinator");

    // Racing cancelHandoff (even holding the old leaseEpoch=1) MUST fail closed with TOO_LATE_CONNECTING
    expect(cancelOutcome.outcome).toBe("rejected");
    expect(cancelOutcome.error_code).toBe("TOO_LATE_CONNECTING");

    // Old leaseEpoch=1 cannot re-takeover or recordMediaActivationAck on the rebound attempt
    await expect(
      svcB.beginTakeover({
        voiceSessionId: "vs-ho-race-b",
        handoffRef: handoffRefB,
        agentId: "agent-wu",
        expectedLeaseEpoch: 1,
      }),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });

    // Even if queue bridge status becomes "connected" before durable mediaAckAt, public status stays "connecting"
    await queueB.confirmBridge(handoffRefB);
    const unackedConnected = await runB(
      { name: "get_handoff_status", args: { handoff_ref: handoffRefB } },
      "vs-ho-race-b",
      2,
    );
    expect(unackedConnected.data.status).toBe("connecting");
    expect(unackedConnected.data.media_acked).toBe(false);
    expect(unackedConnected.data.can_cancel).toBe(false);

    // Media ack requires committed human owner + rebound leaseEpoch=2
    await expect(
      svcB.recordMediaActivationAck({
        voiceSessionId: "vs-ho-race-b",
        handoffRef: handoffRefB,
        expectedLeaseEpoch: 2,
        mediaAckVersion: 1,
      }),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });

    setSessionB({ ...getCurrentB(), controlOwner: "human" });
    await expect(
      svcB.recordMediaActivationAck({
        voiceSessionId: "vs-ho-race-b",
        handoffRef: handoffRefB,
        expectedLeaseEpoch: 1,
        mediaAckVersion: 1,
      }),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });

    await svcB.recordMediaActivationAck({
      voiceSessionId: "vs-ho-race-b",
      handoffRef: handoffRefB,
      expectedLeaseEpoch: 2,
      mediaAckVersion: 1,
    });
    const finalStatus = await runB(
      { name: "get_handoff_status", args: { handoff_ref: handoffRefB } },
      "vs-ho-race-b",
      2,
    );
    expect(finalStatus.data.status).toBe("connected");
    expect(finalStatus.data.media_acked).toBe(true);
    expect(finalStatus.data.can_cancel).toBe(false);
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
        findSessionById: repo.findSessionById,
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
      const { run } = makeDomainHandoffPort(bookingRepo, handoffSvc);

      const enqueued = await run(
        {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "乘客排隊轉接測試",
            customer_goal: "測試 F07",
          },
        },
        "vs-ho-f07",
        1,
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
