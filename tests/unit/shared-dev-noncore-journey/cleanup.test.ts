import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clientFromEnvironment,
  emptyLedger,
  LedgerStore,
  runCleanup,
  type Ledger,
} from "../../e2e/shared-dev-noncore-journey/cleanup";
import { SecretGuard } from "../../e2e/shared-dev-noncore-journey/evidence";
import {
  SharedDevClient,
  type Data,
} from "../../e2e/shared-dev-noncore-journey/supply";

const TENANT = "10000000-0000-0000-0000-000000000201";
const site = (role: string) => `https://${role}.fake.run.app`;
const ROLES = ["api", "admin", "ops", "partner", "tenant"] as const;
const perRole = (value: (role: string) => string) =>
  Object.fromEntries(ROLES.map((role) => [role, value(role)])) as Record<
    (typeof ROLES)[number],
    string
  >;

type Answer = { status?: number; data?: unknown; code?: string };
type Handler = (call: { body: Data; bearer: string }) => Answer | undefined;

const plannedArea = {
  areaCode: "SIM_NONCORE_CITY_RUN",
  geometry: { type: "circle", center: { lat: 25, lng: 121 }, radiusMeters: 9 },
  effectiveUntil: "2026-12-25T02:00:00.000Z",
  metadata: { fixture: true },
};

/** State one finished journey leaves on the API, plus per-route faults. */
class LeftBehind {
  sha = "a".repeat(40);
  active = new Set([
    "admin-token",
    "ops-token",
    "tenant-token",
    "device-token",
  ]);
  keys = [
    { keyId: "key-fleet", slug: "sim-fleet", status: "active" },
    { keyId: "key-travel", slug: "sim-travel", status: "active" },
  ];
  entries = [
    { entrySlug: "sim-fleet", status: "active", activeFlag: true },
    { entrySlug: "sim-travel", status: "active", activeFlag: true },
  ];
  orders: Data[] = [
    {
      orderId: "order-done",
      partnerEntrySlug: "sim-travel",
      status: "completed",
    },
    {
      orderId: "order-open",
      partnerEntrySlug: "sim-travel",
      status: "created",
    },
  ];
  /** As in production once a booking is too close to its trip. */
  closedForCancel: "no" | "waiting" | "assigned" = "no";
  /** Lives 30 days, so it can outlast the device's access token. */
  refreshable = true;
  offline = false;
  products: Data[] = [
    {
      serviceProductId: "SVP-1",
      serviceProductType: "credit_card_airport_transfer",
      active: true,
      timing: "reservation",
      updatedAt: "t1",
    },
    {
      serviceProductId: "SVP-2",
      serviceProductType: "travel_agency_transfer",
      active: true,
      timing: "reservation",
      updatedAt: "t1",
    },
  ];
  areas: Data[] = [
    { ...plannedArea, serviceAreaId: "area-own", status: "active" },
    { ...plannedArea, areaCode: "OTHER", serviceAreaId: "x", status: "active" },
  ];
  calls: string[] = [];
  faults: Record<string, Handler> = {};

  readonly fetcher = (async (input: URL, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const key = `${init.method} ${input.pathname}`;
    this.calls.push(key);
    const call = {
      body: init.body ? (JSON.parse(String(init.body)) as Data) : {},
      bearer: (headers.Authorization ?? "").replace("Bearer ", ""),
    };
    const answer = this.faults[key]?.(call) ??
      this.answer(key, call) ?? { status: 404, code: "FAKE_ROUTE_MISSING" };
    return new Response(
      JSON.stringify(
        answer.code
          ? { error: { code: answer.code } }
          : { data: answer.data ?? {} },
      ),
      {
        status: answer.status ?? (init.method === "POST" ? 201 : 200),
        headers: { "x-drts-candidate-sha": this.sha },
      },
    );
  }) as unknown as typeof fetch;

