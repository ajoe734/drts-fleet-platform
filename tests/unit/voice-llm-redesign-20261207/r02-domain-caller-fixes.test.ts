import { describe, expect, it, vi } from "vitest";
import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
} from "@drts/contracts";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

const SID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";
const CALL_ID = "call_r02_domain_test";
const ORDER_ID = "ord_r02_1";

function makeContext(
  executionRef: string,
  runtimeMapping: Record<string, unknown> = { voiceAutoRefundMaxMinor: 500 },
) {
  const claims: VoiceCapabilityTokenClaims = {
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

  const trustedContext: TrustedExecutionContext = {
    voiceSessionId: SID,
    executionRef,
    turnId: "turn_1",
    sourceUtteranceRefs: ["utt_r02_1"],
    leaseEpoch: 1,
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
    sessionVersion: 1,
  } as unknown as TrustedExecutionContext;

  return {
    claims,
    trustedContext,
    authorizedOrderIds: [ORDER_ID],
    verifiedCallScope: {
      lineBindingId: "line_1",
      resourceScope: {
        brandId: "brand-r02",
        runtimeMapping,
      },
    },
    signal: new AbortController().signal,
  };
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
    status: "created",
    aggregateVersion: 1,
    pickup: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    dropoff: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    passenger: { name: "Voice Caller", phone: "0912345678" },
    callId: CALL_ID,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    luggageCount: 0,
    bookingQualification: {
      resourceScopeId: SCOPE_ID,
      scopeVersion: 1,
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
      requestedAt: new Date().toISOString(),
      timeZone: "Asia/Taipei",
      timingMode: "on_demand",
      pickup: {
        address: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
        pickupPointOptions: [
          { pickup_point_ref: "pp_e3", lat: 25.0479, lng: 121.5192 },
          { pickup_point_ref: "pp_w1", lat: 25.0475, lng: 121.5161 },
        ],
      } as unknown as BookingQualification["pickup"],
      dropoff: {
        address: {
          address: "台北市信義區市府路1號",
          lat: 25.0375,
          lng: 121.5637,
        },
      } as BookingQualification["dropoff"],
      serviceArea: {
        decision: "serviceable",
        serviceProductType: "taxi_realtime",
        evaluatedAt: new Date().toISOString(),
        stops: [],
        serviceAreaCodes: ["taipei-metro"],
        geometryVersionRefs: ["v1"],
        reasonCodes: [],
        reasonMessages: [],
      },
      validatedAt: new Date().toISOString(),
      validUntil: new Date(Date.now() + 300_000).toISOString(),
    },
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { name: "Voice Caller", phone: "0912345678" },
      passengerContact: { name: "Voice Caller", phone: "0912345678" },
      driverContactRole: "passenger",
      policyVersion: "v1",
      validationReference: "prop_init",
    } as BookingRequirements,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as OwnedOrderRecord;
}

