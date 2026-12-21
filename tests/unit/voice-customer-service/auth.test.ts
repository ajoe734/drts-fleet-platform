import { randomUUID } from "node:crypto";
import type {
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
  VoiceIdentityGrant,
} from "@drts/contracts";
import { describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { canonicalOtpTarget } from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.service";
import type { PassengerOtpService } from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.service";
import {
  encryptDialogueSnapshotContent,
  resolveDialogueSnapshotEncryptionKey,
} from "../../../apps/api/src/modules/voice-booking/voice-dialogue-snapshot-crypto";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import type {
  VoiceBookingRepository,
  VoiceCommandReceiptRecord,
  VoiceIntentRecord,
  VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

function makeClaims(
  voiceSessionId: string,
  resourceScopeId = "scope-taxi-1",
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

function makeTrusted(
  voiceSessionId: string,
  executionRef = "exec-auth-1",
): TrustedExecutionContext {
  return {
    voiceSessionId,
    resourceScopeId: "scope-taxi-1",
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    providerConnectionGeneration: 1,
    providerResponseId: "resp-1",
    providerCallId: "pcall-1",
    executionRef,
    sourceUtteranceRefs: [],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
  };
}

function makeOrder(
  orderId: string,
  phone: string,
  resourceScopeId = "scope-taxi-1",
): OwnedOrderRecord {
  const now = new Date().toISOString();
  return {
    orderId,
    orderNo: `NO-${orderId}`,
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
    passenger: { name: "王小明", phone },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: "call_prior",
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
      bookerContact: { name: "王小明", phone },
      passengerContact: { name: "王小明", phone },
      driverContactRole: "passenger",
      policyVersion: "scope-v1",
      validationReference: "prop_prior",
    },
    resourceScopeId,
  } as unknown as OwnedOrderRecord;
}

function makeAuthRepositoryStub(
  sessionId: string,
  ownedOrderId: string | null,
  options: {
    orders?: OwnedOrderRecord[];
    initialGrants?: Array<Record<string, unknown>>;
  } = {},
) {
  const session: Partial<VoiceSessionRecord> = {
    voiceSessionId: sessionId,
    callId: `call_${sessionId}`,
    resourceScopeId: "scope-taxi-1",
    conversationMode: "active",
  };
  const intents: Partial<VoiceIntentRecord>[] = ownedOrderId
    ? [
        {
          intentId: "int-1",
          action: "create_owned_order",
          boundOrderId: ownedOrderId,
        },
      ]
    : [];
  const receipt: Partial<VoiceCommandReceiptRecord> | null = ownedOrderId
    ? { status: "succeeded", orderId: ownedOrderId }
    : null;
  const grants: Array<Record<string, unknown>> = [
    ...(options.initialGrants ?? []),
  ];
  const orders = new Map((options.orders ?? []).map((o) => [o.orderId, o]));

  const createIdentityGrant = vi.fn(
    async (input: Record<string, unknown>) => {
      const stored = {
        grantId: randomUUID(),
        revokedAt: null,
        createdAt: new Date().toISOString(),
        ...input,
      };
      grants.unshift(stored);
      return stored;
    },
  );

  const repository = {
    isEnabled: () => false,
    findSessionById: vi.fn(async (id: string) =>
      id === sessionId ? (session as VoiceSessionRecord) : null,
    ),
    findResourceScopeById: vi.fn(async () => ({
      scopeId: "scope-taxi-1",
      resourceScopeId: "scope-taxi-1",
      brandId: "brand-1",
      runtimeMapping: {
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
      },
    })),
    listSessionIntents: vi.fn(async () => intents as VoiceIntentRecord[]),
    findReceiptByActionKey: vi.fn(
      async () => receipt as VoiceCommandReceiptRecord | null,
    ),
    listCallResourceLinks: vi.fn(async () => []),
    createIdentityGrant,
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
  } as unknown as VoiceBookingRepository;

  const otpState = new Map<string, string>();
  let chalSeq = 0;
  const makePorts = (expectedCode = "246810", smsAvailable = true) => {
    const providers = vi.fn(() => ({
      providers: smsAvailable ? (["phone"] as const) : [],
    }));
    const request = vi.fn(
      async (input: { provider: "phone"; target: string }) => {
        // Run the real target validation PassengerOtpService performs (e.g.
        // a TW landline fails canonicalOtpTarget) so a rejected destination
        // is never masked by a double that fabricates success regardless of
        // the destination's shape.
        canonicalOtpTarget(input.provider, input.target);
        // deliverVoiceIdentityOtp requires a 43-char base64url-shaped challenge.
        const challenge = `chal_tok_${++chalSeq}`.padEnd(43, "0");
        otpState.set(challenge, `${input.target}:${expectedCode}`);
        return { success: true, challenge };
      },
    );
    const verify = vi.fn(
      async (input: { target: string; code: string; challenge: string }) => {
        const expected = otpState.get(input.challenge);
        if (expected !== `${input.target}:${input.code}`) {
          throw new ApiRequestError(400, "INVALID_OTP", "Invalid OTP code.");
        }
        return { result: "logged_in" };
      },
    );
    const otp = { providers, request, verify } as unknown as PassengerOtpService;

    const authSvc = new VoiceBookingAuthorizationService(repository);
    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repository, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        repository,
        contacts: new VoiceContactService(),
        drafts: {} as never,
        confirmation: {} as never,
        credential: "cred",
      },
      undefined,
      undefined,
      {
        ownedMobility: {
          getOrderForRead: vi.fn(async (id: string) => orders.get(id) ?? null),
          listOrdersForRead: vi.fn(async () => [...orders.values()]),
        } as never,
        otp,
      },
    );
    const run = async (
      name: Parameters<VoiceDomainToolPorts["executeToolCall"]>[0]["name"],
      args: Record<string, unknown>,
      execRef = "exec-auth-1",
    ) => {
      const authorizedOrderIds = await authSvc.listAuthorizedOrderIds(
        sessionId,
        "scope-taxi-1",
      );
      return ports.executeToolCall({ name, args } as never, {
        claims: makeClaims(sessionId),
        trustedContext: makeTrusted(sessionId, execRef),
        authorizedOrderIds,
        verifiedCallScope: {
          lineBindingId: "line-1",
          resourceScope: {
            brandId: "brand-1",
            runtimeMapping: {
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
            },
          },
        },
        signal: new AbortController().signal,
      });
    };

    return { ports, authSvc, run, otp: { providers, request, verify } };
  };

  return {
    repository,
    grants,
    createIdentityGrant,
    makePorts,
  };
}

