import { describe, expect, it, vi } from "vitest";
import type {
  VoiceConfirmationSlot,
  VoiceUtteranceEvidence,
} from "@drts/contracts";

import {
  createVoiceCallbackEffectHandler,
  createVoiceCallbackToolPort,
  parseCallbackWindow,
} from "../../../apps/api/src/modules/voice-booking/voice-callback-tools";
import type {
  VoiceCallbackService,
  VoiceCallbackTaskRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import type {
  VoiceBookingRepository,
  VoiceIdentityGrantRecord,
  VoiceProposalRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import type {
  VoiceConfirmationEffectInput,
  VoiceVerifiedExecutionContext,
} from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";
import {
  createVoiceHandoffCoordinationPort,
} from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import type { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import type { VoiceSessionRecord } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";

const SID = "vs-cb-1";

function makeCtx(
  leaseEpoch = 1,
  voiceSessionId: string = SID,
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
      executionRef: "exec-cb-1",
      sourceUtteranceRefs: [],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    },
    conversationMode: "active",
    grant: null,
    activeTaskRef: null,
  };
}

function makeSlot(
  overrides: Partial<VoiceConfirmationSlot> = {},
): VoiceConfirmationSlot {
  return {
    slotId: "slot-1",
    voiceSessionId: SID,
    operationRef: "op_cb_1",
    proposalRef: "prop_cb_1",
    proposalVersion: 1,
    effect: "schedule_callback",
    purpose: "schedule_callback",
    readbackPlaybackId: "pb-1",
    playbackGeneration: 1,
    leaseEpoch: 1,
    armedAfterPlaybackSeq: 1,
    state: "armed",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

function makeEvidence(
  overrides: Partial<VoiceUtteranceEvidence> = {},
): VoiceUtteranceEvidence {
  return {
    evidenceRef: "ev-1",
    voiceSessionId: SID,
    callerLegId: "leg-1",
    inputItemId: "item-1",
    inputSequence: 1,
    startedAfterPlaybackSeq: 0,
    echoFiltered: true,
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeTaskRecord(
  overrides: Partial<VoiceCallbackTaskRecord> = {},
): VoiceCallbackTaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: "cb-task-1",
    voiceSessionId: SID,
    resourceScopeId: "scope-taxi-1",
    brandId: "",
    callId: "",
    contactRole: "callbackRecipient",
    contactName: "",
    contactPhone: "",
    consentRef: "consent-1",
    consentSnapshotHash: "hash-1",
    reason: "voice_callback",
    priority: "normal",
    dueAt: now,
    scheduledAt: now,
    status: "pending",
    ownerClaimLease: null,
    assignedOperatorId: null,
    claimExpiresAt: null,
    version: 1,
    attemptCount: 0,
    maxAttempts: 3,
    lastOutcome: null,
    actionKey: "action-1",
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    ...overrides,
  };
}

function makeProposalRecord(
  payload: Record<string, unknown>,
  overrides: Partial<VoiceProposalRecord> = {},
): VoiceProposalRecord {
  return {
    proposalId: "proposal-id-1",
    proposalRef: "prop_cb_1",
    voiceSessionId: SID,
    intentId: "intent-1",
    taskRef: "task_cb_1",
    operationRef: "op_cb_1",
    proposalVersion: 1,
    effect: "schedule_callback",
    resourceRefs: [],
    payload,
    payloadHash: "hash-matches",
    resourceVersions: {},
    policyVersion: "callback-v1",
    identityGrantRef: "grant-1",
    locationEvidenceRefs: [],
    amountMinor: null,
    currency: null,
    amountBasis: null,
    authoritativeReadback: "readback",
    readbackVersion: "v1",
    confirmationPurpose: "schedule_callback",
    status: "awaiting_confirmation",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeEffectInput(
  overrides: Partial<VoiceConfirmationEffectInput> = {},
): VoiceConfirmationEffectInput {
  return {
    voiceSessionId: SID,
    proposal: {
      proposalRef: "prop_cb_1",
      proposalVersion: 1,
      taskRef: "task_cb_1",
      operationRef: "op_cb_1",
      effect: "schedule_callback",
      resourceRefs: [],
      payloadHash: "hash-matches",
      resourceVersions: {},
      policyVersion: "callback-v1",
      locationEvidenceRefs: [],
      authoritativeReadback: "readback",
      readbackVersion: "v1",
      confirmationPurpose: "schedule_callback",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    slot: makeSlot(),
    evidence: makeEvidence(),
    grant: null,
    ...overrides,
  };
}

describe("VCS-CALLBACK-001 parseCallbackWindow", () => {
  it("parses an explicit start..end range into UTC scheduledAt/dueAt", () => {
    const result = parseCallbackWindow(
      "2026-12-09T10:00:00+08:00..2026-12-09T11:00:00+08:00",
      Date.now(),
    );
    expect(result.scheduledAt).toBe("2026-12-09T02:00:00.000Z");
    expect(result.dueAt).toBe("2026-12-09T03:00:00.000Z");
  });

  it("parses a single timestamp into scheduledAt with a default due window", () => {
    const result = parseCallbackWindow(
      "2026-12-09T10:00:00+08:00",
      Date.now(),
      1_800_000,
    );
    expect(result.scheduledAt).toBe("2026-12-09T02:00:00.000Z");
    expect(result.dueAt).toBe("2026-12-09T02:30:00.000Z");
  });

  it("honestly reports null rather than fabricating a time for unparseable natural language", () => {
    const result = parseCallbackWindow("今天下午三點後", Date.now());
    expect(result.scheduledAt).toBeNull();
    expect(result.dueAt).toBeNull();
  });

  it("rejects an inverted range instead of silently swapping it", () => {
    const result = parseCallbackWindow(
      "2026-12-09T11:00:00+08:00..2026-12-09T10:00:00+08:00",
      Date.now(),
    );
    expect(result.scheduledAt).toBeNull();
    expect(result.dueAt).toBeNull();
  });
});

describe("VCS-CALLBACK-001 prepareCallback (sealed, durable contact binding)", () => {
  const grant: VoiceIdentityGrantRecord = {
    grantId: "grant-id-1",
    grantRef: "grant-1",
    voiceSessionId: SID,
    purpose: "callback_contact",
    subjectRef: null,
    actorRole: "callback_recipient",
    contactRef: "cb_vs-cb-1_3",
    maskedDestination: "0912-***-678",
    verifiedMethod: "sms_otp",
    accountVerified: false,
    allowedResourceRefs: [],
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    revokedAt: null,
    createdAt: new Date().toISOString(),
  };

  function makeRepository(overrides: Record<string, unknown> = {}) {
    return {
      listActiveIdentityGrants: vi.fn(async () => [grant]),
      createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => ({
        intentId: "intent-1",
        ...input,
      })),
      createProposal: vi.fn(async (input: Record<string, unknown>) => ({
        ...input,
        proposalId: "proposal-id-1",
        status: "prepared",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })),
      ...overrides,
    } as unknown as Pick<
      VoiceBookingRepository,
      "listActiveIdentityGrants" | "createOrGetTaskIntent" | "createProposal"
    >;
  }

  function makeContactService(overrides: Record<string, unknown> = {}) {
    return {
      getEffectiveContactsDurable: vi.fn(async () => ({
        callbackRecipientRevisionNumber: 3,
        callbackRecipientConsentRef: "consent-ref-3",
      })),
      ...overrides,
    } as unknown as Pick<VoiceContactService, "getEffectiveContactsDurable">;
  }

  it("rejects IDENTITY_REQUIRED when contact_ref has no verified callback_contact grant", async () => {
    const port = createVoiceCallbackToolPort({
      repository: makeRepository({
        listActiveIdentityGrants: vi.fn(async () => []),
      }),
      contactService: makeContactService(),
    });
    const result = await port.prepareCallback(
      {
        contact_ref: "cb_unknown",
        callback_window: "2026-12-09T10:00:00+08:00",
        pending_goal: "改約回撥",
      },
      makeCtx(),
    );
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("IDENTITY_REQUIRED");
  });

  it("rejects IDENTITY_REQUIRED when the grant exists but no sealed consent/revision is effective yet", async () => {
    const port = createVoiceCallbackToolPort({
      repository: makeRepository(),
      contactService: makeContactService({
        getEffectiveContactsDurable: vi.fn(async () => null),
      }),
    });
    const result = await port.prepareCallback(
      {
        contact_ref: grant.contactRef!,
        callback_window: "2026-12-09T10:00:00+08:00",
        pending_goal: "改約回撥",
      },
      makeCtx(),
    );
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("IDENTITY_REQUIRED");
  });

  it("seals the current durable contact revision/consent and parsed window into the proposal payload", async () => {
    const repository = makeRepository();
    const port = createVoiceCallbackToolPort({
      repository,
      contactService: makeContactService(),
    });
    const result = await port.prepareCallback(
      {
        contact_ref: grant.contactRef!,
        callback_window: "2026-12-09T10:00:00+08:00..2026-12-09T11:00:00+08:00",
        pending_goal: "改約回撥",
        replace_handoff_ref: "handoff_1",
      },
      makeCtx(),
    );
    expect(result.outcome).toBe("ok");
    expect(result.data.effect).toBe("schedule_callback");
    expect(String(result.data.authoritative_readback)).toContain(
      "0912-***-678",
    );
    expect(String(result.data.authoritative_readback)).toContain(
      "並取消目前專員排隊等候",
    );

    const createProposalCall = (
      repository.createProposal as unknown as ReturnType<typeof vi.fn>
    ).mock.calls[0]![0] as Record<string, unknown>;
    expect(createProposalCall.payload).toMatchObject({
      contactRef: grant.contactRef,
      contactRevisionNumber: 3,
      consentRef: "consent-ref-3",
      scheduledAt: "2026-12-09T02:00:00.000Z",
      dueAt: "2026-12-09T03:00:00.000Z",
      replaceHandoffRef: "handoff_1",
    });
    expect(createProposalCall.resourceRefs).toEqual(["handoff_1"]);
  });
});

describe("VCS-CALLBACK-001 schedule_callback effect: durable persistence before handoff replacement", () => {
  function makeRepository(payload: Record<string, unknown>) {
    return {
      findProposalByRef: vi.fn(async () => makeProposalRecord(payload)),
    } as unknown as Pick<VoiceBookingRepository, "findProposalByRef">;
  }

  const sealedPayload = {
    contactRevisionNumber: 3,
    consentRef: "consent-ref-3",
    pendingGoal: "改約回撥",
    scheduledAt: "2026-12-09T02:00:00.000Z",
    dueAt: "2026-12-09T03:00:00.000Z",
    resourceScopeId: "scope-taxi-1",
    replaceHandoffRef: null as string | null,
  };

  it("rejects before creating anything when the stored proposal payload no longer matches its sealed hash", async () => {
    const createCallbackDurable = vi.fn();
    const handler = createVoiceCallbackEffectHandler({
      callbackService: {
        createCallbackDurable,
      } as unknown as Pick<VoiceCallbackService, "createCallbackDurable">,
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord(sealedPayload, { payloadHash: "different-hash" }),
        ),
      } as unknown as Pick<VoiceBookingRepository, "findProposalByRef">,
    });
    await expect(
      handler.executeConfirmedEffect(makeEffectInput()),
    ).rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
    expect(createCallbackDurable).not.toHaveBeenCalled();
  });

  it("rejects without touching the handoff when the sealed payload lost its contact revision/consent", async () => {
    const createCallbackDurable = vi.fn();
    const replaceOpenHandoffForCallback = vi.fn();
    const handler = createVoiceCallbackEffectHandler({
      callbackService: {
        createCallbackDurable,
      } as unknown as Pick<VoiceCallbackService, "createCallbackDurable">,
      repository: makeRepository({ ...sealedPayload, consentRef: undefined }),
      handoffPort: { replaceOpenHandoffForCallback } as unknown as Pick<
        import("../../../apps/api/src/modules/voice-booking/voice-customer-service-ports").VoiceHandoffCoordinationPort,
        "replaceOpenHandoffForCallback"
      >,
    });
    await expect(
      handler.executeConfirmedEffect(
        makeEffectInput({
          proposal: { ...makeEffectInput().proposal, resourceRefs: ["handoff_1"] },
        }),
      ),
    ).rejects.toMatchObject({ code: "CALLBACK_CONTACT_CONSENT_REQUIRED" });
    expect(createCallbackDurable).not.toHaveBeenCalled();
    expect(replaceOpenHandoffForCallback).not.toHaveBeenCalled();
  });

  it("persists the callback durably and never calls handoff replacement when there is nothing to replace", async () => {
    const createCallbackDurable = vi.fn(async () => ({
      task: makeTaskRecord({ taskId: "cb-task-plain" }),
      receipt: null,
      replayed: false,
    }));
    const replaceOpenHandoffForCallback = vi.fn();
    const handler = createVoiceCallbackEffectHandler({
      callbackService: {
        createCallbackDurable,
      } as unknown as Pick<VoiceCallbackService, "createCallbackDurable">,
      repository: makeRepository(sealedPayload),
      handoffPort: { replaceOpenHandoffForCallback } as unknown as Pick<
        import("../../../apps/api/src/modules/voice-booking/voice-customer-service-ports").VoiceHandoffCoordinationPort,
        "replaceOpenHandoffForCallback"
      >,
    });
    const receipt = await handler.executeConfirmedEffect(makeEffectInput());
    expect(receipt.state).toBe("succeeded");
    expect(receipt.resourceType).toBe("callback");
    expect(receipt.resourceRef).toBe("cb-task-plain");
    expect(receipt.pendingReason).toBeNull();
    expect(replaceOpenHandoffForCallback).not.toHaveBeenCalled();
    expect(createCallbackDurable).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceSessionId: SID,
        contactRevisionNumber: 3,
        consentRef: "consent-ref-3",
        scheduledAt: "2026-12-09T02:00:00.000Z",
        dueAt: "2026-12-09T03:00:00.000Z",
      }),
    );
  });

  it("creates the callback BEFORE replacing the waiting handoff, passing the new callbackRef through (F08 ordering fix)", async () => {
    const order: string[] = [];
    const createCallbackDurable = vi.fn(async () => {
      order.push("create_callback");
      return {
        task: makeTaskRecord({ taskId: "cb-task-ordered" }),
        receipt: null,
        replayed: false,
      };
    });
    const replaceOpenHandoffForCallback = vi.fn(async (input: Record<string, unknown>) => {
      order.push("replace_handoff");
      expect(input.callbackRef).toBe("cb-task-ordered");
      return { replaced: true, status: "cancelled" as const };
    });
    const handler = createVoiceCallbackEffectHandler({
      callbackService: {
        createCallbackDurable,
      } as unknown as Pick<VoiceCallbackService, "createCallbackDurable">,
      repository: makeRepository({ ...sealedPayload, replaceHandoffRef: "handoff_9" }),
      handoffPort: { replaceOpenHandoffForCallback } as unknown as Pick<
        import("../../../apps/api/src/modules/voice-booking/voice-customer-service-ports").VoiceHandoffCoordinationPort,
        "replaceOpenHandoffForCallback"
      >,
    });
    const receipt = await handler.executeConfirmedEffect(
      makeEffectInput({ slot: makeSlot({ leaseEpoch: 7 }) }),
    );
    expect(order).toEqual(["create_callback", "replace_handoff"]);
    expect(replaceOpenHandoffForCallback).toHaveBeenCalledWith({
      voiceSessionId: SID,
      handoffRef: "handoff_9",
      callbackRef: "cb-task-ordered",
      expectedLeaseEpoch: 7,
    });
    expect(receipt.pendingReason).toBeNull();
    expect(receipt.resourceRef).toBe("cb-task-ordered");
  });

  it("never loses the handoff queue slot when callback creation itself fails (race safety: nothing cancelled, nothing persisted)", async () => {
    const createCallbackDurable = vi.fn(async () => {
      throw new Error("transient DB outage");
    });
    const replaceOpenHandoffForCallback = vi.fn();
    const handler = createVoiceCallbackEffectHandler({
      callbackService: {
        createCallbackDurable,
      } as unknown as Pick<VoiceCallbackService, "createCallbackDurable">,
      repository: makeRepository({ ...sealedPayload, replaceHandoffRef: "handoff_9" }),
      handoffPort: { replaceOpenHandoffForCallback } as unknown as Pick<
        import("../../../apps/api/src/modules/voice-booking/voice-customer-service-ports").VoiceHandoffCoordinationPort,
        "replaceOpenHandoffForCallback"
      >,
    });
    await expect(
      handler.executeConfirmedEffect(makeEffectInput()),
    ).rejects.toThrow("transient DB outage");
    expect(replaceOpenHandoffForCallback).not.toHaveBeenCalled();
  });

  it("keeps the durable callback as a single recoverable result when handoff replacement loses a takeover race", async () => {
    const createCallbackDurable = vi.fn(async () => ({
      task: makeTaskRecord({ taskId: "cb-task-raced" }),
      receipt: null,
      replayed: false,
    }));
    const replaceOpenHandoffForCallback = vi.fn(async () => ({
      replaced: false as const,
      status: "connecting" as const,
      reason: "TOO_LATE_CONNECTING",
    }));
    const handler = createVoiceCallbackEffectHandler({
      callbackService: {
        createCallbackDurable,
      } as unknown as Pick<VoiceCallbackService, "createCallbackDurable">,
      repository: makeRepository({ ...sealedPayload, replaceHandoffRef: "handoff_9" }),
      handoffPort: { replaceOpenHandoffForCallback } as unknown as Pick<
        import("../../../apps/api/src/modules/voice-booking/voice-customer-service-ports").VoiceHandoffCoordinationPort,
        "replaceOpenHandoffForCallback"
      >,
    });
    const receipt = await handler.executeConfirmedEffect(makeEffectInput());
    // The callback is NOT lost -- it is already durably created and reported
    // as such, even though the queue slot could not be withdrawn.
    expect(receipt.state).toBe("succeeded");
    expect(receipt.resourceRef).toBe("cb-task-raced");
    expect(receipt.pendingReason).toBe("handoff_not_replaced:TOO_LATE_CONNECTING");
  });

  it("flags (but does not drop) the callback when no handoff replacement capability was wired in", async () => {
    const createCallbackDurable = vi.fn(async () => ({
      task: makeTaskRecord({ taskId: "cb-task-nocap" }),
      receipt: null,
      replayed: false,
    }));
    const handler = createVoiceCallbackEffectHandler({
      callbackService: {
        createCallbackDurable,
      } as unknown as Pick<VoiceCallbackService, "createCallbackDurable">,
      repository: makeRepository({ ...sealedPayload, replaceHandoffRef: "handoff_9" }),
    });
    const receipt = await handler.executeConfirmedEffect(makeEffectInput());
    expect(receipt.state).toBe("succeeded");
    expect(receipt.resourceRef).toBe("cb-task-nocap");
    expect(receipt.pendingReason).toBe("handoff_replacement_unavailable");
  });
});

