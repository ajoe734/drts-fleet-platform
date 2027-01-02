import { ApiClient } from "@drts/api-client";
import type {
  DriverTaskOrderSummary,
  UnifiedDriverTaskView,
} from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getDriverJobsCacheScope,
  saveDriverJobsSnapshot,
  setDriverJobsCacheSession,
} from "../../lib/driver-jobs-cache";
import { loadDriverOrderSummaries } from "../../lib/task-order-summaries";

function task(
  id: string,
  changes: Partial<UnifiedDriverTaskView> = {},
): UnifiedDriverTaskView {
  return {
    taskId: id,
    orderId: `order-${id}`,
    sourcePlatform: "drts",
    orderDomain: "owned",
    localStatus: "pending_acceptance",
    driverActionState: "action_required",
    ...changes,
  } as UnifiedDriverTaskView;
}

function summary(id: string): DriverTaskOrderSummary {
  return {
    orderId: `order-${id}`,
    serviceBucket: "standard_taxi",
    serviceProductCode: "taxi_reservation",
    businessDispatchSubtype: null,
    dispatchSemantics: "reservation",
    fixedPrice: false,
    quotedFare: { currency: "TWD", amountMinor: 12345 },
  };
}

function clientWithResponses(...statuses: number[]) {
  const paths: string[] = [];
  const client = new ApiClient({
    baseUrl: "https://example.test",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      paths.push(path);
      const status = statuses.shift() ?? 200;
      if (status !== 200) return new Response(null, { status });
      const id =
        path.split("/").at(-2) === "orders"
          ? path.slice("/api/orders/order-".length)
          : path.split("/").at(-2)!;
      return Response.json({ data: summary(id) });
    },
  });
  return { client, paths };
}

const trip = task("trip", {
  localStatus: "on_trip",
  driverActionState: "in_progress",
});
const offer = task("offer");
const forwarded = task("forwarded", {
  sourcePlatform: "grab",
  orderDomain: "forwarded",
  localStatus: "broadcasted",
});
const history = task("past", {
  localStatus: "completed",
  driverActionState: "completed",
});

