import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storage = new Map<string, string>();
const screenMocks = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  router: {
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    canDismiss: () => false,
  },
  alerts: vi.fn(),
  pickImages: vi.fn(async () => ({
    canceled: true,
    assets: [] as Array<Record<string, unknown>>,
  })),
  setItemImpl: null as ((key: string, value: string) => Promise<void>) | null,
  animatedSequenceDelayMs: 0,
}));
vi.hoisted(() => {
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
});
vi.mock("expo-linking", () => ({ openURL: vi.fn() }));
vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { apiBaseUrl: "https://example.test" } } },
}));
vi.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: (...args: unknown[]) =>
    (screenMocks.pickImages as (...a: unknown[]) => unknown)(...args),
  MediaTypeOptions: { Images: "Images" },
}));
vi.mock("expo-location", () => ({
  getForegroundPermissionsAsync: async () => ({ granted: true }),
  getBackgroundPermissionsAsync: async () => ({ granted: true }),
}));
vi.mock("@/lib/driver-location-heartbeat", () => ({
  getLatestDriverLocationUpdate: () => null,
  subscribeToDriverLocationUpdates: () => () => {},
  syncDriverLocationHeartbeat: vi.fn(),
  stopDriverLocationHeartbeat: vi.fn(),
  initializeDriverLocationHeartbeat: vi.fn(),
}));
vi.mock("@/lib/driver-tracking-recovery", () => ({
  subscribeTrackingDiagnostic: () => () => {},
  formatTrackingGapNotice: () => "",
  evaluateTrackingRecovery: async () => null,
}));
vi.mock("react-native-maps", () => ({
  default: "MapView",
  Marker: "Marker",
  PROVIDER_GOOGLE: "google",
}));

vi.mock("react-native", () => {
  const primitives = Object.fromEntries(
    [
      "ActivityIndicator",
      "Pressable",
      "ScrollView",
      "Text",
      "View",
      "TouchableOpacity",
      "TextInput",
      "Switch",
      "Image",
      "KeyboardAvoidingView",
      "Modal",
      "SafeAreaView",
      "StatusBar",
    ].map((name) => [name, name]),
  );
  return {
    ...primitives,
    NativeModules: {},
    UIManager: {
      hasViewManagerConfig: () => false,
    },
    TurboModuleRegistry: {
      get: () => null,
    },
    Platform: {
      OS: "ios",
      select: (value: Record<string, unknown>) => value.ios ?? value.default,
    },
    StyleSheet: {
      create: <T,>(value: T) => value,
      absoluteFillObject: {},
      hairlineWidth: 1,
    },
    Alert: { alert: screenMocks.alerts },
    Linking: {
      canOpenURL: async () => true,
      openURL: vi.fn(),
      openSettings: vi.fn(),
    },
    AppState: {
      currentState: "active",
      addEventListener: () => ({ remove: vi.fn() }),
    },
    Vibration: { vibrate: vi.fn() },
    PanResponder: {
      create: (config: Record<string, unknown>) => ({ panHandlers: config }),
    },
    Animated: {
      Value: class {
        setValue() {}
        stopAnimation() {}
        interpolate() {
          return 0;
        }
      },
      View: "AnimatedView",
      timing: () => ({
        start: (cb?: (result: { finished: boolean }) => void) =>
          cb?.({ finished: true }),
        stop: vi.fn(),
      }),
      sequence: () => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        let settled = false;
        let finishCb: ((result: { finished: boolean }) => void) | undefined;
        return {
          start: (cb?: (result: { finished: boolean }) => void) => {
            finishCb = cb;
            if (screenMocks.animatedSequenceDelayMs > 0) {
              timer = setTimeout(() => {
                timer = null;
                if (!settled) {
                  settled = true;
                  cb?.({ finished: true });
                }
              }, screenMocks.animatedSequenceDelayMs);
              return;
            }
            settled = true;
            cb?.({ finished: true });
          },
          stop: () => {
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            if (!settled) {
              settled = true;
              finishCb?.({ finished: false });
            }
          },
        };
      },
      spring: () => ({
        start: (cb?: (result: { finished: boolean }) => void) =>
          cb?.({ finished: true }),
        stop: vi.fn(),
      }),
    },
  };
});
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("expo-router", () => ({
  Redirect: (props: Record<string, unknown>) =>
    React.createElement("Redirect", props),
  useRouter: () => screenMocks.router,
  useLocalSearchParams: () => screenMocks.params,
  useFocusEffect: () => {},
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    if (screenMocks.setItemImpl) {
      await screenMocks.setItemImpl(key, value);
      return;
    }
    storage.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    storage.delete(key);
  },
}));

import Earnings from "../../app/earnings";
import WorkspaceIndex from "../../app/index";
import Jobs from "../../app/jobs";
import Sos from "../../app/sos";
import Trip from "../../app/trip";
import {
  clearDriverProvisioning,
  driverStorage,
  getDriverClient,
  getDriverId,
  initializeDriverIdentity,
  registerDriverDevice,
} from "../../lib/api-client";
import {
  __resetDriverJobsCacheForTests,
  getDriverJobsSnapshot,
} from "../../lib/driver-jobs-cache";
import { syncDriverLocationHeartbeat } from "../../lib/driver-location-heartbeat";
import {
  resetDriverLocale,
  setDriverLocaleOwner,
} from "../../lib/driver-locale";
import type { DriverOpsInstruction } from "@drts/contracts";

type ScreenTestNode = {
  type: unknown;
  props: Record<string, any>;
  children?: unknown[];
  findAllByType(type: unknown): ScreenTestNode[];
  findAll(predicate: (node: ScreenTestNode) => boolean): ScreenTestNode[];
};

type ScreenTestRenderer = {
  root: ScreenTestNode;
  toJSON(): unknown;
  update(element: React.ReactElement): void;
  unmount(): void;
};

function createScreen(element: React.ReactElement): ScreenTestRenderer {
  return create(element) as unknown as ScreenTestRenderer;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await act(async () => {
    for (let index = 0; index < 15; index++) await Promise.resolve();
  });
}