describe("VCS-CALLBACK-001 end-to-end replacement race against the real VCS-HANDOFF-001 queue", () => {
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
    return { repo: repo as unknown as VoiceSessionRepository };
  }

  it("keeps the durably created callback valid even after a genuine TOO_LATE_CONNECTING takeover race", async () => {
    const voiceSessionId = "vs-cb-race-1";
    const { repo } = makeMemorySessionRepo({
      voiceSessionId,
      callId: "call-cb-race-1",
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
    const queueSvc = new VoiceHandoffQueueService();
    const handoffSvc = new VoiceHandoffService(
      repo,
      {} as VoiceSessionService,
      bookingRepo,
      queueSvc,
    );
    const handoffPort = createVoiceHandoffCoordinationPort(handoffSvc);

    const req = await handoffPort.requestHandoff(
      {
        initiated_by: "customer_request",
        reason_summary: "乘客要求真人協助改約回撥時段",
        customer_goal: "安排回撥",
      },
      makeCtx(1, voiceSessionId),
    );
    const handoffRef = String(req.data.handoff_ref);

    // A human agent begins takeover concurrently with the LLM's confirmed
    // schedule_callback effect -- the real VCS-HANDOFF-001 state machine
    // decides the outcome, not a mock.
    await handoffSvc.beginTakeover({
      voiceSessionId,
      handoffRef,
      agentId: "agent-lin",
      expectedLeaseEpoch: 1,
    });

    const createCallbackDurable = vi.fn(async () => ({
      task: makeTaskRecord({ taskId: "cb-task-real-race" }),
      receipt: null,
      replayed: false,
    }));
    const handler = createVoiceCallbackEffectHandler({
      callbackService: {
        createCallbackDurable,
      } as unknown as Pick<VoiceCallbackService, "createCallbackDurable">,
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord({
            contactRevisionNumber: 3,
            consentRef: "consent-ref-3",
            replaceHandoffRef: handoffRef,
          }),
        ),
      } as unknown as Pick<VoiceBookingRepository, "findProposalByRef">,
      handoffPort,
    });

    const receipt = await handler.executeConfirmedEffect(
      makeEffectInput({ voiceSessionId, slot: makeSlot({ voiceSessionId, leaseEpoch: 1 }) }),
    );

    // The callback the customer just agreed to is durably recorded...
    expect(createCallbackDurable).toHaveBeenCalledTimes(1);
    expect(receipt.state).toBe("succeeded");
    expect(receipt.resourceRef).toBe("cb-task-real-race");
    // ...and the lost replacement race is reported explicitly, not silently
    // dropped alongside a handoff that is now connecting with a human agent.
    expect(receipt.pendingReason).toBe(
      "handoff_not_replaced:TOO_LATE_CONNECTING",
    );
    const status = await handoffPort.getHandoffStatus(
      { handoff_ref: handoffRef },
      makeCtx(2, voiceSessionId),
    );
    expect(status.data.status).toBe("connecting");
  });
});
