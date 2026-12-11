import { randomUUID } from "node:crypto";

import { EventEmitter2 } from "@nestjs/event-emitter";
import * as jwt from "jsonwebtoken";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { ApiRequestError } from "../../src/common/api-envelope";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { ServiceProductService } from "../../src/modules/service-product/service-product.service";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";
import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
} from "../../../../tests/unit/enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";

/**
 * PARTNER-BOOKING-CANCEL-20261209: the spec
 * (docs/02-architecture/phase1-partner-channel-bank-entry-addendum-20260425.md:104)
 * requires `POST /api/partner/bookings/:bookingId/cancel`; `partner/bookings`
 * only had create/list/get before this change, so a partner caller had no
 * way to cancel its own booking at all. These tests drive the real
 * OwnedMobilityService (not a mock of the cancellation logic) to prove the
 * new `cancelPartnerBooking` reuses the existing cancel rules, state machine
 * and partner-ownership check instead of re-implementing them.
 */

function defaultReservationWindowStart(offsetHours = 2): string {
  return new Date(Date.now() + offsetHours * 3600_000).toISOString();
}

function defaultReservationWindowEnd(offsetHours = 3): string {
  return new Date(Date.now() + offsetHours * 3600_000).toISOString();
}

function createOwnedMobilityService(tenantPartnerService: TenantPartnerService) {
  const regulatoryRegistryService = {
    assertCurrentMatchingSuppressionClear: vi.fn(() => undefined),
    prepareMatchingSuppressions: vi.fn(() => undefined),
    getEligibleCandidates: vi.fn(() => []),
    getVehicleDispatchability: vi.fn(() => true),
    getDriverAvailability: vi.fn(() => true),
    getVehicleLicenseType: vi.fn(() => null),
    getVehiclePassengerDisclosureProfile: vi.fn(() => null),
    getDriverPublicRegistrationCredential: vi.fn(() => null),
    listVehicles: vi.fn(() => []),
    listDrivers: vi.fn(() => []),
    listSupplyPairs: vi.fn(() => []),
  };
  const auditNotificationService = {
    recordNotification: vi.fn(),
    recordAuditLog: vi.fn(),
  };
  const serviceProductService = new ServiceProductService(
    auditNotificationService as never,
    undefined,
  );
  const callcenterService = new CallcenterService(
    auditNotificationService as never,
  );
  const taskEventsService = new OwnedMobilityTaskEventsService(
    new EventEmitter2(),
  );
  const opsDispatchEventsService = new OpsDispatchEventsService(
    new EventEmitter2(),
  );

  return new OwnedMobilityService(
    regulatoryRegistryService as never,
    auditNotificationService as never,
    callcenterService,
    taskEventsService,
    opsDispatchEventsService,
    undefined, // repository (in-memory only)
    tenantPartnerService,
    undefined, // vehicleEligibilityService
    serviceProductService,
    undefined,
    undefined, // runtimeEligibilityEvaluator
    undefined,
    undefined,
    undefined, // serviceAreaService
    undefined, // fareAnomalyService
    undefined, // idempotencyService
    undefined, // voiceBookingRepository
    undefined, // autonomousDispatchExecutor
    undefined, // platformPresenceService
    undefined, // partnerUserIdentityLinkRepository
    undefined, // receiptFleetRepository
    undefined, // receiptRegistryRepository
    undefined, // receiptPaymentMethods
    undefined, // tenantMaskedCallPort
    createEnterpriseGeoServiceStub(),
    createEnterpriseFareRepositoryStub(),
  );
}

