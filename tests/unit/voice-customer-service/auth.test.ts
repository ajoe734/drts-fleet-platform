import type { VoiceIdentityGrant } from "@drts/contracts";
import { describe, expect, it } from "vitest";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import type {
  VoiceBookingRepository,
  VoiceCommandReceiptRecord,
  VoiceIntentRecord,
  VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import {
  createVoiceIdentityToolPort,
  isTaiwanLandlinePhone,
  maskPhoneNumber,
  type VoiceIdentityContactBinding,
  type VoiceOtpChallengeDriver,
} from "../../../apps/api/src/modules/voice-booking/voice-identity-tool-ports";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";

function makeCtx(voiceSessionId: string): VoiceVerifiedExecutionContext {
  return {
    trusted: {
      voiceSessionId,
      resourceScopeId: "scope-taxi-1",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-1",
      providerCallId: "pcall-1",
      executionRef: "exec-auth-1",
      sourceUtteranceRefs: [],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    },
    conversationMode: "active",
    grant: null,
    activeTaskRef: null,
  };
}

function makeMemoryDriver(expectedCode = "654321"): VoiceOtpChallengeDriver {
  const issued = new Map<string, string>();
  let seq = 0;
  return {
    async issueChallenge(input) {
      const challengeRef = `chal_${++seq}`;
      issued.set(challengeRef, `${input.voiceSessionId}:${expectedCode}`);
      return { challengeRef };
    },
    async verifyChallenge(input) {
      const match = issued.get(input.challengeRef);
      if (match === `${input.voiceSessionId}:${input.code}`) {
        return { verified: true, verifiedAt: new Date().toISOString() };
      }
      return { verified: false, reason: "invalid_code" };
    },
  };
}

function makeAuthRepositoryStub(
  sessionId: string,
  ownedOrderId: string | null,
): VoiceBookingRepository {
  const session: Partial<VoiceSessionRecord> = {
    voiceSessionId: sessionId,
    callId: `call_${sessionId}`,
    resourceScopeId: "scope-taxi-1",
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
  return {
    findSessionById: async (id: string) =>
      id === sessionId ? (session as VoiceSessionRecord) : null,
    findResourceScopeById: async () => ({
      resourceScopeId: "scope-taxi-1",
      brandId: "brand-1",
    }),
    listSessionIntents: async () => intents as VoiceIntentRecord[],
    findReceiptByActionKey: async () =>
      receipt as VoiceCommandReceiptRecord | null,
  } as unknown as VoiceBookingRepository;
}

describe("VCS-AUTH-001 voice identity, proxy grant, landline SMS guard & callback contacts", () => {
  it("completes verification to issue scoped booking_access grant while rejecting cross-principal order access (VA-S01, VA-S02, VA-S05)", async () => {
    let now = Date.parse("2026-12-08T05:00:00.000Z");
    const contacts: VoiceIdentityContactBinding[] = [
      {
        contactRef: "c_verified_1",
        phone: "0912345678",
        source: "verified_account",
        principalId: "pax-alice",
        actorKind: "passenger",
        boundBookingRefs: ["ORD-ALICE-1"],
        callbackOnly: false,
        identityVerified: false,
        expiresAt: "2026-12-08T06:00:00.000Z",
      },
    ];
    const port = createVoiceIdentityToolPort({
      challengeDriver: makeMemoryDriver("246810"),
      listSessionContacts: () => contacts,
      now: () => now,
      grantTtlMs: 300_000,
    });
    const ctx = makeCtx("vs-1");

    const begin = await port.beginVerification(
      {
        purpose: "booking_access",
        method: "sms_otp",
        target: { kind: "contact_ref", contact_ref: "c_verified_1" },
      },
      ctx,
    );
    expect(begin.outcome).toBe("ok");
    const challengeRef = String(begin.data.challenge_ref);

    // Wrong code fails and decrements remaining attempts without granting access.
    const wrong = await port.completeVerification(
      { challenge_ref: challengeRef, code: "000000" },
      ctx,
    );
    expect(wrong.outcome).toBe("rejected");
    expect(wrong.error_code).toBe("IDENTITY_REQUIRED");
    expect(await port.resolveActiveGrant("vs-1")).toBeNull();

    // Correct code issues scoped grant covering ORD-ALICE-1 only.
    const ok = await port.completeVerification(
      { challenge_ref: challengeRef, code: "246810" },
      ctx,
    );
    expect(ok.outcome).toBe("ok");
    const grant = ok.data.grant as VoiceIdentityGrant;
    expect(
      port.assertGrantScope(grant, "booking_access", "ORD-ALICE-1"),
    ).toEqual(grant);
    expect(() =>
      port.assertGrantScope(grant, "booking_access", "ORD-BOB-99"),
    ).toThrowError(ApiRequestError);

    const authSvc = new VoiceBookingAuthorizationService(
      makeAuthRepositoryStub("vs-1", "ORD-SESSION-OWNED"),
    );
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-1",
        "scope-taxi-1",
        "ORD-SESSION-OWNED",
        null,
        now,
      ),
    ).resolves.toEqual({ orderId: "ORD-SESSION-OWNED", grantedBy: "session" });
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-1",
        "scope-taxi-1",
        "ORD-ALICE-1",
        grant,
        now,
      ),
    ).resolves.toEqual({
      orderId: "ORD-ALICE-1",
      grantedBy: "identity_grant",
    });
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-1",
        "scope-taxi-1",
        "ORD-BOB-99",
        grant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });

    // Expired grant fails closed.
    now += 301_000;
    expect(await port.resolveActiveGrant("vs-1")).toBeNull();
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-1",
        "scope-taxi-1",
        "ORD-ALICE-1",
        grant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_GRANT_EXPIRED" });
  });

  it("prevents callback_contact or caller_ani from escalating to booking/case/refund access and blocks sms_otp on landlines (VA-H10, VA-C11)", async () => {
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

    const bindings: VoiceIdentityContactBinding[] = uiCandidates.map((c) => ({
      contactRef: c.contactRef,
      phone: c.source === "caller_ani" ? "0223456789" : "0988777666",
      source: c.source,
      principalId: "pax-proxy",
      actorKind: "booker",
      boundBookingRefs: ["ORD-HIST-1"],
      callbackOnly: c.callbackOnly,
      identityVerified: c.identityVerified,
      expiresAt: c.expiresAt,
    }));
    const port = createVoiceIdentityToolPort({
      challengeDriver: makeMemoryDriver("112233"),
      listSessionContacts: () => bindings,
    });
    const ctx = makeCtx("vs-landline");

    expect(isTaiwanLandlinePhone("0223456789")).toBe(true);
    expect(isTaiwanLandlinePhone("+886223456789")).toBe(true);
    expect(isTaiwanLandlinePhone("0912345678")).toBe(false);
    expect(maskPhoneNumber("0223456789")).toBe("0223***789");

    // Landline must reject sms_otp (never fabricate SMS delivery).
    const smsLandline = await port.beginVerification(
      {
        purpose: "callback_contact",
        method: "sms_otp",
        target: { kind: "contact_ref", contact_ref: "ani_vs-landline" },
      },
      ctx,
    );
    expect(smsLandline.outcome).toBe("rejected");
    expect(smsLandline.error_code).toBe("CAPABILITY_UNAVAILABLE");

    // callback_otp succeeds for callback_contact, but stays strictly callback-only.
    const cbBegin = await port.beginVerification(
      {
        purpose: "callback_contact",
        method: "callback_otp",
        target: { kind: "contact_ref", contact_ref: "ani_vs-landline" },
      },
      ctx,
    );
    expect(cbBegin.outcome).toBe("ok");
    const cbComplete = await port.completeVerification(
      { challenge_ref: String(cbBegin.data.challenge_ref), code: "112233" },
      ctx,
    );
    expect(cbComplete.outcome).toBe("ok");
    expect(cbComplete.data.callback_only).toBe(true);

    const cbGrant = cbComplete.data.grant as VoiceIdentityGrant;
    expect(cbGrant.allowedScopes).toEqual(["callback_contact"]);
    expect(() => port.assertGrantScope(cbGrant, "booking_access")).toThrowError(
      ApiRequestError,
    );
    expect(() => port.assertGrantScope(cbGrant, "case_access")).toThrowError(
      ApiRequestError,
    );
    expect(() => port.assertGrantScope(cbGrant, "refund_access")).toThrowError(
      ApiRequestError,
    );

    const authSvc = new VoiceBookingAuthorizationService(
      makeAuthRepositoryStub("vs-landline", null),
    );
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-landline",
        "scope-taxi-1",
        "ORD-HIST-1",
        cbGrant,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SCOPE_DENIED" });
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-landline",
        "scope-taxi-1",
        "ORD-HIST-1",
        null,
      ),
    ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });

    // Attempting to verify a callback-only contact_ref for non-callback scope must be rejected.
    const escalateAni = await port.beginVerification(
      {
        purpose: "booking_access",
        method: "callback_otp",
        target: { kind: "contact_ref", contact_ref: "ani_vs-landline" },
      },
      ctx,
    );
    expect(escalateAni.outcome).toBe("rejected");
    expect(escalateAni.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });

  it("denies cross-principal escalation via unmatched claimed_contact or empty boundBookingRefs (VA-S01, VA-S02, VA-S05)", async () => {
    const now = Date.parse("2026-12-08T05:00:00.000Z");
    const contacts: VoiceIdentityContactBinding[] = [
      {
        contactRef: "c_alice_1",
        phone: "0912345678",
        source: "verified_account",
        principalId: "pax-alice",
        actorKind: "passenger",
        boundBookingRefs: ["ORD-ALICE-1"],
        callbackOnly: false,
        identityVerified: false,
        expiresAt: "2026-12-08T06:00:00.000Z",
      },
      {
        contactRef: "c_expired_1",
        phone: "0912000111",
        source: "verified_account",
        principalId: "pax-expired",
        actorKind: "passenger",
        boundBookingRefs: ["ORD-EXPIRED-1"],
        callbackOnly: false,
        identityVerified: false,
        expiresAt: "2026-12-08T04:59:59.000Z",
      },
    ];
    const port = createVoiceIdentityToolPort({
      challengeDriver: makeMemoryDriver("778899"),
      listSessionContacts: () => contacts,
      now: () => now,
      grantTtlMs: 300_000,
    });
    const ctx = makeCtx("vs-claimed");
    const authSvc = new VoiceBookingAuthorizationService(
      makeAuthRepositoryStub("vs-claimed", null),
    );

    // 1. Unmatched claimed_contact phone must NEVER mint booking/case/refund access grants.
    for (const purpose of [
      "booking_access",
      "case_access",
      "refund_access",
    ] as const) {
      const beginUnmatched = await port.beginVerification(
        {
          purpose,
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "0999888777" },
        },
        ctx,
      );
      expect(beginUnmatched.outcome).toBe("ok");
      const completeUnmatched = await port.completeVerification(
        {
          challenge_ref: String(beginUnmatched.data.challenge_ref),
          code: "778899",
        },
        ctx,
      );
      expect(completeUnmatched.outcome).toBe("rejected");
      expect(completeUnmatched.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      expect(completeUnmatched.data.grant_issued).toBe(false);
      expect(await port.resolveActiveGrant("vs-claimed")).toBeNull();
    }

    // 2. Defense-in-depth: an empty boundBookingRefs non-callback grant fails closed (deny-all).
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
    expect(() =>
      port.assertGrantScope(emptyBoundGrant, "booking_access", "ORD-ALICE-1"),
    ).toThrowError(
      expect.objectContaining({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" }),
    );
    expect(() =>
      port.assertGrantScope(emptyBoundGrant, "booking_access"),
    ).toThrowError(
      expect.objectContaining({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" }),
    );
    expect(() =>
      port.assertGrantScope(emptyBoundGrant, "case_access", "CASE-ALICE-1"),
    ).toThrowError(
      expect.objectContaining({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" }),
    );
    expect(() =>
      port.assertGrantScope(emptyBoundGrant, "refund_access", "ORD-ALICE-1"),
    ).toThrowError(
      expect.objectContaining({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" }),
    );
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-claimed",
        "scope-taxi-1",
        "ORD-ALICE-1",
        emptyBoundGrant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });

    // 3. Unmatched claimed_contact for callback_contact succeeds strictly as callback-only.
    const cbLandlineSms = await port.beginVerification(
      {
        purpose: "callback_contact",
        method: "sms_otp",
        target: { kind: "claimed_contact", phone: "0223456789" },
      },
      ctx,
    );
    expect(cbLandlineSms.outcome).toBe("rejected");
    expect(cbLandlineSms.error_code).toBe("CAPABILITY_UNAVAILABLE");

    const cbClaimedBegin = await port.beginVerification(
      {
        purpose: "callback_contact",
        method: "voice_otp",
        target: { kind: "claimed_contact", phone: "0223456789" },
      },
      ctx,
    );
    expect(cbClaimedBegin.outcome).toBe("ok");
    const cbClaimedComplete = await port.completeVerification(
      {
        challenge_ref: String(cbClaimedBegin.data.challenge_ref),
        code: "778899",
      },
      ctx,
    );
    expect(cbClaimedComplete.outcome).toBe("ok");
    expect(cbClaimedComplete.data.callback_only).toBe(true);
    const cbClaimedGrant = cbClaimedComplete.data.grant as VoiceIdentityGrant;
    expect(port.assertGrantScope(cbClaimedGrant, "callback_contact")).toEqual(
      cbClaimedGrant,
    );
    expect(() =>
      port.assertGrantScope(cbClaimedGrant, "callback_contact", "ORD-ALICE-1"),
    ).toThrowError(
      expect.objectContaining({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" }),
    );
    expect(() =>
      port.assertGrantScope(cbClaimedGrant, "booking_access", "ORD-ALICE-1"),
    ).toThrowError(
      expect.objectContaining({
        code: "VOICE_SCOPE_DENIED",
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "VOICE_SCOPE_DENIED",
            message:
              "Callback-only identity grant cannot access bookings, cases, or refunds.",
          }),
        }),
      }),
    );

    // 4. Matched claimed_contact (E.164 +886 normalized) mints strictly scoped grant.
    const matchedBegin = await port.beginVerification(
      {
        purpose: "booking_access",
        method: "sms_otp",
        target: { kind: "claimed_contact", phone: "+886912345678" },
      },
      ctx,
    );
    expect(matchedBegin.outcome).toBe("ok");
    const matchedComplete = await port.completeVerification(
      {
        challenge_ref: String(matchedBegin.data.challenge_ref),
        code: "778899",
      },
      ctx,
    );
    expect(matchedComplete.outcome).toBe("ok");
    const matchedGrant = matchedComplete.data.grant as VoiceIdentityGrant;
    expect(matchedGrant.boundBookingRefs).toEqual(["ORD-ALICE-1"]);
    await expect(
      authSvc.assertAuthorizedOrderAccess(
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
      authSvc.assertAuthorizedOrderAccess(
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
    expect(() =>
      port.assertGrantScope(revokedGrant, "booking_access", "ORD-ALICE-1"),
    ).toThrowError(expect.objectContaining({ code: "VOICE_GRANT_REVOKED" }));
    await expect(
      authSvc.assertAuthorizedOrderAccess(
        "vs-claimed",
        "scope-taxi-1",
        "ORD-ALICE-1",
        revokedGrant,
        now,
      ),
    ).rejects.toMatchObject({ code: "VOICE_GRANT_REVOKED" });

    const otherSessionAuthSvc = new VoiceBookingAuthorizationService(
      makeAuthRepositoryStub("vs-other", null),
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

    const expiredContact = await port.beginVerification(
      {
        purpose: "booking_access",
        method: "sms_otp",
        target: { kind: "contact_ref", contact_ref: "c_expired_1" },
      },
      ctx,
    );
    expect(expiredContact.outcome).toBe("rejected");
    expect(expiredContact.error_code).toBe("GRANT_EXPIRED");
  });
});