describe("VCS-AUTH-001 voice identity, proxy grant & callback contacts via VoiceDomainToolPorts", () => {
  it("completes verification to issue scoped booking_access grant while rejecting wrong OTP and cross-principal order access (VA-S01, VA-S02, VA-S05)", async () => {
    let now = Date.parse("2026-12-08T05:00:00.000Z");
    const aliceOrder = makeOrder("ORD-ALICE-1", "0912345678");
    const bobOrder = makeOrder("ORD-BOB-99", "0999000111");
    const h = makeAuthRepositoryStub("vs-1", "ORD-SESSION-OWNED", {
      orders: [aliceOrder, bobOrder],
    });
    const { run } = h.makePorts("246810");

    const begin = await run("begin_identity_verification", {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "0912345678" },
    });
    expect(begin.outcome).toBe("ok");
    const challengeRef = String(begin.data.challenge_ref);

    // Wrong code fails without issuing a grant.
    const wrong = await run("complete_identity_verification", {
      challenge_ref: challengeRef,
      code: "000000",
    });
    expect(wrong.outcome).toBe("rejected");
    expect(wrong.error_code).toBe("IDENTITY_REQUIRED");
    expect(h.createIdentityGrant).not.toHaveBeenCalled();

    // Correct code issues scoped grant covering ORD-ALICE-1 only (never Bob's order).
    const ok = await run("complete_identity_verification", {
      challenge_ref: challengeRef,
      code: "246810",
    });
    expect(ok.outcome).toBe("ok");
    expect(h.createIdentityGrant).toHaveBeenCalledTimes(1);
    expect(h.grants[0]?.allowedResourceRefs).toEqual(["ORD-ALICE-1"]);
    expect(h.grants[0]?.accountVerified).toBe(true);

    // Live VoiceDomainToolPorts get_booking allows Alice's order and rejects Bob's order.
    const getAlice = await run("get_booking", { booking_ref: "ORD-ALICE-1" });
    expect(getAlice.outcome).toBe("ok");
    const getBob = await run("get_booking", { booking_ref: "ORD-BOB-99" });
    expect(getBob.outcome).toBe("rejected");
    expect(getBob.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    // Authoritative VoiceBookingAuthorizationService enforcement (session, grant, cross-principal, expiry).
    const pureAuthSvc = new VoiceBookingAuthorizationService(
      makeAuthRepositoryStub("vs-1", "ORD-SESSION-OWNED").repository,
    );
    const issuedGrant: VoiceIdentityGrant = {
      grantRef: String(ok.data.grant_ref),
      voiceSessionId: "vs-1",
      principalId: "pax-alice",
      actorKind: "passenger",
      allowedScopes: ["booking_access"],
      boundBookingRefs: ["ORD-ALICE-1"],
      verifiedMethod: "sms_otp",
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 300_000).toISOString(),
      revokedAt: null,
    };
    await expect(
      pureAuthSvc.assertAuthorizedOrderAccess(
        "vs-1",
        "scope-taxi-1",
        "ORD-SESSION-OWNED",
        null,
        now,
      ),
    ).resolves.toEqual({ orderId: "ORD-SESSION-OWNED", grantedBy: "session" });
    await expect(
      pureAuthSvc.assertAuthorizedOrderAccess(
        "vs-1",
        "scope-taxi-1",
        "ORD-ALICE-1",
        issuedGrant,
        now,
      ),
    ).resolves.toEqual({
      orderId: "ORD-ALICE-1",
      grantedBy: "identity_grant",
    });
    await expect(
      pureAuthSvc.assertAuthorizedOrderAccess(
        "vs-1",
        "scope-taxi-1",
        "ORD-BOB-99",
        issuedGrant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });

    // Expired grant fails closed.
    now += 301_000;
    await expect(
      pureAuthSvc.assertAuthorizedOrderAccess(
        "vs-1",
        "scope-taxi-1",
        "ORD-ALICE-1",
        issuedGrant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_GRANT_EXPIRED" });
  });

  it("prevents callback_contact or caller_ani from escalating to booking/case/refund access (VA-H10, VA-C11)", async () => {
    const contactSvc = new VoiceContactService();
    await contactSvc.initializeContacts({
      voiceSessionId: "vs-landline",
      callerPhone: "0223456789",
      bookerName: "王先生",
      isSelfBooking: false,
      passengerName: "王奶奶",
      passengerPhone: "0988777666",
      consentRef: "consent-1",
    });
    const uiCandidates =
      contactSvc.listCallbackContactCandidates("vs-landline");
    expect(uiCandidates.find((c) => c.source === "caller_ani")).toMatchObject({
      callbackOnly: true,
      identityVerified: false,
    });

    const histOrder = makeOrder("ORD-HIST-1", "0223456789");
    const h = makeAuthRepositoryStub("vs-landline", null, {
      orders: [histOrder],
    });
    const { authSvc, run } = h.makePorts("112233");

    // sms_otp succeeds for callback_contact against a genuinely SMS-capable
    // mobile claimed_contact (the caller's own ANI "0223456789" above is a
    // landline and is covered by the dedicated landline rejection test
    // below), masks destination, and stays strictly callback-only.
    // callback_otp/voice_otp/agent_assisted have no connected delivery channel and are
    // covered separately below (VOICE-AUTH-CHANNEL-PARITY-20261220).
    const cbBegin = await run("begin_identity_verification", {
      purpose: "callback_contact",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "0955000111" },
    });
    expect(cbBegin.outcome).toBe("ok");
    expect(cbBegin.data.masked_destination).toBe("0955***111");

    const cbComplete = await run("complete_identity_verification", {
      challenge_ref: String(cbBegin.data.challenge_ref),
      code: "112233",
    });
    expect(cbComplete.outcome).toBe("ok");
    expect(cbComplete.data.account_verified).toBe(false);
    expect(cbComplete.data.actor_role).toBe("callback_recipient");
    const cbContactRef = String(cbComplete.data.contact_ref);
    expect(h.grants[0]?.allowedResourceRefs).toEqual([]);

    // Callback-only grant cannot access historical bookings via VoiceDomainToolPorts.
    const getHist = await run("get_booking", { booking_ref: "ORD-HIST-1" });
    expect(getHist.outcome).toBe("rejected");
    expect(getHist.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    // Authoritative VoiceBookingAuthorizationService denies callback_contact grant scope escalation.
    const now = Date.parse("2026-12-08T05:00:00.000Z");
    const cbGrant: VoiceIdentityGrant = {
      grantRef: String(cbComplete.data.grant_ref),
      voiceSessionId: "vs-landline",
      principalId: "cb-only",
      actorKind: "authorized_proxy",
      allowedScopes: ["callback_contact"],
      boundBookingRefs: [],
      verifiedMethod: "sms_otp",
      issuedAt: "2026-12-08T05:00:00.000Z",
      expiresAt: "2026-12-08T06:00:00.000Z",
      revokedAt: null,
    };
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-landline",
        "scope-taxi-1",
        "ORD-HIST-1",
        cbGrant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SCOPE_DENIED" });
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-landline",
        "scope-taxi-1",
        "ORD-HIST-1",
        null,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });

    // Attempting to escalate a callback-only contact_ref to booking_access is rejected.
    const escalateAni = await run("begin_identity_verification", {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "contact_ref", contact_ref: cbContactRef },
    });
    expect(escalateAni.outcome).toBe("rejected");
    expect(escalateAni.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });

  it("denies cross-principal escalation via unmatched claimed_contact or empty boundBookingRefs (VA-S01, VA-S02, VA-S05)", async () => {
    const now = Date.parse("2026-12-08T05:00:00.000Z");
    const aliceOrder = makeOrder("ORD-ALICE-1", "0912345678");
    const bobOrder = makeOrder("ORD-BOB-99", "0988111222");
    const expiredOrder = makeOrder("ORD-EXPIRED-1", "0912000111");
    const h = makeAuthRepositoryStub("vs-claimed", null, {
      orders: [aliceOrder, bobOrder, expiredOrder],
      initialGrants: [
        {
          grantRef: "grant_expired_contact",
          voiceSessionId: "vs-claimed",
          purpose: "booking_access",
          actorRole: "passenger",
          contactRef: "c_expired_1",
          maskedDestination: "0912***111",
          verifiedMethod: "sms_otp",
          accountVerified: true,
          allowedResourceRefs: ["ORD-EXPIRED-1"],
          expiresAt: "2026-12-08T04:59:59.000Z",
          revokedAt: null,
        },
      ],
    });
    const { authSvc, run } = h.makePorts("778899");

    // 1. Unmatched claimed_contact phone yields empty allowedResourceRefs and fails closed on booking access.
    for (const purpose of [
      "booking_access",
      "case_access",
      "refund_access",
    ] as const) {
      const beginUnmatched = await run("begin_identity_verification", {
        purpose,
        method: "sms_otp",
        target: { kind: "claimed_contact", phone: "0999888777" },
      });
      expect(beginUnmatched.outcome).toBe("ok");
      const completeUnmatched = await run("complete_identity_verification", {
        challenge_ref: String(beginUnmatched.data.challenge_ref),
        code: "778899",
      });
      expect(completeUnmatched.outcome).toBe("ok");
      expect(h.grants[0]?.allowedResourceRefs).toEqual([]);
      const getDenied = await run("get_booking", {
        booking_ref: "ORD-ALICE-1",
      });
      expect(getDenied.outcome).toBe("rejected");
      expect(getDenied.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    }

    // 2. Defense-in-depth: an empty boundBookingRefs non-callback grant fails closed in VoiceBookingAuthorizationService.
    const emptyBoundGrant: VoiceIdentityGrant = {
      grantRef: "grant_empty_refs",
      voiceSessionId: "vs-claimed",
      principalId: "claimed:0999***777",
      actorKind: "authorized_proxy",
      allowedScopes: ["booking_access", "case_access", "refund_access"],
      boundBookingRefs: [],
      verifiedMethod: "sms_otp",
      issuedAt: "2026-12-08T05:00:00.000Z",
      expiresAt: "2026-12-08T05:05:00.000Z",
      revokedAt: null,
    };
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-claimed",
        "scope-taxi-1",
        "ORD-ALICE-1",
        emptyBoundGrant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });

    // 3. Unmatched claimed_contact for callback_contact via sms_otp (a genuinely
    // SMS-capable mobile number; landline rejection is covered separately
    // below) stays strictly callback-only.
    const cbClaimedBegin = await run("begin_identity_verification", {
      purpose: "callback_contact",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "0955000111" },
    });
    expect(cbClaimedBegin.outcome).toBe("ok");
    const cbClaimedComplete = await run("complete_identity_verification", {
      challenge_ref: String(cbClaimedBegin.data.challenge_ref),
      code: "778899",
    });
    expect(cbClaimedComplete.outcome).toBe("ok");
    expect(cbClaimedComplete.data.account_verified).toBe(false);
    expect(cbClaimedComplete.data.actor_role).toBe("callback_recipient");
    expect(h.grants[0]?.allowedResourceRefs).toEqual([]);

    // 4. Matched claimed_contact (E.164 +886 normalized) mints strictly scoped grant for Alice only.
    const matchedBegin = await run("begin_identity_verification", {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "+886912345678" },
    });
    expect(matchedBegin.outcome).toBe("ok");
    const matchedComplete = await run("complete_identity_verification", {
      challenge_ref: String(matchedBegin.data.challenge_ref),
      code: "778899",
    });
    expect(matchedComplete.outcome).toBe("ok");
    expect(h.grants[0]?.allowedResourceRefs).toEqual(["ORD-ALICE-1"]);

    const matchedGrant: VoiceIdentityGrant = {
      grantRef: String(matchedComplete.data.grant_ref),
      voiceSessionId: "vs-claimed",
      principalId: "pax-alice",
      actorKind: "passenger",
      allowedScopes: ["booking_access"],
      boundBookingRefs: ["ORD-ALICE-1"],
      verifiedMethod: "sms_otp",
      issuedAt: "2026-12-08T05:00:00.000Z",
      expiresAt: "2026-12-08T05:05:00.000Z",
      revokedAt: null,
    };
    const pureAuthSvc = new VoiceBookingAuthorizationService(
      makeAuthRepositoryStub("vs-claimed", null).repository,
    );
    await expect(
      pureAuthSvc.assertAuthorizedOrderAccess(
        "vs-claimed",
        "scope-taxi-1",
        "ORD-ALICE-1",
        matchedGrant,
        now,
      ),
    ).resolves.toEqual({
      orderId: "ORD-ALICE-1",
      grantedBy: "identity_grant",
    });
    await expect(
      pureAuthSvc.assertAuthorizedOrderAccess(
        "vs-claimed",
        "scope-taxi-1",
        "ORD-BOB-99",
        matchedGrant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });

    // 5. Revoked grant, cross-session grant, and expired contact_ref all fail closed.
    const revokedGrant: VoiceIdentityGrant = {
      ...matchedGrant,
      revokedAt: "2026-12-08T05:01:00.000Z",
    };
    await expect(
      pureAuthSvc.assertAuthorizedOrderAccess(
        "vs-claimed",
        "scope-taxi-1",
        "ORD-ALICE-1",
        revokedGrant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_GRANT_REVOKED" });

    const otherSessionAuthSvc = new VoiceBookingAuthorizationService(
      makeAuthRepositoryStub("vs-other", null).repository,
    );
    await expect(
      otherSessionAuthSvc.assertAuthorizedOrderAccess(
        "vs-other",
        "scope-taxi-1",
        "ORD-ALICE-1",
        matchedGrant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });

    const expiredContact = await run("begin_identity_verification", {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "contact_ref", contact_ref: "c_expired_1" },
    });
    expect(expiredContact.outcome).toBe("rejected");
    expect(expiredContact.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });

  it("reports unsupported or unavailable verification methods honestly instead of silently sending SMS (VOICE-AUTH-CHANNEL-PARITY-20261220)", async () => {
    const h = makeAuthRepositoryStub("vs-channel-gating", null, {
      orders: [makeOrder("ORD-GATING-1", "0912000999")],
    });
    const { run, otp } = h.makePorts("246810");

    // voice_otp, callback_otp and agent_assisted have no connected delivery
    // channel: the request must be refused up front, not silently routed to
    // the real SMS adapter while the response still claims the requested method.
    for (const method of [
      "voice_otp",
      "callback_otp",
      "agent_assisted",
    ] as const) {
      const begin = await run("begin_identity_verification", {
        purpose: "booking_access",
        method,
        target: { kind: "claimed_contact", phone: "0912000999" },
      });
      expect(begin.outcome).toBe("unavailable");
      expect(begin.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect(begin.data.available_methods).toEqual(["sms_otp"]);
      expect(begin.suggested_next_actions).toEqual([
        "begin_identity_verification",
        "request_handoff",
      ]);
    }
    // None of the unsupported methods above may ever reach the real SMS
    // adapter: the gate runs before otp.request is called at all.
    expect(otp.request).not.toHaveBeenCalled();

    // sms_otp itself must also fail honestly (not fabricate a challenge) once
    // the only connected provider is reported unavailable.
    const { run: runNoSms, otp: otpNoSms } = h.makePorts("246810", false);
    const smsDown = await runNoSms("begin_identity_verification", {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "0912000999" },
    });
    expect(smsDown.outcome).toBe("unavailable");
    expect(smsDown.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(smsDown.data.available_methods).toEqual([]);
    expect(smsDown.suggested_next_actions).toEqual(["request_handoff"]);
    expect(otpNoSms.request).not.toHaveBeenCalled();
  });

  it("rejects a landline/non-mobile destination for sms_otp honestly, with actionable alternatives and no persisted grant (VOICE-AUTH-CHANNEL-PARITY-20261220 F3)", async () => {
    const h = makeAuthRepositoryStub("vs-channel-landline", null, {
      orders: [makeOrder("ORD-LANDLINE-1", "0223456789")],
    });
    const { run, otp } = h.makePorts("246810");

    const begin = await run("begin_identity_verification", {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "0223456789" },
    });
    expect(begin.outcome).toBe("unavailable");
    expect(begin.error_code).toBe("CAPABILITY_UNAVAILABLE");
    // SMS itself is connected (unlike the sms_unavailable case above); only
    // this specific landline destination is undeliverable, so the model may
    // retry with another number before offering a handoff.
    expect(begin.data.available_methods).toEqual(["sms_otp"]);
    expect(begin.suggested_next_actions).toEqual([
      "begin_identity_verification",
      "request_handoff",
    ]);
    // The real canonicalOtpTarget rejection happens before any challenge is
    // minted or stored, and before otp.verify is ever reachable.
    expect(h.createIdentityGrant).not.toHaveBeenCalled();
    expect(otp.verify).not.toHaveBeenCalled();

    // The same landline, submitted in its +886 international format, must be
    // rejected identically rather than slipping past canonicalOtpTarget's
    // Taiwan-mobile-shape check only to fail later against the real SMS
    // adapter with a generic, no-next-step error.
    const beginIntl = await run("begin_identity_verification", {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "+886223456789" },
    });
    expect(beginIntl.outcome).toBe("unavailable");
    expect(beginIntl.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(beginIntl.data.available_methods).toEqual(["sms_otp"]);
    expect(beginIntl.suggested_next_actions).toEqual([
      "begin_identity_verification",
      "request_handoff",
    ]);
    expect(h.createIdentityGrant).not.toHaveBeenCalled();
    expect(otp.verify).not.toHaveBeenCalled();

    // A genuinely SMS-capable mobile number on the same session still
    // succeeds immediately afterward.
    const retry = await run("begin_identity_verification", {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "0912000999" },
    });
    expect(retry.outcome).toBe("ok");
  });

  it("follows current SMS availability for the next-step suggestion on an identity-gated list_bookings call instead of always pointing at a tool that would immediately fail (VOICE-AUTH-CHANNEL-PARITY-20261220 C10-1)", async () => {
    const h = makeAuthRepositoryStub("vs-list-gating", null, {
      orders: [makeOrder("ORD-LIST-GATING-1", "0912000333")],
    });

    // SMS connected: the model may still retry verification itself.
    const { run: runOnline } = h.makePorts("246810", true);
    const online = await runOnline("list_bookings", {});
    expect(online.outcome).toBe("needs_identity");
    expect(online.data.available_methods).toEqual(["sms_otp"]);
    expect(online.suggested_next_actions).toEqual([
      "begin_identity_verification",
      "request_handoff",
    ]);

    // SMS disconnected entirely: suggesting begin_identity_verification would
    // only send the model into a guaranteed CAPABILITY_UNAVAILABLE retry.
    const { run: runOffline } = h.makePorts("246810", false);
    const offline = await runOffline("list_bookings", {});
    expect(offline.outcome).toBe("needs_identity");
    expect(offline.data.available_methods).toEqual([]);
    expect(offline.suggested_next_actions).toEqual(["request_handoff"]);
  });

  it("rejects a complete_identity_verification whose challenge carries a legacy method label with no connected delivery channel, while a legacy-event-shaped sms_otp challenge still completes once (VOICE-AUTH-CHANNEL-PARITY-20261220 C10-2)", async () => {
    process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "v1";
    process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY =
      Buffer.alloc(32, 7).toString("base64");
    try {
      const sid = "vs-legacy-method";
      const h = makeAuthRepositoryStub(sid, null, {
        orders: [makeOrder("ORD-LEGACY-1", "0912000222")],
      });
      const events: Array<{
        eventType: string;
        operationRef: string;
        voiceSessionId: string;
        publicProjection: Record<string, unknown>;
      }> = [];
      Object.assign(h.repository, {
        appendApplicationEvent: vi.fn(async (input: (typeof events)[number]) => {
          events.push(input);
          return input;
        }),
        listApplicationEvents: vi.fn(async (requestedSid: string) =>
          events
            .filter((ev) => ev.voiceSessionId === requestedSid)
            .map((ev, index) => ({ ...ev, eventSequence: index + 1 })),
        ),
      });
      const { run, otp } = h.makePorts("997755");

      const encryptionKey = resolveDialogueSnapshotEncryptionKey()!;
      const legacyChallengeRef = "chal_legacy_voice_otp";
      const legacyRecord = {
        challengeRef: legacyChallengeRef,
        voiceSessionId: sid,
        purpose: "booking_access" as const,
        // A pre-upgrade session could still hold an unexpired challenge
        // labeled with a method that was never actually connected (it was
        // silently routed through SMS under the hood before this fix).
        method: "voice_otp" as const,
        otpChallenge: "legacy-otp-challenge-value".padEnd(43, "0"),
        destination: "+886912000222",
        maskedDestination: "0912***222",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        resourceRefs: [],
      };
      const sealed = encryptDialogueSnapshotContent(
        legacyRecord,
        encryptionKey,
        `${sid}:${legacyChallengeRef}`,
      );
      events.push({
        eventType: "identity_verification_challenge_issued",
        operationRef: legacyChallengeRef,
        voiceSessionId: sid,
        publicProjection: {
          challenge_ref: legacyChallengeRef,
          purpose: "booking_access",
          method: "voice_otp",
          masked_destination: legacyRecord.maskedDestination,
          expires_at: legacyRecord.expiresAt,
          sealed_payload: {
            keyVersion: sealed.keyVersion,
            nonce: sealed.nonce.toString("base64"),
            ciphertext: sealed.ciphertext.toString("base64"),
            authTag: sealed.authTag.toString("base64"),
          },
        },
      });

      const staleAttempt = await run("complete_identity_verification", {
        challenge_ref: legacyChallengeRef,
        code: "000000",
      });
      expect(staleAttempt.outcome).toBe("rejected");
      expect(staleAttempt.error_code).toBe("IDENTITY_REQUIRED");
      expect(h.createIdentityGrant).not.toHaveBeenCalled();
      expect(otp.verify).not.toHaveBeenCalled();

      // A current, sms_otp-labeled challenge persisted in the same
      // legacy-event-shaped format still completes exactly once.
      const begin = await run("begin_identity_verification", {
        purpose: "booking_access",
        method: "sms_otp",
        target: { kind: "claimed_contact", phone: "0912000222" },
      });
      expect(begin.outcome).toBe("ok");
      const complete = await run("complete_identity_verification", {
        challenge_ref: String(begin.data.challenge_ref),
        code: "997755",
      });
      expect(complete.outcome).toBe("ok");
      expect(h.grants[0]?.verifiedMethod).toBe("sms_otp");

      // The just-completed challenge_ref cannot be replayed (proves this
      // example completes exactly once, not merely that the already-stale
      // legacy ref stays rejected).
      const replay = await run("complete_identity_verification", {
        challenge_ref: String(begin.data.challenge_ref),
        code: "997755",
      });
      expect(replay.outcome).toBe("rejected");
      expect(h.createIdentityGrant).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION;
      delete process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
    }
  });
});
