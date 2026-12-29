import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db/database.service";
import { PaymentMethodRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.repository";
import {
  activePaymentProviderName,
  PAYMENT_RUNTIME,
  PaymentMethodService,
} from "../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import { assertPassengerCanBook } from "../../../apps/api/src/modules/passenger-app/payment/booking-payment.guard";
import { PaymentTokenCipher } from "../../../apps/api/src/modules/passenger-app/payment/payment-token-cipher";
import { FakePaymentProvider } from "../../../apps/api/src/modules/passenger-app/payment/fake-payment-provider";
import {
  UnconfiguredPaymentProvider,
  type PaymentProviderPort,
} from "../../../apps/api/src/modules/passenger-app/payment/payment-provider.port";
import type { PaymentRuntime } from "../../../apps/api/src/modules/passenger-app/payment/payment-runtime.config";
import { PassengerBookingRepository } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.repository";
import { PassengerBookingService } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service";
import {
  NOW,
  OWNER,
  PAYMENT_METHOD_ID,
} from "../pax-booking-history-20261009/production-booking-fixture";

const requireApi = createRequire(
  path.resolve(process.cwd(), "apps/api/package.json"),
);
requireApi("reflect-metadata");

const METHOD = PAYMENT_METHOD_ID;
const OTHER_METHOD = "44444444-4444-4444-8444-444444444444";

function makeCipher() {
  return new PaymentTokenCipher(
    JSON.stringify({
      activeKeyId: "unit",
      keys: { unit: randomBytes(32).toString("base64") },
    }),
  );
}

function makeMetadata(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    paymentMethodId: METHOD,
    last4: "0042",
    cardType: "VISA",
    expiryMonth: "12",
    expiryYear: "2099",
    isDefault: true,
    ...overrides,
  };
}

function makeFakeRuntime(): PaymentRuntime {
  return {
    provider: new FakePaymentProvider({ DRTS_ENV: "test" }),
    cipher: makeCipher(),
  };
}

function makeUnconfiguredRuntime(): PaymentRuntime {
  return {
    provider: new UnconfiguredPaymentProvider(),
    cipher: null,
  };
}

function makeEcpayLikeRuntime(): PaymentRuntime {
  const provider: PaymentProviderPort = {
    name: "ecpay",
    available: true,
    sandbox: true,
    capturePassengerContext: true,
    bind: vi.fn(async (credential, key) => ({
      status: "completed" as const,
      card: {
        token: `ecpay.synthetic.${credential}.${key}`,
        last4: "2222",
        cardType: "VISA",
        expiryMonth: "12",
        expiryYear: "2099",
      },
    })),
    unbind: vi.fn(async () => true),
    createBindingSession: vi.fn(async () => ({
      provider: "ecpay" as const,
      merchantToken: "SYNTHETIC_MERCHANT_TOKEN",
      tokenExpireDate: "2099/01/01 12:00:00",
      sandbox: true,
      serverType: "Stage" as const,
      sdkScriptUrl: "https://synthetic-ecpay.invalid/sdk.js",
      approvedActionOrigins: ["https://synthetic-ecpay.invalid"],
    })),
    capture: vi.fn(async (cmd) => ({
      status: "completed" as const,
      providerRef: `ecpay.cap.${cmd.idempotencyKey}`,
    })),
    readCapture: vi.fn(async () => ({ status: "unknown" as const })),
    refund: vi.fn(async (cmd) => ({
      status: "completed" as const,
      providerRef: `ecpay.ref.${cmd.idempotencyKey}`,
    })),
    readRefund: vi.fn(async () => ({ status: "unknown" as const })),
  };
  return { provider, cipher: makeCipher() };
}