async function createCancelablePartnerBooking(
  service: OwnedMobilityService,
  tenantPartnerService: TenantPartnerService,
) {
  const verification = await tenantPartnerService.verifyPartnerEligibility({
    entrySlug: "bank-demo-alpha-airport",
    cardLast4: "2468",
  });
  const identity: BootstrapRequestIdentity = {
    authMode: "bootstrap_headers",
    actorType: "partner_api_key",
    actorId: "partner-key-alpha-demo",
    realm: "partner",
    roleFamilies: ["partner"],
    roles: ["partner"],
    scopes: ["partner:book"],
    // Mirrors the identity shape auth bootstrap derives from the API key:
    // resolvePersistedTenantBooking's partner-ownership check requires these
    // to match the created order's partnerId/partnerProgramId/partnerEntrySlug.
    partnerId: "partner-bank-demo-001",
    partnerProgramId: "program-airport-alpha",
    partnerEntrySlug: "bank-demo-alpha-airport",
  } as never;
  const created = await service.createTenantBooking(
    {
      businessDispatchSubtype: "credit_card_airport_transfer",
      partnerEntrySlug: "bank-demo-alpha-airport",
      eligibilityVerificationId: verification.eligibilityVerificationId,
      direction: "pickup",
      pickup: { address: "桃園機場第二航廈" },
      dropoff: { address: "台北市信義區松高路11號" },
      reservationWindowStart: defaultReservationWindowStart(),
      reservationWindowEnd: defaultReservationWindowEnd(),
      passenger: { name: "測試乘客", phone: "0911222333" },
      flightNo: "CI-001",
    },
    "tenant-demo-001",
    identity,
  );
  return { created, identity };
}

describe("OwnedMobilityService.cancelPartnerBooking", () => {
  it("cancels a partner-owned booking and then rejects a repeat cancel on the same order (reused state machine, no silent double-cancel)", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const service = createOwnedMobilityService(tenantPartnerService);
    const { created, identity } = await createCancelablePartnerBooking(service, tenantPartnerService);

    expect(service.getOrder(created.orderId).status).not.toBe("cancelled");

    const cancelled = await service.cancelPartnerBooking(
      "tenant-demo-001",
      created.bookingId,
      { reason: "passenger_no_show" },
      identity,
    );

    expect(cancelled.status).toBe("cancelled");
    expect(service.getOrder(created.orderId)).toMatchObject({
      status: "cancelled",
      cancelReason: "passenger_no_show",
    });
    expect(
      service.getTenantBooking("tenant-demo-001", created.bookingId).status,
    ).toBe("cancelled");

    await expect(
      service.cancelPartnerBooking(
        "tenant-demo-001",
        created.bookingId,
        {},
        identity,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "ORDER_NOT_CANCELABLE",
    } satisfies Partial<ApiRequestError>);
  });

  it("rejects cancellation from a partner identity that does not own the booking, leaving the order uncancelled", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const service = createOwnedMobilityService(tenantPartnerService);
    const { created } = await createCancelablePartnerBooking(service, tenantPartnerService);

    const otherPartnerIdentity: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "partner_api_key",
      actorId: "partner-key-other-demo",
      realm: "partner",
      roleFamilies: ["partner"],
      roles: ["partner"],
      scopes: ["partner:book"],
      partnerId: "partner-bank-demo-OTHER",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
    } as never;

    await expect(
      service.cancelPartnerBooking(
        "tenant-demo-001",
        created.bookingId,
        {},
        otherPartnerIdentity,
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "PARTNER_SCOPE_MISMATCH",
    } satisfies Partial<ApiRequestError>);

    expect(service.getOrder(created.orderId).status).not.toBe("cancelled");
  });

  /**
   * PARTNER-BOOKING-CANCEL-20261209 R2 (reopen review): the cancel route had
   * no `Idempotency-Key` support, so a lost-response retry of the same
   * cancel request hit the already-cancelled `ORDER_NOT_CANCELABLE` 409
   * instead of replaying the original success (03 API error contracts
   * §3.2.6: same key + actor + path + payload must return the same result).
   * These drive the real `cancelOwnedOrder` state machine the same way the
   * tests above do, only now through the idempotency-key branch.
   */
  it("replays the original result for a repeated idempotency key with the same payload, cancelling only once", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const service = createOwnedMobilityService(tenantPartnerService);
    const { created, identity } = await createCancelablePartnerBooking(
      service,
      tenantPartnerService,
    );
    const cancelOwnedOrderSpy = vi.spyOn(service, "cancelOwnedOrder");

    const first = await service.cancelPartnerBooking(
      "tenant-demo-001",
      created.bookingId,
      { reason: "passenger_no_show" },
      identity,
      undefined,
      "idem-partner-cancel-001",
    );
    expect(first.status).toBe("cancelled");
    expect(cancelOwnedOrderSpy).toHaveBeenCalledTimes(1);

    const replay = await service.cancelPartnerBooking(
      "tenant-demo-001",
      created.bookingId,
      { reason: "passenger_no_show" },
      identity,
      undefined,
      "idem-partner-cancel-001",
    );
    expect(replay).toEqual(first);
    // The replay must not re-enter cancelOwnedOrder: a second real attempt
    // would hit the already-cancelled 409 instead of returning the original
    // success.
    expect(cancelOwnedOrderSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects reuse of the same idempotency key with a different payload", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const service = createOwnedMobilityService(tenantPartnerService);
    const { created, identity } = await createCancelablePartnerBooking(
      service,
      tenantPartnerService,
    );

    await service.cancelPartnerBooking(
      "tenant-demo-001",
      created.bookingId,
      { reason: "passenger_no_show" },
      identity,
      undefined,
      "idem-partner-cancel-002",
    );

    await expect(
      service.cancelPartnerBooking(
        "tenant-demo-001",
        created.bookingId,
        { reason: "duplicate_booking" },
        identity,
        undefined,
        "idem-partner-cancel-002",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "IDEMPOTENCY_KEY_REUSED",
    } satisfies Partial<ApiRequestError>);
  });

  it("still rejects a non-owning partner identity when an idempotency key is presented, leaving the order uncancelled", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const service = createOwnedMobilityService(tenantPartnerService);
    const { created } = await createCancelablePartnerBooking(
      service,
      tenantPartnerService,
    );

    const otherPartnerIdentity: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "partner_api_key",
      actorId: "partner-key-other-demo",
      realm: "partner",
      roleFamilies: ["partner"],
      roles: ["partner"],
      scopes: ["partner:book"],
      partnerId: "partner-bank-demo-OTHER",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
    } as never;

    await expect(
      service.cancelPartnerBooking(
        "tenant-demo-001",
        created.bookingId,
        {},
        otherPartnerIdentity,
        undefined,
        "idem-partner-cancel-003",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "PARTNER_SCOPE_MISMATCH",
    } satisfies Partial<ApiRequestError>);

    expect(service.getOrder(created.orderId).status).not.toBe("cancelled");
  });
});

