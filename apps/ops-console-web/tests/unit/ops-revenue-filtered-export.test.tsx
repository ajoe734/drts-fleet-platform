// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ApiClient } from "@drts/api-client";
import type {
  DriverTaskRecord,
  MoneyAmount,
  OwnedOrderRecord,
} from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RevenuePage from "../../app/revenue/page";
import { buildRevenueExport } from "../../app/revenue/revenue-export";
import {
  buildRevenueInsights,
  resolveRevenueFilters,
} from "../../lib/ops-analytics";

vi.mock("../../lib/api-client.server", () => ({
  getServerOpsClient: async () =>
    new ApiClient({ baseUrl: "https://ops.test" }),
}));
vi.mock("../../lib/server-locale", () => ({
  getServerLocale: async () => "en",
}));
vi.mock("../../components/ops-assistant", () => ({
  PublishAssistantScope: () => null,
}));
vi.mock("../../components/revenue-auto-refresh", () => ({
  RevenueAutoRefresh: () => null,
}));

// Revenue periods use the host's local midnight. Only serialize after choosing the local time.
const reference = new Date("2026-10-15T12:00:00");
const today = reference.toISOString();
const yesterday = new Date("2026-10-14T12:00:00").toISOString();

function twd(amountMinor: number): MoneyAmount {
  return { currency: "TWD", amountMinor };
}

function insights(
  orders: OwnedOrderRecord[],
  tasks: DriverTaskRecord[],
  query: Record<string, string | string[]>,
) {
  return buildRevenueInsights(
    orders,
    tasks,
    [],
    resolveRevenueFilters(query),
    reference,
  );
}