  private answer(
    key: string,
    { body, bearer }: { body: Data; bearer: string },
  ): Answer | undefined {
    let m: RegExpMatchArray | null;
    if (key === "GET /api/auth/session")
      return this.active.has(bearer)
        ? { data: { active: true, identity: identityOf(bearer) } }
        : { status: 401, code: "SESSION_REVOKED" };
    if (key === "POST /control-plane-proxy/auth/token") {
      this.active.add("admin-token-2");
      return { data: { token: "admin-token-2" } };
    }
    if (key === "POST /api/auth/sessions/revoke")
      return this.active.delete(bearer)
        ? {}
        : { status: 401, code: "SESSION_REVOKED" };
    if (key === "POST /api/auth/driver/device/invite/revoke") {
      this.active.delete("device-token");
      this.refreshable = false;
      return { data: { revoked: true } };
    }
    if (key === "POST /api/auth/driver/device/refresh")
      return this.refreshable
        ? { data: { accessToken: "device-token-2" } }
        : { status: 401, code: "DRIVER_DEVICE_REFRESH_INVALID" };
    if (/work-state$/.test(key)) {
      this.offline = body.workState === "offline";
      return {};
    }
    if (key === "POST /api/identity/step-up-proofs")
      return {
        data: {
          required: true,
          actionId: body.path.endsWith("/revoke")
            ? "platform:partner-credentials:revoke"
            : "platform:partner-entries:deactivate",
          stepUpReference: "fake-step-up",
        },
      };
    if (key === "GET /api/platform-admin/partner-entries")
      return { data: { items: this.entries } };
    if ((m = key.match(/^GET .*partner-entries\/([^/]+)\/credentials$/)))
      return this.entries.some((e) => e.entrySlug === m![1])
        ? { data: { items: this.keys.filter((k) => k.slug === m![1]) } }
        : { status: 404, code: "PARTNER_ENTRY_NOT_FOUND" };
    if ((m = key.match(/credentials\/([^/]+)\/revoke$/))) {
      this.keys.find((k) => k.keyId === m![1])!.status = "revoked";
      return {};
    }
    if ((m = key.match(/partner-entries\/([^/]+)\/deactivate$/))) {
      Object.assign(this.entries.find((e) => e.entrySlug === m![1])!, {
        status: "inactive",
        activeFlag: false,
      });
      return {};
    }
    if (key === "GET /api/admin/service-products")
      return { data: { items: this.products } };
    if ((m = key.match(/^PUT .*service-products\/([^/]+)$/))) {
      const product = this.products.find(
        (item) => item.serviceProductId === m![1],
      )!;
      Object.assign(product, body, { updatedAt: "t2" });
      return { data: { resourceId: m[1] } };
    }
    if (key === "GET /api/service-area/definitions")
      return { data: { serviceAreas: this.areas } };
    if ((m = key.match(/service-areas\/([^/]+)\/retire$/))) {
      const area = this.areas.find((item) => item.serviceAreaId === m![1])!;
      Object.assign(area, { status: "retired", effectiveUntil: "now" });
      return { data: { serviceArea: area } };
    }
    if (key === "POST /api/partner/ingress/handoff")
      return {
        data: {
          accessToken: "rider-token",
          identity: {
            realm: "partner",
            actorType: "referral_passenger",
            tenantId: TENANT,
            partnerEntrySlug: body.entrySlug,
          },
        },
      };
    if (key === "GET /api/partner/bookings")
      return {
        data: {
          items: this.orders,
          pagination: { totalPages: 1, totalItems: this.orders.length },
        },
      };
    if (
      (m = key.match(
        /orders\/([^/]+?)(\/cancel|\/redispatch|\/resolve-exception-hold)?$/,
      ))
    ) {
      const order = this.orders.find((item) => item.orderId === m![1])!;
      if (m[2] === "/cancel" && this.closedForCancel !== "no")
        return { status: 409, code: "ORDER_NOT_CANCELABLE" };
      if (m[2] === "/redispatch") {
        if (this.closedForCancel === "assigned")
          return { status: 409, code: "INVALID_HOLD_TRANSITION" };
        order.status = this.offline ? "exception_hold" : "preassigned";
      } else if (m[2]) order.status = "cancelled";
      return { data: order };
    }
    return undefined;
  }
}
const identityOf = (bearer: string) => ({
  sessionId: `${bearer}-id`,
  ...(bearer.startsWith("admin")
    ? { realm: "platform", actorType: "platform_admin" }
    : {}),
});

