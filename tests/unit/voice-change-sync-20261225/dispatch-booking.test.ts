import { describe, expect, it, vi } from "vitest";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";

describe("updateActiveDispatchBooking", () => {
  const link = { assignmentId: "a-1", taskId: "t-1", orderId: "o-1" };
  const order = {
    bookingQualification: { requestedAt: "2026-12-27T01:30:00.000Z" },
    bookingRequirements: { passengerCount: 2 },
    serviceProductCode: "taxi_reservation",
    status: "assigned",
    notes: "not copied",
  };

  async function update(rowCounts: number[]) {
    const query = vi.fn<
      (
        sql: string,
        params: unknown[],
      ) => Promise<{ rows: unknown[]; rowCount: number }>
    >(async () => ({ rows: [], rowCount: rowCounts.shift() ?? 0 }));
    const repository = new OwnedMobilityRepository({
      isEnabled: () => true,
    } as never);
    const outcome = await repository
      .updateActiveDispatchBooking({ query } as never, link, order as never)
      .then(
        () => "ok",
        (error: { code?: string }) => error.code,
      );
    return { outcome, writes: query.mock.calls };
  }

  it("copies only the booking conditions onto the active rows", async () => {
    const { outcome, writes } = await update([1, 1]);
    expect(outcome).toBe("ok");
    expect(writes).toHaveLength(2);
    const copied = writes.map(([, params]) =>
      JSON.parse(String(params[4])),
    ) as Array<Record<string, unknown>>;
    const booking = {
      bookingQualification: order.bookingQualification,
      bookingRequirements: order.bookingRequirements,
      serviceProductCode: order.serviceProductCode,
    };
    expect(copied).toEqual([
      { ...booking, updatedAt: expect.any(String) },
      booking,
    ]);
  });

  it("fails, so the order change rolls back, unless both rows are active", async () => {
    for (const rowCounts of [
      [0, 1],
      [1, 0],
      [0, 0],
    ])
      expect((await update(rowCounts)).outcome).toBe(
        "DISPATCH_ASSIGNMENT_CHANGED",
      );
  });
});
