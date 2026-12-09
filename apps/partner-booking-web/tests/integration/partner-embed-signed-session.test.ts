import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BookingRecord,
  OwnedOrderRecord,
  PartnerChannelEntryRecord,
  PartnerEligibilityVerificationRecord,
} from "@drts/contracts";
import {
  isEmbedDemoHandoffEnvironment,
  resolveEmbedHandoffAuthorization,
  submitEmbeddedAirportBooking,
} from "@/lib/embed-airport-booking";
import { PartnerAuthorityError } from "@/lib/api-client";

// PARTNER-EMBED-SIGNED-SESSION-REQUIRED-20261209: before this fix, the embed
// page derived `embedSessionReady` from `Boolean(partnerUserRef)` alone and
// `submitEmbeddedAirportBooking` forwarded that raw query value straight to
// `createPartnerIngressHandoff` with no credential. Any caller who could set
// the `partnerUserRef` query parameter -- there was no signature or
// credential binding it to the issuing bank -- could stand up a session for
// an arbitrary identity. `resolveEmbedHandoffAuthorization` is the real
// decision function the embed page (`app/[tenantSlug]/program/embed/page.tsx`)
// now calls for that gate; `submitEmbeddedAirportBooking` is the same shared
// booking function the page's server action calls.

const activeEntry = {
  partnerId: "partner-001",
  partnerCode: "acme",
  partnerType: "bank",
  programId: "program-001",
  programCode: "WORLD_ELITE",
  tenantId: "tenant-001",
  bankCode: "ACME",
  entrySlug: "acme",
  displayName: "ACME Elite Demo",
  businessDispatchSubtype: "credit_card_airport_transfer",
  authMode: "partner_api_key",
  eligibilityMode: "bank_card_inline",
  entryHost: "ride.acme.example",
  entryPath: "/partner",
  themeAccent: "#0047AB",
  brandingMetadata: {
    displayName: "ACME Premier Ride",
    themeAccent: "#0047AB",
    supportEmail: "vip@acme.example",
    supportPhone: "0800-000-001",
  },
  eligibilityContract: null,
  status: "active",
  activeFlag: true,
  revokedAt: null,
  revokedBy: null,
  revokeReason: null,
  createdAt: "2026-05-19T00:00:00.000Z",
  updatedAt: "2026-05-19T00:00:00.000Z",
  auditMetadata: {
    source: "test",
    requestId: "req-001",
    createdBy: "tester",
    updatedBy: "tester",
  },
} as unknown as PartnerChannelEntryRecord;

const handoff = {
  accessToken: "handoff-token",
  tokenType: "Bearer" as const,
  expiresIn: "15m",
  partnerEntrySlug: "acme",
  drtsPassengerId: "passenger-001",
  identity: {
    actorType: "referral_passenger" as const,
    actorId: "passenger-001",
    realm: "partner" as const,
    authMode: "jwt_bearer" as const,
    roleFamilies: ["partner"] as ["partner"],
    roles: ["partner_booking"],
    scopes: ["partner:book"],
    tenantId: "tenant-001",
    partnerId: "partner-001",
    partnerProgramId: "program-001",
    partnerEntrySlug: "acme",
    drtsPassengerId: "passenger-001",
  },
};

const eligibility = {
  eligibilityVerificationId: "elig-001",
  verificationStatus: "eligible",
} as unknown as PartnerEligibilityVerificationRecord;

const confirmation = {
  bookingId: "booking-001",
  orderId: "order-001",
  eligibilityVerificationId: "elig-001",
  orderStatus: "created",
  reservationWindowStart: "2026-07-28T05:30:00.000Z",
} as unknown as BookingRecord;

const receipt = {
  orderId: "order-001",
  orderNo: "ORD-001",
  pickup: { address: "台北市信義區松仁路 100 號" },
  dropoff: { address: "桃園 T2 · 第二航廈 出發接送區" },
  etaSnapshot: { etaMinutes: 12, calculatedAt: "2026-07-28T05:00:00.000Z" },
  status: "created",
} as unknown as OwnedOrderRecord;

const baseSubmission = {
  address: "台北市信義區松仁路 100 號",
  date: "2026-07-28",
  direction: "out" as const,
  flightNo: "",
  luggageCount: 2,
  passengerName: "王小明",
  phone: "0912345678",
  reservationWindowStart: "2026-07-27T21:30:00.000Z",
  reservationWindowEnd: "2026-07-27T23:30:00.000Z",
  terminal: "桃園 T2 · 第二航廈",
  time: "05:30",
  vehicleId: "sedan",
  vehicleName: "尊榮轎車",
};

const originalDrtsEnv = process.env.DRTS_ENV;

function restoreDrtsEnv() {
  if (originalDrtsEnv === undefined) {
    delete process.env.DRTS_ENV;
  } else {
    process.env.DRTS_ENV = originalDrtsEnv;
  }
}

beforeEach(() => {
  delete process.env.DRTS_ENV;
});

afterEach(() => {
  restoreDrtsEnv();
});