const ledger = (change: (state: Ledger) => void = () => undefined) => {
  const state = emptyLedger("sim-run", TENANT);
  state.sessions = (["admin", "ops", "tenant"] as const).map((role) => ({
    role,
    token: `${role}-token`,
    sessionId: `${role}-token-id`,
  }));
  state.entries = [
    {
      entrySlug: "sim-fleet",
      kind: "fleet",
      keyId: "key-fleet",
      apiKey: "fake-api-key-fleet",
      partnerUserRefs: [],
    },
    {
      entrySlug: "sim-travel",
      kind: "travel",
      keyId: "key-travel",
      apiKey: "fake-api-key-travel",
      partnerUserRefs: ["SIM-rider"],
    },
  ];
  state.drivers = [{ driverId: "driver-one" }];
  state.devices = [
    {
      driverId: "driver-one",
      deviceId: "device-one",
      activationToken: "fake-activation",
      token: "device-token",
      refreshToken: "device-refresh-token",
    },
  ];
  state.orders = [
    { orderId: "order-done", bookingId: "b1", entrySlug: "sim-travel" },
  ];
  const after = new LeftBehind().products[1]!;
  state.products = [
    {
      serviceProductType: "travel_agency_transfer",
      serviceProductId: "SVP-2",
      before: { ...after, active: false, updatedAt: "t0" },
      change: { active: true, timing: "reservation" },
      after,
    },
  ];
  state.areas = [{ serviceAreaId: "area-own", planned: plannedArea }];
  change(state);
  return new LedgerStore(state, null);
};
const clean = async (
  left: LeftBehind,
  store = ledger(),
  options: Parameters<typeof runCleanup>[2] = {},
) => {
  const client = new SharedDevClient(
    perRole(site),
    null,
    perRole((r) => `id-${r}`),
    {
      secrets: new SecretGuard(() => undefined),
      fetcher: left.fetcher,
    },
  );
  const receipt = await runCleanup(client, store, options);
  return {
    receipt,
    problems: receipt.steps.filter((step) => step.code),
    result: (step: string, ref: string) =>
      receipt.steps.find((item) => item.step === step && item.ref === ref)
        ?.result,
  };
};

