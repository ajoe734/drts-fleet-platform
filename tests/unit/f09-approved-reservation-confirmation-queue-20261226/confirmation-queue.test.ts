import { json } from "node:stream/consumers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TenantApprovalRuleCondition } from "@drts/contracts";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { OwnedMobilityController } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import {
  admin,
  harness,
  TENANT,
} from "../system-remediation/sr-accept-001/partner-fare-invoice-fixture";

const opens = Date.parse("2026-12-26T23:50:00+08:00");
const pickupStart = "2026-12-26T16:20:00.000Z";
const laterWindow = {
  reservationWindowStart: "2026-12-26T17:20:00.000Z",
  reservationWindowEnd: "2026-12-26T17:50:00.000Z",
};
const finance = "tenant-user-demo-003";
const outside = { queueFamily: null, queueEntryReason: null };
const inside = {
  queueFamily: "reservation_confirmation_queue",
  queueEntryReason: "reservation_confirmation_window_open",
};

/** The order list is written as the JSON reply itself. */
async function listed(api: OwnedMobilityController, recentDays?: string) {
  const reply = await api.listOrders(undefined, recentDays);
  const body = (await json(reply.getStream())) as {
    data: { items: Record<string, unknown>[] };
  };
  return body.data.items;
}
const onWire = (value: unknown) =>
  JSON.parse(JSON.stringify(deepToSnakeCase(value)));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-26T23:40:00+08:00"));
});
afterEach(() => {
  vi.useRealTimers();
});

async function setup(
  condition: TenantApprovalRuleCondition | null = {
    field: "booking.amount_minor",
    op: "gte",
    value: 1,
  },
) {
  const { mobility } = harness();
  if (condition) {
    await mobility["tenantPartnerService"]!.upsertApprovalRule(TENANT, {
      ruleName: "Finance approval",
      priority: 10,
      conditions: [condition],
      action: "require_approval",
      approvalMode: "any_of",
      approvers: [{ kind: "tenant_finance_admin" }],
    });
  }
  const api = new OwnedMobilityController(
    mobility,
    mobility.getIdempotencyService(),
  );
  const booking = await mobility.createTenantBooking(
    {
      businessDispatchSubtype: "enterprise_dispatch",
      pickup: { address: "Synthetic pickup" },
      dropoff: { address: "Synthetic dropoff" },
      passenger: { name: "Synthetic rider", phone: "0912345678" },
      reservationWindowStart: pickupStart,
      reservationWindowEnd: "2026-12-26T16:50:00.000Z",
    },
    TENANT,
    admin,
  );
  const { orderId, bookingId } = booking;
  expect(mobility.getOrder(orderId).approvalState).toBe(
    condition ? "pending" : "not_required",
  );

  async function approve() {
    const [request] = mobility.getOrder(orderId).approvalRequestIds;
    await mobility.approveTenantBookingApprovalRequest(
      TENANT,
      request!,
      finance,
      null,
      {},
    );
  }
  async function read() {
    const rows = (await listed(api, "30")).filter(
      (row) => row.order_id === orderId,
    );
    const detail = (await api.getOrder(orderId)).data;
    expect(detail).toMatchObject({ orderId, bookingId });
    expect(rows).toEqual([onWire(detail)]);
    return detail;
  }
  return { api, mobility, orderId, bookingId, approve, read };
}

it.each(["before", "during"])(
  "projects approval %s the Taipei confirmation window",
  async (when) => {
    const { approve, read } = await setup();
    if (when === "before") await approve();
    vi.setSystemTime(opens - 1);
    expect(await read()).toMatchObject(outside);
    vi.setSystemTime(opens);
    if (when === "during") {
      expect(await read()).toMatchObject({
        ...outside,
        approvalState: "pending",
      });
      vi.setSystemTime(opens + 15_000);
      await approve();
    }
    expect(await read()).toMatchObject({
      approvalState: "approved",
      status: "created",
      reservationHoldStatus: "requested",
      ...inside,
    });
  },
);

it.each([
  ["without an approval rule", false],
  ["after rescheduling an approved booking", true],
] as const)(
  "queues a reservation exempt from approval %s",
  async (_, reschedule) => {
    const { api, mobility, orderId, bookingId, approve, read } = await setup(
      reschedule
        ? {
            field: "booking.reservation_window_start",
            op: "eq",
            value: pickupStart,
          }
        : null,
    );
    if (reschedule) {
      await approve();
      expect(await read()).toMatchObject({ approvalState: "approved" });
      await mobility.updateTenantBooking(TENANT, bookingId, laterWindow, admin);
      vi.setSystemTime(opens);
      expect(await read()).toMatchObject({
        ...outside,
        ...laterWindow,
        approvalState: "not_required",
      });
    }
    const windowOpens = reschedule ? opens + 3_600_000 : opens;
    vi.setSystemTime(windowOpens - 1);
    expect(await read()).toMatchObject({
      ...outside,
      approvalState: "not_required",
    });
    vi.setSystemTime(windowOpens);
    expect(await read()).toMatchObject({
      ...inside,
      approvalState: "not_required",
      status: "created",
      reservationHoldStatus: "requested",
    });
    expect(mobility.listDispatchJobs()).toHaveLength(0);
    const { data: job } = await api.dispatchOrder(
      orderId,
      { mode: "auto" },
      undefined,
      "open",
    );
    expect(job.status).toBe("reserved");
    expect(await read()).toMatchObject({ ...outside, status: "preassigned" });
  },
);

