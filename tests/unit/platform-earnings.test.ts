import { describe, expect, it, vi } from "vitest";
import {
  PLATFORM_CODE_FORWARDER_SANDBOX,
  PLATFORM_CODE_GRAB,
  PLATFORM_CODE_LINE_TAXI,
  PLATFORM_CODE_UBER,
} from "../../packages/contracts/src/platform-codes";

import type { DatabaseService } from "../../apps/api/src/common/db";
import { PlatformEarningsRepository } from "../../apps/api/src/modules/platform-earnings/platform-earnings.repository";
import { PlatformEarningsService } from "../../apps/api/src/modules/platform-earnings/platform-earnings.service";

describe("platform earnings service", () => {
  it("returns the seeded per-platform fallback for the billing settlement demo drivers", async () => {
    const service = new PlatformEarningsService();

    const driverOneBreakdown = await service.byPlatform("drv-demo-001");
    const driverTwoBreakdown = await service.byPlatform("drv-demo-002");

    expect(driverOneBreakdown.items).toEqual([
      {
        platformCode: PLATFORM_CODE_UBER,
        grossEarning: { currency: "TWD", amountMinor: 120000 },
        serviceFee: { currency: "TWD", amountMinor: 18000 },
        subsidy: { currency: "TWD", amountMinor: 5000 },
        netAmount: { currency: "TWD", amountMinor: 107000 },
      },
      {
        platformCode: PLATFORM_CODE_GRAB,
        grossEarning: { currency: "TWD", amountMinor: 80000 },
        serviceFee: { currency: "TWD", amountMinor: 12000 },
        subsidy: { currency: "TWD", amountMinor: 0 },
        netAmount: { currency: "TWD", amountMinor: 68000 },
      },
      {
        platformCode: PLATFORM_CODE_FORWARDER_SANDBOX,
        grossEarning: { currency: "TWD", amountMinor: 30000 },
        serviceFee: { currency: "TWD", amountMinor: 0 },
        subsidy: { currency: "TWD", amountMinor: 0 },
        netAmount: { currency: "TWD", amountMinor: 30000 },
      },
    ]);
    expect(driverTwoBreakdown.items).toEqual([
      {
        platformCode: PLATFORM_CODE_LINE_TAXI,
        grossEarning: { currency: "TWD", amountMinor: 150000 },
        serviceFee: { currency: "TWD", amountMinor: 22500 },
        subsidy: { currency: "TWD", amountMinor: 10000 },
        netAmount: { currency: "TWD", amountMinor: 137500 },
      },
    ]);
  });

  it("derives seeded summary totals from the per-platform fallback", async () => {
    const service = new PlatformEarningsService();

    const summary = await service.summary("drv-demo-001");

    expect(summary).toMatchObject({
      driverId: "drv-demo-001",
      totalGross: { currency: "TWD", amountMinor: 230000 },
      totalServiceFee: { currency: "TWD", amountMinor: 30000 },
      totalSubsidy: { currency: "TWD", amountMinor: 5000 },
      totalNet: { currency: "TWD", amountMinor: 205000 },
    });
  });

  it("maps the current demo driver fallback identity onto the seeded driver baseline", async () => {
    const service = new PlatformEarningsService();

    const seeded = await service.byPlatform("drv-demo-001");
    const demoFallback = await service.byPlatform("demo-driver");
    const expoDemoDriver = await service.byPlatform("driver-demo-001");

    expect(demoFallback.driverId).toBe("demo-driver");
    expect(demoFallback.items).toEqual(seeded.items);
    expect(expoDemoDriver.driverId).toBe("driver-demo-001");
    expect(expoDemoDriver.items).toEqual(seeded.items);
  });
});