describe("Driver App real getDriverClient Proxy + Jobs metadata & offline cache", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      value: true,
      writable: true,
      configurable: true,
    });
    storage.clear();
    storage.set(
      "drts.driver.session",
      JSON.stringify({
        driverId: "drv-proxy-001",
        deviceId: "dev-proxy-001",
        accessToken: "tok-proxy-001",
        refreshToken: "ref-proxy-001",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    );
    __resetDriverJobsCacheForTests();
    resetDriverLocale();
    setDriverLocaleOwner("drv-proxy-001");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("limits Jobs detail reads after one task-views 503 with 820 past tasks and restores summaries on the next poll", async () => {
    vi.useFakeTimers();
    const tasks = [
      ...Array.from({ length: 820 }, (_, index) => ({
        taskId: `past-${index}`,
        status: "completed",
      })),
      { taskId: "offer", status: "pending_acceptance" },
      { taskId: "trip", status: "on_trip" },
    ].map((task) => ({
      ...task,
      driverId: "drv-proxy-001",
      orderId: `order-${task.taskId}`,
      sourcePlatform: null,
      routeProvided: true,
    }));
    const summary = (taskId: string, amountMinor: number) => ({
      orderId: `order-${taskId}`,
      serviceBucket: "standard_taxi",
      serviceProductCode: "taxi_reservation",
      dispatchSemantics: "reservation",
      businessDispatchSubtype: null,
      fixedPrice: false,
      quotedFare: { currency: "TWD", amountMinor },
    });
    let batches = 0;
    let legacyReads = 0;
    const details: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path.includes("/api/admin/flags/")) {
        return Response.json({ data: { enabled: true } });
      }
      if (path === "/api/driver/task-views") {
        if (++batches === 1) return new Response(null, { status: 503 });
        const items = tasks.map((task) => ({
          ...task,
          sourcePlatform: "drts",
          orderDomain: "owned",
          localStatus: task.status,
          driverActionState:
            task.taskId === "trip"
              ? "in_progress"
              : task.taskId === "offer"
                ? "action_required"
                : "completed",
          allowedActions: [],
          updatedAt: "2027-01-02T00:00:00.000Z",
          orderSummary: summary(task.taskId, 98765),
        }));
        return Response.json({ data: { items } });
      }
      if (path === "/api/driver/tasks") {
        legacyReads++;
        return Response.json({ data: { items: tasks } });
      }
      const id = path.match(/^\/api\/driver\/tasks\/([^/]+)\/order$/)?.[1];
      if (id) {
        details.push(id);
        return Response.json({
          data: summary(id, id === "trip" ? 12345 : 23456),
        });
      }
      return Response.json({ data: {} });
    });

    let renderer!: ScreenTestRenderer;
    try {
      await initializeDriverIdentity();
      await act(async () => {
        renderer = createScreen(<Jobs />);
      });
      await flush();
      expect(legacyReads).toBe(1);
      expect(details).toHaveLength(2);
      expect(details).toEqual(["trip", "offer"]);
      const degraded = visibleScreenText(renderer);
      expect(degraded).toContain("123.45");
      expect(degraded).toContain("234.56");
      expect(degraded).toContain("產品待同步");
      expect(degraded).not.toContain("987.65");
      expect(
        getDriverJobsSnapshot()?.orderMap["order-past-819"],
      ).toBeUndefined();

      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      await flush();
      expect(batches).toBe(2);
      expect(legacyReads).toBe(1);
      expect(details).toHaveLength(2);
      expect(Object.keys(getDriverJobsSnapshot()!.orderMap)).toHaveLength(822);
      const recovered = visibleScreenText(renderer);
      expect(recovered).toContain("987.65");
      expect(recovered).not.toContain("產品待同步");
      expect(recovered).not.toContain("123.45");
    } finally {
      act(() => renderer?.unmount());
      vi.useRealTimers();
    }
  });

  it("loads a missing completed fare on Home only from successful task views, never on fallback", async () => {
    vi.useFakeTimers();
    const past = {
      taskId: "past",
      orderId: "order-past",
      driverId: "drv-proxy-001",
      status: "completed",
      sourcePlatform: null,
      completedAt: new Date().toISOString(),
    };
    const view = {
      ...past,
      sourcePlatform: "drts",
      orderDomain: "owned",
      localStatus: past.status,
      driverActionState: "completed",
      allowedActions: [],
      updatedAt: past.completedAt,
    };
    const summary = {
      orderId: past.orderId,
      quotedFare: { currency: "TWD", amountMinor: 8500 },
    };
    const paths: string[] = [];
    let batches = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path.startsWith("/api/driver/task")) paths.push(path);
      if (path === "/api/driver/task-views") {
        batches++;
        if (batches === 1) return new Response(null, { status: 503 });
        if (batches === 2) return new Response(null, { status: 429 });
        const item = batches === 3 ? view : { ...view, orderSummary: summary };
        return Response.json({ data: { items: [item] } });
      }
      if (path === "/api/driver/tasks")
        return Response.json({ data: { items: [past] } });
      if (path === "/api/driver/tasks/past/order")
        return Response.json({ data: summary });
      if (path === "/api/platform-presence")
        return Response.json({ data: { presences: [], adapterStatuses: [] } });
      return Response.json({ data: { items: [], enabled: false } });
    });

    let renderer!: ScreenTestRenderer;
    const poll = async () => {
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      await flush();
    };
    try {
      await initializeDriverIdentity();
      await act(async () => {
        renderer = createScreen(<WorkspaceIndex />);
      });
      await flush();
      expect(paths.splice(0)).toEqual([
        "/api/driver/task-views",
        "/api/driver/tasks",
      ]);
      expect(visibleScreenText(renderer)).not.toContain("今日預估車資");
      await poll();
      expect(paths.splice(0)).toEqual(["/api/driver/task-views"]);
      await poll();
      expect(paths.splice(0)).toEqual([
        "/api/driver/task-views",
        "/api/driver/tasks/past/order",
      ]);
      expect(visibleScreenText(renderer)).toContain("已完成 1 趟");
      await poll();
      expect(paths).toEqual(["/api/driver/task-views"]);
      expect(visibleScreenText(renderer)).toContain("已完成 1 趟");
    } finally {
      act(() => renderer?.unmount());
      vi.useRealTimers();
    }
  });

  it("stops on task-views 429 without trying the legacy list before the next poll", async () => {
    vi.useFakeTimers();
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path.startsWith("/api/driver/task")) {
        paths.push(path);
        if (paths.length === 1) return new Response(null, { status: 429 });
        return Response.json({ data: { items: [] } });
      }
      return Response.json({ data: { enabled: true } });
    });
    let renderer!: ScreenTestRenderer;
    try {
      await initializeDriverIdentity();
      await act(async () => {
        renderer = createScreen(<Jobs />);
      });
      await flush();
      await act(async () => vi.advanceTimersByTimeAsync(14_999));
      expect(paths).toEqual(["/api/driver/task-views"]);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(paths).toEqual([
        "/api/driver/task-views",
        "/api/driver/task-views",
      ]);
    } finally {
      act(() => renderer?.unmount());
      vi.useRealTimers();
    }
  });

  it("supports `in` on real getDriverClient Proxy, preserves task-views metadata on Jobs screen, and writes metadata to offline snapshot (Finding 4)", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [],
              matchingSuppressions: [
                {
                  suppressionId: "incident:INC-PROXY-1",
                  driverId: "drv-proxy-001",
                  platformCode: null,
                  reason: "incident_hold",
                  reasonMessage: "Proxy metadata hold active",
                  status: "active",
                  createdAt: "2026-12-14T00:00:00.000Z",
                  releasedAt: null,
                  createdByActorId: "ops-1",
                  expiresAt: "2026-12-15T00:00:00.000Z",
                  releaseAction: null,
                  auditId: "aud-proxy-1",
                },
              ],
              opsInstructions: [
                {
                  instructionId: "inst:suppression:incident:INC-PROXY-1",
                  kind: "incident_hold",
                  severity: "critical",
                  title: "Incident matching hold active",
                  message: "Proxy metadata instruction visible",
                  driverId: "drv-proxy-001",
                  platformCode: null,
                  effectiveAt: "2026-12-14T00:00:00.000Z",
                  expiresAt: "2026-12-15T00:00:00.000Z",
                  availableActions: [],
                },
              ],
              refresh: {
                generatedAt: "2026-12-14T01:00:00.000Z",
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    const client = getDriverClient();
    expect("listUnifiedDriverTasksWithMeta" in client).toBe(true);
    expect(typeof client.listUnifiedDriverTasksWithMeta).toBe("function");

    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    await flush();

    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain("Proxy metadata hold active");
    expect(text).toContain("Proxy metadata instruction visible");
    expect(text).toContain(
      new Date("2026-12-14T01:00:00.000Z").toLocaleString("zh-TW"),
    );

    const snapshot = getDriverJobsSnapshot();
    expect(snapshot).not.toBeNull();
    expect(snapshot?.refresh?.generatedAt).toBe("2026-12-14T01:00:00.000Z");
    expect(snapshot?.opsInstructions).toHaveLength(1);
    expect(snapshot?.matchingSuppressions).toHaveLength(1);

    act(() => renderer.unmount());
  });

  it("isolates Jobs snapshot across unmounted driver switch A -> B when B is offline, while preserving same-session offline read-only (R2-A)", async () => {
    let tasksOffline = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/auth/driver/device/register")) {
        return new Response(
          JSON.stringify({
            data: {
              driverId: "drv-proxy-002",
              deviceId: "dev-proxy-002",
              bindingId: "bnd-proxy-002",
              accessToken: "tok-proxy-002",
              refreshToken: "ref-proxy-002",
              tokenType: "Bearer",
              expiresIn: "900",
              refreshExpiresIn: "2592000",
              issuedAt: "2026-12-14T01:05:00.000Z",
              identity: {
                actorType: "driver_user",
                actorId: "drv-proxy-002",
                tenantId: "tnt-demo-001",
                realm: "driver",
                authMode: "jwt_bearer",
                roleFamilies: ["driver"],
                roles: ["driver"],
                scopes: ["driver:read", "driver:write"],
                supportedExecutionModes: ["supervisor_managed_execution"],
              },
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/driver/task-views") ||
        url.includes("/api/driver/tasks")
      ) {
        if (tasksOffline) {
          throw new Error("network offline");
        }
        return new Response(
          JSON.stringify({
            data: {
              items: [],
              matchingSuppressions: [
                {
                  suppressionId: "incident:INC-PROXY-1",
                  driverId: "drv-proxy-001",
                  platformCode: null,
                  reason: "incident_hold",
                  reasonMessage: "Proxy metadata hold active",
                  status: "active",
                  createdAt: "2026-12-14T00:00:00.000Z",
                  releasedAt: null,
                  createdByActorId: "ops-1",
                  expiresAt: "2026-12-15T00:00:00.000Z",
                  releaseAction: null,
                  auditId: "aud-proxy-1",
                },
              ],
              opsInstructions: [
                {
                  instructionId: "inst:suppression:incident:INC-PROXY-1",
                  kind: "incident_hold",
                  severity: "critical",
                  title: "Incident matching hold active",
                  message: "Proxy metadata instruction visible",
                  driverId: "drv-proxy-001",
                  platformCode: null,
                  effectiveAt: "2026-12-14T00:00:00.000Z",
                  expiresAt: "2026-12-15T00:00:00.000Z",
                  availableActions: [],
                },
              ],
              refresh: {
                generatedAt: "2026-12-14T01:00:00.000Z",
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    expect(getDriverId()).toBe("drv-proxy-001");

    let rendererA!: ScreenTestRenderer;
    await act(async () => {
      rendererA = createScreen(<Jobs />);
    });
    await flush();
    expect(JSON.stringify(rendererA.toJSON())).toContain(
      "Proxy metadata hold active",
    );
    expect(getDriverJobsSnapshot()).not.toBeNull();

    // Same-session offline read-only remains preserved before logout/switch
    tasksOffline = true;
    act(() => rendererA.unmount());
    let rendererASameSessionOffline!: ScreenTestRenderer;
    await act(async () => {
      rendererASameSessionOffline = createScreen(<Jobs />);
    });
    await flush();
    const sameSessionText = JSON.stringify(
      rendererASameSessionOffline.toJSON(),
    );
    expect(sameSessionText).toContain("Proxy metadata hold active");
    expect(sameSessionText).toContain("Proxy metadata instruction visible");
    expect(sameSessionText).toContain("aud-proxy-1");
    act(() => rendererASameSessionOffline.unmount());

    // Clear A while Jobs is unmounted, register driver B, and mount Jobs offline
    await clearDriverProvisioning();
    await registerDriverDevice("123456", "0912345678");
    expect(getDriverId()).toBe("drv-proxy-002");

    let rendererB!: ScreenTestRenderer;
    await act(async () => {
      rendererB = createScreen(<Jobs />);
    });
    await flush();

    const textB = JSON.stringify(rendererB.toJSON());
    expect(getDriverJobsSnapshot()).toBeNull();
    expect(textB).not.toContain("Proxy metadata hold active");
    expect(textB).not.toContain("Proxy metadata instruction visible");
    expect(textB).not.toContain("aud-proxy-1");

    act(() => rendererB.unmount());
  });

  it("rejects delayed in-flight task-views writes that settle after clearDriverProvisioning while Jobs stays mounted (R2-A)", async () => {
    const delayedTaskViews = deferred<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        return delayedTaskViews.promise;
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    await flush();

    await act(async () => {
      await clearDriverProvisioning();
    });
    expect(getDriverJobsSnapshot()).toBeNull();

    delayedTaskViews.resolve(
      new Response(
        JSON.stringify({
          data: {
            items: [],
            matchingSuppressions: [
              {
                suppressionId: "incident:INC-PROXY-1",
                driverId: "drv-proxy-001",
                platformCode: null,
                reason: "incident_hold",
                reasonMessage: "Proxy metadata hold active",
                status: "active",
                createdAt: "2026-12-14T00:00:00.000Z",
                releasedAt: null,
                createdByActorId: "ops-1",
                expiresAt: "2026-12-15T00:00:00.000Z",
                releaseAction: null,
                auditId: "aud-proxy-1",
              },
            ],
            opsInstructions: [
              {
                instructionId: "inst:suppression:incident:INC-PROXY-1",
                kind: "incident_hold",
                severity: "critical",
                title: "Incident matching hold active",
                message: "Proxy metadata instruction visible",
                driverId: "drv-proxy-001",
                platformCode: null,
                effectiveAt: "2026-12-14T00:00:00.000Z",
                expiresAt: "2026-12-15T00:00:00.000Z",
                availableActions: [],
              },
            ],
            refresh: {
              generatedAt: "2026-12-14T01:00:00.000Z",
              staleAfterMs: 5000,
              dataFreshness: "fresh",
              source: "live",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await flush();

    const text = JSON.stringify(renderer.toJSON());
    expect(getDriverJobsSnapshot()).toBeNull();
    expect(text).not.toContain("Proxy metadata hold active");
    expect(text).not.toContain("Proxy metadata instruction visible");
    expect(text).not.toContain("aud-proxy-1");

    act(() => renderer.unmount());
  });

  it("preserves matchingSuppressions, opsInstructions, refresh, and offline readback when /api/driver/task-views degrades to /api/driver/tasks (R2-F)", async () => {
    let tasksOffline = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        return new Response(
          JSON.stringify({ error: { code: "UNAVAILABLE", message: "503" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks")) {
        if (tasksOffline) {
          throw new Error("network offline");
        }
        return new Response(
          JSON.stringify({
            data: {
              items: [],
              matchingSuppressions: [
                {
                  suppressionId: "incident:INC-FALLBACK-1",
                  driverId: "drv-proxy-001",
                  platformCode: null,
                  reason: "incident_hold",
                  reasonMessage: "Degraded fallback hold active",
                  status: "active",
                  createdAt: "2026-12-14T00:00:00.000Z",
                  releasedAt: null,
                  createdByActorId: "ops-1",
                  expiresAt: "2026-12-15T00:00:00.000Z",
                  releaseAction: null,
                  auditId: "aud-fallback-1",
                },
              ],
              opsInstructions: [
                {
                  instructionId: "inst:suppression:incident:INC-FALLBACK-1",
                  kind: "incident_hold",
                  severity: "critical",
                  title: "Incident matching hold active",
                  message: "Degraded fallback instruction visible",
                  driverId: "drv-proxy-001",
                  platformCode: null,
                  effectiveAt: "2026-12-14T00:00:00.000Z",
                  expiresAt: "2026-12-15T00:00:00.000Z",
                  availableActions: [],
                },
              ],
              refresh: {
                generatedAt: "2026-12-14T04:00:00.000Z",
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    await flush();

    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain("Degraded fallback hold active");
    expect(text).toContain("Degraded fallback instruction visible");
    expect(text).toContain("aud-fallback-1");
    expect(text).toContain(
      new Date("2026-12-14T04:00:00.000Z").toLocaleString("zh-TW"),
    );

    const snapshot = getDriverJobsSnapshot();
    expect(snapshot?.refresh?.generatedAt).toBe("2026-12-14T04:00:00.000Z");
    expect(snapshot?.opsInstructions).toHaveLength(1);
    expect(snapshot?.matchingSuppressions).toHaveLength(1);

    // Subsequent offline readback under the same session keeps degraded metadata
    tasksOffline = true;
    act(() => renderer.unmount());
    let offlineRenderer!: ScreenTestRenderer;
    await act(async () => {
      offlineRenderer = createScreen(<Jobs />);
    });
    await flush();
    const offlineText = JSON.stringify(offlineRenderer.toJSON());
    expect(offlineText).toContain("Degraded fallback hold active");
    expect(offlineText).toContain("Degraded fallback instruction visible");
    expect(offlineText).toContain("aud-fallback-1");
    expect(offlineText).toContain(
      new Date("2026-12-14T04:00:00.000Z").toLocaleString("zh-TW"),
    );

    act(() => offlineRenderer.unmount());
  });
});

function collectNodeText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectNodeText).join(" ");
  if (typeof node === "object") {
    const candidate = node as { children?: unknown[] };
    return Array.isArray(candidate.children)
      ? candidate.children.map(collectNodeText).join(" ")
      : "";
  }
  return "";
}

function visibleScreenText(renderer: ScreenTestRenderer): string {
  return collectNodeText(renderer.toJSON());
}

function makeRegisterSessionResponse(driverId: string, deviceId: string) {
  return new Response(
    JSON.stringify({
      data: {
        driverId,
        deviceId,
        bindingId: `bnd-${driverId}`,
        accessToken: `tok-${driverId}`,
        refreshToken: `ref-${driverId}`,
        tokenType: "Bearer",
        expiresIn: "900",
        refreshExpiresIn: "2592000",
        issuedAt: "2026-12-14T04:10:00.000Z",
        identity: {
          actorType: "driver_user",
          actorId: driverId,
          tenantId: "tnt-demo-001",
          realm: "driver",
          authMode: "jwt_bearer",
          roleFamilies: ["driver"],
          roles: ["driver"],
          scopes: ["driver:read", "driver:write"],
          supportedExecutionModes: ["supervisor_managed_execution"],
        },
      },
    }),
    { status: 201, headers: { "content-type": "application/json" } },
  );
}

function makeSosSubmitResponse(options: {
  driverId: string;
  sosEventId: string;
  eventNo: string;
  auditId: string;
  actionId?: string;
  clientEventId?: string;
}) {
  const clientEventId = options.clientEventId ?? `cli-${options.sosEventId}`;
  return new Response(
    JSON.stringify({
      data: {
        event: {
          sosEventId: options.sosEventId,
          incidentId: `INC-${options.sosEventId}`,
          driverId: options.driverId,
          orderId: null,
          taskId: null,
          clientEventId,
          eventNo: options.eventNo,
          eventType: "panic_button",
          severity: "critical",
          status: "submitted",
          description: "SOS triggered",
          location: null,
          originalTriggeredAt: "2026-12-14T04:10:00.000Z",
          serverReceivedAt: "2026-12-14T04:10:01.000Z",
          fleetReportConfirmedAt: "2026-12-14T04:10:01.000Z",
          dutyAcknowledgement: {
            acknowledgedByActorId: null,
            acknowledgedAt: null,
            channel: null,
          },
          falseAlarm: {
            dismissed: false,
            dismissedAt: null,
            note: null,
          },
          createdAt: "2026-12-14T04:10:01.000Z",
          updatedAt: "2026-12-14T04:10:01.000Z",
        },
        receipt: {
          sosEventId: options.sosEventId,
          incidentId: `INC-${options.sosEventId}`,
          clientEventId,
          eventNo: options.eventNo,
          duplicate: false,
          serverReceivedAt: "2026-12-14T04:10:01.000Z",
          fleetReportConfirmedAt: "2026-12-14T04:10:01.000Z",
        },
        actionReceipt: {
          actionId: options.actionId ?? `act-${options.sosEventId}`,
          auditId: options.auditId,
          resourceType: "sos_event",
          resourceId: options.sosEventId,
          status: "completed",
          message: `SOS ${options.eventNo} recorded.`,
        },
      },
    }),
    { status: 201, headers: { "content-type": "application/json" } },
  );
}

function findLongPressSosButton(renderer: ScreenTestRenderer) {
  const buttons = renderer.root.findAll(
    (node: { type: unknown; props: Record<string, unknown> }) =>
      node.type === "Pressable" &&
      typeof node.props.onLongPress === "function" &&
      (node.props.accessibilityLabel === "長按確認求援" ||
        collectNodeText(node).includes("求援")),
  );
  expect(buttons.length).toBeGreaterThan(0);
  return buttons[0]!;
}

function findButtonByText(
  renderer: ScreenTestRenderer,
  label: string,
  options?: { includeDisabled?: boolean },
) {
  return renderer.root.findAll(
    (node: { type: unknown; props: Record<string, unknown> }) =>
      (node.type === "Pressable" || node.type === "TouchableOpacity") &&
      (typeof node.props.onPress === "function" ||
        Boolean(options?.includeDisabled && node.props.disabled === true)) &&
      collectNodeText(node).includes(label),
  )[0];
}

describe("Driver App R3-A SOS session/driver/event isolation with real ApiClient", () => {
  beforeEach(async () => {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      value: true,
      writable: true,
      configurable: true,
    });
    storage.clear();
    screenMocks.params = {};
    screenMocks.animatedSequenceDelayMs = 0;
    screenMocks.alerts.mockReset();
    screenMocks.router.push.mockReset();
    screenMocks.router.replace.mockReset();
    screenMocks.pickImages.mockReset();
    screenMocks.pickImages.mockResolvedValue({ canceled: true, assets: [] });
    screenMocks.setItemImpl = null;
    await clearDriverProvisioning();
    storage.set(
      "drts.driver.session",
      JSON.stringify({
        driverId: "drv-first",
        deviceId: "dev-first",
        accessToken: "tok-first",
        refreshToken: "ref-first",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    );
    __resetDriverJobsCacheForTests();
    resetDriverLocale();
    setDriverLocaleOwner("drv-first");
  });

  afterEach(async () => {
    screenMocks.setItemImpl = null;
    vi.useRealTimers();
    await clearDriverProvisioning();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("blocks delayed SOS POST receipt & active case from crossing clearDriverProvisioning -> registerDriverDevice (drv-first -> drv-next) while allowing same-driver control (R3-A)", async () => {
    const delayedSubmit = deferred<Response>();
    let useImmediateForControl = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/auth/driver/device/register")) {
        return makeRegisterSessionResponse("drv-next", "dev-next");
      }
      if (
        url.includes("/api/driver/task-views") ||
        url.includes("/api/driver/tasks")
      ) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/driver/sos-events")) {
        if (useImmediateForControl) {
          return makeSosSubmitResponse({
            driverId: "drv-first",
            sosEventId: "sos-ctrl-1",
            eventNo: "SOS-CTRL",
            auditId: "aud-sos-ctrl",
          });
        }
        return delayedSubmit.promise;
      }
      if (url.includes("/api/driver/sos-events/")) {
        return new Response(
          JSON.stringify({
            data: {
              event: {
                status: "submitted",
                dutyAcknowledgement: {
                  acknowledgedByActorId: null,
                  acknowledgedAt: null,
                  channel: null,
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Same-driver positive control first
    useImmediateForControl = true;
    await initializeDriverIdentity();
    expect(getDriverId()).toBe("drv-first");
    let controlRenderer!: ScreenTestRenderer;
    await act(async () => {
      controlRenderer = createScreen(<Sos />);
    });
    await flush();
    await act(async () => {
      findLongPressSosButton(controlRenderer).props.onLongPress();
    });
    await flush();
    expect(visibleScreenText(controlRenderer)).toContain("SOS-CTRL");
    expect(visibleScreenText(controlRenderer)).toContain("aud-sos-ctrl");
    act(() => controlRenderer.unmount());

    // Reset back to drv-first for delayed cross-driver test
    useImmediateForControl = false;
    await clearDriverProvisioning();
    storage.set(
      "drts.driver.session",
      JSON.stringify({
        driverId: "drv-first",
        deviceId: "dev-first",
        accessToken: "tok-first",
        refreshToken: "ref-first",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    );
    await initializeDriverIdentity();

    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    // Long-press actual Pressable.onLongPress as drv-first
    await act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await flush();

    // Switch driver while POST /api/driver/sos-events is still in flight
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("654321", "0988777666");
    });
    expect(getDriverId()).toBe("drv-next");

    // Resolve old drv-first POST
    delayedSubmit.resolve(
      makeSosSubmitResponse({
        driverId: "drv-first",
        sosEventId: "sos-first-1",
        eventNo: "SOS-FIRST",
        auditId: "aud-sos-first",
      }),
    );
    await flush();

    const text = visibleScreenText(renderer);
    expect(text).not.toContain("SOS-FIRST");
    expect(text).not.toContain("aud-sos-first");
    expect(storage.get("drts.driver.sos.activeCase")).toBeUndefined();

    act(() => renderer.unmount());
  });

  it("drops delayed SOS POST receipt after explicit logout without re-login (R3-A)", async () => {
    const delayedSubmit = deferred<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/auth/driver/device/register")) {
        return makeRegisterSessionResponse("drv-first", "dev-first");
      }
      if (
        url.includes("/api/driver/task-views") ||
        url.includes("/api/driver/tasks")
      ) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/driver/sos-events")) {
        return delayedSubmit.promise;
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    await act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await flush();

    await act(async () => {
      await clearDriverProvisioning();
    });

    delayedSubmit.resolve(
      makeSosSubmitResponse({
        driverId: "drv-first",
        sosEventId: "sos-logout-1",
        eventNo: "SOS-LOGOUT",
        auditId: "aud-sos-logout",
      }),
    );
    await flush();

    const text = visibleScreenText(renderer);
    expect(text).not.toContain("SOS-LOGOUT");
    expect(text).not.toContain("aud-sos-logout");
    expect(storage.get("drts.driver.sos.activeCase")).toBeUndefined();

    // Even if signed back in afterwards, the logged-out receipt must stay discarded
    await act(async () => {
      await registerDriverDevice("123456", "0912345678");
    });
    await flush();
    const reSignedInText = visibleScreenText(renderer);
    expect(reSignedInText).not.toContain("SOS-LOGOUT");
    expect(reSignedInText).not.toContain("aud-sos-logout");

    act(() => renderer.unmount());
  });

  it("blocks delayed attachment confirm receipt and delayed duty-readback poll refresh across driver switch (R3-A)", async () => {
    const delayedConfirm = deferred<Response>();
    const delayedReadbackPoll = deferred<Response>();
    let nextDriverMode = false;

    screenMocks.pickImages.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///tmp/sos-photo.jpg",
          fileName: "sos-photo.jpg",
          mimeType: "image/jpeg",
          fileSize: 1024,
        },
      ],
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "file:///tmp/sos-photo.jpg") {
        return new Response(new Blob(["abc"], { type: "image/jpeg" }), {
          status: 200,
        });
      }
      if (url.includes("/api/auth/driver/device/register")) {
        return makeRegisterSessionResponse("drv-next", "dev-next");
      }
      if (
        url.includes("/api/driver/task-views") ||
        url.includes("/api/driver/tasks")
      ) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/driver/sos-events")) {
        return makeSosSubmitResponse({
          driverId: "drv-first",
          sosEventId: "sos-att-1",
          eventNo: "SOS-ATT-1",
          auditId: "aud-sos-init-1",
        });
      }
      if (url.includes("/attachments/upload-intents")) {
        return new Response(
          JSON.stringify({
            data: {
              objectKey: "sos/sos-att-1/photo.jpg",
              uploadUrl: "https://upload.example.test/photo.jpg",
              method: "PUT",
              headers: {},
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://upload.example.test/photo.jpg") {
        return new Response(null, { status: 200 });
      }
      if (url.includes("/attachments/confirm")) {
        return delayedConfirm.promise;
      }
      if (url.includes("/api/driver/sos-events/sos-att-1")) {
        if (!nextDriverMode) {
          return delayedReadbackPoll.promise;
        }
        return new Response(
          JSON.stringify({
            data: {
              event: {
                status: "submitted",
                dutyAcknowledgement: {
                  acknowledgedByActorId: null,
                  acknowledgedAt: null,
                  channel: null,
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    // Attach photo so submit enters attachment confirm, while readback poll starts concurrently
    const addPhotoBtn = findButtonByText(renderer, "加入附件");
    expect(addPhotoBtn).toBeDefined();
    await act(async () => {
      addPhotoBtn!.props.onPress();
    });
    await flush();

    await act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await flush();

    // Switch driver while /attachments/confirm AND duty-readback GET are in flight
    nextDriverMode = true;
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("654321", "0988777666");
    });
    expect(getDriverId()).toBe("drv-next");

    delayedConfirm.resolve(
      new Response(
        JSON.stringify({
          data: {
            attachment: {
              attachmentId: "att-1",
              sosEventId: "sos-att-1",
              objectKey: "sos/sos-att-1/photo.jpg",
              attachmentType: "photo",
              originalFileName: "sos-photo.jpg",
              mimeType: "image/jpeg",
              fileSize: 1024,
              scanStatus: "pending",
              uploadedAt: "2026-12-14T04:10:02.000Z",
              createdAt: "2026-12-14T04:10:02.000Z",
              updatedAt: "2026-12-14T04:10:02.000Z",
            },
            actionReceipt: {
              actionId: "act-sos-att-1",
              auditId: "aud-sos-att-first",
              resourceType: "sos_attachment",
              resourceId: "att-1",
              status: "completed",
              message: "Attachment confirmed.",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    delayedReadbackPoll.resolve(
      new Response(
        JSON.stringify({
          data: {
            event: {
              status: "acknowledged",
              dutyAcknowledgement: {
                acknowledgedByActorId: "ops-duty-1",
                acknowledgedAt: "2026-12-14T04:10:03.000Z",
                channel: "ops_console",
              },
            },
            refresh: {
              generatedAt: "2026-12-14T05:12:00.000Z",
              staleAfterMs: 5000,
              dataFreshness: "fresh",
              source: "live",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await flush();

    const text = visibleScreenText(renderer);
    expect(text).not.toContain("aud-sos-att-first");
    expect(text).not.toContain("SOS-ATT-1");
    expect(text).not.toContain(
      new Date("2026-12-14T05:12:00.000Z").toLocaleString("zh-TW"),
    );

    act(() => renderer.unmount());
  });

  it("preserves undelivered SOS through 401 session_ended and resends for the same driver upon re-login (R3-A)", async () => {
    let failWith401 = true;
    const submittedKeys: string[] = [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/auth/driver/device/refresh")) {
          return new Response(
            JSON.stringify({
              error: {
                code: "DRIVER_DEVICE_REFRESH_INVALID",
                message: "Refresh expired",
              },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/auth/driver/device/register")) {
          return makeRegisterSessionResponse("drv-first", "dev-first");
        }
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          const headers = new Headers(init?.headers);
          const key = headers.get("idempotency-key");
          if (key) submittedKeys.push(key);
          if (failWith401) {
            return new Response(
              JSON.stringify({
                error: {
                  code: "DRIVER_DEVICE_SESSION_INVALID",
                  message: "Session expired",
                },
              }),
              { status: 401, headers: { "content-type": "application/json" } },
            );
          }
          return makeSosSubmitResponse({
            driverId: "drv-first",
            sosEventId: "sos-same-1",
            eventNo: "SOS-SAME-1",
            auditId: "aud-sos-same-1",
            clientEventId: key ?? "cli-same",
          });
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    await act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await flush();

    // Session ended on 401 -> undelivered SOS is kept in storage
    expect(storage.get("drts.driver.sos.activeCase")).toBeDefined();
    expect(submittedKeys.length).toBeGreaterThanOrEqual(1);

    // Same driver signs back in -> undelivered SOS is restored and resent with same idempotency key
    failWith401 = false;
    await act(async () => {
      await registerDriverDevice("123456", "0912345678");
    });
    await flush();

    const text = visibleScreenText(renderer);
    expect(text).toContain("SOS-SAME-1");
    expect(text).toContain("aud-sos-same-1");
    expect(submittedKeys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(submittedKeys).size).toBe(1);

    act(() => renderer.unmount());
  });

  it("completes SOS POST and persists 201 receipt when Sos unmounts during SecureStore sending write or in-flight POST, without resending on remount, while isolating logout (R4-A)", async () => {
    // 1. Delay SecureStore 'sending' write, unmount before it resolves -> POST still fires and 201 receipt lands
    const delayedSendingWrite = deferred<void>();
    let postCount = 0;
    let firstClientEventId: string | null = null;
    screenMocks.setItemImpl = async (key, value) => {
      if (
        key === "drts.driver.sos.activeCase" &&
        value.includes('"syncState":"sending"')
      ) {
        await delayedSendingWrite.promise;
      }
      storage.set(key, value);
    };

    const fetchMock1 = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          postCount += 1;
          const headers = new Headers(init?.headers);
          firstClientEventId = headers.get("idempotency-key");
          return makeSosSubmitResponse({
            driverId: "drv-first",
            sosEventId: "sos-unmount-1",
            eventNo: "SOS-UNMOUNT-1",
            auditId: "aud-unmount-1",
            clientEventId: firstClientEventId ?? "cli-1",
          });
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock1);

    await initializeDriverIdentity();
    let renderer1!: ScreenTestRenderer;
    await act(async () => {
      renderer1 = createScreen(<Sos />);
    });
    await flush();

    await act(async () => {
      findLongPressSosButton(renderer1).props.onLongPress();
    });
    await flush();
    expect(postCount).toBe(0);

    // Unmount Sos while SecureStore sending write is still pending, then release write
    act(() => renderer1.unmount());
    delayedSendingWrite.resolve();
    await flush();
    await flush();

    expect(postCount).toBe(1);
    const storedAfter1 = JSON.parse(
      storage.get("drts.driver.sos.activeCase") ?? "null",
    );
    expect(storedAfter1).not.toBeNull();
    expect(storedAfter1.receipt?.eventNo).toBe("SOS-UNMOUNT-1");
    expect(storedAfter1.syncState).not.toBe("sending");

    // 2. Delay POST /api/driver/sos-events, unmount after POST dispatched, remount while in-flight (no duplicate POST), then resolve 201
    screenMocks.setItemImpl = null;
    storage.delete("drts.driver.sos.activeCase");
    await clearDriverProvisioning();
    storage.set(
      "drts.driver.session",
      JSON.stringify({
        driverId: "drv-first",
        deviceId: "dev-first",
        accessToken: "tok-first",
        refreshToken: "ref-first",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    );
    await initializeDriverIdentity();

    const delayedPost = deferred<Response>();
    let postCount2 = 0;
    const postKeys2: string[] = [];
    const fetchMock2 = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          postCount2 += 1;
          const headers = new Headers(init?.headers);
          const key = headers.get("idempotency-key");
          if (key) postKeys2.push(key);
          return delayedPost.promise;
        }
        if (url.includes("/api/driver/sos-events/sos-unmount-2")) {
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  status: "submitted",
                  dutyAcknowledgement: {
                    acknowledgedByActorId: null,
                    acknowledgedAt: null,
                    channel: null,
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock2);

    let renderer2!: ScreenTestRenderer;
    await act(async () => {
      renderer2 = createScreen(<Sos />);
    });
    await flush();
    await act(async () => {
      findLongPressSosButton(renderer2).props.onLongPress();
    });
    await flush();
    expect(postCount2).toBe(1);

    // Unmount while POST is in flight, remount while still in flight -> must not resend
    act(() => renderer2.unmount());
    let renderer2Reopened!: ScreenTestRenderer;
    await act(async () => {
      renderer2Reopened = createScreen(<Sos />);
    });
    await flush();
    expect(postCount2).toBe(1);

    // Unmount again before 201 returns -> still persists receipt cleanly in SecureStore
    act(() => renderer2Reopened.unmount());
    delayedPost.resolve(
      makeSosSubmitResponse({
        driverId: "drv-first",
        sosEventId: "sos-unmount-2",
        eventNo: "SOS-UNMOUNT-2",
        auditId: "aud-unmount-2",
        clientEventId: postKeys2[0]!,
      }),
    );
    await flush();
    await flush();

    const storedAfter2 = JSON.parse(
      storage.get("drts.driver.sos.activeCase") ?? "null",
    );
    expect(storedAfter2?.receipt?.eventNo).toBe("SOS-UNMOUNT-2");
    expect(storedAfter2?.syncState).not.toBe("sending");

    // Reopen after delivery -> renders delivered case, zero extra POSTs
    let renderer2After!: ScreenTestRenderer;
    await act(async () => {
      renderer2After = createScreen(<Sos />);
    });
    await flush();
    expect(postCount2).toBe(1);
    expect(visibleScreenText(renderer2After)).toContain("SOS-UNMOUNT-2");
    act(() => renderer2After.unmount());

    // 3. Unmount during failed POST (500) -> persists failed_retryable; unmount + explicit logout -> discards
    storage.delete("drts.driver.sos.activeCase");
    const delayedFailPost = deferred<Response>();
    let failStage = true;
    const fetchMock3 = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url.includes("/api/driver/task-views") ||
        url.includes("/api/driver/tasks")
      ) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/driver/sos-events")) {
        return delayedFailPost.promise;
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock3);

    let renderer3!: ScreenTestRenderer;
    await act(async () => {
      renderer3 = createScreen(<Sos />);
    });
    await flush();
    await act(async () => {
      findLongPressSosButton(renderer3).props.onLongPress();
    });
    await flush();
    act(() => renderer3.unmount());

    delayedFailPost.resolve(
      new Response(
        JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }),
        {
          status: 500,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    await flush();
    await flush();

    const storedAfterFail = JSON.parse(
      storage.get("drts.driver.sos.activeCase") ?? "null",
    );
    expect(storedAfterFail?.receipt).toBeNull();
    expect(storedAfterFail?.syncState).toBe("failed_retryable");
    expect(failStage).toBe(true);
    failStage = false;

    // Logout isolation while unmounted during in-flight POST
    storage.delete("drts.driver.sos.activeCase");
    const delayedLogoutPost = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          return delayedLogoutPost.promise;
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    let renderer4!: ScreenTestRenderer;
    await act(async () => {
      renderer4 = createScreen(<Sos />);
    });
    await flush();
    await act(async () => {
      findLongPressSosButton(renderer4).props.onLongPress();
    });
    await flush();
    act(() => renderer4.unmount());

    await act(async () => {
      await clearDriverProvisioning();
    });
    delayedLogoutPost.resolve(
      makeSosSubmitResponse({
        driverId: "drv-first",
        sosEventId: "sos-unmount-logout",
        eventNo: "SOS-UNMOUNT-LOGOUT",
        auditId: "aud-unmount-logout",
      }),
    );
    await flush();
    expect(storage.get("drts.driver.sos.activeCase")).toBeUndefined();
  });

  it("discards delayed ImagePicker attachment and clears SOS draft fields across driver switch (R4-B1)", async () => {
    const delayedPick = deferred<{
      canceled: boolean;
      assets: Array<Record<string, unknown>>;
    }>();
    screenMocks.pickImages.mockImplementationOnce(() => delayedPick.promise);
    const fetchedUrls: string[] = [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        fetchedUrls.push(url);
        if (url.includes("/api/auth/driver/device/register")) {
          return makeRegisterSessionResponse("drv-next", "dev-next");
        }
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          const headers = new Headers(init?.headers);
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          expect(body.description ?? "").not.toContain("A-secret-details");
          return makeSosSubmitResponse({
            driverId: "drv-next",
            sosEventId: "sos-b-1",
            eventNo: "SOS-B-1",
            auditId: "aud-b-1",
            clientEventId: headers.get("idempotency-key") ?? "cli-b",
          });
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    // Driver A types details and taps '加入附件'
    const inputs = renderer.root.findAll(
      (node: { type: unknown }) => node.type === "TextInput",
    );
    expect(inputs.length).toBeGreaterThan(0);
    await act(async () => {
      inputs[0]!.props.onChangeText("A-secret-details");
    });

    const addPhotoBtn = findButtonByText(renderer, "加入附件");
    expect(addPhotoBtn).toBeDefined();
    await act(async () => {
      addPhotoBtn!.props.onPress();
    });

    // Switch driver A -> B before ImagePicker resolves
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("654321", "0988777666");
    });
    expect(getDriverId()).toBe("drv-next");

    // Now resolve A's ImagePicker with A's file URI
    delayedPick.resolve({
      canceled: false,
      assets: [
        {
          uri: "file:///tmp/driver-a-private.jpg",
          fileName: "driver-a-private.jpg",
          mimeType: "image/jpeg",
          fileSize: 2048,
        },
      ],
    });
    await flush();

    // B long-presses SOS directly without selecting any files
    await act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await flush();

    const storedCase = JSON.parse(
      storage.get("drts.driver.sos.activeCase") ?? "null",
    );
    expect(storedCase?.ownerDriverId).toBe("drv-next");
    expect(storedCase?.attachments).toEqual([]);
    expect(fetchedUrls.some((u) => u.includes("driver-a-private.jpg"))).toBe(
      false,
    );
    expect(
      fetchedUrls.some((u) => u.includes("/attachments/upload-intents")),
    ).toBe(false);

    act(() => renderer.unmount());
  });

  it("clears previous SOS eventNo, ActionReceipt, and readbackRefresh when starting a second SOS after false alarm (R4-C)", async () => {
    let submitCount = 0;
    const delayedSecondPost = deferred<Response>();
    let failSecond = false;

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          submitCount += 1;
          const headers = new Headers(init?.headers);
          const key = headers.get("idempotency-key") ?? `cli-${submitCount}`;
          if (submitCount === 1) {
            return makeSosSubmitResponse({
              driverId: "drv-first",
              sosEventId: "sos-1",
              eventNo: "SOS-FIRST-R4C",
              auditId: "aud-done",
              clientEventId: key,
            });
          }
          if (failSecond) {
            return new Response(
              JSON.stringify({
                error: { code: "BAD_GATEWAY", message: "retry" },
              }),
              { status: 502, headers: { "content-type": "application/json" } },
            );
          }
          return delayedSecondPost.promise;
        }
        if (url.includes("/api/driver/sos-events/sos-1")) {
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  status: "acknowledged",
                  dutyAcknowledgement: {
                    acknowledgedByActorId: "duty-1",
                    acknowledgedAt: "2026-12-14T04:10:05.000Z",
                    channel: "ops_console",
                  },
                },
                refresh: {
                  generatedAt: "2026-12-14T04:10:05.000Z",
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/sos-events/sos-2")) {
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  status: "submitted",
                  dutyAcknowledgement: {
                    acknowledgedByActorId: null,
                    acknowledgedAt: null,
                    channel: null,
                  },
                },
                refresh: {
                  generatedAt: "2026-12-14T04:25:00.000Z",
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    // First SOS succeeds + GET readback returns refresh
    await act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await flush();

    const afterFirstText = visibleScreenText(renderer);
    expect(afterFirstText).toContain("SOS-FIRST-R4C");
    expect(afterFirstText).toContain("aud-done");
    const firstRefreshTag = new Date("2026-12-14T04:10:05.000Z").toLocaleString(
      "zh-TW",
    );
    expect(afterFirstText).toContain(firstRefreshTag);

    // Operate FalseAlarmSlider (layout 300, dx 248, release, confirm Alert)
    const trackNode = renderer.root.findAll(
      (node: { props: Record<string, unknown> }) =>
        typeof node.props.onLayout === "function" &&
        collectNodeText(node).includes("向右滑，標記為誤觸"),
    )[0];
    expect(trackNode).toBeDefined();
    await act(async () => {
      trackNode!.props.onLayout({ nativeEvent: { layout: { width: 300 } } });
    });
    const thumbNode = renderer.root.findAll(
      (node: { props: Record<string, unknown> }) =>
        typeof node.props.onPanResponderMove === "function" &&
        typeof node.props.onPanResponderRelease === "function",
    )[0];
    expect(thumbNode).toBeDefined();
    await act(async () => {
      thumbNode!.props.onPanResponderMove({}, { dx: 248, dy: 0 });
    });
    await act(async () => {
      thumbNode!.props.onPanResponderRelease({}, { dx: 248, dy: 0 });
    });

    const lastAlertArgs = screenMocks.alerts.mock.calls.at(-1);
    const confirmBtn = (
      lastAlertArgs?.[2] as
        | Array<{ text?: string; onPress?: () => void }>
        | undefined
    )?.find((b) => typeof b.onPress === "function");
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.onPress!();
    });
    await flush();

    // Long-press second SOS while POST is pending
    await act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await flush();

    const pendingSecondText = visibleScreenText(renderer);
    expect(pendingSecondText).not.toContain("SOS-FIRST-R4C");
    expect(pendingSecondText).not.toContain("aud-done");
    expect(pendingSecondText).not.toContain(firstRefreshTag);

    // Fail second SOS first -> still must not show first SOS receipt/refresh
    failSecond = true;
    delayedSecondPost.resolve(
      new Response(
        JSON.stringify({ error: { code: "BAD_GATEWAY", message: "retry" } }),
        { status: 502, headers: { "content-type": "application/json" } },
      ),
    );
    await flush();

    const failedSecondText = visibleScreenText(renderer);
    expect(failedSecondText).not.toContain("SOS-FIRST-R4C");
    expect(failedSecondText).not.toContain("aud-done");
    expect(failedSecondText).not.toContain(firstRefreshTag);

    // Retry second SOS and succeed -> shows SOS-SECOND-R4C + aud-second + new refresh
    failSecond = false;
    const delayedRetryPost = deferred<Response>();
    const prevImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/driver/sos-events")) {
          return delayedRetryPost.promise;
        }
        return prevImpl(input, init);
      },
    );
    const resendBtn = findButtonByText(renderer, "重新送出");
    expect(resendBtn).toBeDefined();
    await act(async () => {
      resendBtn!.props.onPress();
    });
    await flush();
    delayedRetryPost.resolve(
      makeSosSubmitResponse({
        driverId: "drv-first",
        sosEventId: "sos-2",
        eventNo: "SOS-SECOND-R4C",
        auditId: "aud-second",
      }),
    );
    await flush();

    const deliveredSecondText = visibleScreenText(renderer);
    expect(deliveredSecondText).toContain("SOS-SECOND-R4C");
    expect(deliveredSecondText).toContain("aud-second");
    expect(deliveredSecondText).not.toContain("SOS-FIRST-R4C");
    expect(deliveredSecondText).not.toContain("aud-done");
    expect(deliveredSecondText).toContain(
      new Date("2026-12-14T04:25:00.000Z").toLocaleString("zh-TW"),
    );

    act(() => renderer.unmount());
  });

  it("prevents delayed receipt SecureStore write from overwriting next driver's SOS activeCase across logout + driver switch (R4-B2)", async () => {
    const delayedFirstReceiptWrite = deferred<void>();
    let currentSessionDriver = "drv-first";

    screenMocks.setItemImpl = async (key: string, value: string) => {
      if (
        key === "drts.driver.sos.activeCase" &&
        value.includes("SOS-drv-first") &&
        value.includes('"receipt":{')
      ) {
        await delayedFirstReceiptWrite.promise;
      }
      storage.set(key, value);
    };

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/auth/driver/device/register")) {
          currentSessionDriver = "drv-next";
          return makeRegisterSessionResponse("drv-next", "dev-next");
        }
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          const headers = new Headers(init?.headers);
          const key =
            headers.get("idempotency-key") ?? `cli-${currentSessionDriver}`;
          return makeSosSubmitResponse({
            driverId: currentSessionDriver,
            sosEventId: `sos-${currentSessionDriver}`,
            eventNo: `SOS-${currentSessionDriver}`,
            auditId: `aud-${currentSessionDriver}`,
            clientEventId: key,
          });
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    // Driver A triggers SOS -> POST succeeds -> receipt SecureStore write pauses on delayedFirstReceiptWrite
    await act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await flush();

    // Logout A & register B while A's receipt write is suspended
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("123456", "0912345678");
    });
    expect(getDriverId()).toBe("drv-next");
    await flush();

    // Driver B triggers SOS -> stores SOS-drv-next
    await act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await flush();

    const storedBeforeRelease = storage.get("drts.driver.sos.activeCase") ?? "";
    expect(storedBeforeRelease).toContain("SOS-drv-next");
    expect(storedBeforeRelease).not.toContain("SOS-drv-first");

    // Release A's delayed receipt SecureStore write
    delayedFirstReceiptWrite.resolve();
    await flush();
    await flush();

    const storedAfterRelease = storage.get("drts.driver.sos.activeCase") ?? "";
    expect(storedAfterRelease).toContain("SOS-drv-next");
    expect(storedAfterRelease).not.toContain("SOS-drv-first");
    expect(visibleScreenText(renderer)).toContain("SOS-drv-next");
    expect(visibleScreenText(renderer)).not.toContain("SOS-drv-first");

    act(() => renderer.unmount());
  });
});

function makeForwardedBroadcastView(
  taskId: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    taskId,
    orderId: taskId,
    orderDomain: "forwarded",
    sourcePlatform: "forwarder_sandbox",
    platformDisplayName: "Forwarder Sandbox",
    externalOrderId: `SBX-${taskId}`,
    localStatus: "broadcasted",
    driverActionState: "action_required",
    allowedActions: ["accept", "reject"],
    availableActions: [
      { action: "accept", enabled: true, riskLevel: "low" },
      {
        action: "reject",
        enabled: true,
        riskLevel: "medium",
        requiresReason: false,
      },
    ],
    routeLocked: true,
    requiresManualFallback: false,
    requiresReauth: false,
    syncIssueSummary: null,
    blockingReason: null,
    pickupSummary: "台北車站",
    dropoffSummary: "松山機場",
    refresh: {
      generatedAt: "2026-12-14T04:10:00.000Z",
      staleAfterMs: 5000,
      dataFreshness: "fresh",
      source: "live",
    },
    ...overrides,
  };
}

describe("Driver App R3-B Trip offline/stale forwarded offer action lock with real ApiClient", () => {
  beforeEach(async () => {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      value: true,
      writable: true,
      configurable: true,
    });
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    vi.setSystemTime(new Date("2026-12-14T04:10:00.000Z"));
    storage.clear();
    screenMocks.params = { taskId: "FWD-rej-001" };
    screenMocks.alerts.mockReset();
    screenMocks.router.push.mockReset();
    screenMocks.router.replace.mockReset();
    await clearDriverProvisioning();
    storage.set(
      "drts.driver.session",
      JSON.stringify({
        driverId: "drv-trip-001",
        deviceId: "dev-trip-001",
        accessToken: "tok-trip-001",
        refreshToken: "ref-trip-001",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    );
    __resetDriverJobsCacheForTests();
    resetDriverLocale();
    setDriverLocaleOwner("drv-trip-001");
  });

  afterEach(async () => {
    screenMocks.setItemImpl = null;
    vi.useRealTimers();
    await clearDriverProvisioning();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function flushFake() {
    await act(async () => {
      for (let index = 0; index < 15; index++) await Promise.resolve();
    });
  }

  it.each(["accept", "reject"] as const)(
    "locks forwarded %s after network disconnect (+15s poll TypeError) and blocks POST even if pressed (R3-B)",
    async (action) => {
      let offline = false;
      const postedActions: string[] = [];

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/driver/tasks")) {
          if (offline) throw new TypeError("Network request failed");
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/api/driver/task-views")) {
          if (offline) throw new TypeError("Network request failed");
          return new Response(
            JSON.stringify({
              data: {
                items: [makeForwardedBroadcastView("FWD-rej-001")],
                refresh: {
                  generatedAt: "2026-12-14T04:10:00.000Z",
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
                opsInstructions: [],
                matchingSuppressions: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/platform-presence")) {
          if (offline) throw new TypeError("Network request failed");
          return new Response(
            JSON.stringify({
              data: {
                driverId: "drv-trip-001",
                presences: [
                  {
                    platformCode: "forwarder_sandbox",
                    driverId: "drv-trip-001",
                    status: "online",
                    bindingState: "bound_online",
                    accountId: "acc-1",
                    eligibility: "eligible",
                    reauthRequired: false,
                    updatedAt: "2026-12-14T04:10:00.000Z",
                    availableActions: [],
                  },
                ],
                adapterStatuses: [],
                matchingSuppressions: [],
                opsInstructions: [],
                refresh: {
                  generatedAt: "2026-12-14T04:10:00.000Z",
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url.includes("/api/driver/forwarded-orders/FWD-rej-001/accept") ||
          url.includes("/api/driver/forwarded-orders/FWD-rej-001/reject")
        ) {
          postedActions.push(url);
          return new Response(JSON.stringify({ data: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      await initializeDriverIdentity();

      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Trip />);
      });
      await flushFake();

      const label = action === "accept" ? "接受平台訂單" : "婉拒平台訂單";
      const onlineBtn = findButtonByText(renderer, label);
      expect(onlineBtn).toBeDefined();
      expect(onlineBtn!.props.disabled).toBe(false);

      // Disconnect network and advance past 15s poll interval (staleAfterMs=5000)
      offline = true;
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();

      const offlineBtn = findButtonByText(renderer, label, {
        includeDisabled: true,
      });
      expect(offlineBtn).toBeDefined();
      expect(offlineBtn!.props.disabled).toBe(true);
      expect(offlineBtn!.props.onPress).toBeUndefined();

      // Even if the underlying ActionButton onPress handler is invoked directly, submission must remain blocked
      const actionBtnNode = renderer.root.findAll(
        (node: { type: unknown; props: Record<string, unknown> }) =>
          typeof node.type === "function" &&
          node.props.label === label &&
          typeof node.props.onPress === "function",
      )[0];
      expect(actionBtnNode).toBeDefined();
      await act(async () => {
        void (actionBtnNode!.props.onPress as () => unknown)();
      });
      await flushFake();

      expect(postedActions).toEqual([]);
      expect(visibleScreenText(renderer)).toContain("台北車站");

      act(() => renderer.unmount());
    },
  );

  it("unlocks forwarded actions after reconnect with live broadcasted view, and stays locked if platform cancelled during outage (R3-B)", async () => {
    let mode: "online_offer" | "offline" | "platform_cancelled" =
      "online_offer";
    const postedActions: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/driver/tasks")) {
        if (mode === "offline") throw new TypeError("Network request failed");
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        if (mode === "offline") throw new TypeError("Network request failed");
        const nowIso = new Date().toISOString();
        const view =
          mode === "platform_cancelled"
            ? makeForwardedBroadcastView("FWD-rej-001", {
                localStatus: "cancelled_by_platform",
                nativeStatus: "cancelled_by_platform",
                driverActionState: "blocked",
                allowedActions: [],
                availableActions: [],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              })
            : makeForwardedBroadcastView("FWD-rej-001", {
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              });
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              refresh: view.refresh,
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        if (mode === "offline") throw new TypeError("Network request failed");
        const nowIso = new Date().toISOString();
        return new Response(
          JSON.stringify({
            data: {
              driverId: "drv-trip-001",
              presences: [
                {
                  platformCode: "forwarder_sandbox",
                  driverId: "drv-trip-001",
                  status: "online",
                  bindingState: "bound_online",
                  accountId: "acc-1",
                  eligibility: "eligible",
                  reauthRequired: false,
                  updatedAt: nowIso,
                  availableActions: [],
                },
              ],
              adapterStatuses: [],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-rej-001/accept")) {
        postedActions.push("accept");
        return new Response(
          JSON.stringify({
            data: {
              action: "accept",
              outcome: "accept_pending",
              driverMessage: "已送出接單請求。",
              taskView: makeForwardedBroadcastView("FWD-rej-001", {
                localStatus: "accept_pending",
                driverActionState: "awaiting_platform",
                allowedActions: [],
                availableActions: [],
              }),
              actionReceipt: {
                actionId: "act-fwd-acc-1",
                auditId: "aud-fwd-acc-1",
                resourceType: "forwarded_order",
                resourceId: "FWD-rej-001",
                status: "accepted",
                message: "已送出接單請求。",
              },
              managementCorrelationIds: {
                mirrorOrderId: "FWD-rej-001",
                reconciliationJobId: null,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    await flushFake();

    // Go offline -> locked
    mode = "offline";
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    await flushFake();
    expect(
      findButtonByText(renderer, "接受平台訂單", { includeDisabled: true })
        ?.props.disabled,
    ).toBe(true);

    // Reconnect with platform_cancelled -> stays locked and shows cancelled
    mode = "platform_cancelled";
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    await flushFake();
    expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
    expect(visibleScreenText(renderer)).toContain("平台取消");
    expect(postedActions).toEqual([]);

    // Reconnect with fresh live broadcasted offer -> unlocks and submits
    mode = "online_offer";
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    await flushFake();
    const reconnectedAccept = findButtonByText(renderer, "接受平台訂單");
    expect(reconnectedAccept).toBeDefined();
    expect(reconnectedAccept!.props.disabled).toBe(false);

    await act(async () => {
      reconnectedAccept!.props.onPress();
    });
    await flushFake();
    expect(postedActions).toEqual(["accept"]);
    expect(visibleScreenText(renderer)).toContain("aud-fwd-acc-1");

    act(() => renderer.unmount());
  });

  it("locks Trip forwarded accept & reject when staleAfterMs expires (+6000ms) or after POST TypeError, until fresh live reload (R4-E)", async () => {
    let failPosts = true;
    // Trip polls /trip every 3s now (refresh tier T1 Fast), which keeps
    // task-views fresh well under staleAfterMs=5000 during healthy
    // connectivity. To exercise the staleness lockout itself, simulate a
    // network outage (poll fetches fail, same as the R3-B "network
    // disconnect" tests above) until the test explicitly reconnects.
    let taskViewsOnline = true;
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/driver/tasks")) {
        if (!taskViewsOnline) throw new TypeError("Network request failed");
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        if (!taskViewsOnline) throw new TypeError("Network request failed");
        return new Response(
          JSON.stringify({
            data: {
              items: [
                makeForwardedBroadcastView("FWD-rej-001", {
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 5000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                }),
              ],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        if (!taskViewsOnline) throw new TypeError("Network request failed");
        return new Response(
          JSON.stringify({
            data: {
              driverId: "drv-trip-001",
              presences: [
                {
                  platformCode: "forwarder_sandbox",
                  driverId: "drv-trip-001",
                  status: "online",
                  bindingState: "bound_online",
                  accountId: "acc-1",
                  eligibility: "eligible",
                  reauthRequired: false,
                  updatedAt: nowIso,
                  availableActions: [],
                },
              ],
              adapterStatuses: [],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/driver/forwarded-orders/FWD-rej-001/accept") ||
        url.includes("/api/driver/forwarded-orders/FWD-rej-001/reject")
      ) {
        postCalls.push(url);
        if (failPosts) {
          throw new TypeError("Network request failed");
        }
        return new Response(
          JSON.stringify({
            data: {
              action: url.endsWith("/accept") ? "accept" : "reject",
              outcome: url.endsWith("/accept")
                ? "confirmed_by_platform"
                : "rejected",
              driverMessage: "OK",
              taskView: null,
              actionReceipt: {
                actionId: "act-r4e-1",
                auditId: "aud-r4e-1",
                resourceType: "forwarded_order",
                resourceId: "FWD-rej-001",
                status: "completed",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    try {
      await flushFake();

      // 1. Disconnect, then advance +6000ms (past staleAfterMs=5000) with no
      // successful poll able to land -> buttons must disable & send 0 POSTs
      taskViewsOnline = false;
      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      await flushFake();

      const expiredAccept = findButtonByText(renderer, "接受平台訂單", {
        includeDisabled: true,
      });
      const expiredReject = findButtonByText(renderer, "婉拒平台訂單", {
        includeDisabled: true,
      });
      expect(expiredAccept?.props.disabled).toBe(true);
      expect(expiredReject?.props.disabled).toBe(true);
      expect(postCalls).toHaveLength(0);

      // 2. Reconnect, refresh with live fresh view, then fail accept POST with TypeError -> 2nd press must send 0 extra POSTs
      taskViewsOnline = true;
      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });
      await flushFake();

      const liveAccept = findButtonByText(renderer, "接受平台訂單");
      expect(liveAccept?.props.disabled).toBe(false);
      await act(async () => {
        liveAccept!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      const lockedAfterError = findButtonByText(renderer, "接受平台訂單", {
        includeDisabled: true,
      });
      expect(lockedAfterError?.props.disabled).toBe(true);
      if (typeof lockedAfterError?.props.onPress === "function") {
        await act(async () => {
          lockedAfterError.props.onPress();
        });
        await flushFake();
      }
      expect(postCalls).toHaveLength(1);

      // 3. Reconnect with fresh live authorization -> restores and succeeds
      failPosts = false;
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();
      const restoredAccept = findButtonByText(renderer, "接受平台訂單");
      expect(restoredAccept?.props.disabled).toBe(false);
      await act(async () => {
        restoredAccept!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("locks Trip accept, reject, instruction actions, and confirm modal after 409 FORWARDED_OFFER_SUPERSEDED until fresh valid live reload (R7-C)", async () => {
    let phase: "superseded_409" | "cancelled" | "recovered" = "superseded_409";
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        const view =
          phase === "cancelled"
            ? makeForwardedBroadcastView("FWD-rej-001", {
                localStatus: "cancelled_by_platform",
                nativeStatus: "cancelled_by_platform",
                driverActionState: "read_only",
                allowedActions: [],
                availableActions: [],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              })
            : makeForwardedBroadcastView("FWD-rej-001", {
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              });
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions:
                phase === "cancelled"
                  ? []
                  : [
                      {
                        instructionId: "inst-r7c-trip",
                        kind: "forwarded_offer_action_required",
                        severity: "info",
                        title: "Offer available",
                        message: "Accept or reject this offer.",
                        driverId: "drv-trip-001",
                        platformCode: "forwarder_sandbox",
                        taskId: "FWD-rej-001",
                        orderId: "FWD-rej-001",
                        effectiveAt: nowIso,
                        availableActions: [
                          { action: "accept", enabled: true, riskLevel: "low" },
                          {
                            action: "reject",
                            enabled: true,
                            riskLevel: "medium",
                          },
                        ],
                      },
                    ],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        return new Response(
          JSON.stringify({
            data: {
              driverId: "drv-trip-001",
              presences: [
                {
                  platformCode: "forwarder_sandbox",
                  driverId: "drv-trip-001",
                  status: "online",
                  bindingState: "bound_online",
                  accountId: "acc-1",
                  eligibility: "eligible",
                  reauthRequired: false,
                  updatedAt: nowIso,
                  availableActions: [],
                },
              ],
              adapterStatuses: [],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/driver/forwarded-orders/FWD-rej-001/accept") ||
        url.includes("/api/driver/forwarded-orders/FWD-rej-001/reject")
      ) {
        postCalls.push(url);
        if (phase === "superseded_409") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORWARDED_OFFER_SUPERSEDED",
                message: "Forwarded offer was re-dispatched.",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              action: url.endsWith("/accept") ? "accept" : "reject",
              outcome: url.endsWith("/accept") ? "accept_pending" : "rejected",
              driverMessage: "OK",
              taskView: makeForwardedBroadcastView("FWD-rej-001", {
                localStatus: url.endsWith("/accept")
                  ? "accept_pending"
                  : "rejected",
                driverActionState: url.endsWith("/accept")
                  ? "awaiting_platform"
                  : "read_only",
                allowedActions: [],
                availableActions: [],
              }),
              actionReceipt: {
                actionId: "act-r7c-trip",
                auditId: "aud-r7c-trip",
                resourceType: "forwarded_order",
                resourceId: "FWD-rej-001",
                status: "accepted",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    try {
      await flushFake();

      // 1. Fresh 5s accept gets 409 FORWARDED_OFFER_SUPERSEDED
      const initialAccept = findButtonByText(renderer, "接受平台訂單");
      expect(initialAccept?.props.disabled).toBe(false);
      await act(async () => {
        initialAccept!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Within 5s without reload: accept, reject, and instruction buttons must all stay locked
      const lockedAccept = findButtonByText(renderer, "接受平台訂單", {
        includeDisabled: true,
      });
      const lockedReject = findButtonByText(renderer, "婉拒平台訂單", {
        includeDisabled: true,
      });
      expect(lockedAccept?.props.disabled).toBe(true);
      expect(lockedReject?.props.disabled).toBe(true);

      await act(async () => {
        lockedAccept?.props.onPress?.();
        lockedReject?.props.onPress?.();
        findButtonByText(renderer, "accept", {
          includeDisabled: true,
        })?.props.onPress?.();
        findButtonByText(renderer, "reject", {
          includeDisabled: true,
        })?.props.onPress?.();
      });
      await flushFake();
      expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
      expect(postCalls).toHaveLength(1);

      // 2. Live reload with cancelled descriptor keeps actions unavailable (0 extra POSTs)
      phase = "cancelled";
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();
      expect(
        findButtonByText(renderer, "接受平台訂單", { includeDisabled: true }),
      ).toBeUndefined();
      expect(postCalls).toHaveLength(1);

      // 3. Live reload with fresh new-round valid descriptor restores accept
      phase = "recovered";
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();
      const recoveredAccept = findButtonByText(renderer, "接受平台訂單");
      expect(recoveredAccept?.props.disabled).toBe(false);
      await act(async () => {
        recoveredAccept!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
      expect(visibleScreenText(renderer)).toContain("aud-r7c-trip");
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("invalidates pre-error in-flight Trip /task-views reads on 409 so deferred GETs never unlock accept, reject, instructions, or confirm modal (R8-C)", async () => {
    let phase: "superseded_409" | "stale_cache" | "recovered" =
      "superseded_409";
    let taskViewsCallCount = 0;
    let releaseDeferredGet!: () => void;
    const deferredGetPromise = new Promise<void>((resolve) => {
      releaseDeferredGet = resolve;
    });
    let deferredGetStarted!: () => void;
    const deferredGetStartedPromise = new Promise<void>((resolve) => {
      deferredGetStarted = resolve;
    });
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        taskViewsCallCount += 1;
        if (taskViewsCallCount === 3) {
          deferredGetStarted();
          await deferredGetPromise;
        }
        const refresh =
          phase === "stale_cache"
            ? {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "stale" as const,
                source: "cache" as const,
              }
            : {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh" as const,
                source: "live" as const,
              };
        const view = makeForwardedBroadcastView("FWD-r8c-trip", { refresh });
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              refresh,
              opsInstructions: [
                {
                  instructionId: "inst-r8c-trip",
                  kind: "forwarded_offer_action_required",
                  severity: "info",
                  title: "Offer available",
                  message: "Accept or reject this offer.",
                  driverId: "drv-trip-001",
                  platformCode: "forwarder_sandbox",
                  taskId: "FWD-r8c-trip",
                  orderId: "FWD-r8c-trip",
                  effectiveAt: nowIso,
                  availableActions: [
                    { action: "accept", enabled: true, riskLevel: "low" },
                    { action: "reject", enabled: true, riskLevel: "medium" },
                  ],
                },
              ],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        return new Response(
          JSON.stringify({
            data: {
              driverId: "drv-trip-001",
              presences: [
                {
                  platformCode: "forwarder_sandbox",
                  driverId: "drv-trip-001",
                  status: "online",
                  bindingState: "bound_online",
                  accountId: "acc-1",
                  eligibility: "eligible",
                  reauthRequired: false,
                  updatedAt: nowIso,
                  availableActions: [],
                },
              ],
              adapterStatuses: [],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/driver/forwarded-orders/FWD-r8c-trip/accept") ||
        url.includes("/api/driver/forwarded-orders/FWD-r8c-trip/reject")
      ) {
        postCalls.push(url);
        if (phase === "superseded_409") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORWARDED_OFFER_SUPERSEDED",
                message: "Forwarded offer was re-dispatched.",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              action: url.endsWith("/accept") ? "accept" : "reject",
              outcome: url.endsWith("/accept") ? "accept_pending" : "rejected",
              driverMessage: "OK",
              taskView: makeForwardedBroadcastView("FWD-r8c-trip", {
                localStatus: url.endsWith("/accept")
                  ? "accept_pending"
                  : "rejected",
                driverActionState: url.endsWith("/accept")
                  ? "awaiting_platform"
                  : "read_only",
                allowedActions: [],
                availableActions: [],
              }),
              actionReceipt: {
                actionId: "act-r8c-trip",
                auditId: "aud-r8c-trip",
                resourceType: "forwarded_order",
                resourceId: "FWD-r8c-trip",
                status: "accepted",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    screenMocks.params = { taskId: "FWD-r8c-trip" };
    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    try {
      await flushFake();
      expect(taskViewsCallCount).toBe(1);

      // +13s manual refresh succeeds (2nd /task-views)
      await act(async () => {
        vi.advanceTimersByTime(13_000);
        findButtonByText(renderer, "重新整理")!.props.onPress();
      });
      await flushFake();
      expect(taskViewsCallCount).toBe(2);

      // +2s 15s background interval starts 3rd /task-views -> hold response
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      await deferredGetStartedPromise;
      expect(taskViewsCallCount).toBe(3);

      // Within 5s window, accept hits 409 FORWARDED_OFFER_SUPERSEDED
      const acceptBtn = findButtonByText(renderer, "接受平台訂單");
      expect(acceptBtn?.props.disabled).toBe(false);
      await act(async () => {
        acceptBtn!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);
      expect(
        findButtonByText(renderer, "接受平台訂單", { includeDisabled: true })
          ?.props.disabled,
      ).toBe(true);

      // Release pre-409 3rd /task-views -> MUST NOT unlock!
      await act(async () => {
        releaseDeferredGet();
      });
      await flushFake();

      const lockedAccept = findButtonByText(renderer, "接受平台訂單", {
        includeDisabled: true,
      });
      const lockedReject = findButtonByText(renderer, "婉拒平台訂單", {
        includeDisabled: true,
      });
      expect(lockedAccept?.props.disabled).toBe(true);
      expect(lockedReject?.props.disabled).toBe(true);
      await act(async () => {
        lockedAccept?.props.onPress?.();
        lockedReject?.props.onPress?.();
        findButtonByText(renderer, "accept", {
          includeDisabled: true,
        })?.props.onPress?.();
        findButtonByText(renderer, "reject", {
          includeDisabled: true,
        })?.props.onPress?.();
      });
      await flushFake();
      expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
      expect(postCalls).toHaveLength(1);

      // Post-409 stale/cache reload keeps locked
      phase = "stale_cache";
      await act(async () => {
        findButtonByText(renderer, "重新整理")!.props.onPress();
      });
      await flushFake();
      expect(
        findButtonByText(renderer, "接受平台訂單", { includeDisabled: true })
          ?.props.disabled,
      ).toBe(true);
      expect(postCalls).toHaveLength(1);

      // Only post-409 valid live reload unlocks, and reject 409 also stays locked if a pre-reject GET resolves late
      phase = "recovered";
      await act(async () => {
        findButtonByText(renderer, "重新整理")!.props.onPress();
      });
      await flushFake();
      expect(findButtonByText(renderer, "接受平台訂單")?.props.disabled).toBe(
        false,
      );
      await act(async () => {
        findButtonByText(renderer, "接受平台訂單")!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
      expect(visibleScreenText(renderer)).toContain("aud-r8c-trip");
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("requires confirmation before Trip forwarded reject POST, cancels cleanly, and blocks expired confirmation (R4-H)", async () => {
    const rejectPosts: string[] = [];
    let rejected = false;
    const currentGeneratedAt = "2026-12-14T04:10:00.000Z";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        return new Response(
          JSON.stringify({
            data: {
              items: rejected
                ? []
                : [
                    makeForwardedBroadcastView("FWD-rej-001", {
                      refresh: {
                        generatedAt: currentGeneratedAt,
                        staleAfterMs: 5000,
                        dataFreshness: "fresh",
                        source: "live",
                      },
                    }),
                  ],
              refresh: {
                generatedAt: currentGeneratedAt,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        return new Response(
          JSON.stringify({
            data: {
              driverId: "drv-trip-001",
              presences: [
                {
                  platformCode: "forwarder_sandbox",
                  driverId: "drv-trip-001",
                  status: "online",
                  bindingState: "bound_online",
                  accountId: "acc-1",
                  eligibility: "eligible",
                  reauthRequired: false,
                  updatedAt: currentGeneratedAt,
                  availableActions: [],
                },
              ],
              adapterStatuses: [],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: currentGeneratedAt,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-rej-001/reject")) {
        rejectPosts.push(url);
        rejected = true;
        return new Response(
          JSON.stringify({
            data: {
              action: "reject",
              outcome: "rejected",
              driverMessage: "已婉拒",
              taskView: null,
              actionReceipt: {
                actionId: "act-r4h-trip",
                auditId: "aud-r4h-trip",
                resourceType: "forwarded_order",
                resourceId: "FWD-rej-001",
                status: "completed",
                message: "已婉拒",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    try {
      await flushFake();

      // Click '婉拒平台訂單' -> must NOT POST yet, must open confirmation
      const rejectBtn = findButtonByText(renderer, "婉拒平台訂單");
      expect(rejectBtn).toBeDefined();
      await act(async () => {
        rejectBtn!.props.onPress();
      });
      await flushFake();
      expect(rejectPosts).toHaveLength(0);

      // Click Cancel -> closes dialog, 0 POSTs
      const cancelBtn = findButtonByText(renderer, "取消");
      expect(cancelBtn).toBeDefined();
      await act(async () => {
        cancelBtn!.props.onPress();
      });
      await flushFake();
      expect(rejectPosts).toHaveLength(0);

      // Open again, then confirm -> sends exactly 1 POST
      await act(async () => {
        findButtonByText(renderer, "婉拒平台訂單")!.props.onPress();
      });
      await flushFake();
      const confirmBtn = findButtonByText(renderer, "確認婉拒");
      expect(confirmBtn).toBeDefined();
      await act(async () => {
        confirmBtn!.props.onPress();
      });
      await flushFake();
      expect(rejectPosts).toHaveLength(1);
      expect(visibleScreenText(renderer)).toContain("aud-r4h-trip");
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("clears expired Trip forwarded reject confirmation intent so a later fresh poll never resurrects the Modal, and keeps source=static / dataFreshness=unknown locked after 409 (R9-E)", async () => {
    // Subcase 1: Expired Trip reject modal is permanently cleared across +6s expiry -> +9s fresh poll
    {
      const rejectPosts: string[] = [];
      let currentUpdatedAt = "2026-12-14T04:10:00.000Z";
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const nowIso = new Date().toISOString();
        if (url.includes("/api/driver/tasks")) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/api/driver/task-views")) {
          return new Response(
            JSON.stringify({
              data: {
                items: [
                  makeForwardedBroadcastView("FWD-rej-001", {
                    updatedAt: currentUpdatedAt,
                    refresh: {
                      generatedAt: nowIso,
                      staleAfterMs: 5000,
                      dataFreshness: "fresh",
                      source: "live",
                    },
                  }),
                ],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
                opsInstructions: [],
                matchingSuppressions: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/platform-presence")) {
          return new Response(
            JSON.stringify({
              data: {
                driverId: "drv-trip-001",
                presences: [],
                adapterStatuses: [],
                matchingSuppressions: [],
                opsInstructions: [],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/forwarded-orders/FWD-rej-001/reject")) {
          rejectPosts.push(url);
          return new Response(JSON.stringify({ data: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Trip />);
      });
      try {
        await flushFake();
        await act(async () => {
          findButtonByText(renderer, "婉拒平台訂單")!.props.onPress();
        });
        await flushFake();
        expect(renderer.root.findAllByType("Modal")).toHaveLength(1);

        // +6s expires the 5s refresh -> Modal hides and intent MUST be cleared
        await act(async () => {
          await vi.advanceTimersByTimeAsync(6000);
        });
        await flushFake();
        expect(renderer.root.findAllByType("Modal")).toHaveLength(0);

        // +9s (15s total) -> automatic poll returns fresh FWD-rej-001 with new updatedAt & generatedAt
        currentUpdatedAt = "2026-12-14T04:10:15.000Z";
        await act(async () => {
          await vi.advanceTimersByTimeAsync(9000);
        });
        await flushFake();

        expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
        expect(rejectPosts).toHaveLength(0);
      } finally {
        act(() => renderer.unmount());
      }
    }

    // Subcase 2: Post-409 Trip refresh with source="static" / dataFreshness="unknown" must NOT unlock actions
    {
      let phase: "superseded_409" | "static_unknown" | "recovered" =
        "superseded_409";
      let taskViewsCallCount = 0;
      let releaseDeferredGet!: () => void;
      const deferredGetPromise = new Promise<void>((resolve) => {
        releaseDeferredGet = resolve;
      });
      let deferredGetStarted!: () => void;
      const deferredGetStartedPromise = new Promise<void>((resolve) => {
        deferredGetStarted = resolve;
      });
      const postCalls: string[] = [];

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const nowIso = new Date().toISOString();
        if (url.includes("/api/driver/tasks")) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/api/driver/task-views")) {
          taskViewsCallCount += 1;
          if (taskViewsCallCount === 3) {
            deferredGetStarted();
            await deferredGetPromise;
          }
          const refresh =
            phase === "static_unknown"
              ? {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "unknown" as const,
                  source: "static" as const,
                }
              : {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh" as const,
                  source: "live" as const,
                };
          const view = makeForwardedBroadcastView("FWD-r9e-trip", { refresh });
          return new Response(
            JSON.stringify({
              data: {
                items: [view],
                refresh,
                opsInstructions: [],
                matchingSuppressions: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/platform-presence")) {
          return new Response(
            JSON.stringify({
              data: {
                driverId: "drv-trip-001",
                presences: [
                  {
                    platformCode: "forwarder_sandbox",
                    driverId: "drv-trip-001",
                    status: "online",
                    bindingState: "bound_online",
                    accountId: "acc-1",
                    eligibility: "eligible",
                    reauthRequired: false,
                    updatedAt: nowIso,
                    availableActions: [],
                  },
                ],
                adapterStatuses: [],
                matchingSuppressions: [],
                opsInstructions: [],
                refresh:
                  phase === "static_unknown"
                    ? {
                        generatedAt: nowIso,
                        staleAfterMs: 5000,
                        dataFreshness: "unknown",
                        source: "static",
                      }
                    : {
                        generatedAt: nowIso,
                        staleAfterMs: 5000,
                        dataFreshness: "fresh",
                        source: "live",
                      },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/forwarded-orders/FWD-r9e-trip/accept")) {
          postCalls.push(url);
          if (phase === "superseded_409") {
            return new Response(
              JSON.stringify({
                error: {
                  code: "FORWARDED_OFFER_SUPERSEDED",
                  message: "Superseded",
                },
              }),
              { status: 409, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              data: {
                action: "accept",
                outcome: "accept_pending",
                driverMessage: "OK",
                taskView: makeForwardedBroadcastView("FWD-r9e-trip", {
                  localStatus: "accept_pending",
                  driverActionState: "awaiting_platform",
                  allowedActions: [],
                  availableActions: [],
                }),
                actionReceipt: {
                  actionId: "act-r9e-trip",
                  auditId: "aud-r9e-trip",
                  resourceType: "forwarded_order",
                  resourceId: "FWD-r9e-trip",
                  status: "accepted",
                  message: "OK",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      screenMocks.params = { taskId: "FWD-r9e-trip" };
      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Trip />);
      });
      try {
        await flushFake();
        await act(async () => {
          vi.advanceTimersByTime(13_000);
          findButtonByText(renderer, "重新整理")!.props.onPress();
        });
        await flushFake();
        await act(async () => {
          vi.advanceTimersByTime(2_000);
        });
        await deferredGetStartedPromise;
        await act(async () => {
          findButtonByText(renderer, "接受平台訂單")!.props.onPress();
        });
        await flushFake();
        expect(postCalls).toHaveLength(1);

        await act(async () => {
          releaseDeferredGet();
        });
        await flushFake();

        // Reload returning source="static", dataFreshness="unknown" must keep Trip locked
        phase = "static_unknown";
        await act(async () => {
          findButtonByText(renderer, "重新整理")!.props.onPress();
        });
        await flushFake();
        const lockedAccept = findButtonByText(renderer, "接受平台訂單", {
          includeDisabled: true,
        });
        expect(lockedAccept?.props.disabled).toBe(true);
        await act(async () => {
          lockedAccept?.props.onPress?.();
        });
        await flushFake();
        expect(postCalls).toHaveLength(1);

        // Fresh live reload recovers
        phase = "recovered";
        await act(async () => {
          findButtonByText(renderer, "重新整理")!.props.onPress();
        });
        await flushFake();
        const recoveredAccept = findButtonByText(renderer, "接受平台訂單");
        expect(recoveredAccept?.props.disabled).toBe(false);
        await act(async () => {
          recoveredAccept!.props.onPress();
        });
        await flushFake();
        expect(postCalls).toHaveLength(2);
        expect(visibleScreenText(renderer)).toContain("aud-r9e-trip");
      } finally {
        act(() => renderer.unmount());
      }
    }
  });

  it("keeps Trip locked after 409 when task refresh is undefined (even if platform-presence returns fresh/live) until confirmed fresh task refresh arrives (R10-E)", async () => {
    let phase:
      | "superseded_409"
      | "missing_all"
      | "missing_task_fresh_presence"
      | "recovered" = "superseded_409";
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        const taskRefresh =
          phase === "missing_all" || phase === "missing_task_fresh_presence"
            ? undefined
            : {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh" as const,
                source: "live" as const,
              };
        const view = makeForwardedBroadcastView(
          "FWD-r10e-trip",
          taskRefresh ? { refresh: taskRefresh } : {},
        );
        if (!taskRefresh) {
          delete (view as { refresh?: unknown }).refresh;
        }
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              ...(taskRefresh ? { refresh: taskRefresh } : {}),
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        const presenceRefresh =
          phase === "missing_all"
            ? undefined
            : {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh" as const,
                source: "live" as const,
              };
        return new Response(
          JSON.stringify({
            data: {
              driverId: "drv-trip-001",
              presences: [
                {
                  platformCode: "forwarder_sandbox",
                  driverId: "drv-trip-001",
                  status: "online",
                  bindingState: "bound_online",
                  accountId: "acc-1",
                  eligibility: "eligible",
                  reauthRequired: false,
                  updatedAt: nowIso,
                  availableActions: [],
                },
              ],
              adapterStatuses: [],
              matchingSuppressions: [],
              opsInstructions: [],
              ...(presenceRefresh ? { refresh: presenceRefresh } : {}),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-r10e-trip/accept")) {
        postCalls.push(url);
        if (phase === "superseded_409") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORWARDED_OFFER_SUPERSEDED",
                message: "Superseded",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              action: "accept",
              outcome: "accept_pending",
              driverMessage: "OK",
              taskView: makeForwardedBroadcastView("FWD-r10e-trip", {
                localStatus: "accept_pending",
                driverActionState: "awaiting_platform",
                allowedActions: [],
                availableActions: [],
              }),
              actionReceipt: {
                actionId: "act-r10e-trip",
                auditId: "aud-r10e-trip",
                resourceType: "forwarded_order",
                resourceId: "FWD-r10e-trip",
                status: "accepted",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    screenMocks.params = { taskId: "FWD-r10e-trip" };
    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    try {
      await flushFake();
      await act(async () => {
        findButtonByText(renderer, "接受平台訂單")!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Reload with refresh: undefined everywhere -> stays locked
      phase = "missing_all";
      await act(async () => {
        findButtonByText(renderer, "重新整理")!.props.onPress();
      });
      await flushFake();
      const lockedMissingAll = findButtonByText(renderer, "接受平台訂單", {
        includeDisabled: true,
      });
      expect(lockedMissingAll?.props.disabled).toBe(true);
      await act(async () => {
        lockedMissingAll?.props.onPress?.();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Reload with task refresh: undefined, platform-presence fresh/live -> STILL stays locked (no borrowing)
      phase = "missing_task_fresh_presence";
      await act(async () => {
        findButtonByText(renderer, "重新整理")!.props.onPress();
      });
      await flushFake();
      const lockedBorrowAttempt = findButtonByText(renderer, "接受平台訂單", {
        includeDisabled: true,
      });
      expect(lockedBorrowAttempt?.props.disabled).toBe(true);
      await act(async () => {
        lockedBorrowAttempt?.props.onPress?.();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Confirmed fresh/live task refresh unlocks and sends 2nd POST
      phase = "recovered";
      await act(async () => {
        findButtonByText(renderer, "重新整理")!.props.onPress();
      });
      await flushFake();
      const recoveredAccept = findButtonByText(renderer, "接受平台訂單");
      expect(recoveredAccept?.props.disabled).toBe(false);
      await act(async () => {
        recoveredAccept!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
      expect(visibleScreenText(renderer)).toContain("aud-r10e-trip");
    } finally {
      screenMocks.params = {};
      act(() => renderer.unmount());
    }
  });

  it("keeps Trip locked after 409 when /api/driver/tasks returns empty items with fresh refresh while /api/driver/task-views omits refresh (R11-D)", async () => {
    let phase:
      | "superseded_409"
      | "missing_all"
      | "single_view_missing_refresh"
      | "recovered" = "superseded_409";
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/driver/tasks")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh" as const,
                source: "live" as const,
              },
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (url.includes("/api/driver/task-views/FWD-r11d-trip")) {
        const singleView = makeForwardedBroadcastView("FWD-r11d-trip");
        delete (singleView as { refresh?: unknown }).refresh;
        return new Response(JSON.stringify({ data: singleView }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        if (phase === "single_view_missing_refresh") {
          return new Response(
            JSON.stringify({
              data: {
                items: [],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh" as const,
                  source: "live" as const,
                },
                opsInstructions: [],
                matchingSuppressions: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const taskRefresh =
          phase === "missing_all"
            ? undefined
            : {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh" as const,
                source: "live" as const,
              };
        const view = makeForwardedBroadcastView(
          "FWD-r11d-trip",
          taskRefresh ? { refresh: taskRefresh } : {},
        );
        if (!taskRefresh) {
          delete (view as { refresh?: unknown }).refresh;
        }
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              ...(taskRefresh ? { refresh: taskRefresh } : {}),
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        return new Response(
          JSON.stringify({
            data: {
              driverId: "drv-trip-001",
              presences: [
                {
                  platformCode: "forwarder_sandbox",
                  driverId: "drv-trip-001",
                  status: "online",
                  bindingState: "bound_online",
                  accountId: "acc-1",
                  eligibility: "eligible",
                  reauthRequired: false,
                  updatedAt: nowIso,
                  availableActions: [],
                },
              ],
              adapterStatuses: [],
              matchingSuppressions: [],
              opsInstructions: [],
              ...(phase === "missing_all"
                ? {}
                : {
                    refresh: {
                      generatedAt: nowIso,
                      staleAfterMs: 5000,
                      dataFreshness: "fresh" as const,
                      source: "live" as const,
                    },
                  }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-r11d-trip/accept")) {
        postCalls.push(url);
        if (phase === "superseded_409") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORWARDED_OFFER_SUPERSEDED",
                message: "Superseded",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              action: "accept",
              outcome: "accept_pending",
              driverMessage: "OK",
              taskView: makeForwardedBroadcastView("FWD-r11d-trip", {
                localStatus: "accept_pending",
                driverActionState: "awaiting_platform",
                allowedActions: [],
                availableActions: [],
              }),
              actionReceipt: {
                actionId: "act-r11d-trip",
                auditId: "aud-r11d-trip",
                resourceType: "forwarded_order",
                resourceId: "FWD-r11d-trip",
                status: "accepted",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    screenMocks.params = { taskId: "FWD-r11d-trip" };
    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    try {
      await flushFake();
      await act(async () => {
        findButtonByText(renderer, "接受平台訂單")!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Reload with /api/driver/tasks returning items:[] + fresh refresh, while task-views omits refresh
      phase = "missing_all";
      await act(async () => {
        findButtonByText(renderer, "重新整理")!.props.onPress();
      });
      await flushFake();
      const lockedMissingAll = findButtonByText(renderer, "接受平台訂單", {
        includeDisabled: true,
      });
      expect(lockedMissingAll?.props.disabled).toBe(true);
      await act(async () => {
        lockedMissingAll?.props.onPress?.();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Reload where /api/driver/task-views returns items:[] + fresh refresh, and /task-views/:taskId returns the task WITHOUT refresh -> stays locked
      phase = "single_view_missing_refresh";
      await act(async () => {
        findButtonByText(renderer, "重新整理")!.props.onPress();
      });
      await flushFake();
      const lockedSingleView = findButtonByText(renderer, "接受平台訂單", {
        includeDisabled: true,
      });
      expect(lockedSingleView?.props.disabled).toBe(true);
      await act(async () => {
        lockedSingleView?.props.onPress?.();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Confirmed fresh/live task-views covering FWD-r11d-trip unlocks and sends 2nd POST
      phase = "recovered";
      await act(async () => {
        findButtonByText(renderer, "重新整理")!.props.onPress();
      });
      await flushFake();
      const recoveredAccept = findButtonByText(renderer, "接受平台訂單");
      expect(recoveredAccept?.props.disabled).toBe(false);
      await act(async () => {
        recoveredAccept!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
      expect(visibleScreenText(renderer)).toContain("aud-r11d-trip");
    } finally {
      screenMocks.params = {};
      act(() => renderer.unmount());
    }
  });

  it("clears pending modal, alerts, and locks Trip forwarded actions until live online reload when /reject fails with network TypeError or API error (R6-A)", async () => {
    const rejectPosts: string[] = [];
    let rejectMode: "network_error" | "api_error" | "succeed" = "network_error";
    let rejected = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        return new Response(
          JSON.stringify({
            data: {
              items: rejected
                ? []
                : [
                    makeForwardedBroadcastView("FWD-rej-001", {
                      refresh: {
                        generatedAt: nowIso,
                        staleAfterMs: 5000,
                        dataFreshness: "fresh",
                        source: "live",
                      },
                    }),
                  ],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        return new Response(
          JSON.stringify({
            data: {
              driverId: "drv-trip-001",
              presences: [
                {
                  platformCode: "forwarder_sandbox",
                  driverId: "drv-trip-001",
                  status: "online",
                  bindingState: "bound_online",
                  accountId: "acc-1",
                  eligibility: "eligible",
                  reauthRequired: false,
                  updatedAt: nowIso,
                  availableActions: [],
                },
              ],
              adapterStatuses: [],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-rej-001/reject")) {
        rejectPosts.push(url);
        if (rejectMode === "network_error") {
          throw new TypeError("Network request failed");
        }
        if (rejectMode === "api_error") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORWARDED_ORDER_REJECT_CONFLICT",
                message: "Reject blocked until live refresh",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        rejected = true;
        return new Response(
          JSON.stringify({
            data: {
              action: "reject",
              outcome: "rejected",
              driverMessage: "已婉拒",
              taskView: null,
              actionReceipt: {
                actionId: "act-r6a-trip",
                auditId: "aud-r6a-trip",
                resourceType: "forwarded_order",
                resourceId: "FWD-rej-001",
                status: "completed",
                message: "已婉拒",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    try {
      await flushFake();

      // 1) Network TypeError on /reject -> no ReferenceError, clears modal, alerts, locks until reload
      await act(async () => {
        findButtonByText(renderer, "婉拒平台訂單")!.props.onPress();
      });
      await flushFake();
      await act(async () => {
        findButtonByText(renderer, "確認婉拒")!.props.onPress();
      });
      await flushFake();

      expect(rejectPosts).toHaveLength(1);
      expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
      expect(screenMocks.alerts).toHaveBeenCalledWith(
        "錯誤",
        expect.stringContaining("Network request failed"),
      );
      expect(
        findButtonByText(renderer, "接受平台訂單", { includeDisabled: true })
          ?.props.disabled,
      ).toBe(true);
      expect(
        findButtonByText(renderer, "婉拒平台訂單", { includeDisabled: true })
          ?.props.disabled,
      ).toBe(true);

      // 2) Live online reload unlocks -> API 409 error on /reject also clears modal, alerts, and locks until reload
      screenMocks.alerts.mockClear();
      rejectMode = "api_error";
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();

      await act(async () => {
        findButtonByText(renderer, "婉拒平台訂單")!.props.onPress();
      });
      await flushFake();
      await act(async () => {
        findButtonByText(renderer, "確認婉拒")!.props.onPress();
      });
      await flushFake();

      expect(rejectPosts).toHaveLength(2);
      expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
      expect(screenMocks.alerts).toHaveBeenCalledWith(
        "錯誤",
        expect.stringContaining("Reject blocked until live refresh"),
      );
      expect(
        findButtonByText(renderer, "接受平台訂單", { includeDisabled: true })
          ?.props.disabled,
      ).toBe(true);
      expect(
        findButtonByText(renderer, "婉拒平台訂單", { includeDisabled: true })
          ?.props.disabled,
      ).toBe(true);

      // 3) Live online reload unlocks -> confirm succeeds
      rejectMode = "succeed";
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();
      await act(async () => {
        findButtonByText(renderer, "婉拒平台訂單")!.props.onPress();
      });
      await flushFake();
      await act(async () => {
        findButtonByText(renderer, "確認婉拒")!.props.onPress();
      });
      await flushFake();
      expect(rejectPosts).toHaveLength(3);
      expect(visibleScreenText(renderer)).toContain("aud-r6a-trip");
    } finally {
      act(() => renderer.unmount());
    }
  });
});

describe("Driver App R4-E & R4-H Jobs cache/stale/network lock & reject confirmation with real ApiClient", () => {
  beforeEach(async () => {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      value: true,
      writable: true,
      configurable: true,
    });
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    vi.setSystemTime(new Date("2026-12-14T04:10:00.000Z"));
    storage.clear();
    screenMocks.params = {};
    screenMocks.animatedSequenceDelayMs = 0;
    screenMocks.alerts.mockReset();
    screenMocks.router.push.mockReset();
    screenMocks.router.replace.mockReset();
    await clearDriverProvisioning();
    storage.set(
      "drts.driver.session",
      JSON.stringify({
        driverId: "drv-jobs-r4e",
        deviceId: "dev-jobs-r4e",
        accessToken: "tok-jobs-r4e",
        refreshToken: "ref-jobs-r4e",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    );
    __resetDriverJobsCacheForTests();
    resetDriverLocale();
    setDriverLocaleOwner("drv-jobs-r4e");
  });

  afterEach(async () => {
    vi.useRealTimers();
    await clearDriverProvisioning();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function flushFake() {
    await act(async () => {
      for (let index = 0; index < 15; index++) await Promise.resolve();
    });
  }

  it("blocks Jobs accept/swipe when task-views returns cache/stale, when staleAfterMs expires (+6000ms), or after POST TypeError (R4-E & R4-H)", async () => {
    let viewSource: "live" | "cache" = "cache";
    let viewFreshness: "fresh" | "stale" = "stale";
    let failPost = true;
    let taskViewsOnline = true;
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        if (!taskViewsOnline) {
          throw new TypeError("Network request failed");
        }
        const nowIso = new Date().toISOString();
        return new Response(
          JSON.stringify({
            data: {
              items: [
                makeForwardedBroadcastView("FWD-jobs-001", {
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 5000,
                    dataFreshness: viewFreshness,
                    source: viewSource,
                  },
                }),
              ],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: viewFreshness,
                source: viewSource,
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/driver/forwarded-orders/FWD-jobs-001/accept") ||
        url.includes("/api/driver/forwarded-orders/FWD-jobs-001/reject")
      ) {
        postCalls.push(url);
        if (failPost) {
          throw new TypeError("Network request failed");
        }
        return new Response(
          JSON.stringify({
            data: {
              action: url.endsWith("/accept") ? "accept" : "reject",
              outcome: url.endsWith("/accept")
                ? "confirmed_by_platform"
                : "rejected",
              driverMessage: "OK",
              taskView: null,
              actionReceipt: {
                actionId: "act-jobs-r4h",
                auditId: "aud-jobs-r4h",
                resourceType: "forwarded_order",
                resourceId: "FWD-jobs-001",
                status: "completed",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    try {
      await flushFake();

      // 1. Server returned source=cache, dataFreshness=stale -> accept MUST NOT be clickable
      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
      expect(postCalls).toHaveLength(0);

      // 2. Refresh to fresh/live -> accept is enabled, click triggers 1 POST which fails with TypeError -> 2nd click sends 0 extra POSTs
      viewSource = "live";
      viewFreshness = "fresh";
      const syncBtn = findButtonByText(renderer, "同步");
      expect(syncBtn).toBeDefined();
      await act(async () => {
        syncBtn!.props.onPress();
      });
      await flushFake();

      const liveAccept = findButtonByText(renderer, "接受平台訂單");
      expect(liveAccept).toBeDefined();
      await act(async () => {
        liveAccept!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);
      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();

      // 3. Refresh fresh/live, switch to Layout B (swipeable), lose connectivity so 5s T0 poll cannot renew, and advance +6000ms -> swipe must be locked
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      const toggleBtn = findButtonByText(renderer, "清單檢視");
      expect(toggleBtn).toBeDefined();
      await act(async () => {
        toggleBtn!.props.onPress();
      });
      await flushFake();

      taskViewsOnline = false;
      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      await flushFake();

      const swipeSurfaces = renderer.root.findAll(
        (node: { props: Record<string, unknown> }) =>
          typeof node.props.onPanResponderRelease === "function",
      );
      expect(swipeSurfaces).toHaveLength(0);

      // 4. Refresh fresh/live -> swipe reject opens confirmation (0 POSTs), Cancel closes (0 POSTs), Confirm sends 1 POST
      taskViewsOnline = true;
      failPost = false;
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      const liveSwipe = renderer.root.findAll(
        (node: { props: Record<string, unknown> }) =>
          typeof node.props.onPanResponderRelease === "function",
      )[0];
      expect(liveSwipe).toBeDefined();
      await act(async () => {
        liveSwipe!.props.onPanResponderRelease({}, { dx: -120, dy: 0 });
      });
      await flushFake();
      // R4-H: left swipe opens confirmation modal, 0 reject POSTs sent yet
      expect(postCalls).toHaveLength(1);
      const cancelJobsBtn = findButtonByText(renderer, "取消");
      expect(cancelJobsBtn).toBeDefined();
      await act(async () => {
        cancelJobsBtn!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Swipe reject again and confirm -> sends 1 reject POST
      await act(async () => {
        liveSwipe!.props.onPanResponderRelease({}, { dx: -120, dy: 0 });
      });
      await flushFake();
      const confirmJobsBtn = findButtonByText(renderer, "確認婉拒");
      expect(confirmJobsBtn).toBeDefined();
      await act(async () => {
        confirmJobsBtn!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
      expect(postCalls[1]).toContain("/reject");
      expect(visibleScreenText(renderer)).toContain("aud-jobs-r4h");
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("clears stale forwarded actionReceipt and activeNotice when Jobs observes a new broadcasted round while preserving same-round receipt (R14-FG-1)", async () => {
    let phase: "broadcasted" | "accept_pending" | "cancelled_by_platform" =
      "broadcasted";
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        const view =
          phase === "broadcasted"
            ? makeForwardedBroadcastView("FWD-jobs-001", {
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 15000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              })
            : makeForwardedBroadcastView("FWD-jobs-001", {
                localStatus: phase,
                driverActionState:
                  phase === "accept_pending"
                    ? "awaiting_platform"
                    : "read_only",
                allowedActions: [],
                availableActions: [],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 15000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              });
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 15000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-jobs-001/accept")) {
        postCalls.push(url);
        phase = "accept_pending";
        return new Response(
          JSON.stringify({
            data: {
              action: "accept",
              outcome: "accept_pending",
              driverMessage: "已送出接單請求。",
              taskView: null,
              actionReceipt: {
                actionId: "act-jobs-r4h",
                auditId: "aud-jobs-r4h",
                resourceType: "forwarded_order",
                resourceId: "FWD-jobs-001",
                status: "accepted",
                message: "已送出接單請求。",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    try {
      await flushFake();

      const acceptBtn = findButtonByText(renderer, "接受平台訂單");
      expect(acceptBtn).toBeDefined();
      await act(async () => {
        acceptBtn!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Same-round accept_pending reload keeps both receipt and notice
      const textAfterAccept = visibleScreenText(renderer);
      expect(textAfterAccept).toContain("aud-jobs-r4h");
      expect(textAfterAccept).toContain("已送出接單請求。");

      // Advance 15s -> cancelled_by_platform
      phase = "cancelled_by_platform";
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();

      // Advance 15s -> brand-new broadcasted round for the same taskId
      phase = "broadcasted";
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();

      expect(findButtonByText(renderer, "接受平台訂單")).toBeDefined();
      const textInNewRound = visibleScreenText(renderer);
      expect(textInNewRound).not.toContain("aud-jobs-r4h");
      expect(textInNewRound).not.toContain("已送出接單請求。");
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("polls Jobs at 5s for T0 urgent offers and 15s for T3 general inbox without weakening staleAfterMs expiry lock (R14-FG-2)", async () => {
    let mode: "t0_offer" | "t3_general" = "t0_offer";
    let online = true;
    let taskViewsGets = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        taskViewsGets += 1;
        if (!online) {
          throw new TypeError("Network request failed");
        }
        const isOffer = mode === "t0_offer";
        const staleAfterMs = isOffer ? 5000 : 15000;
        const item = isOffer
          ? makeForwardedBroadcastView("FWD-jobs-fg2", {
              refresh: {
                generatedAt: nowIso,
                staleAfterMs,
                dataFreshness: "fresh",
                source: "live",
              },
            })
          : makeForwardedBroadcastView("FWD-jobs-fg2", {
              localStatus: "accept_pending",
              driverActionState: "awaiting_platform",
              allowedActions: [],
              availableActions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs,
                dataFreshness: "fresh",
                source: "live",
              },
            });
        return new Response(
          JSON.stringify({
            data: {
              items: [item],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    try {
      await flushFake();

      // Manual sync on fresh/live 5000ms T0 offer
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      const getsAfterManualT0 = taskViewsGets;

      // 10 x 3s advances (30s total): T0 5s poll keeps accept button alive at every checkpoint (3..30s)
      for (let step = 0; step < 10; step += 1) {
        await act(async () => {
          vi.advanceTimersByTime(3_000);
        });
        await flushFake();
        const btn = findButtonByText(renderer, "接受平台訂單");
        expect(btn).toBeDefined();
        expect(btn?.props.disabled).toBe(false);
      }
      expect(taskViewsGets - getsAfterManualT0).toBe(6);

      // Switch to T3 general inbox (accept_pending, 15000ms) -> polls every 15s (2 GETs over 30s)
      mode = "t3_general";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      const getsAfterManualT3 = taskViewsGets;
      for (let step = 0; step < 10; step += 1) {
        await act(async () => {
          vi.advanceTimersByTime(3_000);
        });
        await flushFake();
      }
      expect(taskViewsGets - getsAfterManualT3).toBe(2);

      // Expiry lock must NOT be weakened: offline outage past 5000ms still locks T0 offer
      mode = "t0_offer";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      expect(findButtonByText(renderer, "接受平台訂單")).toBeDefined();

      online = false;
      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      await flushFake();
      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("stops Jobs background polling when driver-app.tasks feature flag is disabled (R14-FG-3)", async () => {
    let taskViewsGets = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: false } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        taskViewsGets += 1;
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    try {
      await flushFake();
      expect(taskViewsGets).toBe(0);

      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flushFake();
      expect(taskViewsGets).toBe(0);
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("closes open forwarded reject modal with 0 POSTs on cross-round re-broadcast and binds expectedOfferEpoch on same-round reject across Jobs and Trip (R15-E1)", async () => {
    const postBodies: Array<{ url: string; body: Record<string, unknown> }> =
      [];

    // 1) Jobs: list view left swipe opens confirm modal on offerEpoch 1 -> offerEpoch 2 arrives at +5s -> modal closes with 0 POSTs
    {
      let currentEpoch = 1;
      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          const nowIso = new Date().toISOString();
          if (url.includes("/api/admin/flags/")) {
            return new Response(
              JSON.stringify({
                data: { key: "driver-app.tasks", enabled: true },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/api/driver/task-views")) {
            const view = makeForwardedBroadcastView("FWD-r15-e1-jobs", {
              offerEpoch: currentEpoch,
              pickupSummary: `上車點-R${currentEpoch}`,
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 15000,
                dataFreshness: "fresh",
                source: "live",
              },
            });
            return new Response(
              JSON.stringify({
                data: {
                  items: [view],
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 15000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                  opsInstructions: [],
                  matchingSuppressions: [],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (
            url.includes("/api/driver/forwarded-orders/FWD-r15-e1-jobs/reject")
          ) {
            const parsedBody =
              typeof init?.body === "string"
                ? (JSON.parse(init.body) as Record<string, unknown>)
                : {};
            postBodies.push({ url, body: parsedBody });
            return new Response(
              JSON.stringify({
                data: {
                  action: "reject",
                  outcome: "rejected",
                  driverMessage: "已婉拒",
                  taskView: null,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ data: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );
      vi.stubGlobal("fetch", fetchMock);

      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Jobs />);
      });
      try {
        await flushFake();
        await act(async () => {
          findButtonByText(renderer, "清單檢視")!.props.onPress();
        });
        await flushFake();
        const swipe = renderer.root.findAll(
          (node: { props: Record<string, unknown> }) =>
            typeof node.props.onPanResponderRelease === "function",
        )[0];
        expect(swipe).toBeDefined();
        await act(async () => {
          swipe!.props.onPanResponderRelease({}, { dx: -120, dy: 0 });
        });
        await flushFake();
        const confirmRound1 = findButtonByText(renderer, "確認婉拒");
        expect(confirmRound1).toBeDefined();
        const confirmRound1Press = confirmRound1!.props.onPress;

        // Advance to round 2 and wait +5s poll
        currentEpoch = 2;
        await act(async () => {
          vi.advanceTimersByTime(5_000);
        });
        await flushFake();

        expect(findButtonByText(renderer, "確認婉拒")).toBeUndefined();
        // Even invoking stale handler ref sends 0 POSTs
        await act(async () => {
          confirmRound1Press();
        });
        await flushFake();
        expect(postBodies).toHaveLength(0);

        // Same-round control on epoch 2 sends 1 POST with expectedOfferEpoch: 2
        const swipeRound2 = renderer.root.findAll(
          (node: { props: Record<string, unknown> }) =>
            typeof node.props.onPanResponderRelease === "function",
        )[0];
        await act(async () => {
          swipeRound2!.props.onPanResponderRelease({}, { dx: -120, dy: 0 });
        });
        await flushFake();
        await act(async () => {
          findButtonByText(renderer, "確認婉拒")!.props.onPress();
        });
        await flushFake();
        expect(postBodies).toHaveLength(1);
        expect(postBodies[0]?.body.expectedOfferEpoch).toBe(2);
      } finally {
        act(() => renderer.unmount());
      }
    }

    // 2) Trip: click "婉拒平台訂單" on offerEpoch 1 -> offerEpoch 2 arrives at +3s -> modal closes with 0 POSTs
    postBodies.length = 0;
    screenMocks.params = { taskId: "FWD-r15-e1-trip" };
    {
      let currentEpoch = 1;
      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          const nowIso = new Date().toISOString();
          if (url.includes("/api/driver/tasks")) {
            return new Response(JSON.stringify({ data: { items: [] } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.includes("/api/driver/task-views")) {
            const view = makeForwardedBroadcastView("FWD-r15-e1-trip", {
              offerEpoch: currentEpoch,
              pickupSummary: `Trip上車點-R${currentEpoch}`,
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 15000,
                dataFreshness: "fresh",
                source: "live",
              },
            });
            const isDetail = url.includes(
              "/api/driver/task-views/FWD-r15-e1-trip",
            );
            return new Response(
              JSON.stringify({
                data: isDetail
                  ? { ...view, matchingSuppressions: [], opsInstructions: [] }
                  : {
                      items: [view],
                      refresh: {
                        generatedAt: nowIso,
                        staleAfterMs: 15000,
                        dataFreshness: "fresh",
                        source: "live",
                      },
                      opsInstructions: [],
                      matchingSuppressions: [],
                    },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/api/platform-presence")) {
            return new Response(
              JSON.stringify({
                data: {
                  driverId: "drv-jobs-r4e",
                  presences: [
                    {
                      platformCode: "forwarder_sandbox",
                      driverId: "drv-jobs-r4e",
                      status: "online",
                      bindingState: "bound_online",
                      accountId: "acc-e1",
                      eligibility: "eligible",
                      reauthRequired: false,
                      updatedAt: nowIso,
                      availableActions: [],
                    },
                  ],
                  adapterStatuses: [],
                  matchingSuppressions: [],
                  opsInstructions: [],
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 15000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (
            url.includes("/api/driver/forwarded-orders/FWD-r15-e1-trip/reject")
          ) {
            const parsedBody =
              typeof init?.body === "string"
                ? (JSON.parse(init.body) as Record<string, unknown>)
                : {};
            postBodies.push({ url, body: parsedBody });
            return new Response(
              JSON.stringify({
                data: {
                  action: "reject",
                  outcome: "rejected",
                  driverMessage: "已婉拒",
                  taskView: null,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ data: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );
      vi.stubGlobal("fetch", fetchMock);

      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Trip />);
      });
      try {
        await flushFake();
        await act(async () => {
          findButtonByText(renderer, "婉拒平台訂單")!.props.onPress();
        });
        await flushFake();
        const confirmRound1 = findButtonByText(renderer, "確認婉拒");
        expect(confirmRound1).toBeDefined();
        const confirmRound1Press = confirmRound1!.props.onPress;

        currentEpoch = 2;
        await act(async () => {
          vi.advanceTimersByTime(3_000);
        });
        await flushFake();

        expect(findButtonByText(renderer, "確認婉拒")).toBeUndefined();
        await act(async () => {
          confirmRound1Press();
        });
        await flushFake();
        expect(postBodies).toHaveLength(0);

        // Same-round control on epoch 2 sends 1 POST with expectedOfferEpoch: 2
        await act(async () => {
          findButtonByText(renderer, "婉拒平台訂單")!.props.onPress();
        });
        await flushFake();
        await act(async () => {
          findButtonByText(renderer, "確認婉拒")!.props.onPress();
        });
        await flushFake();
        expect(postBodies).toHaveLength(1);
        expect(postBodies[0]?.body.expectedOfferEpoch).toBe(2);
      } finally {
        screenMocks.params = {};
        act(() => renderer.unmount());
      }
    }
  });

  it("isolates round-2 re-broadcast from round-1 accept receipt and lost_race notice across Jobs and Trip without skipping intermediate poll (R15-E2)", async () => {
    for (const screenName of ["jobs", "trip"] as const) {
      let phase:
        | "round1_broadcast"
        | "round1_pending"
        | "round2_broadcast"
        | "round2_lost_race" = "round1_broadcast";
      screenMocks.params =
        screenName === "trip" ? { taskId: "FWD-r15-e2" } : {};

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const nowIso = new Date().toISOString();
        if (url.includes("/api/admin/flags/")) {
          return new Response(
            JSON.stringify({
              data: { key: "driver-app.tasks", enabled: true },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/tasks")) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/api/platform-presence")) {
          return new Response(
            JSON.stringify({
              data: {
                driverId: "drv-jobs-r4e",
                presences: [
                  {
                    platformCode: "forwarder_sandbox",
                    driverId: "drv-jobs-r4e",
                    status: "online",
                    bindingState: "bound_online",
                    accountId: "acc-e2",
                    eligibility: "eligible",
                    reauthRequired: false,
                    updatedAt: nowIso,
                    availableActions: [],
                  },
                ],
                adapterStatuses: [],
                matchingSuppressions: [],
                opsInstructions: [],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 15000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/task-views")) {
          const view =
            phase === "round1_broadcast"
              ? makeForwardedBroadcastView("FWD-r15-e2", {
                  offerEpoch: 1,
                  nativeStatus: null,
                  pickupSummary: "第一輪上車點",
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 15000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                })
              : phase === "round1_pending"
                ? makeForwardedBroadcastView("FWD-r15-e2", {
                    offerEpoch: 1,
                    localStatus: "accept_pending",
                    driverActionState: "awaiting_platform",
                    nativeStatus: null,
                    allowedActions: [],
                    availableActions: [],
                    pickupSummary: "第一輪上車點",
                    refresh: {
                      generatedAt: nowIso,
                      staleAfterMs: 15000,
                      dataFreshness: "fresh",
                      source: "live",
                    },
                  })
                : phase === "round2_broadcast"
                  ? makeForwardedBroadcastView("FWD-r15-e2", {
                      offerEpoch: 2,
                      localStatus: "broadcasted",
                      driverActionState: "action_required",
                      nativeStatus: null,
                      pickupSummary: "第二輪上車點",
                      refresh: {
                        generatedAt: nowIso,
                        staleAfterMs: 15000,
                        dataFreshness: "fresh",
                        source: "live",
                      },
                    })
                  : makeForwardedBroadcastView("FWD-r15-e2", {
                      offerEpoch: 2,
                      localStatus: "lost_race",
                      driverActionState: "read_only",
                      nativeStatus: "lost_race",
                      allowedActions: [],
                      availableActions: [],
                      pickupSummary: "第二輪上車點",
                      refresh: {
                        generatedAt: nowIso,
                        staleAfterMs: 15000,
                        dataFreshness: "fresh",
                        source: "live",
                      },
                    });
          const isDetail = url.includes("/api/driver/task-views/FWD-r15-e2");
          return new Response(
            JSON.stringify({
              data: isDetail
                ? { ...view, matchingSuppressions: [], opsInstructions: [] }
                : {
                    items: [view],
                    refresh: {
                      generatedAt: nowIso,
                      staleAfterMs: 15000,
                      dataFreshness: "fresh",
                      source: "live",
                    },
                    opsInstructions: [],
                    matchingSuppressions: [],
                  },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/forwarded-orders/FWD-r15-e2/accept")) {
          // Immediately transition to round2_broadcast BEFORE the post-accept
          // reload GET fires (simulating syncNativeStatus(lost_race) + re-broadcast
          // between accept response and the very next GET).
          phase = "round2_broadcast";
          const taskView = makeForwardedBroadcastView("FWD-r15-e2", {
            offerEpoch: 1,
            localStatus: "accept_pending",
            driverActionState: "awaiting_platform",
            allowedActions: [],
            availableActions: [],
            pickupSummary: "第一輪上車點",
          });
          return new Response(
            JSON.stringify({
              data: {
                action: "accept",
                outcome: "accept_pending",
                driverMessage: "第一輪已送出接單",
                taskView,
                actionReceipt: {
                  actionId: "act-r15-e2",
                  auditId: "aud-r15-e2",
                  resourceType: "forwarded_order",
                  resourceId: "FWD-r15-e2",
                  status: "accepted",
                  message: "第一輪已送出接單",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(screenName === "jobs" ? <Jobs /> : <Trip />);
      });
      try {
        await flushFake();
        await act(async () => {
          findButtonByText(renderer, "接受平台訂單")!.props.onPress();
        });
        await flushFake();

        // Post-accept GET already returned Round 2 broadcasted (no intermediate lost_race GET)
        const round2Text = visibleScreenText(renderer);
        expect(round2Text).toContain("第二輪上車點");
        expect(round2Text).not.toContain("aud-r15-e2");
        expect(round2Text).not.toContain("第一輪已送出接單");
        expect(round2Text).not.toContain("其他司機已接");
        const round2AcceptBtn = findButtonByText(renderer, "接受平台訂單");
        expect(round2AcceptBtn).toBeDefined();
        expect(round2AcceptBtn?.props.disabled).toBe(false);

        // True terminal lost_race still shows read-only without accept button
        phase = "round2_lost_race";
        await act(async () => {
          vi.advanceTimersByTime(screenName === "jobs" ? 5_000 : 3_000);
        });
        await flushFake();
        expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
        expect(visibleScreenText(renderer)).toContain("其他司機已接");
      } finally {
        screenMocks.params = {};
        act(() => renderer.unmount());
      }
    }

    // Same-round control: when post-accept GET returns same-epoch accept_pending, receipt is retained
    for (const screenName of ["jobs", "trip"] as const) {
      let phase: "round1_broadcast" | "round1_pending" = "round1_broadcast";
      screenMocks.params =
        screenName === "trip" ? { taskId: "FWD-r15-e2-ctrl" } : {};

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const nowIso = new Date().toISOString();
        if (url.includes("/api/admin/flags/")) {
          return new Response(
            JSON.stringify({
              data: { key: "driver-app.tasks", enabled: true },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/tasks")) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/api/platform-presence")) {
          return new Response(
            JSON.stringify({
              data: {
                driverId: "drv-jobs-r4e",
                presences: [
                  {
                    platformCode: "forwarder_sandbox",
                    driverId: "drv-jobs-r4e",
                    status: "online",
                    bindingState: "bound_online",
                    accountId: "acc-e2-ctrl",
                    eligibility: "eligible",
                    reauthRequired: false,
                    updatedAt: nowIso,
                    availableActions: [],
                  },
                ],
                adapterStatuses: [],
                matchingSuppressions: [],
                opsInstructions: [],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 15000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/task-views")) {
          const view =
            phase === "round1_broadcast"
              ? makeForwardedBroadcastView("FWD-r15-e2-ctrl", {
                  offerEpoch: 1,
                  nativeStatus: null,
                  pickupSummary: "第一輪上車點",
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 15000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                })
              : makeForwardedBroadcastView("FWD-r15-e2-ctrl", {
                  offerEpoch: 1,
                  localStatus: "accept_pending",
                  driverActionState: "awaiting_platform",
                  nativeStatus: null,
                  allowedActions: [],
                  availableActions: [],
                  pickupSummary: "第一輪上車點",
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 15000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                });
          const isDetail = url.includes(
            "/api/driver/task-views/FWD-r15-e2-ctrl",
          );
          return new Response(
            JSON.stringify({
              data: isDetail
                ? { ...view, matchingSuppressions: [], opsInstructions: [] }
                : {
                    items: [view],
                    refresh: {
                      generatedAt: nowIso,
                      staleAfterMs: 15000,
                      dataFreshness: "fresh",
                      source: "live",
                    },
                    opsInstructions: [],
                    matchingSuppressions: [],
                  },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url.includes("/api/driver/forwarded-orders/FWD-r15-e2-ctrl/accept")
        ) {
          phase = "round1_pending";
          const taskView = makeForwardedBroadcastView("FWD-r15-e2-ctrl", {
            offerEpoch: 1,
            localStatus: "accept_pending",
            driverActionState: "awaiting_platform",
            allowedActions: [],
            availableActions: [],
            pickupSummary: "第一輪上車點",
          });
          return new Response(
            JSON.stringify({
              data: {
                action: "accept",
                outcome: "accept_pending",
                driverMessage: "第一輪已送出接單",
                taskView,
                actionReceipt: {
                  actionId: "act-r15-e2-ctrl",
                  auditId: "aud-r15-e2-ctrl",
                  resourceType: "forwarded_order",
                  resourceId: "FWD-r15-e2-ctrl",
                  status: "accepted",
                  message: "第一輪已送出接單",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(screenName === "jobs" ? <Jobs /> : <Trip />);
      });
      try {
        await flushFake();
        await act(async () => {
          findButtonByText(renderer, "接受平台訂單")!.props.onPress();
        });
        await flushFake();
        expect(visibleScreenText(renderer)).toContain("aud-r15-e2-ctrl");
      } finally {
        screenMocks.params = {};
        act(() => renderer.unmount());
      }
    }
  });

  it("prevents overlapping slow Jobs polls (6000ms GET > 5000ms T0 interval) from cancelling newer responses while keeping 4000ms and expiry lock intact (R15-F)", async () => {
    for (const delayMs of [6_000, 4_000] as const) {
      let getCount = 0;
      let latestPickup = "Pickup-0";
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/admin/flags/")) {
          return new Response(
            JSON.stringify({
              data: { key: "driver-app.tasks", enabled: true },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/task-views")) {
          getCount += 1;
          const callNo = getCount;
          if (callNo > 1) {
            await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
          }
          latestPickup = `Pickup-${callNo}`;
          const nowIso = new Date().toISOString();
          const item = makeForwardedBroadcastView("FWD-jobs-r15f", {
            pickupSummary: latestPickup,
            refresh: {
              generatedAt: nowIso,
              staleAfterMs: 15_000,
              dataFreshness: "fresh",
              source: "live",
            },
          });
          return new Response(
            JSON.stringify({
              data: {
                items: [item],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 15_000,
                  dataFreshness: "fresh",
                  source: "live",
                },
                opsInstructions: [],
                matchingSuppressions: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Jobs />);
      });
      try {
        await flushFake();
        expect(visibleScreenText(renderer)).toContain("Pickup-1");

        for (let step = 0; step < 32; step += 1) {
          await act(async () => {
            vi.advanceTimersByTime(1_000);
          });
          await flushFake();
        }

        const btn = findButtonByText(renderer, "接受平台訂單");
        expect(btn).toBeDefined();
        expect(btn?.props.disabled).toBe(false);
        expect(visibleScreenText(renderer)).toContain(latestPickup);
        if (delayMs === 6_000) {
          expect(getCount).toBeLessThanOrEqual(4);
        }
      } finally {
        act(() => renderer.unmount());
      }
    }

    // Stalled GET (> 15000ms staleAfterMs) still triggers expiry lock even without overlapping poll
    {
      let stalledGet = false;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/admin/flags/")) {
          return new Response(
            JSON.stringify({
              data: { key: "driver-app.tasks", enabled: true },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/task-views")) {
          if (stalledGet) {
            await new Promise<void>(() => {});
          }
          const nowIso = new Date().toISOString();
          const item = makeForwardedBroadcastView("FWD-jobs-r15f-stall", {
            refresh: {
              generatedAt: nowIso,
              staleAfterMs: 15_000,
              dataFreshness: "fresh",
              source: "live",
            },
          });
          return new Response(
            JSON.stringify({
              data: {
                items: [item],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 15_000,
                  dataFreshness: "fresh",
                  source: "live",
                },
                opsInstructions: [],
                matchingSuppressions: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Jobs />);
      });
      try {
        await flushFake();
        expect(findButtonByText(renderer, "接受平台訂單")).toBeDefined();
        stalledGet = true;
        await act(async () => {
          vi.advanceTimersByTime(16_000);
        });
        await flushFake();
        expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
      } finally {
        act(() => renderer.unmount());
      }
    }
  });

  it("cancels delayed swipe accept and reject callbacks across cross-round re-broadcast, row removal, driver switch, mid-drag epoch change, and lost_race while preserving same-round swipes (R16-E)", async () => {
    screenMocks.animatedSequenceDelayMs = 240;

    type ScenarioMode =
      | "cross_round"
      | "row_removed"
      | "driver_switch"
      | "mid_drag_epoch_change"
      | "lost_race"
      | "same_round_ok";

    const runSwipeScenario = async (
      direction: "accept" | "reject",
      mode: ScenarioMode,
    ) => {
      const postBodies: Array<{ url: string; body: Record<string, unknown> }> =
        [];
      let currentEpoch = 1;
      let itemsMode: "broadcasted" | "empty" | "lost_race" = "broadcasted";

      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          const nowIso = new Date().toISOString();
          if (url.includes("/api/admin/flags/")) {
            return new Response(
              JSON.stringify({
                data: { key: "driver-app.tasks", enabled: true },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/api/driver/task-views")) {
            const items =
              itemsMode === "empty"
                ? []
                : itemsMode === "lost_race"
                  ? [
                      makeForwardedBroadcastView("FWD-r16-e", {
                        offerEpoch: currentEpoch,
                        localStatus: "lost_race",
                        driverActionState: "read_only",
                        allowedActions: [],
                        availableActions: [],
                        refresh: {
                          generatedAt: nowIso,
                          staleAfterMs: 15_000,
                          dataFreshness: "fresh",
                          source: "live",
                        },
                      }),
                    ]
                  : [
                      makeForwardedBroadcastView("FWD-r16-e", {
                        offerEpoch: currentEpoch,
                        pickupSummary: `上車點-R${currentEpoch}`,
                        refresh: {
                          generatedAt: nowIso,
                          staleAfterMs: 15_000,
                          dataFreshness: "fresh",
                          source: "live",
                        },
                      }),
                    ];
            return new Response(
              JSON.stringify({
                data: {
                  items,
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 15_000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                  opsInstructions: [],
                  matchingSuppressions: [],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/api/driver/forwarded-orders/FWD-r16-e/")) {
            const parsedBody =
              typeof init?.body === "string"
                ? (JSON.parse(init.body) as Record<string, unknown>)
                : {};
            postBodies.push({ url, body: parsedBody });
            return new Response(
              JSON.stringify({
                data: {
                  action: direction,
                  outcome:
                    direction === "accept" ? "accept_pending" : "rejected",
                  driverMessage:
                    direction === "accept" ? "已送出接單" : "已婉拒",
                  taskView: null,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ data: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );
      vi.stubGlobal("fetch", fetchMock);

      storage.clear();
      await clearDriverProvisioning();
      storage.set(
        "drts.driver.session",
        JSON.stringify({
          driverId: "drv-jobs-r4e",
          deviceId: "dev-jobs-r4e",
          accessToken: "tok-jobs-r4e",
          refreshToken: "ref-jobs-r4e",
          expiresAt: "2027-01-01T00:00:00.000Z",
        }),
      );
      __resetDriverJobsCacheForTests();
      await initializeDriverIdentity();

      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Jobs />);
      });
      try {
        await flushFake();
        await act(async () => {
          findButtonByText(renderer, "清單檢視")!.props.onPress();
        });
        await flushFake();

        const findSwipe = () =>
          renderer.root.findAll(
            (node: { props: Record<string, unknown> }) =>
              typeof node.props.onPanResponderRelease === "function",
          )[0];

        const dx = direction === "accept" ? 120 : -120;

        if (mode === "mid_drag_epoch_change") {
          // Advance to t=4900ms, start drag on epoch 1, let 5s poll bring epoch 2, then release
          await act(async () => {
            vi.advanceTimersByTime(4_900);
          });
          await flushFake();
          await act(async () => {
            findSwipe()!.props.onPanResponderGrant?.({}, {});
          });
          currentEpoch = 2;
          await act(async () => {
            vi.advanceTimersByTime(100);
          });
          await flushFake();
          await act(async () => {
            findSwipe()!.props.onPanResponderRelease({}, { dx, dy: 0 });
          });
          await act(async () => {
            vi.advanceTimersByTime(240);
          });
          await flushFake();
        } else {
          // Advance to t=4900ms, release swipe on epoch 1 (animation takes 240ms)
          await act(async () => {
            vi.advanceTimersByTime(4_900);
          });
          await flushFake();
          await act(async () => {
            const swipe = findSwipe()!;
            swipe.props.onPanResponderGrant?.({}, {});
            swipe.props.onPanResponderRelease({}, { dx, dy: 0 });
          });

          // At +100ms (t=5000ms), mutate state before animation finishes at +240ms
          if (mode === "cross_round") {
            currentEpoch = 2;
          } else if (mode === "row_removed") {
            itemsMode = "empty";
          } else if (mode === "lost_race") {
            itemsMode = "lost_race";
          }
          await act(async () => {
            vi.advanceTimersByTime(100);
          });
          await flushFake();

          if (mode === "driver_switch") {
            await act(async () => {
              await clearDriverProvisioning();
            });
            await flushFake();
          }

          await act(async () => {
            vi.advanceTimersByTime(140);
          });
          await flushFake();
        }

        const confirmBtn = findButtonByText(renderer, "確認婉拒");
        if (mode === "same_round_ok" && direction === "reject") {
          expect(confirmBtn).toBeDefined();
          await act(async () => {
            confirmBtn!.props.onPress();
          });
          await flushFake();
        } else {
          expect(confirmBtn).toBeUndefined();
        }
        return postBodies;
      } finally {
        act(() => renderer.unmount());
      }
    };

    try {
      for (const direction of ["accept", "reject"] as const) {
        expect(await runSwipeScenario(direction, "cross_round")).toEqual([]);
        expect(await runSwipeScenario(direction, "row_removed")).toEqual([]);
        expect(await runSwipeScenario(direction, "driver_switch")).toEqual([]);
        expect(
          await runSwipeScenario(direction, "mid_drag_epoch_change"),
        ).toEqual([]);
        expect(await runSwipeScenario(direction, "lost_race")).toEqual([]);

        const okPosts = await runSwipeScenario(direction, "same_round_ok");
        expect(okPosts).toHaveLength(1);
        expect(okPosts[0]!.url).toContain(`/${direction}`);
        expect(okPosts[0]!.body).toMatchObject({ expectedOfferEpoch: 1 });
      }
    } finally {
      screenMocks.animatedSequenceDelayMs = 0;
    }
  });

  it("locks Jobs accept, reject, swipe, and confirm modal after 409 FORWARDED_OFFER_SUPERSEDED until fresh valid live reload (R7-C)", async () => {
    let phase: "superseded_409" | "cancelled" | "recovered" = "superseded_409";
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        const view =
          phase === "cancelled"
            ? makeForwardedBroadcastView("FWD-jobs-r7c", {
                localStatus: "cancelled_by_platform",
                driverActionState: "read_only",
                allowedActions: [],
                availableActions: [],
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              })
            : makeForwardedBroadcastView("FWD-jobs-r7c", {
                refresh: {
                  generatedAt: nowIso,
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              });
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/driver/forwarded-orders/FWD-jobs-r7c/accept") ||
        url.includes("/api/driver/forwarded-orders/FWD-jobs-r7c/reject")
      ) {
        postCalls.push(url);
        if (phase === "superseded_409") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORWARDED_OFFER_SUPERSEDED",
                message: "Forwarded offer was re-dispatched.",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              action: url.endsWith("/accept") ? "accept" : "reject",
              outcome: url.endsWith("/accept") ? "accept_pending" : "rejected",
              driverMessage: "OK",
              taskView: null,
              actionReceipt: {
                actionId: "act-r7c-jobs",
                auditId: "aud-r7c-jobs",
                resourceType: "forwarded_order",
                resourceId: "FWD-jobs-r7c",
                status: "accepted",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    try {
      await flushFake();

      // 1. First accept gets 409 FORWARDED_OFFER_SUPERSEDED
      const initialAccept = findButtonByText(renderer, "接受平台訂單");
      expect(initialAccept).toBeDefined();
      await act(async () => {
        initialAccept!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      // Within 5s without reload: buttons must disappear/disable and swipe must stay locked
      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
      expect(findButtonByText(renderer, "婉拒平台訂單")).toBeUndefined();

      const toggleBtn = findButtonByText(renderer, "清單檢視");
      expect(toggleBtn).toBeDefined();
      await act(async () => {
        toggleBtn!.props.onPress();
      });
      await flushFake();
      const lockedSwipeSurfaces = renderer.root.findAll(
        (node: { props: Record<string, unknown> }) =>
          typeof node.props.onPanResponderRelease === "function",
      );
      expect(lockedSwipeSurfaces).toHaveLength(0);
      expect(postCalls).toHaveLength(1);

      // 2. Sync with cancelled descriptor keeps actions unavailable
      phase = "cancelled";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
      expect(postCalls).toHaveLength(1);

      // 3. Sync with fresh new-round valid descriptor restores swipe accept
      phase = "recovered";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      const liveSwipe = renderer.root.findAll(
        (node: { props: Record<string, unknown> }) =>
          typeof node.props.onPanResponderRelease === "function",
      )[0];
      expect(liveSwipe).toBeDefined();
      await act(async () => {
        liveSwipe!.props.onPanResponderRelease({}, { dx: 120, dy: 0 });
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
      expect(visibleScreenText(renderer)).toContain("aud-r7c-jobs");
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("invalidates pre-error in-flight Jobs /task-views reads on 409 so deferred sync never unlocks accept, reject, swipe, or confirm modal (R8-C)", async () => {
    let phase: "superseded_409" | "cache_fallback" | "recovered" =
      "superseded_409";
    let taskViewsCallCount = 0;
    let releaseDeferredSync!: () => void;
    const deferredSyncPromise = new Promise<void>((resolve) => {
      releaseDeferredSync = resolve;
    });
    let deferredSyncStarted!: () => void;
    const deferredSyncStartedPromise = new Promise<void>((resolve) => {
      deferredSyncStarted = resolve;
    });
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        taskViewsCallCount += 1;
        if (taskViewsCallCount === 2) {
          deferredSyncStarted();
          await deferredSyncPromise;
        }
        if (phase === "cache_fallback") {
          return new Response(
            JSON.stringify({ error: { code: "UPSTREAM_503", message: "503" } }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        const view = makeForwardedBroadcastView("FWD-r8c-jobs", {
          refresh: {
            generatedAt: nowIso,
            staleAfterMs: 5000,
            dataFreshness: "fresh",
            source: "live",
          },
        });
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks") && phase === "cache_fallback") {
        return new Response(
          JSON.stringify({ error: { code: "UPSTREAM_503", message: "503" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/driver/forwarded-orders/FWD-r8c-jobs/accept") ||
        url.includes("/api/driver/forwarded-orders/FWD-r8c-jobs/reject")
      ) {
        postCalls.push(url);
        if (phase === "superseded_409") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORWARDED_OFFER_SUPERSEDED",
                message: "Forwarded offer was re-dispatched.",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              action: url.endsWith("/accept") ? "accept" : "reject",
              outcome: url.endsWith("/accept") ? "accept_pending" : "rejected",
              driverMessage: "OK",
              taskView: null,
              actionReceipt: {
                actionId: "act-r8c-jobs",
                auditId: "aud-r8c-jobs",
                resourceType: "forwarded_order",
                resourceId: "FWD-r8c-jobs",
                status: "accepted",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    try {
      await flushFake();
      expect(taskViewsCallCount).toBe(1);

      // Press "同步" -> starts 2nd /task-views GET, hold response
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await deferredSyncStartedPromise;
      expect(taskViewsCallCount).toBe(2);

      // Within 5s window, accept hits 409 FORWARDED_OFFER_SUPERSEDED
      const initialAccept = findButtonByText(renderer, "接受平台訂單");
      expect(initialAccept).toBeDefined();
      await act(async () => {
        initialAccept!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);
      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();

      // Release pre-409 2nd /task-views -> MUST NOT unlock, and "同步" MUST NOT stay stuck disabled!
      await act(async () => {
        releaseDeferredSync();
      });
      await flushFake();

      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
      expect(findButtonByText(renderer, "婉拒平台訂單")).toBeUndefined();
      const syncBtnAfterRelease = findButtonByText(renderer, "同步");
      expect(syncBtnAfterRelease).toBeDefined();
      expect(syncBtnAfterRelease?.props.disabled).toBe(false);

      const toggleBtn = findButtonByText(renderer, "清單檢視");
      await act(async () => {
        toggleBtn!.props.onPress();
      });
      await flushFake();
      expect(
        renderer.root.findAll(
          (node: { props: Record<string, unknown> }) =>
            typeof node.props.onPanResponderRelease === "function",
        ),
      ).toHaveLength(0);
      expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
      expect(postCalls).toHaveLength(1);

      // Post-409 failed reload falling back to cache keeps Jobs locked
      phase = "cache_fallback";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
      expect(postCalls).toHaveLength(1);

      // Only post-409 fresh live reload unlocks
      phase = "recovered";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      const liveSwipe = renderer.root.findAll(
        (node: { props: Record<string, unknown> }) =>
          typeof node.props.onPanResponderRelease === "function",
      )[0];
      expect(liveSwipe).toBeDefined();
      await act(async () => {
        liveSwipe!.props.onPanResponderRelease({}, { dx: 120, dy: 0 });
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
      expect(visibleScreenText(renderer)).toContain("aud-r8c-jobs");
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("keeps Jobs locked after 409 when refresh returns source=static / dataFreshness=unknown until fresh live reload (R9-E)", async () => {
    let phase: "superseded_409" | "static_unknown" | "recovered" =
      "superseded_409";
    let taskViewsCallCount = 0;
    let releaseDeferredSync!: () => void;
    const deferredSyncPromise = new Promise<void>((resolve) => {
      releaseDeferredSync = resolve;
    });
    let deferredSyncStarted!: () => void;
    const deferredSyncStartedPromise = new Promise<void>((resolve) => {
      deferredSyncStarted = resolve;
    });
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        taskViewsCallCount += 1;
        if (taskViewsCallCount === 2) {
          deferredSyncStarted();
          await deferredSyncPromise;
        }
        const refresh =
          phase === "static_unknown"
            ? {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "unknown" as const,
                source: "static" as const,
              }
            : {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh" as const,
                source: "live" as const,
              };
        const view = makeForwardedBroadcastView("FWD-r9e-jobs", { refresh });
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              refresh,
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-r9e-jobs/accept")) {
        postCalls.push(url);
        if (phase === "superseded_409") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORWARDED_OFFER_SUPERSEDED",
                message: "Superseded",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              action: "accept",
              outcome: "accept_pending",
              driverMessage: "OK",
              taskView: null,
              actionReceipt: {
                actionId: "act-r9e-jobs",
                auditId: "aud-r9e-jobs",
                resourceType: "forwarded_order",
                resourceId: "FWD-r9e-jobs",
                status: "accepted",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    try {
      await flushFake();
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await deferredSyncStartedPromise;
      await act(async () => {
        findButtonByText(renderer, "接受平台訂單")!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      await act(async () => {
        releaseDeferredSync();
      });
      await flushFake();

      phase = "static_unknown";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
      const toggleBtn = findButtonByText(renderer, "清單檢視");
      await act(async () => {
        toggleBtn!.props.onPress();
      });
      await flushFake();
      expect(
        renderer.root.findAll(
          (node: { props: Record<string, unknown> }) =>
            typeof node.props.onPanResponderRelease === "function",
        ),
      ).toHaveLength(0);
      expect(postCalls).toHaveLength(1);

      phase = "recovered";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      const liveSwipe = renderer.root.findAll(
        (node: { props: Record<string, unknown> }) =>
          typeof node.props.onPanResponderRelease === "function",
      )[0];
      expect(liveSwipe).toBeDefined();
      await act(async () => {
        liveSwipe!.props.onPanResponderRelease({}, { dx: 120, dy: 0 });
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
      expect(visibleScreenText(renderer)).toContain("aud-r9e-jobs");
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("keeps Jobs locked after 409 when reload omits refresh (undefined) until confirmed fresh live reload arrives (R10-E)", async () => {
    let phase: "superseded_409" | "missing_refresh" | "recovered" =
      "superseded_409";
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        const refresh =
          phase === "missing_refresh"
            ? undefined
            : {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh" as const,
                source: "live" as const,
              };
        const view = makeForwardedBroadcastView(
          "FWD-r10e-jobs",
          refresh ? { refresh } : {},
        );
        if (!refresh) {
          delete (view as { refresh?: unknown }).refresh;
        }
        return new Response(
          JSON.stringify({
            data: {
              items: [view],
              ...(refresh ? { refresh } : {}),
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-r10e-jobs/accept")) {
        postCalls.push(url);
        if (phase === "superseded_409") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORWARDED_OFFER_SUPERSEDED",
                message: "Superseded",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              action: "accept",
              outcome: "accept_pending",
              driverMessage: "OK",
              taskView: null,
              actionReceipt: {
                actionId: "act-r10e-jobs",
                auditId: "aud-r10e-jobs",
                resourceType: "forwarded_order",
                resourceId: "FWD-r10e-jobs",
                status: "accepted",
                message: "OK",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Jobs />);
    });
    try {
      await flushFake();
      await act(async () => {
        findButtonByText(renderer, "接受平台訂單")!.props.onPress();
      });
      await flushFake();
      expect(postCalls).toHaveLength(1);

      phase = "missing_refresh";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      expect(findButtonByText(renderer, "接受平台訂單")).toBeUndefined();
      const toggleBtn = findButtonByText(renderer, "清單檢視");
      await act(async () => {
        toggleBtn!.props.onPress();
      });
      await flushFake();
      expect(
        renderer.root.findAll(
          (node: { props: Record<string, unknown> }) =>
            typeof node.props.onPanResponderRelease === "function",
        ),
      ).toHaveLength(0);
      expect(postCalls).toHaveLength(1);

      phase = "recovered";
      await act(async () => {
        findButtonByText(renderer, "同步")!.props.onPress();
      });
      await flushFake();
      const liveSwipe = renderer.root.findAll(
        (node: { props: Record<string, unknown> }) =>
          typeof node.props.onPanResponderRelease === "function",
      )[0];
      expect(liveSwipe).toBeDefined();
      await act(async () => {
        liveSwipe!.props.onPanResponderRelease({}, { dx: 120, dy: 0 });
      });
      await flushFake();
      expect(postCalls).toHaveLength(2);
      expect(visibleScreenText(renderer)).toContain("aud-r10e-jobs");
    } finally {
      act(() => renderer.unmount());
    }
  });

  it("renders read-only terminal cancelled_by_platform / lost_race instructions on Trip and Jobs without missing-task error, and applies forwarded orderSummary.serviceBucket suppression on Trip (R4-F & R4-G)", async () => {
    let phase: "cancelled" | "lost_race" | "bucket_std" | "bucket_biz" =
      "cancelled";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/platform-presence")) {
        return new Response(
          JSON.stringify({
            data: {
              presences: [
                {
                  driverId: "drv-jobs-r4e",
                  platformCode: "forwarder_sandbox",
                  status: "online",
                  updatedAt: "2026-12-14T04:10:00.000Z",
                },
              ],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: new Date().toISOString(),
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        const nowIso = new Date().toISOString();
        if (phase === "cancelled" || phase === "lost_race") {
          const isCancelled = phase === "cancelled";
          const instruction = {
            instructionId: `inst:task:FWD-term-001:${phase}`,
            kind: phase,
            severity: isCancelled ? "warning" : "info",
            title: isCancelled
              ? "Cancelled by external platform"
              : "Offer assigned to another driver",
            message: isCancelled
              ? "外部平台已取消此訂單。"
              : "平台已指派給其他司機。",
            driverId: "drv-jobs-r4e",
            platformCode: "forwarder_sandbox",
            taskId: "FWD-term-001",
            orderId: "FWD-term-001",
            effectiveAt: nowIso,
            availableActions: [],
          };
          const view = makeForwardedBroadcastView("FWD-term-001", {
            localStatus: phase,
            driverActionState: "read_only",
            allowedActions: [],
            availableActions: [],
            blockingReason: instruction.message,
            opsInstructions: [instruction],
            orderSummary: {
              orderId: "FWD-term-001",
              serviceBucket: "standard_taxi",
              serviceProductCode: null,
              businessDispatchSubtype: null,
              dispatchSemantics: "forwarder_broadcast",
              fixedPrice: false,
              quotedFare: null,
            },
            refresh: {
              generatedAt: nowIso,
              staleAfterMs: 5000,
              dataFreshness: "fresh",
              source: "live",
            },
          });
          return new Response(
            JSON.stringify({
              data: url.includes("/api/driver/task-views/FWD-term-001")
                ? view
                : {
                    items: [view],
                    opsInstructions: [instruction],
                    matchingSuppressions: [],
                    refresh: {
                      generatedAt: nowIso,
                      staleAfterMs: 5000,
                      dataFreshness: "fresh",
                      source: "live",
                    },
                  },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        const bucket =
          phase === "bucket_biz" ? "business_dispatch" : "standard_taxi";
        const supp = [
          {
            suppressionId: "compliance:EXT-BUCKET-APP-1",
            driverId: "drv-jobs-r4e",
            platformCode: null,
            serviceBucket: "business_dispatch",
            reason: "compliance_block",
            reasonMessage: "Business dispatch hold",
            status: "active",
            createdAt: "2026-12-14T04:00:00.000Z",
            releasedAt: null,
            createdByActorId: "ops-1",
            expiresAt: "2026-12-15T00:00:00.000Z",
            releaseAction: null,
            auditId: "aud-bucket-app-1",
          },
        ];
        const view = makeForwardedBroadcastView("FWD-bucket-001", {
          orderSummary: {
            orderId: "FWD-bucket-001",
            serviceBucket: bucket,
            serviceProductCode: null,
            businessDispatchSubtype: null,
            dispatchSemantics: "forwarder_broadcast",
            fixedPrice: false,
            quotedFare: null,
          },
          matchingSuppressions: supp,
          refresh: {
            generatedAt: nowIso,
            staleAfterMs: 5000,
            dataFreshness: "fresh",
            source: "live",
          },
        });
        return new Response(
          JSON.stringify({
            data: url.includes("/api/driver/task-views/FWD-bucket-001")
              ? view
              : {
                  items: [view],
                  opsInstructions: [],
                  matchingSuppressions: supp,
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 5000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    screenMocks.params = { taskId: "FWD-term-001" };

    // 1. Trip cancelled_by_platform read-only
    let tripCancelled!: ScreenTestRenderer;
    await act(async () => {
      tripCancelled = createScreen(<Trip />);
    });
    await flushFake();
    const cancelText = visibleScreenText(tripCancelled);
    expect(cancelText).toContain("外部平台已取消此訂單。");
    expect(cancelText).not.toContain("找不到所選任務");
    expect(findButtonByText(tripCancelled, "接受平台訂單")).toBeUndefined();
    expect(findButtonByText(tripCancelled, "婉拒平台訂單")).toBeUndefined();
    act(() => tripCancelled.unmount());

    // 2. Jobs lost_race read-only
    phase = "lost_race";
    screenMocks.params = {};
    let jobsLost!: ScreenTestRenderer;
    await act(async () => {
      jobsLost = createScreen(<Jobs />);
    });
    await flushFake();
    const jobsLostText = visibleScreenText(jobsLost);
    expect(jobsLostText).toContain("平台已指派給其他司機。");
    expect(findButtonByText(jobsLost, "接受平台訂單")).toBeUndefined();
    expect(findButtonByText(jobsLost, "婉拒平台訂單")).toBeUndefined();
    act(() => jobsLost.unmount());

    // 3. Trip orderSummary.serviceBucket suppression: standard_taxi allowed vs business_dispatch blocked
    phase = "bucket_std";
    screenMocks.params = { taskId: "FWD-bucket-001" };
    let tripStd!: ScreenTestRenderer;
    await act(async () => {
      tripStd = createScreen(<Trip />);
    });
    await flushFake();
    const stdAccept = findButtonByText(tripStd, "接受平台訂單");
    expect(stdAccept).toBeDefined();
    expect(stdAccept?.props.disabled).toBe(false);
    act(() => tripStd.unmount());

    phase = "bucket_biz";
    let tripBiz!: ScreenTestRenderer;
    await act(async () => {
      tripBiz = createScreen(<Trip />);
    });
    await flushFake();
    const bizAccept = findButtonByText(tripBiz, "接受平台訂單", {
      includeDisabled: true,
    });
    expect(bizAccept?.props.disabled).toBe(true);
    act(() => tripBiz.unmount());
  });
});

describe("Driver App Round 6 Regressions (R5-C..R5-H) with real ApiClient", () => {
  beforeEach(async () => {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      value: true,
      writable: true,
      configurable: true,
    });
    storage.clear();
    screenMocks.params = {};
    screenMocks.animatedSequenceDelayMs = 0;
    screenMocks.alerts.mockReset();
    screenMocks.router.push.mockReset();
    screenMocks.router.replace.mockReset();
    screenMocks.pickImages.mockReset();
    screenMocks.pickImages.mockResolvedValue({ canceled: true, assets: [] });
    screenMocks.setItemImpl = null;
    await clearDriverProvisioning();
    storage.set(
      "drts.driver.session",
      JSON.stringify({
        driverId: "drv-first",
        deviceId: "dev-first",
        accessToken: "tok-first",
        refreshToken: "ref-first",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    );
    __resetDriverJobsCacheForTests();
    resetDriverLocale();
    setDriverLocaleOwner("drv-first");
  });

  afterEach(async () => {
    screenMocks.setItemImpl = null;
    vi.useRealTimers();
    await clearDriverProvisioning();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("completes SOS attachment PUT and preserves auditId + duty status when concurrent duty GET writes same case while receipt SecureStore write is delayed (R5-C)", async () => {
    const delayedReceiptSave = deferred<void>();
    const receiptSaveReached = deferred<void>();
    let pausedReceiptOnce = false;
    let putCount = 0;

    screenMocks.setItemImpl = async (key, value) => {
      if (
        key === "drts.driver.sos.activeCase" &&
        !pausedReceiptOnce &&
        value.includes("SOS-ATT-1") &&
        value.includes('"receipt":{')
      ) {
        pausedReceiptOnce = true;
        receiptSaveReached.resolve();
        await delayedReceiptSave.promise;
      }
      storage.set(key, value);
    };

    screenMocks.pickImages.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///tmp/sos-photo-r5c.jpg",
          fileName: "sos-photo-r5c.jpg",
          mimeType: "image/jpeg",
          fileSize: 1024,
        },
      ],
    });

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "file:///tmp/sos-photo-r5c.jpg") {
          return new Response(new Blob(["abc"], { type: "image/jpeg" }), {
            status: 200,
          });
        }
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          return makeSosSubmitResponse({
            driverId: "drv-first",
            sosEventId: "sos-att-1",
            eventNo: "SOS-ATT-1",
            auditId: "aud-sos-init-r5c",
          });
        }
        if (
          url.includes(
            "/api/driver/sos-events/sos-att-1/attachments/upload-intents",
          )
        ) {
          return new Response(
            JSON.stringify({
              data: {
                objectKey: "sos/sos-att-1/photo.jpg",
                uploadUrl: "https://upload.example.test/r5c-photo.jpg",
                method: "PUT",
                headers: {},
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://upload.example.test/r5c-photo.jpg") {
          if ((init?.method ?? "GET").toUpperCase() === "PUT") {
            putCount += 1;
          }
          return new Response(null, { status: 200 });
        }
        if (
          url.includes("/api/driver/sos-events/sos-att-1/attachments/confirm")
        ) {
          return new Response(
            JSON.stringify({
              data: {
                attachment: {
                  attachmentId: "att-r5c-1",
                  sosEventId: "sos-att-1",
                  objectKey: "sos/sos-att-1/photo.jpg",
                  attachmentType: "photo",
                  originalFileName: "sos-photo-r5c.jpg",
                  mimeType: "image/jpeg",
                  fileSize: 1024,
                  scanStatus: "pending",
                  uploadedAt: "2026-12-14T04:10:02.000Z",
                  createdAt: "2026-12-14T04:10:02.000Z",
                  updatedAt: "2026-12-14T04:10:02.000Z",
                },
                actionReceipt: {
                  actionId: "act-sos-att-r5c",
                  auditId: "aud-sos-att-r5c",
                  resourceType: "sos_attachment",
                  resourceId: "att-r5c-1",
                  status: "completed",
                  message: "Attachment confirmed.",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/sos-events/sos-att-1")) {
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  status: "acknowledged",
                  dutyAcknowledgement: {
                    acknowledgedByActorId: "ops-duty-r5c",
                    acknowledgedAt: "2026-12-14T04:10:01.000Z",
                    channel: "console",
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    await act(async () => {
      findButtonByText(renderer, "加入附件")!.props.onPress();
    });
    await flush();

    // Long-press SOS; pause ONLY the first SecureStore write carrying receipt
    const longPressPromise = act(async () => {
      findLongPressSosButton(renderer).props.onLongPress();
    });
    await receiptSaveReached.promise;
    await flush();

    // Release the delayed receipt write after duty GET already wrote same case
    delayedReceiptSave.resolve();
    await longPressPromise;
    await flush();

    expect(putCount).toBe(1);
    const stored = JSON.parse(storage.get("drts.driver.sos.activeCase")!) as {
      eventNo: string | null;
      status: string | null;
      receipt: { eventNo: string } | null;
    };
    expect(stored.receipt?.eventNo).toBe("SOS-ATT-1");
    expect(stored.status).toBe("acknowledged");
    const text = visibleScreenText(renderer);
    expect(text).toContain("SOS-ATT-1");
    expect(text).toContain("aud-sos-att-r5c");

    act(() => renderer.unmount());

    // Also verify delayed receipt write after unmount & driver switch never clobbers next driver
    const delayedSwitchWrite = deferred<void>();
    const switchWriteReached = deferred<void>();
    let pausedSwitchOnce = false;
    screenMocks.setItemImpl = async (key, value) => {
      if (
        key === "drts.driver.sos.activeCase" &&
        !pausedSwitchOnce &&
        value.includes("SOS-ATT-1") &&
        value.includes('"receipt":{')
      ) {
        pausedSwitchOnce = true;
        switchWriteReached.resolve();
        await delayedSwitchWrite.promise;
      }
      storage.set(key, value);
    };
    storage.delete("drts.driver.sos.activeCase");
    let switchRenderer!: ScreenTestRenderer;
    await act(async () => {
      switchRenderer = createScreen(<Sos />);
    });
    await flush();
    const switchLongPress = act(async () => {
      findLongPressSosButton(switchRenderer).props.onLongPress();
    });
    await switchWriteReached.promise;
    // Unmount and switch driver while receipt write is suspended
    act(() => switchRenderer.unmount());
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("654321", "0988777666");
    });
    storage.set(
      "drts.driver.sos.activeCase",
      JSON.stringify({ eventNo: "SOS-NEXT-DRIVER", ownerDriverId: "drv-next" }),
    );
    delayedSwitchWrite.resolve();
    await switchLongPress;
    await flush();
    expect(storage.get("drts.driver.sos.activeCase")).toBeUndefined();
  });

  it("preserves confirmed serverAttachmentId, scanStatus, duty ack, and receipt in reverse race when duty write finishes after confirm, without re-uploading on reload or leaking across driver switch (R6-D)", async () => {
    const delayedDutyWrite = deferred<void>();
    const dutyWriteReached = deferred<void>();
    let pausedDutyOnce = false;
    let putCount = 0;

    screenMocks.setItemImpl = async (key, value) => {
      if (
        key === "drts.driver.sos.activeCase" &&
        !pausedDutyOnce &&
        value.includes("ops-duty-r5c")
      ) {
        pausedDutyOnce = true;
        dutyWriteReached.resolve();
        await delayedDutyWrite.promise;
      }
      storage.set(key, value);
    };

    screenMocks.pickImages.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///tmp/sos-photo-r6d.jpg",
          fileName: "sos-photo-r6d.jpg",
          mimeType: "image/jpeg",
          fileSize: 1024,
        },
      ],
    });

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "file:///tmp/sos-photo-r6d.jpg") {
          return new Response(new Blob(["abc"], { type: "image/jpeg" }), {
            status: 200,
          });
        }
        if (url.includes("/api/auth/driver/device/register")) {
          return makeRegisterSessionResponse("drv-next-r6d", "dev-next-r6d");
        }
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            clientEventId?: string;
          };
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  sosEventId: "sos-r6d-1",
                  incidentId: "INC-sos-r6d-1",
                  eventNo: "SOS-R6D-1",
                  clientEventId: body.clientEventId ?? "cli-r6d",
                  driverId: "drv-first",
                  status: "submitted",
                  dutyAcknowledgement: {
                    acknowledgedAt: null,
                    acknowledgedByActorId: null,
                  },
                  createdAt: "2026-12-14T04:10:00.000Z",
                  updatedAt: "2026-12-14T04:10:00.000Z",
                },
                receipt: {
                  sosEventId: "sos-r6d-1",
                  incidentId: "INC-sos-r6d-1",
                  eventNo: "SOS-R6D-1",
                  clientEventId: body.clientEventId ?? "cli-r6d",
                  fleetReportConfirmedAt: "2026-12-14T04:10:00.000Z",
                  duplicate: false,
                  serverReceivedAt: "2026-12-14T04:10:00.000Z",
                },
                actionReceipt: {
                  actionId: "act-sos-r6d",
                  auditId: "aud-sos-init-r6d",
                  resourceType: "sos_event",
                  resourceId: "sos-r6d-1",
                  status: "completed",
                  message: "SOS SOS-R6D-1 recorded.",
                },
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url.includes(
            "/api/driver/sos-events/sos-r6d-1/attachments/upload-intents",
          )
        ) {
          return new Response(
            JSON.stringify({
              data: {
                objectKey: "sos/sos-r6d-1/photo.jpg",
                uploadUrl: "https://upload.example.test/r6d-photo.jpg",
                method: "PUT",
                headers: {},
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://upload.example.test/r6d-photo.jpg") {
          // Wait for the concurrent duty write to start before PUT proceeds
          await dutyWriteReached.promise;
          if ((init?.method ?? "GET").toUpperCase() === "PUT") {
            putCount += 1;
          }
          return new Response(null, { status: 200 });
        }
        if (
          url.includes("/api/driver/sos-events/sos-r6d-1/attachments/confirm")
        ) {
          return new Response(
            JSON.stringify({
              data: {
                attachment: {
                  attachmentId: "att-r5c-1",
                  sosEventId: "sos-r6d-1",
                  objectKey: "sos/sos-r6d-1/photo.jpg",
                  attachmentType: "photo",
                  originalFileName: "sos-photo-r6d.jpg",
                  mimeType: "image/jpeg",
                  fileSize: 1024,
                  scanStatus: "pending",
                  uploadedAt: "2026-12-14T04:10:02.000Z",
                  createdAt: "2026-12-14T04:10:02.000Z",
                  updatedAt: "2026-12-14T04:10:02.000Z",
                },
                actionReceipt: {
                  actionId: "act-sos-att-r5c",
                  auditId: "aud-sos-att-r5c",
                  resourceType: "sos_attachment",
                  resourceId: "att-r5c-1",
                  status: "completed",
                  message: "Attachment confirmed.",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/sos-events/sos-r6d-1")) {
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  status: "acknowledged",
                  dutyAcknowledgement: {
                    acknowledgedByActorId: "ops-duty-r5c",
                    acknowledgedAt: "2026-12-14T04:10:01.000Z",
                    channel: "console",
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    await act(async () => {
      findButtonByText(renderer, "加入附件")!.props.onPress();
    });
    await flush();

    let longPressPromise!: Promise<void>;
    await act(async () => {
      longPressPromise = Promise.resolve(
        findLongPressSosButton(renderer).props.onLongPress(),
      );
    });
    for (let i = 0; i < 40; i++) {
      await flush();
      if (pausedDutyOnce) {
        break;
      }
    }
    await dutyWriteReached.promise;

    // Wait until confirm attachment write lands in storage while duty write is still paused
    for (let i = 0; i < 40; i++) {
      await flush();
      const raw = storage.get("drts.driver.sos.activeCase");
      if (raw && raw.includes('"att-r5c-1"')) {
        break;
      }
    }
    expect(storage.get("drts.driver.sos.activeCase")).toContain('"att-r5c-1"');

    // Release delayed stale duty write AFTER confirm already landed
    delayedDutyWrite.resolve();
    await act(async () => {
      await longPressPromise;
    });
    await flush();

    expect(putCount).toBe(1);
    expect(visibleScreenText(renderer)).toContain("aud-sos-att-r5c");
    const finalStored = JSON.parse(
      storage.get("drts.driver.sos.activeCase")!,
    ) as {
      syncState: string;
      status: string | null;
      receipt: { eventNo: string } | null;
      dutyAcknowledgement: { acknowledgedByActorId: string | null };
      attachments: Array<{
        uploadState: string;
        serverAttachmentId: string | null;
        scanStatus: string | null;
      }>;
    };
    expect(finalStored.syncState).toBe("attachment_pending");
    expect(finalStored.status).toBe("acknowledged");
    expect(finalStored.dutyAcknowledgement.acknowledgedByActorId).toBe(
      "ops-duty-r5c",
    );
    expect(finalStored.receipt?.eventNo).toBe("SOS-R6D-1");
    expect(finalStored.attachments[0]).toMatchObject({
      uploadState: "confirmed",
      serverAttachmentId: "att-r5c-1",
      scanStatus: "pending",
    });

    // Reload / remount -> does NOT re-upload attachment
    act(() => renderer.unmount());
    let reloadedRenderer!: ScreenTestRenderer;
    await act(async () => {
      reloadedRenderer = createScreen(<Sos />);
    });
    await flush();
    expect(putCount).toBe(1);
    expect(visibleScreenText(reloadedRenderer)).toContain("SOS-R6D-1");
    act(() => reloadedRenderer.unmount());

    // Switch driver -> isolated (no drv-first case or receipt visible)
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("654321", "0988777666");
    });
    let nextDriverRenderer!: ScreenTestRenderer;
    await act(async () => {
      nextDriverRenderer = createScreen(<Sos />);
    });
    await flush();
    const nextText = visibleScreenText(nextDriverRenderer);
    expect(nextText).not.toContain("SOS-R6D-1");
    expect(nextText).not.toContain("aud-sos-att-r5c");
    act(() => nextDriverRenderer.unmount());
  });

  async function runR7dUnavailableAttachmentFlow(
    orderMode: "reverse" | "forward",
  ) {
    const delayedDutyWrite = deferred<void>();
    const dutyWriteReached = deferred<void>();
    let pausedDutyOnce = false;
    let mainPostCount = 0;
    const sosIdempotencyKeys = new Set<string>();
    let putCount = 0;
    let retryScanCount = 0;

    screenMocks.setItemImpl = async (key, value) => {
      if (
        orderMode === "reverse" &&
        key === "drts.driver.sos.activeCase" &&
        !pausedDutyOnce &&
        value.includes("ops-duty-r5c")
      ) {
        pausedDutyOnce = true;
        dutyWriteReached.resolve();
        await delayedDutyWrite.promise;
      }
      storage.set(key, value);
    };

    screenMocks.pickImages.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///tmp/sos-photo-r7d.jpg",
          fileName: "sos-photo-r7d.jpg",
          mimeType: "image/jpeg",
          fileSize: 1024,
        },
      ],
    });

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "file:///tmp/sos-photo-r7d.jpg") {
          return new Response(new Blob(["abc"], { type: "image/jpeg" }), {
            status: 200,
          });
        }
        if (url.includes("/api/auth/driver/device/register")) {
          return makeRegisterSessionResponse("drv-next-r7d", "dev-next-r7d");
        }
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          mainPostCount += 1;
          if (mainPostCount > 1) {
            return new Response(
              JSON.stringify({
                error: {
                  code: "SERVICE_UNAVAILABLE",
                  message: "Transient 503 on unexpected main SOS re-POST",
                },
              }),
              { status: 503, headers: { "content-type": "application/json" } },
            );
          }
          const headers = new Headers(init?.headers);
          const idempKey = headers.get("Idempotency-Key");
          if (idempKey) {
            sosIdempotencyKeys.add(idempKey);
          }
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            clientEventId?: string;
          };
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  sosEventId: "sos-r7d-1",
                  incidentId: "INC-sos-r7d-1",
                  eventNo: "SOS-R7D-1",
                  clientEventId: body.clientEventId ?? "cli-r7d",
                  driverId: "drv-first",
                  status: "submitted",
                  dutyAcknowledgement: {
                    acknowledgedAt: null,
                    acknowledgedByActorId: null,
                  },
                  createdAt: "2026-12-14T08:40:00.000Z",
                  updatedAt: "2026-12-14T08:40:00.000Z",
                },
                receipt: {
                  sosEventId: "sos-r7d-1",
                  incidentId: "INC-sos-r7d-1",
                  eventNo: "SOS-R7D-1",
                  clientEventId: body.clientEventId ?? "cli-r7d",
                  fleetReportConfirmedAt: "2026-12-14T08:40:00.000Z",
                  duplicate: false,
                  serverReceivedAt: "2026-12-14T08:40:00.000Z",
                },
                actionReceipt: {
                  actionId: "act-sos-r7d",
                  auditId: "aud-sos-init-r7d",
                  resourceType: "sos_event",
                  resourceId: "sos-r7d-1",
                  status: "completed",
                  message: "SOS SOS-R7D-1 recorded.",
                },
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url.includes(
            "/api/driver/sos-events/sos-r7d-1/attachments/upload-intents",
          )
        ) {
          return new Response(
            JSON.stringify({
              data: {
                objectKey: "sos/sos-r7d-1/photo.jpg",
                uploadUrl: "https://upload.example.test/r7d-photo.jpg",
                method: "PUT",
                headers: {},
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://upload.example.test/r7d-photo.jpg") {
          if (orderMode === "reverse") {
            await dutyWriteReached.promise;
          }
          if ((init?.method ?? "GET").toUpperCase() === "PUT") {
            putCount += 1;
          }
          return new Response(null, { status: 200 });
        }
        if (
          url.includes("/api/driver/sos-events/sos-r7d-1/attachments/confirm")
        ) {
          return new Response(
            JSON.stringify({
              data: {
                attachment: {
                  attachmentId: "att-r5c-1",
                  sosEventId: "sos-r7d-1",
                  objectKey: "sos/sos-r7d-1/photo.jpg",
                  attachmentType: "photo",
                  originalFileName: "sos-photo-r7d.jpg",
                  mimeType: "image/jpeg",
                  fileSize: 1024,
                  scanStatus: "unavailable",
                  scanReason: "scanner_unavailable",
                  uploadedAt: "2026-12-14T08:40:02.000Z",
                  createdAt: "2026-12-14T08:40:02.000Z",
                  updatedAt: "2026-12-14T08:40:02.000Z",
                },
                actionReceipt: {
                  actionId: "act-sos-att-r7d",
                  auditId: "aud-sos-att-r7d",
                  resourceType: "sos_attachment",
                  resourceId: "att-r5c-1",
                  status: "accepted",
                  message: "Attachment confirmed; scan unavailable.",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url.includes(
            "/api/driver/sos-events/sos-r7d-1/attachments/att-r5c-1/retry-scan",
          )
        ) {
          retryScanCount += 1;
          return new Response(
            JSON.stringify({
              data: {
                attachmentId: "att-r5c-1",
                sosEventId: "sos-r7d-1",
                attachmentType: "photo",
                objectKey: "sos/sos-r7d-1/photo.jpg",
                originalFileName: "sos-photo-r7d.jpg",
                contentType: "image/jpeg",
                fileSize: 1024,
                checksumSha256: "abc",
                scanStatus: "clean",
                scannerProvider: "clamav",
                scanReason: null,
                scanAttemptCount: 2,
                lastScanAttemptAt: "2026-12-14T08:41:00.000Z",
                uploadedAt: "2026-12-14T08:40:02.000Z",
                scannedAt: "2026-12-14T08:41:00.000Z",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/sos-events/sos-r7d-1")) {
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  status: "acknowledged",
                  dutyAcknowledgement: {
                    acknowledgedByActorId: "ops-duty-r5c",
                    acknowledgedAt: "2026-12-14T08:40:01.000Z",
                    channel: "console",
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    await act(async () => {
      findButtonByText(renderer, "加入附件")!.props.onPress();
    });
    await flush();

    let longPressPromise!: Promise<void>;
    await act(async () => {
      longPressPromise = Promise.resolve(
        findLongPressSosButton(renderer).props.onLongPress(),
      );
    });
    if (orderMode === "reverse") {
      for (let i = 0; i < 40; i++) {
        await flush();
        if (pausedDutyOnce) break;
      }
      await dutyWriteReached.promise;
      for (let i = 0; i < 40; i++) {
        await flush();
        const raw = storage.get("drts.driver.sos.activeCase");
        if (raw && raw.includes('"att-r5c-1"')) break;
      }
      expect(storage.get("drts.driver.sos.activeCase")).toContain(
        '"attachment_pending"',
      );
      delayedDutyWrite.resolve();
    }
    await act(async () => {
      await longPressPromise;
    });
    await flush();

    expect(mainPostCount).toBe(1);
    expect(putCount).toBe(1);
    const persistedBeforeReload = JSON.parse(
      storage.get("drts.driver.sos.activeCase")!,
    ) as {
      syncState: string;
      status: string | null;
      dutyAcknowledgement: { acknowledgedByActorId: string | null };
      attachments: Array<{
        uploadState: string;
        serverAttachmentId: string | null;
        scanStatus: string | null;
      }>;
    };
    expect(persistedBeforeReload.syncState).toBe("attachment_pending");
    expect(persistedBeforeReload.status).toBe("acknowledged");
    expect(
      persistedBeforeReload.dutyAcknowledgement.acknowledgedByActorId,
    ).toBe("ops-duty-r5c");
    expect(persistedBeforeReload.attachments[0]).toMatchObject({
      uploadState: "confirmed",
      serverAttachmentId: "att-r5c-1",
      scanStatus: "unavailable",
    });

    // Reload -> "重新送出" MUST be visible; pressing it calls retry-scan once with 0 extra PUTs and 0 main re-POSTs
    act(() => renderer.unmount());
    let reloadedRenderer!: ScreenTestRenderer;
    await act(async () => {
      reloadedRenderer = createScreen(<Sos />);
    });
    await flush();

    const resendBtn = findButtonByText(reloadedRenderer, "重新送出");
    expect(resendBtn).toBeDefined();
    await act(async () => {
      resendBtn!.props.onPress();
    });
    await flush();

    expect(retryScanCount).toBe(1);
    expect(putCount).toBe(1);
    expect(mainPostCount).toBe(1);
    expect(sosIdempotencyKeys.size).toBe(1);
    expect(findButtonByText(reloadedRenderer, "重新送出")).toBeUndefined();

    const persistedAfterRetry = JSON.parse(
      storage.get("drts.driver.sos.activeCase")!,
    ) as {
      syncState: string;
      attachments: Array<{ scanStatus: string | null }>;
    };
    expect(persistedAfterRetry.syncState).toBe("complete");
    expect(persistedAfterRetry.attachments[0]?.scanStatus).toBe("clean");
    act(() => reloadedRenderer.unmount());

    // Switch driver -> isolated (no drv-first case or retry button)
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("654321", "0988777666");
    });
    let nextDriverRenderer!: ScreenTestRenderer;
    await act(async () => {
      nextDriverRenderer = createScreen(<Sos />);
    });
    await flush();
    expect(visibleScreenText(nextDriverRenderer)).not.toContain("SOS-R7D-1");
    expect(findButtonByText(nextDriverRenderer, "重新送出")).toBeUndefined();
    act(() => nextDriverRenderer.unmount());
  }

  it("preserves attachment_pending and retry-scan capability for unavailable scanStatus in reverse concurrent write order (R7-D)", async () => {
    await runR7dUnavailableAttachmentFlow("reverse");
  });

  it("preserves attachment_pending and retry-scan capability for unavailable scanStatus in forward concurrent write order (R7-D)", async () => {
    await runR7dUnavailableAttachmentFlow("forward");
  });

  it("recovers interrupted pre-upload SOS with receipt + local primary attachment + scanStatus=null (including legacy submitted snapshots), while hiding retry on terminal/dismissed/driver-switch (R8-D)", async () => {
    let capturedFirstReceiptLocalSnapshot: string | null = null;
    let putCount = 0;
    let confirmCount = 0;

    screenMocks.setItemImpl = async (key, value) => {
      storage.set(key, value);
      if (
        key === "drts.driver.sos.activeCase" &&
        !capturedFirstReceiptLocalSnapshot
      ) {
        const parsed = JSON.parse(value) as {
          receipt?: { sosEventId?: string } | null;
          attachments?: Array<{
            uploadState?: string;
            scanStatus?: string | null;
          }>;
        };
        if (
          parsed.receipt?.sosEventId &&
          parsed.attachments?.[0]?.uploadState === "local" &&
          parsed.attachments[0].scanStatus === null
        ) {
          capturedFirstReceiptLocalSnapshot = value;
        }
      }
    };

    screenMocks.pickImages.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///tmp/sos-photo-r8d.jpg",
          fileName: "sos-photo-r8d.jpg",
          mimeType: "image/jpeg",
          fileSize: 1024,
        },
      ],
    });

    const uploadBlocker = deferred<void>();
    const uploadReached = deferred<void>();
    let blockUpload = true;

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "file:///tmp/sos-photo-r8d.jpg") {
          if (blockUpload) {
            uploadReached.resolve();
            await uploadBlocker.promise;
          }
          return new Response(new Blob(["abc"], { type: "image/jpeg" }), {
            status: 200,
          });
        }
        if (url.includes("/api/auth/driver/device/register")) {
          return makeRegisterSessionResponse("drv-next-r8d", "dev-next-r8d");
        }
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            clientEventId?: string;
          };
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  sosEventId: "sos-r7d-1",
                  incidentId: "INC-sos-r7d-1",
                  eventNo: "SOS-R7D-1",
                  clientEventId: body.clientEventId ?? "cli-r8d",
                  driverId: "drv-first",
                  status: "submitted",
                  dutyAcknowledgement: {
                    acknowledgedAt: null,
                    acknowledgedByActorId: null,
                  },
                  createdAt: "2026-12-14T08:40:00.000Z",
                  updatedAt: "2026-12-14T08:40:00.000Z",
                },
                receipt: {
                  sosEventId: "sos-r7d-1",
                  incidentId: "INC-sos-r7d-1",
                  eventNo: "SOS-R7D-1",
                  clientEventId: body.clientEventId ?? "cli-r8d",
                  fleetReportConfirmedAt: "2026-12-14T08:40:00.000Z",
                  duplicate: false,
                  serverReceivedAt: "2026-12-14T08:40:00.000Z",
                },
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url.includes(
            "/api/driver/sos-events/sos-r7d-1/attachments/upload-intents",
          )
        ) {
          return new Response(
            JSON.stringify({
              data: {
                objectKey: "sos/sos-r7d-1/r8d-photo.jpg",
                uploadUrl: "https://upload.example.test/r8d-photo.jpg",
                method: "PUT",
                headers: {},
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://upload.example.test/r8d-photo.jpg") {
          if ((init?.method ?? "GET").toUpperCase() === "PUT") {
            putCount += 1;
          }
          return new Response(null, { status: 200 });
        }
        if (
          url.includes("/api/driver/sos-events/sos-r7d-1/attachments/confirm")
        ) {
          confirmCount += 1;
          return new Response(
            JSON.stringify({
              data: {
                attachment: {
                  attachmentId: "att-r8d-1",
                  sosEventId: "sos-r7d-1",
                  objectKey: "sos/sos-r7d-1/r8d-photo.jpg",
                  attachmentType: "photo",
                  originalFileName: "sos-photo-r8d.jpg",
                  mimeType: "image/jpeg",
                  fileSize: 1024,
                  scanStatus: "clean",
                  scanReason: null,
                  uploadedAt: "2026-12-14T08:40:02.000Z",
                  createdAt: "2026-12-14T08:40:02.000Z",
                  updatedAt: "2026-12-14T08:40:02.000Z",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/driver/sos-events/sos-r7d-1")) {
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  status: "submitted",
                  dutyAcknowledgement: {
                    acknowledgedByActorId: null,
                    acknowledgedAt: null,
                    channel: null,
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Sos />);
    });
    await flush();

    await act(async () => {
      findButtonByText(renderer, "加入附件")!.props.onPress();
    });
    await flush();

    await act(async () => {
      void findLongPressSosButton(renderer).props.onLongPress();
    });
    await uploadReached.promise;
    await flush();

    expect(capturedFirstReceiptLocalSnapshot).toBeTruthy();
    // Simulate interruption before upload: unmount first renderer and abort the blocked prepare read
    act(() => renderer.unmount());
    blockUpload = false;
    uploadBlocker.reject(new Error("interrupted before upload"));
    await flush();
    expect(putCount).toBe(0);
    expect(confirmCount).toBe(0);

    // Case 1: Remount from exact captured snapshot -> must show SOS-R7D-1 and "重新送出", and complete on press
    storage.set(
      "drts.driver.sos.activeCase",
      capturedFirstReceiptLocalSnapshot!,
    );
    let remounted!: ScreenTestRenderer;
    await act(async () => {
      remounted = createScreen(<Sos />);
    });
    await flush();
    expect(visibleScreenText(remounted)).toContain("SOS-R7D-1");
    const resendCaptured = findButtonByText(remounted, "重新送出");
    expect(resendCaptured).toBeDefined();
    await act(async () => {
      resendCaptured!.props.onPress();
    });
    await flush();
    expect(putCount).toBe(1);
    expect(confirmCount).toBe(1);
    expect(findButtonByText(remounted, "重新送出")).toBeUndefined();
    act(() => remounted.unmount());

    // Case 2: Legacy stored snapshot (syncState: "submitted", attachment local, scanStatus: null) -> must also show "重新送出" and resume
    const legacySubmittedLocal = JSON.stringify({
      ...JSON.parse(capturedFirstReceiptLocalSnapshot!),
      syncState: "submitted",
    });
    storage.set("drts.driver.sos.activeCase", legacySubmittedLocal);
    let legacyRemounted!: ScreenTestRenderer;
    await act(async () => {
      legacyRemounted = createScreen(<Sos />);
    });
    await flush();
    expect(visibleScreenText(legacyRemounted)).toContain("SOS-R7D-1");
    const resendLegacy = findButtonByText(legacyRemounted, "重新送出");
    expect(resendLegacy).toBeDefined();
    await act(async () => {
      resendLegacy!.props.onPress();
    });
    await flush();
    expect(putCount).toBe(2);
    expect(confirmCount).toBe(2);
    act(() => legacyRemounted.unmount());

    // Case 3: Terminal (closed / false_alarm_dismissed) with local attachment must NOT show "重新送出"
    for (const terminalPatch of [
      { status: "closed", syncState: "submitted" },
      {
        status: "false_alarm_dismissed",
        syncState: "submitted",
        falseAlarm: {
          dismissed: true,
          dismissedAt: "2026-12-14T08:45:00.000Z",
          note: "test",
        },
      },
    ]) {
      storage.set(
        "drts.driver.sos.activeCase",
        JSON.stringify({
          ...JSON.parse(capturedFirstReceiptLocalSnapshot!),
          ...terminalPatch,
        }),
      );
      let terminalRenderer!: ScreenTestRenderer;
      await act(async () => {
        terminalRenderer = createScreen(<Sos />);
      });
      await flush();
      expect(findButtonByText(terminalRenderer, "重新送出")).toBeUndefined();
      act(() => terminalRenderer.unmount());
    }

    // Case 4: Logout / driver switch isolates
    storage.set("drts.driver.sos.activeCase", legacySubmittedLocal);
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("654321", "0988777666");
    });
    let nextDriverRenderer!: ScreenTestRenderer;
    await act(async () => {
      nextDriverRenderer = createScreen(<Sos />);
    });
    await flush();
    expect(visibleScreenText(nextDriverRenderer)).not.toContain("SOS-R7D-1");
    expect(findButtonByText(nextDriverRenderer, "重新送出")).toBeUndefined();
    act(() => nextDriverRenderer.unmount());
  });

  it("reuses receipt.sosEventId without re-POSTing main SOS on pre-upload retry or mixed scan+supplement (even if main POST returns 503), keeps unreceipted retry, and blocks supplements on closed/terminal SOS (R9-C)", async () => {
    // Part 1: Receipt + local primary attachment, 2nd main POST returns 503 -> "重新送出" succeeds with main=1, PUT=1, confirm=1
    {
      let capturedReceiptLocalSnapshot: string | null = null;
      let mainPostCount = 0;
      let putCount = 0;
      let confirmCount = 0;

      screenMocks.setItemImpl = async (key, value) => {
        storage.set(key, value);
        if (
          key === "drts.driver.sos.activeCase" &&
          !capturedReceiptLocalSnapshot
        ) {
          const parsed = JSON.parse(value) as {
            receipt?: { sosEventId?: string } | null;
            attachments?: Array<{ uploadState?: string }>;
          };
          if (
            parsed.receipt?.sosEventId &&
            parsed.attachments?.[0]?.uploadState === "local"
          ) {
            capturedReceiptLocalSnapshot = value;
          }
        }
      };

      screenMocks.pickImages.mockResolvedValue({
        canceled: false,
        assets: [
          {
            uri: "file:///tmp/sos-r9c-primary.jpg",
            fileName: "sos-r9c-primary.jpg",
            mimeType: "image/jpeg",
            fileSize: 1024,
          },
        ],
      });

      const uploadBlocker = deferred<void>();
      const uploadReached = deferred<void>();
      let blockUpload = true;

      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url === "file:///tmp/sos-r9c-primary.jpg") {
            if (blockUpload) {
              uploadReached.resolve();
              await uploadBlocker.promise;
            }
            return new Response(new Blob(["abc"], { type: "image/jpeg" }), {
              status: 200,
            });
          }
          if (
            url.includes("/api/driver/task-views") ||
            url.includes("/api/driver/tasks")
          ) {
            return new Response(JSON.stringify({ data: { items: [] } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.endsWith("/api/driver/sos-events")) {
            mainPostCount += 1;
            if (mainPostCount > 1) {
              return new Response(
                JSON.stringify({
                  error: {
                    code: "SERVICE_UNAVAILABLE",
                    message: "503 on unexpected main re-POST",
                  },
                }),
                {
                  status: 503,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              clientEventId?: string;
            };
            return new Response(
              JSON.stringify({
                data: {
                  event: {
                    sosEventId: "sos-r9c-1",
                    incidentId: "INC-sos-r9c-1",
                    eventNo: "SOS-R9C-1",
                    clientEventId: body.clientEventId ?? "cli-r9c",
                    driverId: "drv-first",
                    status: "submitted",
                    dutyAcknowledgement: {
                      acknowledgedAt: null,
                      acknowledgedByActorId: null,
                    },
                    createdAt: "2026-12-14T09:00:00.000Z",
                    updatedAt: "2026-12-14T09:00:00.000Z",
                  },
                  receipt: {
                    sosEventId: "sos-r9c-1",
                    incidentId: "INC-sos-r9c-1",
                    eventNo: "SOS-R9C-1",
                    clientEventId: body.clientEventId ?? "cli-r9c",
                    fleetReportConfirmedAt: "2026-12-14T09:00:00.000Z",
                    duplicate: false,
                    serverReceivedAt: "2026-12-14T09:00:00.000Z",
                  },
                },
              }),
              { status: 201, headers: { "content-type": "application/json" } },
            );
          }
          if (
            url.includes(
              "/api/driver/sos-events/sos-r9c-1/attachments/upload-intents",
            )
          ) {
            return new Response(
              JSON.stringify({
                data: {
                  objectKey: "sos/sos-r9c-1/primary.jpg",
                  uploadUrl: "https://upload.example.test/r9c-primary.jpg",
                  method: "PUT",
                  headers: {},
                },
              }),
              { status: 201, headers: { "content-type": "application/json" } },
            );
          }
          if (url === "https://upload.example.test/r9c-primary.jpg") {
            if ((init?.method ?? "GET").toUpperCase() === "PUT") {
              putCount += 1;
            }
            return new Response(null, { status: 200 });
          }
          if (
            url.includes("/api/driver/sos-events/sos-r9c-1/attachments/confirm")
          ) {
            confirmCount += 1;
            return new Response(
              JSON.stringify({
                data: {
                  attachment: {
                    attachmentId: "att-r9c-1",
                    sosEventId: "sos-r9c-1",
                    objectKey: "sos/sos-r9c-1/primary.jpg",
                    attachmentType: "photo",
                    originalFileName: "sos-r9c-primary.jpg",
                    mimeType: "image/jpeg",
                    fileSize: 1024,
                    scanStatus: "clean",
                    scanReason: null,
                    uploadedAt: "2026-12-14T09:00:02.000Z",
                    createdAt: "2026-12-14T09:00:02.000Z",
                    updatedAt: "2026-12-14T09:00:02.000Z",
                  },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/api/driver/sos-events/sos-r9c-1")) {
            return new Response(
              JSON.stringify({
                data: {
                  event: {
                    status: "submitted",
                    dutyAcknowledgement: {
                      acknowledgedByActorId: null,
                      acknowledgedAt: null,
                      channel: null,
                    },
                  },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ data: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );
      vi.stubGlobal("fetch", fetchMock);
      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Sos />);
      });
      await flush();

      await act(async () => {
        findButtonByText(renderer, "加入附件")!.props.onPress();
      });
      await flush();

      let longPressPromise!: Promise<void>;
      await act(async () => {
        longPressPromise = Promise.resolve(
          findLongPressSosButton(renderer).props.onLongPress(),
        );
      });
      await uploadReached.promise;
      await flush();
      expect(capturedReceiptLocalSnapshot).toBeTruthy();

      act(() => renderer.unmount());
      blockUpload = false;
      uploadBlocker.reject(new Error("interrupted pre-upload"));
      await act(async () => {
        await longPressPromise;
      });
      await flush();
      expect(mainPostCount).toBe(1);
      expect(putCount).toBe(0);
      expect(confirmCount).toBe(0);

      storage.set("drts.driver.sos.activeCase", capturedReceiptLocalSnapshot!);
      let remounted!: ScreenTestRenderer;
      await act(async () => {
        remounted = createScreen(<Sos />);
      });
      await flush();
      const resendBtn = findButtonByText(remounted, "重新送出");
      expect(resendBtn).toBeDefined();
      await act(async () => {
        resendBtn!.props.onPress();
      });
      await flush();
      expect(mainPostCount).toBe(1);
      expect(putCount).toBe(1);
      expect(confirmCount).toBe(1);
      expect(findButtonByText(remounted, "重新送出")).toBeUndefined();

      // Closed / terminal fixture must NOT expose supplement pick/queue or trigger upload/retry
      storage.set(
        "drts.driver.sos.activeCase",
        JSON.stringify({
          ...JSON.parse(capturedReceiptLocalSnapshot!),
          status: "closed",
          syncState: "submitted",
        }),
      );
      act(() => remounted.unmount());
      let closedRenderer!: ScreenTestRenderer;
      await act(async () => {
        closedRenderer = createScreen(<Sos />);
      });
      await flush();
      expect(findButtonByText(closedRenderer, "加入照片")).toBeUndefined();
      expect(findButtonByText(closedRenderer, "送出照片")).toBeUndefined();
      expect(findButtonByText(closedRenderer, "重新送出")).toBeUndefined();
      expect(visibleScreenText(closedRenderer)).not.toContain("正在上傳");
      expect(storage.get("drts.driver.sos.activeCase")).not.toContain(
        '"attachment_pending"',
      );
      expect(putCount).toBe(1);
      expect(confirmCount).toBe(1);
      act(() => closedRenderer.unmount());
    }

    // Part 2: Forward & reverse concurrent write orders with confirmed scanStatus=unavailable + supplement photo while main POST returns 503
    for (const orderMode of ["reverse", "forward"] as const) {
      await clearDriverProvisioning();
      storage.delete("drts.driver.sos.activeCase");
      storage.set(
        "drts.driver.session",
        JSON.stringify({
          driverId: "drv-first",
          deviceId: "dev-first",
          accessToken: "tok-first",
          refreshToken: "ref-first",
          expiresAt: "2027-01-01T00:00:00.000Z",
        }),
      );
      setDriverLocaleOwner("drv-first");
      const delayedDutyWrite = deferred<void>();
      const dutyWriteReached = deferred<void>();
      let pausedDutyOnce = false;
      let mainPostCount = 0;
      let putCount = 0;
      let confirmCount = 0;
      let retryScanCount = 0;
      let pickCount = 0;

      screenMocks.setItemImpl = async (key, value) => {
        if (
          orderMode === "reverse" &&
          key === "drts.driver.sos.activeCase" &&
          !pausedDutyOnce &&
          value.includes("ops-duty-r9c")
        ) {
          pausedDutyOnce = true;
          dutyWriteReached.resolve();
          await delayedDutyWrite.promise;
        }
        storage.set(key, value);
      };

      screenMocks.pickImages.mockImplementation(async () => {
        pickCount += 1;
        return {
          canceled: false,
          assets: [
            {
              uri:
                pickCount === 1
                  ? `file:///tmp/sos-r9c-init-${orderMode}.jpg`
                  : `file:///tmp/sos-r9c-supp-${orderMode}.jpg`,
              fileName:
                pickCount === 1
                  ? `sos-r9c-init-${orderMode}.jpg`
                  : `sos-r9c-supp-${orderMode}.jpg`,
              mimeType: "image/jpeg",
              fileSize: 1024,
            },
          ],
        };
      });

      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.startsWith("file:///tmp/sos-r9c-")) {
            return new Response(new Blob(["abc"], { type: "image/jpeg" }), {
              status: 200,
            });
          }
          if (url.includes("/api/auth/driver/device/register")) {
            return makeRegisterSessionResponse(
              `drv-next-r9c-${orderMode}`,
              `dev-next-r9c-${orderMode}`,
            );
          }
          if (
            url.includes("/api/driver/task-views") ||
            url.includes("/api/driver/tasks")
          ) {
            return new Response(JSON.stringify({ data: { items: [] } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.endsWith("/api/driver/sos-events")) {
            mainPostCount += 1;
            if (mainPostCount > 1) {
              return new Response(
                JSON.stringify({
                  error: {
                    code: "SERVICE_UNAVAILABLE",
                    message: "503 on unexpected main re-POST",
                  },
                }),
                {
                  status: 503,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              clientEventId?: string;
            };
            return new Response(
              JSON.stringify({
                data: {
                  event: {
                    sosEventId: `sos-r9c-${orderMode}`,
                    incidentId: `INC-sos-r9c-${orderMode}`,
                    eventNo: `SOS-R9C-${orderMode.toUpperCase()}`,
                    clientEventId: body.clientEventId ?? "cli-r9c-mix",
                    driverId: "drv-first",
                    status: "submitted",
                    dutyAcknowledgement: {
                      acknowledgedAt: null,
                      acknowledgedByActorId: null,
                    },
                    createdAt: "2026-12-14T09:10:00.000Z",
                    updatedAt: "2026-12-14T09:10:00.000Z",
                  },
                  receipt: {
                    sosEventId: `sos-r9c-${orderMode}`,
                    incidentId: `INC-sos-r9c-${orderMode}`,
                    eventNo: `SOS-R9C-${orderMode.toUpperCase()}`,
                    clientEventId: body.clientEventId ?? "cli-r9c-mix",
                    fleetReportConfirmedAt: "2026-12-14T09:10:00.000Z",
                    duplicate: false,
                    serverReceivedAt: "2026-12-14T09:10:00.000Z",
                  },
                },
              }),
              { status: 201, headers: { "content-type": "application/json" } },
            );
          }
          if (
            url.includes(
              `/api/driver/sos-events/sos-r9c-${orderMode}/attachments/upload-intents`,
            )
          ) {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              originalFileName?: string;
            };
            const isSupp = body.originalFileName?.includes("supp");
            return new Response(
              JSON.stringify({
                data: {
                  objectKey: isSupp
                    ? `sos/sos-r9c-${orderMode}/supp.jpg`
                    : `sos/sos-r9c-${orderMode}/init.jpg`,
                  uploadUrl: isSupp
                    ? `https://upload.example.test/r9c-supp-${orderMode}.jpg`
                    : `https://upload.example.test/r9c-init-${orderMode}.jpg`,
                  method: "PUT",
                  headers: {},
                },
              }),
              { status: 201, headers: { "content-type": "application/json" } },
            );
          }
          if (
            url === `https://upload.example.test/r9c-init-${orderMode}.jpg` ||
            url === `https://upload.example.test/r9c-supp-${orderMode}.jpg`
          ) {
            if (orderMode === "reverse" && url.includes("r9c-init")) {
              await dutyWriteReached.promise;
            }
            if ((init?.method ?? "GET").toUpperCase() === "PUT") {
              putCount += 1;
            }
            return new Response(null, { status: 200 });
          }
          if (
            url.includes(
              `/api/driver/sos-events/sos-r9c-${orderMode}/attachments/confirm`,
            )
          ) {
            confirmCount += 1;
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              objectKey?: string;
              originalFileName?: string;
            };
            const isSupp = body.objectKey?.includes("supp");
            return new Response(
              JSON.stringify({
                data: {
                  attachment: {
                    attachmentId: isSupp
                      ? `att-r9c-supp-${orderMode}`
                      : `att-r9c-init-${orderMode}`,
                    sosEventId: `sos-r9c-${orderMode}`,
                    objectKey:
                      body.objectKey ?? `sos/sos-r9c-${orderMode}/init.jpg`,
                    attachmentType: "photo",
                    originalFileName:
                      body.originalFileName ?? `sos-r9c-init-${orderMode}.jpg`,
                    mimeType: "image/jpeg",
                    fileSize: 1024,
                    scanStatus: isSupp ? "clean" : "unavailable",
                    scanReason: isSupp ? null : "scanner_unavailable",
                    uploadedAt: "2026-12-14T09:10:02.000Z",
                    createdAt: "2026-12-14T09:10:02.000Z",
                    updatedAt: "2026-12-14T09:10:02.000Z",
                  },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (
            url.includes(
              `/api/driver/sos-events/sos-r9c-${orderMode}/attachments/att-r9c-init-${orderMode}/retry-scan`,
            )
          ) {
            retryScanCount += 1;
            return new Response(
              JSON.stringify({
                data: {
                  attachmentId: `att-r9c-init-${orderMode}`,
                  sosEventId: `sos-r9c-${orderMode}`,
                  attachmentType: "photo",
                  objectKey: `sos/sos-r9c-${orderMode}/init.jpg`,
                  originalFileName: `sos-r9c-init-${orderMode}.jpg`,
                  contentType: "image/jpeg",
                  fileSize: 1024,
                  checksumSha256: "abc",
                  scanStatus: "clean",
                  scannerProvider: "clamav",
                  scanReason: null,
                  scanAttemptCount: 2,
                  lastScanAttemptAt: "2026-12-14T09:11:00.000Z",
                  uploadedAt: "2026-12-14T09:10:02.000Z",
                  scannedAt: "2026-12-14T09:11:00.000Z",
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes(`/api/driver/sos-events/sos-r9c-${orderMode}`)) {
            return new Response(
              JSON.stringify({
                data: {
                  event: {
                    status: "acknowledged",
                    dutyAcknowledgement: {
                      acknowledgedByActorId: `ops-duty-r9c-${orderMode}`,
                      acknowledgedAt: "2026-12-14T09:10:01.000Z",
                      channel: "console",
                    },
                  },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ data: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );
      vi.stubGlobal("fetch", fetchMock);
      await initializeDriverIdentity();
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Sos />);
      });
      await flush();

      await act(async () => {
        findButtonByText(renderer, "加入附件")!.props.onPress();
      });
      await flush();

      let longPressPromise!: Promise<void>;
      await act(async () => {
        longPressPromise = Promise.resolve(
          findLongPressSosButton(renderer).props.onLongPress(),
        );
      });
      if (orderMode === "reverse") {
        for (let i = 0; i < 40; i++) {
          await flush();
          if (pausedDutyOnce) break;
        }
        await dutyWriteReached.promise;
        for (let i = 0; i < 40; i++) {
          await flush();
          const raw = storage.get("drts.driver.sos.activeCase");
          if (raw && raw.includes(`att-r9c-init-${orderMode}`)) break;
        }
        delayedDutyWrite.resolve();
      }
      await act(async () => {
        await longPressPromise;
      });
      await flush();
      expect(mainPostCount).toBe(1);
      expect(putCount).toBe(1);
      expect(confirmCount).toBe(1);

      // Remount, add supplement photo & submit -> reuses receipt.sosEventId, rescans old file only, uploads new supplement
      act(() => renderer.unmount());
      let remounted!: ScreenTestRenderer;
      await act(async () => {
        remounted = createScreen(<Sos />);
      });
      await flush();

      await act(async () => {
        findButtonByText(remounted, "加入照片")!.props.onPress();
      });
      await flush();
      await act(async () => {
        findButtonByText(remounted, "送出照片")!.props.onPress();
      });
      await flush();

      expect(mainPostCount).toBe(1);
      expect(retryScanCount).toBe(1);
      expect(putCount).toBe(2);
      expect(confirmCount).toBe(2);
      expect(findButtonByText(remounted, "重新送出")).toBeUndefined();
      const persistedAfterSupp = JSON.parse(
        storage.get("drts.driver.sos.activeCase")!,
      ) as {
        syncState: string;
        attachments: Array<{ scanStatus: string | null }>;
        supplements: Array<{
          state: string;
          attachments: Array<{
            uploadState: string;
            scanStatus: string | null;
          }>;
        }>;
      };
      expect(persistedAfterSupp.syncState).toBe("complete");
      expect(persistedAfterSupp.attachments[0]?.scanStatus).toBe("clean");
      expect(persistedAfterSupp.supplements[0]?.state).toBe("complete");
      expect(persistedAfterSupp.supplements[0]?.attachments[0]).toMatchObject({
        uploadState: "confirmed",
        scanStatus: "clean",
      });
      act(() => remounted.unmount());

      // Logout / driver switch isolates
      await act(async () => {
        await clearDriverProvisioning();
        await registerDriverDevice("654321", "0988777666");
      });
      let nextDriverRenderer!: ScreenTestRenderer;
      await act(async () => {
        nextDriverRenderer = createScreen(<Sos />);
      });
      await flush();
      expect(visibleScreenText(nextDriverRenderer)).not.toContain(
        `SOS-R9C-${orderMode.toUpperCase()}`,
      );
      act(() => nextDriverRenderer.unmount());
    }

    // Part 3: Unreceipted offline/failed SOS (receipt: null) still posts main POST /api/driver/sos-events on retry
    {
      await clearDriverProvisioning();
      storage.delete("drts.driver.sos.activeCase");
      storage.set(
        "drts.driver.session",
        JSON.stringify({
          driverId: "drv-first",
          deviceId: "dev-first",
          accessToken: "tok-first",
          refreshToken: "ref-first",
          expiresAt: "2027-01-01T00:00:00.000Z",
        }),
      );
      setDriverLocaleOwner("drv-first");
      let unreceiptedMainPosts = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (
          url.includes("/api/driver/task-views") ||
          url.includes("/api/driver/tasks")
        ) {
          return new Response(JSON.stringify({ data: { items: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/driver/sos-events")) {
          unreceiptedMainPosts += 1;
          return new Response(
            JSON.stringify({
              data: {
                event: {
                  sosEventId: "sos-r9c-unrec",
                  incidentId: "INC-sos-r9c-unrec",
                  eventNo: "SOS-R9C-UNREC",
                  clientEventId: "cli-r9c-unrec",
                  driverId: "drv-first",
                  status: "submitted",
                  dutyAcknowledgement: {
                    acknowledgedAt: null,
                    acknowledgedByActorId: null,
                  },
                  createdAt: "2026-12-14T09:20:00.000Z",
                  updatedAt: "2026-12-14T09:20:00.000Z",
                },
                receipt: {
                  sosEventId: "sos-r9c-unrec",
                  incidentId: "INC-sos-r9c-unrec",
                  eventNo: "SOS-R9C-UNREC",
                  clientEventId: "cli-r9c-unrec",
                  fleetReportConfirmedAt: "2026-12-14T09:20:00.000Z",
                  duplicate: false,
                  serverReceivedAt: "2026-12-14T09:20:00.000Z",
                },
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      await initializeDriverIdentity();
      storage.set(
        "drts.driver.sos.activeCase",
        JSON.stringify({
          clientEventId: "cli-r9c-unrec",
          incidentId: null,
          eventNo: null,
          eventType: "security_incident",
          situation: "passenger_conflict",
          severity: "major",
          description: "Unreceipted SOS",
          driverId: "drv-first",
          ownerDriverId: "drv-first",
          vehicleId: null,
          plateNo: null,
          attachments: [],
          originalTriggeredAt: new Date().toISOString(),
          offlineAtTrigger: true,
          location: null,
          orderId: null,
          taskId: null,
          syncState: "pending",
          attemptCount: 1,
          nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
          lastError: null,
          receipt: null,
          supplements: [],
          dialRecords: [],
          falseAlarm: { dismissed: false, dismissedAt: null, note: null },
          dutyAcknowledgement: {
            acknowledgedAt: null,
            acknowledgedByActorId: null,
          },
          status: null,
          timeline: [],
        }),
      );
      let unrecRenderer!: ScreenTestRenderer;
      await act(async () => {
        unrecRenderer = createScreen(<Sos />);
      });
      await flush();
      expect(unreceiptedMainPosts).toBe(1);
      expect(visibleScreenText(unrecRenderer)).toContain("SOS-R9C-UNREC");
      act(() => unrecRenderer.unmount());
    }
  });

  it("blocks delayed Earnings summary & error from leaking across driver switch and same-driver re-login (R5-D)", async () => {
    const delayedSummaryA = deferred<Response>();
    const delayedSummaryB = deferred<Response>();
    let activeMode: "first" | "next" | "relogin" = "first";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/auth/driver/device/register")) {
        const nextId = activeMode === "next" ? "drv-next" : "drv-first";
        return makeRegisterSessionResponse(nextId, `dev-${nextId}`);
      }
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({
            data: { key: "driver-app.earnings", enabled: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-earnings/by-platform")) {
        return new Response(
          JSON.stringify({
            data: {
              items:
                activeMode === "first"
                  ? [
                      {
                        platformCode: "drts",
                        tripCount: 1,
                        grossEarning: {
                          currency: "TWD",
                          amountMinor: 98765400,
                        },
                        serviceFee: { currency: "TWD", amountMinor: 0 },
                        subsidy: { currency: "TWD", amountMinor: 0 },
                        netAmount: { currency: "TWD", amountMinor: 98765400 },
                      },
                    ]
                  : activeMode === "next"
                    ? [
                        {
                          platformCode: "drts",
                          tripCount: 1,
                          grossEarning: { currency: "TWD", amountMinor: 12000 },
                          serviceFee: { currency: "TWD", amountMinor: 0 },
                          subsidy: { currency: "TWD", amountMinor: 0 },
                          netAmount: { currency: "TWD", amountMinor: 12000 },
                        },
                      ]
                    : [
                        {
                          platformCode: "drts",
                          tripCount: 2,
                          grossEarning: { currency: "TWD", amountMinor: 50000 },
                          serviceFee: { currency: "TWD", amountMinor: 0 },
                          subsidy: { currency: "TWD", amountMinor: 0 },
                          netAmount: { currency: "TWD", amountMinor: 50000 },
                        },
                      ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-earnings/summary")) {
        if (activeMode === "first") {
          return delayedSummaryA.promise;
        }
        if (activeMode === "next") {
          return delayedSummaryB.promise;
        }
        return new Response(
          JSON.stringify({
            data: {
              totalGross: { currency: "TWD", amountMinor: 50000 },
              totalFee: { currency: "TWD", amountMinor: 0 },
              totalSubsidy: { currency: "TWD", amountMinor: 0 },
              totalNet: { currency: "TWD", amountMinor: 50000 },
              tripCount: 2,
              refresh: {
                generatedAt: "2026-12-14T09:11:22.000Z",
                staleAfterMs: 15_000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/statements")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Earnings />);
    });
    await flush();

    // Switch driver while A's summary is delayed (120 TWD for drv-next)
    const delayedErrB = deferred<Response>();
    activeMode = "next";
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("654321", "0988777666");
    });
    await flush();

    // Release A's delayed summary containing 987,654 and 02:34:56 before B settles
    delayedSummaryA.resolve(
      new Response(
        JSON.stringify({
          data: {
            totalGross: { currency: "TWD", amountMinor: 98765400 },
            totalFee: { currency: "TWD", amountMinor: 0 },
            totalSubsidy: { currency: "TWD", amountMinor: 0 },
            totalNet: { currency: "TWD", amountMinor: 98765400 },
            tripCount: 9,
            refresh: {
              generatedAt: "2026-12-14T02:34:56.000Z",
              staleAfterMs: 15_000,
              dataFreshness: "fresh",
              source: "live",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await flush();

    // Also trigger a delayed failure from drv-next (refresh while B is next, then swap to same-driver relogin of drv-first)
    delayedSummaryB.resolve(
      new Response(
        JSON.stringify({
          data: {
            totalGross: { currency: "TWD", amountMinor: 12000 },
            totalFee: { currency: "TWD", amountMinor: 0 },
            totalSubsidy: { currency: "TWD", amountMinor: 0 },
            totalNet: { currency: "TWD", amountMinor: 12000 },
            tripCount: 1,
            refresh: {
              generatedAt: "2026-12-14T01:02:03.000Z",
              staleAfterMs: 15_000,
              dataFreshness: "fresh",
              source: "live",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await flush();
    const textNext = visibleScreenText(renderer);
    expect(textNext).toContain("120");
    expect(textNext).not.toContain("987,654");
    expect(textNext).not.toContain("02:34:56");

    // Trigger refresh in period "week" on drv-next so summary rejects LATER after relogin to drv-first
    fetchMock.mockImplementationOnce(async () => delayedErrB.promise);
    const weekTab = findButtonByText(renderer, "本週");
    if (weekTab) {
      await act(async () => {
        weekTab.props.onPress();
      });
      await flush();
    }

    // Re-login as original drv-first -> fresh session epoch isolates stale B failure
    activeMode = "relogin";
    await act(async () => {
      await clearDriverProvisioning();
      await registerDriverDevice("123456", "0912345678");
    });
    await flush();

    delayedErrB.reject(new TypeError("Stale B summary failure"));
    await flush();

    const reloginText = visibleScreenText(renderer);
    expect(reloginText).toContain("500");
    expect(reloginText).not.toContain("987,654");
    expect(reloginText).not.toContain("Stale B summary failure");

    act(() => renderer.unmount());
  });

  it("locks Trip & Jobs on RN-web offline events, Trip presence failures, and top-level cache/stale task-views (R5-E & R5-G client)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T04:10:00.000Z"));
    let onlineFlag = true;
    const listeners = new Map<string, Set<() => void>>();
    vi.stubGlobal("navigator", {
      get onLine() {
        return onlineFlag;
      },
    });
    vi.stubGlobal("window", {
      addEventListener: (event: string, handler: () => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(handler);
        listeners.set(event, set);
      },
      removeEventListener: (event: string, handler: () => void) => {
        listeners.get(event)?.delete(handler);
      },
      dispatchEvent: (event: { type: string }) => {
        for (const handler of listeners.get(event.type) ?? []) {
          handler();
        }
        return true;
      },
    });

    let topLevelStale = false;
    let failPresence = false;
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        if (failPresence) {
          throw new TypeError("Network request failed");
        }
        return new Response(
          JSON.stringify({
            data: {
              presences: [
                {
                  driverId: "drv-first",
                  platformCode: "forwarder_sandbox",
                  status: "online",
                  updatedAt: nowIso,
                },
              ],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        const item = makeForwardedBroadcastView("FWD-rej-001", {
          refresh: {
            generatedAt: nowIso,
            staleAfterMs: 5000,
            dataFreshness: "fresh",
            source: "live",
          },
        });
        return new Response(
          JSON.stringify({
            data: url.includes("/api/driver/task-views/FWD-rej-001")
              ? item
              : {
                  items: [item],
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 5000,
                    dataFreshness: topLevelStale ? "stale" : "fresh",
                    source: topLevelStale ? "cache" : "live",
                  },
                  opsInstructions: [],
                  matchingSuppressions: [],
                },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-rej-001/")) {
        postCalls.push(url);
        return new Response(
          JSON.stringify({
            data: {
              action: url.endsWith("/accept") ? "accept" : "reject",
              outcome: url.endsWith("/accept") ? "accept_pending" : "rejected",
              driverMessage: "已送出。",
              taskView: makeForwardedBroadcastView("FWD-rej-001", {
                localStatus: url.endsWith("/accept")
                  ? "accept_pending"
                  : "rejected",
                driverActionState: "awaiting_platform",
                allowedActions: [],
                availableActions: [],
              }),
              actionReceipt: {
                actionId: "act-r5e-1",
                auditId: "aud-r5e-1",
                resourceType: "forwarded_order",
                resourceId: "FWD-rej-001",
                status: "accepted",
                message: "已受理。",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    const flushFake = async () => {
      await act(async () => {
        for (let index = 0; index < 15; index++) await Promise.resolve();
      });
    };

    // 1) Trip: +1s navigator.onLine = false + offline event -> 0 POSTs even within 5s window
    screenMocks.params = { taskId: "FWD-rej-001" };
    let tripRenderer!: ScreenTestRenderer;
    await act(async () => {
      tripRenderer = createScreen(<Trip />);
    });
    await flushFake();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      onlineFlag = false;
      (
        globalThis as unknown as {
          window: { dispatchEvent: (e: { type: string }) => void };
        }
      ).window.dispatchEvent({ type: "offline" });
    });
    await flushFake();

    const offlineTripAccept = findButtonByText(tripRenderer, "接受平台訂單", {
      includeDisabled: true,
    });
    expect(offlineTripAccept?.props.disabled).toBe(true);
    await act(async () => {
      offlineTripAccept?.props.onPress?.();
    });
    await flushFake();
    expect(postCalls).toEqual([]);
    act(() => tripRenderer.unmount());

    // 2) Jobs: +1s navigator.onLine = false + offline event -> 0 POSTs
    onlineFlag = true;
    screenMocks.params = {};
    let jobsRenderer!: ScreenTestRenderer;
    await act(async () => {
      jobsRenderer = createScreen(<Jobs />);
    });
    await flushFake();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      onlineFlag = false;
      (
        globalThis as unknown as {
          window: { dispatchEvent: (e: { type: string }) => void };
        }
      ).window.dispatchEvent({ type: "offline" });
    });
    await flushFake();

    const offlineJobsAccept = findButtonByText(jobsRenderer, "接受平台訂單", {
      includeDisabled: true,
    });
    expect(offlineJobsAccept).toBeUndefined();
    expect(postCalls).toEqual([]);

    // Dispatching "online" without a live reload must STILL keep actions locked
    onlineFlag = true;
    await act(async () => {
      (
        globalThis as unknown as {
          window: { dispatchEvent: (e: { type: string }) => void };
        }
      ).window.dispatchEvent({ type: "online" });
    });
    await flushFake();
    const lockedAfterOnlineEvent = findButtonByText(
      jobsRenderer,
      "接受平台訂單",
      {
        includeDisabled: true,
      },
    );
    expect(lockedAfterOnlineEvent).toBeUndefined();

    // Online reload control on Jobs restores accepting -> 1 POST
    await act(async () => {
      findButtonByText(jobsRenderer, "同步")!.props.onPress();
    });
    await flushFake();
    const onlineJobsAccept = findButtonByText(jobsRenderer, "接受平台訂單");
    expect(onlineJobsAccept?.props.disabled).toBe(false);
    await act(async () => {
      onlineJobsAccept!.props.onPress();
    });
    await flushFake();
    expect(postCalls).toHaveLength(1);
    postCalls.length = 0;
    act(() => jobsRenderer.unmount());

    // 3) Trip: top-level task-views cache/stale with fresh/live item -> locked, 0 POSTs
    onlineFlag = true;
    topLevelStale = true;
    screenMocks.params = { taskId: "FWD-rej-001" };
    let staleTopRenderer!: ScreenTestRenderer;
    await act(async () => {
      staleTopRenderer = createScreen(<Trip />);
    });
    await flushFake();
    const staleTopAccept = findButtonByText(staleTopRenderer, "接受平台訂單", {
      includeDisabled: true,
    });
    expect(staleTopAccept?.props.disabled).toBe(true);
    await act(async () => {
      staleTopAccept?.props.onPress?.();
    });
    await flushFake();
    expect(postCalls).toEqual([]);
    act(() => staleTopRenderer.unmount());

    // 4) Trip: presence read throws TypeError -> locked, 0 POSTs
    topLevelStale = false;
    failPresence = true;
    let presenceFailRenderer!: ScreenTestRenderer;
    await act(async () => {
      presenceFailRenderer = createScreen(<Trip />);
    });
    await flushFake();
    const presenceFailAccept = findButtonByText(
      presenceFailRenderer,
      "接受平台訂單",
      { includeDisabled: true },
    );
    expect(presenceFailAccept?.props.disabled).toBe(true);
    await act(async () => {
      presenceFailAccept?.props.onPress?.();
    });
    await flushFake();
    expect(postCalls).toEqual([]);
    act(() => presenceFailRenderer.unmount());

    // 5) R5-G Client: two synchronous onPress() triggers inside one act() -> 1 POST
    failPresence = false;
    let doubleTapRenderer!: ScreenTestRenderer;
    await act(async () => {
      doubleTapRenderer = createScreen(<Trip />);
    });
    await flushFake();
    const liveAccept = findButtonByText(doubleTapRenderer, "接受平台訂單");
    expect(liveAccept?.props.disabled).toBe(false);
    await act(async () => {
      liveAccept!.props.onPress();
      liveAccept!.props.onPress();
    });
    await flushFake();
    expect(postCalls).toHaveLength(1);
    act(() => doubleTapRenderer.unmount());
  });

  it("invalidates pre-offline /task-views reads after offline->online reconnect without reload, and enforces Trip earliest top-level staleAfterMs across accept, reject, and swipe (R6-E)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T04:10:00.000Z"));
    let onlineFlag = true;
    const listeners = new Map<string, Set<() => void>>();
    vi.stubGlobal("navigator", {
      get onLine() {
        return onlineFlag;
      },
    });
    vi.stubGlobal("window", {
      addEventListener: (event: string, handler: () => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(handler);
        listeners.set(event, set);
      },
      removeEventListener: (event: string, handler: () => void) => {
        listeners.get(event)?.delete(handler);
      },
      dispatchEvent: (event: { type: string }) => {
        for (const handler of listeners.get(event.type) ?? []) {
          handler();
        }
        return true;
      },
    });

    const postCalls: string[] = [];
    let pauseFirstTaskViews = false;
    let taskViewsGate: ReturnType<typeof deferred<void>> | null = null;
    let taskViewsStarted: ReturnType<typeof deferred<void>> | null = null;
    let topLevelStaleAfterMs = 5000;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const nowIso = new Date().toISOString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        return new Response(
          JSON.stringify({
            data: {
              presences: [
                {
                  driverId: "drv-first",
                  platformCode: "forwarder_sandbox",
                  status: "online",
                  updatedAt: nowIso,
                },
              ],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 5000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        if (pauseFirstTaskViews) {
          pauseFirstTaskViews = false;
          taskViewsStarted?.resolve();
          await taskViewsGate?.promise;
        }
        const item = makeForwardedBroadcastView("FWD-rej-001", {
          refresh: {
            generatedAt: nowIso,
            staleAfterMs: 5000,
            dataFreshness: "fresh",
            source: "live",
          },
        });
        return new Response(
          JSON.stringify({
            data: url.includes("/api/driver/task-views/FWD-rej-001")
              ? item
              : {
                  items: [item],
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: topLevelStaleAfterMs,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                  opsInstructions: [],
                  matchingSuppressions: [],
                },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/FWD-rej-001/")) {
        postCalls.push(url);
        return new Response(
          JSON.stringify({
            data: {
              action: url.endsWith("/accept") ? "accept" : "reject",
              outcome: url.endsWith("/accept") ? "accept_pending" : "rejected",
              driverMessage: "已送出。",
              taskView: makeForwardedBroadcastView("FWD-rej-001", {
                localStatus: url.endsWith("/accept")
                  ? "accept_pending"
                  : "rejected",
                driverActionState: "awaiting_platform",
                allowedActions: [],
                availableActions: [],
              }),
              actionReceipt: {
                actionId: "act-r6e-1",
                auditId: "aud-r6e-1",
                resourceType: "forwarded_order",
                resourceId: "FWD-rej-001",
                status: "accepted",
                message: "已受理。",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    const flushFake = async () => {
      await act(async () => {
        for (let index = 0; index < 15; index++) await Promise.resolve();
      });
    };
    const dispatchWin = (type: "offline" | "online") => {
      (
        globalThis as unknown as {
          window: { dispatchEvent: (e: { type: string }) => void };
        }
      ).window.dispatchEvent({ type });
    };

    // 1) Trip: pause /task-views after nowIso captured -> offline -> +1s -> online -> resolve original 5s fresh/live
    pauseFirstTaskViews = true;
    taskViewsStarted = deferred<void>();
    taskViewsGate = deferred<void>();
    screenMocks.params = { taskId: "FWD-rej-001" };
    let tripRenderer!: ScreenTestRenderer;
    await act(async () => {
      tripRenderer = createScreen(<Trip />);
    });
    await taskViewsStarted.promise;

    await act(async () => {
      onlineFlag = false;
      dispatchWin("offline");
      await vi.advanceTimersByTimeAsync(1000);
      onlineFlag = true;
      dispatchWin("online");
    });
    taskViewsGate.resolve();
    await flushFake();

    const tripAcceptPreOffline = findButtonByText(
      tripRenderer,
      "接受平台訂單",
      {
        includeDisabled: true,
      },
    );
    const tripRejectPreOffline = findButtonByText(
      tripRenderer,
      "婉拒平台訂單",
      {
        includeDisabled: true,
      },
    );
    expect(tripAcceptPreOffline?.props.disabled).toBe(true);
    expect(tripRejectPreOffline?.props.disabled).toBe(true);
    await act(async () => {
      tripAcceptPreOffline?.props.onPress?.();
      tripRejectPreOffline?.props.onPress?.();
    });
    await flushFake();
    expect(postCalls).toEqual([]);

    // Online reload unlocks Trip
    await act(async () => {
      findButtonByText(tripRenderer, "重新整理")!.props.onPress();
    });
    await flushFake();
    expect(findButtonByText(tripRenderer, "接受平台訂單")?.props.disabled).toBe(
      false,
    );
    act(() => tripRenderer.unmount());

    // 2) Jobs: pause /task-views after nowIso captured -> offline -> +1s -> online -> resolve original 5s fresh/live
    pauseFirstTaskViews = true;
    taskViewsStarted = deferred<void>();
    taskViewsGate = deferred<void>();
    screenMocks.params = {};
    let jobsRenderer!: ScreenTestRenderer;
    await act(async () => {
      jobsRenderer = createScreen(<Jobs />);
    });
    await taskViewsStarted.promise;

    await act(async () => {
      onlineFlag = false;
      dispatchWin("offline");
      await vi.advanceTimersByTimeAsync(1000);
      onlineFlag = true;
      dispatchWin("online");
    });
    taskViewsGate.resolve();
    await flushFake();

    expect(
      findButtonByText(jobsRenderer, "接受平台訂單", { includeDisabled: true }),
    ).toBeUndefined();
    // Switch to Variant B and verify swipe is also locked
    await act(async () => {
      findButtonByText(jobsRenderer, "清單檢視")!.props.onPress();
    });
    await flushFake();
    const lockedSwipeTargets = jobsRenderer.root.findAll(
      (node: { props: Record<string, unknown> }) =>
        typeof node.props.onPanResponderRelease === "function",
    );
    expect(lockedSwipeTargets).toHaveLength(0);
    expect(postCalls).toEqual([]);

    // Online reload unlocks Jobs
    await act(async () => {
      findButtonByText(jobsRenderer, "同步")!.props.onPress();
    });
    await flushFake();
    const unlockedSwipe = jobsRenderer.root.findAll(
      (node: { props: Record<string, unknown> }) =>
        typeof node.props.onPanResponderRelease === "function",
    );
    expect(unlockedSwipe.length).toBeGreaterThan(0);
    act(() => jobsRenderer.unmount());

    // 3) Trip: top-level staleAfterMs=500 while item staleAfterMs=5000 -> +1s locks accept & reject (0 POSTs)
    topLevelStaleAfterMs = 500;
    screenMocks.params = { taskId: "FWD-rej-001" };
    let earliestTripRenderer!: ScreenTestRenderer;
    await act(async () => {
      earliestTripRenderer = createScreen(<Trip />);
    });
    await flushFake();
    expect(
      findButtonByText(earliestTripRenderer, "接受平台訂單")?.props.disabled,
    ).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flushFake();

    const expiredAccept = findButtonByText(
      earliestTripRenderer,
      "接受平台訂單",
      {
        includeDisabled: true,
      },
    );
    const expiredReject = findButtonByText(
      earliestTripRenderer,
      "婉拒平台訂單",
      {
        includeDisabled: true,
      },
    );
    expect(expiredAccept?.props.disabled).toBe(true);
    expect(expiredReject?.props.disabled).toBe(true);
    expect(visibleScreenText(earliestTripRenderer)).toContain("已過期");
    await act(async () => {
      expiredAccept?.props.onPress?.();
      expiredReject?.props.onPress?.();
    });
    await flushFake();
    expect(postCalls).toEqual([]);
    act(() => earliestTripRenderer.unmount());
  });

  it("keeps completion draft, routes both bottom & proof_required instruction complete through confirmation Modal, and displays receipt on pending completion replay (R5-F & R6-F)", async () => {
    let completePhase: "pending" | "done" = "pending";
    const completePosts: string[] = [];
    const nowIso = new Date().toISOString();
    const taskRecord = {
      taskId: "task-r5f-1",
      orderId: "ord-r5f-1",
      dispatchJobId: "job-r5f-1",
      assignmentId: "asn-r5f-1",
      driverId: "drv-first",
      vehicleId: "veh-1",
      sourcePlatform: null,
      routeProvided: false,
      waypoints: [],
      status: "on_trip" as "on_trip" | "proof_pending" | "completed",
      acceptedAt: nowIso,
      departedAt: nowIso,
      arrivedPickupAt: nowIso,
      startedAt: nowIso,
      completedAt: null as string | null,
      actualDistanceKm: null as number | null,
      actualDurationSec: null as number | null,
      fare: null,
      proof: null,
      updatedAt: nowIso,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r5f-1/order")) {
        return new Response(
          JSON.stringify({
            data: {
              orderId: "ord-r5f-1",
              serviceBucket: "business_dispatch",
              pickup: { address: "A" },
              dropoff: { address: "B" },
              proofRequirements: {
                minPhotoCount: 0,
                signoffRequired: true,
                expenseProofRequired: false,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r5f-1/complete")) {
        completePosts.push(url);
        if (completePhase === "pending") {
          taskRecord.status = "proof_pending";
          return new Response(
            JSON.stringify({
              data: {
                ...taskRecord,
                status: "proof_pending",
                actionReceipt: {
                  actionId: "req-proof-001",
                  auditId: "aud-proof-pend",
                  resourceType: "driver_task",
                  resourceId: "task-r5f-1",
                  status: "accepted",
                  message: "Task task-r5f-1 awaiting completion proof.",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        taskRecord.status = "completed";
        taskRecord.completedAt = nowIso;
        return new Response(
          JSON.stringify({
            data: {
              ...taskRecord,
              status: "completed",
              actionReceipt: {
                actionId: "req-proof-002",
                auditId: "aud-proof-done",
                resourceType: "driver_task",
                resourceId: "task-r5f-1",
                status: "completed",
                message: "Task task-r5f-1 completed.",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r5f-1")) {
        return new Response(JSON.stringify({ data: { ...taskRecord } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/tasks")) {
        const opsInstructions: DriverOpsInstruction[] =
          taskRecord.status === "proof_pending"
            ? [
                {
                  instructionId: `inst:task:${taskRecord.taskId}:proof_required`,
                  kind: "proof_required",
                  severity: "warning",
                  title: "Completion proof required",
                  message:
                    "Upload the required completion proof before finalizing this trip.",
                  driverId: "drv-first",
                  platformCode: taskRecord.sourcePlatform,
                  taskId: taskRecord.taskId,
                  orderId: taskRecord.orderId,
                  effectiveAt:
                    taskRecord.startedAt ?? taskRecord.acceptedAt ?? nowIso,
                  availableActions: [
                    {
                      action: "complete",
                      enabled: true,
                      riskLevel: "medium",
                    },
                  ],
                },
              ]
            : [];
        return new Response(
          JSON.stringify({
            data: {
              items: [{ ...taskRecord }],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions,
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        return new Response(
          JSON.stringify({
            data: {
              presences: [],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    vi.mocked(syncDriverLocationHeartbeat).mockResolvedValue({
      status: "active",
      message: null,
      latestUpdate: null,
    } as never);
    screenMocks.params = { taskId: "task-r5f-1" };
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    await flush();

    // Enter a signoff draft note (autoCapitalize="characters") before submitting completion
    const signoffInput = renderer.root
      .findAllByType("TextInput")
      .find((node) => node.props.autoCapitalize === "characters");
    expect(signoffInput).toBeDefined();
    await act(async () => {
      signoffInput!.props.onChangeText("DRAFT-SIG-KEEP");
    });

    // 1) Bottom complete button opens Modal -> Cancel sends 0 POSTs -> Confirm sends 1st POST (proof_pending)
    const completeBtn = findButtonByText(renderer, "完成行程");
    expect(completeBtn).toBeDefined();
    await act(async () => {
      completeBtn!.props.onPress();
    });
    await flush();
    expect(renderer.root.findAllByType("Modal")).toHaveLength(1);
    expect(completePosts).toHaveLength(0);

    await act(async () => {
      findButtonByText(renderer, "取消")!.props.onPress();
    });
    await flush();
    expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
    expect(completePosts).toHaveLength(0);

    await act(async () => {
      findButtonByText(renderer, "完成行程")!.props.onPress();
    });
    await flush();
    await act(async () => {
      findButtonByText(renderer, "確認完成")!.props.onPress();
    });
    await flush();

    expect(completePosts).toHaveLength(1);
    expect(screenMocks.alerts).toHaveBeenCalledWith(
      "尚未完成行程",
      "Task task-r5f-1 awaiting completion proof.",
    );
    expect(screenMocks.alerts).not.toHaveBeenCalledWith(
      "成功",
      expect.anything(),
    );
    expect(visibleScreenText(renderer)).toContain("aud-proof-pend");
    expect(
      renderer.root
        .findAllByType("TextInput")
        .find((node) => node.props.autoCapitalize === "characters")?.props
        .value,
    ).toBe("DRAFT-SIG-KEEP");

    // 2) proof_required instruction's `complete` button MUST open the same Modal (0 extra POSTs before confirm)
    completePhase = "done";
    const instructionCompleteButtons = renderer.root.findAll(
      (node) =>
        node.type === "Pressable" &&
        typeof node.props.onPress === "function" &&
        collectNodeText(node).trim() === "complete",
    );
    expect(instructionCompleteButtons.length).toBeGreaterThan(0);
    await act(async () => {
      instructionCompleteButtons[0]!.props.onPress();
    });
    await flush();
    expect(renderer.root.findAllByType("Modal")).toHaveLength(1);
    expect(completePosts).toHaveLength(1);

    // Cancel keeps 1 POST
    await act(async () => {
      findButtonByText(renderer, "取消")!.props.onPress();
    });
    await flush();
    expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
    expect(completePosts).toHaveLength(1);

    // Confirm instruction complete -> 2nd POST completes and clears draft
    const instructionCompleteButtons2 = renderer.root.findAll(
      (node) =>
        node.type === "Pressable" &&
        typeof node.props.onPress === "function" &&
        collectNodeText(node).trim() === "complete",
    );
    await act(async () => {
      instructionCompleteButtons2[0]!.props.onPress();
    });
    await flush();
    await act(async () => {
      findButtonByText(renderer, "確認完成")!.props.onPress();
    });
    await flush();

    expect(completePosts).toHaveLength(2);
    expect(screenMocks.alerts).toHaveBeenCalledWith(
      "成功",
      "已完成操作：完成行程",
    );
    expect(visibleScreenText(renderer)).toContain("aud-proof-done");
    expect(
      renderer.root
        .findAllByType("TextInput")
        .find((node) => node.props.autoCapitalize === "characters")?.props
        .value ?? "",
    ).toBe("");
    act(() => renderer.unmount());

    // 3) Pre-stored drts.driver.pendingTaskCompletion auto-replay shows aud-proof-done & clears storage, scoped to driver/task
    completePosts.length = 0;
    taskRecord.status = "proof_pending";
    taskRecord.completedAt = null;
    storage.set(
      "drts.driver.pendingTaskCompletion",
      JSON.stringify({
        taskId: "task-r5f-1",
        requestId: "req-proof-002",
        updatedAt: nowIso,
        command: {
          completedAt: nowIso,
          actualDistanceKm: 1.5,
          actualDurationSec: 120,
          proof: {
            signatureId: "SIG-R6F-REPLAY",
          },
        },
      }),
    );

    let replayRenderer!: ScreenTestRenderer;
    await act(async () => {
      replayRenderer = createScreen(<Trip />);
    });
    await flush();
    await flush();

    expect(completePosts).toHaveLength(1);
    expect(storage.get("drts.driver.pendingTaskCompletion")).toBeUndefined();
    expect(visibleScreenText(replayRenderer)).toContain("aud-proof-done");

    // Different task or driver must not display task-r5f-1's receipt
    screenMocks.params = { taskId: "task-other-r6f" };
    act(() => replayRenderer.unmount());
    let otherTaskRenderer!: ScreenTestRenderer;
    await act(async () => {
      otherTaskRenderer = createScreen(<Trip />);
    });
    await flush();
    expect(visibleScreenText(otherTaskRenderer)).not.toContain(
      "aud-proof-done",
    );
    act(() => otherTaskRenderer.unmount());
  });

  it("renders identifiable Modal confirmation in Jobs (blocking second-swipe hijack) and routes Trip ops-instruction reject through Modal (R5-H)", async () => {
    const postCalls: string[] = [];
    const nowIso = new Date().toISOString();
    const view1 = makeForwardedBroadcastView("FWD-jobs-001", {
      externalOrderId: "EXT-ORD-001",
      refresh: {
        generatedAt: nowIso,
        staleAfterMs: 30_000,
        dataFreshness: "fresh",
        source: "live",
      },
    });
    const view2 = makeForwardedBroadcastView("FWD-jobs-002", {
      externalOrderId: "EXT-ORD-002",
      sourcePlatform: "grab_taiwan",
      refresh: {
        generatedAt: nowIso,
        staleAfterMs: 30_000,
        dataFreshness: "fresh",
        source: "live",
      },
    });
    const instReject = {
      instructionId: "inst:task:FWD-jobs-002:reject_hint",
      kind: "offer_expiring",
      severity: "warning",
      title: "外部訂單即將逾時",
      message: "若無法接單請及時婉拒。",
      driverId: "drv-first",
      platformCode: "grab_taiwan",
      taskId: "FWD-jobs-002",
      orderId: "FWD-jobs-002",
      effectiveAt: nowIso,
      availableActions: [
        { action: "reject", enabled: true, riskLevel: "medium" },
      ],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/platform-presence")) {
        return new Response(
          JSON.stringify({
            data: {
              presences: [
                {
                  driverId: "drv-first",
                  platformCode: "grab_taiwan",
                  status: "online",
                  updatedAt: nowIso,
                },
              ],
              matchingSuppressions: [],
              opsInstructions: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/driver/task-views")) {
        return new Response(
          JSON.stringify({
            data: url.includes("/api/driver/task-views/FWD-jobs-002")
              ? { ...view2, opsInstructions: [instReject] }
              : {
                  items: [{ ...view2, opsInstructions: [instReject] }, view1],
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 30_000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                  opsInstructions: [],
                  matchingSuppressions: [],
                },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/forwarded-orders/")) {
        postCalls.push(url);
        return new Response(
          JSON.stringify({
            data: {
              action: "reject",
              outcome: "rejected",
              driverMessage: "已婉拒外部平台訂單。",
              taskView: {
                ...view2,
                localStatus: "rejected",
                driverActionState: "blocked",
                allowedActions: [],
                availableActions: [],
              },
              actionReceipt: {
                actionId: "act-r5h-1",
                auditId: "aud-r5h-1",
                resourceType: "forwarded_order",
                resourceId: "FWD-jobs-002",
                status: "completed",
                message: "已婉拒。",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    // 1) Jobs: switch to Variant B, swipe FWD-jobs-002, then swipe FWD-jobs-001 -> Modal locks EXT-ORD-002
    let jobsRenderer!: ScreenTestRenderer;
    await act(async () => {
      jobsRenderer = createScreen(<Jobs />);
    });
    await flush();

    await act(async () => {
      findButtonByText(jobsRenderer, "清單檢視")!.props.onPress();
    });
    await flush();

    const swipeTargets = jobsRenderer.root.findAll(
      (node: { props: Record<string, unknown> }) =>
        typeof node.props.onPanResponderRelease === "function",
    );
    expect(swipeTargets.length).toBe(2);

    // Swipe 002 first
    await act(async () => {
      swipeTargets[0]!.props.onPanResponderRelease({}, { dx: -120, dy: 0 });
    });
    await flush();
    // Attempt to swipe 001 while modal is already open
    await act(async () => {
      swipeTargets[1]!.props.onPanResponderRelease({}, { dx: -120, dy: 0 });
    });
    await flush();

    const modals = jobsRenderer.root.findAllByType("Modal");
    expect(modals).toHaveLength(1);
    const modalText = collectNodeText(modals[0]!);
    expect(modalText).toContain("EXT-ORD-002");
    expect(modalText).not.toContain("EXT-ORD-001");

    // Cancel sends 0 POSTs
    await act(async () => {
      findButtonByText(jobsRenderer, "取消")!.props.onPress();
    });
    await flush();
    expect(postCalls).toEqual([]);
    expect(jobsRenderer.root.findAllByType("Modal")).toHaveLength(0);

    // Swipe 002 again and confirm -> sends FWD-jobs-002/reject
    await act(async () => {
      swipeTargets[0]!.props.onPanResponderRelease({}, { dx: -120, dy: 0 });
    });
    await flush();
    await act(async () => {
      findButtonByText(jobsRenderer, "確認婉拒")!.props.onPress();
    });
    await flush();
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]).toContain("/FWD-jobs-002/reject");
    act(() => jobsRenderer.unmount());

    // 2) Trip: DriverOpsInstructionList reject opens Modal with EXT-ORD-002 instead of posting immediately
    postCalls.length = 0;
    screenMocks.params = { taskId: "FWD-jobs-002" };
    let tripRenderer!: ScreenTestRenderer;
    await act(async () => {
      tripRenderer = createScreen(<Trip />);
    });
    await flush();

    // Find instruction list reject button (label "reject" or inside DriverOpsInstructionList)
    const rejectButtons = tripRenderer.root.findAll(
      (node: { type: unknown; props: Record<string, unknown> }) =>
        node.type === "Pressable" &&
        typeof node.props.onPress === "function" &&
        collectNodeText(node).trim() === "reject",
    );
    expect(rejectButtons.length).toBeGreaterThan(0);
    await act(async () => {
      rejectButtons[0]!.props.onPress();
    });
    await flush();
    expect(postCalls).toEqual([]);
    const tripModals = tripRenderer.root.findAllByType("Modal");
    expect(
      tripModals.some((m) => collectNodeText(m).includes("EXT-ORD-002")),
    ).toBe(true);
    await act(async () => {
      findButtonByText(tripRenderer, "確認婉拒")!.props.onPress();
    });
    await flush();
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]).toContain("/FWD-jobs-002/reject");
    act(() => tripRenderer.unmount());
  });

  it("blocks owned actions and instructions when unified view or taskRecord availableActions disables/omits them, while allowing legitimate proof_pending completion (R7-E)", async () => {
    let scenario:
      | "empty_unified_proof_pending"
      | "disabled_task_record_no_unified"
      | "readonly_pending_acceptance"
      | "enabled_proof_pending" = "empty_unified_proof_pending";
    const postCalls: string[] = [];
    const nowIso = new Date().toISOString();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r7e-1/order")) {
        return new Response(
          JSON.stringify({
            data: {
              orderId: "ord-r7e-1",
              serviceBucket: "business_dispatch",
              pickup: { address: "A" },
              dropoff: { address: "B" },
              proofRequirements: {
                minPhotoCount: 0,
                signoffRequired: false,
                expenseProofRequired: false,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/driver/tasks/task-r7e-1/complete") ||
        url.includes("/api/driver/tasks/task-r7e-1/accept") ||
        url.includes("/api/driver/tasks/task-r7e-1/reject")
      ) {
        postCalls.push(url);
        return new Response(
          JSON.stringify({
            data: {
              taskId: "task-r7e-1",
              orderId: "ord-r7e-1",
              dispatchJobId: "job-r7e-1",
              assignmentId: "asn-r7e-1",
              driverId: "drv-first",
              vehicleId: "veh-1",
              sourcePlatform: null,
              routeProvided: false,
              waypoints: [],
              status: "completed",
              completedAt: nowIso,
              updatedAt: nowIso,
              actionReceipt: {
                actionId: "act-r7e-ok",
                auditId: "aud-r7e-ok",
                resourceType: "driver_task",
                resourceId: "task-r7e-1",
                status: "completed",
                message: "Task completed.",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const isPendingAcc = scenario === "readonly_pending_acceptance";
      const taskAvailableActions =
        scenario === "disabled_task_record_no_unified"
          ? [
              {
                action: "complete",
                enabled: false,
                riskLevel: "medium",
                disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
              },
            ]
          : isPendingAcc
            ? [
                {
                  action: "accept",
                  enabled: false,
                  riskLevel: "low",
                  disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                },
                {
                  action: "reject",
                  enabled: false,
                  riskLevel: "medium",
                  disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                },
              ]
            : [{ action: "complete", enabled: true, riskLevel: "medium" }];
      const taskRecord = {
        taskId: "task-r7e-1",
        orderId: "ord-r7e-1",
        dispatchJobId: "job-r7e-1",
        assignmentId: "asn-r7e-1",
        driverId: "drv-first",
        vehicleId: "veh-1",
        sourcePlatform: null,
        routeProvided: false,
        waypoints: [],
        status: isPendingAcc ? "pending_acceptance" : "proof_pending",
        acceptedAt: isPendingAcc ? null : nowIso,
        departedAt: isPendingAcc ? null : nowIso,
        arrivedPickupAt: isPendingAcc ? null : nowIso,
        startedAt: isPendingAcc ? null : nowIso,
        completedAt: null,
        availableActions: taskAvailableActions,
        updatedAt: nowIso,
      };
      const proofInstruction = {
        instructionId: "inst:task:task-r7e-1:proof_required",
        kind: "proof_required",
        severity: "warning",
        title: "Completion proof required",
        message: "Upload the required completion proof.",
        driverId: "drv-first",
        platformCode: null,
        taskId: "task-r7e-1",
        orderId: "ord-r7e-1",
        effectiveAt: nowIso,
        availableActions:
          scenario === "empty_unified_proof_pending"
            ? [{ action: "complete", enabled: true, riskLevel: "medium" }]
            : scenario === "disabled_task_record_no_unified"
              ? [
                  {
                    action: "complete",
                    enabled: false,
                    riskLevel: "medium",
                    disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                  },
                ]
              : scenario === "enabled_proof_pending"
                ? [{ action: "complete", enabled: true, riskLevel: "medium" }]
                : [],
      };
      if (url.includes("/api/driver/tasks/task-r7e-1")) {
        return new Response(
          JSON.stringify({
            data: {
              ...taskRecord,
              opsInstructions: isPendingAcc ? [] : [proofInstruction],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [taskRecord],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: isPendingAcc ? [] : [proofInstruction],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        const unifiedItems =
          scenario === "disabled_task_record_no_unified"
            ? []
            : [
                {
                  taskId: "task-r7e-1",
                  orderId: "ord-r7e-1",
                  orderDomain: "owned",
                  sourcePlatform: "drts",
                  platformDisplayName: "DRTS",
                  externalOrderId: null,
                  localStatus: isPendingAcc
                    ? "pending_acceptance"
                    : "proof_pending",
                  driverActionState: isPendingAcc
                    ? "action_required"
                    : "blocked",
                  allowedActions:
                    scenario === "enabled_proof_pending" ? ["complete"] : [],
                  availableActions:
                    scenario === "enabled_proof_pending"
                      ? [
                          {
                            action: "complete",
                            enabled: true,
                            riskLevel: "medium",
                          },
                        ]
                      : [],
                  routeLocked: false,
                  requiresManualFallback: false,
                  requiresReauth: false,
                  syncIssueSummary: null,
                  blockingReason: null,
                  pickupSummary: "A",
                  dropoffSummary: "B",
                  orderSummary: {
                    orderId: "ord-r7e-1",
                    serviceBucket: "business_dispatch",
                    serviceProductCode: null,
                    dispatchSemantics: "realtime",
                    fixedPrice: false,
                    quotedFare: null,
                  },
                  refresh: {
                    generatedAt: nowIso,
                    staleAfterMs: 30_000,
                    dataFreshness: "fresh",
                    source: "live",
                  },
                },
              ];
        return new Response(
          JSON.stringify({
            data: {
              items: unifiedItems,
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: isPendingAcc ? [] : [proofInstruction],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await initializeDriverIdentity();
    screenMocks.params = { taskId: "task-r7e-1" };

    // 1) empty_unified_proof_pending: unified allowedActions=[] & availableActions=[] -> 0 /complete POSTs
    let renderer!: ScreenTestRenderer;
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    await flush();

    const bottomComplete1 = findButtonByText(renderer, "完成行程", {
      includeDisabled: true,
    });
    expect(bottomComplete1?.props.disabled).toBe(true);
    const instComplete1 = findButtonByText(renderer, "complete", {
      includeDisabled: true,
    });
    await act(async () => {
      bottomComplete1?.props.onPress?.();
      instComplete1?.props.onPress?.();
    });
    await flush();
    expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
    expect(postCalls).toHaveLength(0);
    act(() => renderer.unmount());

    // 2) disabled_task_record_no_unified: taskRecord.availableActions disables complete & no unified view -> 0 /complete POSTs
    scenario = "disabled_task_record_no_unified";
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    await flush();
    const bottomComplete2 = findButtonByText(renderer, "完成行程", {
      includeDisabled: true,
    });
    expect(bottomComplete2?.props.disabled).toBe(true);
    const instComplete2 = findButtonByText(renderer, "complete", {
      includeDisabled: true,
    });
    await act(async () => {
      bottomComplete2?.props.onPress?.();
      instComplete2?.props.onPress?.();
    });
    await flush();
    expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
    expect(postCalls).toHaveLength(0);
    act(() => renderer.unmount());

    // 3) readonly_pending_acceptance: accept disabled & reject omitted/unauthorized -> 0 POSTs
    scenario = "readonly_pending_acceptance";
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    await flush();
    const roAccept = findButtonByText(renderer, "接受任務", {
      includeDisabled: true,
    });
    const roReject = findButtonByText(renderer, "婉拒任務", {
      includeDisabled: true,
    });
    expect(roAccept?.props.disabled).toBe(true);
    expect(roReject).toBeUndefined();
    await act(async () => {
      roAccept?.props.onPress?.();
    });
    await flush();
    expect(postCalls).toHaveLength(0);
    act(() => renderer.unmount());

    // 4) enabled_proof_pending: valid descriptors on both paths -> Modal opens & completes cleanly
    scenario = "enabled_proof_pending";
    await act(async () => {
      renderer = createScreen(<Trip />);
    });
    await flush();
    const okComplete = findButtonByText(renderer, "完成行程");
    expect(okComplete?.props.disabled).toBe(false);
    await act(async () => {
      okComplete!.props.onPress();
    });
    await flush();
    expect(renderer.root.findAllByType("Modal")).toHaveLength(1);
    await act(async () => {
      findButtonByText(renderer, "確認完成")!.props.onPress();
    });
    await flush();
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]).toContain("/api/driver/tasks/task-r7e-1/complete");
    expect(visibleScreenText(renderer)).toContain("aud-r7e-ok");
    act(() => renderer.unmount());
  });

  it("blocks owned actions when /api/driver/task-views returns 503 and /api/driver/tasks list omits availableActions, while allowing legitimate write actions (R8-E)", async () => {
    let scenario:
      | "ro_proof_pending_detail_disabled"
      | "ro_pending_acc_detail_disabled"
      | "ro_proof_pending_detail_503"
      | "ro_pending_acc_detail_omitted"
      | "rw_pending_acc_accept"
      | "rw_pending_acc_reject"
      | "rw_proof_pending_complete" = "ro_proof_pending_detail_disabled";
    const postCalls: string[] = [];
    const nowIso = new Date().toISOString();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        return new Response(
          JSON.stringify({
            error: { code: "SERVICE_UNAVAILABLE", message: "503" },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r8e-1/order")) {
        return new Response(
          JSON.stringify({
            data: {
              orderId: "ord-r8e-1",
              serviceBucket: "business_dispatch",
              pickup: { address: "A" },
              dropoff: { address: "B" },
              proofRequirements: {
                minPhotoCount: 0,
                signoffRequired: false,
                expenseProofRequired: false,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/driver/tasks/task-r8e-1/complete") ||
        url.includes("/api/driver/tasks/task-r8e-1/accept") ||
        url.includes("/api/driver/tasks/task-r8e-1/reject")
      ) {
        postCalls.push(url);
        const nextStatus = url.endsWith("/accept")
          ? "accepted"
          : url.endsWith("/reject")
            ? "rejected"
            : "completed";
        return new Response(
          JSON.stringify({
            data: {
              taskId: "task-r8e-1",
              orderId: "ord-r8e-1",
              dispatchJobId: "job-r8e-1",
              assignmentId: "asn-r8e-1",
              driverId: "drv-first",
              vehicleId: "veh-1",
              sourcePlatform: null,
              routeProvided: false,
              waypoints: [],
              status: nextStatus,
              updatedAt: nowIso,
              actionReceipt: {
                actionId: `act-r8e-${nextStatus}`,
                auditId: `aud-r8e-${nextStatus}`,
                resourceType: "driver_task",
                resourceId: "task-r8e-1",
                status: "completed",
                message: `Task ${nextStatus}.`,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const isPendingAcc =
        scenario === "ro_pending_acc_detail_disabled" ||
        scenario === "ro_pending_acc_detail_omitted" ||
        scenario === "rw_pending_acc_accept" ||
        scenario === "rw_pending_acc_reject";
      const baseTask = {
        taskId: "task-r8e-1",
        orderId: "ord-r8e-1",
        dispatchJobId: "job-r8e-1",
        assignmentId: "asn-r8e-1",
        driverId: "drv-first",
        vehicleId: "veh-1",
        sourcePlatform: null,
        routeProvided: false,
        waypoints: [],
        status: isPendingAcc ? "pending_acceptance" : "proof_pending",
        acceptedAt: isPendingAcc ? null : nowIso,
        departedAt: isPendingAcc ? null : nowIso,
        arrivedPickupAt: isPendingAcc ? null : nowIso,
        startedAt: isPendingAcc ? null : nowIso,
        completedAt: null,
        updatedAt: nowIso,
      };
      if (url.includes("/api/driver/tasks/task-r8e-1")) {
        if (scenario === "ro_proof_pending_detail_503") {
          return new Response(
            JSON.stringify({
              error: { code: "SERVICE_UNAVAILABLE", message: "503" },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        const detailAvailableActions =
          scenario === "ro_pending_acc_detail_omitted"
            ? undefined
            : scenario === "ro_proof_pending_detail_disabled"
              ? [
                  {
                    action: "complete",
                    enabled: false,
                    riskLevel: "medium",
                    disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                  },
                ]
              : scenario === "ro_pending_acc_detail_disabled"
                ? [
                    {
                      action: "accept",
                      enabled: false,
                      riskLevel: "low",
                      disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                    },
                    {
                      action: "reject",
                      enabled: false,
                      riskLevel: "medium",
                      disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                    },
                  ]
                : isPendingAcc
                  ? [
                      { action: "accept", enabled: true, riskLevel: "low" },
                      { action: "reject", enabled: true, riskLevel: "medium" },
                    ]
                  : [
                      {
                        action: "complete",
                        enabled: true,
                        riskLevel: "medium",
                      },
                    ];
        return new Response(
          JSON.stringify({
            data: {
              ...baseTask,
              ...(detailAvailableActions
                ? { availableActions: detailAvailableActions }
                : {}),
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks")) {
        // Simulates legacy/stripped list response omitting taskRecord.availableActions
        return new Response(
          JSON.stringify({
            data: {
              items: [baseTask],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await initializeDriverIdentity();
    screenMocks.params = { taskId: "task-r8e-1" };

    // 1) Read-only proof_pending with 503 /task-views & list omitting availableActions -> 0 /complete POSTs
    for (const roProofScenario of [
      "ro_proof_pending_detail_disabled",
      "ro_proof_pending_detail_503",
    ] as const) {
      scenario = roProofScenario;
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Trip />);
      });
      await flush();
      const completeBtn = findButtonByText(renderer, "完成行程", {
        includeDisabled: true,
      });
      expect(completeBtn?.props.disabled).toBe(true);
      await act(async () => {
        completeBtn?.props.onPress?.();
      });
      await flush();
      expect(renderer.root.findAllByType("Modal")).toHaveLength(0);
      expect(postCalls).toHaveLength(0);
      act(() => renderer.unmount());
    }

    // 2) Read-only pending_acceptance with 503 /task-views & list omitting availableActions -> 0 /accept or /reject POSTs
    for (const roAccScenario of [
      "ro_pending_acc_detail_disabled",
      "ro_pending_acc_detail_omitted",
    ] as const) {
      scenario = roAccScenario;
      let renderer!: ScreenTestRenderer;
      await act(async () => {
        renderer = createScreen(<Trip />);
      });
      await flush();
      const acceptBtn = findButtonByText(renderer, "接受任務", {
        includeDisabled: true,
      });
      expect(acceptBtn?.props.disabled).toBe(true);
      await act(async () => {
        acceptBtn?.props.onPress?.();
      });
      await flush();
      expect(postCalls).toHaveLength(0);
      act(() => renderer.unmount());
    }

    // 3) Legitimate write-capable accept + complete succeed even with 503 /task-views via detail authorization
    scenario = "rw_pending_acc_accept";
    let rwAccRenderer!: ScreenTestRenderer;
    await act(async () => {
      rwAccRenderer = createScreen(<Trip />);
    });
    await flush();
    const okAccept = findButtonByText(rwAccRenderer, "接受任務");
    expect(okAccept?.props.disabled).toBe(false);
    await act(async () => {
      okAccept!.props.onPress();
    });
    await flush();
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]).toContain("/api/driver/tasks/task-r8e-1/accept");
    act(() => rwAccRenderer.unmount());

    scenario = "rw_proof_pending_complete";
    let rwCompRenderer!: ScreenTestRenderer;
    await act(async () => {
      rwCompRenderer = createScreen(<Trip />);
    });
    await flush();
    const okComplete = findButtonByText(rwCompRenderer, "完成行程");
    expect(okComplete?.props.disabled).toBe(false);
    await act(async () => {
      okComplete!.props.onPress();
    });
    await flush();
    expect(rwCompRenderer.root.findAllByType("Modal")).toHaveLength(1);
    await act(async () => {
      findButtonByText(rwCompRenderer, "確認完成")!.props.onPress();
    });
    await flush();
    expect(postCalls).toHaveLength(2);
    expect(postCalls[1]).toContain("/api/driver/tasks/task-r8e-1/complete");
    act(() => rwCompRenderer.unmount());
  });

  it("blocks background pendingTaskCompletion replay when complete action is disabled (read-only), and replays with receipt once authorized (R9-D)", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    vi.setSystemTime(new Date("2026-12-14T09:30:00.000Z"));
    const nowIso = new Date().toISOString();
    let completeEnabled = false;
    const completePosts: string[] = [];
    const taskRecord: Record<string, unknown> = {
      taskId: "task-r9d-1",
      orderId: "ord-r9d-1",
      dispatchJobId: "job-r9d-1",
      assignmentId: "asn-r9d-1",
      driverId: "drv-first",
      vehicleId: "veh-1",
      sourcePlatform: null,
      routeProvided: false,
      waypoints: [],
      status: "proof_pending",
      acceptedAt: nowIso,
      departedAt: nowIso,
      arrivedPickupAt: nowIso,
      startedAt: nowIso,
      completedAt: null,
      actualDistanceKm: null,
      actualDurationSec: null,
      fare: null,
      proof: null,
      updatedAt: nowIso,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r9d-1/order")) {
        return new Response(
          JSON.stringify({
            data: {
              orderId: "ord-r9d-1",
              serviceBucket: "business_dispatch",
              pickup: { address: "A" },
              dropoff: { address: "B" },
              proofRequirements: {
                minPhotoCount: 0,
                signoffRequired: true,
                expenseProofRequired: false,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r9d-1/complete")) {
        completePosts.push(url);
        if (!completeEnabled) {
          return new Response(
            JSON.stringify({
              error: {
                code: "DRIVER_WRITE_FORBIDDEN",
                message: "Read-only driver scope cannot complete.",
              },
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        taskRecord.status = "completed";
        taskRecord.completedAt = nowIso;
        return new Response(
          JSON.stringify({
            data: {
              ...taskRecord,
              availableActions: [],
              actionReceipt: {
                actionId: "req-r9d-done",
                auditId: "aud-r9d-done",
                resourceType: "driver_task",
                resourceId: "task-r9d-1",
                status: "completed",
                message: "Task task-r9d-1 completed.",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r9d-1")) {
        return new Response(
          JSON.stringify({
            data: {
              ...taskRecord,
              availableActions: [
                completeEnabled
                  ? {
                      action: "complete",
                      enabled: true,
                      riskLevel: "medium",
                    }
                  : {
                      action: "complete",
                      enabled: false,
                      disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                      riskLevel: "medium",
                    },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  ...taskRecord,
                  availableActions: [
                    completeEnabled
                      ? {
                          action: "complete",
                          enabled: true,
                          riskLevel: "medium",
                        }
                      : {
                          action: "complete",
                          enabled: false,
                          disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                          riskLevel: "medium",
                        },
                  ],
                },
              ],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await initializeDriverIdentity();

    const pendingPayload = JSON.stringify({
      taskId: "task-r9d-1",
      requestId: "req-r9d-001",
      updatedAt: nowIso,
      command: {
        completedAt: nowIso,
        actualDistanceKm: 1.5,
        actualDurationSec: 120,
        proof: { signatureId: "SIG-R9D" },
      },
    });
    storage.set("drts.driver.pendingTaskCompletion", pendingPayload);

    let roRenderer!: ScreenTestRenderer;
    await act(async () => {
      roRenderer = createScreen(<Trip />);
    });
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2050);
    });
    await flush();

    expect(completePosts).toHaveLength(0);
    expect(storage.get("drts.driver.pendingTaskCompletion")).toBe(
      pendingPayload,
    );
    act(() => roRenderer.unmount());

    // Once authorized (write-capable), replay runs and displays receipt
    completeEnabled = true;
    let rwRenderer!: ScreenTestRenderer;
    await act(async () => {
      rwRenderer = createScreen(<Trip />);
    });
    await flush();
    await flush();

    expect(completePosts).toHaveLength(1);
    expect(storage.get("drts.driver.pendingTaskCompletion")).toBeUndefined();
    expect(visibleScreenText(rwRenderer)).toContain("aud-r9d-done");
    act(() => rwRenderer.unmount());
  });

  it("aborts background pendingTaskCompletion replay with zero POST and preserves draft when Trip switches to read-only during final storage read (R10-D)", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    vi.setSystemTime(new Date("2026-12-14T09:40:00.000Z"));
    const nowIso = new Date().toISOString();
    let completeEnabled = true;
    let readOnlyTasksReturned = 0;
    let readOnlyOrderReturned = 0;
    const completePosts: string[] = [];
    const taskRecord: Record<string, unknown> = {
      taskId: "task-r10d-1",
      orderId: "ord-r10d-1",
      dispatchJobId: "job-r10d-1",
      assignmentId: "asn-r10d-1",
      driverId: "drv-first",
      vehicleId: "veh-1",
      sourcePlatform: null,
      routeProvided: false,
      waypoints: [],
      status: "proof_pending",
      acceptedAt: nowIso,
      departedAt: nowIso,
      arrivedPickupAt: nowIso,
      startedAt: nowIso,
      completedAt: null,
      actualDistanceKm: null,
      actualDurationSec: null,
      fare: null,
      proof: null,
      updatedAt: nowIso,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/flags/")) {
        return new Response(
          JSON.stringify({ data: { key: "driver-app.tasks", enabled: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r10d-1/order")) {
        if (!completeEnabled) readOnlyOrderReturned += 1;
        return new Response(
          JSON.stringify({
            data: {
              orderId: "ord-r10d-1",
              serviceBucket: "business_dispatch",
              pickup: { address: "A" },
              dropoff: { address: "B" },
              proofRequirements: {
                minPhotoCount: 0,
                signoffRequired: true,
                expenseProofRequired: false,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r10d-1/complete")) {
        completePosts.push(url);
        if (!completeEnabled) {
          return new Response(
            JSON.stringify({
              error: {
                code: "DRIVER_WRITE_FORBIDDEN",
                message: "Read-only driver scope cannot complete.",
              },
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        taskRecord.status = "completed";
        taskRecord.completedAt = nowIso;
        return new Response(
          JSON.stringify({
            data: {
              ...taskRecord,
              availableActions: [],
              actionReceipt: {
                actionId: "req-r10d-done",
                auditId: "aud-r10d-done",
                resourceType: "driver_task",
                resourceId: "task-r10d-1",
                status: "completed",
                message: "Task task-r10d-1 completed.",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks/task-r10d-1")) {
        if (!completeEnabled) readOnlyTasksReturned += 1;
        return new Response(
          JSON.stringify({
            data: {
              ...taskRecord,
              availableActions: [
                completeEnabled
                  ? {
                      action: "complete",
                      enabled: true,
                      riskLevel: "medium",
                    }
                  : {
                      action: "complete",
                      enabled: false,
                      disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                      riskLevel: "medium",
                    },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/tasks")) {
        if (!completeEnabled) readOnlyTasksReturned += 1;
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  ...taskRecord,
                  availableActions: [
                    completeEnabled
                      ? {
                          action: "complete",
                          enabled: true,
                          riskLevel: "medium",
                        }
                      : {
                          action: "complete",
                          enabled: false,
                          disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
                          riskLevel: "medium",
                        },
                  ],
                },
              ],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/driver/task-views")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [],
              refresh: {
                generatedAt: nowIso,
                staleAfterMs: 30_000,
                dataFreshness: "fresh",
                source: "live",
              },
              opsInstructions: [],
              matchingSuppressions: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await initializeDriverIdentity();

    const pendingPayload = JSON.stringify({
      taskId: "task-r10d-1",
      requestId: "req-r10d-001",
      updatedAt: nowIso,
      command: {
        completedAt: nowIso,
        actualDistanceKm: 1.5,
        actualDurationSec: 120,
        proof: { signatureId: "SIG-R10D" },
      },
    });
    storage.set("drts.driver.pendingTaskCompletion", pendingPayload);

    let pendingReadCount = 0;
    let releaseThirdRead!: () => void;
    const thirdReadGate = new Promise<void>((resolve) => {
      releaseThirdRead = resolve;
    });
    let thirdReadEntered!: () => void;
    const thirdReadEnteredPromise = new Promise<void>((resolve) => {
      thirdReadEntered = resolve;
    });
    const origGetItem = driverStorage.getItemAsync.bind(driverStorage);
    const storageSpy = vi
      .spyOn(driverStorage, "getItemAsync")
      .mockImplementation(async (key: string) => {
        if (key === "drts.driver.pendingTaskCompletion") {
          pendingReadCount += 1;
          if (pendingReadCount === 3) {
            thirdReadEntered();
            await thirdReadGate;
          }
        }
        return origGetItem(key);
      });

    let renderer!: ScreenTestRenderer;
    try {
      await act(async () => {
        renderer = createScreen(<Trip />);
      });
      for (let i = 0; i < 6 && pendingReadCount < 3; i++) {
        await flush();
      }
      await thirdReadEnteredPromise;
      expect(completePosts).toHaveLength(0);

      // Flip read-only and update params -> { taskId } while 3rd storage read is paused
      completeEnabled = false;
      screenMocks.params = { taskId: "task-r10d-1" };
      await act(async () => {
        renderer.update(<Trip />);
      });
      await flush();
      await flush();

      expect(readOnlyTasksReturned).toBeGreaterThanOrEqual(1);
      expect(readOnlyOrderReturned).toBeGreaterThanOrEqual(1);
      expect(completePosts).toHaveLength(0);

      // Release 3rd storage read -> must NOT send POST and must keep draft intact
      releaseThirdRead();
      await flush();
      await flush();

      expect(completePosts).toHaveLength(0);
      expect(storage.get("drts.driver.pendingTaskCompletion")).toBe(
        pendingPayload,
      );
    } finally {
      releaseThirdRead();
      storageSpy.mockRestore();
      screenMocks.params = {};
      if (renderer) {
        act(() => renderer.unmount());
      }
    }

    // Re-enabling write capability and reloading Trip completes with 1 POST and receipt
    completeEnabled = true;
    let rwRenderer!: ScreenTestRenderer;
    await act(async () => {
      rwRenderer = createScreen(<Trip />);
    });
    await flush();
    await flush();

    expect(completePosts).toHaveLength(1);
    expect(storage.get("drts.driver.pendingTaskCompletion")).toBeUndefined();
    expect(visibleScreenText(rwRenderer)).toContain("aud-r10d-done");
    act(() => rwRenderer.unmount());
  });
});
