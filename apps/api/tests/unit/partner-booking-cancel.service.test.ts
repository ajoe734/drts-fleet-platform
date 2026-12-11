import { EventEmitter2 } from "@nestjs/event-emitter";
import { describe, expect, it, vi } from "vitest";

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
