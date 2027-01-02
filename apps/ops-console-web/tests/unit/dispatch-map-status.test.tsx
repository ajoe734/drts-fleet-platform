// @vitest-environment jsdom
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import {
  act,
  cleanup,
  fireEvent,
  render,
  type RenderResult,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as contracts from "@drts/contracts";
import * as uiWeb from "@drts/ui-web";
import * as canvasTokens from "@drts/ui-web/canvas-tokens";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";
import { t, type Locale } from "../../lib/translations";

/**
 * Renders the real `/dispatch` page with its real tile and Google layers. Only
 * the API responses, the Google SDK and the browser's image results are
 * supplied by the test. Following a link re-renders the page into the same
 * root, as a Next soft navigation does, so client state survives it.
 */
const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MINUTE = 60_000;

type Params = Record<string, string>;
type Json = Record<string, unknown>;

let locale: Locale;
let api: Map<string, unknown>;
let google: "fallback" | "ready" | "loading" | "error";
let mapsCreated: number;
/** Holds or replaces the console's own map configuration answer. */
let configReply: Promise<Response> | null;
let configRequests: number;
let view: RenderResult | null;
let currentParams: Params;

const CITY_HALL = { address: "市府路 1 號", lat: 25.037519, lng: 121.56368 };
const XINYI = { address: "松仁路 100 號", lat: 25.033879, lng: 121.568743 };
const BANQIAO = { address: "縣民大道 7 號", lat: 25.0142, lng: 121.4636 };
const NO_COORDS = { address: "地址尚未定位" };
const NTPC_HALL = { address: "中山路 161 號", lat: 25.012, lng: 121.4654 };

function order(n: number, overrides: Json = {}): Json {
  return {
    orderId: `order-${n}`,
    orderNo: `ORD-00${n}`,
    status: "matching",
    serviceBucket: "standard_taxi",
    orderSource: "phone",
    pickup: n % 2 ? CITY_HALL : BANQIAO,
    dropoff: n % 2 ? XINYI : NTPC_HALL,
    // Newest first, so the board keeps order-1 on top.
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: `2026-12-27T00:${String(59 - n).padStart(2, "0")}:00.000Z`,
    approvalState: "not_required",
    approvalRequestIds: [],
    complianceFlags: [],
    dispatchAttemptCount: 1,
    spatialAudit: { serviceAreaCodes: [n % 2 ? "SIM-A" : "SIM-B"] },
    ...overrides,
  };
}

function useOrders(orders: Json[]) {
  api.set("/api/orders?recentDays=30", orders);
  api.set(
    "/api/dispatch/tasks?recentDays=30",
    orders.map((item) => ({
      dispatchJobId: `job-${item.orderId}`,
      orderId: item.orderId,
      status: "matching",
      mode: "auto",
      latestEtaMinutes: 5,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })),
  );
}

function useCandidate(
  orderId: string,
  name: string,
  ageMinutes: number | null,
) {
  api.set(`/api/dispatch/tasks/job-${orderId}/candidates`, [
    {
      vehicleId: `VH-${name}`,
      driverId: `DRV-${name}`,
      operatingArea: "TPE",
      serviceBuckets: ["standard_taxi"],
      etaMinutes: 4,
      currentLocation:
        ageMinutes === null
          ? null
          : {
              driverId: `DRV-${name}`,
              ...(orderId === "order-1"
                ? { lat: 25.03688, lng: 121.56608 }
                : { lat: 25.0135, lng: 121.4642 }),
              accuracyM: 5,
              recordedAt: new Date(
                Date.now() - ageMinutes * MINUTE,
              ).toISOString(),
            },
    },
  ]);
}

function loadPage() {
  const load = createUiModuleLoader(APP_ROOT, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/contracts": contracts,
    "@drts/ui-web": uiWeb,
    "@drts/ui-web/canvas-tokens": canvasTokens,
    "next/link": ({ children, ...props }: Json) =>
      React.createElement("a", props, children as React.ReactNode),
    "@/components/dispatch-auto-refresh": { DispatchAutoRefresh: () => null },
    "@/components/ops-assistant": { PublishAssistantScope: () => null },
    "./forwarded-order-board": { ForwardedOrderBoard: () => null },
    "@/lib/api-client.server": {
      getServerOpsClient: async () => ({
        get: async (path: string) => api.get(path) ?? [],
      }),
    },
    "@/lib/server-locale": { getServerLocale: async () => locale },
    "@googlemaps/js-api-loader": {
      setOptions: () => {},
      importLibrary: () => {
        if (google === "error") {
          return Promise.reject(new Error("script blocked"));
        }
        if (google === "loading") {
          return new Promise(() => {});
        }
        return Promise.resolve({
          Map: class {
            constructor() {
              mapsCreated += 1;
            }
            setCenter() {}
            setZoom() {}
          },
        });
      },
    },
  });
  return {
    Page: load<{
      default: (props: {
        searchParams: Promise<Params>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/dispatch/page.tsx")).default,
    resetGoogle: load<{ resetGoogleMapConfigCache: () => void }>(
      resolve(APP_ROOT, "components/google-map-base-layer.tsx"),
    ).resetGoogleMapConfigCache,
  };
}

const { Page, resetGoogle } = loadPage();

const pageFor = (params: Params) =>
  Page({ searchParams: Promise.resolve(params) });

async function show(params: Params = {}) {
  currentParams = params;
  const element = await pageFor(params);
  await act(async () => {
    if (view) {
      view.rerender(element);
    } else {
      view = render(element);
    }
  });
}

/** Follows a link the page itself produced. */
async function follow(link: Element | null | undefined) {
  const href = link?.getAttribute("href");
  expect(href, "link to follow").toBeTruthy();
  await show(
    Object.fromEntries(new URL(href!, "https://ops.invalid").searchParams),
  );
}

const all = (selector: string) => [
  ...document.querySelectorAll<HTMLElement>(selector),
];
const text = (key: string, params?: Record<string, string | number>) =>
  t(`dispatch.workflow.map.${key}`, locale, params);
const pill = () => document.querySelector(".spatial-map-status")!.textContent;
const alertText = () =>
  document.querySelector('[role="alert"]')?.textContent ?? null;
/** Text in the middle of the frame, shown when there is no image to draw. */
const centerText = () =>
  document.querySelector(
    "[data-ops-map-basemap-status] > div:not([data-google-map-base-layer])",
  )?.textContent ?? null;
const reloadButton = () =>
  document.querySelector<HTMLButtonElement>(
    "[data-ops-map-basemap-notice] button",
  );
const tiles = () => all("[data-ops-map-zoom] img") as HTMLImageElement[];
const linkNamed = (label: string, within: ParentNode = document) =>
  [...within.querySelectorAll("a")].find((link) => link.textContent === label);
const row = (n: number) =>
  document.querySelector<HTMLElement>(`[data-dispatch-map-row="order-${n}"]`)!;
const placement = (n: number) => row(n).dataset.dispatchMapPlacement;
const listedOrders = () =>
  all("[data-dispatch-map-row]").map((item) => item.dataset.dispatchMapRow);
const drawnRoutes = () =>
  all("[data-ops-map-route-line]").map((line) => line.dataset.opsMapOrderId);
const highlighted = () => [
  ...new Set(
    all("[data-ops-map-focused]").map((item) => item.dataset.opsMapOrderId),
  ),
];
const focusLine = () =>
  document.querySelector<HTMLElement>("[data-dispatch-map-focus]")!;

/** The setup without any tile source: only Google can draw the background. */
function useGoogleOnly() {
  vi.stubEnv("MAP_PROVIDER_MODE", "external");
  vi.stubEnv("NODE_ENV", "production");
}

function holdMapConfig() {
  let answer!: (response: Response) => void;
  configReply = new Promise((resolveReply) => {
    answer = resolveReply;
  });
  return async (response: Response) => {
    configReply = null;
    await act(async () => answer(response));
  };
}

const googleConfig = () =>
  Response.json({ enabled: true, provider: "google", browserKey: "test-key" });

function settle(images: HTMLImageElement[], result: "load" | "error") {
  act(() => images.forEach((image) => fireEvent[result](image)));
}

beforeEach(() => {
  locale = "zh";
  google = "fallback";
  mapsCreated = 0;
  configReply = null;
  configRequests = 0;
  view = null;
  api = new Map();
  api.set("/api/auth/session", { active: false });
  useOrders([order(1), order(2)]);
  useCandidate("order-1", "FRESH", 1);
  useCandidate("order-2", "STALE", 15);
  vi.stubEnv("MAP_PROVIDER_MODE", "mock");
  vi.stubGlobal("fetch", async (url: unknown) => {
    if (!String(url).endsWith("/api/map-provider-config")) {
      return Response.json({ status: "healthy" });
    }
    configRequests += 1;
    if (configReply) {
      return configReply;
    }
    return google === "fallback"
      ? Response.json({
          enabled: false,
          provider: "fallback",
          reasonCode: "provider_not_external",
        })
      : googleConfig();
  });
  resetGoogle();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("dispatch map status follows the basemap images", () => {
  it.each(["zh", "en"] as const)(
    "reports ready only after every tile loaded (%s)",
    async (language) => {
      locale = language;
      await show();
      expect(tiles()).toHaveLength(9);
      expect(pill()).toBe(text("basemap.loading"));

      settle(tiles().slice(0, 8), "load");
      expect(pill()).toBe(text("basemap.loading"));
      settle(tiles().slice(8), "load");
      expect(pill()).toBe(text("status.ready"));
      expect(alertText()).toBeNull();
    },
  );

  it.each(["zh", "en"] as const)(
    "warns when every tile fails and keeps pins, routes and dispatch links (%s)",
    async (language) => {
      locale = language;
      await show();
      const before = {
        pins: all("[data-ops-map-point-kind]").length,
        routes: drawnRoutes(),
        actions: all('a[href*="action="]').map((a) => a.getAttribute("href")),
      };
      settle(tiles(), "error");

      expect(pill()).toBe(text("basemap.failed"));
      expect(document.body.textContent).not.toContain(text("status.ready"));
      expect(alertText()).toContain(text("basemapNotice.failed"));
      expect(alertText()).toContain(
        text("basemapNotice.tiles", { failed: 9, total: 9 }),
      );
      expect(before.pins).toBe(6);
      expect(before.actions.some((href) => href?.includes("order-1"))).toBe(
        true,
      );
      expect({
        pins: all("[data-ops-map-point-kind]").length,
        routes: drawnRoutes(),
        actions: all('a[href*="action="]').map((a) => a.getAttribute("href")),
      }).toEqual(before);
    },
  );

  it("counts a partial failure and clears it once the missing tiles are reloaded", async () => {
    await show();
    settle(tiles().slice(3), "load");
    settle(tiles().slice(0, 3), "error");
    expect(pill()).toBe(text("basemap.partial"));
    expect(alertText()).toContain(text("basemapNotice.partial"));
    expect(alertText()).toContain(
      text("basemapNotice.tiles", { failed: 3, total: 9 }),
    );

    const before = tiles();
    fireEvent.click(view!.getByRole("button", { name: "重新載入底圖" }));
    const after = tiles();
    expect(after.map((image) => image.src)).toEqual(
      before.map((image) => image.src),
    );
    // Only the failed images are requested again.
    expect(after.map((image, index) => image === before[index])).toEqual([
      ...Array(3).fill(false),
      ...Array(6).fill(true),
    ]);
    expect(alertText()).not.toBeNull();
    const hidden = () =>
      tiles().filter((image) => image.style.visibility === "hidden").length;
    expect(hidden()).toBe(3);

    settle(after.slice(0, 2), "load");
    expect(hidden()).toBe(1);
    expect(alertText()).toContain(
      text("basemapNotice.tiles", { failed: 1, total: 9 }),
    );
    settle(after.slice(2, 3), "load");
    expect(alertText()).toBeNull();
    expect(pill()).toBe(text("status.ready"));
  });

  it("retries by itself while the page keeps refreshing every five seconds", async () => {
    await show();
    settle(tiles(), "error");
    vi.useFakeTimers();
    // A new failure starts the timer under the fake clock.
    fireEvent.click(view!.getByRole("button", { name: "重新載入底圖" }));
    settle(tiles(), "load");
    settle(tiles(), "error");
    const failed = tiles();
    for (let second = 5; second <= 25; second += 5) {
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      await show();
    }
    expect(tiles()).toEqual(failed);
    expect(tiles()[0]).toBe(failed[0]);

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(tiles()[0]).not.toBe(failed[0]);
    settle(tiles(), "load");
    expect(alertText()).toBeNull();
    expect(pill()).toBe(text("status.ready"));
  });

  it("drops the warning of the previous view when the map moves", async () => {
    await show();
    settle(tiles(), "error");
    expect(alertText()).not.toBeNull();

    await follow(linkNamed(text("zoomIn")));
    expect(alertText()).toBeNull();
    expect(pill()).toBe(text("basemap.loading"));
    settle(tiles(), "load");
    expect(pill()).toBe(text("status.ready"));

    await follow(linkNamed(text("zoomOut")));
    expect(alertText()).toBeNull();
    expect(pill()).toBe(text("basemap.loading"));
  });

  it("notices tiles that failed before the page was hydrated", async () => {
    const element = await pageFor({});
    const container = document.createElement("div");
    document.body.append(container);
    container.innerHTML = renderToString(element);
    for (const image of container.querySelectorAll("img")) {
      Object.defineProperty(image, "complete", { value: true });
      Object.defineProperty(image, "naturalWidth", { value: 0 });
    }
    const root = await act(async () => hydrateRoot(container, element));
    const shown = alertText();
    act(() => root.unmount());
    container.remove();
    expect(shown).toContain(text("basemapNotice.failed"));
  });

  it("does not warn about fallback tiles once Google drew the map", async () => {
    google = "ready";
    await show();
    settle(tiles(), "error");
    expect(mapsCreated).toBe(1);
    expect(alertText()).toBeNull();
    expect(pill()).toBe(text("status.ready"));
  });

  it("waits for Google before warning, but not forever", async () => {
    vi.useFakeTimers();
    google = "loading";
    await show();
    settle(tiles(), "error");
    expect(alertText()).toBeNull();
    expect(pill()).toBe(text("basemap.loading"));

    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(alertText()).toContain(text("basemapNotice.failed"));

    // Google still has not answered, but the images can be requested again.
    const failed = tiles();
    fireEvent.click(reloadButton()!);
    expect(tiles()[0]).not.toBe(failed[0]);
    settle(tiles(), "load");
    expect(alertText()).toBeNull();
    expect(pill()).toBe(text("status.ready"));
  });

  it.each(["zh", "en"] as const)(
    "offers no reload while the first map request is unanswered (%s)",
    async (language) => {
      locale = language;
      vi.useFakeTimers();
      useGoogleOnly();
      const answer = holdMapConfig();
      await show();
      expect(alertText()).toBeNull();

      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(pill()).toBe(text("basemap.failed"));
      expect(alertText()).toContain(text("basemapNotice.providerWaiting"));
      expect(reloadButton()).toBeNull();
      expect(configRequests).toBe(1);

      // The late answer is an error: now a reload sends a new request.
      await answer(new Response(null, { status: 503 }));
      expect(alertText()).toContain(text("basemapNotice.provider"));
      google = "ready";
      await act(async () => {
        fireEvent.click(reloadButton()!);
      });
      expect(configRequests).toBe(2);
      expect(mapsCreated).toBe(1);
      expect(alertText()).toBeNull();
      expect(centerText()).toBeNull();
      expect(pill()).toBe(text("status.ready"));
    },
  );

  it("clears the time-out warning by itself when Google answers late", async () => {
    vi.useFakeTimers();
    useGoogleOnly();
    google = "ready";
    const answer = holdMapConfig();
    await show();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(alertText()).toContain(text("basemapNotice.providerWaiting"));

    await answer(googleConfig());
    expect(configRequests).toBe(1);
    expect(mapsCreated).toBe(1);
    expect(alertText()).toBeNull();
    expect(centerText()).toBeNull();
    expect(pill()).toBe(text("status.ready"));
  });

  it("warns when Google fails and no fallback tiles exist, then recovers on retry", async () => {
    useGoogleOnly();
    google = "error";
    await show();
    expect(tiles()).toHaveLength(0);
    expect(pill()).toBe(text("basemap.failed"));
    expect(alertText()).toContain(text("basemapNotice.provider"));

    google = "ready";
    await act(async () => {
      fireEvent.click(view!.getByRole("button", { name: "重新載入底圖" }));
    });
    expect(alertText()).toBeNull();
    expect(pill()).toBe(text("status.ready"));
  });

  it("says so when neither Google nor tiles are configured", async () => {
    useGoogleOnly();
    await show();
    expect(pill()).toBe(text("basemap.unconfigured"));
    expect(document.body.textContent).toContain(text("tileFallback"));
    expect(alertText()).toBeNull();
  });

  describe.each(["zh", "en"] as const)(
    "without any image, texts do not vouch for the coordinates (%s)",
    (language) => {
      it.each([
        {
          gap: "a vehicle without a position",
          prepare: () => useCandidate("order-1", "NONE", null),
          pins: 5,
          placements: ["on_map", "on_map"],
        },
        {
          gap: "an order without coordinates",
          prepare: () =>
            useOrders([
              order(1),
              order(2, { pickup: NO_COORDS, dropoff: NO_COORDS }),
            ]),
          pins: 4,
          placements: ["on_map", "missing_coordinates"],
        },
      ])("$gap", async ({ prepare, pins, placements }) => {
        locale = language;
        useGoogleOnly();
        prepare();
        const answer = holdMapConfig();
        await show();
        const expectMap = (center: string | null) => {
          expect(tiles()).toHaveLength(0);
          expect(centerText()).toBe(center);
          expect(`${centerText()} ${alertText()}`).not.toMatch(
            /座標|coordinate/i,
          );
          // The gap stays visible and nothing on the map is lost.
          expect(pill()).toBe(text("status.degraded_projection"));
          expect(document.body.textContent).not.toContain(text("status.ready"));
          expect(all("[data-ops-map-point-kind]")).toHaveLength(pins);
          expect([placement(1), placement(2)]).toEqual(placements);
        };
        expectMap(text("basemap.loading"));
        expect(alertText()).toBeNull();

        await answer(new Response(null, { status: 503 }));
        expectMap(text("basemap.failed"));
        expect(alertText()).toContain(text("basemapNotice.provider"));

        google = "ready";
        await act(async () => {
          fireEvent.click(reloadButton()!);
        });
        expect(mapsCreated).toBe(1);
        expectMap(null);
        expect(alertText()).toBeNull();
      });
    },
  );

  it("keeps the coordinate states separate from the basemap state", async () => {
    useCandidate("order-1", "NONE", null);
    await show();
    const board = () => document.querySelector<HTMLElement>(".spatial-board")!;
    settle(tiles(), "load");
    expect(board().dataset.opsMapProviderStatus).toBe("degraded_projection");
    expect(pill()).toBe(text("status.degraded_projection"));

    useOrders([order(1, { pickup: NO_COORDS, dropoff: NO_COORDS })]);
    await show();
    expect(board().dataset.opsMapProviderStatus).toBe("no_spatial_data");
    expect(board().dataset.opsMapFallbackReason).toBe("no_visible_points");
    expect(pill()).toBe(text("status.no_spatial_data"));
    expect(alertText()).toBeNull();
  });
});

describe("dispatch map and order list point at the same order", () => {
  it("moves the row, pins, route and actions together when another order is located", async () => {
    await show();
    settle(tiles(), "error");
    expect(listedOrders()).toEqual(["order-1", "order-2"]);
    expect(highlighted()).toEqual(["order-1"]);

    for (const n of [2, 1]) {
      await follow(linkNamed(text("locate"), row(n)));
      expect(currentParams.workItemId).toBe(`order-${n}`);
      expect(highlighted()).toEqual([`order-${n}`]);
      // Pickup, dropoff, candidate and route of that one order.
      expect(all("[data-ops-map-focused]")).toHaveLength(4);
      expect(focusLine().dataset.dispatchMapFocus).toBe(`order-${n}`);
      expect(focusLine().textContent).toContain(`ORD-00${n}`);
      expect(placement(n)).toBe("on_map");
      // At this zoom the other order, 10 km away, is out of view.
      expect(placement(3 - n)).toBe("outside_view");
      const candidate = document.querySelector<HTMLElement>(
        '[data-ops-map-focused][data-ops-map-point-kind="candidate"]',
      )!;
      expect(candidate.dataset.opsMapFreshness).toBe(
        n === 1 ? "fresh" : "stale",
      );
      expect(candidate.classList.contains("spatial-point-stale")).toBe(n === 2);
      expect(
        all(`a[href*="/dispatch/order-${n}?"][href*="action="]`),
      ).not.toHaveLength(0);
    }
  });

  it("keeps the focused order while panning, zooming and resetting", async () => {
    await show();
    await follow(linkNamed(text("locate"), row(2)));
    for (const control of ["zoomIn", "panEast", "zoomOut", "resetView"]) {
      await follow(linkNamed(text(control)));
      expect(currentParams.workItemId).toBe("order-2");
      expect(focusLine().dataset.dispatchMapFocus).toBe("order-2");
    }
    expect(placement(2)).toBe("on_map");
  });

  it("keeps every order in the list under a map filter and says which is not drawn", async () => {
    await show();
    await follow(linkNamed(text("locate"), row(2)));
    await follow(linkNamed("SIM-A"));
    expect(drawnRoutes()).toEqual(["order-1"]);
    expect(placement(1)).toBe("on_map");
    expect(listedOrders()).toEqual(["order-1", "order-2"]);
    expect(placement(2)).toBe("excluded_by_filter");
    expect(row(2).textContent).toContain(text("placement.excluded_by_filter"));
    expect(highlighted()).toEqual([]);
    expect(focusLine().dataset.dispatchMapFocus).toBe("order-2");
    expect(focusLine().textContent).toContain(
      text("placement.excluded_by_filter"),
    );

    await follow(linkNamed(text("locateClearingFilters"), row(2)));
    expect(currentParams.mapServiceArea).toBeUndefined();
    expect(highlighted()).toEqual(["order-2"]);
    expect(placement(2)).toBe("on_map");
  });

  it("draws an order beyond the ten-order limit once it is located", async () => {
    useOrders(Array.from({ length: 12 }, (_, index) => order(index + 1)));
    await show();
    expect(new Set(drawnRoutes()).size).toBe(10);
    expect(placement(12)).toBe("over_limit");

    await follow(linkNamed(text("locate"), row(12)));
    expect(highlighted()).toEqual(["order-12"]);
    expect(placement(12)).toBe("on_map");
    expect(placement(11)).toBe("over_limit");
  });

  it("offers no locate link without coordinates and flags a missing pickup", async () => {
    useOrders([
      order(1),
      order(2, { pickup: NO_COORDS, dropoff: NO_COORDS }),
      order(3, { pickup: NO_COORDS }),
    ]);
    await show();
    expect(placement(2)).toBe("missing_coordinates");
    expect(row(2).querySelector("a")).toBeNull();
    expect(placement(3)).toBe("pickup_missing");
  });

  it("tells the dispatcher when the requested order left the list", async () => {
    await show({ workItemId: "order-gone" });
    expect(document.body.textContent).toContain(
      text("focus.notInQueue", { id: "order-gone" }),
    );
    expect(highlighted()).toEqual(["order-1"]);
  });
});