it("leaves manual dispatch in control and never duplicates an assignment on refresh", async () => {
  const { api, mobility, orderId, approve, read } = await setup();
  vi.setSystemTime(opens);
  await expect(
    api.dispatchOrder(orderId, { mode: "auto" }, undefined, "pending"),
  ).rejects.toMatchObject({ code: "BOOKING_APPROVAL_PENDING" });
  await approve();
  const first = await read();
  expect(first).toMatchObject(inside);
  expect(await read()).toEqual(first);
  expect(mobility.listDispatchJobs()).toHaveLength(0);
  expect(mobility.getDispatchAssignmentsForOrder(orderId)).toHaveLength(0);
  expect(mobility.getDriverTasksForOrder(orderId)).toHaveLength(0);

  const { data: job } = await api.dispatchOrder(
    orderId,
    { mode: "auto" },
    undefined,
    "open",
  );
  expect(job.status).toBe("reserved");
  expect(await read()).toMatchObject({ ...outside, status: "preassigned" });
  const assign = () =>
    api.assignDispatch(
      {
        dispatchJobId: job.dispatchJobId,
        vehicleId: "vehicle-accept-001",
        driverId: "driver-accept-001",
      },
      undefined,
      "assign",
    );
  const { data: assigned } = await assign();
  expect(await read()).toMatchObject({ ...outside, status: "assigned" });
  expect((await assign()).data.taskId).toBe(assigned.taskId);
  expect(await read()).toMatchObject(outside);
  expect(mobility.listDispatchJobs()).toHaveLength(1);
  expect(mobility.getDispatchAssignmentsForOrder(orderId)).toHaveLength(1);
  expect(mobility.getDriverTasksForOrder(orderId)).toHaveLength(1);
});

it.each(["reject", "cancel"])(
  "does not queue an order after %s",
  async (action) => {
    const { mobility, orderId, bookingId, approve, read } = await setup();
    if (action === "reject") {
      const [request] = mobility.getOrder(orderId).approvalRequestIds;
      await mobility.rejectTenantBookingApprovalRequest(
        TENANT,
        request!,
        finance,
        null,
        { reasonCode: "budget_exceeded", reasonNote: "Over budget" },
      );
    } else {
      await approve();
      await mobility.cancelTenantBooking(TENANT, bookingId, {
        reason: "Plans changed",
      });
    }
    vi.setSystemTime(opens);
    expect(await read()).toMatchObject({ ...outside, status: "cancelled" });
    expect(mobility.listDispatchJobs()).toHaveLength(0);
  },
);

it("uses the rescheduled pickup and the new approval across midnight", async () => {
  const { mobility, bookingId, approve, read } = await setup();
  await approve();
  await mobility.updateTenantBooking(TENANT, bookingId, laterWindow, admin);
  expect(await read()).toMatchObject({ approvalState: "pending" });
  await approve();
  vi.setSystemTime(opens);
  expect(await read()).toMatchObject(outside);
  vi.setSystemTime(opens + 3_600_000);
  expect(await read()).toMatchObject(inside);
});

// A new reader sees the same saved booking, plus any intervening compliance
// facts from storage. The service derives gates and queue priority on each read.
it.each([
  ["no change", {}, inside],
  ["blocked approval", { approvalState: "blocked" }, outside],
  [
    "recording flag",
    { complianceFlags: ["recording_missing"] },
    {
      queueFamily: "recording_gate_queue",
      queueEntryReason: "recording_missing_for_dispatch",
    },
  ],
  [
    "dispatch blocked by unlinked call",
    { callId: "call-1", recordingId: null },
    outside,
  ],
  [
    "manual review",
    {
      mapFallbackReview: {
        reasonCode: "map_unavailable",
        providerAvailable: false,
        providerDegraded: true,
      },
    },
    {
      queueFamily: "manual_review_queue",
      queueEntryReason: "dispatch_manual_review_required",
    },
  ],
  [
    "exception",
    { status: "exception_hold", reservationHoldStatus: "exception_hold" },
    { queueFamily: "exception_hold_queue" },
  ],
] as const)(
  "recomputes the queue on reload with %s",
  async (_, facts, expected) => {
    const { approve, read, orderId } = await setup();
    await approve();
    const saved = await read();
    expect(saved).toMatchObject(outside);
    const { mobility } = harness();
    const row = { ...saved, ...facts };
    Object.assign(mobility, {
      ownedMobilityRepository: {
        isEnabled: () => true,
        streamOrdersForRead: async function* () {
          yield structuredClone(row);
        },
        findOrderById: async (id: string) =>
          id === orderId ? structuredClone(row) : null,
      },
    });
    const api = new OwnedMobilityController(
      mobility,
      mobility.getIdempotencyService(),
    );
    vi.setSystemTime(opens);
    const detail = (await api.getOrder(orderId)).data;
    expect(detail).toMatchObject({ orderId, ...expected });
    expect(await listed(api)).toEqual([onWire(detail)]);
    expect(mobility.listDispatchJobs()).toHaveLength(0);
    expect(mobility.listDriverTasks()).toHaveLength(0);
    expect(mobility.getDispatchAssignmentsForOrder(orderId)).toHaveLength(0);
  },
);