describe("Ops revenue population for the selected filters", () => {
  it("deduplicates taskId across orders before selecting a vehicle", () => {
    const orders = [
      order("first"),
      order("second", { partnerId: "partner", orderSource: "api" }),
    ];
    const first = task("first", {
      taskId: "shared",
      vehicleId: "A",
      fare: twd(1200),
    });
    const second = task("second", {
      taskId: "shared",
      vehicleId: "B",
      fare: twd(3400),
    });
    const vehicleB = { period: "today", vehicleId: "B" };

    expect(
      insights(orders, [first, second], { period: "today" }),
    ).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 1200,
      vehicles: [{ key: "A", trips: 1, revenueMinor: 1200 }],
      channels: [{ key: "platform", trips: 1, revenueMinor: 1200 }],
    });
    expect(insights(orders, [first, second], vehicleB)).toMatchObject({
      completedTrips: 0,
      totalRevenueMinor: 0,
      vehicles: [],
      channels: [],
    });
    expect(insights(orders, [second, first], vehicleB)).toMatchObject({
      completedTrips: 1,
      partnerTrips: 1,
      totalRevenueMinor: 3400,
      vehicles: [{ key: "B", trips: 1, revenueMinor: 3400 }],
      channels: [{ key: "partner", trips: 1, revenueMinor: 3400 }],
    });
  });

  it("keeps the first completed task per order before selecting a period", () => {
    const orders = [order("shared")];
    const tasks = [
      task("shared", {
        taskId: "cancelled",
        status: "cancelled",
        completedAt: null,
      }),
      task("shared", {
        taskId: "first",
        completedAt: yesterday,
        fare: twd(5600),
      }),
      task("shared", { taskId: "second", completedAt: today, fare: twd(7800) }),
    ];

    expect(insights(orders, tasks, { period: "today" })).toMatchObject({
      completedTrips: 0,
      totalRevenueMinor: 0,
      serviceBuckets: [],
    });
    expect(insights(orders, tasks, { period: "yesterday" })).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 5600,
    });
    expect(insights(orders, tasks, { period: "7d" })).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 5600,
    });
    expect(
      insights(orders, [...tasks].reverse(), { period: "today" }),
    ).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 7800,
    });
  });

  it("joins the first order record before selecting a service bucket", () => {
    const orders = [
      order("shared", {
        serviceBucket: "business_dispatch",
        quotedFare: twd(9100),
      }),
      order("shared", {
        serviceBucket: "standard_taxi",
        quotedFare: twd(2300),
      }),
    ];
    const tasks = [task("shared", { fare: null })];

    expect(
      insights(orders, tasks, {
        period: "today",
        serviceBucket: "standard_taxi",
      }),
    ).toMatchObject({
      completedTrips: 0,
      totalRevenueMinor: 0,
      serviceBuckets: [],
    });
    expect(
      insights(orders, tasks, {
        period: "today",
        serviceBucket: "business_dispatch",
      }),
    ).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 9100,
      serviceBuckets: [
        { key: "business_dispatch", trips: 1, revenueMinor: 9100 },
      ],
    });
  });

  it.each([
    { period: "today", start: "2026-10-15", end: "2026-10-16" },
    { period: "yesterday", start: "2026-10-14", end: "2026-10-15" },
    { period: "7d", start: "2026-10-09", end: "2026-10-16" },
    { period: "30d", start: "2026-09-16", end: "2026-10-16" },
  ])(
    "includes only valid completions in the local $period interval [$start, $end)",
    ({ period, start, end }) => {
      const startMs = new Date(`${start}T00:00:00`).getTime();
      const endMs = new Date(`${end}T00:00:00`).getTime();
      const rows = [
        {
          id: "before",
          completedAt: new Date(startMs - 1).toISOString(),
          fare: twd(100),
        },
        {
          id: "start",
          completedAt: new Date(startMs).toISOString(),
          fare: twd(200),
        },
        {
          id: "last",
          completedAt: new Date(endMs - 1).toISOString(),
          fare: twd(400),
        },
        {
          id: "end",
          completedAt: new Date(endMs).toISOString(),
          fare: twd(800),
        },
        { id: "invalid", completedAt: "invalid-time", fare: twd(1600) },
        { id: "missing", completedAt: null, fare: twd(3200) },
      ];
      const orders = rows.map(({ id }) => order(id));
      const tasks = rows.map(({ id, completedAt, fare }) =>
        task(id, { vehicleId: id, completedAt, fare }),
      );
      const view = buildRevenueExport(
        orders,
        tasks,
        resolveRevenueFilters({ period }),
        reference,
      );
      expect(view.query).toMatchObject({ period, startMs, endMs });
      expect(view.integrity.rowCount).toBe(2);

      expect(insights(orders, tasks, { period })).toMatchObject({
        completedTrips: 2,
        totalRevenueMinor: 600,
        vehicles: [
          { key: "last", trips: 1, revenueMinor: 400 },
          { key: "start", trips: 1, revenueMinor: 200 },
        ],
      });
    },
  );

  it("preserves zero actual fare and uses the quote only for a missing fare in all filtered totals", () => {
    const orders = [
      order("zero", { quotedFare: twd(9900) }),
      order("quoted", { orderSource: "phone", quotedFare: twd(3400) }),
      order("actual", {
        partnerId: "partner",
        orderSource: "api",
        quotedFare: twd(8700),
      }),
      order("other-vehicle"),
      order("other-service", { serviceBucket: "business_dispatch" }),
      order("other-day"),
    ];
    const tasks = [
      task("zero", { fare: twd(0) }),
      task("quoted", { fare: null }),
      task("actual", { fare: twd(12500) }),
      task("other-vehicle", { vehicleId: "B", fare: twd(21000) }),
      task("other-service", { fare: twd(32000) }),
      task("other-day", { completedAt: yesterday, fare: twd(43000) }),
    ];
    const filtered = insights(orders, tasks, {
      period: " today ",
      serviceBucket: " standard_taxi ",
      vehicleId: [" A ", "B"],
    });

    expect(filtered).toMatchObject({
      completedTrips: 3,
      ownedTrips: 2,
      partnerTrips: 1,
      totalRevenueMinor: 15900,
      averageRevenueMinor: 5300,
      serviceBuckets: [
        {
          key: "standard_taxi",
          trips: 3,
          revenueMinor: 15900,
          averageMinor: 5300,
        },
      ],
      vehicles: [
        { key: "A", trips: 3, revenueMinor: 15900, averageMinor: 5300 },
      ],
      channels: [
        { key: "partner", trips: 1, revenueMinor: 12500, averageMinor: 12500 },
        { key: "phone", trips: 1, revenueMinor: 3400, averageMinor: 3400 },
        { key: "platform", trips: 1, revenueMinor: 0, averageMinor: 0 },
      ],
    });
  });
});