describe("platform earnings controlled and successful empty modes", () => {
  it("keeps seeded aliases after a successful no-row SQL read", async () => {
    const db = {
      isEnabled: () => true,
      query: vi.fn().mockResolvedValue({ rows: [] }),
    } as unknown as DatabaseService;
    const service = new PlatformEarningsService(
      new PlatformEarningsRepository(db),
    );
    const baseline = await new PlatformEarningsService().byPlatform(
      "drv-demo-001",
    );
    for (const driverId of ["drv-demo-001", "demo-driver", "driver-demo-001"]) {
      expect((await service.byPlatform(driverId, "month")).items).toEqual(
        baseline.items,
      );
    }
    const ordinaryDriver = "11111111-1111-4111-8111-111111111111";
    expect((await service.byPlatform(ordinaryDriver, "today")).items).toEqual(
      [],
    );
    expect((await service.summary(ordinaryDriver, "today")).totalNet).toEqual({
      currency: "TWD",
      amountMinor: 0,
    });
    expect(db.query).toHaveBeenCalledTimes(5);
  });

  it("keeps explicit disabled-DB seeds without executing SQL and validates periods", async () => {
    const db = {
      isEnabled: () => false,
      query: vi.fn(),
    } as unknown as DatabaseService;
    const repo = new PlatformEarningsRepository(db);
    const service = new PlatformEarningsService(repo);
    expect(
      (await service.byPlatform("drv-demo-002", "week")).items,
    ).toHaveLength(1);
    expect((await service.byPlatform("unseeded", "today")).items).toEqual([]);
    await expect(
      service.byPlatform("drv-demo-001", "year"),
    ).rejects.toMatchObject({ code: "INVALID_EARNINGS_PERIOD" });
    await expect(
      repo.aggregateByDriver("drv-demo-001", "year"),
    ).rejects.toMatchObject({ code: "INVALID_EARNINGS_PERIOD" });
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe("platform earnings repository SQL parameter boundary for non-uuid demo ids", () => {
  // ops.phase1_platform_earnings_ledger.driver_id is a strict uuid column.
  // A real Postgres server rejects a non-uuid literal bound to it with
  // 22P02 (invalid_text_representation); this fake reproduces exactly that
  // so the regression (E2E-006 LEG4 503s for the demo driver id) is caught
  // by calling the real repository/service, not by asserting a constant.
  function createUuidStrictDb(
    rowsByQueryDriverId: Record<string, unknown[]> = {},
  ) {
    const query = vi.fn(async (_sql: string, params: unknown[]) => {
      const boundDriverId = params[0];
      if (boundDriverId === null) {
        return { rows: [] };
      }
      const UUID_RE =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (typeof boundDriverId !== "string" || !UUID_RE.test(boundDriverId)) {
        throw new Error(
          `invalid input syntax for type uuid: "${boundDriverId}"`,
        );
      }
      return { rows: rowsByQueryDriverId[boundDriverId] ?? [] };
    });
    const db = { isEnabled: () => true, query } as unknown as DatabaseService;
    return { db, query };
  }

  it.each(["drv-demo-001", "drv-demo-002", "demo-driver", "driver-demo-001"])(
    "binds SQL NULL (not the literal) for known demo identity %s, avoiding the uuid cast error",
    async (demoDriverId) => {
      const { db, query } = createUuidStrictDb();
      const repo = new PlatformEarningsRepository(db);

      const items = await repo.aggregateByDriver(demoDriverId, "month");

      expect(items).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0]![1]![0]).toBeNull();
    },
  );

  it("reproduces the historical bug if the literal non-uuid id were bound (regression guard)", async () => {
    const { db } = createUuidStrictDb();
    // Directly exercise the fake the way the pre-fix repository would have
    // (binding the raw literal instead of NULL), proving this fake actually
    // reproduces Postgres's 22P02 behavior rather than trivially passing.
    await expect(
      (db as unknown as DatabaseService).query(
        "SELECT 1 WHERE driver_id = $1",
        ["drv-demo-001"],
      ),
    ).rejects.toThrow(/invalid input syntax for type uuid/);
  });

  it("drives the service's seeded fallback end-to-end for demo ids and aliases when the ledger is empty", async () => {
    const { db } = createUuidStrictDb();
    const service = new PlatformEarningsService(
      new PlatformEarningsRepository(db),
    );
    const baseline = await new PlatformEarningsService().byPlatform(
      "drv-demo-001",
    );

    for (const driverId of [
      "drv-demo-001",
      "drv-demo-002",
      "demo-driver",
      "driver-demo-001",
    ]) {
      const breakdown = await service.byPlatform(driverId, "month");
      expect(breakdown.driverId).toBe(driverId);
      expect(breakdown.items.length).toBeGreaterThan(0);
    }
    const baselineNetTotal = baseline.items.reduce(
      (sum, item) => sum + item.netAmount.amountMinor,
      0,
    );
    const summary = await service.summary("drv-demo-001", "month");
    expect(summary.totalNet.amountMinor).toBe(baselineNetTotal);
    expect(summary.totalGross.amountMinor).toBeGreaterThan(0);
  });

  it("passes a genuine UUID through unchanged and returns its real ledger rows", async () => {
    const realDriverId = "22222222-2222-4222-8222-222222222222";
    const { db, query } = createUuidStrictDb({
      [realDriverId]: [
        {
          platform_code: "uber",
          currency_code: "TWD",
          gross_minor: 5000,
          fee_minor: 500,
          subsidy_minor: 0,
          net_minor: 4500,
        },
      ],
    });
    const repo = new PlatformEarningsRepository(db);

    const items = await repo.aggregateByDriver(realDriverId, "today");

    expect(query.mock.calls[0]![1]![0]).toBe(realDriverId);
    expect(items).toEqual([
      {
        platformCode: "uber",
        grossEarning: { currency: "TWD", amountMinor: 5000 },
        serviceFee: { currency: "TWD", amountMinor: 500 },
        subsidy: { currency: "TWD", amountMinor: 0 },
        netAmount: { currency: "TWD", amountMinor: 4500 },
      },
    ]);
  });

  it("returns an empty (not fallback) breakdown for a genuine UUID with no ledger rows", async () => {
    const realDriverId = "33333333-3333-4333-8333-333333333333";
    const { db } = createUuidStrictDb({});
    const service = new PlatformEarningsService(
      new PlatformEarningsRepository(db),
    );

    const breakdown = await service.byPlatform(realDriverId, "today");

    expect(breakdown.items).toEqual([]);
  });

  it("still surfaces 503 for a genuine SQL/connectivity failure (e.g. timeout) on a known demo id", async () => {
    const db = {
      isEnabled: () => true,
      query: vi
        .fn()
        .mockRejectedValue(
          new Error("connection terminated due to connection timeout"),
        ),
    } as unknown as DatabaseService;
    const repo = new PlatformEarningsRepository(db);

    await expect(
      repo.aggregateByDriver("drv-demo-001", "today"),
    ).rejects.toMatchObject({
      code: "PLATFORM_EARNINGS_READ_UNAVAILABLE",
      status: 503,
    });
  });

  it("still surfaces 503 for a genuine SQL/connectivity failure on an ordinary UUID", async () => {
    const realDriverId = "44444444-4444-4444-8444-444444444444";
    const db = {
      isEnabled: () => true,
      query: vi
        .fn()
        .mockRejectedValue(
          new Error("terminating connection due to administrator command"),
        ),
    } as unknown as DatabaseService;
    const repo = new PlatformEarningsRepository(db);

    await expect(
      repo.aggregateByDriver(realDriverId, "today"),
    ).rejects.toMatchObject({
      code: "PLATFORM_EARNINGS_READ_UNAVAILABLE",
      status: 503,
    });
  });

  it("does not broadly swallow an invalid-uuid-syntax error for an unrecognized non-demo, non-uuid identity", async () => {
    const { db } = createUuidStrictDb();
    const repo = new PlatformEarningsRepository(db);

    await expect(
      repo.aggregateByDriver("e2e-ops-001", "today"),
    ).rejects.toMatchObject({
      code: "PLATFORM_EARNINGS_READ_UNAVAILABLE",
      status: 503,
    });
  });
});