function makeRepoHarness(
  reply: (
    sql: string,
    params?: readonly unknown[],
  ) => Record<string, unknown>[],
) {
  const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> =
    [];
  const client = {
    query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT status FROM passenger.accounts")) {
        return { rows: [{ status: "active" }], rowCount: 1 };
      }
      const rows = reply(sql, params);
      return { rows, rowCount: rows.length };
    }),
    release: vi.fn(),
  };
  const db = {
    connect: vi.fn().mockResolvedValue(client),
    query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      calls.push({ sql, params });
      const rows = reply(sql, params);
      return { rows, rowCount: rows.length };
    }),
  } as unknown as DatabaseService;
  return { db, client, calls };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("activePaymentProviderName", () => {
  it("returns provider name only when provider is available and cipher is configured", () => {
    expect(activePaymentProviderName(makeFakeRuntime())).toBe("fake");
    expect(activePaymentProviderName(makeEcpayLikeRuntime())).toBe("ecpay");
    expect(activePaymentProviderName(makeUnconfiguredRuntime())).toBeNull();
    expect(
      activePaymentProviderName({
        provider: makeFakeRuntime().provider,
        cipher: null,
      }),
    ).toBeNull();
    expect(
      activePaymentProviderName({
        provider: { ...makeFakeRuntime().provider, available: false },
        cipher: makeCipher(),
      }),
    ).toBeNull();
    expect(activePaymentProviderName(null)).toBeNull();
    expect(activePaymentProviderName(undefined)).toBeNull();
  });
});