function task(
  orderId: string,
  overrides: Partial<DriverTaskRecord>,
): DriverTaskRecord {
  return {
    orderId,
    taskId: `task-${orderId}`,
    dispatchJobId: `job-${orderId}`,
    assignmentId: `assignment-${orderId}`,
    driverId: "driver",
    vehicleId: "A",
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    status: "completed",
    acceptedAt: null,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: today,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
    ...overrides,
  };
}

function order(
  orderId: string,
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  return {
    orderId,
    orderNo: `order-${orderId}`,
    orderSource: "app",
    orderDomain: "owned",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    status: "completed",
    pickup: { address: "Pickup" },
    dropoff: { address: "Dropoff" },
    passenger: { name: "Test", phone: "" },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: null,
    recordingId: null,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: null,
    onsiteContact: null,
    costCenter: null,
    vehiclePreference: null,
    benefitReference: null,
    direction: null,
    flightNo: null,
    terminal: null,
    luggageCount: null,
    notes: null,
    fixedPrice: false,
    quotedFare: null,
    quotedFareSource: null,
    quotedFareRuleVersion: null,
    manualFareOverride: null,
    exceptionHold: null,
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    approvalState: "not_required",
    approvalRequestIds: [],
    complianceFlags: [],
    cancelledAt: null,
    cancelReason: null,
    reservationHoldStatus: "none",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    dispatchAttemptCount: 1,
    lastDispatchFailureReason: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
    createdAt: today,
    updatedAt: today,
    ...overrides,
  };
}

