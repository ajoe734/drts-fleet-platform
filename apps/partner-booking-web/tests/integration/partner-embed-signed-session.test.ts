import { describe, expect, it, vi } from "vitest";
import type {
  BookingRecord,
  OwnedOrderRecord,
  PartnerChannelEntryRecord,
  PartnerEligibilityVerificationRecord,
} from "@drts/contracts";
import { submitEmbeddedAirportBooking } from "@/lib/embed-airport-booking";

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

/**
 * These cases exercise the real `submitEmbeddedAirportBooking` function (only
 * its outbound API-client calls are stubbed) to prove the BFF forwards a
 * bank-issuer-signed embed session through to the API for verification
 * instead of rolling its own signature check, per
 * PARTNER-EMBED-SIGNED-SESSION-REQUIRED-20261209.
 */
describe("submitEmbeddedAirportBooking issuer-session wiring", () => {
  it("forwards a bank-issuer-signed embed session to the handoff command instead of only the raw partnerUserRef", async () => {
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
        partnerUserRef: "user-001",
        issuerSession: "signed.issuer.session.jwt",
        locale: "zh",
        referenceToken: "token-001",
        cardLast4: "1234",
        cardholderName: "王小明",
        benefitReference: "benefit-001",
        flightNo: "CI-100",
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
      partnerUserRef: "user-001",
      issuerSession: "signed.issuer.session.jwt",
    });
  });

  it("proceeds with only a signed issuer session and no raw partnerUserRef query param (strict-mode card embed)", async () => {
    const getPartnerRouteContext = vi.fn().mockResolvedValue({
      entry: activeEntry,
    });
    const createPartnerIngressHandoff = vi.fn().mockResolvedValue(handoff);
    const verifyPartnerEligibility = vi.fn().mockResolvedValue(eligibility);
    const createPartnerBooking = vi.fn().mockResolvedValue({
      booking: confirmation,
      order: receipt,
    });

    const result = await submitEmbeddedAirportBooking(
      {
        tenantSlug: "acme",
        partnerUserRef: null,
        issuerSession: "signed.issuer.session.jwt",
        locale: "zh",
        referenceToken: "token-001",
        cardLast4: "1234",
        cardholderName: "王小明",
        benefitReference: "benefit-001",
        flightNo: "CI-100",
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
      partnerUserRef: "",
      issuerSession: "signed.issuer.session.jwt",
    });
    expect(result.bookingId).toBe("booking-001");
  });

  it("rejects before calling the API when neither a partnerUserRef nor an issuer session is present", async () => {
    const getPartnerRouteContext = vi.fn();
    const createPartnerIngressHandoff = vi.fn();
    const verifyPartnerEligibility = vi.fn();
    const createPartnerBooking = vi.fn();

    await expect(
      submitEmbeddedAirportBooking(
        {
          tenantSlug: "acme",
          partnerUserRef: null,
          issuerSession: null,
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
    ).rejects.toThrow();

    expect(getPartnerRouteContext).not.toHaveBeenCalled();
    expect(createPartnerIngressHandoff).not.toHaveBeenCalled();
  });

  it("still supports the bare-partnerUserRef dev/demo path when no issuer session is presented", async () => {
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
        partnerUserRef: "demo-user-001",
        issuerSession: null,
        locale: "zh",
        referenceToken: "token-001",
        cardLast4: "1234",
        cardholderName: "王小明",
        benefitReference: "benefit-001",
        flightNo: "CI-100",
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
      partnerUserRef: "demo-user-001",
    });
  });
});