describe("R02 Domain Caller Fixes (F04, F05, F06, F08, F09, F10, F11)", () => {
  it("F06 probe 1: recovered confirmation replay returns existing receipt with 0 effect calls and rejects missing onConfirmed without fallback", async () => {
    let createCaseCalls = 0;
    const appendEventSpy = vi.fn(async () => undefined);
    const proposal = {
      proposalRef: "prop_replay_case",
      proposalId: "pid_replay_case",
      taskRef: "task_replay_case",
      intentId: "intent_replay_case",
      operationRef: "op_replay_case",
      status: "consumed",
      policyVersion: "case-v1",
      effect: "create_customer_case",
      payload: {
        category: "general_inquiry",
        description: "Synthetic R02 replay case",
      },
    };
    const repo = {
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SID,
        callId: CALL_ID,
      })),
      bindIntentResource: vi.fn(async () => undefined),
      upsertCallResourceLink: vi.fn(async () => undefined),
      appendApplicationEvent: appendEventSpy,
      listActiveIdentityGrants: vi.fn(async () => []),
    };
    const confirmation = {
      respondToProposalConfirmation: vi.fn(async () => ({
        ok: true as const,
        status: "accepted" as const,
        proposal,
        confirmationId: "conf_replay_1",
        idempotentReplay: true,
        recoveredReceipt: {
          operationRef: proposal.operationRef,
          taskRef: proposal.taskRef,
          actionKey: `${SID}:create_customer_case`,
          effect: "create_customer_case",
          state: "succeeded",
          receiptVersion: 1,
          resourceType: "customer_case",
          resourceRef: "already-created-case",
          updatedAt: new Date().toISOString(),
        },
      })),
    };
    const makePorts = () =>
      new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(repo as never, {} as never),
        undefined,
        undefined,
        {
          sessions: {} as never,
          contacts: {} as never,
          repository: repo as never,
          drafts: {} as never,
          confirmation: confirmation as never,
          credential: "cred-1",
        },
        undefined,
        undefined,
        {
          complaints: {
            createComplaintCase: vi.fn(async () => ({
              caseNo: `new-case-${++createCaseCalls}`,
            })),
          } as never,
        },
      );

    for (let i = 0; i < 2; i += 1) {
      const res = await makePorts().executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
        },
        makeContext(`replay_${i}`),
      );
      expect(res.outcome).toBe("ok");
      expect(res.data.case_ref).toBe("already-created-case");
      expect(res.data.idempotent_replay).toBe(true);
    }
    expect(createCaseCalls).toBe(0);
    expect(appendEventSpy).not.toHaveBeenCalled();

    // If upstream confirmation accepted without calling onConfirmed and without idempotentReplay -> fail closed OPERATION_PENDING
    const brokenConfirmation = {
      respondToProposalConfirmation: vi.fn(async () => ({
        ok: true as const,
        status: "accepted" as const,
        proposal,
        confirmationId: "conf_no_callback",
      })),
    };
    const noFallbackPorts = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        contacts: {} as never,
        repository: repo as never,
        drafts: {} as never,
        confirmation: brokenConfirmation as never,
        credential: "cred-1",
      },
      undefined,
      undefined,
      {
        complaints: {
          createComplaintCase: vi.fn(async () => ({
            caseNo: `new-case-${++createCaseCalls}`,
          })),
        } as never,
      },
    );
    const noFallbackRes = await noFallbackPorts.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
      },
      makeContext("no_fallback"),
    );
    expect(noFallbackRes.outcome).toBe("rejected");
    expect(noFallbackRes.error_code).toBe("OPERATION_PENDING");
    expect(createCaseCalls).toBe(0);
  });

  it("F04 probe 2: invokes real OTP boundary and persists challenges across per-request VoiceDomainToolPorts instances without using maskedDestination", async () => {
    const events: Array<Record<string, unknown>> = [];
    const grants: Array<Record<string, unknown>> = [];
    const repo = {
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SID,
        callId: CALL_ID,
      })),
      listActiveIdentityGrants: vi.fn(async () => grants),
      createIdentityGrant: vi.fn(async (input: Record<string, unknown>) => {
        grants.push(input);
        return {
          ...input,
          createdAt: new Date().toISOString(),
        };
      }),
      appendApplicationEvent: vi.fn(async (ev: Record<string, unknown>) => {
        events.push(ev);
        return ev;
      }),
      listApplicationEvents: vi.fn(async () => events),
    };

    const otpRequests: Array<Record<string, unknown>> = [];
    const otpVerifies: Array<Record<string, unknown>> = [];
    const otp = {
      request: vi.fn(async (cmd: Record<string, unknown>) => {
        otpRequests.push(cmd);
        return { success: true, challenge: "otp_chal_real_123" };
      }),
      verify: vi.fn(async (cmd: Record<string, unknown>) => {
        otpVerifies.push(cmd);
        if (cmd.code !== "654321") {
          return { verified: false };
        }
        return { verified: true };
      }),
    };

    const makePorts = (withOtp = true) =>
      new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(repo as never, {} as never),
        undefined,
        undefined,
        {
          sessions: {} as never,
          contacts: {} as never,
          repository: repo as never,
          drafts: {} as never,
          confirmation: {} as never,
          credential: "cred-1",
        },
        undefined,
        undefined,
        withOtp ? { otp: otp as never } : {},
      );

    // Without OTP service -> fail closed CAPABILITY_UNAVAILABLE
    const missingOtpRes = await makePorts(false).executeToolCall(
      {
        name: "begin_identity_verification",
        args: {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "+886900000001" },
        },
      },
      makeContext("id_missing_otp"),
    );
    expect(missingOtpRes.outcome).toBe("unavailable");
    expect(missingOtpRes.error_code).toBe("CAPABILITY_UNAVAILABLE");

    // Request 1 (controller instance #1): begin verification -> calls real otp.request
    const begin = await makePorts(true).executeToolCall(
      {
        name: "begin_identity_verification",
        args: {
          purpose: "callback_contact",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "+886911222333" },
        },
      },
      makeContext("id_begin"),
    );
    expect(begin.outcome).toBe("ok");
    expect(otpRequests).toEqual([
      { provider: "phone", purpose: "login", target: "+886911222333" },
    ]);

    // Request 2 (new controller instance #2): wrong code rejected
    const badComplete = await makePorts(true).executeToolCall(
      {
        name: "complete_identity_verification",
        args: {
          challenge_ref: String(begin.data.challenge_ref),
          code: "000000",
        },
      },
      makeContext("id_complete_bad"),
    );
    expect(badComplete.outcome).toBe("rejected");
    expect(badComplete.error_code).toBe("IDENTITY_REQUIRED");

    // Request 3 (new controller instance #3): valid code succeeds across instances
    const okComplete = await makePorts(true).executeToolCall(
      {
        name: "complete_identity_verification",
        args: {
          challenge_ref: String(begin.data.challenge_ref),
          code: "654321",
        },
      },
      makeContext("id_complete_ok"),
    );
    expect(okComplete.outcome).toBe("ok");
    expect(otpVerifies).toHaveLength(2);
    expect(otpVerifies[1]).toMatchObject({
      provider: "phone",
      target: "+886911222333",
      code: "654321",
      challenge: "otp_chal_real_123",
    });

    // contact_ref without unmasked destination (only maskedDestination in grant) must NOT pass masked string to otp.request
    grants.push({
      grantRef: "grant_masked_only",
      voiceSessionId: SID,
      purpose: "booking_access",
      contactRef: "cref_masked_only",
      maskedDestination: "+886***999",
      allowedResourceRefs: [ORDER_ID],
      revokedAt: null,
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const maskedAttempt = await makePorts(true).executeToolCall(
      {
        name: "begin_identity_verification",
        args: {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "contact_ref", contact_ref: "cref_masked_only" },
        },
      },
      makeContext("id_masked_ref"),
    );
    expect(maskedAttempt.outcome).toBe("rejected");
    expect(maskedAttempt.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    expect(otpRequests).toHaveLength(1);
  });

  it("F11 probe 3: rejects auto-refund when current runtimeMapping removes voiceAutoRefundMaxMinor even if proposal had prior limit 500", async () => {
    let refundCalls = 0;
    const proposal = {
      proposalRef: "prop_refund_revoked_policy",
      proposalId: "pid_refund_1",
      taskRef: "task_refund_1",
      intentId: "intent_refund_1",
      operationRef: "op_refund_1",
      status: "awaiting_confirmation",
      policyVersion: "refund-policy-v1:auto-500",
      effect: "execute_policy_refund",
      amountMinor: 100,
      payload: {
        bookingRef: ORDER_ID,
        grantRef: "grant_refund_1",
        reason: "Synthetic R02 policy removal",
        policyAutoMaxMinor: 500,
        refundableAmountMinor: 100,
      },
    };
    const repo = {
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SID,
        callId: CALL_ID,
      })),
      bindIntentResource: vi.fn(async () => undefined),
      upsertCallResourceLink: vi.fn(async () => undefined),
      appendApplicationEvent: vi.fn(async () => undefined),
      listActiveIdentityGrants: vi.fn(async () => [
        {
          grantRef: "grant_refund_1",
          allowedResourceRefs: [ORDER_ID],
          expiresAt: "2099-01-01T00:00:00Z",
          revokedAt: null,
        },
      ]),
    };
    const confirmation = {
      respondToProposalConfirmation: vi.fn(
        async (input: {
          onConfirmed?: (
            tx: unknown,
            p: typeof proposal,
            cid: string,
          ) => Promise<unknown>;
        }) => {
          const executionResult = await input.onConfirmed?.(
            {},
            proposal,
            "conf_refund_1",
          );
          return {
            ok: true as const,
            status: "accepted" as const,
            proposal,
            confirmationId: "conf_refund_1",
            executionResult,
          };
        },
      ),
    };
    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        contacts: {} as never,
        repository: repo as never,
        drafts: {} as never,
        confirmation: confirmation as never,
        credential: "cred-1",
      },
      undefined,
      undefined,
      {
        paymentRefund: {
          executeVoicePolicyRefund: vi.fn(async () => {
            refundCalls += 1;
            return { refundId: "ref_1", amountMinor: 100, success: true };
          }),
        } as never,
      },
    );

    const res = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
      },
      makeContext("refund_removed_policy", {}),
    );
    expect(res.outcome).toBe("rejected");
    expect(res.error_code).toBe("REFUND_NOT_ELIGIBLE");
    expect(refundCalls).toBe(0);
  });

  it("F09 probe 4: fails closed with 0 cancelOwnedOrder calls when pre-cancel order read throws or returns null", async () => {
    let cancelCalls = 0;
    const proposal = {
      proposalRef: "prop_cancel_read_fail",
      proposalId: "pid_cancel_1",
      taskRef: "task_cancel_1",
      intentId: "intent_cancel_1",
      operationRef: "op_cancel_1",
      status: "awaiting_confirmation",
      policyVersion: "cancel-policy-v1",
      effect: "cancel_booking",
      amountMinor: 100,
      payload: {
        bookingRef: ORDER_ID,
        expectedAggregateVersion: 1,
        reason: "Synthetic cancel read failure",
        feeKnown: true,
        feeMinor: 100,
      },
    };
    const repo = {
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SID,
        callId: CALL_ID,
      })),
      bindIntentResource: vi.fn(async () => undefined),
      upsertCallResourceLink: vi.fn(async () => undefined),
      appendApplicationEvent: vi.fn(async () => undefined),
      listActiveIdentityGrants: vi.fn(async () => []),
    };
    const confirmation = {
      respondToProposalConfirmation: vi.fn(
        async (input: {
          onConfirmed?: (
            tx: unknown,
            p: typeof proposal,
            cid: string,
          ) => Promise<unknown>;
        }) => {
          const executionResult = await input.onConfirmed?.(
            {},
            proposal,
            "conf_cancel_1",
          );
          return {
            ok: true as const,
            status: "accepted" as const,
            proposal,
            confirmationId: "conf_cancel_1",
            executionResult,
          };
        },
      ),
    };

    const throwPorts = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        contacts: {} as never,
        repository: repo as never,
        drafts: {} as never,
        confirmation: confirmation as never,
        credential: "cred-1",
      },
      undefined,
      undefined,
      {
        ownedMobility: {
          getOrderForRead: vi.fn(async () => {
            throw new Error("Controlled DB read failure");
          }),
          cancelOwnedOrder: vi.fn(async () => {
            cancelCalls += 1;
            return { orderId: ORDER_ID, status: "cancelled" };
          }),
        } as never,
      },
    );
    const throwRes = await throwPorts.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
      },
      makeContext("cancel_read_throw"),
    );
    expect(throwRes.outcome).toBe("rejected");
    expect(throwRes.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(cancelCalls).toBe(0);

    const nullPorts = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        contacts: {} as never,
        repository: repo as never,
        drafts: {} as never,
        confirmation: confirmation as never,
        credential: "cred-1",
      },
      undefined,
      undefined,
      {
        ownedMobility: {
          getOrderForRead: vi.fn(async () => null),
          cancelOwnedOrder: vi.fn(async () => {
            cancelCalls += 1;
            return { orderId: ORDER_ID, status: "cancelled" };
          }),
        } as never,
      },
    );
    const nullRes = await nullPorts.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
      },
      makeContext("cancel_read_null"),
    );
    expect(nullRes.outcome).toBe("rejected");
    expect(nullRes.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    expect(cancelCalls).toBe(0);
  });

  it("F05: scheduled create_booking writes canonical reservationWindowStart and fails closed when no service-area evaluator exists", async () => {
    const scheduledIso = new Date(Date.now() + 7_200_000).toISOString();
    const createdOrders: Array<Record<string, unknown>> = [];
    const proposal = {
      proposalRef: "prop_sched_book",
      proposalId: "pid_sched_1",
      taskRef: "task_sched_1",
      intentId: "intent_sched_1",
      operationRef: "op_sched_1",
      status: "awaiting_confirmation",
      policyVersion: "book-v1",
      effect: "create_booking",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      payload: {
        pickupLocation: {
          address: { address: "台北車站", lat: 25.0478, lng: 121.5191 },
        },
        dropoffLocation: {
          address: { address: "松山機場", lat: 25.0697, lng: 121.5525 },
        },
        timing: {
          mode: "scheduled",
          pickup_at: scheduledIso,
          time_zone: "Asia/Taipei",
        },
        passengerCount: 1,
      },
    };
    const repo = {
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SID,
        callId: CALL_ID,
      })),
      bindIntentResource: vi.fn(async () => undefined),
      upsertCallResourceLink: vi.fn(async () => undefined),
      appendApplicationEvent: vi.fn(async () => undefined),
      listActiveIdentityGrants: vi.fn(async () => []),
    };
    const confirmation = {
      respondToProposalConfirmation: vi.fn(
        async (input: {
          onConfirmed?: (
            tx: unknown,
            p: typeof proposal,
            cid: string,
          ) => Promise<unknown>;
        }) => ({
          ok: true as const,
          status: "accepted" as const,
          proposal,
          confirmationId: "conf_book_1",
          executionResult: await input.onConfirmed?.(
            {},
            proposal,
            "conf_book_1",
          ),
        }),
      ),
    };

    // Missing service-area evaluator -> must NOT fall back to fake taipei-metro serviceable
    const noAreaPorts = new VoiceDomainToolPorts(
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
        drafts: {} as never,
        confirmation: confirmation as never,
        credential: "cred-1",
      },
      undefined,
      undefined,
      {
        ownedMobility: {
          createVoiceOrder: vi.fn(async (order: Record<string, unknown>) => {
            createdOrders.push(order);
            return order;
          }),
        } as never,
      },
    );
    const failNoArea = await noAreaPorts.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
      },
      makeContext("book_no_area"),
    );
    expect(failNoArea.outcome).toBe("rejected");
    expect(failNoArea.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(createdOrders).toHaveLength(0);

    // With real areas.evaluate -> creates order with canonical reservationWindowStart
    const withAreaPorts = new VoiceDomainToolPorts(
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
        drafts: {
          areas: {
            evaluate: vi.fn(() => ({
              decision: "serviceable",
              serviceProductType: "taxi_reservation",
              evaluatedAt: new Date().toISOString(),
              stops: [],
              serviceAreaCodes: ["taipei-metro"],
              geometryVersionRefs: ["v1"],
              reasonCodes: [],
              reasonMessages: [],
            })),
          },
        } as never,
        confirmation: confirmation as never,
        credential: "cred-1",
      },
      undefined,
      undefined,
      {
        ownedMobility: {
          createVoiceOrder: vi.fn(async (order: Record<string, unknown>) => {
            createdOrders.push(order);
            return order;
          }),
        } as never,
      },
    );
    const okBook = await withAreaPorts.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
      },
      makeContext("book_with_area"),
    );
    expect(okBook.outcome).toBe("ok");
    expect(createdOrders).toHaveLength(1);
    expect(createdOrders[0]?.reservationWindowStart).toBe(scheduledIso);
    expect(createdOrders[0]?.reservationWindowEnd).toBeNull();
  });

  it("F06/F08: VoiceConfirmationService releases session FOR UPDATE lock before onConfirmed when releaseSessionLockBeforeEffect=true and binds contactRevisionNumber on callback", async () => {
    let lockHeld = false;
    let lockHeldDuringOnConfirmed: boolean | null = null;
    const events: string[] = [];

    const client = {
      async query(sql: string) {
        const trimmed = sql.trim();
        if (trimmed === "BEGIN") {
          events.push("BEGIN");
          return {
            command: "BEGIN",
            rowCount: 0,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (trimmed === "COMMIT") {
          events.push("COMMIT");
          lockHeld = false;
          return {
            command: "COMMIT",
            rowCount: 0,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (trimmed === "ROLLBACK") {
          events.push("ROLLBACK");
          lockHeld = false;
          return {
            command: "ROLLBACK",
            rowCount: 0,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (
          sql.includes(
            "FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
          )
        ) {
          lockHeld = true;
          events.push("LOCK_SESSION");
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ voice_session_id: SID }],
          };
        }
        if (sql.includes("FROM voice.session WHERE voice_session_id = $1")) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                voice_session_id: SID,
                call_id: CALL_ID,
                provider_account_id: "acct-1",
                resource_scope_id: SCOPE_ID,
                control_owner: "ai",
                dialog_state: "confirming",
                media_state: "active",
                confirmation_state: "awaiting_answer",
                commit_status: "none",
                conversation_mode: "handoff_wait",
                active_confirmation_id: "conf-cb-sql-1",
                session_version: 2,
                lease_epoch: 1,
                input_epoch: 1,
                last_resolved_input_epoch: 1,
                last_applied_control_sequence: 10,
                pending_input: false,
                created_at: "2026-12-08T06:00:00.000Z",
                updated_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (sql.includes("FROM voice.proposal WHERE proposal_ref = $1")) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                proposal_id: "prop-id-cb-1",
                proposal_ref: "prop-cb-1",
                voice_session_id: SID,
                intent_id: "intent-cb-1",
                task_ref: "task-cb-1",
                operation_ref: "op-cb-1",
                proposal_version: 1,
                effect: "schedule_callback",
                resource_refs: ["handoff-1"],
                payload: {
                  contactRef: "cref_1",
                  callbackWindow: "2026-12-09T10:00:00+08:00",
                  pendingGoal: "取消並改為回撥",
                  replaceHandoffRef: "handoff-1",
                },
                payload_hash: "b".repeat(64),
                resource_versions: {},
                policy_version: "callback-v1",
                identity_grant_ref: "grant_cb_1",
                location_evidence_refs: [],
                amount_minor: null,
                currency: null,
                amount_basis: null,
                authoritative_readback: "確認安排回撥",
                readback_version: "v1",
                confirmation_purpose: "schedule_callback",
                status: "awaiting_confirmation",
                expires_at: "2099-12-08T06:10:00.000Z",
                created_at: "2026-12-08T06:00:00.000Z",
                updated_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (
          sql.includes("FROM voice.confirmation") &&
          sql.includes("readback_playing")
        ) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                confirmation_id: "conf-cb-sql-1",
                voice_session_id: SID,
                intent_id: "intent-cb-1",
                proposal_id: "prop-id-cb-1",
                draft_version: 1,
                action: "schedule_callback",
                confirmation_method: "verbal_summary",
                snapshot_hash: "b".repeat(64),
                confirmation_purpose: "schedule_callback",
                state: "awaiting_answer",
                readback_playback_id: "pb-1",
                readback_completed_event_id: "evt-rb-1",
                input_epoch: 1,
                media_epoch: 1,
                control_sequence: 10,
                lease_epoch: 1,
                recording_checkpoint_id: null,
                evidence: {},
                consumed_command_id: null,
                confirmed_at: null,
                expires_at: "2099-12-08T06:10:00.000Z",
                armed_after_playback_seq: 1,
                playback_generation: 1,
                source_utterance_refs: ["utt_1"],
                decision: null,
                created_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (sql.includes("INSERT INTO voice.call_resource_link")) {
          return {
            command: "INSERT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                link_id: "link_cb_1",
                voice_session_id: SID,
                call_id: CALL_ID,
                intent_id: "intent-cb-1",
                resource_type: "callback",
                resource_ref: "cb_lockfree_1",
                ownership_source: "ai_tool",
                created_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (sql.includes("INSERT INTO voice.application_event")) {
          return {
            command: "INSERT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                application_event_id: "appevt_1",
                event_ref: "evt_cb_1",
                voice_session_id: SID,
                event_sequence: 1,
                task_ref: "task-cb-1",
                operation_ref: "op-cb-1",
                handoff_ref: null,
                resource_version: "1",
                causation_ref: "cb_lockfree",
                event_type: "schedule_callback_completed",
                public_projection: {},
                occurred_at: "2026-12-08T06:00:00.000Z",
                created_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        return { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] };
      },
      release: () => {},
    };

    const repository = new VoiceBookingRepository({
      isEnabled: () => true,
      query: client.query.bind(client),
      connect: async () => client,
    } as never);
    const confirmationService = new VoiceConfirmationService(
      repository,
      {} as never,
      {} as never,
    );

    const durableCalls: Array<Record<string, unknown>> = [];
    const updateContactRoleSpy = vi.fn(async () => ({
      newRevision: { revision: 7 },
    }));
    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repository, {
        cancelHandoff: vi.fn(async () => {
          expect(lockHeld).toBe(false);
          events.push("cancelHandoff");
          return { ok: true as const };
        }),
      } as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        sessionRepository: {
          findAssertedCallerPhone: vi.fn(async () => "0912345678"),
        } as never,
        contacts: {
          updateContactRole: updateContactRoleSpy,
          getEffectiveContactsDurable: vi.fn(async () => ({
            callbackRecipient: { phone: "0988777666" },
            callbackRecipientRevisionNumber: 4,
          })),
        } as never,
        repository,
        drafts: {} as never,
        confirmation: {
          respondToProposalConfirmation: async (
            input: Parameters<
              VoiceConfirmationService["respondToProposalConfirmation"]
            >[0],
          ) => {
            const origOnConfirmed = input.onConfirmed;
            return confirmationService.respondToProposalConfirmation({
              ...input,
              onConfirmed: async (tx, proposal, cid) => {
                lockHeldDuringOnConfirmed = lockHeld;
                events.push("onConfirmed");
                return origOnConfirmed?.(tx, proposal, cid);
              },
            });
          },
        } as never,
        credential: "cred-1",
      },
      undefined,
      undefined,
      {
        handoffService: {
          cancelHandoff: vi.fn(async () => {
            expect(lockHeld).toBe(false);
            events.push("cancelHandoff");
            return { ok: true as const };
          }),
        } as never,
        callbacks: {
          isDbBacked: () => true,
          createCallbackDurable: vi.fn(
            async (input: Record<string, unknown>) => {
              expect(lockHeld).toBe(false);
              events.push("createCallbackDurable");
              durableCalls.push(input);
              return { task: { taskId: "cb_lockfree_1" } };
            },
          ),
        } as never,
      },
    );

    const cbRes = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop-cb-1", decision: "confirm" },
      },
      makeContext("cb_lockfree"),
    );
    expect(cbRes.outcome).toBe("ok");
    expect(cbRes.data.callback_ref).toBe("cb_lockfree_1");
    expect(lockHeldDuringOnConfirmed).toBe(false);
    expect(events).toEqual([
      "BEGIN",
      "LOCK_SESSION",
      "COMMIT",
      "onConfirmed",
      "cancelHandoff",
      "createCallbackDurable",
      "BEGIN",
      "LOCK_SESSION",
      "COMMIT",
    ]);
    expect(updateContactRoleSpy).toHaveBeenCalledWith({
      voiceSessionId: SID,
      role: "callbackRecipient",
      phone: "0988777666",
      consentRef: "conf-cb-sql-1",
      reason: "voice_confirmed_callback",
      invalidateConfirmation: false,
    });
    expect(durableCalls[0]?.contactRevisionNumber).toBe(7);
    expect(durableCalls[0]?.consentRef).toBe("conf-cb-sql-1");
  });

  it("F09 & F10: validates pickup_point_ref against verified options, writes canonical reservationWindowStart on amend, binds intent/link, and passes commandIdentity to ComplaintService", async () => {
    const orders = new Map<string, OwnedOrderRecord>([[ORDER_ID, makeOrder()]]);
    const bindCalls: Array<Record<string, unknown>> = [];
    const linkCalls: Array<Record<string, unknown>> = [];
    const complaintCalls: Array<unknown[]> = [];
    const futureAmendIso = new Date(Date.now() + 7_200_000).toISOString();

    const repo = {
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SID,
        callId: CALL_ID,
      })),
      bindIntentResource: vi.fn(async (input: Record<string, unknown>) => {
        bindCalls.push(input);
      }),
      upsertCallResourceLink: vi.fn(async (input: Record<string, unknown>) => {
        linkCalls.push(input);
      }),
      appendApplicationEvent: vi.fn(async () => undefined),
      listActiveIdentityGrants: vi.fn(async () => []),
      createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => ({
        intentId: `int_${input.operationRef}`,
        ...input,
      })),
      createProposal: vi.fn(async (input: Record<string, unknown>) => ({
        proposalId: `pid_${input.proposalRef}`,
        status: "prepared",
        ...input,
      })),
    };

    let currentProposal: Record<string, unknown>;
    const confirmation = {
      respondToProposalConfirmation: vi.fn(
        async (input: {
          onConfirmed?: (
            tx: unknown,
            p: Record<string, unknown>,
            cid: string,
          ) => Promise<unknown>;
        }) => ({
          ok: true as const,
          status: "accepted" as const,
          proposal: currentProposal,
          confirmationId: "conf_f09_f10",
          executionResult: await input.onConfirmed?.(
            {},
            currentProposal,
            "conf_f09_f10",
          ),
        }),
      ),
    };

    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        contacts: {} as never,
        repository: repo as never,
        drafts: {} as never,
        confirmation: confirmation as never,
        credential: "cred-1",
      },
      undefined,
      undefined,
      {
        ownedMobility: {
          getOrderForRead: vi.fn(async (id: string) => orders.get(id) ?? null),
          commitVoiceOrderMutation: vi.fn(
            async (
              id: string,
              _ctx: string,
              mutator: (
                cur: OwnedOrderRecord,
                ver: number,
              ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
            ) => {
              const cur = orders.get(id)!;
              const { order } = mutator(cur, cur.aggregateVersion ?? 1);
              orders.set(id, order);
              return order;
            },
          ),
        } as never,
        complaints: {
          createComplaintCase: vi.fn(async (...args: unknown[]) => {
            complaintCalls.push(args);
            return { data: { caseNo: "CASE-F10-1" } };
          }),
        } as never,
      },
    );

    // Invalid pickup_point_ref when verified pickupPointOptions exist -> rejected LOCATION_AMBIGUOUS
    currentProposal = {
      proposalRef: "prop_bad_pp",
      proposalId: "pid_bad_pp",
      taskRef: "task_bad_pp",
      intentId: "intent_bad_pp",
      operationRef: "op_bad_pp",
      status: "awaiting_confirmation",
      policyVersion: "v1",
      effect: "change_booking",
      payload: {
        bookingRef: ORDER_ID,
        expectedAggregateVersion: 1,
        changes: { pickup_point_ref: "pp_nonexistent" },
      },
    };
    const badPpRes = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_bad_pp", decision: "confirm" },
      },
      makeContext("bad_pp"),
    );
    expect(badPpRes.outcome).toBe("rejected");
    expect(badPpRes.error_code).toBe("LOCATION_AMBIGUOUS");

    // Valid pickup_point_ref + scheduled timing -> writes canonical reservationWindowStart & binds intent/link
    currentProposal = {
      proposalRef: "prop_good_amend",
      proposalId: "pid_good_amend",
      taskRef: "task_good_amend",
      intentId: "intent_good_amend",
      operationRef: "op_good_amend",
      status: "awaiting_confirmation",
      policyVersion: "v1",
      effect: "change_booking",
      payload: {
        bookingRef: ORDER_ID,
        expectedAggregateVersion: 1,
        changes: {
          pickup_point_ref: "pp_e3",
          timing: {
            mode: "scheduled",
            pickup_at: futureAmendIso,
            time_zone: "Asia/Taipei",
          },
        },
      },
    };
    const goodAmend = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_good_amend", decision: "confirm" },
      },
      makeContext("good_amend"),
    );
    expect(goodAmend.outcome).toBe("ok");
    const updatedOrder = orders.get(ORDER_ID)!;
    expect(updatedOrder.pickup.addressId).toBe("pp_e3");
    expect(updatedOrder.reservationWindowStart).toBe(futureAmendIso);
    expect(updatedOrder.bookingQualification?.requestedAt).toBe(futureAmendIso);
    expect(bindCalls).toContainEqual({
      intentId: "intent_good_amend",
      boundOrderId: ORDER_ID,
      targetResourceRef: ORDER_ID,
      status: "committed",
    });
    expect(linkCalls).toContainEqual({
      voiceSessionId: SID,
      callId: CALL_ID,
      intentId: "intent_good_amend",
      resourceType: "order",
      resourceRef: ORDER_ID,
    });

    // F10: create_customer_case passes commandIdentity scoped by session + operationRef
    currentProposal = {
      proposalRef: "prop_case_cmd",
      proposalId: "pid_case_cmd",
      taskRef: "task_case_cmd",
      intentId: "intent_case_cmd",
      operationRef: "op_case_cmd",
      status: "awaiting_confirmation",
      policyVersion: "v1",
      effect: "create_customer_case",
      payload: {
        category: "complaint",
        bookingRef: ORDER_ID,
        description: "司機繞路",
      },
    };
    const caseRes = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_case_cmd", decision: "confirm" },
      },
      makeContext("case_cmd"),
    );
    expect(caseRes.outcome).toBe("ok");
    expect(complaintCalls[0]?.[2]).toEqual({
      captureAudit: true,
      commandIdentity: {
        scope: "voice_operation",
        key: `${SID}:op_case_cmd`,
      },
    });
  });
});