describe("Ops revenue download from the rendered page", () => {
  const filters = {
    period: "today",
    serviceBucket: "standard_taxi",
    vehicleId: "A & B",
  } as const;
  const orders = [
    order("zero", { tenantId: "tenant-a", quotedFare: twd(9900) }),
    order("quote", { tenantId: "tenant-b", quotedFare: twd(3400) }),
    order("excluded"),
    order("additional"),
  ];
  const csv = "tenantId,fare\r\n租戶甲,0.00\r\n租戶乙,34.00";
  const createUrl = vi.fn<(file: Blob) => string>(() => "blob:revenue");
  const revokeUrl = vi.fn();
  const initialCreate = URL.createObjectURL;
  const initialRevoke = URL.revokeObjectURL;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(reference);
    vi.stubEnv("NEXT_PUBLIC_API_URL", "/control-plane-proxy");
    URL.createObjectURL = createUrl;
    URL.revokeObjectURL = revokeUrl;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    URL.createObjectURL = initialCreate;
    URL.revokeObjectURL = initialRevoke;
    vi.clearAllMocks();
  });

  async function openPage(
    options: {
      descriptor?: "denied" | "failed";
      downloadStatus?: number;
      fare?: MoneyAmount | null;
      taskFailure?: boolean;
    } = {},
  ) {
    const tasks = [
      task("zero", { vehicleId: filters.vehicleId, fare: twd(0) }),
      task("quote", { vehicleId: filters.vehicleId, fare: null }),
      task("excluded", { vehicleId: "C", fare: twd(12300) }),
    ];
    if ("fare" in options)
      tasks.push(
        task("additional", {
          vehicleId: filters.vehicleId,
          fare: options.fare,
        }),
      );
    const transport = vi.fn<
      (path: string, init?: RequestInit) => Promise<Response>
    >(async (path) => {
      const url = new URL(path, "https://ops.test");
      switch (url.pathname) {
        case "/api/orders":
          return Response.json({ data: { items: orders } });
        case "/api/driver/tasks":
          return options.taskFailure
            ? new Response(null, { status: 503 })
            : Response.json({ data: { items: tasks } });
        case "/api/ops/revenue/export/descriptor":
          if (options.descriptor === "failed")
            return new Response(null, { status: 502 });
          return Response.json({
            data: {
              action: "export",
              enabled: !options.descriptor,
              risk_level: "medium",
              ...(options.descriptor
                ? { disabled_reason_code: "ops_revenue_role_required" }
                : {}),
            },
          });
        case "/control-plane-proxy/ops/revenue/export":
          if (options.downloadStatus)
            return new Response(null, { status: options.downloadStatus });
          return new Response(csv, {
            headers: { "Content-Type": "text/csv; charset=utf-8" },
          });
        default:
          return Response.json({ data: { items: [] } });
      }
    });
    vi.stubGlobal("fetch", transport);
    render(
      await RevenuePage({
        searchParams: Promise.resolve({
          ...filters,
          tab: "channel",
          vehicleId: [" A & B ", "C"],
          tenantId: "ignored",
        }),
      }),
    );
    const button = screen.getByRole("button", {
      name: "Export",
    }) as HTMLButtonElement;
    return { button, transport, tasks };
  }

  it(
    "downloads the API bytes and passes the exact normalized selection through the Ops proxy",
    { timeout: 15000 },
    async () => {
      const click = vi
        .spyOn(HTMLAnchorElement.prototype, "click")
        .mockImplementation(() => {});
      const { button, transport, tasks } = await openPage();
      expect(button.disabled).toBe(false);
      expect(screen.getByText("2 / 2")).toBeTruthy();
      expect(screen.getAllByText("$34").length).toBeGreaterThanOrEqual(2);
      fireEvent.click(button);
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      const [path, init] = transport.mock.calls.at(-1)!;
      const url = new URL(path, "https://ops.test");
      expect(url.pathname).toBe("/control-plane-proxy/ops/revenue/export");
      const { query } = buildRevenueExport(orders, tasks, filters, reference);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        ...filters,
        referenceMs: String(reference.getTime()),
        startMs: String(query.startMs),
        endMs: String(query.endMs),
        snapshot: query.snapshot,
      });
      expect(init).toMatchObject({
        method: "GET",
        cache: "no-store",
        redirect: "error",
      });
      expect(await createUrl.mock.calls[0]![0].text()).toBe(csv);
      expect(click.mock.instances[0]).toMatchObject({
        download: "ops-revenue-today.csv",
        href: "blob:revenue",
      });
      expect(revokeUrl).toHaveBeenCalledWith("blob:revenue");
    },
  );

  it.each([
    { descriptor: "denied" },
    { descriptor: "failed" },
    { taskFailure: true },
  ] as const)(
    "disables the export when permission or data is unavailable %j",
    async (options) => {
      const { button, transport } = await openPage(options);
      expect(button.disabled).toBe(true);
      expect(button.parentElement?.title).toMatch(
        "descriptor" in options && options.descriptor === "denied"
          ? /finance reviewer/
          : /unavailable/,
      );
      fireEvent.click(button);
      expect(
        transport.mock.calls.some(([path]) => path.includes("/export?")),
      ).toBe(false);
    },
  );

  it.each([null, { currency: "USD", amountMinor: 1200 }])(
    "withholds monetary totals for incomplete or mixed fares %j",
    async (fare) => {
      const { button } = await openPage({ fare });
      expect(button.disabled).toBe(false);
      expect(screen.getByText("3 / 3")).toBeTruthy();
      expect(
        screen.getByText(/Mixed currencies or missing fares/),
      ).toBeTruthy();
      expect(screen.queryByText(/\$(34|46)/)).toBeNull();
    },
  );

  it.each([
    [403, /finance reviewer/],
    [409, /Trip details have changed/],
    [502, /unavailable/],
  ] as const)(
    "surfaces a failed download (%i) without saving an error response",
    async (downloadStatus, message) => {
      const { button } = await openPage({ downloadStatus });
      fireEvent.click(button);
      expect((await screen.findByRole("alert")).textContent).toMatch(message);
      expect(createUrl).not.toHaveBeenCalled();
    },
  );
});
