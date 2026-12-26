import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OwnedMobilityController } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import {
  admin,
  command,
  harness,
  TENANT,
} from "../system-remediation/sr-accept-001/partner-fare-invoice-fixture";

const opens = Date.parse("2026-12-26T23:50:00+08:00");
const finance = "tenant-user-demo-003";
const outside = { queueFamily: null, queueEntryReason: null };
const inside = {
  queueFamily: "reservation_confirmation_queue",
  queueEntryReason: "reservation_confirmation_window_open",
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-26T23:40:00+08:00"));
});
afterEach(() => {
  vi.useRealTimers();
});

async function setup() {
  const { mobility } = harness();
  mobility["tenantPartnerService"]!.upsertApprovalRule(TENANT, {
    ruleName: "Finance approval",
    priority: 10,
    conditions: [{ field: "booking.amount_minor", op: "gte", value: 1 }],
    action: "require_approval",
    approvalMode: "any_of",
    approvers: [{ kind: "tenant_finance_admin" }],
  });
  const api = new OwnedMobilityController(mobility, mobility.getIdempotencyService());
  const booking = await mobility.createTenantBooking({
    ...command("enterprise_dispatch"),
    reservationWindowStart: "2026-12-26T16:20:00.000Z",
    reservationWindowEnd: "2026-12-26T16:50:00.000Z",
  }, TENANT, admin);
  const { orderId, bookingId } = booking;
  expect(mobility.getOrder(orderId).approvalState).toBe("pending");

  async function approve() {
    const [request] = mobility.getOrder(orderId).approvalRequestIds;
    await mobility.approveTenantBookingApprovalRequest(TENANT, request!, finance, null, {});
  }
  async function read() {
    const rows = (await api.listOrders(undefined, "7")).data.items.filter(
      (row) => row.orderId === orderId,
    );
    const detail = (await api.getOrder(orderId)).data;
    expect(detail).toMatchObject({ orderId, bookingId });
    expect(rows).toEqual([detail]);
    return detail;
  }
  return { api, mobility, orderId, bookingId, approve, read };
}

it.each(["before", "during"])("projects approval %s the Taipei confirmation window", async (when) => {
  const { approve, read } = await setup();
  if (when === "before") await approve();
  vi.setSystemTime(opens - 1);
  expect(await read()).toMatchObject(outside);
  vi.setSystemTime(opens);
  if (when === "during") {
    expect(await read()).toMatchObject({ ...outside, approvalState: "pending" });
    vi.setSystemTime(opens + 15_000);
    await approve();
  }
  expect(await read()).toMatchObject({
    approvalState: "approved",
    status: "created",
    reservationHoldStatus: "requested",
    ...inside,
  });
});
