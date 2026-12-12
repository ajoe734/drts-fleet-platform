import { describe, expect, it, vi } from "vitest";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import type { DatabaseService } from "../../src/common/db/database.service";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { buildOrderFixture } from "../integration/voice-order-fixture";

const identity = {
  actorId: "employee",
  actorType: "tenant_user",
  realm: "tenant",
  authMode: "jwt_bearer",
  tenantId: "tenant-receipt",
  scopes: ["tenant:read"],
} as BootstrapRequestIdentity;

function setup() {
  const order = buildOrderFixture({
    orderId: "order-1",
    bookingId: "booking-1",
    orderNo: "RECEIPT-1",
    tenantId: identity.tenantId,
    orderSource: "portal",
    orderDomain: "owned",
    serviceBucket: "business_dispatch",
    businessDispatchSubtype: "enterprise_dispatch",
    status: "completed",
    quotedFare: { currency: "TWD", amountMinor: 218000 },
  });
  const assignment = {
    orderId: order.orderId,
    dispatchJobId: "job-1",
    assignmentId: "assignment-1",
    taskId: "task-1",
    driverId: "driver-1",
    vehicleId: "vehicle-1",
    status: "completed",
  };
  const context = {
    orders: [{ ...order }],
    dispatchJobs: [{ orderId: order.orderId, dispatchJobId: "job-1" }],
    dispatchAssignments: [assignment],
    driverTasks: [
      {
        ...assignment,
        completedAt: "2026-11-12T01:30:00Z",
        fare: { currency: "TWD", amountMinor: 72525 } as {
          currency: string;
          amountMinor: number;
        } | null,
      },
    ],
    dispatchAttempts: [],
    dispatchTraceLogs: [],
    passengerDisclosureSnapshots: [],
  };
  const query = vi.fn(async (sql: string, values: readonly unknown[]) => {
    if (sql.includes("WHERE booking_id = $1")) {
      return {
        rows:
          values[0] === order.bookingId && values[1] === order.tenantId
            ? [{ record: order }]
            : [],
      };
    }
    if (sql.includes("SELECT jsonb_build_object(")) {
      expect(values).toEqual([order.orderId]);
      return { rows: [{ record: context }] };
    }
    throw new Error("Unexpected repository statement in receipt read");
  });
  const database = {
    isEnabled: () => true,
    query,
  } as unknown as DatabaseService;
  const service = new OwnedMobilityService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    new OwnedMobilityRepository(database),
  );
  return {
    context,
    controller: new OwnedMobilityController(service, {} as never),
    order,
    query,
  };
}

describe("enterprise receipt authority", () => {
  it("reads the actual trip fare and renders the downloadable artifact", async () => {
    const { controller, order } = setup();
    const receipt = await controller.getTenantBookingReceipt(
      order.bookingId!,
      identity,
      identity.tenantId!,
    );
    expect(receipt.data).toMatchObject({
      orderId: order.orderId,
      bookingId: order.bookingId,
      actualFare: { currency: "TWD", amountMinor: 72525 },
    });
    const pdf = await controller.getTenantBookingReceiptPdf(
      order.bookingId!,
      identity,
      identity.tenantId!,
    );
    const bytes = Buffer.from(pdf.data.contentBase64, "base64");
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.data.formalTaxReceipt).toBe(false);
  });

  it.each(["tenantId", "bookingId"] as const)(
    "denies the receipt and PDF when the persisted snapshot changes %s",
    async (field) => {
      const { controller, order, context } = setup();
      context.orders[0]![field] = "different";
      await expect(
        controller.getTenantBookingReceipt(
          order.bookingId!,
          identity,
          identity.tenantId!,
        ),
      ).rejects.toMatchObject({ code: "BOOKING_NOT_FOUND" });
      await expect(
        controller.getTenantBookingReceiptPdf(
          order.bookingId!,
          identity,
          identity.tenantId!,
        ),
      ).rejects.toMatchObject({ code: "BOOKING_NOT_FOUND" });
    },
  );

  it("rejects a mismatched identity before any order read", async () => {
    const { controller, order, query } = setup();
    await expect(
      controller.getTenantBookingReceipt(
        order.bookingId!,
        { ...identity, tenantId: "another-tenant" },
        identity.tenantId!,
      ),
    ).rejects.toMatchObject({ code: "TENANT_SCOPE_MISMATCH" });
    await expect(
      controller.getTenantBookingReceiptPdf(
        order.bookingId!,
        null,
        identity.tenantId!,
      ),
    ).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(query).not.toHaveBeenCalled();
  });

  it("declines an unfinished, partner-owned, or fare-less trip", async () => {
    const { controller, order, context } = setup();
    const read = () =>
      controller.getTenantBookingReceipt(
        order.bookingId!,
        identity,
        identity.tenantId!,
      );
    context.orders[0]!.status = "proof_pending";
    await expect(read()).rejects.toMatchObject({
      code: "TENANT_RECEIPT_UNAVAILABLE",
    });
    context.orders[0]!.status = "completed";
    context.orders[0]!.partnerId = "another-channel";
    await expect(read()).rejects.toMatchObject({
      code: "TENANT_RECEIPT_UNAVAILABLE",
    });
    context.orders[0]!.partnerId = null;
    context.driverTasks[0]!.fare = null;
    await expect(read()).rejects.toMatchObject({
      code: "TENANT_RECEIPT_UNAVAILABLE",
    });
  });
});
