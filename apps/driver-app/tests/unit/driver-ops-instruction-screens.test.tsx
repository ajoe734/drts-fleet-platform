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
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Animated: {
      Value: class {
        setValue() {}
        interpolate() {
          return 0;
        }
      },
      View: "AnimatedView",
      timing: () => ({ start: vi.fn(), stop: vi.fn() }),
      sequence: () => ({ start: vi.fn(), stop: vi.fn() }),
      spring: () => ({ start: vi.fn(), stop: vi.fn() }),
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
    storage.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    storage.delete(key);
  },
}));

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
        const view =
          mode === "platform_cancelled"
            ? makeForwardedBroadcastView("FWD-rej-001", {
                localStatus: "cancelled_by_platform",
                nativeStatus: "cancelled_by_platform",
                driverActionState: "blocked",
                allowedActions: [],
                availableActions: [],
                refresh: {
                  generatedAt: "2026-12-14T04:10:30.000Z",
                  staleAfterMs: 5000,
                  dataFreshness: "fresh",
                  source: "live",
                },
              })
            : makeForwardedBroadcastView("FWD-rej-001", {
                refresh: {
                  generatedAt: "2026-12-14T04:10:30.000Z",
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
                generatedAt: "2026-12-14T04:10:30.000Z",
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
});