describe("PaymentMethodService active-provider forwarding", () => {
  it("forwards active provider name to list, setDefault, remove, bind, and createBindingSession, while leaving getReceiptDisplay unscoped", async () => {
    const metadata = makeMetadata();
    const repo = {
      list: vi.fn().mockResolvedValue([metadata]),
      findReceiptDisplay: vi.fn().mockResolvedValue("VISA ••••0042"),
      claimBinding: vi.fn().mockResolvedValue({
        idempotencyKey: "pax:bind:test",
        methodId: METHOD,
        completed: null,
      }),
      completeBinding: vi.fn().mockResolvedValue(metadata),
      bindingOutcome: vi.fn(),
      setDefault: vi.fn().mockResolvedValue(metadata),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const runtime = makeEcpayLikeRuntime();
    const service = new PaymentMethodService(
      repo as unknown as PaymentMethodRepository,
      runtime,
    );

    await service.list(OWNER);
    expect(repo.list).toHaveBeenCalledWith(OWNER, "ecpay");

    await service.setDefault(OWNER, METHOD.toUpperCase());
    expect(repo.setDefault).toHaveBeenCalledWith(OWNER, METHOD, "ecpay");

    await service.remove(OWNER, METHOD.toUpperCase());
    expect(repo.remove).toHaveBeenCalledWith(
      OWNER,
      METHOD,
      expect.any(Function),
      "ecpay",
    );

    await service.bind(OWNER, { providerToken: "ecpay_opaque_token_0001" });
    expect(repo.list).toHaveBeenLastCalledWith(OWNER, "ecpay");

    await service.createBindingSession(OWNER, { email: "pax@example.invalid" });
    expect(repo.list).toHaveBeenLastCalledWith(OWNER, "ecpay");

    expect(await service.getReceiptDisplay(OWNER, METHOD)).toBe(
      "VISA ••••0042",
    );
    expect(repo.findReceiptDisplay).toHaveBeenCalledWith(OWNER, METHOD);
  });

  it("forwards null when runtime is unconfigured without calling findReceiptDisplay differently", async () => {
    const repo = {
      list: vi.fn().mockResolvedValue([]),
      findReceiptDisplay: vi.fn().mockResolvedValue("測試卡 ••••0000"),
      setDefault: vi.fn(),
      remove: vi.fn(),
    };
    const service = new PaymentMethodService(
      repo as unknown as PaymentMethodRepository,
      makeUnconfiguredRuntime(),
    );

    await service.list(OWNER);
    expect(repo.list).toHaveBeenCalledWith(OWNER, null);

    await service.setDefault(OWNER, METHOD);
    expect(repo.setDefault).toHaveBeenCalledWith(OWNER, METHOD, null);

    await service.remove(OWNER, METHOD);
    expect(repo.remove).toHaveBeenCalledWith(OWNER, METHOD, undefined, null);

    expect(await service.getReceiptDisplay(OWNER, METHOD)).toBe(
      "測試卡 ••••0000",
    );
    expect(repo.findReceiptDisplay).toHaveBeenCalledWith(OWNER, METHOD);
  });
});

describe("PaymentMethodRepository active-provider SQL scoping", () => {
  it("list(owner, provider) filters by provider and list(owner, null) returns [] after account lock", async () => {
    const h = makeRepoHarness((sql) =>
      sql.includes("FROM passenger.psp_tokens")
        ? [
            {
              payment_method_id: METHOD,
              last4: "2222",
              card_type: "VISA",
              expiry_month: "12",
              expiry_year: "2099",
              is_default: true,
            },
          ]
        : [],
    );
    const repo = new PaymentMethodRepository(h.db);

    const scoped = await repo.list(OWNER, "ecpay");
    expect(scoped).toHaveLength(1);
    const selectCall = h.calls.find((c) =>
      c.sql.includes("FROM passenger.psp_tokens"),
    );
    expect(selectCall?.sql).toContain(
      "FROM passenger.psp_tokens WHERE drts_passenger_id=$1 AND status='active' AND provider=$2",
    );
    expect(selectCall?.params).toEqual([OWNER, "ecpay"]);

    h.calls.length = 0;
    const empty = await repo.list(OWNER, null);
    expect(empty).toEqual([]);
    expect(
      h.calls.some((c) =>
        c.sql.startsWith("SELECT status FROM passenger.accounts"),
      ),
    ).toBe(true);
    expect(h.calls.some((c) => c.sql.includes("passenger.psp_tokens"))).toBe(
      false,
    );
  });

  it("setDefault and remove pass provider filter to requireActive and preserve exact token_envelope FOR UPDATE query", async () => {
    const h = makeRepoHarness((sql) => {
      if (sql.includes("SELECT payment_method_id FROM passenger.psp_tokens")) {
        return [{ payment_method_id: METHOD }];
      }
      if (sql.startsWith("UPDATE passenger.psp_tokens SET is_default=true")) {
        return [
          {
            payment_method_id: METHOD,
            last4: "2222",
            card_type: "VISA",
            expiry_month: "12",
            expiry_year: "2099",
            is_default: true,
          },
        ];
      }
      if (
        sql.includes("SELECT provider,token_envelope FROM passenger.psp_tokens")
      ) {
        return [{ provider: "ecpay", token_envelope: null }];
      }
      return [];
    });
    const repo = new PaymentMethodRepository(h.db);

    await repo.setDefault(OWNER, METHOD, "ecpay");
    const defaultCheck = h.calls.find((c) =>
      c.sql.includes("SELECT payment_method_id FROM passenger.psp_tokens"),
    );
    expect(defaultCheck?.sql).toContain("AND provider=$4");
    expect(defaultCheck?.params).toEqual([METHOD, OWNER, false, "ecpay"]);

    h.calls.length = 0;
    await repo.remove(OWNER, METHOD, async () => {}, "ecpay");
    const removeCheck = h.calls.find((c) =>
      c.sql.includes("SELECT payment_method_id FROM passenger.psp_tokens"),
    );
    expect(removeCheck?.sql).toContain("AND provider=$4");
    expect(removeCheck?.params).toEqual([METHOD, OWNER, true, "ecpay"]);
    expect(
      h.calls.some((c) =>
        c.sql.includes(
          "SELECT provider,token_envelope FROM passenger.psp_tokens\n           WHERE payment_method_id=$1 AND drts_passenger_id=$2 AND status='active' FOR UPDATE",
        ),
      ),
    ).toBe(true);
  });

  it("completeBinding scopes count and default check to provider and clears other providers' default before inserting", async () => {
    const cipher = makeCipher();
    const h = makeRepoHarness((sql) => {
      if (sql.includes("SELECT entity_id,outcome")) {
        return [{ entity_id: METHOD, outcome: "pending" }];
      }
      if (sql.includes("SELECT COUNT(*)::int AS count")) {
        return [{ count: 0 }];
      }
      if (
        sql.includes(
          "SELECT 1 FROM passenger.psp_tokens WHERE drts_passenger_id=$1::varchar AND status='active' AND provider=$2 AND is_default LIMIT 1",
        )
      ) {
        return [];
      }
      if (
        sql.includes("FROM passenger.psp_tokens WHERE payment_method_id=$1")
      ) {
        return [
          {
            payment_method_id: METHOD,
            last4: "2222",
            card_type: "VISA",
            expiry_month: "12",
            expiry_year: "2099",
            is_default: true,
          },
        ];
      }
      return [];
    });
    const repo = new PaymentMethodRepository(h.db);

    const saved = await repo.completeBinding(OWNER, "pax:bind:ecpay", {
      paymentMethodId: METHOD,
      drtsPassengerId: OWNER,
      provider: "ecpay",
      tokenEnvelope: cipher.encrypt("ecpay.token.1", OWNER, METHOD),
      last4: "2222",
      cardType: "VISA",
      expiryMonth: "12",
      expiryYear: "2099",
      isDefault: false,
    });
    expect(saved.isDefault).toBe(true);

    const countCall = h.calls.find((c) =>
      c.sql.includes("SELECT COUNT(*)::int AS count"),
    );
    expect(countCall?.sql).toContain("AND provider=$2");
    expect(countCall?.params).toEqual([OWNER, "ecpay"]);

    const clearIdx = h.calls.findIndex(
      (c) =>
        c.sql.includes("SET is_default=false") &&
        c.sql.includes("provider<>$2"),
    );
    const insertIdx = h.calls.findIndex((c) =>
      c.sql.includes("INSERT INTO passenger.psp_tokens"),
    );
    expect(clearIdx).toBeGreaterThan(-1);
    expect(insertIdx).toBeGreaterThan(clearIdx);
    expect(h.calls[insertIdx]?.params?.[8]).toBe(true);
    const readback = h.calls.find((c) =>
      c.sql.includes("FROM passenger.psp_tokens WHERE payment_method_id=$1"),
    );
    expect(readback?.sql).toContain("AND provider=$3");
    expect(readback?.params).toEqual([METHOD, OWNER, "ecpay"]);
  });
});

describe("assertPassengerCanBook active-provider guard", () => {
  it("checks unpaid rides first and forwards provider filter or rejects null with 404 not_found", async () => {
    const queries: Array<{
      sql: string;
      params: readonly unknown[] | undefined;
    }> = [];
    const client = {
      query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
        queries.push({ sql, params });
        if (sql.startsWith("SELECT status FROM passenger.accounts")) {
          return { rows: [{ status: "active" }], rowCount: 1 };
        }
        if (sql.startsWith("SELECT 1 FROM passenger.booking_histories h")) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as Parameters<typeof assertPassengerCanBook>[0];

    await expect(
      assertPassengerCanBook(client, OWNER, METHOD, "ecpay"),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(queries[1]?.sql).toContain("FROM passenger.booking_histories h");
    expect(queries[2]?.sql).toContain("AND provider=$4");
    expect(queries[2]?.params).toEqual([METHOD, OWNER, false, "ecpay"]);

    queries.length = 0;
    await expect(
      assertPassengerCanBook(client, OWNER, METHOD, null),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(queries[1]?.sql).toContain("FROM passenger.booking_histories h");
    expect(queries.some((q) => q.sql.includes("passenger.psp_tokens"))).toBe(
      false,
    );
  });
});

describe("PassengerBookingRepository & PassengerBookingService DI and replay behavior", () => {
  it("declares @Optional() @Inject(PAYMENT_RUNTIME) metadata on booking repository and service", () => {
    const repoTokens = Reflect.getMetadata(
      "self:paramtypes",
      PassengerBookingRepository,
    ) as Array<{ index: number; param: unknown }> | undefined;
    const serviceTokens = Reflect.getMetadata(
      "self:paramtypes",
      PassengerBookingService,
    ) as Array<{ index: number; param: unknown }> | undefined;
    expect(repoTokens).toEqual(
      expect.arrayContaining([{ index: 1, param: PAYMENT_RUNTIME }]),
    );
    expect(serviceTokens).toEqual(
      expect.arrayContaining([{ index: 6, param: PAYMENT_RUNTIME }]),
    );
  });

  it("uses injected runtime (or PSP_PROVIDER fallback) in commitBooking while keeping replay ahead of the guard", async () => {
    const runtime = makeEcpayLikeRuntime();
    const h = makeRepoHarness((sql) => {
      if (sql.includes("FROM ops.idempotency_records")) {
        return [];
      }
      return [];
    });
    const repo = new PassengerBookingRepository(h.db, runtime);
    const persistRide = vi.fn(async () => {});

    await expect(
      repo.commitBooking(
        OWNER,
        randomUUID(),
        randomUUID(),
        new Date(NOW).toISOString(),
        OTHER_METHOD,
        persistRide,
      ),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(persistRide).not.toHaveBeenCalled();
    const methodLookup = h.calls.find((c) =>
      c.sql.includes("FROM passenger.psp_tokens"),
    );
    expect(methodLookup?.sql).toContain("AND provider=$4");
    expect(methodLookup?.params).toEqual([OTHER_METHOD, OWNER, false, "ecpay"]);

    // Fallback to process.env.PSP_PROVIDER when runtime is omitted.
    h.calls.length = 0;
    vi.stubEnv("PSP_PROVIDER", "fake");
    const envFallbackRepo = new PassengerBookingRepository(h.db);
    await expect(
      envFallbackRepo.commitBooking(
        OWNER,
        randomUUID(),
        randomUUID(),
        new Date(NOW).toISOString(),
        OTHER_METHOD,
        persistRide,
      ),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    const envLookup = h.calls.find((c) =>
      c.sql.includes("FROM passenger.psp_tokens"),
    );
    expect(envLookup?.sql).toContain("AND provider=$4");
    expect(envLookup?.params).toEqual([OTHER_METHOD, OWNER, false, "fake"]);
  });

  it("keeps PassengerBookingService replay ahead of active-provider validation", async () => {
    const existingOrderId = randomUUID();
    const repo = {
      findCompletedBooking: vi.fn().mockResolvedValue(existingOrderId),
      getBookingHistoryOwner: vi.fn().mockResolvedValue(OWNER),
      commitBooking: vi.fn(),
    };
    const multiTaxi = {
      getPassengerRideById: vi
        .fn()
        .mockResolvedValue({ order: { orderId: existingOrderId } }),
      createTrustedPassengerRide: vi.fn(),
    };
    const accounts = {
      transaction: vi.fn(async (cb: (tx: unknown) => unknown) =>
        cb({
          lockAccount: async () => ({
            drtsPassengerId: OWNER,
            displayName: "Pax",
            contactPhone: "0900000000",
          }),
        }),
      ),
    };
    const service = new PassengerBookingService(
      repo as unknown as PassengerBookingRepository,
      multiTaxi as never,
      { findOwnedSnapshot: vi.fn() } as never,
      accounts as never,
      undefined,
      { resolveActiveDevices: vi.fn() } as never,
      makeUnconfiguredRuntime(),
    );

    const replay = await service.createRide(
      OWNER,
      {
        scheduledAt: new Date(NOW + 3600000).toISOString(),
        origin: { lat: 25.04, lng: 121.51, address: "Origin" },
        destination: { lat: 25.06, lng: 121.55, address: "Destination" },
        paymentMethodId: METHOD,
        fareSnapshotId: randomUUID(),
        passengerConfirmedAt: new Date(NOW - 1000).toISOString(),
      },
      "replay-key-1",
    );
    expect(replay.ride.order.orderId).toBe(existingOrderId);
    expect(repo.commitBooking).not.toHaveBeenCalled();
  });
});
