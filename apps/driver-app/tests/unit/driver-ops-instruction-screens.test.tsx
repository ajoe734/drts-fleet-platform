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
  pickImages: vi.fn(async () => ({ canceled: true, assets: [] as Array<Record<string, unknown>> })),
  setItemImpl: null as ((key: string, value: string) => Promise<void>) | null,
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
      sequence: () => ({
        start: (cb?: (result: { finished: boolean }) => void) =>
          cb?.({ finished: true }),
        stop: vi.fn(),
      }),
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
import Jobs from "../../app/jobs";
import Sos from "../../app/sos";
import Trip from "../../app/trip";
import {
  clearDriverProvisioning,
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
import { resetDriverLocale, setDriverLocaleOwner } from "../../lib/driver-locale";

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

    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Jobs />);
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
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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

    let rendererA!: ReturnType<typeof create>;
    await act(async () => {
      rendererA = create(<Jobs />);
    });
    await flush();
    expect(JSON.stringify(rendererA.toJSON())).toContain("Proxy metadata hold active");
    expect(getDriverJobsSnapshot()).not.toBeNull();

    // Same-session offline read-only remains preserved before logout/switch
    tasksOffline = true;
    act(() => rendererA.unmount());
    let rendererASameSessionOffline!: ReturnType<typeof create>;
    await act(async () => {
      rendererASameSessionOffline = create(<Jobs />);
    });
    await flush();
    const sameSessionText = JSON.stringify(rendererASameSessionOffline.toJSON());
    expect(sameSessionText).toContain("Proxy metadata hold active");
    expect(sameSessionText).toContain("Proxy metadata instruction visible");
    expect(sameSessionText).toContain("aud-proxy-1");
    act(() => rendererASameSessionOffline.unmount());

    // Clear A while Jobs is unmounted, register driver B, and mount Jobs offline
    await clearDriverProvisioning();
    await registerDriverDevice("123456", "0912345678");
    expect(getDriverId()).toBe("drv-proxy-002");

    let rendererB!: ReturnType<typeof create>;
    await act(async () => {
      rendererB = create(<Jobs />);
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Jobs />);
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Jobs />);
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
    let offlineRenderer!: ReturnType<typeof create>;
    await act(async () => {
      offlineRenderer = create(<Jobs />);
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

function visibleScreenText(renderer: ReturnType<typeof create>): string {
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

function findLongPressSosButton(renderer: ReturnType<typeof create>) {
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
  renderer: ReturnType<typeof create>,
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
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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
    let controlRenderer!: ReturnType<typeof create>;
    await act(async () => {
      controlRenderer = create(<Sos />);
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

    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Sos />);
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
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Sos />);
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
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Sos />);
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

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Sos />);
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
      if (key === "drts.driver.sos.activeCase" && value.includes('"syncState":"sending"')) {
        await delayedSendingWrite.promise;
      }
      storage.set(key, value);
    };

    const fetchMock1 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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
    });
    vi.stubGlobal("fetch", fetchMock1);

    await initializeDriverIdentity();
    let renderer1!: ReturnType<typeof create>;
    await act(async () => {
      renderer1 = create(<Sos />);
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
    const storedAfter1 = JSON.parse(storage.get("drts.driver.sos.activeCase") ?? "null");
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
    const fetchMock2 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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
    });
    vi.stubGlobal("fetch", fetchMock2);

    let renderer2!: ReturnType<typeof create>;
    await act(async () => {
      renderer2 = create(<Sos />);
    });
    await flush();
    await act(async () => {
      findLongPressSosButton(renderer2).props.onLongPress();
    });
    await flush();
    expect(postCount2).toBe(1);

    // Unmount while POST is in flight, remount while still in flight -> must not resend
    act(() => renderer2.unmount());
    let renderer2Reopened!: ReturnType<typeof create>;
    await act(async () => {
      renderer2Reopened = create(<Sos />);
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

    const storedAfter2 = JSON.parse(storage.get("drts.driver.sos.activeCase") ?? "null");
    expect(storedAfter2?.receipt?.eventNo).toBe("SOS-UNMOUNT-2");
    expect(storedAfter2?.syncState).not.toBe("sending");

    // Reopen after delivery -> renders delivered case, zero extra POSTs
    let renderer2After!: ReturnType<typeof create>;
    await act(async () => {
      renderer2After = create(<Sos />);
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
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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

    let renderer3!: ReturnType<typeof create>;
    await act(async () => {
      renderer3 = create(<Sos />);
    });
    await flush();
    await act(async () => {
      findLongPressSosButton(renderer3).props.onLongPress();
    });
    await flush();
    act(() => renderer3.unmount());

    delayedFailPost.resolve(
      new Response(JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    await flush();
    await flush();

    const storedAfterFail = JSON.parse(storage.get("drts.driver.sos.activeCase") ?? "null");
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
        if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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

    let renderer4!: ReturnType<typeof create>;
    await act(async () => {
      renderer4 = create(<Sos />);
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
    const delayedPick = deferred<{ canceled: boolean; assets: Array<Record<string, unknown>> }>();
    screenMocks.pickImages.mockImplementationOnce(() => delayedPick.promise);
    const fetchedUrls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchedUrls.push(url);
      if (url.includes("/api/auth/driver/device/register")) {
        return makeRegisterSessionResponse("drv-next", "dev-next");
      }
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Sos />);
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

    const storedCase = JSON.parse(storage.get("drts.driver.sos.activeCase") ?? "null");
    expect(storedCase?.ownerDriverId).toBe("drv-next");
    expect(storedCase?.attachments).toEqual([]);
    expect(fetchedUrls.some((u) => u.includes("driver-a-private.jpg"))).toBe(false);
    expect(fetchedUrls.some((u) => u.includes("/attachments/upload-intents"))).toBe(false);

    act(() => renderer.unmount());
  });

  it("clears previous SOS eventNo, ActionReceipt, and readbackRefresh when starting a second SOS after false alarm (R4-C)", async () => {
    let submitCount = 0;
    const delayedSecondPost = deferred<Response>();
    let failSecond = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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
            JSON.stringify({ error: { code: "BAD_GATEWAY", message: "retry" } }),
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
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Sos />);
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
    const firstRefreshTag = new Date("2026-12-14T04:10:05.000Z").toLocaleString("zh-TW");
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
    const confirmBtn = (lastAlertArgs?.[2] as Array<{ text?: string; onPress?: () => void }> | undefined)?.find(
      (b) => typeof b.onPress === "function",
    );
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
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/driver/sos-events")) {
        return delayedRetryPost.promise;
      }
      return prevImpl(input, init);
    });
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

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/auth/driver/device/register")) {
        currentSessionDriver = "drv-next";
        return makeRegisterSessionResponse("drv-next", "dev-next");
      }
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
        return new Response(JSON.stringify({ data: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/driver/sos-events")) {
        const headers = new Headers(init?.headers);
        const key = headers.get("idempotency-key") ?? `cli-${currentSessionDriver}`;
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
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Sos />);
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
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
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
      let renderer!: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(<Trip />);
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
    let mode: "online_offer" | "offline" | "platform_cancelled" = "online_offer";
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Trip />);
    });
    await flushFake();

    // Go offline -> locked
    mode = "offline";
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    await flushFake();
    expect(
      findButtonByText(renderer, "接受平台訂單", { includeDisabled: true })?.props
        .disabled,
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
              outcome: url.endsWith("/accept") ? "confirmed_by_platform" : "rejected",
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Trip />);
    });
    try {
      await flushFake();

      // 1. Advance +6000ms (past staleAfterMs=5000) BEFORE the 15s poll -> buttons must disable & send 0 POSTs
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

      // 2. Refresh with live fresh view, then fail accept POST with TypeError -> 2nd press must send 0 extra POSTs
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Trip />);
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
});

