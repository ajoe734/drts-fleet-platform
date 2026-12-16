import { describe, expect, it, vi } from "vitest";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import type { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";

/**
 * PARTNER-BOOKING-CANCEL-20261209: `OwnedMobilityController` had no route for
 * `POST /api/partner/bookings/:bookingId/cancel` before this change (only
 * `partner/bookings` GET/POST existed). These tests cover the new
 * `cancelPartnerBooking` route's wiring: it must require `x-tenant-id` the
 * same way every other `partner/bookings` route does, and it must forward
 * the caller identity into the service so the service's partner-ownership
 * check (exercised with real production logic in
 * partner-booking-cancel.service.test.ts) actually runs.
 */
describe("OwnedMobilityController partner booking cancel route", () => {
  it("requires x-tenant-id and forwards bookingId/command/identity/requestId to the service", async () => {
    const cancelPartnerBooking = vi.fn().mockResolvedValue({
      bookingId: "booking-cancel-001",
      orderId: "order-cancel-001",
      status: "cancelled",
    });
    const service = {
      cancelPartnerBooking,
    } as unknown as OwnedMobilityService;
    const controller = new OwnedMobilityController(service, {} as never);
    const identity = {
      authMode: "bootstrap_headers",
      actorType: "partner_api_key",
      actorId: "partner-key-alpha-demo",
      realm: "partner",
      roleFamilies: ["partner"],
      roles: ["partner"],
      scopes: ["partner:book"],
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
    } satisfies BootstrapRequestIdentity;

    const response = await controller.cancelPartnerBooking(
      "booking-cancel-001",
      { reason: "passenger_no_show" },
      identity,
      "tenant-demo-001",
      "req-cancel-001",
    );

    expect(cancelPartnerBooking).toHaveBeenCalledWith(
      "tenant-demo-001",
      "booking-cancel-001",
      { reason: "passenger_no_show" },
      identity,
      "req-cancel-001",
      undefined,
    );
    expect(response.data).toMatchObject({
      bookingId: "booking-cancel-001",
      status: "cancelled",
    });

    await expect(
      controller.cancelPartnerBooking(
        "booking-cancel-001",
        {},
        identity,
        undefined,
        "req-cancel-002",
      ),
    ).rejects.toMatchObject({ status: 400, code: "TENANT_ID_REQUIRED" });
    expect(cancelPartnerBooking).toHaveBeenCalledTimes(1);
  });

  it("forwards the idempotency-key header to the service", async () => {
    const cancelPartnerBooking = vi.fn().mockResolvedValue({
      bookingId: "booking-cancel-002",
      orderId: "order-cancel-002",
      status: "cancelled",
    });
    const service = {
      cancelPartnerBooking,
    } as unknown as OwnedMobilityService;
    const controller = new OwnedMobilityController(service, {} as never);
    const identity = {
      authMode: "bootstrap_headers",
      actorType: "partner_api_key",
      actorId: "partner-key-alpha-demo",
      realm: "partner",
      roleFamilies: ["partner"],
      roles: ["partner"],
      scopes: ["partner:book"],
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
    } satisfies BootstrapRequestIdentity;

    await controller.cancelPartnerBooking(
      "booking-cancel-002",
      { reason: "passenger_no_show" },
      identity,
      "tenant-demo-001",
      "req-cancel-003",
      "idem-cancel-key-001",
    );

    expect(cancelPartnerBooking).toHaveBeenCalledWith(
      "tenant-demo-001",
      "booking-cancel-002",
      { reason: "passenger_no_show" },
      identity,
      "req-cancel-003",
      "idem-cancel-key-001",
    );
  });
});