describe("driver order summary fallback", () => {
  beforeEach(() => {
    setDriverJobsCacheSession("driver-a", { resetEpoch: true });
  });

  afterEach(() => {
    setDriverJobsCacheSession(null);
    vi.useRealTimers();
  });

  it.each([0, 820, 8200])(
    "caps all detail attempts at four with %i historical rows",
    async (count) => {
      const { client, paths } = clientWithResponses(503);
      const result = await loadDriverOrderSummaries(client, [
        ...Array.from({ length: count }, (_, i) =>
          task(String(i), {
            localStatus: "completed",
            driverActionState: "completed",
          }),
        ),
        forwarded,
        offer,
        ...Array.from({ length: 12 }, (_, i) => task(`pending-${i}`)),
        trip,
        { ...history, orderId: trip.orderId },
      ]);
      expect(paths).toEqual([
        "/api/driver/tasks/trip/order",
        "/api/orders/order-forwarded",
        "/api/driver/tasks/offer/order",
        "/api/driver/tasks/pending-0/order",
      ]);
      expect(Object.keys(result)).toHaveLength(3);
    },
  );

  it("reserves room for an offer and deduplicates live tasks by order", async () => {
    const { client, paths } = clientWithResponses();
    await loadDriverOrderSummaries(client, [
      task("blocked", {
        localStatus: "sync_failed",
        driverActionState: "blocked",
      }),
      ...Array.from({ length: 8 }, (_, i) =>
        task(`trip-${i}`, {
          localStatus: "accepted",
          driverActionState: "in_progress",
        }),
      ),
      task("duplicate", { orderId: "order-trip-0" }),
      offer,
    ]);
    expect(paths).toHaveLength(4);
    expect(paths.at(-1)).toBe("/api/driver/tasks/offer/order");
  });

  it("fills missing Home fares only when all uncached owned completions fit after the trip and offer", async () => {
    const scope = getDriverJobsCacheScope();
    const home = { includeCompletedFares: true };
    const cached = { "order-past": summary("past") };
    saveDriverJobsSnapshot([history], cached, new Date().toISOString());
    const completed = (id: string) => ({
      ...history,
      taskId: id,
      orderId: `order-${id}`,
    });
    const rows = [
      history,
      completed("one"),
      completed("two"),
      { ...completed("absent"), orderSummary: null },
      { ...completed("foreign"), orderSummary: summary("other") },
      { ...completed("external"), sourcePlatform: forwarded.sourcePlatform },
      offer,
      trip,
    ];
    const { client, paths } = clientWithResponses();
    const result = await loadDriverOrderSummaries(client, rows, scope, home);
    expect(result[history.orderId]).toEqual(cached["order-past"]);
    expect(paths).toEqual([
      "/api/driver/tasks/trip/order",
      "/api/driver/tasks/offer/order",
      "/api/driver/tasks/one/order",
      "/api/driver/tasks/two/order",
    ]);

    const large = clientWithResponses();
    await loadDriverOrderSummaries(
      large.client,
      [...rows, ...Array.from({ length: 820 }, (_, i) => completed(String(i)))],
      scope,
      home,
    );
    expect(large.paths).toEqual([
      "/api/driver/tasks/trip/order",
      "/api/driver/tasks/offer/order",
    ]);
  });

  it("uses only a matching session, task, platform and order for history and respects explicit absence", async () => {
    const { client, paths } = clientWithResponses();
    const cached = { "order-past": summary("past") };
    saveDriverJobsSnapshot([history], cached, new Date().toISOString());
    expect(await loadDriverOrderSummaries(client, [history])).toEqual(cached);
    for (const row of [
      { ...history, orderSummary: null },
      { ...history, orderSummary: summary("other") },
      { ...history, taskId: "different" },
      { ...history, sourcePlatform: "grab" as const },
      { ...history, orderId: "different" },
    ]) {
      expect(await loadDriverOrderSummaries(client, [row])).toEqual({});
    }
    setDriverJobsCacheSession("driver-b");
    expect(await loadDriverOrderSummaries(client, [history])).toEqual({});
    await loadDriverOrderSummaries(client, [
      { ...offer, orderSummary: null },
      offer,
      task("rejected", {
        localStatus: "rejected",
        driverActionState: "blocked",
      }),
      task("cancelled", {
        localStatus: "cancelled",
        driverActionState: "blocked",
      }),
      ...(
        ["lost_race", "cancelled_by_platform", "completed_synced"] as const
      ).map((localStatus) => ({
        ...forwarded,
        localStatus,
        orderId: localStatus,
      })),
    ]);
    expect(paths).toEqual([]);
  });

  it("stops on 429, shares the pause across polls and still displays recovered batch data", async () => {
    vi.useFakeTimers();
    const { client, paths } = clientWithResponses(200, 429);
    const rows = [trip, forwarded, offer];
    expect(await loadDriverOrderSummaries(client, rows)).toEqual({
      "order-trip": summary("trip"),
    });
    expect(paths).toEqual([
      "/api/driver/tasks/trip/order",
      "/api/orders/order-forwarded",
    ]);

    const next = clientWithResponses();
    vi.advanceTimersByTime(299_999);
    expect(
      await loadDriverOrderSummaries(next.client, [
        ...rows,
        { ...history, orderSummary: summary("past") },
      ]),
    ).toEqual({ "order-past": summary("past") });
    expect(next.paths).toEqual([]);
    vi.advanceTimersByTime(1);
    await loadDriverOrderSummaries(next.client, [offer]);
    expect(next.paths).toEqual(["/api/driver/tasks/offer/order"]);
  });

  it("does not continue a batch or transfer its backoff across sign-ins", async () => {
    const oldScope = getDriverJobsCacheScope();
    const old = clientWithResponses();
    const pending = loadDriverOrderSummaries(
      old.client,
      [trip, offer],
      oldScope,
    );
    setDriverJobsCacheSession("driver-b");
    expect(await pending).toEqual({});
    expect(old.paths).toEqual(["/api/driver/tasks/trip/order"]);

    const limited = clientWithResponses(429);
    await loadDriverOrderSummaries(limited.client, [trip, offer]);
    expect(limited.paths).toHaveLength(1);
    setDriverJobsCacheSession("driver-b", { resetEpoch: true });
    expect(await loadDriverOrderSummaries(limited.client, [offer])).toEqual({
      "order-offer": summary("offer"),
    });
  });

  it("discards even the last response when the session changes during a read", async () => {
    const { client } = clientWithResponses();
    const pending = loadDriverOrderSummaries(client, [trip]);
    setDriverJobsCacheSession(null);
    expect(await pending).toEqual({});
  });
});
