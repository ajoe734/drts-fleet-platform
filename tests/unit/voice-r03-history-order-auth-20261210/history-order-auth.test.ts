import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  voiceAgentToolCallSchema,
  type OwnedOrderRecord,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
} from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import type { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import {
  OwnedMobilityRepository,
  buildPhoneMatchVariants,
  normalizePhoneForOwnershipMatch,
} from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import {
  CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
  VoiceBookingAuthorizationService,
  isOrderWithinVoiceScope,
  resolveOrderOwnershipRoleForPhone,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_SCOPE_ID = "33333333-3333-4333-8333-333333333333";
const BRAND_ID = "brand-alpha";
const OTHER_BRAND_ID = "brand-beta";

function makeClaims(
  voiceSessionId = SESSION_ID,
  resourceScopeId = SCOPE_ID,
): VoiceCapabilityTokenClaims {
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 300,
    iat: Math.floor(Date.now() / 1000),
    servicePrincipalId: "voice-worker-principal",
    voiceSessionId,
    resourceScopeId,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: [
      "address_resolve",
      "knowledge_search",
      "order_read_bound",
      "session_execute",
      "handoff_request",
    ],
  };
}

function makeTrustedContext(
  executionRef: string,
  voiceSessionId = SESSION_ID,
  resourceScopeId = SCOPE_ID,
): TrustedExecutionContext {
  return {
    voiceSessionId,
    resourceScopeId,
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    providerConnectionGeneration: 1,
    providerResponseId: `resp_${executionRef}`,
    providerCallId: `call_${executionRef}`,
    executionRef,
    sourceUtteranceRefs: ["utt_1"],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
  };
}

function makeOrder(
  overrides: Partial<OwnedOrderRecord> & {
    brandId?: string | null;
    resourceScopeId?: string | null;
  } = {},
): OwnedOrderRecord {
  const now = new Date().toISOString();
  return {
    orderId: "ord_hist_1",
    orderNo: "VOICE-HIST-1",
    orderSource: "phone",
    orderDomain: "owned",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    serviceProductCode: "taxi_realtime",
    runtimeProfileCode: "ordinary_taxi",
    timingMode: "on_demand",
    status: "created",
    aggregateVersion: 1,
    pickup: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    dropoff: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    passenger: { name: "王小明", phone: "0912345678" },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: "call_prior_1",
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
    createdAt: now,
    updatedAt: now,
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { name: "王小明", phone: "0912345678" },
      passengerContact: { name: "王小明", phone: "0912345678" },
      driverContactRole: "passenger",
      policyVersion: "scope-v1",
      validationReference: "prop_prior",
    },
    bookingQualification: {
      resourceScopeId: SCOPE_ID,
      scopeVersion: 1,
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
      requestedAt: now,
      timeZone: "Asia/Taipei",
      timingMode: "on_demand",
      pickup: {
        rawText: "台北市信義區市府路1號",
        selectedCandidateId: "cand_p",
        entranceId: null,
        address: {
          address: "台北市信義區市府路1號",
          lat: 25.0375,
          lng: 121.5637,
        },
        resolutionVersion: "v1",
        validUntil: now,
      },
      dropoff: {
        rawText: "台北車站東三門",
        selectedCandidateId: "cand_d",
        entranceId: null,
        address: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
        resolutionVersion: "v1",
        validUntil: now,
      },
      serviceArea: {
        decision: "serviceable",
        serviceProductType: "taxi_realtime",
        evaluatedAt: now,
        stops: [],
        serviceAreaCodes: ["taipei-metro"],
        geometryVersionRefs: ["v1"],
        reasonCodes: [],
        reasonMessages: [],
      },
      validatedAt: now,
      validUntil: now,
    },
    ...overrides,
  } as OwnedOrderRecord;
}

interface HarnessOptions {
  orders: OwnedOrderRecord[];
  sessionScopeId?: string;
  brandId?: string;
  operatingUnitId?: string | null;
  tenantId?: string | null;
  initialGrants?: Array<Record<string, unknown>>;
  intents?: Array<Record<string, unknown>>;
  receipts?: Array<Record<string, unknown>>;
  callResourceLinks?: Array<Record<string, unknown>>;
  complaints?: Record<string, unknown>;
  paymentRefund?: Record<string, unknown>;
}

function createGatewayHarness(options: HarnessOptions) {
  const sessionScopeId = options.sessionScopeId ?? SCOPE_ID;
  const brandId = options.brandId ?? BRAND_ID;
  const orderMap = new Map(options.orders.map((o) => [o.orderId, o]));
  const grants: Array<Record<string, unknown>> = [
    ...(options.initialGrants ?? []),
  ];
  const intents = [...(options.intents ?? [])];
  const receipts = [...(options.receipts ?? [])];
  const callResourceLinks = [...(options.callResourceLinks ?? [])];
  const proposals = new Map<string, Record<string, unknown>>();
  const events: Array<Record<string, unknown>> = [];

  const repo = {
    isEnabled: () => false,
    findSessionById: vi.fn(async (sid: string) =>
      sid === SESSION_ID
        ? {
            voiceSessionId: SESSION_ID,
            callId: "call_new_session",
            resourceScopeId: sessionScopeId,
            lineBindingId: "line_1",
            routeProfileId: "route_1",
            routeProfileVersion: 1,
            dialogState: "collecting",
            mediaState: "active",
            controlOwner: "ai",
            leaseEpoch: 1,
            conversationMode: "active",
          }
        : null,
    ),
    findResourceScopeById: vi.fn(async (scopeId: string) =>
      scopeId === sessionScopeId
        ? {
            scopeId: sessionScopeId,
            brandId,
            operatingUnitId: options.operatingUnitId ?? null,
            runtimeMapping: {
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
              ...(options.tenantId ? { tenantId: options.tenantId } : {}),
            },
            grantedBy: "test",
            status: "active",
            version: 1,
          }
        : null,
    ),
    listSessionIntents: vi.fn(async () => intents as never),
    findReceiptByActionKey: vi.fn(
      async (bId: string, cId: string, intentId: string, action: string) =>
        (receipts.find(
          (r) =>
            r.brandId === bId &&
            r.callId === cId &&
            r.intentId === intentId &&
            r.action === action,
        ) ?? null) as never,
    ),
    listCallResourceLinks: vi.fn(
      async (_sid: string, resourceType?: string) =>
        callResourceLinks.filter(
          (l) => !resourceType || l.resourceType === resourceType,
        ) as never,
    ),
    createIdentityGrant: vi.fn(async (input: Record<string, unknown>) => {
      const stored = {
        grantId: randomUUID(),
        revokedAt: null,
        createdAt: new Date().toISOString(),
        ...input,
      };
      grants.unshift(stored);
      return stored;
    }),
    listActiveIdentityGrants: vi.fn(
      async (sid: string, purpose?: string) =>
        grants.filter(
          (g) =>
            g.voiceSessionId === sid &&
            (!purpose || g.purpose === purpose) &&
            g.revokedAt === null &&
            Date.parse(String(g.expiresAt)) > Date.now(),
        ) as never,
    ),
    appendApplicationEvent: vi.fn(async (ev: Record<string, unknown>) => {
      events.push(ev);
      return ev;
    }),
    listApplicationEvents: vi.fn(async () => events as never),
    createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => ({
      intentId: `int_${randomUUID().slice(0, 8)}`,
      ...input,
    })),
    createProposal: vi.fn(async (input: Record<string, unknown>) => {
      proposals.set(String(input.proposalRef), input);
      return input;
    }),
  };

  const authorization = new VoiceBookingAuthorizationService(repo as never);
  const vehicleEligibility = new VehicleEligibilityService({} as never);
  const domainPorts = new VoiceDomainToolPorts(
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
    {
      ownedMobility: {
        getOrderForRead: vi.fn(async (id: string) => orderMap.get(id) ?? null),
        listOrdersForRead: vi.fn(async () => [...orderMap.values()]),
      } as never,
      vehicleEligibility,
      vehicleMatrix: { loadAll: async () => vehicleEligibility.listMatrix() },
      otp: {
        providers: vi.fn(() => ({ providers: ["phone"] as const })),
        request: vi.fn(async () => ({
          success: true,
          challenge: "chal-token".padEnd(43, "0"),
        })),
        verify: vi.fn(async () => ({ result: "logged_in" })),
      } as never,
      ...(options.complaints
        ? { complaints: options.complaints as never }
        : {}),
      ...(options.paymentRefund
        ? { paymentRefund: options.paymentRefund as never }
        : {}),
    },
  );
  const guard = {
    authenticate: vi.fn(async () => makeClaims(SESSION_ID, sessionScopeId)),
  } as unknown as VoiceCapabilityGuard;
  const gateway = new VoiceToolGatewayService(
    guard,
    repo as never,
    authorization,
    domainPorts,
    {
      headers: { authorization: "Bearer test-token" },
      deadline: Date.now() + 10_000,
      signal: new AbortController().signal,
    },
  );

  const runTool = async (
    name: VoiceAgentToolCall["name"],
    args: Record<string, unknown>,
    execRef: string,
  ) =>
    gateway.executeToolCall({
      toolCall: voiceAgentToolCallSchema.parse({ name, args }),
      trustedContext: makeTrustedContext(execRef, SESSION_ID, sessionScopeId),
    });

  return { repo, authorization, grants, proposals, runTool };
}

async function withEncryptionEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevKey = process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
  const prevVer = process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION;
  process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY =
    randomBytes(32).toString("base64");
  process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "v1-test";
  try {
    return await fn();
  } finally {
    if (prevKey === undefined)
      delete process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
    else process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY = prevKey;
    if (prevVer === undefined)
      delete process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION;
    else process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = prevVer;
  }
}