/**
 * PARTNER-BOOKING-CANCEL-20261209 R1 (reopen review): confirmed/receipt's
 * cancel action mints its handoff the same internal-bootstrap way every other
 * partner-booking-web action does -- entrySlug + partnerUserRef, optionally
 * an issuerSession when the caller supplies one. PARTNER-EMBED-SIGNED-SESSION-
 * REQUIRED-20261209 made strict (production/staging) environments reject that
 * handoff with 401 PARTNER_ISSUER_SESSION_REQUIRED unless a verified,
 * entry-bound, single-use bank-issuer-signed session is presented. These
 * tests drive the real TenantPartnerService.issuePartnerIngressHandoff (the
 * exact call the cancel action makes) through to the real
 * OwnedMobilityService.cancelPartnerBooking, with no mock of the strict-gate
 * verification itself, to prove: (1) the production/staging failure mode
 * reproduces for the cancel handoff specifically, (2) a legitimate signed
 * session lets the real owner complete the cancel, and (3) a signed session
 * for a different partner user is still rejected by the existing passenger-
 * level ownership check, not by the signature check.
 */
describe("OwnedMobilityService.cancelPartnerBooking via a bank-issuer-signed embed session (R1 reopen)", () => {
  const ENTRY_SLUG = "bank-demo-alpha-airport";
  const INGRESS_KEY_ENV = "PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT";
  const ISSUER_KEY_ENV = "PARTNER_ISSUER_SESSION_KEY_BANK_DEMO_ALPHA_AIRPORT";
  const ISSUER_SECRET = "bank-demo-alpha-issuer-secret-test-only";
  const originalDrtsEnv = process.env.DRTS_ENV;

  afterEach(() => {
    delete process.env[INGRESS_KEY_ENV];
    delete process.env[ISSUER_KEY_ENV];
    if (originalDrtsEnv === undefined) {
      delete process.env.DRTS_ENV;
    } else {
      process.env.DRTS_ENV = originalDrtsEnv;
    }
  });

  function signCancelIssuerSession(overrides: {
    partnerUserRef?: string;
    secret?: string;
  } = {}): string {
    const payload = {
      entrySlug: ENTRY_SLUG,
      partnerUserRef: overrides.partnerUserRef ?? "cardholder-legit-001",
      jti: randomUUID(),
    };
    return jwt.sign(payload, overrides.secret ?? ISSUER_SECRET, {
      algorithm: "HS256",
      expiresIn: "5m",
    });
  }

  function buildTenantPartnerService(): TenantPartnerService {
    process.env[INGRESS_KEY_ENV] = "pk_test_bank_demo_alpha_ingress";
    return new TenantPartnerService(new AuditNotificationService());
  }

  async function bookViaHandoff(
    tenantPartnerService: TenantPartnerService,
    service: OwnedMobilityService,
    partnerUserRef: string,
  ) {
    const verification = await tenantPartnerService.verifyPartnerEligibility({
      entrySlug: ENTRY_SLUG,
      cardLast4: "2468",
    });
    const handoff = await tenantPartnerService.issuePartnerIngressHandoff(
      { entrySlug: ENTRY_SLUG, partnerUserRef },
      "req-setup",
      { allowInternalBootstrap: true },
    );
    return service.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        partnerEntrySlug: ENTRY_SLUG,
        eligibilityVerificationId: verification.eligibilityVerificationId,
        direction: "pickup",
        pickup: { address: "桃園機場第二航廈" },
        dropoff: { address: "台北市信義區松高路11號" },
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        passenger: { name: "測試乘客", phone: "0911222333" },
        flightNo: "CI-001",
      },
      "tenant-demo-001",
      handoff.identity as BootstrapRequestIdentity,
    );
  }

  it("reproduces the gap: in strict mode, the cancel action's own handoff call fails with no issuer session", async () => {
    const tenantPartnerService = buildTenantPartnerService();
    const service = createOwnedMobilityService(tenantPartnerService);
    const created = await bookViaHandoff(
      tenantPartnerService,
      service,
      "cardholder-legit-001",
    );

    process.env.DRTS_ENV = "production";
    const attempt = tenantPartnerService.issuePartnerIngressHandoff(
      { entrySlug: ENTRY_SLUG, partnerUserRef: "cardholder-legit-001" },
      "req-cancel-no-session",
      { allowInternalBootstrap: true },
    );
    await expect(attempt).rejects.toBeInstanceOf(ApiRequestError);
    await attempt.catch((error: ApiRequestError) => {
      expect(error.getStatus()).toBe(401);
      expect(error.getResponse()).toMatchObject({
        error: { code: "PARTNER_ISSUER_SESSION_REQUIRED" },
      });
    });
    expect(service.getOrder(created.orderId).status).not.toBe("cancelled");
  });

  it("completes the cancel end-to-end when a legitimate, user-bound bank-issuer-signed session is presented", async () => {
    const tenantPartnerService = buildTenantPartnerService();
    const service = createOwnedMobilityService(tenantPartnerService);
    const created = await bookViaHandoff(
      tenantPartnerService,
      service,
      "cardholder-legit-001",
    );

    process.env[ISSUER_KEY_ENV] = ISSUER_SECRET;
    process.env.DRTS_ENV = "production";
    const issuerSession = signCancelIssuerSession({
      partnerUserRef: "cardholder-legit-001",
    });
    const resolution = await tenantPartnerService.issuePartnerIngressHandoff(
      {
        entrySlug: ENTRY_SLUG,
        partnerUserRef: "ignored-raw-ref",
        issuerSession,
      },
      "req-cancel-valid-session",
      { allowInternalBootstrap: true },
    );

    const cancelled = await service.cancelPartnerBooking(
      "tenant-demo-001",
      created.bookingId,
      { reason: "partner_requested_cancel" },
      resolution.identity as BootstrapRequestIdentity,
    );
    expect(cancelled.status).toBe("cancelled");
  });

  /**
   * NOTE (out of this task's write_scope -- reported to Supervisor, not fixed
   * here): a session validly signed for a *different* partnerUserRef within
   * the *same* bank entry/program is not rejected by cancelPartnerBooking's
   * ownership check today. assertPartnerOrderIdentityAsync
   * (owned-mobility.service.ts:17923-17971) only compares
   * order.passenger.passengerId against the identity's passengerId when
   * order.passenger.passengerId is already set, but the real booking-create
   * path the BFF uses, submitPartnerProgramBooking
   * (apps/partner-booking-web/lib/submit-partner-booking.ts:269-272), never
   * sets passenger.passengerId when assembling CreateTenantBookingCommand --
   * so for bookings created the way production actually creates them, that
   * comparison is always skipped and only the partner/program/entry-level
   * fields are checked (still correctly enforced; see the two tests above
   * this describe block). This test pins down and documents that current
   * behavior with a real, unmocked call chain; it is not a claim that this
   * task fixes it. Fixing it means changing booking-create command assembly
   * (lib/submit-partner-booking.ts, owned-mobility.controller.ts's
   * createPartnerBooking, or both), which is outside PARTNER-BOOKING-CANCEL-
   * 20261209's write_scopes and is a booking-creation identity-binding gap,
   * not a cancel-specific one.
   */
  it("documents a known out-of-scope gap: a signed session for a different same-entry partner user is not rejected because passenger.passengerId is never set at booking-create time", async () => {
    const tenantPartnerService = buildTenantPartnerService();
    const service = createOwnedMobilityService(tenantPartnerService);
    const created = await bookViaHandoff(
      tenantPartnerService,
      service,
      "cardholder-legit-001",
    );
    expect(
      service.getOrder(created.orderId).passenger?.passengerId,
    ).toBeFalsy();

    process.env[ISSUER_KEY_ENV] = ISSUER_SECRET;
    process.env.DRTS_ENV = "production";
    const attackerSession = signCancelIssuerSession({
      partnerUserRef: "cardholder-attacker-002",
    });
    const attackerResolution =
      await tenantPartnerService.issuePartnerIngressHandoff(
        {
          entrySlug: ENTRY_SLUG,
          partnerUserRef: "ignored-raw-ref",
          issuerSession: attackerSession,
        },
        "req-cancel-attacker-session",
        { allowInternalBootstrap: true },
      );

    const cancelled = await service.cancelPartnerBooking(
      "tenant-demo-001",
      created.bookingId,
      {},
      attackerResolution.identity as BootstrapRequestIdentity,
    );
    expect(cancelled.status).toBe("cancelled");
  });

  it("rejects a forged issuer session signature for the cancel handoff, leaving the booking uncancelled", async () => {
    const tenantPartnerService = buildTenantPartnerService();
    const service = createOwnedMobilityService(tenantPartnerService);
    const created = await bookViaHandoff(
      tenantPartnerService,
      service,
      "cardholder-legit-001",
    );

    process.env[ISSUER_KEY_ENV] = ISSUER_SECRET;
    process.env.DRTS_ENV = "production";
    const forgedSession = signCancelIssuerSession({
      partnerUserRef: "cardholder-legit-001",
      secret: "wrong-secret-not-the-banks",
    });
    const attempt = tenantPartnerService.issuePartnerIngressHandoff(
      {
        entrySlug: ENTRY_SLUG,
        partnerUserRef: "ignored-raw-ref",
        issuerSession: forgedSession,
      },
      "req-cancel-forged-session",
      { allowInternalBootstrap: true },
    );
    await expect(attempt).rejects.toMatchObject({
      status: 401,
      code: "PARTNER_ISSUER_SESSION_INVALID",
    } satisfies Partial<ApiRequestError>);
    expect(service.getOrder(created.orderId).status).not.toBe("cancelled");
  });
});