describe("resolveEmbedHandoffAuthorization", () => {
  it("rejects a request carrying only partnerUserRef in strict (non dev/test) mode", () => {
    delete process.env.DRTS_ENV;

    const decision = resolveEmbedHandoffAuthorization({
      partnerUserRef: "attacker-supplied-victim-ref",
      partnerApiKey: null,
    });

    expect(decision).toEqual({
      ready: false,
      reason: "signed_session_required",
    });
  });

  it("still rejects a query-only request even when DRTS_ENV is production", () => {
    process.env.DRTS_ENV = "production";

    const decision = resolveEmbedHandoffAuthorization({
      partnerUserRef: "attacker-supplied-victim-ref",
      partnerApiKey: null,
    });

    expect(decision.ready).toBe(false);
  });

  it("accepts a request carrying a bank-issued partnerApiKey regardless of environment", () => {
    delete process.env.DRTS_ENV;

    const decision = resolveEmbedHandoffAuthorization({
      partnerUserRef: "cardholder-001",
      partnerApiKey: "partner-ingress-cred-001",
    });

    expect(decision).toEqual({
      ready: true,
      mode: "signed_session",
      partnerApiKey: "partner-ingress-cred-001",
    });
  });

  it("keeps the query-only dev/demo path usable, and only in an identifiable dev/test environment", () => {
    process.env.DRTS_ENV = "development";
    expect(isEmbedDemoHandoffEnvironment()).toBe(true);

    const decision = resolveEmbedHandoffAuthorization({
      partnerUserRef: "demo-cardholder-001",
      partnerApiKey: null,
    });

    expect(decision).toEqual({
      ready: true,
      mode: "demo_handoff",
      partnerApiKey: null,
    });
  });

  it("rejects when partnerUserRef itself is missing, regardless of credential", () => {
    const decision = resolveEmbedHandoffAuthorization({
      partnerUserRef: null,
      partnerApiKey: "partner-ingress-cred-001",
    });

    expect(decision).toEqual({
      ready: false,
      reason: "partner_user_ref_missing",
    });
  });
});

describe("submitEmbeddedAirportBooking signed-session wiring", () => {
  it("forwards the bank-issued partnerApiKey to the authority's ingress handoff call", async () => {
    const getPartnerRouteContext = vi.fn().mockResolvedValue({
      entry: activeEntry,
    });
    const createPartnerIngressHandoff = vi.fn().mockResolvedValue(handoff);
    const verifyPartnerEligibility = vi.fn().mockResolvedValue(eligibility);
    const createPartnerBooking = vi.fn().mockResolvedValue({
      booking: confirmation,
      order: receipt,
    });

    await submitEmbeddedAirportBooking(
      {
        tenantSlug: "acme",
        partnerUserRef: "cardholder-001",
        partnerApiKey: "partner-ingress-cred-001",
        locale: "zh",
        referenceToken: null,
        cardLast4: null,
        cardholderName: null,
        benefitReference: null,
        flightNo: null,
        existingEligibilityVerificationId: null,
        submission: baseSubmission,
      },
      {
        createPartnerBooking,
        createPartnerIngressHandoff,
        getPartnerRouteContext,
        verifyPartnerEligibility,
      },
    );

    expect(createPartnerIngressHandoff).toHaveBeenCalledWith({
      entrySlug: "acme",
      partnerUserRef: "cardholder-001",
      apiKey: "partner-ingress-cred-001",
    });
  });

  it("propagates a rejected (invalid/forged) partner credential instead of silently continuing", async () => {
    const getPartnerRouteContext = vi.fn().mockResolvedValue({
      entry: activeEntry,
    });
    const createPartnerIngressHandoff = vi
      .fn()
      .mockRejectedValue(
        new PartnerAuthorityError(
          401,
          "PARTNER_API_KEY_INVALID",
          "Partner API key is invalid for this entry.",
        ),
      );
    const verifyPartnerEligibility = vi.fn();
    const createPartnerBooking = vi.fn();

    await expect(
      submitEmbeddedAirportBooking(
        {
          tenantSlug: "acme",
          partnerUserRef: "cardholder-001",
          partnerApiKey: "forged-credential",
          locale: "zh",
          referenceToken: null,
          cardLast4: null,
          cardholderName: null,
          benefitReference: null,
          flightNo: null,
          existingEligibilityVerificationId: null,
          submission: baseSubmission,
        },
        {
          createPartnerBooking,
          createPartnerIngressHandoff,
          getPartnerRouteContext,
          verifyPartnerEligibility,
        },
      ),
    ).rejects.toBeInstanceOf(PartnerAuthorityError);

    expect(verifyPartnerEligibility).not.toHaveBeenCalled();
    expect(createPartnerBooking).not.toHaveBeenCalled();
  });

  it("keeps the existing demo path's handoff call unchanged when no partnerApiKey is provided", async () => {
    const getPartnerRouteContext = vi.fn().mockResolvedValue({
      entry: activeEntry,
    });
    const createPartnerIngressHandoff = vi.fn().mockResolvedValue(handoff);
    const verifyPartnerEligibility = vi.fn().mockResolvedValue(eligibility);
    const createPartnerBooking = vi.fn().mockResolvedValue({
      booking: confirmation,
      order: receipt,
    });

    process.env.DRTS_ENV = "development";
    const authorization = resolveEmbedHandoffAuthorization({
      partnerUserRef: "demo-cardholder-001",
      partnerApiKey: null,
    });
    expect(authorization.ready).toBe(true);

    await submitEmbeddedAirportBooking(
      {
        tenantSlug: "acme",
        partnerUserRef: "demo-cardholder-001",
        partnerApiKey:
          authorization.ready && authorization.mode === "signed_session"
            ? authorization.partnerApiKey
            : null,
        locale: "zh",
        referenceToken: null,
        cardLast4: null,
        cardholderName: null,
        benefitReference: null,
        flightNo: null,
        existingEligibilityVerificationId: null,
        submission: baseSubmission,
      },
      {
        createPartnerBooking,
        createPartnerIngressHandoff,
        getPartnerRouteContext,
        verifyPartnerEligibility,
      },
    );

    expect(createPartnerIngressHandoff).toHaveBeenCalledWith({
      entrySlug: "acme",
      partnerUserRef: "demo-cardholder-001",
    });
  });
});
