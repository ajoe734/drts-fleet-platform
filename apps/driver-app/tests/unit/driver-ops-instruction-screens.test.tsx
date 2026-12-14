import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storage = new Map<string, string>();
vi.hoisted(() => {
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
});
vi.mock("expo-linking", () => ({ openURL: vi.fn() }));
vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { apiBaseUrl: "https://example.test" } } },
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
      "KeyboardAvoidingView",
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
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Animated: {
      Value: class {
        setValue() {}
        interpolate() {
          return 0;
        }
      },
      View: "AnimatedView",
      timing: () => ({ start: vi.fn() }),
      sequence: () => ({ start: vi.fn() }),
      spring: () => ({ start: vi.fn() }),
    },
  };
});
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("expo-router", () => ({
  Redirect: "Redirect",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), canDismiss: () => false }),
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