describe("Driver App R4-E & R4-H Jobs cache/stale/network lock & reject confirmation with real ApiClient", () => {
  beforeEach(async () => {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      value: true,
      writable: true,
      configurable: true,
    });
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    vi.setSystemTime(new Date("2026-12-14T04:10:00.000Z"));
    storage.clear();
    screenMocks.params = {};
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
              outcome: url.endsWith("/accept") ? "confirmed_by_platform" : "rejected",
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Jobs />);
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

      // 3. Refresh fresh/live, switch to Layout B (swipeable), advance +6000ms -> swipe must be locked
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

  it("renders read-only terminal cancelled_by_platform / lost_race instructions on Trip and Jobs without missing-task error, and applies forwarded orderSummary.serviceBucket suppression on Trip (R4-F & R4-G)", async () => {
    let phase: "cancelled" | "lost_race" | "bucket_std" | "bucket_biz" = "cancelled";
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
    let tripCancelled!: ReturnType<typeof create>;
    await act(async () => {
      tripCancelled = create(<Trip />);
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
    let jobsLost!: ReturnType<typeof create>;
    await act(async () => {
      jobsLost = create(<Jobs />);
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
    let tripStd!: ReturnType<typeof create>;
    await act(async () => {
      tripStd = create(<Trip />);
    });
    await flushFake();
    const stdAccept = findButtonByText(tripStd, "接受平台訂單");
    expect(stdAccept).toBeDefined();
    expect(stdAccept?.props.disabled).toBe(false);
    act(() => tripStd.unmount());

    phase = "bucket_biz";
    let tripBiz!: ReturnType<typeof create>;
    await act(async () => {
      tripBiz = create(<Trip />);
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

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "file:///tmp/sos-photo-r5c.jpg") {
        return new Response(new Blob(["abc"], { type: "image/jpeg" }), {
          status: 200,
        });
      }
      if (url.includes("/api/driver/task-views") || url.includes("/api/driver/tasks")) {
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
      if (url.includes("/api/driver/sos-events/sos-att-1/attachments/upload-intents")) {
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
      if (url.includes("/api/driver/sos-events/sos-att-1/attachments/confirm")) {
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
    });
    vi.stubGlobal("fetch", fetchMock);

    await initializeDriverIdentity();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Sos />);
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
    let switchRenderer!: ReturnType<typeof create>;
    await act(async () => {
      switchRenderer = create(<Sos />);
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
          JSON.stringify({ data: { key: "driver-app.earnings", enabled: true } }),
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
                        grossEarning: { currency: "TWD", amountMinor: 98765400 },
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Earnings />);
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
                localStatus: url.endsWith("/accept") ? "accept_pending" : "rejected",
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
    let tripRenderer!: ReturnType<typeof create>;
    await act(async () => {
      tripRenderer = create(<Trip />);
    });
    await flushFake();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      onlineFlag = false;
      (globalThis as unknown as { window: { dispatchEvent: (e: { type: string }) => void } }).window.dispatchEvent({ type: "offline" });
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
    let jobsRenderer!: ReturnType<typeof create>;
    await act(async () => {
      jobsRenderer = create(<Jobs />);
    });
    await flushFake();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      onlineFlag = false;
      (globalThis as unknown as { window: { dispatchEvent: (e: { type: string }) => void } }).window.dispatchEvent({ type: "offline" });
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
      (globalThis as unknown as { window: { dispatchEvent: (e: { type: string }) => void } }).window.dispatchEvent({ type: "online" });
    });
    await flushFake();
    const lockedAfterOnlineEvent = findButtonByText(jobsRenderer, "接受平台訂單", {
      includeDisabled: true,
    });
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
    let staleTopRenderer!: ReturnType<typeof create>;
    await act(async () => {
      staleTopRenderer = create(<Trip />);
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
    let presenceFailRenderer!: ReturnType<typeof create>;
    await act(async () => {
      presenceFailRenderer = create(<Trip />);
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
    let doubleTapRenderer!: ReturnType<typeof create>;
    await act(async () => {
      doubleTapRenderer = create(<Trip />);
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

  it("keeps completion draft and avoids success alert when completeTask returns proof_pending / accepted ActionReceipt (R5-F app)", async () => {
    let completePhase: "pending" | "done" = "pending";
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
      status: "on_trip",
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
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<Trip />);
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

    const completeBtn = findButtonByText(renderer, "完成行程");
    expect(completeBtn).toBeDefined();
    await act(async () => {
      completeBtn!.props.onPress();
    });
    await flush();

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
        .find((node) => node.props.autoCapitalize === "characters")?.props.value,
    ).toBe("DRAFT-SIG-KEEP");

    completePhase = "done";
    const completeBtn2 = findButtonByText(renderer, "完成行程");
    await act(async () => {
      completeBtn2!.props.onPress();
    });
    await flush();
    expect(screenMocks.alerts).toHaveBeenCalledWith(
      "成功",
      "已完成操作：完成行程",
    );
    expect(visibleScreenText(renderer)).toContain("aud-proof-done");
    expect(
      renderer.root
        .findAllByType("TextInput")
        .find((node) => node.props.autoCapitalize === "characters")?.props.value ??
        "",
    ).toBe("");
    act(() => renderer.unmount());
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
    let jobsRenderer!: ReturnType<typeof create>;
    await act(async () => {
      jobsRenderer = create(<Jobs />);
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
    let tripRenderer!: ReturnType<typeof create>;
    await act(async () => {
      tripRenderer = create(<Trip />);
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
    expect(tripModals.some((m) => collectNodeText(m).includes("EXT-ORD-002"))).toBe(
      true,
    );
    await act(async () => {
      findButtonByText(tripRenderer, "確認婉拒")!.props.onPress();
    });
    await flush();
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]).toContain("/FWD-jobs-002/reject");
    act(() => tripRenderer.unmount());
  });
});
