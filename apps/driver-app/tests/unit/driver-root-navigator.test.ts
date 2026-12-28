import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const screenRegistrations: Array<{
  name: string;
  options: Record<string, unknown>;
}> = [];
let passedTabBar: any = null;

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: vi.fn().mockReturnValue({ remove: vi.fn() }),
  },
  Platform: {
    OS: "ios",
    select: (obj: Record<string, unknown>) => obj.ios ?? obj.default,
  },
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Pressable: "Pressable",
  StyleSheet: { create: <T>(styles: T) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("react-native-reanimated", () => ({}));

vi.mock("@expo/vector-icons", () => ({
  Ionicons: "Ionicons",
}));

vi.mock("react-native-safe-area-context", async () => ({
  SafeAreaInsetsContext: (await import("react")).createContext(null),
  useSafeAreaInsets: () => ({ bottom: 34, top: 47, left: 0, right: 0 }),
}));

vi.mock("@react-navigation/native", () => ({
  ThemeProvider: (props: { children?: React.ReactNode }) =>
    React.createElement("ThemeProvider", props, props.children),
}));

vi.mock("expo-status-bar", () => ({
  StatusBar: () => React.createElement("StatusBar"),
}));

vi.mock("expo-router", () => {
  const MockScreen = (props: {
    name: string;
    options?: Record<string, unknown>;
  }) => {
    screenRegistrations.push({
      name: props.name,
      options: props.options ?? {},
    });
    return React.createElement("Tabs.Screen", props);
  };

  const MockTabs = (props: {
    children?: React.ReactNode;
    tabBar?: (tabBarProps: any) => React.ReactNode;
    screenOptions?: Record<string, unknown>;
  }) => {
    passedTabBar = props.tabBar;
    return React.createElement("Tabs", props, props.children);
  };

  MockTabs.Screen = MockScreen;

  return {
    Tabs: MockTabs,
    useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
    useSegments: () => ["index"],
  };
});

vi.mock("@/lib/driver-location-heartbeat", () => ({
  initializeDriverLocationHeartbeat: vi.fn(),
  syncDriverLocationHeartbeat: vi.fn(),
}));

vi.mock("@/lib/driver-identity-bootstrap", () => ({
  syncDriverIdentityBootstrap: vi.fn(),
}));

vi.mock("@/lib/driver-tracking-recovery", () => ({
  evaluateTrackingRecovery: vi.fn(),
}));

vi.mock("@/lib/driver-identity-routing", () => ({
  allowUnprovisionedDriverRoute: vi.fn().mockReturnValue(true),
  resetDriverAppToOnboarding: vi.fn(),
}));

vi.mock("@/lib/api-client", () => ({
  formatDriverError: vi.fn(),
  getDriverClient: () => ({ listDriverTasks: vi.fn().mockResolvedValue([]) }),
  getDriverIdentityIssue: vi.fn(),
  initializeDriverIdentity: vi.fn(),
  isDriverIdentityProvisioned: vi.fn().mockReturnValue(true),
}));

import RootLayout from "../../app/_layout";

describe("RootLayout navigator structure", () => {
  beforeEach(() => {
    screenRegistrations.length = 0;
    passedTabBar = null;

    act(() => {
      create(React.createElement(RootLayout));
    });
  });

  it("declares the five main tabs and all existing sub-screens once in the root navigator", () => {
    expect(passedTabBar).toBeDefined();

    const registeredNames = screenRegistrations.map((s) => s.name);
    expect(registeredNames).toEqual([
      "index",
      "jobs",
      "trip",
      "platform-presence",
      "settings",
      "onboarding",
      "driver-activate",
      "earnings",
      "shift",
      "academy",
      "sos",
    ]);

    // Check main 5 tabs have valid titles and no href: null
    const rootTabNames = [
      "index",
      "jobs",
      "trip",
      "platform-presence",
      "settings",
    ];
    for (const name of rootTabNames) {
      const reg = screenRegistrations.find((s) => s.name === name);
      expect(reg).toBeDefined();
      expect(reg?.options.href).not.toBe(null);
    }

    // Check sub-screens are declared with href: null so they render in tab shell without duplicate tab buttons
    const subScreenNames = [
      "onboarding",
      "driver-activate",
      "earnings",
      "shift",
      "academy",
      "sos",
    ];
    for (const name of subScreenNames) {
      const reg = screenRegistrations.find((s) => s.name === name);
      expect(reg).toBeDefined();
      expect(reg?.options.href).toBe(null);
    }
  });

  it("hides workspace tabs while the activation link is being handled", () => {
    expect(
      passedTabBar({
        state: { index: 0, routes: [{ name: "driver-activate" }] },
      }),
    ).toBeNull();
  });

  it("renders the bottom tab bar when provided sub-screen navigation state", () => {
    expect(passedTabBar).toBeDefined();
    const sosIndex = screenRegistrations.findIndex((s) => s.name === "sos");
    expect(sosIndex).toBeGreaterThanOrEqual(0);

    let tabRenderer: any;
    act(() => {
      tabRenderer = create(
        passedTabBar({
          state: {
            index: sosIndex,
            routes: screenRegistrations.map((s) => ({
              key: `key-${s.name}`,
              name: s.name,
            })),
          },
        }),
      );
    });

    const tabs = tabRenderer.root.findAllByProps({ accessibilityRole: "tab" });
    expect(tabs.length).toBe(5);

    // The SOS sub-screen belongs to the 行程 tab, regardless of route order.
    const activeTab = tabs.find(
      (t: any) => t.props.accessibilityState?.selected === true,
    );
    expect(activeTab).toBeDefined();
    expect(activeTab.findByType("Text").props.children).toBe("行程");
  });
});

describe("RootLayout bootstrap offline cold-start retry", () => {
  const mounted: ReactTestRenderer[] = [];

  afterEach(() => {
    while (mounted.length > 0) {
      const renderer = mounted.pop();
      act(() => {
        renderer?.unmount();
      });
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function flushAsync() {
    for (let i = 0; i < 12; i += 1) {
      await Promise.resolve();
    }
  }

  async function advanceTimerMs(ms: number) {
    for (let left = ms; left > 0; left -= 500) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.min(500, left));
        await flushAsync();
      });
    }
  }

  type TaskHandler = (body: {
    data?: {
      locations?: Array<{
        coords: { latitude: number; longitude: number; accuracy: number | null };
        timestamp: number;
      }>;
    };
    error?: { message: string };
  }) => Promise<void> | void;

  async function mountRealBootstrapApp(options?: {
    initialProvisioned?: boolean;
    initialDriverId?: string;
    initialSessionEpoch?: number;
    listDriverTasks?: () => Promise<Array<Record<string, unknown>>>;
    listShifts?: () => Promise<Array<Record<string, unknown>>>;
    backgroundGranted?: boolean;
    foregroundGranted?: boolean;
  }) {
    vi.resetModules();

    const state = {
      provisioned: options?.initialProvisioned ?? true,
      driverId: options?.initialDriverId ?? "sim-driver-android-1",
      sessionEpoch: options?.initialSessionEpoch ?? 1,
      osUpdatesRunning: false,
      taskDefined: false,
      taskHandler: null as TaskHandler | null,
      appStateListeners: new Set<(next: string) => void>(),
      sessionEpochListeners: new Set<() => void>(),
      cacheClearHandlers: new Set<() => void | Promise<void>>(),
      foregroundGranted: options?.foregroundGranted ?? true,
      backgroundGranted: options?.backgroundGranted ?? true,
      enqueued: [] as Array<Record<string, unknown>>,
    };

    const listDriverTasks = vi.fn(
      options?.listDriverTasks ?? (async () => []),
    );
    const listShifts = vi.fn(options?.listShifts ?? (async () => []));
    const initializeDriverIdentity = vi.fn(async () => {});
    const resetDriverAppToOnboarding = vi.fn();
    const requestForegroundPermissionsAsync = vi.fn(async () => ({
      granted: state.foregroundGranted,
    }));
    const requestBackgroundPermissionsAsync = vi.fn(async () => ({
      granted: state.backgroundGranted,
    }));
    const startLocationUpdatesAsync = vi.fn(async () => {
      state.osUpdatesRunning = true;
    });
    const watchPositionAsync = vi.fn(async () => ({ remove: vi.fn() }));
    const enqueueDriverLocationEvent = vi.fn(
      async (event: Record<string, unknown>) => {
        state.enqueued.push(event);
      },
    );
    const onPushSync = vi.fn(async () => {});
    const onPushIdentitySynced = vi.fn();

    vi.doUnmock("@/lib/driver-identity-bootstrap");
    vi.doUnmock("@/lib/driver-location-heartbeat");
    vi.doUnmock("@/lib/driver-availability-tracking");

    vi.doMock("react-native", () => ({
      AppState: {
        currentState: "active",
        addEventListener: (_type: string, listener: (next: string) => void) => {
          state.appStateListeners.add(listener);
          return { remove: () => state.appStateListeners.delete(listener) };
        },
      },
      Platform: {
        OS: "android",
        select: (obj: Record<string, unknown>) => obj.android ?? obj.default,
      },
      KeyboardAvoidingView: "KeyboardAvoidingView",
      Pressable: "Pressable",
      StyleSheet: { create: <T>(styles: T) => styles },
      Text: "Text",
      View: "View",
    }));

    vi.doMock("expo-location", () => ({
      Accuracy: { Balanced: "balanced" },
      ActivityType: { AutomotiveNavigation: "automotive-navigation" },
      getForegroundPermissionsAsync: async () => ({
        granted: state.foregroundGranted,
      }),
      requestForegroundPermissionsAsync,
      getBackgroundPermissionsAsync: async () => ({
        granted: state.backgroundGranted,
      }),
      requestBackgroundPermissionsAsync,
      hasStartedLocationUpdatesAsync: async () => state.osUpdatesRunning,
      startLocationUpdatesAsync,
      stopLocationUpdatesAsync: vi.fn(async () => {
        state.osUpdatesRunning = false;
      }),
      getLastKnownPositionAsync: async () => null,
      getCurrentPositionAsync: async () => null,
      watchPositionAsync,
    }));

    vi.doMock("expo-task-manager", () => ({
      isTaskDefined: () => state.taskDefined,
      defineTask: (_name: string, handler: TaskHandler) => {
        state.taskDefined = true;
        state.taskHandler = handler;
      },
    }));

    vi.doMock("@/lib/driver-location-offline-queue", () => ({
      enqueueDriverLocationEvent,
      flushDriverLocationQueue: vi.fn(async () => {}),
      initializeDriverLocationOfflineQueue: vi.fn(async () => {}),
    }));

    vi.doMock("@/lib/driver-push-bootstrap", () => ({
      startDriverPushBootstrap: () => ({
        available: true,
        syncSession: onPushSync,
        dispose: vi.fn(),
      }),
    }));

    vi.doMock("@/lib/driver-push-open", () => ({
      startDriverPushOpen: () => ({
        open: vi.fn(),
        identitySynced: onPushIdentitySynced,
        dispose: vi.fn(),
      }),
    }));

    vi.doMock("@/lib/driver-push-foreground", () => ({
      startDriverPushForeground: () => ({
        dispose: vi.fn(),
      }),
    }));

    vi.doMock("@/lib/driver-tracking-recovery", () => ({
      evaluateTrackingRecovery: vi.fn(async () => null),
    }));

    vi.doMock("@/lib/driver-identity-routing", () => ({
      allowUnprovisionedDriverRoute: vi.fn(() => false),
      resetDriverAppToOnboarding,
    }));

    vi.doMock("@/lib/api-client", () => ({
      formatDriverError: (error: unknown, fallback: string) =>
        error instanceof Error ? error.message : fallback,
      sanitizeLogMessage: (message: unknown) =>
        typeof message === "string" ? message : null,
      getDriverClient: () => {
        if (!state.provisioned) {
          throw new Error("Driver identity is not provisioned.");
        }
        return {
          listDriverTasks,
          listShifts,
        };
      },
      getDriverId: () => {
        if (!state.provisioned) {
          throw new Error("Driver identity is not provisioned.");
        }
        return state.driverId;
      },
      getDriverSessionEpoch: () => state.sessionEpoch,
      subscribeDriverSessionEpoch: (listener: () => void) => {
        state.sessionEpochListeners.add(listener);
        return () => state.sessionEpochListeners.delete(listener);
      },
      registerProtectedCacheClearHandler: (
        handler: () => void | Promise<void>,
      ) => {
        state.cacheClearHandlers.add(handler);
        return () => state.cacheClearHandlers.delete(handler);
      },
      getDriverIdentityIssue: () => null,
      initializeDriverIdentity,
      isDriverIdentityProvisioned: () => state.provisioned,
    }));

    const ReactMod = await import("react");
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const { default: RealRootLayout } = await import("../../app/_layout");

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(ReactMod.createElement(RealRootLayout));
      await flushAsync();
    });
    mounted.push(renderer);

    return {
      state,
      renderer,
      heartbeat,
      listDriverTasks,
      listShifts,
      initializeDriverIdentity,
      resetDriverAppToOnboarding,
      requestForegroundPermissionsAsync,
      requestBackgroundPermissionsAsync,
      startLocationUpdatesAsync,
      watchPositionAsync,
      enqueueDriverLocationEvent,
      onPushSync,
      onPushIdentitySynced,
      emitForeground: async () => {
        await act(async () => {
          for (const listener of [...state.appStateListeners]) {
            listener("active");
          }
          await flushAsync();
        });
      },
      emitLocation: async (
        latitude: number,
        longitude: number,
        timestamp: number,
      ) => {
        await state.taskHandler?.({
          data: {
            locations: [
              {
                coords: { latitude, longitude, accuracy: 5 },
                timestamp,
              },
            ],
          },
        });
        await flushAsync();
      },
    };
  }

  it("retries offline cold-start bootstrap within the 75s recovery window so both offline moves enqueue after immediate foreground disconnect", async () => {
    vi.useFakeTimers();
    const baseTime = Date.parse("2026-12-27T19:16:23.000Z");
    vi.setSystemTime(baseTime);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    let online = false;
    const app = await mountRealBootstrapApp({
      listDriverTasks: async () => {
        if (!online) {
          throw new Error("Network request failed");
        }
        return [
          {
            taskId: "sim-task-android-1",
            driverId: "sim-driver-android-1",
            vehicleId: "SIM-0001",
            status: "on_trip",
          },
        ];
      },
    });

    // Cold start happened offline: transportMode stays "none".
    expect(app.listDriverTasks).toHaveBeenCalledTimes(1);
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();

    // Mirror system_ended_offline recovery: network returns for 75 seconds.
    online = true;
    await advanceTimerMs(75_000);

    expect(app.listDriverTasks.mock.calls.length).toBeGreaterThan(1);
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");

    // Mirror force_stopped: foreground immediately goes offline again.
    online = false;
    await app.emitForeground();
    await flushAsync();

    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");

    // Deliver two offline moves spaced 32s apart (place 20 and place 21).
    await app.emitLocation(25.033, 121.56, baseTime + 86_000);
    await app.emitLocation(25.033, 121.563, baseTime + 118_000);

    expect(app.state.enqueued).toHaveLength(2);
    expect(app.state.enqueued).toEqual([
      expect.objectContaining({
        taskId: "sim-task-android-1",
        workState: "on_trip",
        lat: 25.033,
        lng: 121.56,
      }),
      expect.objectContaining({
        taskId: "sim-task-android-1",
        workState: "on_trip",
        lat: 25.033,
        lng: 121.563,
      }),
    ]);
  });

  it("stops retrying after bounded attempts while continuously offline until the next periodic sync", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { DRIVER_BOOTSTRAP_RETRY_DELAYS_MS } = await import(
      "../../app/_layout"
    );

    const app = await mountRealBootstrapApp({
      listDriverTasks: async () => {
        throw new Error("Network request failed");
      },
    });

    expect(app.listDriverTasks).toHaveBeenCalledTimes(1);

    const totalRetryWindowMs = DRIVER_BOOTSTRAP_RETRY_DELAYS_MS.reduce(
      (sum, ms) => sum + ms,
      0,
    );
    await advanceTimerMs(totalRetryWindowMs + 60_000);

    const expectedAfterBudget = 1 + DRIVER_BOOTSTRAP_RETRY_DELAYS_MS.length;
    expect(app.listDriverTasks).toHaveBeenCalledTimes(expectedAfterBudget);

    // Waiting further (still below 10m periodic interval) must not retry again.
    await advanceTimerMs(5 * 60_000);
    expect(app.listDriverTasks).toHaveBeenCalledTimes(expectedAfterBudget);

    // Regular 10-minute periodic revalidation still fires on schedule.
    await advanceTimerMs(10 * 60_000);
    expect(app.listDriverTasks.mock.calls.length).toBeGreaterThan(
      expectedAfterBudget,
    );
  });

  it("clears pending retries once a retry succeeds", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    let calls = 0;
    const app = await mountRealBootstrapApp({
      listDriverTasks: async () => {
        calls += 1;
        if (calls <= 2) {
          throw new Error("Network request failed");
        }
        return [
          {
            taskId: "task-recovered",
            driverId: "sim-driver-android-1",
            vehicleId: "SIM-0001",
            status: "on_trip",
          },
        ];
      },
    });

    expect(calls).toBe(1);
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();

    // First retry (2s) fails, second retry (4s) succeeds.
    await advanceTimerMs(2_000);
    expect(calls).toBe(2);
    await advanceTimerMs(4_000);
    expect(calls).toBe(3);
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");

    // No further retries fire during the next 2 minutes.
    await advanceTimerMs(120_000);
    expect(calls).toBe(3);
  });

  it("serializes and deduplicates rapid foreground re-entries without parallel syncs", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let activeCalls = 0;
    let maxConcurrentCalls = 0;
    const resolvers: Array<() => void> = [];

    const app = await mountRealBootstrapApp({
      listDriverTasks: async () => {
        activeCalls += 1;
        maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
        try {
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          throw new Error("Network request failed");
        } finally {
          activeCalls -= 1;
        }
      },
    });

    expect(app.listDriverTasks).toHaveBeenCalledTimes(1);
    // Burst of foreground events while startup sync is still in flight.
    await app.emitForeground();
    await app.emitForeground();
    await app.emitForeground();
    expect(app.listDriverTasks).toHaveBeenCalledTimes(1);

    // Resolve startup; exactly one coalesced follow-up runs.
    await act(async () => {
      resolvers.shift()?.();
      await flushAsync();
    });
    expect(app.listDriverTasks).toHaveBeenCalledTimes(2);

    // Resolve follow-up; no extra parallel calls happened.
    await act(async () => {
      resolvers.shift()?.();
      await flushAsync();
    });
    expect(maxConcurrentCalls).toBe(1);
    expect(app.listDriverTasks).toHaveBeenCalledTimes(2);
  });

  it("cancels stale retries, suppresses old-driver callbacks, and runs an independent sync for the new driver when identity switches", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    let resolveFirst!: (rows: Array<Record<string, unknown>>) => void;
    let callCount = 0;
    const app = await mountRealBootstrapApp({
      initialDriverId: "driver-a",
      initialSessionEpoch: 1,
      listDriverTasks: () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        if (callCount === 2) {
          return Promise.resolve([
            {
              taskId: "task-driver-b",
              driverId: "driver-b",
              vehicleId: "VEH-B",
              status: "on_trip",
            },
          ]);
        }
        if (callCount === 3) {
          return Promise.reject(new Error("Network request failed"));
        }
        return Promise.resolve([]);
      },
    });

    expect(callCount).toBe(1);
    app.onPushSync.mockClear();
    app.onPushIdentitySynced.mockClear();

    // Switch identity to Driver B while Driver A's startup sync is still in flight.
    await act(async () => {
      app.state.driverId = "driver-b";
      app.state.sessionEpoch = 2;
      for (const listener of [...app.state.sessionEpochListeners]) {
        listener();
      }
      await flushAsync();
    });

    // Driver A is still in flight, so Driver B waits for it to settle before syncing.
    expect(app.onPushSync).not.toHaveBeenCalled();
    expect(app.onPushIdentitySynced).not.toHaveBeenCalled();

    // Driver A's late response resolves with an active task — A is ignored and B runs its own sync immediately.
    await act(async () => {
      resolveFirst([
        {
          taskId: "task-driver-a",
          driverId: "driver-a",
          vehicleId: "VEH-A",
          status: "on_trip",
        },
      ]);
      await flushAsync();
    });

    expect(callCount).toBe(2);
    expect(app.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-driver-b");
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(app.onPushSync).toHaveBeenCalledTimes(1);
    expect(app.onPushIdentitySynced).toHaveBeenCalledTimes(1);

    // Driver B's foreground sync fails and schedules a retry, then switches to Driver C before retry fires.
    await app.emitForeground();
    expect(callCount).toBe(3);

    await act(async () => {
      app.state.driverId = "driver-c";
      app.state.sessionEpoch = 3;
      for (const listener of [...app.state.sessionEpochListeners]) {
        listener();
      }
      await flushAsync();
    });

    // Driver C performs one independent fresh sync; Driver B's retry does not leak over the next 120s.
    expect(callCount).toBe(4);
    expect(app.heartbeat.getActiveDriverHeartbeatTaskId()).toBeNull();
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();

    await advanceTimerMs(120_000);
    expect(callCount).toBe(4);
  });

  it("cancels pending retries immediately on logout/cache clear and unmount", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const logoutApp = await mountRealBootstrapApp({
      listDriverTasks: async () => {
        throw new Error("Network request failed");
      },
    });

    expect(logoutApp.listDriverTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      logoutApp.state.provisioned = false;
      for (const handler of [...logoutApp.state.cacheClearHandlers]) {
        await handler();
      }
      await flushAsync();
    });

    await advanceTimerMs(120_000);
    expect(logoutApp.listDriverTasks).toHaveBeenCalledTimes(1);

    // Unmount cancellation check.
    const unmountApp = await mountRealBootstrapApp({
      listDriverTasks: async () => {
        throw new Error("Network request failed");
      },
    });
    expect(unmountApp.listDriverTasks).toHaveBeenCalledTimes(1);

    act(() => {
      unmountApp.renderer.unmount();
    });
    mounted.pop();

    await advanceTimerMs(120_000);
    expect(unmountApp.listDriverTasks).toHaveBeenCalledTimes(1);
  });

  it("does not retry when ineligible (off shift or permission denied) and never prompts for permissions", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // Off shift: no active task, no active shift -> no retry.
    const offShiftApp = await mountRealBootstrapApp({
      listDriverTasks: async () => [],
      listShifts: async () => [],
    });
    expect(offShiftApp.listDriverTasks).toHaveBeenCalledTimes(1);
    expect(offShiftApp.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(offShiftApp.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    await advanceTimerMs(120_000);
    expect(offShiftApp.listDriverTasks).toHaveBeenCalledTimes(1);

    // On shift with background permission denied -> no retry, no prompt.
    const deniedApp = await mountRealBootstrapApp({
      listDriverTasks: async () => [],
      listShifts: async () => [{ status: "active" }],
      backgroundGranted: false,
    });
    expect(deniedApp.listDriverTasks).toHaveBeenCalledTimes(1);
    expect(deniedApp.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(deniedApp.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    await advanceTimerMs(120_000);
    expect(deniedApp.listDriverTasks).toHaveBeenCalledTimes(1);
  });

  it("F3: keeps automatic retries and foreground callbacks read-only when background permission is denied", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    let taskCallCount = 0;
    const app = await mountRealBootstrapApp({
      foregroundGranted: true,
      backgroundGranted: false,
      listDriverTasks: async () => {
        taskCallCount += 1;
        if (taskCallCount === 1) {
          throw new Error("Network request failed");
        }
        return [
          {
            taskId: "task-f3",
            driverId: "sim-driver-android-1",
            vehicleId: "VEH-F3",
            status: "on_trip",
          },
        ];
      },
    });

    let bgRequestCount = 0;
    app.requestBackgroundPermissionsAsync.mockImplementation(async () => {
      bgRequestCount += 1;
      if (bgRequestCount <= 4) {
        for (const listener of [...app.state.appStateListeners]) {
          listener("background");
        }
        for (const listener of [...app.state.appStateListeners]) {
          listener("active");
        }
      }
      return { granted: false };
    });

    await advanceTimerMs(5_000);

    expect({
      taskCalls: app.listDriverTasks.mock.calls.length,
      fgCalls: app.requestForegroundPermissionsAsync.mock.calls.length,
      bgCalls: app.requestBackgroundPermissionsAsync.mock.calls.length,
    }).toEqual({
      taskCalls: 2,
      fgCalls: 0,
      bgCalls: 0,
    });
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(app.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-f3");
    expect(app.watchPositionAsync).toHaveBeenCalled();
    expect(app.startLocationUpdatesAsync).not.toHaveBeenCalled();

    // Explicit foreground callback stays read-only and does not trigger prompts or retry loops.
    await app.emitForeground();
    await advanceTimerMs(120_000);

    expect({
      taskCalls: app.listDriverTasks.mock.calls.length,
      fgCalls: app.requestForegroundPermissionsAsync.mock.calls.length,
      bgCalls: app.requestBackgroundPermissionsAsync.mock.calls.length,
    }).toEqual({
      taskCalls: 3,
      fgCalls: 0,
      bgCalls: 0,
    });
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(app.startLocationUpdatesAsync).not.toHaveBeenCalled();
  });

  it("F3: keeps automatic bootstrap read-only when foreground permission is denied on an active task", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    const app = await mountRealBootstrapApp({
      foregroundGranted: false,
      backgroundGranted: false,
      listDriverTasks: async () => [
        {
          taskId: "task-f3-no-fg",
          driverId: "sim-driver-android-1",
          vehicleId: "VEH-F3",
          status: "on_trip",
        },
      ],
    });

    await advanceTimerMs(120_000);

    expect({
      taskCalls: app.listDriverTasks.mock.calls.length,
      fgCalls: app.requestForegroundPermissionsAsync.mock.calls.length,
      bgCalls: app.requestBackgroundPermissionsAsync.mock.calls.length,
    }).toEqual({
      taskCalls: 1,
      fgCalls: 0,
      bgCalls: 0,
    });
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(app.watchPositionAsync).not.toHaveBeenCalled();
    expect(app.startLocationUpdatesAsync).not.toHaveBeenCalled();
  });

  it("F3: explicit active authorization still prompts once without looping on AppState pause/resume", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    const task = {
      taskId: "task-f3-explicit",
      driverId: "sim-driver-android-1",
      vehicleId: "VEH-F3",
      status: "on_trip",
    };
    const app = await mountRealBootstrapApp({
      foregroundGranted: true,
      backgroundGranted: false,
      listDriverTasks: async () => [task],
    });

    expect(app.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");

    app.requestBackgroundPermissionsAsync.mockImplementation(async () => {
      for (const listener of [...app.state.appStateListeners]) {
        listener("background");
      }
      for (const listener of [...app.state.appStateListeners]) {
        listener("active");
      }
      return { granted: false };
    });

    await act(async () => {
      const result = await app.heartbeat.syncDriverLocationHeartbeat(task);
      expect(result.status).toBe("active");
      await flushAsync();
    });
    await advanceTimerMs(5_000);

    expect(app.requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(app.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(app.watchPositionAsync).toHaveBeenCalled();
    expect(app.startLocationUpdatesAsync).not.toHaveBeenCalled();
  });

  async function mountRealSessionBootstrapApp(options: {
    signedInAs?: "a" | "b";
    hasStartedLocationUpdatesAsync?: () => Promise<boolean>;
    onTasks: (auth: string | null) => Response | Promise<Response>;
  }) {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    vi.resetModules();
    (globalThis as { __DEV__?: boolean }).__DEV__ = false;

    const makeSession = (name: "a" | "b") => ({
      accessToken: `access-${name}`,
      refreshToken: `refresh-${name}`,
      tokenType: "Bearer" as const,
      expiresIn: "900",
      refreshExpiresIn: "2592000",
      driverId: `drv-${name}`,
      deviceId: "device-shared",
      bindingId: `binding-${name}`,
      issuedAt: "2026-12-22T00:00:00.000Z",
      identity: {
        actorType: "driver_user" as const,
        actorId: `drv-${name}`,
        tenantId: null,
        realm: "driver" as const,
        authMode: "jwt_bearer" as const,
        roleFamilies: ["driver"],
        roles: ["driver"],
        scopes: ["driver:read", "driver:write"],
        supportedExecutionModes: ["supervisor_managed_execution"],
      },
    });

    const jsonResponse = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    const store = new Map<string, string>();
    if (options.signedInAs) {
      store.set(
        "drts.driver.session",
        JSON.stringify(makeSession(options.signedInAs)),
      );
    }

    const dir = mkdtempSync(join(tmpdir(), "driver-f2-root-"));
    const services = join(dir, "google-services.json");
    writeFileSync(
      services,
      JSON.stringify({
        project_info: { project_id: "synthetic", project_number: "1" },
        client: [
          {
            client_info: {
              mobilesdk_app_id: "synthetic",
              android_client_info: {
                package_name: "com.cctechsupport.drts.driver",
              },
            },
            api_key: [{ current_key: "synthetic" }],
          },
        ],
      }),
    );

    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", services);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", "");
    const { default: driverAppConfig } = await import("../../app.config");
    const expoConfig = driverAppConfig();

    const router = {
      canDismiss: () => false,
      dismissAll: vi.fn(),
      replace: vi.fn(),
      push: vi.fn(),
      back: vi.fn(),
    };

    vi.doUnmock("@/lib/api-client");
    vi.doUnmock("@/lib/driver-push-bootstrap");
    vi.doUnmock("@/lib/driver-push-open");
    vi.doUnmock("@/lib/driver-push-foreground");
    vi.doUnmock("@/lib/driver-identity-bootstrap");
    vi.doUnmock("@/lib/driver-location-heartbeat");
    vi.doUnmock("@/lib/driver-availability-tracking");
    vi.doUnmock("@/lib/driver-identity-routing");
    vi.doUnmock("@/lib/driver-tracking-recovery");

    vi.doMock("react-native", () => ({
      ...Object.fromEntries(
        [
          "ActivityIndicator",
          "Image",
          "KeyboardAvoidingView",
          "Modal",
          "Pressable",
          "SafeAreaView",
          "ScrollView",
          "Switch",
          "Text",
          "TextInput",
          "TouchableOpacity",
          "View",
        ].map((name) => [name, name]),
      ),
      Alert: { alert: vi.fn() },
      AppState: {
        currentState: "active",
        addEventListener: () => ({ remove: () => undefined }),
      },
      Linking: { canOpenURL: async () => true, openURL: vi.fn() },
      NativeModules: {},
      PanResponder: { create: () => ({ panHandlers: {} }) },
      PermissionsAndroid: {
        PERMISSIONS: { POST_NOTIFICATIONS: "POST_NOTIFICATIONS" },
        RESULTS: { GRANTED: "granted", DENIED: "denied" },
        check: async () => true,
        request: async () => "granted",
      },
      Platform: {
        OS: "android",
        Version: 34,
        select: (obj: Record<string, unknown>) => obj.android ?? obj.default,
      },
      StyleSheet: { create: <T,>(styles: T) => styles, absoluteFillObject: {} },
      TurboModuleRegistry: { get: () => null },
      UIManager: { hasViewManagerConfig: () => false },
      Vibration: { vibrate: vi.fn() },
    }));
    vi.doMock("expo-constants", () => ({ default: { expoConfig } }));
    vi.doMock("expo-secure-store", () => ({
      getItemAsync: async (key: string) => store.get(key) ?? null,
      setItemAsync: async (key: string, value: string) => {
        store.set(key, value);
      },
      deleteItemAsync: async (key: string) => {
        store.delete(key);
      },
    }));
    vi.doMock("expo-image-picker", () => ({}));
    vi.doMock("expo-linking", () => ({ openURL: vi.fn() }));
    vi.doMock("expo-location", () => ({
      Accuracy: { Balanced: 3, High: 4 },
      ActivityType: { AutomotiveNavigation: "automotive-navigation" },
      getForegroundPermissionsAsync: async () => ({ granted: true }),
      requestForegroundPermissionsAsync: async () => ({ granted: true }),
      getBackgroundPermissionsAsync: async () => ({ granted: true }),
      requestBackgroundPermissionsAsync: async () => ({ granted: true }),
      hasStartedLocationUpdatesAsync:
        options.hasStartedLocationUpdatesAsync ?? (async () => false),
      startLocationUpdatesAsync: vi.fn(async () => {}),
      stopLocationUpdatesAsync: vi.fn(async () => {}),
      getLastKnownPositionAsync: async () => null,
      getCurrentPositionAsync: async () => null,
      watchPositionAsync: vi.fn(async () => ({ remove: vi.fn() })),
    }));
    vi.doMock("expo-task-manager", () => ({
      isTaskDefined: () => true,
      defineTask: vi.fn(),
    }));
    vi.doMock("expo-sqlite", () => ({
      openDatabaseAsync: async () => ({
        execAsync: async () => undefined,
        runAsync: async () => ({ changes: 0 }),
        getAllAsync: async () => [],
        getFirstAsync: async () => null,
        withTransactionAsync: async (run: () => Promise<void>) => run(),
      }),
    }));
    vi.doMock("react-native-maps", () => ({
      default: "MapView",
      Marker: "Marker",
      PROVIDER_GOOGLE: "google",
    }));
    vi.doMock("react-native-reanimated", () => ({}));
    vi.doMock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
    vi.doMock("react-native-safe-area-context", async () => ({
      SafeAreaInsetsContext: (await import("react")).createContext(null),
      useSafeAreaInsets: () => ({ bottom: 0, top: 0, left: 0, right: 0 }),
    }));
    vi.doMock("expo-status-bar", () => ({ StatusBar: "StatusBar" }));
    vi.doMock("@react-navigation/native", () => ({
      ThemeProvider: (props: { children?: React.ReactNode }) => props.children,
    }));
    vi.doMock("expo-router", () => ({
      Redirect: "Redirect",
      Tabs: Object.assign(() => null, { Screen: "TabScreen" }),
      useFocusEffect: () => undefined,
      useLocalSearchParams: () => ({}),
      useRouter: () => router,
      useSegments: () => ["index"],
    }));
    vi.doMock("@react-native-firebase/messaging", () => ({
      AuthorizationStatus: { NOT_DETERMINED: -1, DENIED: 0, AUTHORIZED: 1 },
      getMessaging: () => ({}),
      getToken: async () => "synthetic-push-token",
      deleteToken: async () => undefined,
      onTokenRefresh: () => () => undefined,
      hasPermission: async () => 1,
      requestPermission: async () => 1,
      isDeviceRegisteredForRemoteMessages: () => true,
      registerDeviceForRemoteMessages: async () => undefined,
      getInitialNotification: async () => null,
      onNotificationOpenedApp: () => () => undefined,
      onMessage: () => () => undefined,
    }));

    const requests: Array<{
      method: string;
      path: string;
      auth: string | null;
    }> = [];
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      requests.push({ method: init?.method ?? "GET", path: pathname, auth });
      if (pathname === "/api/auth/driver/device/register") {
        return jsonResponse(201, { data: makeSession("b") });
      }
      if (pathname === "/api/driver/tasks") {
        return options.onTasks(auth);
      }
      return jsonResponse(200, { data: [] });
    });

    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation(() => undefined);
    }

    const ReactMod = await import("react");
    const [layout, api, heartbeat] = await Promise.all([
      import("../../app/_layout"),
      import("../../lib/api-client"),
      import("../../lib/driver-location-heartbeat"),
    ]);

    const settleReal = async () => {
      await act(async () => {
        for (let n = 0; n < 20; n += 1) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      });
    };

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(ReactMod.createElement(layout.default));
    });
    mounted.push(renderer);
    await settleReal();

    return {
      api,
      heartbeat,
      requests,
      router,
      settleReal,
      cleanup: () => {
        rmSync(dir, { recursive: true, force: true });
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      },
    };
  }

  it("F2: syncs Driver B tasks, push device, and heartbeat when activation completes during unprovisioned startup stop", async () => {
    let resolvePaused!: (value: boolean) => void;
    const paused = new Promise<boolean>((resolve) => {
      resolvePaused = resolve;
    });
    const env = await mountRealSessionBootstrapApp({
      hasStartedLocationUpdatesAsync: () => paused,
      onTasks: (auth) =>
        new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-b"
                ? [
                    {
                      taskId: "task-driver-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-B",
                      status: "on_trip",
                    },
                  ]
                : [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });

    try {
      const outcome = await env.api.activateDriverDevice("simulated");
      expect(outcome).toBe("activated");

      resolvePaused(false);
      await env.settleReal();

      expect(
        env.requests.filter(
          (r) =>
            r.method === "GET" &&
            r.path === "/api/driver/tasks" &&
            r.auth === "Bearer access-b",
        ),
      ).toHaveLength(1);
      expect(
        env.requests.filter(
          (r) =>
            r.method === "POST" &&
            r.path === "/api/driver/profile/push-devices" &&
            r.auth === "Bearer access-b",
        ),
      ).toHaveLength(1);
      expect(env.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
      expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe(
        "task-driver-b",
      );
      expect(env.router.replace).not.toHaveBeenCalled();
    } finally {
      env.cleanup();
    }
  });

  it("F2: syncs Driver B tasks, push device, and heartbeat when switching A -> B during A's initial task fetch", async () => {
    let resolveFirstTasks!: (response: Response) => void;
    const firstTasks = new Promise<Response>((resolve) => {
      resolveFirstTasks = resolve;
    });
    let firstCall = true;
    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      onTasks: (auth) => {
        if (firstCall) {
          firstCall = false;
          return firstTasks;
        }
        return new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-b"
                ? [
                    {
                      taskId: "task-driver-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-B",
                      status: "on_trip",
                    },
                  ]
                : [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      await env.api.clearDriverProvisioning();
      await env.api.registerDriverDevice("012345", "0912345678");
      await env.settleReal();

      resolveFirstTasks(
        new Response(
          JSON.stringify({
            data: [
              {
                taskId: "task-driver-a",
                driverId: "drv-a",
                vehicleId: "VEH-A",
                status: "on_trip",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await env.settleReal();

      expect(
        env.requests.filter(
          (r) =>
            r.method === "GET" &&
            r.path === "/api/driver/tasks" &&
            r.auth === "Bearer access-b",
        ),
      ).toHaveLength(1);
      expect(
        env.requests.filter(
          (r) =>
            r.method === "POST" &&
            r.path === "/api/driver/profile/push-devices" &&
            r.auth === "Bearer access-b",
        ),
      ).toHaveLength(1);
      expect(env.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
      expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe(
        "task-driver-b",
      );
    } finally {
      env.cleanup();
    }
  });
});
