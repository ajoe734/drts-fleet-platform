import { createCallbackFixture } from "../voice-r03-callback-recipient-20261210/callback-fixture";
import { captureR03CallerEvidence } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type {
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
} from "@drts/contracts";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

const SID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";
const CALL_ID = "call_r02_regression";
const ORDER_ID = "ord_r02_1";

function makeClaims(): VoiceCapabilityTokenClaims {
  return {
    voiceSessionId: SID,
    resourceScopeId: SCOPE_ID,
    lineBindingId: "line_1",
    routeProfileId: "route_1",
    routeProfileVersion: 1,
    leaseEpoch: 1,
    servicePrincipalId: "ai-principal-r02",
    audience: "voice-tool-gateway",
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  } as unknown as VoiceCapabilityTokenClaims;
}

function makeTrustedContext(executionRef: string): TrustedExecutionContext {
  return {
    voiceSessionId: SID,
    executionRef,
    turnId: "turn_1",
    leaseEpoch: 1,
    sourceUtteranceRefs: ["utt_1"],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
    sessionVersion: 1,
  } as unknown as TrustedExecutionContext;
}

function makeOrder(
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  return {
    orderId: ORDER_ID,
    orderNo: "VOICE-R02-1",
    orderDomain: "owned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    timingMode: "on_demand",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    status: "created",
    aggregateVersion: 1,
    pickup: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    dropoff: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    passenger: { name: "Voice Caller", phone: "0912345678" },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: CALL_ID,
    recordingId: null,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: null,
    onsiteContact: null,
    costCenter: null,
    vehiclePreference: null,
    benefitReference: null,
    direction: null,
    flightNo: null,
    terminal: null,
    luggageCount: 0,
    notes: null,
    fixedPrice: false,
    quotedFare: null,
    quotedFareSource: null,
    quotedFareRuleVersion: null,
    manualFareOverride: null,
    exceptionHold: null,
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    approvalState: "not_required",
    approvalRequestIds: [],
    complianceFlags: [],
    cancelledAt: null,
    cancelReason: null,
    reservationHoldStatus: "none",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    dispatchAttemptCount: 0,
    lastDispatchFailureReason: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { name: "Voice Caller", phone: "0912345678" },
      passengerContact: { name: "Voice Caller", phone: "0912345678" },
      driverContactRole: "passenger",
      policyVersion: "scope-v1",
      validationReference: "prop_init",
    },
    bookingQualification: {
      resourceScopeId: SCOPE_ID,
      scopeVersion: 1,
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
      requestedAt: new Date().toISOString(),
      timeZone: "Asia/Taipei",
      timingMode: "on_demand",
      pickup: {
        rawText: "台北車站東三門",
        selectedCandidateId: "cand_1",
        entranceId: null,
        address: {
          address: "台北車站東三門",
          lat: 25.0478,
          lng: 121.5191,
          resolvedAt: new Date().toISOString(),
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
        resolutionVersion: "provider:now",
        validUntil: new Date(Date.now() + 110_000).toISOString(),
      },
      dropoff: {
        rawText: "台北市信義區市府路1號",
        selectedCandidateId: "cand_2",
        entranceId: null,
        address: {
          address: "台北市信義區市府路1號",
          lat: 25.0375,
          lng: 121.5637,
          resolvedAt: new Date().toISOString(),
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
        resolutionVersion: "provider:now",
        validUntil: new Date(Date.now() + 110_000).toISOString(),
      },
      serviceArea: {
        decision: "serviceable",
        serviceProductType: "taxi_realtime",
        evaluatedAt: new Date().toISOString(),
        stops: [],
        serviceAreaCodes: [],
        geometryVersionRefs: [],
        reasonCodes: [],
        reasonMessages: [],
      },
      validUntil: new Date(Date.now() + 110_000).toISOString(),
      validatedAt: new Date().toISOString(),
    },
    ...overrides,
  };
}

function makeCtx(
  executionRef: string,
  runtimeMapping: Record<string, unknown> = { voiceAutoRefundMaxMinor: 500 },
) {
  return {
    claims: makeClaims(),
    trustedContext: makeTrustedContext(executionRef),
    authorizedOrderIds: [ORDER_ID],
    verifiedCallScope: {
      lineBindingId: "line_1",
      resourceScope: {
        brandId: "brand_1",
        runtimeMapping,
      },
    },
    signal: new AbortController().signal,
  };
}

describe("VOICE-LLM-VERIFY-20261208-R02 domain ports & lock fixes (F04-F11)", () => {
  it("F06 & F10: recovered confirmation replay does NOT re-execute effects, uninvoked onConfirmed fails closed, rejected effects roll back atomically, and ComplaintService receives commandIdentity", async () => {
    const createComplaintCase = vi.fn(async () => ({
      caseNo: "new-case-should-not-create",
    }));
    const addComplaintCaseNote = vi.fn(async () => ({
      caseNo: "CASE-EXISTING",
    }));
    const appendApplicationEvent = vi.fn(
      async (ev: Record<string, unknown>) => ev,
    );
    const bindIntentResource = vi.fn(async () => undefined);
    const upsertCallResourceLink = vi.fn(
      async (input: Record<string, unknown>) => input,
    );

    const caseProposalPayload = {
      category: "general_inquiry",
      description: "遺失物查詢",
    };
    const proposal = {
      proposalId: "pid_case_1",
      proposalRef: "prop_case_1",
      voiceSessionId: SID,
      intentId: "intent_case_1",
      taskRef: "task_case_1",
      operationRef: "op_case_1",
      effect: "create_customer_case",
      status: "consumed",
      policyVersion: "case-v1",
      payload: caseProposalPayload,
      payloadHash: computePayloadHash(caseProposalPayload),
    };

    const repo = {
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SID,
        callId: CALL_ID,
      })),
      bindIntentResource,
      upsertCallResourceLink,
      appendApplicationEvent,
      findProposalByRef: vi.fn(async () => proposal),
    };

    // 1. Recovered replay returns existing resource with ZERO new effect executions
    const replayConfirmation = {
      respondToProposalConfirmation: vi.fn(async () => ({
        ok: true as const,
        status: "accepted" as const,
        confirmationId: "conf_1",
        proposal,
        idempotentReplay: true,
        recoveredReceipt: {
          operationRef: "op_case_1",
          taskRef: "task_case_1",
          actionKey: "act_1",
          effect: "create_customer_case" as const,
          state: "succeeded" as const,
          receiptVersion: 1,
          resourceType: "customer_case",
          resourceRef: "CASE-RECOVERED-1",
          updatedAt: new Date().toISOString(),
        },
      })),
    };

    const makeReplayPorts = () =>
      new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(repo as never, {} as never),
        undefined,
        undefined,
        {
          sessions: {} as never,
          repository: repo as never,
          contacts: {} as never,
          drafts: {} as never,
          confirmation: replayConfirmation as never,
          credential: "cred",
        },
        undefined,
        undefined,
        {
          complaints: { createComplaintCase, addComplaintCaseNote } as never,
        },
      );

    const r1 = await makeReplayPorts().executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_case_1", decision: "confirm" },
      },
      makeCtx("exec_replay_1"),
    );
    const r2 = await makeReplayPorts().executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_case_1", decision: "confirm" },
      },
      makeCtx("exec_replay_2"),
    );

    expect(r1.outcome).toBe("ok");
    expect(r2.outcome).toBe("ok");
    expect(r1.data.case_ref).toBe("CASE-RECOVERED-1");
    expect(r2.data.case_ref).toBe("CASE-RECOVERED-1");
    expect(r1.data.idempotent_replay).toBe(true);
    expect(createComplaintCase).not.toHaveBeenCalled();
    expect(appendApplicationEvent).not.toHaveBeenCalled();

    // 2. Uninvoked onConfirmed without idempotentReplay fails closed instead of falling back
    const uninvokedConfirmation = {
      respondToProposalConfirmation: vi.fn(async () => ({
        ok: true as const,
        status: "accepted" as const,
        confirmationId: "conf_uninvoked",
        proposal,
      })),
    };
    const uninvokedPorts = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        repository: repo as never,
        contacts: {} as never,
        drafts: {} as never,
        confirmation: uninvokedConfirmation as never,
        credential: "cred",
      },
      undefined,
      undefined,
      {
        complaints: { createComplaintCase, addComplaintCaseNote } as never,
      },
    );
    const uninvokedRes = await uninvokedPorts.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_case_1", decision: "confirm" },
      },
      makeCtx("exec_uninvoked"),
    );
    expect(uninvokedRes.outcome).toBe("rejected");
    expect(uninvokedRes.error_code).toBe("OPERATION_PENDING");
    expect(createComplaintCase).not.toHaveBeenCalled();

    // 3. Real VoiceConfirmationService transaction rolls back when confirmed effect rejects
    let confirmationState = "readback_playing";
    let playbackMeta = { playbackSequence: 0, playbackGeneration: 0 };
    let proposalStatus = "awaiting_confirmation";
    const refundProposalPayload = {
      bookingRef: ORDER_ID,
      grantRef: "grant_1",
      reason: "逾時",
      policyAutoMaxMinor: 500,
      refundableAmountMinor: 100,
    };
    const txRepo = {
      withTransaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
        const snapState = confirmationState;
        const snapPropStatus = proposalStatus;
        const fakeTx = {
          query: vi.fn(async (sql: string, params?: unknown[]) => {
            if (sql.includes("UPDATE voice.confirmation")) {
              if (sql.includes("awaiting_answer")) {
                confirmationState = "awaiting_answer";
                playbackMeta = {
                  playbackSequence: Number(params?.[2]),
                  playbackGeneration: Number(params?.[3]),
                };
                return { rows: [{ confirmation_id: "conf_tx" }] };
              }
              confirmationState = "consumed";
            }
            if (
              sql.includes("FROM voice.confirmation") &&
              sql.includes("FOR UPDATE")
            ) {
              return { rows: [{ confirmation_id: "conf_tx" }] };
            }
            if (sql.includes("FROM voice.line_binding")) {
              return {
                rows: [
                  {
                    line_binding_id: String(params?.[0] ?? "line-refund-1"),
                    dnis: "0255501001",
                    brand_id: "brand-1",
                  },
                ],
              };
            }
            if (sql.includes("FROM admin.feature_flags")) {
              return sql.includes("ANY($1")
                ? { rows: [] }
                : { rows: [{ enabled: false }] };
            }
            void params;
            return { rows: [] };
          }),
        };
        try {
          return await fn(fakeTx);
        } catch (err) {
          confirmationState = snapState;
          proposalStatus = snapPropStatus;
          throw err;
        }
      },
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SID,
        callId: CALL_ID,
        resourceScopeId: "scope-refund-1",
        lineBindingId: "line-refund-1",
        dialogState: "confirming",
        conversationMode: "active",
        controlOwner: "ai",
        leaseEpoch: 1,
        pendingInput: false,
        inputEpoch: 1,
      })),
      findResourceScopeById: vi.fn(async () => ({
        scopeId: "scope-refund-1",
        brandId: "brand-1",
      })),
      findProposalByRef: vi.fn(async () => ({
        proposalId: "pid_refund_1",
        proposalRef: "prop_refund_1",
        voiceSessionId: SID,
        intentId: "intent_refund_1",
        taskRef: "task_refund_1",
        operationRef: "op_refund_1",
        effect: "execute_policy_refund",
        status: proposalStatus,
        policyVersion: "p1",
        confirmationPurpose: "execute_policy_refund",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        amountMinor: 100,
        payload: refundProposalPayload,
        payloadHash: computePayloadHash(refundProposalPayload),
      })),
      findActiveSessionConfirmation: vi.fn(async () => ({
        confirmationId: "conf_tx",
        proposalId: "pid_refund_1",
        confirmationPurpose: "execute_policy_refund",
        state: confirmationState,
        evidence: { armedAtInputEpoch: 1 },
        armedAfterPlaybackSeq: playbackMeta.playbackSequence,
        playbackGeneration: playbackMeta.playbackGeneration,
      })),
      updateProposalStatus: vi.fn(async (_id: string, status: string) => {
        proposalStatus = status;
      }),
      listActiveIdentityGrants: vi.fn(async () => [
        {
          grantRef: "grant_1",
          allowedResourceRefs: [ORDER_ID],
          revokedAt: null,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ]),
      bindIntentResource,
      upsertCallResourceLink,
      appendApplicationEvent,
    };
    const realConfirmService = new VoiceConfirmationService(
      txRepo as never,
      {} as never,
      {} as never,
    );
    const rollbackPorts = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(txRepo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        repository: txRepo as never,
        contacts: {} as never,
        drafts: {} as never,
        confirmation: realConfirmService,
        credential: "cred",
      },
      undefined,
      undefined,
      {
        paymentRefund: {
          executeVoicePolicyRefund: vi.fn(async () => {
            throw new Error("Should not execute when policy max is 0");
          }),
        } as never,
      },
    );
    const callerEvidence = await captureR03CallerEvidence(
      SID,
      "conf_tx",
      (meta) =>
        realConfirmService.markProposalReadbackCompleted({
          voiceSessionId: SID,
          confirmationId: "conf_tx",
          ...meta,
        }),
    );
    const rollbackContext = makeCtx("exec_rollback", {});
    Object.assign(rollbackContext.trustedContext, callerEvidence);
    const rollbackResult = await rollbackPorts.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_refund_1", decision: "confirm" },
      },
      rollbackContext, // F11 policy removed!
    );
    expect(rollbackResult.outcome).toBe("rejected");
    expect(rollbackResult.error_code).toBe("REFUND_NOT_ELIGIBLE");
    expect(confirmationState).toBe("awaiting_answer");
    expect(proposalStatus).toBe("awaiting_confirmation");

    // 4. F10 commandIdentity is passed to createComplaintCase & addComplaintCaseNote
    const complaintPorts = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        repository: repo as never,
        contacts: {} as never,
        drafts: {} as never,
        confirmation: {
          respondToProposalConfirmation: vi.fn(async (input) => {
            const out = await input.onConfirmed?.({}, proposal, "conf_new");
            return {
              ok: true as const,
              status: "accepted" as const,
              confirmationId: "conf_new",
              proposal,
              executionResult: out,
            };
          }),
        } as never,
        credential: "cred",
      },
      undefined,
      undefined,
      {
        complaints: { createComplaintCase, addComplaintCaseNote } as never,
      },
    );
    await complaintPorts.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_case_1", decision: "confirm" },
      },
      makeCtx("exec_complaint_cmd_id"),
    );
    expect(createComplaintCase).toHaveBeenCalledWith(
      expect.objectContaining({ caseSource: "phone" }),
      "op_case_1",
      expect.objectContaining({
        captureAudit: true,
        commandIdentity: {
          scope: "voice_booking_tool",
          key: `${SID}:create_customer_case:op_case_1`,
        },
      }),
    );
  });

  it("F04: dispatches real OTP challenge, persists across per-request VoiceDomainToolPorts instances (plain & sealed DB path), and fails closed without OTP service", async () => {
    const events: Array<Record<string, unknown>> = [];
    const grants: Array<Record<string, unknown>> = [];
    const repo = {
      isEnabled: () => true,
      listActiveIdentityGrants: vi.fn(async () => grants),
      createIdentityGrant: vi.fn(async (input: Record<string, unknown>) => {
        const g = { grantId: "gid_1", ...input };
        grants.push(g);
        return g;
      }),
      appendApplicationEvent: vi.fn(async (ev: Record<string, unknown>) => {
        events.push(ev);
        return ev;
      }),
      listApplicationEvents: vi.fn(async () => events),
    };

    // deliverVoiceIdentityOtp validates a 43-char base64url-shaped challenge.
    const otpChallengeToken = "otp-challenge-token-43chars0000000000000000";
    const request = vi.fn(async () => ({
      success: true,
      challenge: otpChallengeToken,
      message: "ok",
    }));
    const verify = vi.fn(async () => ({ result: "logged_in" }));
    const providers = vi.fn(() => ({ providers: ["phone"] as const }));

    const prevKey = process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
    const prevVer = process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION;
    process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY =
      randomBytes(32).toString("base64");
    process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "v1-test";

    try {
      const makeInstance = (otp?: {
        request: typeof request;
        verify: typeof verify;
        providers: typeof providers;
      }) =>
        new VoiceDomainToolPorts(
          new VoiceHandoffToolPorts(repo as never, {} as never),
          undefined,
          undefined,
          {
            sessions: {} as never,
            repository: repo as never,
            contacts: {} as never,
            drafts: {} as never,
            confirmation: {} as never,
            credential: "cred",
          },
          undefined,
          undefined,
          otp ? { otp: otp as never } : {},
        );

      // Fail closed when OTP service missing
      const noOtp = await makeInstance(undefined).executeToolCall(
        {
          name: "begin_identity_verification",
          args: {
            purpose: "booking_access",
            method: "sms_otp",
            target: { kind: "claimed_contact", phone: "+886912345678" },
          },
        },
        makeCtx("f04_no_otp"),
      );
      expect(noOtp.outcome).toBe("unavailable");
      expect(noOtp.error_code).toBe("CAPABILITY_UNAVAILABLE");

      // Separate instance #1 begins verification -> calls otp.request + stores sealed event
      const begin = await makeInstance({
        request,
        verify,
        providers,
      }).executeToolCall(
        {
          name: "begin_identity_verification",
          args: {
            purpose: "callback_contact",
            method: "sms_otp",
            target: { kind: "claimed_contact", phone: "+886912345678" },
          },
        },
        makeCtx("f04_begin"),
      );
      expect(begin.outcome).toBe("ok");
      expect(request).toHaveBeenCalledWith(
        { provider: "phone", purpose: "login", target: "+886912345678" },
        null,
        "127.0.0.1",
      );
      expect(JSON.stringify(events[0])).not.toContain("+886912345678");
      expect(JSON.stringify(events[0])).not.toContain(otpChallengeToken);

      // Separate instance #2 completes verification -> calls otp.verify + issues grant
      const complete = await makeInstance({
        request,
        verify,
        providers,
      }).executeToolCall(
        {
          name: "complete_identity_verification",
          args: {
            challenge_ref: String(begin.data.challenge_ref),
            code: "123456",
          },
        },
        makeCtx("f04_complete"),
      );
      expect(complete.outcome).toBe("ok");
      expect(verify).toHaveBeenCalledWith(
        {
          provider: "phone",
          target: "+886912345678",
          code: "123456",
          challenge: otpChallengeToken,
        },
        null,
      );
      expect(complete.data.grant_ref).toBeTruthy();

      // Replaying consumed challenge fails closed
      const replayChallenge = await makeInstance({
        request,
        verify,
        providers,
      }).executeToolCall(
        {
          name: "complete_identity_verification",
          args: {
            challenge_ref: String(begin.data.challenge_ref),
            code: "123456",
          },
        },
        makeCtx("f04_replay"),
      );
      expect(replayChallenge.outcome).toBe("rejected");
      expect(replayChallenge.error_code).toBe("IDENTITY_REQUIRED");
    } finally {
      if (prevKey === undefined)
        delete process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
      else process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY = prevKey;
      if (prevVer === undefined)
        delete process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION;
      else process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = prevVer;
    }
  });

  it("F05 & F09 & F11: fails closed on missing area evaluator, read errors on cancel, and removed refund policy limit; populates reservationWindow on schedule/reschedule", async () => {
    const cancelOwnedOrder = vi.fn(async () =>
      makeOrder({ status: "cancelled" }),
    );
    const executeVoicePolicyRefund = vi.fn(async () => ({
      refundId: "ref_1",
      amountMinor: 100,
    }));
    let order = makeOrder();
    const bindIntentResource = vi.fn(async () => undefined);
    const upsertCallResourceLink = vi.fn(
      async (input: Record<string, unknown>) => input,
    );
    const proposals = new Map<string, Record<string, unknown>>();
    const repo = {
      findResourceScopeById: vi.fn(async () => ({
        scopeId: SCOPE_ID,
        version: 1,
        status: "active",
        runtimeMapping: {
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: "taxi_realtime",
        },
      })),
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SID,
        resourceScopeId: SCOPE_ID,
        callId: CALL_ID,
        controlOwner: "ai",
        dialogState: "active",
        sessionVersion: 1,
        inputEpoch: 1,
      })),
      findResolvedLocationByRef: vi.fn(async (_sid: string, ref: string) => ({
        address: {
          address: ref,
          lat: 25.04,
          lng: 121.52,
        },
      })),
      createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => ({
        intentId: `int_${input.operationRef}`,
        ...input,
      })),
      createProposal: vi.fn(async (input: Record<string, unknown>) => {
        const p = {
          proposalId: `pid_${input.proposalRef}`,
          status: "prepared",
          ...input,
        };
        proposals.set(String(input.proposalRef), p);
        return p;
      }),
      listActiveIdentityGrants: vi.fn(async () => [
        {
          grantRef: "grant_1",
          allowedResourceRefs: [ORDER_ID],
          revokedAt: null,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ]),
      bindIntentResource,
      upsertCallResourceLink,
      appendApplicationEvent: vi.fn(async (ev: Record<string, unknown>) => ev),
    };
    const confirmationTx = { query: vi.fn(async () => ({ rows: [] })) };
    const confirmation = {
      respondToProposalConfirmation: vi.fn(async (input) => {
        const p = proposals.get(input.proposalRef)!;
        const out = await input.onConfirmed?.(confirmationTx, p, "conf_1");
        return {
          ok: true as const,
          status: "accepted" as const,
          confirmationId: "conf_1",
          proposal: p,
          executionResult: out,
        };
      }),
    };

    const ownedMobilityMock = {
      getOrderForRead: vi.fn(async (id: string) => {
        if (id === ORDER_ID && order.notes === "throw_on_read") {
          throw new Error("DB read timeout");
        }
        return order;
      }),
      createVoiceOrder: vi.fn(async () => order),
      commitVoiceOrderMutation: vi.fn(async (_id, _actor, mutator) => {
        const res = mutator(order, order.aggregateVersion ?? 1);
        order = res.order;
        return res.result;
      }),
      cancelOwnedOrder,
    };
    const paymentRefundMock = {
      evaluateVoiceRefundEligibility: vi.fn(async () => ({
        eligibility: "eligible_auto",
        reason: "auto",
        refundableAmountMinor: 100,
        currency: "TWD",
        paymentStatus: "paid",
      })),
      executeVoicePolicyRefund,
    };

    // Intentionally-broken draft capability, used only for the F05
    // create_booking-fails-closed sub-test below.
    const portsNoDrafts = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        sessionRepository: {
          findAssertedCallerPhone: vi.fn(async () => "0912345678"),
        } as never,
        contacts: {} as never,
        repository: repo as never,
        drafts: {} as never, // Intentionally missing qualifyResolved/areas.evaluate
        confirmation: confirmation as never,
        credential: "cred",
      },
      undefined,
      undefined,
      {
        ownedMobility: ownedMobilityMock as never,
        paymentRefund: paymentRefundMock as never,
      },
    );

    // VOICE-R03-QUALIFICATION-REQUALIFY-20261210: change_booking (F09
    // reschedule below) now re-runs the same formal qualification core as
    // create_booking, so it needs a working `VoiceBookingDraftService`
    // instead of the intentionally-broken `drafts` above (which is kept
    // only to exercise the F05 create_booking-fails-closed case). Shares
    // the same `repo`/`confirmation`/`ownedMobilityMock` so both ports
    // instances observe the same mutable `order`/`proposals` state.
    const draftsRepository = {
      findSessionById: repo.findSessionById,
      findResourceScopeById: vi.fn(async () => ({
        scopeId: SCOPE_ID,
        status: "active",
        version: 1,
        runtimeMapping: {
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: "taxi_realtime",
        },
      })),
    };
    // F09 sells both taxi products. Use the same catalog at preparation
    // and confirmation, including the reservation policy and both licenses.
    const products = new ServiceProductService(new AuditNotificationService());
    for (const code of ["taxi_realtime", "taxi_reservation"] as const) {
      products.createServiceProduct({
        serviceProductType: code,
        displayName: code,
        timing: code === "taxi_realtime" ? "realtime" : "reservation",
        defaultBillingMode: "meter",
        active: true,
      });
      products.upsertRuntimeProfilePolicy({
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: code,
        active: true,
        effectiveFrom: "2026-01-01T00:00:00.000Z",
      });
    }
    const vehicleEligibility = new VehicleEligibilityService(
      {} as never,
      undefined,
      undefined,
      products,
    );
    const items = vehicleEligibility.listMatrix();
    for (const row of items) {
      if (row.supportedProducts.includes("taxi_realtime"))
        row.supportedProducts.push("taxi_reservation");
    }
    vehicleEligibility.updateMatrix(
      { items },
      { actorId: "operator", actorType: "platform_admin", tenantId: null },
    );
    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        sessionRepository: {
          findAssertedCallerPhone: vi.fn(async () => "0912345678"),
        } as never,
        contacts: {} as never,
        repository: repo as never,
        drafts: new VoiceBookingDraftService(
          draftsRepository as never,
          { resolve: vi.fn() } as never,
          {
            evaluate: vi.fn((cmd: { serviceProductType: string }) => ({
              decision: "serviceable" as const,
              serviceProductType: cmd.serviceProductType,
              evaluatedAt: new Date().toISOString(),
              stops: [
                {
                  kind: "pickup" as const,
                  location: { lat: 25.0478, lng: 121.5191 },
                  serviceAreaCodes: [],
                  policyCodes: [],
                  geometryVersionRefs: [],
                  decision: "serviceable" as const,
                  reasonCodes: [],
                  reasonMessages: [],
                },
                {
                  kind: "dropoff" as const,
                  location: { lat: 25.0375, lng: 121.5637 },
                  serviceAreaCodes: [],
                  policyCodes: [],
                  geometryVersionRefs: [],
                  decision: "serviceable" as const,
                  reasonCodes: [],
                  reasonMessages: [],
                },
              ],
              serviceAreaCodes: [],
              geometryVersionRefs: [],
              reasonCodes: [],
              reasonMessages: [],
            })),
          } as never,
          products,
        ),
        confirmation: confirmation as never,
        credential: "cred",
      },
      undefined,
      undefined,
      {
        ownedMobility: ownedMobilityMock as never,
        paymentRefund: paymentRefundMock as never,
        vehicleEligibility,
        vehicleMatrix: { loadAll: async () => vehicleEligibility.listMatrix() },
      },
    );

    // F05: create_booking fails closed when drafts.areas.evaluate is missing
    const bookPrep = await portsNoDrafts.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_1",
          dropoff_location_ref: "loc_2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      makeCtx("f05_no_areas"),
    );
    const bookCommit = await portsNoDrafts.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(bookPrep.data.proposal_ref),
          decision: "confirm",
        },
      },
      makeCtx("f05_no_areas_commit"),
    );
    expect(bookCommit.outcome).toBe("rejected");
    expect(bookCommit.error_code).toBe("CAPABILITY_UNAVAILABLE");

    // F09: cancel_booking fails closed when getOrderForRead throws (0 cancelOwnedOrder calls)
    const cancelPrep = await ports.executeToolCall(
      {
        name: "prepare_booking_cancellation",
        args: { booking_ref: ORDER_ID, reason: "改期" },
      },
      makeCtx("f09_cancel_prep"),
    );
    order = makeOrder({ notes: "throw_on_read" });
    const cancelCommit = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(cancelPrep.data.proposal_ref),
          decision: "confirm",
        },
      },
      makeCtx("f09_cancel_commit"),
    );
    expect(cancelCommit.outcome).toBe("rejected");
    expect(cancelCommit.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(cancelOwnedOrder).not.toHaveBeenCalled();

    // F09: change_booking rescheduling to scheduled sets reservationWindowStart & reservationWindowEnd
    order = makeOrder();
    const futureIso = new Date(Date.now() + 7_200_000).toISOString();
    const chgPrep = await ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: ORDER_ID,
          changes: {
            timing: {
              mode: "scheduled",
              pickup_at: futureIso,
              time_zone: "Asia/Taipei",
            },
          },
        },
      },
      makeCtx("f09_chg_prep"),
    );
    expect(chgPrep.data.effect).toBe("change_booking");
    expect(chgPrep.data.proposal_ref).toBeTruthy();
    const chgCommit = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(chgPrep.data.proposal_ref),
          decision: "confirm",
        },
      },
      makeCtx("f09_chg_commit"),
    );
    expect(chgCommit.outcome).toBe("ok");
    expect(order.bookingQualification).toMatchObject({
      serviceProductCode: "taxi_reservation",
      timingMode: "scheduled",
      requestedAt: futureIso,
    });
    expect(order.reservationWindowStart).toBe(futureIso);
    expect(order.reservationWindowEnd).toBe(
      new Date(Date.parse(futureIso) + 30 * 60_000).toISOString(),
    );
    // VOICE-R03-CONFIRM-TX-DISPATCH-20261210: these now also receive the
    // outer confirmation transaction executor as a second argument (so the
    // writes land in the same commit as the voice.session lock); accept any
    // value there rather than asserting its shape.
    expect(bindIntentResource).toHaveBeenCalledWith(
      expect.objectContaining({
        boundOrderId: ORDER_ID,
        status: "committed",
      }),
      expect.anything(),
    );
    expect(upsertCallResourceLink).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: "order",
        resourceRef: ORDER_ID,
      }),
      expect.anything(),
    );

    // F11: refund fails closed when current runtimeMapping omits voiceAutoRefundMaxMinor
    const refundPrep = await ports.executeToolCall(
      {
        name: "prepare_refund",
        args: { booking_ref: ORDER_ID, reason: "逾時" },
      },
      makeCtx("f11_prep", { voiceAutoRefundMaxMinor: 500 }),
    );
    expect(refundPrep.outcome).toBe("ok");
    const refundRemovedCommit = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(refundPrep.data.proposal_ref),
          decision: "confirm",
        },
      },
      makeCtx("f11_removed", {}), // policy removed before commit!
    );
    expect(refundRemovedCommit.outcome).toBe("rejected");
    expect(refundRemovedCommit.error_code).toBe("REFUND_NOT_ELIGIBLE");
    expect(executeVoicePolicyRefund).not.toHaveBeenCalled();
  });

  it("F08: forwards outer transaction executor through cancelHandoff and createCallbackDurable to avoid nested session lock timeout", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(),
      callId: CALL_ID,
    });
    const handoffRef = await h.requestHandoff();
    const contactRef = await h.verify();
    const prep = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window: "2026-12-10T10:00:00+08:00",
        pending_goal: "專員回撥",
        replace_handoff_ref: handoffRef,
      },
    });
    expect(prep.outcome).toBe("ok");
    const confirm = await h.present(String(prep.data.proposal_ref));
    const cancelSpy = vi.spyOn(h.handoffService, "cancelHandoff");
    const durableSpy = vi.spyOn(h.callbacks, "createCallbackDurable");
    const mutateSpy = vi.spyOn(h.queue, "mutateItemWith");
    const bind = vi.spyOn(h.contacts, "bindConfirmedCallbackRecipient");
    const query = vi.spyOn(h.db, "query");
    const connect = vi.spyOn(h.db, "connect");
    const commit = await confirm();
    expect(commit.outcome).toBe("ok");
    expect(h.tasks).toHaveLength(1);
    expect(commit.data.callback_ref).toBe(h.tasks[0]!.task_id);
    // The completed application event starts a separate transaction AFTER
    // confirmation commits. No second connection while the session is locked.
    const statements = query.mock.calls.map(([sql]) => sql);
    const committed = statements.indexOf("COMMIT");
    expect(committed).toBeGreaterThan(0);
    const beforeCommit = query.mock.invocationCallOrder[committed]!;
    expect(
      connect.mock.invocationCallOrder.filter((n) => n < beforeCommit),
    ).toHaveLength(1);
    const outerTx = await connect.mock.results[0]!.value;
    expect(bind.mock.calls[0]?.[4]).toBe(outerTx);
    expect(cancelSpy.mock.calls[0]?.[0].executor).toBe(outerTx);
    expect(durableSpy.mock.calls[0]?.[1]).toBe(outerTx);
    expect(cancelSpy).toHaveBeenCalledWith(
      expect.objectContaining({ executor: outerTx }),
    );
    expect(mutateSpy).toHaveBeenCalledWith(
      handoffRef,
      expect.any(Function),
      outerTx,
    );
    expect(durableSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceSessionId: SID,
        verifiedContactPhone: "0912345678",
        consentRef: h.getConfirmations()[0]!.confirmationId,
      }),
      outerTx,
    );
    expect(statements.slice(0, committed)).toEqual(
      expect.arrayContaining([
        "SAVEPOINT voice_callback_create",
        "RELEASE SAVEPOINT voice_callback_create",
      ]),
    );
  });
});