describe("complete cleanup", () => {
  it("ends every order, key, entry, device and session and reads each back", async () => {
    const left = new LeftBehind();
    const { receipt, result } = await clean(left);
    expect(receipt.result).toBe("clean");
    expect(left.orders.map((item) => item.status)).toEqual([
      "completed",
      "cancelled",
    ]);
    expect(result("order-terminal", "order-done")).toBe("already_done");
    // Known only to the API: the page never returned this order's id.
    expect(result("order-terminal", "order-open")).toBe("done");
    expect(left.keys.every((key) => key.status === "revoked")).toBe(true);
    expect(left.entries.every((entry) => !entry.activeFlag)).toBe(true);
    expect([...left.active]).toEqual([]);
    expect(left.products.map((item) => item.active)).toEqual([true, false]);
    expect(left.areas.map((item) => item.status)).toEqual([
      "retired",
      "active",
    ]);
    expect(receipt.settings).toMatchObject([
      {
        ref: "travel_agency_transfer",
        action: "enabled",
        before: { active: false },
        during: { active: true },
        readback: { active: false },
        restored: true,
        remains: null,
      },
      {
        ref: "SIM_NONCORE_CITY_RUN",
        action: "created",
        before: null,
        readback: { status: "retired" },
        restored: true,
      },
    ]);
    // Access ends before the settings go back.
    expect(
      receipt.steps
        .map(({ step }) => step)
        .filter((step) => /^(entry|area|product)/.test(step)),
    ).toEqual([
      "entry-deactivated",
      "entry-deactivated",
      "area-retired",
      "product-restored",
    ]);
    // Admin is needed by all other steps, so it goes last.
    expect(receipt.steps.at(-1)).toEqual({
      step: "session-revoked",
      ref: "admin",
      result: "done",
    });
  });

  it("changes nothing the second time", async () => {
    const left = new LeftBehind();
    const store = ledger();
    await clean(left, store);
    left.active.add("admin-token").add("ops-token");
    const { receipt } = await clean(left, store);
    expect(receipt.result).toBe("clean");
    expect(
      receipt.steps.filter(
        ({ step, result }) =>
          !["session-revoked", "driver-offline", "device-revoked"].includes(
            step,
          ) && result !== "already_done",
      ),
    ).toEqual([]);
  });

  it("has nothing to do when the run stopped before its first session", async () => {
    const left = new LeftBehind();
    const { receipt } = await clean(
      left,
      new LedgerStore(emptyLedger("sim-run", TENANT), null),
    );
    expect(receipt).toEqual({ result: "clean", steps: [], settings: [] });
    expect(left.calls).toEqual([]);
  });

  it("signs in again when the journey's Admin session has ended", async () => {
    const left = new LeftBehind();
    left.active.delete("admin-token");
    const { receipt, result } = await clean(left);
    expect(receipt.result).toBe("clean");
    expect(result("session-ready", "admin")).toBe("done");
    expect(left.active.size).toBe(0);
  });

  it("revokes an invitation no device has used", async () => {
    const left = new LeftBehind();
    const { receipt } = await clean(
      left,
      ledger((state) => {
        state.devices[0]!.token = null;
        state.devices[0]!.refreshToken = null;
      }),
    );
    expect(receipt.result).toBe("clean");
    expect(left.calls).toContain("POST /api/auth/driver/device/invite/revoke");
    expect(left.calls).not.toContain("POST /api/auth/driver/device/refresh");
  });

  it("ends a device whose access token has already expired", async () => {
    const left = new LeftBehind();
    left.active.delete("device-token");
    const { receipt, result } = await clean(left);
    expect(receipt.result).toBe("clean");
    expect(result("device-revoked", "device-one")).toBe("done");
    expect(left.refreshable).toBe(false);
  });

  it("accepts an entry whose creation never arrived", async () => {
    const left = new LeftBehind();
    left.entries = left.entries.filter((e) => e.entrySlug !== "sim-fleet");
    const { receipt, result } = await clean(left);
    expect(receipt.result).toBe("clean");
    expect(result("credentials-revoked", "sim-fleet")).toBe("absent");
    expect(result("entry-deactivated", "sim-fleet")).toBe("absent");
  });

  it("revokes a key whose issue answer was lost", async () => {
    const left = new LeftBehind();
    left.keys.push({ keyId: "key-lost", slug: "sim-fleet", status: "active" });
    await clean(left);
    expect(left.keys.at(-1)!.status).toBe("revoked");
  });

  it("cancels an order in exception hold through its own route", async () => {
    const left = new LeftBehind();
    left.orders[1]!.status = "exception_hold";
    expect((await clean(left)).receipt.result).toBe("clean");
    expect(left.calls).toContain(
      "POST /api/orders/order-open/resolve-exception-hold",
    );
    expect(left.calls).not.toContain("POST /api/orders/order-open/cancel");
  });

  it("takes back the vehicle of a booking too late to cancel", async () => {
    const left = new LeftBehind();
    left.closedForCancel = "waiting";
    const { receipt, result } = await clean(left);
    expect(receipt.result).toBe("clean");
    expect(result("order-terminal", "order-open")).toBe("done");
    expect(left.orders[1]!.status).toBe("cancelled");
    // The run's own driver must be gone, or the order finds the vehicle again.
    const at = (call: string) =>
      left.calls.findIndex((item) => item.endsWith(call));
    expect(at("/work-state")).toBeGreaterThan(-1);
    expect(at("/work-state")).toBeLessThan(at("/redispatch"));
  });
});