describe("VOICE-R03-HISTORY-ORDER-AUTH-20261210: historical order authorization after OTP", () => {
  it("1. grants access to historical orders for verified phone in same brand/scope on a brand-new session (list, get, change, cancel)", async () => {
    await withEncryptionEnv(async () => {
      const h = createGatewayHarness({
        orders: [
          makeOrder({
            orderId: "ord_hist_1",
            brandId: BRAND_ID,
            resourceScopeId: SCOPE_ID,
          }),
        ],
      });

      const beforeOtp = await h.runTool("list_bookings", {}, "exec_before");
      expect(beforeOtp.outcome).toBe("needs_identity");
      expect(beforeOtp.error_code).toBe("IDENTITY_REQUIRED");

      const beforeGet = await h.runTool(
        "get_booking",
        { booking_ref: "ord_hist_1" },
        "exec_before_get",
      );
      expect(beforeGet.outcome).toBe("rejected");
      expect(beforeGet.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const beginOtp = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "0912345678" },
        },
        "exec_begin",
      );
      expect(beginOtp.outcome).toBe("ok");

      const completeOtp = await h.runTool(
        "complete_identity_verification",
        {
          challenge_ref: String(beginOtp.data.challenge_ref),
          code: "123456",
        },
        "exec_complete",
      );
      expect(completeOtp.outcome).toBe("ok");
      expect(h.grants[0]?.allowedResourceRefs).toEqual(["ord_hist_1"]);
      expect(h.grants[0]?.actorRole).toBe("passenger");

      const afterOtp = await h.runTool("list_bookings", {}, "exec_after");
      expect(afterOtp.outcome).toBe("ok");
      expect(
        (afterOtp.data.bookings as Array<{ booking_ref: string }>).map(
          (b) => b.booking_ref,
        ),
      ).toEqual(["ord_hist_1"]);

      const getRes = await h.runTool(
        "get_booking",
        { booking_ref: "ord_hist_1" },
        "exec_get",
      );
      expect(getRes.outcome).toBe("ok");
      expect(getRes.data.booking_ref).toBe("ord_hist_1");

      const changePrep = await h.runTool(
        "prepare_booking_change",
        {
          booking_ref: "ord_hist_1",
          changes: { passenger_count: 2 },
        },
        "exec_change_prep",
      );
      expect(changePrep.outcome).toBe("ok");
      expect(changePrep.data.effect).toBe("change_booking");
      expect(changePrep.data.proposal_ref).toBeTruthy();

      const cancelPrep = await h.runTool(
        "prepare_booking_cancellation",
        { booking_ref: "ord_hist_1", reason: "行程變更" },
        "exec_cancel_prep",
      );
      expect(cancelPrep.outcome).toBe("ok");
      expect(cancelPrep.data.proposal_ref).toBeTruthy();
    });
  });

  it("2. matches phone formats consistently (+886, 09xx, dashed)", async () => {
    expect(normalizePhoneForOwnershipMatch("+886 912-345-678")).toBe(
      "0912345678",
    );
    expect(normalizePhoneForOwnershipMatch("886912345678")).toBe("0912345678");
    expect(buildPhoneMatchVariants("0912-345-678")).toEqual(
      expect.arrayContaining(["0912345678", "+886912345678", "886912345678"]),
    );

    await withEncryptionEnv(async () => {
      const h = createGatewayHarness({
        orders: [
          makeOrder({
            orderId: "ord_fmt_local",
            brandId: BRAND_ID,
            passenger: { name: "王小明", phone: "0912-345-678" },
            bookingRequirements: {
              ...makeOrder().bookingRequirements!,
              bookerContact: { name: "王小明", phone: "0912345678" },
              passengerContact: { name: "王小明", phone: "0912-345-678" },
            },
          }),
          makeOrder({
            orderId: "ord_fmt_e164",
            brandId: BRAND_ID,
            passenger: { name: "王小明", phone: "+886912345678" },
            bookingRequirements: {
              ...makeOrder().bookingRequirements!,
              bookerContact: { name: "王小明", phone: "+886912345678" },
              passengerContact: { name: "王小明", phone: "+886912345678" },
            },
          }),
        ],
      });

      const beginOtp = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "+886912345678" },
        },
        "exec_fmt_begin",
      );
      expect(beginOtp.outcome).toBe("ok");

      const completeOtp = await h.runTool(
        "complete_identity_verification",
        {
          challenge_ref: String(beginOtp.data.challenge_ref),
          code: "123456",
        },
        "exec_fmt_complete",
      );
      expect(completeOtp.outcome).toBe("ok");
      expect(h.grants[0]?.allowedResourceRefs).toEqual(
        expect.arrayContaining(["ord_fmt_local", "ord_fmt_e164"]),
      );
    });
  });

  it("3. enforces booker vs passenger ownership and excludes strangers and onsiteContact", async () => {
    const phoneBookerA = "0922000111";
    const phonePaxB = "0922000222";
    const phoneStrangerC = "0922000333";
    const phoneOnsiteD = "0922000444";

    const ordBookerOwn = makeOrder({
      orderId: "ord_a_own",
      brandId: BRAND_ID,
      passenger: { name: "A", phone: phoneBookerA },
      bookingRequirements: {
        ...makeOrder().bookingRequirements!,
        bookerContact: { name: "A", phone: phoneBookerA },
        passengerContact: { name: "A", phone: phoneBookerA },
      },
    });
    const ordProxy = makeOrder({
      orderId: "ord_proxy_ab",
      brandId: BRAND_ID,
      passenger: { name: "B", phone: phonePaxB },
      onsiteContact: { name: "D", phone: phoneOnsiteD },
      bookingRequirements: {
        ...makeOrder().bookingRequirements!,
        bookerContact: { name: "A", phone: phoneBookerA },
        passengerContact: { name: "B", phone: phonePaxB },
      },
    });
    const ordPaxOwn = makeOrder({
      orderId: "ord_b_own",
      brandId: BRAND_ID,
      passenger: { name: "B", phone: phonePaxB },
      bookingRequirements: {
        ...makeOrder().bookingRequirements!,
        bookerContact: { name: "B", phone: phonePaxB },
        passengerContact: { name: "B", phone: phonePaxB },
      },
    });

    expect(resolveOrderOwnershipRoleForPhone(ordProxy, phoneBookerA)).toBe(
      "booker",
    );
    expect(resolveOrderOwnershipRoleForPhone(ordProxy, phonePaxB)).toBe(
      "passenger",
    );
    expect(
      resolveOrderOwnershipRoleForPhone(ordProxy, phoneOnsiteD),
    ).toBeNull();
    expect(
      resolveOrderOwnershipRoleForPhone(ordProxy, phoneStrangerC),
    ).toBeNull();

    await withEncryptionEnv(async () => {
      // Booker A verifies: sees A's own + proxy, NOT B's own
      const harnessA = createGatewayHarness({
        orders: [ordBookerOwn, ordProxy, ordPaxOwn],
      });
      const bA = await harnessA.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneBookerA },
        },
        "a_1",
      );
      await harnessA.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bA.data.challenge_ref), code: "123456" },
        "a_2",
      );
      expect(harnessA.grants).toHaveLength(2);
      const paxGrantA = harnessA.grants.find(
        (g) => g.actorRole === "passenger",
      );
      const bookerGrantA = harnessA.grants.find(
        (g) => g.actorRole === "booker",
      );
      expect(paxGrantA?.allowedResourceRefs).toEqual(["ord_a_own"]);
      expect(bookerGrantA?.allowedResourceRefs).toEqual(["ord_proxy_ab"]);
      const listA = await harnessA.runTool("list_bookings", {}, "a_3");
      expect(
        (listA.data.bookings as Array<{ booking_ref: string }>).map(
          (b) => b.booking_ref,
        ),
      ).toEqual(expect.arrayContaining(["ord_a_own", "ord_proxy_ab"]));
      expect(
        (listA.data.bookings as Array<{ booking_ref: string }>).map(
          (b) => b.booking_ref,
        ),
      ).not.toContain("ord_b_own");
      const getBFromA = await harnessA.runTool(
        "get_booking",
        { booking_ref: "ord_b_own" },
        "a_4",
      );
      expect(getBFromA.outcome).toBe("rejected");
      expect(getBFromA.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      // Booker verifying ONLY a proxy order receives actorRole: "booker"
      const harnessBookerOnly = createGatewayHarness({ orders: [ordProxy] });
      const bBO = await harnessBookerOnly.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneBookerA },
        },
        "bo_1",
      );
      await harnessBookerOnly.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bBO.data.challenge_ref), code: "123456" },
        "bo_2",
      );
      expect(harnessBookerOnly.grants[0]?.actorRole).toBe("booker");
      expect(harnessBookerOnly.grants[0]?.allowedResourceRefs).toEqual([
        "ord_proxy_ab",
      ]);

      // Passenger B verifies: sees B's own + proxy, NOT A's own
      const harnessB = createGatewayHarness({
        orders: [ordBookerOwn, ordProxy, ordPaxOwn],
      });
      const bB = await harnessB.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phonePaxB },
        },
        "b_1",
      );
      await harnessB.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bB.data.challenge_ref), code: "123456" },
        "b_2",
      );
      const listB = await harnessB.runTool("list_bookings", {}, "b_3");
      const refsB = (listB.data.bookings as Array<{ booking_ref: string }>).map(
        (b) => b.booking_ref,
      );
      expect(refsB).toEqual(
        expect.arrayContaining(["ord_b_own", "ord_proxy_ab"]),
      );
      expect(refsB).not.toContain("ord_a_own");

      // Stranger C and onsiteContact D get zero orders and cannot access any
      for (const phone of [phoneStrangerC, phoneOnsiteD]) {
        const harnessOther = createGatewayHarness({
          orders: [ordBookerOwn, ordProxy, ordPaxOwn],
        });
        const bO = await harnessOther.runTool(
          "begin_identity_verification",
          {
            purpose: "booking_access",
            method: "sms_otp",
            target: { kind: "claimed_contact", phone },
          },
          "o_1",
        );
        await harnessOther.runTool(
          "complete_identity_verification",
          { challenge_ref: String(bO.data.challenge_ref), code: "123456" },
          "o_2",
        );
        expect(harnessOther.grants[0]?.allowedResourceRefs).toEqual([]);
        const listO = await harnessOther.runTool("list_bookings", {}, "o_3");
        expect(listO.outcome).toBe("ok");
        expect(listO.data.bookings).toEqual([]);
        const cancelO = await harnessOther.runTool(
          "prepare_booking_cancellation",
          { booking_ref: "ord_proxy_ab" },
          "o_4",
        );
        expect(cancelO.outcome).toBe("rejected");
        expect(cancelO.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      }
    });
  });

  it("4. isolates cross-brand, cross-tenant, and unscoped orders", async () => {
    const sameBrandOrder = makeOrder({
      orderId: "ord_same_brand",
      brandId: BRAND_ID,
      tenantId: "tenant-a",
    });
    const otherBrandOrder = makeOrder({
      orderId: "ord_other_brand",
      brandId: OTHER_BRAND_ID,
      resourceScopeId: OTHER_SCOPE_ID,
      bookingQualification: {
        ...makeOrder().bookingQualification!,
        resourceScopeId: OTHER_SCOPE_ID,
      },
      tenantId: "tenant-a",
    });
    const otherTenantOrder = makeOrder({
      orderId: "ord_other_tenant",
      brandId: BRAND_ID,
      tenantId: "tenant-b",
    });
    const nullTenantOrder = makeOrder({
      orderId: "ord_null_tenant",
      brandId: BRAND_ID,
      tenantId: null,
    });
    const unscopedOrder = makeOrder({
      orderId: "ord_unscoped",
      brandId: null,
      resourceScopeId: null,
      tenantId: "tenant-a",
    });
    delete (unscopedOrder as { bookingQualification?: unknown })
      .bookingQualification;

    expect(
      isOrderWithinVoiceScope(unscopedOrder, {
        resourceScopeId: SCOPE_ID,
        brandId: BRAND_ID,
        tenantId: "tenant-a",
      }),
    ).toBe(false);

    await withEncryptionEnv(async () => {
      const h = createGatewayHarness({
        tenantId: "tenant-a",
        orders: [
          sameBrandOrder,
          otherBrandOrder,
          otherTenantOrder,
          nullTenantOrder,
          unscopedOrder,
        ],
      });
      const begin = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "0912345678" },
        },
        "scope_1",
      );
      await h.runTool(
        "complete_identity_verification",
        { challenge_ref: String(begin.data.challenge_ref), code: "123456" },
        "scope_2",
      );
      expect(h.grants[0]?.allowedResourceRefs).toEqual(["ord_same_brand"]);

      // Consumer session (tenantId: null) must NOT see tenant-a orders
      const hConsumer = createGatewayHarness({
        tenantId: null,
        orders: [sameBrandOrder, nullTenantOrder],
      });
      const bC = await hConsumer.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "0912345678" },
        },
        "c_1",
      );
      await hConsumer.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bC.data.challenge_ref), code: "123456" },
        "c_2",
      );
      expect(hConsumer.grants[0]?.allowedResourceRefs).toEqual([
        "ord_null_tenant",
      ]);
    });
  });

  it("5. blocks callback_contact escalation and never uses accountVerified=true as authorization", async () => {
    await withEncryptionEnv(async () => {
      const order = makeOrder({ orderId: "ord_cb_guard", brandId: BRAND_ID });
      const h = createGatewayHarness({ orders: [order] });

      const cbBegin = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "callback_contact",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "0912345678" },
        },
        "cb_1",
      );
      expect(cbBegin.outcome).toBe("ok");

      const cbComplete = await h.runTool(
        "complete_identity_verification",
        {
          challenge_ref: String(cbBegin.data.challenge_ref),
          code: "123456",
        },
        "cb_2",
      );
      expect(cbComplete.outcome).toBe("ok");
      expect(h.grants[0]?.purpose).toBe("callback_contact");
      expect(h.grants[0]?.accountVerified).toBe(false);
      expect(h.grants[0]?.allowedResourceRefs).toEqual([]);

      const listAfterCb = await h.runTool("list_bookings", {}, "cb_3");
      expect(listAfterCb.outcome).toBe("needs_identity");

      const cancelAfterCb = await h.runTool(
        "prepare_booking_cancellation",
        { booking_ref: "ord_cb_guard" },
        "cb_4",
      );
      expect(cancelAfterCb.outcome).toBe("rejected");
      expect(cancelAfterCb.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      // Escalating a callback_contact contact_ref to booking_access must be rejected
      const escalate = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: {
            kind: "contact_ref",
            contact_ref: String(cbComplete.data.contact_ref),
          },
        },
        "cb_5",
      );
      expect(escalate.outcome).toBe("rejected");
      expect(escalate.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      // accountVerified=true with empty allowedResourceRefs must grant zero orders
      const hVerifiedEmpty = createGatewayHarness({
        orders: [order],
        initialGrants: [
          {
            grantId: "g_empty",
            grantRef: "grant_empty",
            voiceSessionId: SESSION_ID,
            purpose: "booking_access",
            subjectRef: "pax_test",
            actorRole: "passenger",
            contactRef: "cref_1",
            maskedDestination: "0912***678",
            verifiedMethod: "sms_otp",
            accountVerified: true,
            allowedResourceRefs: [],
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            revokedAt: null,
            createdAt: new Date().toISOString(),
          },
        ],
      });
      expect(
        await hVerifiedEmpty.authorization.listAuthorizedOrderIds(
          SESSION_ID,
          SCOPE_ID,
        ),
      ).toEqual([]);
      const getDenied = await hVerifiedEmpty.runTool(
        "get_booking",
        { booking_ref: "ord_cb_guard" },
        "ve_1",
      );
      expect(getDenied.outcome).toBe("rejected");
      expect(getDenied.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    });
  });

  it("6. enforces lookback time window and row count cap", async () => {
    const nowMs = Date.now();
    const expiredWindowOrder = makeOrder({
      orderId: "ord_too_old",
      brandId: BRAND_ID,
      createdAt: new Date(nowMs - 120 * 86_400_000).toISOString(),
      updatedAt: new Date(nowMs - 120 * 86_400_000).toISOString(),
    });
    const recentOrders = Array.from({ length: 24 }, (_, idx) => {
      const ts = new Date(nowMs - (24 - idx) * 60_000).toISOString();
      return makeOrder({
        orderId: `ord_recent_${String(idx + 1).padStart(2, "0")}`,
        brandId: BRAND_ID,
        createdAt: ts,
        updatedAt: ts,
      });
    });

    await withEncryptionEnv(async () => {
      const h = createGatewayHarness({
        orders: [expiredWindowOrder, ...recentOrders],
      });
      const begin = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "0912345678" },
        },
        "cap_1",
      );
      await h.runTool(
        "complete_identity_verification",
        { challenge_ref: String(begin.data.challenge_ref), code: "123456" },
        "cap_2",
      );
      const refs = h.grants[0]?.allowedResourceRefs as string[];
      expect(refs).toHaveLength(20);
      expect(refs).not.toContain("ord_too_old");
      expect(refs).not.toContain("ord_recent_01");
      expect(refs).not.toContain("ord_recent_04");
      expect(refs[0]).toBe("ord_recent_24");
      expect(refs[19]).toBe("ord_recent_05");
    });
  });

  it("7. verifies OwnedMobilityRepository SQL parameters and controller-parity DB tx fallback", async () => {
    const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
    const sampleOrder = makeOrder({
      orderId: "ord_sql_1",
      resourceScopeId: SCOPE_ID,
      tenantId: "tenant-sql",
    });

    const mockDb = {
      isEnabled: () => true,
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        queries.push({ sql, values });
        return {
          rows: [
            {
              record: sampleOrder,
              resolved_scope_id: SCOPE_ID,
              resolved_scope_brand_id: BRAND_ID,
              resolved_scope_operating_unit_id: null,
            },
          ],
        };
      }),
    };

    const ownedRepo = new OwnedMobilityRepository(mockDb as never);
    const rows = await ownedRepo.listHistoricalOrdersWithScopeByContactPhone({
      phone: "+886912345678",
      brandId: BRAND_ID,
      resourceScopeId: SCOPE_ID,
      tenantId: "tenant-sql",
      limit: 15,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.order.orderId).toBe("ord_sql_1");
    expect(rows[0]?.resolvedScopeId).toBe(SCOPE_ID);
    const sqlText = queries[0]?.sql ?? "";
    const limitIdx = sqlText.indexOf("LIMIT $7");
    expect(limitIdx).toBeGreaterThan(0);
    expect(sqlText).toContain("rs.scope_id::text AS resolved_scope_id");
    expect(sqlText).toContain("o.created_at >= $1::timestamptz");
    expect(sqlText).toContain("bookerContact");
    expect(sqlText).toContain("IS NOT DISTINCT FROM");
    expect(
      sqlText.indexOf("rs.operating_unit_id IS NOT DISTINCT FROM $5::text"),
    ).toBeLessThan(limitIdx);
    expect(sqlText.indexOf("rs.status = 'active'")).toBeLessThan(limitIdx);
    expect(sqlText.indexOf("= $6::text")).toBeLessThan(limitIdx);
    expect(queries[0]?.values[1]).toEqual(
      expect.arrayContaining(["+886912345678", "0912345678", "886912345678"]),
    );
    expect(queries[0]?.values[2]).toBe("tenant-sql");
    expect(queries[0]?.values[3]).toBe(BRAND_ID);
    expect(queries[0]?.values[6]).toBe(15);

    // Controller-wiring parity: VoiceDomainToolPorts WITHOUT domain.ownedMobilityRepository,
    // while VoiceBookingRepository IS DB-enabled and exposes withTransaction.
    await withEncryptionEnv(async () => {
      const txQueries: string[] = [];
      const grants: Array<Record<string, unknown>> = [];
      const events: Array<Record<string, unknown>> = [];
      const dbRepo = {
        isEnabled: () => true,
        withTransaction: vi.fn(
          async (
            work: (tx: {
              query: (
                sql: string,
                values?: readonly unknown[],
              ) => Promise<{ rows: unknown[] }>;
            }) => Promise<unknown>,
          ) =>
            work({
              query: async (sql: string) => {
                txQueries.push(sql);
                return {
                  rows: [
                    {
                      record: sampleOrder,
                      resolved_scope_id: SCOPE_ID,
                      resolved_scope_brand_id: BRAND_ID,
                      resolved_scope_operating_unit_id: null,
                    },
                  ],
                };
              },
            }),
        ),
        findSessionById: vi.fn(async () => ({
          voiceSessionId: SESSION_ID,
          callId: "call_ctrl",
          resourceScopeId: SCOPE_ID,
          lineBindingId: "line_1",
          routeProfileId: "route_1",
          routeProfileVersion: 1,
          dialogState: "collecting",
          mediaState: "active",
          controlOwner: "ai",
          leaseEpoch: 1,
          conversationMode: "active",
        })),
        findResourceScopeById: vi.fn(async () => ({
          scopeId: SCOPE_ID,
          brandId: BRAND_ID,
          operatingUnitId: null,
          runtimeMapping: { tenantId: "tenant-sql" },
          grantedBy: "test",
          status: "active",
          version: 1,
        })),
        createIdentityGrant: vi.fn(async (input: Record<string, unknown>) => {
          grants.push(input);
          return { grantId: "g_1", revokedAt: null, createdAt: "", ...input };
        }),
        listActiveIdentityGrants: vi.fn(async () => []),
        appendApplicationEvent: vi.fn(async (ev: Record<string, unknown>) => {
          events.push(ev);
          return ev;
        }),
        listApplicationEvents: vi.fn(async () => events as never),
      };

      const ports = new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(dbRepo as never, {} as never),
        undefined,
        undefined,
        {
          sessions: {} as never,
          repository: dbRepo as never,
          contacts: {} as never,
          drafts: {} as never,
          confirmation: {} as never,
          credential: "cred",
        },
        undefined,
        undefined,
        {
          otp: {
            providers: vi.fn(() => ({ providers: ["phone"] as const })),
            request: vi.fn(async () => ({
              success: true,
              challenge: "ch".padEnd(43, "0"),
            })),
            verify: vi.fn(async () => ({ result: "logged_in" })),
          } as never,
        },
      );

      const begin = await ports.executeToolCall(
        {
          name: "begin_identity_verification",
          args: {
            purpose: "booking_access",
            method: "sms_otp",
            target: { kind: "claimed_contact", phone: "0912345678" },
          },
        },
        {
          claims: makeClaims(),
          trustedContext: makeTrustedContext("ctrl_1"),
          authorizedOrderIds: [],
          verifiedCallScope: {
            lineBindingId: "line_1",
            resourceScope: {
              brandId: BRAND_ID,
              runtimeMapping: { tenantId: "tenant-sql" },
            },
          },
          signal: new AbortController().signal,
        },
      );
      expect(begin.outcome).toBe("ok");

      const complete = await ports.executeToolCall(
        {
          name: "complete_identity_verification",
          args: {
            challenge_ref: String(begin.data.challenge_ref),
            code: "123456",
          },
        },
        {
          claims: makeClaims(),
          trustedContext: makeTrustedContext("ctrl_2"),
          authorizedOrderIds: [],
          verifiedCallScope: {
            lineBindingId: "line_1",
            resourceScope: {
              brandId: BRAND_ID,
              runtimeMapping: { tenantId: "tenant-sql" },
            },
          },
          signal: new AbortController().signal,
        },
      );
      expect(complete.outcome).toBe("ok");
      expect(dbRepo.withTransaction).toHaveBeenCalledTimes(2);
      expect(txQueries[0]).toContain("FROM ops.phase1_owned_orders");
      expect(txQueries[1]).toContain("FROM voice.session");
      expect(txQueries[1]).toContain("FOR UPDATE");
      expect(grants[0]?.allowedResourceRefs).toEqual(["ord_sql_1"]);
    });
  });

  it("8. isolates same-brand different resource scopes and default vs named operating units bidirectionally (Finding 1)", async () => {
    const scopeDefaultId = SCOPE_ID;
    const scopeUnit2Id = OTHER_SCOPE_ID;
    const scopeUnit3Id = "44444444-4444-4444-8444-444444444444";

    const ordDefaultExplicit = makeOrder({
      orderId: "ord_s1_exp",
      brandId: BRAND_ID,
      resourceScopeId: scopeDefaultId,
      tenantId: null,
      bookingQualification: {
        ...makeOrder().bookingQualification!,
        resourceScopeId: scopeDefaultId,
      },
    });
    const ordDefaultPrepared = makeOrder({
      orderId: "ord_s1_prep",
      resourceScopeId: scopeDefaultId,
      tenantId: null,
      bookingQualification: {
        ...makeOrder().bookingQualification!,
        resourceScopeId: scopeDefaultId,
      },
    });
    const ordUnit2Explicit = makeOrder({
      orderId: "ord_s2_exp",
      brandId: BRAND_ID,
      resourceScopeId: scopeUnit2Id,
      tenantId: null,
      bookingQualification: {
        ...makeOrder().bookingQualification!,
        resourceScopeId: scopeUnit2Id,
      },
    });
    const ordUnit2Prepared = makeOrder({
      orderId: "ord_s2_prep",
      resourceScopeId: scopeUnit2Id,
      tenantId: null,
      bookingQualification: {
        ...makeOrder().bookingQualification!,
        resourceScopeId: scopeUnit2Id,
      },
    });
    const ordNonVoiceDefault = makeOrder({
      orderId: "ord_nv_default",
      brandId: BRAND_ID,
      resourceScopeId: null,
      tenantId: null,
    });
    delete (ordNonVoiceDefault as { bookingQualification?: unknown })
      .bookingQualification;
    const ordNonVoiceUnit2 = makeOrder({
      orderId: "ord_nv_unit2",
      brandId: BRAND_ID,
      resourceScopeId: null,
      tenantId: null,
      ...({ operatingUnitId: "unit2" } as Record<string, unknown>),
    });
    delete (ordNonVoiceUnit2 as { bookingQualification?: unknown })
      .bookingQualification;

    // Direct isOrderWithinVoiceScope checks: S1(null) vs S2(unit2) in both directions
    const scopeS1 = {
      resourceScopeId: scopeDefaultId,
      brandId: BRAND_ID,
      operatingUnitId: null,
      tenantId: null,
    };
    const scopeS2 = {
      resourceScopeId: scopeUnit2Id,
      brandId: BRAND_ID,
      operatingUnitId: "unit2",
      tenantId: null,
    };
    const scopeS3 = {
      resourceScopeId: scopeUnit3Id,
      brandId: BRAND_ID,
      operatingUnitId: "unit3",
      tenantId: null,
    };

    expect(
      isOrderWithinVoiceScope(ordUnit2Explicit, scopeS1, {
        brandId: BRAND_ID,
        operatingUnitId: "unit2",
      }),
    ).toBe(false);
    expect(
      isOrderWithinVoiceScope(ordUnit2Prepared, scopeS1, {
        brandId: BRAND_ID,
        operatingUnitId: "unit2",
      }),
    ).toBe(false);
    expect(
      isOrderWithinVoiceScope(ordDefaultExplicit, scopeS2, {
        brandId: BRAND_ID,
        operatingUnitId: null,
      }),
    ).toBe(false);
    expect(
      isOrderWithinVoiceScope(ordDefaultPrepared, scopeS2, {
        brandId: BRAND_ID,
        operatingUnitId: null,
      }),
    ).toBe(false);
    expect(
      isOrderWithinVoiceScope(ordUnit2Explicit, scopeS3, {
        brandId: BRAND_ID,
        operatingUnitId: "unit2",
      }),
    ).toBe(false);
    expect(isOrderWithinVoiceScope(ordNonVoiceDefault, scopeS1)).toBe(true);
    expect(isOrderWithinVoiceScope(ordNonVoiceDefault, scopeS2)).toBe(false);
    expect(isOrderWithinVoiceScope(ordNonVoiceUnit2, scopeS1)).toBe(false);
    expect(isOrderWithinVoiceScope(ordNonVoiceUnit2, scopeS2)).toBe(true);
    expect(
      isOrderWithinVoiceScope(ordDefaultExplicit, scopeS1, {
        scopeId: scopeDefaultId,
        brandId: BRAND_ID,
        operatingUnitId: null,
      }),
    ).toBe(true);
    expect(
      isOrderWithinVoiceScope(ordUnit2Prepared, scopeS2, {
        scopeId: scopeUnit2Id,
        brandId: BRAND_ID,
        operatingUnitId: "unit2",
      }),
    ).toBe(true);

    // Gateway bidirectional isolation
    await withEncryptionEnv(async () => {
      const allOrders = [
        ordDefaultExplicit,
        ordDefaultPrepared,
        ordUnit2Explicit,
        ordUnit2Prepared,
      ];
      const hS1 = createGatewayHarness({
        sessionScopeId: scopeDefaultId,
        brandId: BRAND_ID,
        operatingUnitId: null,
        orders: allOrders,
      });
      const b1 = await hS1.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "0912345678" },
        },
        "f1_s1_b",
      );
      await hS1.runTool(
        "complete_identity_verification",
        { challenge_ref: String(b1.data.challenge_ref), code: "123456" },
        "f1_s1_c",
      );
      expect(hS1.grants[0]?.allowedResourceRefs).toEqual(
        expect.arrayContaining(["ord_s1_exp", "ord_s1_prep"]),
      );
      expect(hS1.grants[0]?.allowedResourceRefs).toHaveLength(2);
      const getS2FromS1 = await hS1.runTool(
        "get_booking",
        { booking_ref: "ord_s2_exp" },
        "f1_s1_deny",
      );
      expect(getS2FromS1.outcome).toBe("rejected");
      expect(getS2FromS1.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const hS2 = createGatewayHarness({
        sessionScopeId: scopeUnit2Id,
        brandId: BRAND_ID,
        operatingUnitId: "unit2",
        orders: allOrders,
      });
      const b2 = await hS2.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "0912345678" },
        },
        "f1_s2_b",
      );
      await hS2.runTool(
        "complete_identity_verification",
        { challenge_ref: String(b2.data.challenge_ref), code: "123456" },
        "f1_s2_c",
      );
      expect(hS2.grants[0]?.allowedResourceRefs).toEqual(
        expect.arrayContaining(["ord_s2_exp", "ord_s2_prep"]),
      );
      expect(hS2.grants[0]?.allowedResourceRefs).toHaveLength(2);
      const cancelS1FromS2 = await hS2.runTool(
        "prepare_booking_cancellation",
        { booking_ref: "ord_s1_prep" },
        "f1_s2_deny",
      );
      expect(cancelS1FromS2.outcome).toBe("rejected");
      expect(cancelS1FromS2.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    });
  });

  it("9. prevents cross-subject grant inheritance, preserves same-call links, and enforces purpose isolation (Finding 2)", async () => {
    const phoneA = "0911000111";
    const phoneB = "0922000222";
    const phoneC = "0933000333";

    const ordSameCall = makeOrder({
      orderId: "ord_same_call",
      brandId: BRAND_ID,
      passenger: { name: "C", phone: phoneC },
      bookingRequirements: {
        ...makeOrder().bookingRequirements!,
        bookerContact: { name: "C", phone: phoneC },
        passengerContact: { name: "C", phone: phoneC },
      },
    });
    const ordA = makeOrder({
      orderId: "ord_A",
      brandId: BRAND_ID,
      passenger: { name: "A", phone: phoneA },
      bookingRequirements: {
        ...makeOrder().bookingRequirements!,
        bookerContact: { name: "A", phone: phoneA },
        passengerContact: { name: "A", phone: phoneA },
      },
    });
    const ordB = makeOrder({
      orderId: "ord_B",
      brandId: BRAND_ID,
      passenger: { name: "B", phone: phoneB },
      bookingRequirements: {
        ...makeOrder().bookingRequirements!,
        bookerContact: { name: "B", phone: phoneB },
        passengerContact: { name: "B", phone: phoneB },
      },
    });

    await withEncryptionEnv(async () => {
      const h = createGatewayHarness({
        orders: [ordSameCall, ordA, ordB],
        intents: [
          {
            intentId: "int_same_call",
            voiceSessionId: SESSION_ID,
            action: "create_booking",
            boundOrderId: "ord_same_call",
          },
        ],
        receipts: [
          {
            brandId: BRAND_ID,
            callId: "call_new_session",
            intentId: "int_same_call",
            action: "create_booking",
            status: "succeeded",
            orderId: "ord_same_call",
          },
        ],
        callResourceLinks: [
          {
            voiceSessionId: SESSION_ID,
            resourceType: "order",
            resourceRef: "ord_same_call",
          },
        ],
        paymentRefund: {
          evaluateVoiceRefundEligibility: vi.fn(async () => ({
            eligibility: "eligible_auto",
            paymentStatus: "paid",
            refundableAmountMinor: 100,
            currency: "TWD",
            reason: "ok",
          })),
        },
        complaints: {
          getComplaintCaseForOps: vi.fn(async () => null),
        },
      });

      // 1. Verify Phone A (booking_access)
      const bA = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneA },
        },
        "f2_ba",
      );
      await h.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bA.data.challenge_ref), code: "123456" },
        "f2_ca",
      );
      const grantA = h.grants.find((g) =>
        (g.allowedResourceRefs as string[]).includes("ord_A"),
      )!;
      expect(grantA.allowedResourceRefs).toEqual(["ord_A"]);

      // 2. Start Phone B OTP while Phone A grant is active, then complete Phone B OTP
      const bB = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneB },
        },
        "f2_bb",
      );
      await h.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bB.data.challenge_ref), code: "123456" },
        "f2_cb",
      );
      const grantB = h.grants.find((g) =>
        (g.allowedResourceRefs as string[]).includes("ord_B"),
      )!;
      expect(grantB.allowedResourceRefs).toEqual(["ord_B"]);
      expect(grantB.subjectRef).not.toBe(grantA.subjectRef);

      // 3. Also verify Phone B for refund_access, case_access, and callback_contact while A is active
      const bBRef = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "refund_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneB },
        },
        "f2_bb_ref",
      );
      await h.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bBRef.data.challenge_ref), code: "123456" },
        "f2_cb_ref",
      );
      const grantBRefund = h.grants.find((g) => g.purpose === "refund_access")!;
      expect(grantBRefund.allowedResourceRefs).toEqual(["ord_B"]);
      expect(grantBRefund.subjectRef).toBe(grantB.subjectRef);

      const bBCase = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "case_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneB },
        },
        "f2_bb_case",
      );
      await h.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bBCase.data.challenge_ref), code: "123456" },
        "f2_cb_case",
      );
      const grantBCase = h.grants.find((g) => g.purpose === "case_access")!;
      expect(grantBCase.allowedResourceRefs).toEqual(["ord_B"]);

      const bBCB = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "callback_contact",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneB },
        },
        "f2_bb_cb",
      );
      await h.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bBCB.data.challenge_ref), code: "123456" },
        "f2_cb_cb",
      );
      const grantBCB = h.grants.find((g) => g.purpose === "callback_contact")!;
      expect(grantBCB.subjectRef).toBeNull();
      expect(grantBCB.accountVerified).toBe(false);
      expect(grantBCB.allowedResourceRefs).toEqual([]);

      // Phone B's refund_access cannot prepare_refund on ord_A
      const refundA = await h.runTool(
        "prepare_refund",
        { booking_ref: "ord_A", reason: "refund test" },
        "f2_ref_a",
      );
      expect(refundA.outcome).toBe("rejected");
      expect(refundA.error_code).toBe("IDENTITY_REQUIRED");

      // 4. Revoke Phone A's grant -> ord_A must disappear everywhere while ord_same_call & ord_B stay accessible
      grantA.revokedAt = new Date().toISOString();

      const listAfterRevoke = await h.runTool("list_bookings", {}, "f2_list");
      expect(listAfterRevoke.outcome).toBe("ok");
      const refsAfterRevoke = (
        listAfterRevoke.data.bookings as Array<{ booking_ref: string }>
      ).map((b) => b.booking_ref);
      expect(refsAfterRevoke).toEqual(
        expect.arrayContaining(["ord_same_call", "ord_B"]),
      );
      expect(refsAfterRevoke).not.toContain("ord_A");

      const getAAfterRevoke = await h.runTool(
        "get_booking",
        { booking_ref: "ord_A" },
        "f2_get_a",
      );
      expect(getAAfterRevoke.outcome).toBe("rejected");
      expect(getAAfterRevoke.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const cancelAAfterRevoke = await h.runTool(
        "prepare_booking_cancellation",
        { booking_ref: "ord_A" },
        "f2_cancel_a",
      );
      expect(cancelAAfterRevoke.outcome).toBe("rejected");
      expect(cancelAAfterRevoke.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const getSameCall = await h.runTool(
        "get_booking",
        { booking_ref: "ord_same_call" },
        "f2_get_sc",
      );
      expect(getSameCall.outcome).toBe("ok");

      const cancelB = await h.runTool(
        "prepare_booking_cancellation",
        { booking_ref: "ord_B" },
        "f2_cancel_b",
      );
      expect(cancelB.outcome).toBe("ok");
    });

    // Fresh session where only refund_access / case_access are verified must NOT grant booking_access
    await withEncryptionEnv(async () => {
      const hNonBooking = createGatewayHarness({ orders: [ordA] });
      const bR = await hNonBooking.runTool(
        "begin_identity_verification",
        {
          purpose: "refund_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneA },
        },
        "f2_nb_1",
      );
      await hNonBooking.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bR.data.challenge_ref), code: "123456" },
        "f2_nb_2",
      );
      const listNB = await hNonBooking.runTool("list_bookings", {}, "f2_nb_3");
      expect(listNB.outcome).toBe("needs_identity");
      const getNB = await hNonBooking.runTool(
        "get_booking",
        { booking_ref: "ord_A" },
        "f2_nb_4",
      );
      expect(getNB.outcome).toBe("rejected");
      expect(getNB.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    });
  });

  it("10. preserves exact per-order passenger vs booker attribution when resolving mixed historical orders (Finding 3)", async () => {
    const phone = "0944000111";
    const otherPhone = "0944000999";
    // Both orders must stay inside the lookback window. Fix their relative
    // recency independently of how long constructing either fixture takes.
    const now = Date.now();
    const selfAt = new Date(now - 1_000).toISOString();
    const proxyAt = new Date(now - 2_000).toISOString();
    const ordSelf = makeOrder({
      orderId: "ord_self_role",
      createdAt: selfAt,
      updatedAt: selfAt,
      brandId: BRAND_ID,
      passenger: { name: "P", phone },
      bookingRequirements: {
        ...makeOrder().bookingRequirements!,
        bookerContact: { name: "P", phone },
        passengerContact: { name: "P", phone },
      },
    });
    const ordProxy = makeOrder({
      orderId: "ord_proxy_role",
      createdAt: proxyAt,
      updatedAt: proxyAt,
      brandId: BRAND_ID,
      passenger: { name: "Other", phone: otherPhone },
      bookingRequirements: {
        ...makeOrder().bookingRequirements!,
        bookerContact: { name: "P", phone },
        passengerContact: { name: "Other", phone: otherPhone },
      },
    });

    const repo = {
      findSessionById: vi.fn(async () => ({
        voiceSessionId: SESSION_ID,
        resourceScopeId: SCOPE_ID,
      })),
      findResourceScopeById: vi.fn(async () => ({
        scopeId: SCOPE_ID,
        brandId: BRAND_ID,
        operatingUnitId: null,
        runtimeMapping: {},
        status: "active",
      })),
    };
    const auth = new VoiceBookingAuthorizationService(repo as never);

    const selfOnly =
      await auth.resolveAuthorizedHistoricalOrdersForVerifiedPhone({
        voiceSessionId: SESSION_ID,
        resourceScopeId: SCOPE_ID,
        verifiedPhone: phone,
        purpose: "booking_access",
        fallbackOrders: [ordSelf],
      });
    expect(selfOnly.actorRole).toBe("passenger");
    expect(selfOnly.entries).toEqual([
      { orderId: "ord_self_role", actorRole: "passenger" },
    ]);
    expect(selfOnly.orderIdsByRole).toEqual({
      passenger: ["ord_self_role"],
      booker: [],
    });

    const proxyOnly =
      await auth.resolveAuthorizedHistoricalOrdersForVerifiedPhone({
        voiceSessionId: SESSION_ID,
        resourceScopeId: SCOPE_ID,
        verifiedPhone: phone,
        purpose: "booking_access",
        fallbackOrders: [ordProxy],
      });
    expect(proxyOnly.actorRole).toBe("booker");
    expect(proxyOnly.entries).toEqual([
      { orderId: "ord_proxy_role", actorRole: "booker" },
    ]);
    expect(proxyOnly.orderIdsByRole).toEqual({
      passenger: [],
      booker: ["ord_proxy_role"],
    });

    const mixed = await auth.resolveAuthorizedHistoricalOrdersForVerifiedPhone({
      voiceSessionId: SESSION_ID,
      resourceScopeId: SCOPE_ID,
      verifiedPhone: phone,
      purpose: "booking_access",
      fallbackOrders: [ordProxy, ordSelf],
    });
    expect(mixed.actorRole).toBeNull();
    expect(mixed.entries).toEqual([
      { orderId: "ord_self_role", actorRole: "passenger" },
      { orderId: "ord_proxy_role", actorRole: "booker" },
    ]);
    expect(mixed.orderIdsByRole).toEqual({
      passenger: ["ord_self_role"],
      booker: ["ord_proxy_role"],
    });
  });

  function makeQualifiedOrder(
    orderId: string,
    phone: string,
    overrides: Partial<OwnedOrderRecord> = {},
  ): OwnedOrderRecord {
    const base = makeOrder({
      orderId,
      brandId: BRAND_ID,
      resourceScopeId: SCOPE_ID,
      passenger: { name: "測試乘客", phone },
    });
    const validUntil = new Date(Date.now() + 600_000).toISOString();
    const now = base.createdAt;
    return {
      ...base,
      bookingRequirements: {
        ...base.bookingRequirements!,
        bookerContact: { name: "測試乘客", phone },
        passengerContact: { name: "測試乘客", phone },
      },
      bookingQualification: {
        ...base.bookingQualification!,
        pickup: {
          ...base.bookingQualification!.pickup,
          address: {
            ...base.bookingQualification!.pickup.address,
            normalizedAddress: "台北市信義區市府路1號",
            resolvedAt: now,
            coordinateSource: "provider_candidate",
            geocodeConfidence: "exact",
          },
          validUntil,
        },
        dropoff: {
          ...base.bookingQualification!.dropoff,
          address: {
            ...base.bookingQualification!.dropoff.address,
            normalizedAddress: "台北車站東三門",
            resolvedAt: now,
            coordinateSource: "provider_candidate",
            geocodeConfidence: "exact",
          },
          validUntil,
        },
        serviceArea: {
          ...base.bookingQualification!.serviceArea,
          stops: [
            {
              kind: "pickup",
              location: { lat: 25.0375, lng: 121.5637 },
              serviceAreaCodes: ["taipei-metro"],
              policyCodes: [],
              geometryVersionRefs: ["v1"],
              decision: "serviceable",
              reasonCodes: [],
              reasonMessages: [],
            },
            {
              kind: "dropoff",
              location: { lat: 25.0478, lng: 121.5191 },
              serviceAreaCodes: ["taipei-metro"],
              policyCodes: [],
              geometryVersionRefs: ["v1"],
              decision: "serviceable",
              reasonCodes: [],
              reasonMessages: [],
            },
          ],
        },
        validUntil,
      },
      ...overrides,
    } as OwnedOrderRecord;
  }

  function createConfirmLifecycleHarness(options: {
    orders: OwnedOrderRecord[];
    initialIntents?: Array<Record<string, unknown>>;
    initialReceipts?: Array<Record<string, unknown>>;
    initialLinks?: Array<Record<string, unknown>>;
  }) {
    const orderMap = new Map(options.orders.map((o) => [o.orderId, o]));
    const grants: Array<Record<string, unknown>> = [];
    const intents = new Map<string, Record<string, unknown>>(
      (options.initialIntents ?? []).map((i) => [
        String(i.operationRef ?? i.intentId),
        i,
      ]),
    );
    const receipts = [...(options.initialReceipts ?? [])];
    const opReceipts = new Map<string, Record<string, unknown>>();
    const callResourceLinks = [...(options.initialLinks ?? [])];
    const proposals = new Map<string, Record<string, unknown>>();
    const confirmations = new Map<string, Record<string, unknown>>();
    const events: Array<Record<string, unknown>> = [];
    const sessionState = {
      voiceSessionId: SESSION_ID,
      callId: "call_confirm_lifecycle",
      resourceScopeId: SCOPE_ID,
      lineBindingId: "line_1",
      routeProfileId: "route_1",
      routeProfileVersion: 1,
      dialogState: "collecting",
      mediaState: "active",
      controlOwner: "ai",
      leaseEpoch: 1,
      conversationMode: "active",
      inputEpoch: 1,
      pendingInput: false,
    };

    const repo = {
      isEnabled: () => false,
      findSessionById: vi.fn(async (sid: string) =>
        sid === SESSION_ID ? { ...sessionState } : null,
      ),
      findResourceScopeById: vi.fn(async (scopeId: string) =>
        scopeId === SCOPE_ID
          ? {
              scopeId: SCOPE_ID,
              brandId: BRAND_ID,
              operatingUnitId: null,
              runtimeMapping: {
                runtimeProfileCode: "ordinary_taxi",
                serviceProductCode: "taxi_realtime",
              },
              grantedBy: "test",
              status: "active",
              version: 1,
            }
          : null,
      ),
      listSessionIntents: vi.fn(async () => [...intents.values()] as never),
      findIntentByOperationRef: vi.fn(
        async (_sid: string, opRef: string) =>
          (intents.get(opRef) ?? null) as never,
      ),
      findReceiptByActionKey: vi.fn(
        async (bId: string, cId: string, intentId: string, action: string) =>
          (receipts.find(
            (r) =>
              r.brandId === bId &&
              r.callId === cId &&
              r.intentId === intentId &&
              r.action === action,
          ) ?? null) as never,
      ),
      findOperationReceiptByExecutionRef: vi.fn(
        async (_sid: string, opRef: string) =>
          (opReceipts.get(opRef) ?? null) as never,
      ),
      listCallResourceLinks: vi.fn(
        async (_sid: string, resourceType?: string) =>
          callResourceLinks.filter(
            (l) => !resourceType || l.resourceType === resourceType,
          ) as never,
      ),
      upsertCallResourceLink: vi.fn(async (input: Record<string, unknown>) => {
        const existing = callResourceLinks.find(
          (l) =>
            l.voiceSessionId === input.voiceSessionId &&
            l.resourceType === input.resourceType &&
            l.resourceRef === input.resourceRef,
        );
        if (existing) {
          existing.intentId = existing.intentId ?? input.intentId ?? null;
          return existing;
        }
        const stored = {
          linkId: randomUUID(),
          ownershipSource: input.ownershipSource ?? "receipt_bound",
          createdAt: new Date().toISOString(),
          ...input,
        };
        callResourceLinks.push(stored);
        return stored;
      }),
      createIdentityGrant: vi.fn(async (input: Record<string, unknown>) => {
        const stored = {
          grantId: randomUUID(),
          revokedAt: null,
          createdAt: new Date().toISOString(),
          ...input,
        };
        grants.unshift(stored);
        return stored;
      }),
      listActiveIdentityGrants: vi.fn(
        async (sid: string, purpose?: string) =>
          grants.filter(
            (g) =>
              g.voiceSessionId === sid &&
              (!purpose || g.purpose === purpose) &&
              g.revokedAt === null &&
              Date.parse(String(g.expiresAt)) > Date.now(),
          ) as never,
      ),
      appendApplicationEvent: vi.fn(async (ev: Record<string, unknown>) => {
        events.push(ev);
        return ev;
      }),
      listApplicationEvents: vi.fn(async () => events as never),
      createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => {
        const key = String(input.operationRef);
        if (!intents.has(key)) {
          intents.set(key, {
            intentId: `int_${intents.size + 1}`,
            status: "collecting",
            ...input,
          });
        }
        return intents.get(key)!;
      }),
      bindIntentResource: vi.fn(async (input: Record<string, unknown>) => {
        for (const intent of intents.values()) {
          if (intent.intentId === input.intentId) {
            Object.assign(intent, input);
          }
        }
      }),
      createProposal: vi.fn(async (input: Record<string, unknown>) => {
        const stored = {
          proposalId: `pid_${proposals.size + 1}`,
          status: "prepared",
          ...input,
        };
        proposals.set(String(input.proposalRef), stored);
        return stored;
      }),
      findProposalByRef: vi.fn(
        async (ref: string) => (proposals.get(ref) ?? null) as never,
      ),
    };

    const confirmation = {
      presentProposalConfirmation: vi.fn(
        async ({ proposalRef }: { proposalRef: string }) => {
          const p = proposals.get(proposalRef);
          if (!p) {
            return {
              ok: false as const,
              errorCode: "RESOURCE_NOT_ACCESSIBLE" as const,
              message: "Proposal not found",
            };
          }
          const confirmationId = `conf_${proposalRef}`;
          p.status = "awaiting_confirmation";
          confirmations.set(proposalRef, {
            confirmationId,
            state: "readback_playing",
          });
          return {
            ok: true as const,
            confirmationId,
            readbackPlaybackId: `pb_${proposalRef}`,
            proposal: p,
          };
        },
      ),
      markReadbackCompleted(proposalRef: string) {
        const slot = confirmations.get(proposalRef);
        if (slot) slot.state = "awaiting_answer";
      },
      respondToProposalConfirmation: vi.fn(
        async (input: {
          proposalRef: string;
          decision: string;
          onConfirmed?: (
            tx: unknown,
            p: Record<string, unknown>,
            cid: string,
          ) => Promise<{
            resourceVersion?: string;
            data?: Record<string, unknown>;
          }>;
        }) => {
          const p = proposals.get(input.proposalRef);
          if (!p) {
            return {
              ok: false as const,
              errorCode: "RESOURCE_NOT_ACCESSIBLE" as const,
              message: "Proposal not found",
            };
          }
          if (p.status === "consumed" || p.status === "executed") {
            const recoveredReceipt = opReceipts.get(String(p.operationRef));
            if (recoveredReceipt) {
              return {
                ok: true as const,
                status: "accepted" as const,
                confirmationId: `conf_${input.proposalRef}`,
                proposal: p,
                idempotentReplay: true,
                recoveredReceipt,
              };
            }
          }
          const slot = confirmations.get(input.proposalRef);
          if (!slot || slot.state !== "awaiting_answer") {
            return {
              ok: false as const,
              errorCode: "CONFIRMATION_NOT_ARMED" as const,
              message: "Confirmation slot not armed",
            };
          }
          const confirmationId = String(slot.confirmationId);
          const out = input.onConfirmed
            ? await input.onConfirmed(
                { query: vi.fn(async () => ({ rows: [] })) },
                p,
                confirmationId,
              )
            : undefined;
          slot.state = "consumed";
          p.status = "consumed";
          opReceipts.set(String(p.operationRef), {
            operationRef: String(p.operationRef),
            taskRef: String(p.taskRef),
            effect: String(p.effect),
            state: "succeeded",
            resourceRef: String(
              (p.payload as Record<string, unknown>).bookingRef ?? "",
            ),
            resourceVersion: out?.resourceVersion ?? "2",
          });
          return {
            ok: true as const,
            status: "accepted" as const,
            confirmationId,
            proposal: p,
            executionResult: out,
          };
        },
      ),
    };

    const drafts = new VoiceBookingDraftService(
      repo as never,
      { resolve: vi.fn() } as never,
      {
        evaluate: vi.fn((cmd: { serviceProductType: string }) => ({
          decision: "serviceable" as const,
          serviceProductType: cmd.serviceProductType,
          evaluatedAt: new Date().toISOString(),
          stops: [
            {
              kind: "pickup" as const,
              location: { lat: 25.0375, lng: 121.5637 },
              serviceAreaCodes: ["taipei-metro"],
              policyCodes: [],
              geometryVersionRefs: ["v1"],
              decision: "serviceable" as const,
              reasonCodes: [],
              reasonMessages: [],
            },
            {
              kind: "dropoff" as const,
              location: { lat: 25.0478, lng: 121.5191 },
              serviceAreaCodes: ["taipei-metro"],
              policyCodes: [],
              geometryVersionRefs: ["v1"],
              decision: "serviceable" as const,
              reasonCodes: [],
              reasonMessages: [],
            },
          ],
          serviceAreaCodes: ["taipei-metro"],
          geometryVersionRefs: ["v1"],
          reasonCodes: [],
          reasonMessages: [],
        })),
      } as never,
      {
        prepareRuntimeProfileServiceProduct: vi.fn(async () => undefined),
        getRuntimeServiceProductByType: vi.fn(() => ({
          active: true,
          timing: "realtime",
          updatedAt: "2026-01-01T00:00:00.000Z",
        })),
        assertRuntimeProfileServiceProductActive: vi.fn(() => ({
          updatedAt: "2026-01-01T00:00:00.000Z",
        })),
      } as never,
    );

    const commitVoiceOrderMutation = vi.fn(
      async (
        id: string,
        _actor: string,
        mutator: (
          cur: OwnedOrderRecord,
          ver: number,
        ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
      ) => {
        const cur = orderMap.get(id)!;
        const { order } = mutator(cur, cur.aggregateVersion ?? 1);
        const next = {
          ...order,
          aggregateVersion: (cur.aggregateVersion ?? 1) + 1,
        };
        orderMap.set(id, next);
        return next;
      },
    );
    const cancelOwnedOrder = vi.fn(async (id: string) => {
      const cur = orderMap.get(id)!;
      const next = {
        ...cur,
        status: "cancelled" as const,
        aggregateVersion: (cur.aggregateVersion ?? 1) + 1,
      };
      orderMap.set(id, next);
      return next;
    });

    const authorization = new VoiceBookingAuthorizationService(repo as never);
    const domainPorts = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repo as never, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        repository: repo as never,
        contacts: {} as never,
        drafts,
        confirmation: confirmation as never,
        credential: "cred",
      },
      undefined,
      undefined,
      {
        ownedMobility: {
          getOrderForRead: vi.fn(
            async (id: string) => orderMap.get(id) ?? null,
          ),
          listOrdersForRead: vi.fn(async () => [...orderMap.values()]),
          commitVoiceOrderMutation,
          cancelOwnedOrder,
        } as never,
        otp: {
          providers: vi.fn(() => ({ providers: ["phone"] as const })),
          request: vi.fn(async () => ({
            success: true,
            challenge: "chal-token".padEnd(43, "0"),
          })),
          verify: vi.fn(async () => ({ result: "logged_in" })),
        } as never,
      },
    );
    const guard = {
      authenticate: vi.fn(async () => makeClaims(SESSION_ID, SCOPE_ID)),
    } as unknown as VoiceCapabilityGuard;
    const gateway = new VoiceToolGatewayService(
      guard,
      repo as never,
      authorization,
      domainPorts,
      {
        headers: { authorization: "Bearer test-token" },
        deadline: Date.now() + 10_000,
        signal: new AbortController().signal,
      },
    );
    const runTool = async (
      name: VoiceAgentToolCall["name"],
      args: Record<string, unknown>,
      execRef: string,
    ) =>
      gateway.executeToolCall({
        toolCall: voiceAgentToolCallSchema.parse({ name, args }),
        trustedContext: makeTrustedContext(execRef, SESSION_ID, SCOPE_ID),
      });

    return {
      repo,
      authorization,
      sessionState,
      orderMap,
      grants,
      proposals,
      callResourceLinks,
      confirmation,
      commitVoiceOrderMutation,
      cancelOwnedOrder,
      runTool,
    };
  }

  it("11. revalidates historical order grant inside confirmation commit transaction, preserving same-call orders and accepted replays (Codex2 Re-review #1)", async () => {
    await withEncryptionEnv(async () => {
      const phone = "0912345678";
      const ordHist1 = makeQualifiedOrder("ord_reval_1", phone);
      const ordHist2 = makeQualifiedOrder("ord_reval_2", phone);
      const ordHist3 = makeQualifiedOrder("ord_reval_3", phone);
      const ordSameCall = makeQualifiedOrder(
        "ord_same_call_reval",
        "0988777666",
        {
          callId: "call_confirm_lifecycle",
        },
      );

      const h = createConfirmLifecycleHarness({
        orders: [ordHist1, ordHist2, ordHist3, ordSameCall],
        initialIntents: [
          {
            intentId: "int_sc_1",
            voiceSessionId: SESSION_ID,
            action: "create_owned_order",
            boundOrderId: ordSameCall.orderId,
            operationRef: "op_sc_1",
          },
        ],
        initialReceipts: [
          {
            brandId: BRAND_ID,
            callId: "call_confirm_lifecycle",
            intentId: "int_sc_1",
            action: "create_owned_order",
            status: "succeeded",
            orderId: ordSameCall.orderId,
          },
        ],
        initialLinks: [
          {
            voiceSessionId: SESSION_ID,
            resourceType: "order",
            resourceRef: ordSameCall.orderId,
            ownershipSource: "receipt_bound",
          },
        ],
      });

      // Verify OTP -> obtains booking_access grant for ordHist1..3
      const bOtp = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone },
        },
        "r11_otp_b",
      );
      expect(bOtp.outcome).toBe("ok");
      const cOtp = await h.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bOtp.data.challenge_ref), code: "123456" },
        "r11_otp_c",
      );
      expect(cOtp.outcome).toBe("ok");
      const grantRef = String(cOtp.data.grant_ref);

      // Prepare change on ordHist1 -> binds identityGrantRef
      const prepChg = await h.runTool(
        "prepare_booking_change",
        {
          booking_ref: ordHist1.orderId,
          changes: { passenger_instructions: "late revoke change" },
        },
        "r11_prep_chg",
      );
      expect(prepChg.outcome).toBe("ok");
      const chgPropRef = String(prepChg.data.proposal_ref);
      expect(h.proposals.get(chgPropRef)?.identityGrantRef).toBe(grantRef);
      const presChg = await h.runTool(
        "present_confirmation",
        { proposal_ref: chgPropRef },
        "r11_pres_chg",
      );
      expect(presChg.outcome).toBe("ok");
      h.confirmation.markReadbackCompleted(chgPropRef);

      // Prepare cancellation on ordHist2 -> binds identityGrantRef
      const prepCan = await h.runTool(
        "prepare_booking_cancellation",
        { booking_ref: ordHist2.orderId, reason: "late expiry cancel" },
        "r11_prep_can",
      );
      expect(prepCan.outcome).toBe("ok");
      const canPropRef = String(prepCan.data.proposal_ref);
      expect(h.proposals.get(canPropRef)?.identityGrantRef).toBe(grantRef);
      const presCan = await h.runTool(
        "present_confirmation",
        { proposal_ref: canPropRef },
        "r11_pres_can",
      );
      expect(presCan.outcome).toBe("ok");
      h.confirmation.markReadbackCompleted(canPropRef);

      // Revoke the sole grant after readback completion -> confirm change MUST reject!
      h.grants[0]!.revokedAt = new Date().toISOString();
      const confChgRevoked = await h.runTool(
        "respond_to_confirmation",
        { proposal_ref: chgPropRef, decision: "confirm" },
        "r11_conf_chg_revoked",
      );
      expect(confChgRevoked.outcome).toBe("rejected");
      expect(confChgRevoked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
      expect(
        h.callResourceLinks.some((l) => l.resourceRef === ordHist1.orderId),
      ).toBe(false);

      // Restore grant then expire it -> confirm cancellation MUST reject!
      h.grants[0]!.revokedAt = null;
      h.grants[0]!.expiresAt = new Date(Date.now() - 60_000).toISOString();
      const confCanExpired = await h.runTool(
        "respond_to_confirmation",
        { proposal_ref: canPropRef, decision: "confirm" },
        "r11_conf_can_expired",
      );
      expect(confCanExpired.outcome).toBe("rejected");
      expect(confCanExpired.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      expect(h.cancelOwnedOrder).not.toHaveBeenCalled();
      expect(
        h.callResourceLinks.some((l) => l.resourceRef === ordHist2.orderId),
      ).toBe(false);

      // Same-call bound order still succeeds even with no active grant!
      const prepSc = await h.runTool(
        "prepare_booking_change",
        {
          booking_ref: ordSameCall.orderId,
          changes: { passenger_instructions: "same call update" },
        },
        "r11_prep_sc",
      );
      expect(prepSc.outcome).toBe("ok");
      const scPropRef = String(prepSc.data.proposal_ref);
      expect(h.proposals.get(scPropRef)?.identityGrantRef).toBeNull();
      await h.runTool(
        "present_confirmation",
        { proposal_ref: scPropRef },
        "r11_pres_sc",
      );
      h.confirmation.markReadbackCompleted(scPropRef);
      const confSc = await h.runTool(
        "respond_to_confirmation",
        { proposal_ref: scPropRef, decision: "confirm" },
        "r11_conf_sc",
      );
      expect(confSc.outcome).toBe("ok");
      expect(h.orderMap.get(ordSameCall.orderId)?.notes).toBe(
        "same call update",
      );

      // Valid grant succeeds on change_booking & preserves idempotent replay after subsequent revocation
      h.grants[0]!.expiresAt = new Date(Date.now() + 600_000).toISOString();
      const prepValid = await h.runTool(
        "prepare_booking_change",
        {
          booking_ref: ordHist3.orderId,
          changes: { passenger_instructions: "valid grant change" },
        },
        "r11_prep_valid",
      );
      expect(prepValid.outcome).toBe("ok");
      const validPropRef = String(prepValid.data.proposal_ref);
      await h.runTool(
        "present_confirmation",
        { proposal_ref: validPropRef },
        "r11_pres_valid",
      );
      h.confirmation.markReadbackCompleted(validPropRef);
      const confValid = await h.runTool(
        "respond_to_confirmation",
        { proposal_ref: validPropRef, decision: "confirm" },
        "r11_conf_valid",
      );
      expect(confValid.outcome).toBe("ok");
      expect(h.orderMap.get(ordHist3.orderId)?.notes).toBe(
        "valid grant change",
      );

      h.grants[0]!.revokedAt = new Date().toISOString();
      const replayValid = await h.runTool(
        "respond_to_confirmation",
        { proposal_ref: validPropRef, decision: "confirm" },
        "r11_replay_valid",
      );
      expect(replayValid.outcome).toBe("ok");
      expect(replayValid.data.receipt_status).toBe("succeeded");
    });
  });

  it("12. distinguishes grant_bound_operation links from same-call links so revoking/expiring grant revokes historical order access (Codex2 Re-review #2)", async () => {
    await withEncryptionEnv(async () => {
      const phone = "0922334455";
      const ordHist = makeQualifiedOrder("ord_hist_link_iso", phone);
      const ordSameCall = makeQualifiedOrder("ord_sc_link_iso", "0999888777", {
        callId: "call_confirm_lifecycle",
      });
      const h = createConfirmLifecycleHarness({
        orders: [ordHist, ordSameCall],
        initialIntents: [
          {
            intentId: "int_sc_2",
            voiceSessionId: SESSION_ID,
            action: "create_owned_order",
            boundOrderId: ordSameCall.orderId,
            operationRef: "op_sc_2",
          },
        ],
        initialReceipts: [
          {
            brandId: BRAND_ID,
            callId: "call_confirm_lifecycle",
            intentId: "int_sc_2",
            action: "create_owned_order",
            status: "succeeded",
            orderId: ordSameCall.orderId,
          },
        ],
        initialLinks: [
          {
            voiceSessionId: SESSION_ID,
            resourceType: "order",
            resourceRef: ordSameCall.orderId,
            ownershipSource: "receipt_bound",
          },
        ],
      });

      const bOtp = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone },
        },
        "r12_otp_b",
      );
      await h.runTool(
        "complete_identity_verification",
        { challenge_ref: String(bOtp.data.challenge_ref), code: "123456" },
        "r12_otp_c",
      );

      // Mutate historical order while grant is active
      const prepChg = await h.runTool(
        "prepare_booking_change",
        {
          booking_ref: ordHist.orderId,
          changes: { passenger_instructions: "grant bound edit" },
        },
        "r12_prep",
      );
      expect(prepChg.outcome).toBe("ok");
      const propRef = String(prepChg.data.proposal_ref);
      await h.runTool(
        "present_confirmation",
        { proposal_ref: propRef },
        "r12_pres",
      );
      h.confirmation.markReadbackCompleted(propRef);
      const confChg = await h.runTool(
        "respond_to_confirmation",
        { proposal_ref: propRef, decision: "confirm" },
        "r12_conf",
      );
      expect(confChg.outcome).toBe("ok");

      const histLink = h.callResourceLinks.find(
        (l) => l.resourceRef === ordHist.orderId,
      );
      expect(histLink?.ownershipSource).toBe(
        CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
      );

      // Revoke sole booking_access grant -> historical order disappears from list/get/prepare, while audit link and same-call order remain
      h.grants[0]!.revokedAt = new Date().toISOString();

      const listRevoked = await h.runTool("list_bookings", {}, "r12_list_rev");
      expect(listRevoked.outcome).toBe("ok");
      const listedIds = (
        listRevoked.data.bookings as Array<{ booking_ref: string }>
      ).map((b) => b.booking_ref);
      expect(listedIds).toEqual([ordSameCall.orderId]);

      const getHistRevoked = await h.runTool(
        "get_booking",
        { booking_ref: ordHist.orderId },
        "r12_get_rev",
      );
      expect(getHistRevoked.outcome).toBe("rejected");
      expect(getHistRevoked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const cancelHistRevoked = await h.runTool(
        "prepare_booking_cancellation",
        { booking_ref: ordHist.orderId },
        "r12_can_rev",
      );
      expect(cancelHistRevoked.outcome).toBe("rejected");
      expect(cancelHistRevoked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const getSameCall = await h.runTool(
        "get_booking",
        { booking_ref: ordSameCall.orderId },
        "r12_get_sc",
      );
      expect(getSameCall.outcome).toBe("ok");

      const opStatus = await h.runTool(
        "get_operation_status",
        { operation_ref: String(prepChg.data.operation_ref) },
        "r12_op",
      );
      expect(opStatus.outcome).toBe("ok");
      expect(opStatus.data.status).toBe("succeeded");
    });
  });

  it("13. blocks completing non-callback verification after entering handoff_wait while preserving callback_contact (Codex2 Re-review #3)", async () => {
    await withEncryptionEnv(async () => {
      const phone = "0933445566";
      const ordHist = makeQualifiedOrder("ord_handoff_auth_1", phone);
      const h = createConfirmLifecycleHarness({ orders: [ordHist] });

      // Begin booking_access & refund_access OTP while session is active
      const beginBook = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone },
        },
        "r13_begin_book",
      );
      expect(beginBook.outcome).toBe("ok");

      const beginRefund = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "refund_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone },
        },
        "r13_begin_ref",
      );
      expect(beginRefund.outcome).toBe("ok");

      // Session enters handoff_wait before OTP completion
      h.sessionState.conversationMode = "handoff_wait";
      h.sessionState.dialogState = "handoff_wait";

      const compBook = await h.runTool(
        "complete_identity_verification",
        {
          challenge_ref: String(beginBook.data.challenge_ref),
          code: "123456",
        },
        "r13_comp_book",
      );
      expect(compBook.outcome).toBe("rejected");
      expect(compBook.error_code).toBe("HANDOFF_WAIT_ACTIVE");

      const compRefund = await h.runTool(
        "complete_identity_verification",
        {
          challenge_ref: String(beginRefund.data.challenge_ref),
          code: "123456",
        },
        "r13_comp_ref",
      );
      expect(compRefund.outcome).toBe("rejected");
      expect(compRefund.error_code).toBe("HANDOFF_WAIT_ACTIVE");
      expect(h.grants).toHaveLength(0);

      // Authorization resolver also fails closed in handoff_wait
      const resolvedInHandoffWait =
        await h.authorization.resolveAuthorizedHistoricalOrdersForVerifiedPhone(
          {
            voiceSessionId: SESSION_ID,
            resourceScopeId: SCOPE_ID,
            verifiedPhone: phone,
            purpose: "booking_access",
            fallbackOrders: [ordHist],
          },
        );
      expect(resolvedInHandoffWait.orderIds).toEqual([]);

      // callback_contact remains permitted in handoff_wait and never unlocks bookings
      const beginCb = await h.runTool(
        "begin_identity_verification",
        {
          purpose: "callback_contact",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone },
        },
        "r13_begin_cb",
      );
      expect(beginCb.outcome).toBe("ok");
      const compCb = await h.runTool(
        "complete_identity_verification",
        {
          challenge_ref: String(beginCb.data.challenge_ref),
          code: "123456",
        },
        "r13_comp_cb",
      );
      expect(compCb.outcome).toBe("ok");
      expect(compCb.data.purpose).toBe("callback_contact");
      expect(compCb.data.actor_role).toBe("callback_recipient");
      expect(h.grants).toHaveLength(1);
      expect(h.grants[0]?.allowedResourceRefs).toEqual([]);

      const listInWait = await h.runTool("list_bookings", {}, "r13_list_wait");
      expect(listInWait.outcome).toBe("needs_identity");
    });
  });

  // VCS-JOURNEYQA-001-DEV-8: the real repository over the rows it would read.
  describe("grants in the current resource scope of the call", () => {
    type Stored = {
      order?: Parameters<typeof makeOrder>[0] | null;
      purpose?: string;
      scope?: Record<string, unknown> | null;
      /** The scope row changed after the grant, compared in SQL. */
      changedSinceGrant?: boolean;
      receiptBrand?: string;
    };
    const owned = (owner: Record<string, unknown>) =>
      owner as Parameters<typeof makeOrder>[0];
    const origin = { brandId: BRAND_ID, operatingUnitId: null };
    const brandOnly = {
      ...origin,
      resourceScopeId: null,
      bookingQualification: undefined,
    };

    function repositoryOver(stored: Stored) {
      const statements: string[] = [];
      const query = async (sql: string) => {
        statements.push(sql);
        const rows = (...found: unknown[]) => ({ rows: found });
        if (sql.includes("SELECT * FROM voice.identity_grant"))
          return rows({
            grant_id: "grant-1",
            grant_ref: "grant-ref-1",
            voice_session_id: SESSION_ID,
            purpose: stored.purpose ?? "booking_access",
            actor_role: "passenger",
            verified_method: "sms_otp",
            allowed_resource_refs: ["ord_hist_1"],
            expires_at: new Date(Date.now() + 60_000),
            created_at: new Date(),
          });
        if (sql.includes("FROM voice.identity_grant g"))
          return stored.changedSinceGrant
            ? rows()
            : rows({ grant_id: "grant-1" });
        if (sql.includes("FROM voice.session s"))
          return stored.scope === null
            ? rows()
            : rows({
                scope_id: SCOPE_ID,
                brand_id: BRAND_ID,
                operating_unit_id: null,
                runtime_mapping: {},
                status: "active",
                version: 1,
                ...stored.scope,
              });
        if (sql.includes("FROM ops.phase1_owned_orders"))
          return stored.order === null
            ? rows()
            : rows({
                order_id: "ord_hist_1",
                record: makeOrder(stored.order ?? owned(origin)),
                receipt_brand_id: stored.receiptBrand ?? null,
              });
        throw new Error(sql);
      };
      const repository = new VoiceBookingRepository({
        isEnabled: () => true,
        query,
      } as unknown as DatabaseService);
      return { repository, query, statements };
    }

    it.each<[string, Stored, boolean]>([
      ["names the scope and whom it belonged to", {}, true],
      [
        "names the scope and whom it belonged to, and the scope changed later",
        { changedSinceGrant: true },
        true,
      ],
      ["names another scope", { scope: { scope_id: OTHER_SCOPE_ID } }, false],
      [
        "names the scope but another brand",
        { order: owned({ ...origin, brandId: OTHER_BRAND_ID }) },
        false,
      ],
      [
        "belongs to another tenant",
        { order: owned({ ...origin, tenantId: "tenant-b" }) },
        false,
      ],
      [
        "has no tenant in a tenant scope",
        { scope: { runtime_mapping: { tenantId: "tenant-a" } } },
        false,
      ],
      ["names only the scope", { order: owned({}) }, false],
      [
        "names the scope and the brand",
        { order: owned({ brandId: BRAND_ID }) },
        false,
      ],
      [
        "names the scope and the operating unit",
        { order: owned({ operatingUnitId: null }) },
        false,
      ],
      [
        "has the operating unit, and its receipt the brand",
        {
          order: owned({ operatingUnitId: null }),
          receiptBrand: BRAND_ID,
        },
        true,
      ],
      [
        "has a receipt of another brand",
        {
          order: owned({ operatingUnitId: null }),
          receiptBrand: OTHER_BRAND_ID,
        },
        false,
      ],
      [
        "has the brand only on its receipt, and no operating unit",
        { order: owned({}), receiptBrand: BRAND_ID },
        false,
      ],
      [
        "names the scope but was made without its operating unit",
        { scope: { operating_unit_id: "unit-b" } },
        false,
      ],
      [
        "names no scope but whom it belonged to",
        { order: owned(brandOnly) },
        true,
      ],
      [
        "names no scope, and the scope changed after the grant",
        { order: owned(brandOnly), changedSinceGrant: true },
        false,
      ],
      [
        "names no scope and not the operating unit",
        { order: owned({ ...brandOnly, operatingUnitId: undefined }) },
        false,
      ],
      [
        "names no scope but another operating unit",
        {
          order: owned(brandOnly),
          scope: { operating_unit_id: "unit-b" },
        },
        false,
      ],
      [
        "has no scope data",
        { order: owned({ ...brandOnly, brandId: null }) },
        false,
      ],
      ["is not stored", { order: null }, false],
      ["has a scope that is not active", { scope: null }, false],
    ])("an order that %s", async (_order, stored, allowed) => {
      for (const purpose of ["booking_access", "refund_access"] as const) {
        const { repository, query, statements } = repositoryOver({
          ...stored,
          purpose,
        });
        for (const executor of [undefined, { query } as never]) {
          statements.length = 0;
          const grants = await repository.listActiveIdentityGrants(
            SESSION_ID,
            purpose,
            executor,
          );
          expect(grants.map((grant) => grant.allowedResourceRefs)).toEqual(
            allowed ? [["ord_hist_1"]] : [],
          );
          // Only a transaction can keep the scope from changing.
          expect(statements.some((sql) => sql.includes("FOR SHARE OF r"))).toBe(
            Boolean(executor),
          );
        }
      }
    });

    it("leaves grants that open no order as they are", async () => {
      const { repository, statements } = repositoryOver({
        purpose: "case_access",
        scope: { scope_id: OTHER_SCOPE_ID },
      });
      expect(
        await repository.listActiveIdentityGrants(SESSION_ID, "case_access"),
      ).toHaveLength(1);
      expect(statements).toHaveLength(1);
    });
  });
});