describe("failed cleanup", () => {
  const revoke =
    "POST /api/platform-admin/partner-entries/sim-fleet/credentials/key-fleet/revoke";

  it("is incomplete, names the step and still does all the others", async () => {
    const left = new LeftBehind();
    left.faults[revoke] = () => ({ status: 503, code: "UNAVAILABLE" });
    const { receipt, problems } = await clean(left);
    expect(receipt.result).toBe("incomplete");
    expect(problems).toEqual([
      {
        step: "credentials-revoked",
        ref: "sim-fleet",
        result: "failed",
        code: "UNAVAILABLE",
      },
    ]);
    expect(left.calls.filter((call) => call === revoke)).toHaveLength(2);
    expect(left.keys[1]!.status).toBe("revoked");
    expect(left.entries.every((entry) => !entry.activeFlag)).toBe(true);
    expect([...left.active]).toEqual([]);
  });

  it("repeats a step once after a server or network fault", async () => {
    for (const fault of [
      (): Answer => ({ status: 502, code: "BAD_GATEWAY" }),
      (): Answer => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const left = new LeftBehind();
      left.faults[revoke] = () => {
        delete left.faults[revoke];
        return fault();
      };
      expect((await clean(left)).receipt.result).toBe("clean");
    }
  });

  it("reports every Admin step when Admin cannot sign in again", async () => {
    const left = new LeftBehind();
    left.active.delete("admin-token");
    left.faults["POST /control-plane-proxy/auth/token"] = () => ({
      status: 403,
      code: "ACCESS_DENIED",
    });
    const { receipt, problems, result } = await clean(left);
    expect(receipt.result).toBe("incomplete");
    expect(problems.map(({ step, code }) => `${step} ${code}`)).toEqual([
      "session-ready ACCESS_DENIED",
      "driver-offline CLEANUP_SESSION_MISSING",
      "device-revoked CLEANUP_SESSION_MISSING",
      ...["fleet", "travel"].flatMap(() => [
        "credentials-revoked CLEANUP_SESSION_MISSING",
        "entry-deactivated CLEANUP_SESSION_MISSING",
      ]),
      "area-retired CLEANUP_SESSION_MISSING",
      "product-restored CLEANUP_SESSION_MISSING",
    ]);
    expect(receipt.settings.map((item) => item.restored)).toEqual([
      false,
      false,
    ]);
    // What does not need Admin is still done.
    expect(result("order-terminal", "order-open")).toBe("done");
    expect(result("session-revoked", "ops")).toBe("done");
  });

  it("names an assigned order, which the API cannot end, once", async () => {
    const left = new LeftBehind();
    left.closedForCancel = "assigned";
    const { receipt, problems, result } = await clean(left);
    expect(receipt.result).toBe("incomplete");
    expect(problems).toEqual([
      {
        step: "order-terminal",
        ref: "order-open",
        result: "failed",
        code: "INVALID_HOLD_TRANSITION",
      },
    ]);
    // A refusal is not repeated, and it keeps nothing else alive.
    expect(
      left.calls.filter((call) => /\/(cancel|redispatch)$/.test(call)),
    ).toHaveLength(2);
    expect(result("device-revoked", "device-one")).toBe("done");
    expect([...left.active]).toEqual([]);
  });

  it("leaves an order that another vehicle could take to its owner", async () => {
    const left = new LeftBehind();
    left.closedForCancel = "waiting";
    left.faults["POST /api/regulatory-registry/drivers/driver-one/work-state"] =
      () => ({});
    expect((await clean(left)).problems).toEqual([
      {
        step: "order-terminal",
        ref: "order-open",
        result: "failed",
        code: "CLEANUP_ORDER_STILL_OPEN",
      },
    ]);
  });

  it("does not take an unused invitation for revoked", async () => {
    const left = new LeftBehind();
    left.faults["POST /api/auth/driver/device/invite/revoke"] = () => ({
      data: { revoked: false },
    });
    const unused = ledger((state) => {
      Object.assign(state.devices[0]!, { token: null, refreshToken: null });
    });
    expect((await clean(left, unused)).problems).toEqual([
      {
        step: "device-revoked",
        ref: "device-one",
        result: "failed",
        code: "CLEANUP_DEVICE_STILL_ACTIVE",
      },
    ]);
  });

  it("tries no other route after a different refusal", async () => {
    const left = new LeftBehind();
    left.faults["POST /api/orders/order-open/cancel"] = () => ({
      status: 409,
      code: "REDISPATCH_ASSIGNMENT_ALREADY_CLOSED",
    });
    expect((await clean(left)).problems[0]!.code).toBe(
      "REDISPATCH_ASSIGNMENT_ALREADY_CLOSED",
    );
    expect(left.calls.some((call) => call.endsWith("/redispatch"))).toBe(false);
  });

  it.each([
    [revoke, "CLEANUP_CREDENTIAL_STILL_ACTIVE"],
    [
      "POST /api/platform-admin/partner-entries/sim-fleet/deactivate",
      "CLEANUP_ENTRY_STILL_ACTIVE",
    ],
    ["POST /api/orders/order-open/cancel", "CLEANUP_ORDER_STILL_OPEN"],
    [
      "POST /api/auth/driver/device/invite/revoke",
      "CLEANUP_DEVICE_STILL_ACTIVE",
    ],
    [
      "POST /api/service-area/admin/service-areas/area-own/retire",
      "CLEANUP_AREA_STILL_ACTIVE",
    ],
    ["PUT /api/admin/service-products/SVP-2", "CLEANUP_PRODUCT_NOT_RESTORED"],
  ])(
    "does not believe an accepted %s without its effect",
    async (key, code) => {
      const left = new LeftBehind();
      left.faults[key] = () => ({ data: {} });
      const { receipt, problems } = await clean(left);
      expect(receipt.result).toBe("incomplete");
      expect(problems.map((step) => step.code)).toEqual([code]);
    },
  );

  it.each([
    ["an active token", (left: LeftBehind) => (left.refreshable = false)],
    [
      "a renewable device",
      (left: LeftBehind) => left.active.delete("device-token"),
    ],
  ])("does not believe a revoked device with %s", async (_name, change) => {
    const left = new LeftBehind();
    change(left);
    left.faults["POST /api/auth/driver/device/invite/revoke"] = () => ({
      data: { revoked: true },
    });
    const { problems } = await clean(left);
    expect(problems.map((step) => step.code)).toEqual([
      "CLEANUP_DEVICE_STILL_ACTIVE",
    ]);
  });

  it("does not believe a session that stays active", async () => {
    const left = new LeftBehind();
    left.faults["POST /api/auth/sessions/revoke"] = () => ({ data: {} });
    const { problems } = await clean(left);
    expect(problems.map(({ ref, code }) => `${ref} ${code}`)).toEqual(
      ["tenant", "ops", "admin"].map(
        (role) => `${role} CLEANUP_SESSION_STILL_ACTIVE`,
      ),
    );
  });

  it.each([
    ["an order of another entry", { partnerEntrySlug: "somebody-else" }],
    ["another order than the one it asked for", { orderId: "other-order" }],
  ])("never cancels %s", async (_name, change) => {
    const left = new LeftBehind();
    left.faults["GET /api/orders/order-open"] = () => ({
      data: { ...left.orders[1]!, ...change },
    });
    const { problems } = await clean(left);
    expect(problems.map((step) => step.code)).toEqual([
      "CLEANUP_ORDER_NOT_OWN",
    ]);
    expect(left.orders[1]!.status).toBe("created");
    expect(left.calls.some((call) => call.endsWith("order-open/cancel"))).toBe(
      false,
    );
  });

  it.each<[string, (left: LeftBehind) => unknown, string, string]>([
    [
      "a product with another value",
      (left) => (left.products[1]!.timing = "realtime"),
      "product-restored",
      "CLEANUP_PRODUCT_CHANGED_BY_OTHERS",
    ],
    [
      "a product that was saved again unchanged",
      (left) => (left.products[1]!.updatedAt = "t9"),
      "product-restored",
      "CLEANUP_PRODUCT_CHANGED_BY_OTHERS",
    ],
    [
      "an area with another end",
      (left) => (left.areas[0]!.effectiveUntil = null),
      "area-retired",
      "CLEANUP_AREA_CHANGED_BY_OTHERS",
    ],
    [
      "a product that is no longer listed",
      (left) => left.products.pop(),
      "product-restored",
      "CLEANUP_PRODUCT_NOT_FOUND",
    ],
    [
      "an area that is no longer listed",
      (left) => left.areas.shift(),
      "area-retired",
      "CLEANUP_AREA_NOT_FOUND",
    ],
  ])("leaves %s alone and names it", async (_name, change, step, code) => {
    const left = new LeftBehind();
    change(left);
    const { products, areas } = structuredClone({
      products: left.products,
      areas: left.areas,
    });
    const { receipt, problems } = await clean(left);
    expect(receipt.result).toBe("incomplete");
    expect(problems.map((item) => [item.step, item.code])).toEqual([
      [step, code],
    ]);
    const product = step === "product-restored";
    const failed = receipt.settings.filter((item) => !item.restored);
    expect(failed.map((item) => item.ref)).toEqual([
      product ? "travel_agency_transfer" : "SIM_NONCORE_CITY_RUN",
    ]);
    if (product) expect(left.products).toEqual(products);
    else expect(left.areas).toEqual(areas);
    // The receipt shows the value that stays, and nothing else is kept back.
    expect(failed[0]!.readback).toEqual(
      code.endsWith("NOT_FOUND")
        ? null
        : product
          ? products[1]
          : expect.objectContaining({ effectiveUntil: null }),
    );
    expect([...left.active]).toEqual([]);
  });

  it("restores once when the answer to the restore is lost", async () => {
    const left = new LeftBehind();
    for (const [route, change] of [
      [
        "PUT /api/admin/service-products/SVP-2",
        () => Object.assign(left.products[1]!, { active: false }),
      ],
      [
        "POST /api/service-area/admin/service-areas/area-own/retire",
        () => (left.areas[0]!.status = "retired"),
      ],
    ] as const)
      left.faults[route] = () => {
        change();
        throw new TypeError("fetch failed");
      };
    const { receipt, result } = await clean(left);
    expect(receipt.result).toBe("clean");
    expect(result("product-restored", "travel_agency_transfer")).toBe(
      "already_done",
    );
    expect(receipt.settings.map((item) => item.restored)).toEqual([true, true]);
    expect(
      left.calls.filter((call) => /\/retire$|^PUT /.test(call)),
    ).toHaveLength(2);
  });

  it("does not take somebody else's new product for its own", async () => {
    const left = new LeftBehind();
    // This run's own creation was refused: the type was already there.
    const store = ledger((state) => {
      Object.assign(state.products[0]!, {
        serviceProductId: null,
        before: null,
        change: { active: true, description: "SIM this run" },
        after: null,
      });
    });
    expect((await clean(left, store)).problems.map(({ code }) => code)).toEqual(
      ["CLEANUP_PRODUCT_CHANGED_BY_OTHERS"],
    );
    expect(left.products[1]!.active).toBe(true);
  });

  it("reports the steps its time budget left out", async () => {
    let clock = 0;
    const left = new LeftBehind();
    const { receipt, problems } = await clean(left, ledger(), {
      budgetMs: 5,
      now: () => (clock += 1),
    });
    expect(receipt.result).toBe("incomplete");
    expect(problems.length).toBeGreaterThan(0);
    for (const step of problems)
      expect(step).toMatchObject({ result: "not_run", code: "CLEANUP_BUDGET" });
  });

  it("still revokes everything after another version was deployed", async () => {
    const left = new LeftBehind();
    left.sha = "b".repeat(40);
    expect((await clean(left)).receipt.result).toBe("clean");
    expect(left.active.size).toBe(0);
  });
});

describe("private ledger and command", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "noncore-cleanup-"));
  });
  afterEach(() => rm(directory, { recursive: true }));

  it("is on disk before the next request, readable by its owner only", async () => {
    const path = join(directory, "private", "ledger.json");
    expect(await LedgerStore.load(path)).toBeNull();
    const store = new LedgerStore(emptyLedger("sim-run", TENANT), path);
    await store.update((state) => {
      state.sessions.push({
        role: "ops",
        token: "fake-token",
        sessionId: null,
      });
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await LedgerStore.load(path))!.state).toEqual(store.state);
    await writeFile(path, JSON.stringify({ schema: "other" }));
    await expect(LedgerStore.load(path)).rejects.toThrow("LEDGER_UNREADABLE");
    // A ledger that exists but cannot be read is not an empty run.
    await expect(LedgerStore.load(directory)).rejects.toThrow("EISDIR");
  });

  it("names every missing variable; only cleanup works without a version", () => {
    const guard = new SecretGuard(() => undefined);
    const names = ["ORIGIN", "ID_TOKEN"].flatMap((suffix) =>
      ROLES.map((role) => `NONCORE_${role.toUpperCase()}_${suffix}`),
    );
    try {
      for (const name of [...names, "EXPECTED_RUNTIME_SHA"])
        vi.stubEnv(name, "");
      expect(() => clientFromEnvironment(guard, "journey")).toThrow(
        `ENVIRONMENT_MISSING missing=${[...names, "EXPECTED_RUNTIME_SHA"].join(",")}`,
      );
      for (const role of ROLES) {
        vi.stubEnv(`NONCORE_${role.toUpperCase()}_ORIGIN`, site(role));
        vi.stubEnv(`NONCORE_${role.toUpperCase()}_ID_TOKEN`, `id-${role}`);
      }
      expect(() => clientFromEnvironment(guard, "journey")).toThrow(
        "ENVIRONMENT_MISSING missing=EXPECTED_RUNTIME_SHA",
      );
      const client = clientFromEnvironment(guard, "cleanup");
      expect(client.runtimeSha).toBeNull();
      expect(client.origins).toEqual(perRole(site));
      expect(client.headersFor("tenant")).toEqual({
        "X-Serverless-Authorization": "Bearer id-tenant",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  const command = (env: Record<string, string>) =>
    spawnSync(
      resolve("node_modules/.bin/tsx"),
      [resolve("tests/e2e/shared-dev-noncore-journey/cleanup.ts")],
      {
        cwd: directory,
        encoding: "utf8",
        timeout: 60_000,
        env: { PATH: process.env.PATH!, HOME: directory, ...env },
      },
    );
  const written = async () =>
    JSON.parse(
      await readFile(
        join(directory, ".artifacts/shared-dev-noncore-journey/cleanup.json"),
        "utf8",
      ),
    );

  it("succeeds without a ledger and fails when it cannot work through one", async () => {
    const path = join(directory, "ledger.json");
    expect(command({}).stderr).toBe(
      "[noncore] ENVIRONMENT_MISSING cleanup missing=NONCORE_LEDGER_PATH\n",
    );
    expect(command({ NONCORE_LEDGER_PATH: path }).status).toBe(0);
    expect(await written()).toEqual({
      result: "clean",
      steps: [],
      settings: [],
    });

    await ledger().update(() => undefined);
    await writeFile(path, JSON.stringify(ledger().state));
    const failed = command({ NONCORE_LEDGER_PATH: path });
    expect(failed.status).toBe(1);
    expect(await written()).toMatchObject({
      result: "incomplete",
      steps: [
        {
          step: "cleanup",
          ref: "run",
          result: "failed",
          code: "ENVIRONMENT_MISSING",
        },
      ],
      settings: [
        { ref: "travel_agency_transfer", readback: null, restored: false },
        { ref: "SIM_NONCORE_CITY_RUN", readback: null, restored: false },
      ],
    });
    // Only add-mask commands may carry a credential.
    const output = `${failed.stdout}${failed.stderr}`
      .split("\n")
      .filter((line) => !line.startsWith("::add-mask::"))
      .join("\n");
    expect(output).not.toMatch(/fake-api-key|-token\b|fake-activation/);
  }, 120_000);
});
