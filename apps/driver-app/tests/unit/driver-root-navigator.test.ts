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
    const getCurrentPositionAsync = vi.fn(async () => null);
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
      getCurrentPositionAsync,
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
      getCurrentPositionAsync,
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
    useRealSqlite?: boolean;
    captureTaskHandler?: boolean;
    sharedStore?: Map<string, string>;
    sharedSqliteDb?: import("node:sqlite").DatabaseSync;
    onSecureStoreGet?: (
      key: string,
      value: string | null,
    ) => Promise<string | null>;
    onRegister?: (body?: unknown) => "a" | "b";
    hasStartedLocationUpdatesAsync?: () => Promise<boolean>;
    getLastKnownPositionAsync?: () => Promise<Record<string, unknown> | null>;
    getCurrentPositionAsync?: (
      options?: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>;
    watchPositionAsync?: (
      options: Record<string, unknown>,
      callback: (position: Record<string, unknown>) => void,
    ) => Promise<{ remove: () => void }>;
    onTasks: (auth: string | null) => Response | Promise<Response>;
    onLocationBatch?: (
      auth: string | null,
      body: { items?: Array<Record<string, unknown>> },
    ) => Response | Promise<Response>;
  }) {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { DatabaseSync } = await import("node:sqlite");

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

    const store = options.sharedStore ?? new Map<string, string>();
    if (!store.has("drts.driver.deviceId")) {
      store.set("drts.driver.deviceId", "device-shared");
    }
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
    if (options.useRealSqlite) {
      vi.doUnmock("@/lib/driver-location-offline-queue");
    }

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
      getItemAsync: async (key: string) => {
        const value = store.get(key) ?? null;
        return options.onSecureStoreGet
          ? options.onSecureStoreGet(key, value)
          : value;
      },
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
      getLastKnownPositionAsync:
        options.getLastKnownPositionAsync ?? (async () => null),
      getCurrentPositionAsync:
        options.getCurrentPositionAsync ?? (async () => null),
      watchPositionAsync:
        options.watchPositionAsync ??
        vi.fn(async () => ({ remove: vi.fn() })),
    }));
    let taskDefined = !options.captureTaskHandler;
    let capturedTaskHandler:
      | ((body: {
          data?: { locations?: Array<Record<string, unknown>> };
          error?: { message: string };
        }) => Promise<void>)
      | null = null;
    vi.doMock("expo-task-manager", () => ({
      isTaskDefined: () => taskDefined,
      defineTask: vi.fn(
        (
          _name: string,
          handler: (body: {
            data?: { locations?: Array<Record<string, unknown>> };
            error?: { message: string };
          }) => Promise<void>,
        ) => {
          taskDefined = true;
          capturedTaskHandler = handler;
        },
      ),
    }));
    let sqliteDb: InstanceType<typeof DatabaseSync> | null = null;
    vi.doMock("expo-sqlite", () => ({
      openDatabaseAsync: async () => {
        if (!options.useRealSqlite) {
          return {
            execAsync: async () => undefined,
            runAsync: async () => ({ changes: 0 }),
            getAllAsync: async () => [],
            getFirstAsync: async () => null,
            withTransactionAsync: async (run: () => Promise<void>) => run(),
          };
        }
        const database = options.sharedSqliteDb ?? new DatabaseSync(":memory:");
        sqliteDb = database;
        return {
          closeAsync: async () => {
            if (!options.sharedSqliteDb) {
              database.close();
            }
            if (sqliteDb === database) {
              sqliteDb = null;
            }
          },
          execAsync: async (sql: string) => database.exec(sql),
          runAsync: async (sql: string, args: unknown[] = []) =>
            database.prepare(sql).run(...(args as never[])),
          getAllAsync: async (sql: string, args: unknown[] = []) =>
            database.prepare(sql).all(...(args as never[])),
          getFirstAsync: async (sql: string, args: unknown[] = []) =>
            database.prepare(sql).get(...(args as never[])) ?? null,
          withTransactionAsync: async (run: () => Promise<void>) => {
            database.exec("BEGIN");
            try {
              await run();
              database.exec("COMMIT");
            } catch (error) {
              database.exec("ROLLBACK");
              throw error;
            }
          },
        };
      },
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
      body?: unknown;
    }> = [];
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      const parsedBody =
        typeof init?.body === "string" && init.body.length > 0
          ? JSON.parse(init.body)
          : undefined;
      requests.push({
        method: init?.method ?? "GET",
        path: pathname,
        auth,
        body: parsedBody,
      });
      if (pathname === "/api/auth/driver/device/register") {
        const nextUser = options.onRegister ? options.onRegister(parsedBody) : "b";
        return jsonResponse(201, { data: makeSession(nextUser) });
      }
      if (pathname === "/api/auth/driver/device/revoke") {
        return jsonResponse(200, { data: { revoked: true } });
      }
      if (pathname === "/api/driver/tasks") {
        return options.onTasks(auth);
      }
      if (pathname === "/api/driver/location-heartbeats/batch") {
        if (options.onLocationBatch) {
          return options.onLocationBatch(
            auth,
            (parsedBody ?? {}) as { items?: Array<Record<string, unknown>> },
          );
        }
        const items =
          (parsedBody as { items?: Array<{ eventId: string }> } | undefined)
            ?.items ?? [];
        return jsonResponse(200, {
          data: {
            items: items.map((item) => ({
              eventId: item.eventId,
              accepted: true,
              duplicate: false,
              currentLocationUpdated: true,
              serverReceivedAt: new Date().toISOString(),
            })),
          },
        });
      }
      return jsonResponse(200, { data: [] });
    });

    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation(() => undefined);
    }

    const ReactMod = await import("react");
    const [layout, api, heartbeat, offlineQueue] = await Promise.all([
      import("../../app/_layout"),
      import("../../lib/api-client"),
      import("../../lib/driver-location-heartbeat"),
      options.useRealSqlite
        ? import("../../lib/driver-location-offline-queue")
        : Promise.resolve(null),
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
      offlineQueue,
      requests,
      router,
      settleReal,
      getTaskHandler: () => capturedTaskHandler,
      getSqliteRows: () =>
        sqliteDb
          ? sqliteDb
              .prepare(
                "SELECT event_id, sequence_no, status, payload_json FROM pending_location_events ORDER BY sequence_no",
              )
              .all()
          : [],
      cleanup: async () => {
        if (offlineQueue) {
          await offlineQueue.__resetDriverLocationOfflineQueueForTests();
        }
        if (sqliteDb && !options.sharedSqliteDb) {
          sqliteDb.close();
          sqliteDb = null;
        }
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

      await vi.waitFor(
        () => {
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
          expect(env.heartbeat.getActiveDriverHeartbeatWorkState()).toBe(
            "on_trip",
          );
          expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe(
            "task-driver-b",
          );
        },
        { timeout: 2_000 },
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

      await vi.waitFor(
        () => {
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
          expect(env.heartbeat.getActiveDriverHeartbeatWorkState()).toBe(
            "on_trip",
          );
          expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe(
            "task-driver-b",
          );
        },
        { timeout: 2_000 },
      );
    } finally {
      await env.cleanup();
    }
  });

  it("P1-1: does not attribute Driver A's stale in-memory location to Driver B when B has no fix", async () => {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });

    let phase: "a" | "b" = "a";
    let resolveQueuedA!: () => void;
    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      useRealSqlite: true,
      getLastKnownPositionAsync: async () => null,
      getCurrentPositionAsync: async () => {
        if (phase === "a") {
          return {
            coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
            timestamp: Date.now(),
          };
        }
        throw new Error("GPS unavailable");
      },
      onTasks: (auth) =>
        new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-a"
                ? [
                    {
                      taskId: "task-a",
                      driverId: "drv-a",
                      vehicleId: "VEH-a",
                      status: "on_trip",
                    },
                  ]
                : [
                    {
                      taskId: "task-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-b",
                      status: "on_trip",
                    },
                  ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (auth, body) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        if (auth === "Bearer access-a") {
          resolveQueuedA?.();
        }
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      await new Promise<void>((resolve) => {
        if (batchCalls.some((c) => c.auth === "Bearer access-a")) {
          resolve();
        } else {
          resolveQueuedA = resolve;
        }
      });
      await env.settleReal();
      expect(
        batchCalls.filter((c) => c.auth === "Bearer access-a"),
      ).toHaveLength(1);
      expect(batchCalls[0]!.items[0]).toMatchObject({
        driverId: "drv-a",
        taskId: "task-a",
        vehicleId: "VEH-a",
        lat: 25.033,
        lng: 121.56,
      });

      await env.api.revokeDriverDeviceBinding();
      phase = "b";
      vi.setSystemTime(startTime + 120_000);
      await env.api.registerDriverDevice("012345", "0912345678");
      await env.settleReal();

      expect(
        batchCalls.filter((c) => c.auth === "Bearer access-b"),
      ).toHaveLength(0);
      expect(env.heartbeat.getLatestDriverLocationUpdate()).toBeNull();
    } finally {
      await env.cleanup();
    }
  });

  it("P1-1 control: Driver B with a fresh fix sends only B's position and preserves unacked A queue rows", async () => {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });

    let phase: "a" | "b" = "a";
    let failABatch = true;
    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      useRealSqlite: true,
      getLastKnownPositionAsync: async () => null,
      getCurrentPositionAsync: async () => {
        if (phase === "a") {
          return {
            coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
            timestamp: Date.now(),
          };
        }
        return {
          coords: { latitude: 25.033, longitude: 121.563, accuracy: 5 },
          timestamp: Date.now(),
        };
      },
      onTasks: (auth) =>
        new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-a"
                ? [
                    {
                      taskId: "task-a",
                      driverId: "drv-a",
                      vehicleId: "VEH-a",
                      status: "on_trip",
                    },
                  ]
                : [
                    {
                      taskId: "task-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-b",
                      status: "on_trip",
                    },
                  ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (auth, body) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        if (auth === "Bearer access-a" && failABatch) {
          return new Response(
            JSON.stringify({ error: { code: "TEMPORARY", message: "offline" } }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      await env.settleReal();
      const queuedBeforeSwitch = env.getSqliteRows();
      expect(queuedBeforeSwitch.length).toBeGreaterThanOrEqual(1);
      const aEventId = String(queuedBeforeSwitch[0]!.event_id);

      await env.api.revokeDriverDeviceBinding();
      failABatch = false;
      phase = "b";
      vi.setSystemTime(startTime + 120_000);
      await env.api.registerDriverDevice("012345", "0912345678");
      await env.settleReal();

      const bItems = batchCalls
        .filter((c) => c.auth === "Bearer access-b")
        .flatMap((c) => c.items);
      expect(bItems.every((item) => item.driverId === "drv-b")).toBe(true);
      expect(bItems).toEqual([
        expect.objectContaining({
          driverId: "drv-b",
          taskId: "task-b",
          vehicleId: "VEH-b",
          lat: 25.033,
          lng: 121.563,
          recordedAt: new Date(startTime + 120_000).toISOString(),
        }),
      ]);
      // Unacked A event was preserved in SQLite (never sent under Driver B's token).
      expect(bItems.some((item) => item.eventId === aEventId)).toBe(false);
      expect(
        env.getSqliteRows().some((row) => String(row.event_id) === aEventId),
      ).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it("P1-2 overlap: syncs Driver B when logout cleanup pauses in hasStartedLocationUpdatesAsync during A's initial task fetch", async () => {
    let resolveFirstTasks!: (response: Response) => void;
    const firstTasks = new Promise<Response>((resolve) => {
      resolveFirstTasks = resolve;
    });
    let resolveStopCheck!: (value: boolean) => void;
    const stopCheckPaused = new Promise<boolean>((resolve) => {
      resolveStopCheck = resolve;
    });
    let stopCheckStarted!: () => void;
    const stopCheckReady = new Promise<void>((resolve) => {
      stopCheckStarted = resolve;
    });
    let firstTasksCall = true;
    let firstStopCheck = true;

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      hasStartedLocationUpdatesAsync: async () => {
        if (firstStopCheck) {
          firstStopCheck = false;
          stopCheckStarted();
          return stopCheckPaused;
        }
        return false;
      },
      onTasks: (auth) => {
        if (firstTasksCall) {
          firstTasksCall = false;
          return firstTasks;
        }
        return new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-b"
                ? [
                    {
                      taskId: "task-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-b",
                      status: "on_trip",
                    },
                  ]
                : [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    // A screen registered after the native heartbeat must clear A's data
    // before B can sign in, even while Android is still stopping updates.
    const clearedUnder: Array<string | null> = [];
    const unregister = env.api.registerProtectedCacheClearHandler(() => {
      clearedUnder.push(
        env.api.isDriverIdentityProvisioned() ? env.api.getDriverId() : null,
      );
    });
    try {
      const revoking = env.api.revokeDriverDeviceBinding();
      await stopCheckReady;
      expect(env.api.isDriverIdentityProvisioned()).toBe(false);

      const outcome = await env.api.activateDriverDevice("simulated");
      expect(outcome).toBe("activated");

      resolveStopCheck(false);
      await revoking;
      expect(clearedUnder).toEqual([null]);

      resolveFirstTasks(
        new Response(
          JSON.stringify({
            data: [
              {
                taskId: "task-a",
                driverId: "drv-a",
                vehicleId: "VEH-a",
                status: "on_trip",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await env.settleReal();
      await vi.waitFor(
        () => {
          expect(
            env.requests.filter(
              (r) =>
                r.method === "POST" &&
                r.path === "/api/driver/profile/push-devices" &&
                r.auth === "Bearer access-b",
            ),
          ).toHaveLength(1);
        },
        { timeout: 2_000 },
      );

      expect(env.api.getDriverId()).toBe("drv-b");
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
      expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
      expect(env.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    } finally {
      unregister();
      await env.cleanup();
    }
  });

  it("P1-2 overlap variant: delayed cache clear after A resolves does not discard B's in-flight reconciliation", async () => {
    let resolveFirstTasks!: (response: Response) => void;
    const firstTasks = new Promise<Response>((resolve) => {
      resolveFirstTasks = resolve;
    });
    let resolveBTasks!: (response: Response) => void;
    const bTasks = new Promise<Response>((resolve) => {
      resolveBTasks = resolve;
    });
    let bTasksStarted!: () => void;
    const bTasksReady = new Promise<void>((resolve) => {
      bTasksStarted = resolve;
    });
    let resolveStopCheck!: (value: boolean) => void;
    const stopCheckPaused = new Promise<boolean>((resolve) => {
      resolveStopCheck = resolve;
    });
    let stopCheckStarted!: () => void;
    const stopCheckReady = new Promise<void>((resolve) => {
      stopCheckStarted = resolve;
    });
    let firstTasksCall = true;
    let firstStopCheck = true;

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      hasStartedLocationUpdatesAsync: async () => {
        if (firstStopCheck) {
          firstStopCheck = false;
          stopCheckStarted();
          return stopCheckPaused;
        }
        return false;
      },
      onTasks: (auth) => {
        if (firstTasksCall) {
          firstTasksCall = false;
          return firstTasks;
        }
        if (auth === "Bearer access-b") {
          bTasksStarted();
          return bTasks;
        }
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    try {
      const revoking = env.api.revokeDriverDeviceBinding();
      await stopCheckReady;

      const outcome = await env.api.activateDriverDevice("simulated");
      expect(outcome).toBe("activated");

      // A's stale task fetch resolves BEFORE logout cleanup finishes, letting B start.
      resolveFirstTasks(
        new Response(
          JSON.stringify({
            data: [
              {
                taskId: "task-a",
                driverId: "drv-a",
                vehicleId: "VEH-a",
                status: "on_trip",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await bTasksReady;

      // Now A's delayed cache clear finishes while B's task fetch is in flight.
      resolveStopCheck(false);
      await revoking;

      resolveBTasks(
        new Response(
          JSON.stringify({
            data: [
              {
                taskId: "task-b",
                driverId: "drv-b",
                vehicleId: "VEH-b",
                status: "on_trip",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await env.settleReal();
      await vi.waitFor(
        () => {
          expect(
            env.requests.filter(
              (r) =>
                r.method === "POST" &&
                r.path === "/api/driver/profile/push-devices" &&
                r.auth === "Bearer access-b",
            ),
          ).toHaveLength(1);
        },
        { timeout: 2_000 },
      );

      expect(env.api.getDriverId()).toBe("drv-b");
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
      expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
      expect(env.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    } finally {
      await env.cleanup();
    }
  });

  it("P1-3a: automatic sync never passes dialog-capable watchPositionAsync options (120s no foreground)", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    let taskCallCount = 0;
    const app = await mountRealBootstrapApp({
      foregroundGranted: true,
      backgroundGranted: true,
      listDriverTasks: async () => {
        taskCallCount += 1;
        if (taskCallCount === 1) {
          throw new Error("Network request failed");
        }
        return [
          {
            taskId: "task-settings-a",
            driverId: "sim-driver-android-1",
            vehicleId: "VEH-S",
            status: "on_trip",
          },
        ];
      },
    });

    let dialogCapableWatchCalls = 0;
    app.watchPositionAsync.mockImplementation(
      async (options?: { mayShowUserSettingsDialog?: boolean }) => {
        if (options?.mayShowUserSettingsDialog !== false) {
          dialogCapableWatchCalls += 1;
          throw new Error(
            "Location request failed due to unsatisfied device settings",
          );
        }
        return { remove: vi.fn() };
      },
    );

    await advanceTimerMs(120_000);

    expect(dialogCapableWatchCalls).toBe(0);
    expect(app.watchPositionAsync).toHaveBeenCalledWith(
      expect.objectContaining({ mayShowUserSettingsDialog: false }),
      expect.any(Function),
    );
    expect(app.listDriverTasks).toHaveBeenCalledTimes(2);
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
  });

  it("P1-3b: automatic sync never loops when watchPositionAsync would open settings dialog on background->active", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    let taskCallCount = 0;
    const app = await mountRealBootstrapApp({
      foregroundGranted: true,
      backgroundGranted: true,
      listDriverTasks: async () => {
        taskCallCount += 1;
        if (taskCallCount === 1) {
          throw new Error("Network request failed");
        }
        return [
          {
            taskId: "task-settings-b",
            driverId: "sim-driver-android-1",
            vehicleId: "VEH-S",
            status: "on_trip",
          },
        ];
      },
    });

    let dialogCapableWatchCalls = 0;
    app.watchPositionAsync.mockImplementation(
      async (options?: { mayShowUserSettingsDialog?: boolean }) => {
        if (options?.mayShowUserSettingsDialog !== false) {
          dialogCapableWatchCalls += 1;
          if (dialogCapableWatchCalls <= 4) {
            for (const listener of [...app.state.appStateListeners]) {
              listener("background");
            }
            for (const listener of [...app.state.appStateListeners]) {
              listener("active");
            }
          }
          throw new Error(
            "Location request failed due to unsatisfied device settings",
          );
        }
        return { remove: vi.fn() };
      },
    );

    await advanceTimerMs(5_000);

    expect(dialogCapableWatchCalls).toBe(0);
    expect(app.listDriverTasks).toHaveBeenCalledTimes(2);
    expect(app.watchPositionAsync).toHaveBeenCalledTimes(1);
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
  });

  it("P1-3c: automatic sync never passes dialog-capable getCurrentPositionAsync options during seed", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    let taskCallCount = 0;
    const app = await mountRealBootstrapApp({
      foregroundGranted: true,
      backgroundGranted: true,
      listDriverTasks: async () => {
        taskCallCount += 1;
        if (taskCallCount === 1) {
          throw new Error("Network request failed");
        }
        return [
          {
            taskId: "task-settings-c",
            driverId: "sim-driver-android-1",
            vehicleId: "VEH-S",
            status: "on_trip",
          },
        ];
      },
    });

    let dialogCapableSeedCalls = 0;
    app.watchPositionAsync.mockImplementation(async () => ({
      remove: vi.fn(),
    }));
    app.getCurrentPositionAsync.mockImplementation(
      async (options?: { mayShowUserSettingsDialog?: boolean }) => {
        if (options?.mayShowUserSettingsDialog !== false) {
          dialogCapableSeedCalls += 1;
          if (dialogCapableSeedCalls <= 4) {
            for (const listener of [...app.state.appStateListeners]) {
              listener("background");
            }
            for (const listener of [...app.state.appStateListeners]) {
              listener("active");
            }
          }
          throw new Error(
            "Location request failed due to unsatisfied device settings",
          );
        }
        return null;
      },
    );

    await advanceTimerMs(5_000);

    expect(dialogCapableSeedCalls).toBe(0);
    expect(app.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
    expect(app.getCurrentPositionAsync).toHaveBeenCalledWith(
      expect.objectContaining({ mayShowUserSettingsDialog: false }),
    );
    expect(app.listDriverTasks).toHaveBeenCalledTimes(2);
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
  });

  it("P1-3d: explicit authorization may open settings dialog once and cancelling does not loop", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    const task = {
      taskId: "task-settings-d",
      driverId: "sim-driver-android-1",
      vehicleId: "VEH-S",
      status: "on_trip",
    };
    const app = await mountRealBootstrapApp({
      foregroundGranted: true,
      backgroundGranted: true,
      listDriverTasks: async () => [task],
    });

    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    app.watchPositionAsync.mockClear();

    let dialogCapableWatchCalls = 0;
    app.watchPositionAsync.mockImplementation(
      async (options?: { mayShowUserSettingsDialog?: boolean }) => {
        if (options?.mayShowUserSettingsDialog !== false) {
          dialogCapableWatchCalls += 1;
          if (dialogCapableWatchCalls <= 4) {
            for (const listener of [...app.state.appStateListeners]) {
              listener("background");
            }
            for (const listener of [...app.state.appStateListeners]) {
              listener("active");
            }
          }
          throw new Error(
            "Location request failed due to unsatisfied device settings",
          );
        }
        return { remove: vi.fn() };
      },
    );

    await act(async () => {
      await expect(
        app.heartbeat.syncDriverLocationHeartbeat(task),
      ).rejects.toThrow(/unsatisfied device settings/i);
      await flushAsync();
    });
    await advanceTimerMs(120_000);

    expect(dialogCapableWatchCalls).toBe(1);
    expect(app.watchPositionAsync).toHaveBeenCalledTimes(1);

    // A subsequent foreground return recovers tracking silently without reopening the dialog.
    await app.emitForeground();
    expect(dialogCapableWatchCalls).toBe(1);
    expect(app.watchPositionAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ mayShowUserSettingsDialog: false }),
      expect.any(Function),
    );
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
  });

  it("P1-1a (TaskManager): ignores delayed Driver A event delivered after Driver B is active and sends only B's fresh point", async () => {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });

    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      useRealSqlite: true,
      captureTaskHandler: true,
      getLastKnownPositionAsync: async () => null,
      getCurrentPositionAsync: async () => null,
      onTasks: (auth) =>
        new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-a"
                ? [
                    {
                      taskId: "task-a",
                      driverId: "drv-a",
                      vehicleId: "VEH-a",
                      status: "on_trip",
                    },
                  ]
                : [
                    {
                      taskId: "task-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-b",
                      status: "on_trip",
                    },
                  ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (auth, body) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      const taskHandler = env.getTaskHandler();
      expect(taskHandler).not.toBeNull();
      await vi.waitFor(
        () => {
          expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-a");
        },
        { timeout: 2_000 },
      );

      const heldAEvent = {
        data: {
          locations: [
            {
              coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
              timestamp: startTime,
            },
          ],
        },
      };

      vi.setSystemTime(startTime + 1_000);
      await env.api.revokeDriverDeviceBinding();

      vi.setSystemTime(startTime + 30_000);
      await env.api.registerDriverDevice("012345", "0912345678");
      await env.settleReal();
      expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");

      await taskHandler!(heldAEvent);
      await env.settleReal();
      expect(env.heartbeat.getLatestDriverLocationUpdate()).toBeNull();
      expect(
        batchCalls.filter((c) => c.auth === "Bearer access-b"),
      ).toHaveLength(0);

      await taskHandler!({
        data: {
          locations: [
            {
              coords: { latitude: 25.033, longitude: 121.563, accuracy: 5 },
              timestamp: startTime + 30_000,
            },
          ],
        },
      });
      await env.settleReal();

      const bItems = batchCalls
        .filter((c) => c.auth === "Bearer access-b")
        .flatMap((c) => c.items);
      expect(bItems).toHaveLength(1);
      expect(bItems[0]).toMatchObject({
        driverId: "drv-b",
        taskId: "task-b",
        vehicleId: "VEH-b",
        lat: 25.033,
        lng: 121.563,
        recordedAt: new Date(startTime + 30_000).toISOString(),
      });
    } finally {
      await env.cleanup();
    }
  });

  async function verifyCachedSampleAfterActivation(
    clockAdjustmentMs: number,
    taskDelayMs: number,
  ) {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });

    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      useRealSqlite: true,
      getLastKnownPositionAsync: async () => ({
        coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
        timestamp: startTime,
      }),
      getCurrentPositionAsync: async () => null,
      onTasks: (auth) => {
        if (auth === "Bearer access-b") {
          // The clock catches up to A's timestamp during B's task request.
          vi.setSystemTime(Date.now() + taskDelayMs);
        }
        return new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-a"
                ? [
                    {
                      taskId: "task-a",
                      driverId: "drv-a",
                      vehicleId: "VEH-a",
                      status: "on_trip",
                    },
                  ]
                : [
                    {
                      taskId: "task-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-b",
                      status: "on_trip",
                    },
                  ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      onLocationBatch: (auth, body) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      await env.settleReal();
      await waitForLocationBatch(batchCalls, "a");
      const aItems = batchCalls
        .filter((c) => c.auth === "Bearer access-a")
        .flatMap((c) => c.items);
      expect(aItems).toHaveLength(1);
      expect(aItems[0]).toMatchObject({
        driverId: "drv-a",
        taskId: "task-a",
        lng: 121.56,
      });

      vi.setSystemTime(startTime + 1_000);
      await env.api.revokeDriverDeviceBinding();

      vi.setSystemTime(startTime + 10_000 - clockAdjustmentMs);
      const outcome = await env.api.activateDriverDevice("simulated");
      expect(outcome).toBe("activated");
      await env.settleReal();

      expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
      expect(Date.now()).toBe(startTime + 10_000 - clockAdjustmentMs + taskDelayMs);
      expect.soft(env.heartbeat.getLatestDriverLocationUpdate()).toBeNull();
      expect(batchCalls.filter((c) => c.auth === "Bearer access-b")).toEqual([]);
      expect(env.getSqliteRows()).toEqual([]);
    } finally {
      await env.cleanup();
    }
  }

  it.each([
    [0, 0],
    [0, 3_000],
    [12_000, 3_000],
  ])(
    "P1-1a (OS last-known cache): rejects A's point after B activates (clock moved back %i ms, task delay %i ms)",
    verifyCachedSampleAfterActivation,
  );

  async function waitForLocationBatch(
    calls: ReadonlyArray<{ auth: string | null }>,
    driver: "a" | "b",
  ) {
    await vi.waitFor(() => {
      expect(calls.map((call) => call.auth)).toContain(`Bearer access-${driver}`);
    });
  }

  it("P1-1a (OS last-known cache fallback): falls through to getCurrentPositionAsync when last-known belongs to Driver A", async () => {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });

    let phase: "a" | "b" = "a";
    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      useRealSqlite: true,
      getLastKnownPositionAsync: async () => ({
        coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
        timestamp: startTime,
      }),
      getCurrentPositionAsync: async () =>
        phase === "b"
          ? {
              coords: { latitude: 25.033, longitude: 121.563, accuracy: 5 },
              timestamp: Date.now(),
            }
          : null,
      onTasks: (auth) =>
        new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-a"
                ? [
                    {
                      taskId: "task-a",
                      driverId: "drv-a",
                      vehicleId: "VEH-a",
                      status: "on_trip",
                    },
                  ]
                : [
                    {
                      taskId: "task-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-b",
                      status: "on_trip",
                    },
                  ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (auth, body) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      await env.settleReal();
      await waitForLocationBatch(batchCalls, "a");
      vi.setSystemTime(startTime + 1_000);
      await env.api.revokeDriverDeviceBinding();

      phase = "b";
      vi.setSystemTime(startTime + 10_000);
      await env.api.activateDriverDevice("simulated");
      await env.settleReal();
      await waitForLocationBatch(batchCalls, "b");

      const bItems = batchCalls
        .filter((c) => c.auth === "Bearer access-b")
        .flatMap((c) => c.items);
      expect(bItems).toHaveLength(1);
      expect(bItems[0]).toMatchObject({
        driverId: "drv-b",
        taskId: "task-b",
        vehicleId: "VEH-b",
        lat: 25.033,
        lng: 121.563,
        recordedAt: new Date(startTime + 10_000).toISOString(),
      });
    } finally {
      await env.cleanup();
    }
  });

  it("P1-1a control: preserves same-driver delayed 30s TaskManager event and cold-start last-known fix", async () => {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });

    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      useRealSqlite: true,
      captureTaskHandler: true,
      getLastKnownPositionAsync: async () => ({
        coords: { latitude: 25.033, longitude: 121.559, accuracy: 5 },
        timestamp: startTime - 5_000,
      }),
      getCurrentPositionAsync: async () => null,
      onTasks: () =>
        new Response(
          JSON.stringify({
            data: [
              {
                taskId: "task-a",
                driverId: "drv-a",
                vehicleId: "VEH-a",
                status: "on_trip",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (auth, body) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      const taskHandler = env.getTaskHandler();
      expect(taskHandler).not.toBeNull();
      // Cold-start last-known fix for the same driver is accepted.
      expect(env.heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
        latitude: 25.033,
        longitude: 121.559,
      });

      vi.setSystemTime(startTime + 30_000);
      await taskHandler!({
        data: {
          locations: [
            {
              coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
              timestamp: startTime,
            },
          ],
        },
      });
      await env.settleReal();
      await taskHandler!({
        data: {
          locations: [
            {
              coords: { latitude: 25.033, longitude: 121.563, accuracy: 5 },
              timestamp: startTime + 30_000,
            },
          ],
        },
      });
      await env.settleReal();

      const aItems = batchCalls
        .filter((c) => c.auth === "Bearer access-a")
        .flatMap((c) => c.items);
      expect(aItems.map((item) => item.lng)).toEqual([121.559, 121.56, 121.563]);
    } finally {
      await env.cleanup();
    }
  });

  it("P1-1b: keeps an in-flight enqueue pinned to Driver A when Driver B activates during deviceId lookup", async () => {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });

    let nextLogin: "a" | "b" = "b";
    let pauseNextDeviceId = false;
    let releaseDeviceId!: () => void;
    let deviceIdEntered!: () => void;
    const deviceIdPaused = new Promise<void>((resolve) => {
      deviceIdEntered = resolve;
    });
    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      useRealSqlite: true,
      captureTaskHandler: true,
      onRegister: () => nextLogin,
      onSecureStoreGet: async (key, value) => {
        if (pauseNextDeviceId && key === "drts.driver.deviceId") {
          pauseNextDeviceId = false;
          deviceIdEntered();
          await new Promise<void>((resolve) => {
            releaseDeviceId = resolve;
          });
        }
        return value;
      },
      getLastKnownPositionAsync: async () => null,
      getCurrentPositionAsync: async () => null,
      onTasks: (auth) =>
        new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-a"
                ? [
                    {
                      taskId: "task-a",
                      driverId: "drv-a",
                      vehicleId: "VEH-a",
                      status: "on_trip",
                    },
                  ]
                : [
                    {
                      taskId: "task-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-b",
                      status: "on_trip",
                    },
                  ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (auth, body) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        const actor = auth === "Bearer access-a" ? "drv-a" : "drv-b";
        if (items.some((item) => item.driverId !== actor)) {
          return new Response(
            JSON.stringify({
              error: {
                code: "DRIVER_IDENTITY_MISMATCH",
                message: "Driver identity may only submit location heartbeats for itself.",
              },
            }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      const taskHandler = env.getTaskHandler();
      expect(taskHandler).not.toBeNull();
      await vi.waitFor(
        () => {
          expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-a");
        },
        { timeout: 2_000 },
      );

      pauseNextDeviceId = true;
      await taskHandler!({
        data: {
          locations: [
            {
              coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
              timestamp: startTime,
            },
          ],
        },
      });
      await deviceIdPaused;

      // Start logout without waiting for deviceId lookup to resolve.
      const revoking = env.api.revokeDriverDeviceBinding();
      await vi.waitFor(() => {
        expect(env.api.isDriverIdentityProvisioned()).toBe(false);
      });

      vi.setSystemTime(startTime + 5_000);
      nextLogin = "b";
      const outcome = await env.api.activateDriverDevice("simulated");
      expect(outcome).toBe("activated");

      releaseDeviceId();
      await revoking;
      await env.settleReal();

      // B must NOT receive A's task-a/VEH-a point; A's row stays in SQLite as drv-a.
      const bItemsAfterSwitch = batchCalls
        .filter((c) => c.auth === "Bearer access-b")
        .flatMap((c) => c.items);
      expect(bItemsAfterSwitch.filter((i) => i.taskId === "task-a")).toHaveLength(0);
      const rowsUnderB = env.getSqliteRows().map((r) => JSON.parse(String(r.payload_json)));
      expect(rowsUnderB).toEqual([
        expect.objectContaining({
          driverId: "drv-a",
          taskId: "task-a",
          vehicleId: "VEH-a",
          lat: 25.033,
          lng: 121.56,
        }),
      ]);

      // A delayed trip screen must not replace B's tracking or expose B's fix.
      await vi.waitFor(() => {
        expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
      });
      const staleTask = {
        taskId: "task-a",
        driverId: "drv-a",
        vehicleId: "VEH-a",
      };
      for (const status of ["on_trip", "completed"]) {
        const stale = await env.heartbeat.syncDriverLocationHeartbeat({
          ...staleTask,
          status,
        });
        expect(stale.latestUpdate).toBeNull();
        expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
      }

      // B delivers its own fresh point cleanly.
      await taskHandler!({
        data: {
          locations: [
            {
              coords: { latitude: 25.033, longitude: 121.563, accuracy: 5 },
              timestamp: startTime + 5_000,
            },
          ],
        },
      });
      await env.settleReal();
      const bItems = batchCalls
        .filter((c) => c.auth === "Bearer access-b")
        .flatMap((c) => c.items);
      expect(bItems).toEqual([
        expect.objectContaining({
          driverId: "drv-b",
          taskId: "task-b",
          vehicleId: "VEH-b",
          lat: 25.033,
          lng: 121.563,
        }),
      ]);

      const staleResult = await env.heartbeat.syncDriverLocationHeartbeat({
        ...staleTask,
        status: "on_trip",
      });
      expect(staleResult.latestUpdate).toBeNull();
      expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");

      // Switching back to A replays A's preserved point cleanly.
      await env.api.revokeDriverDeviceBinding();
      nextLogin = "a";
      await env.api.registerDriverDevice("012345", "0912345678");
      await env.offlineQueue!.flushDriverLocationQueue();
      await env.settleReal();
      const aItems = batchCalls
        .filter((c) => c.auth === "Bearer access-a")
        .flatMap((c) => c.items);
      expect(aItems).toEqual([
        expect.objectContaining({
          driverId: "drv-a",
          taskId: "task-a",
          vehicleId: "VEH-a",
          lat: 25.033,
          lng: 121.56,
        }),
      ]);
      expect(env.getSqliteRows()).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it("P1-1c: isolates >50 residual Driver A rows so Driver B flushes with zero 403s and A replays in order on return", async () => {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });

    let nextLogin: "a" | "b" = "b";
    let failOffline = true;
    let mismatch403Count = 0;
    const delivered: Array<{ actor: string; items: Array<Record<string, unknown>> }> = [];

    const env = await mountRealSessionBootstrapApp({
      signedInAs: "a",
      useRealSqlite: true,
      captureTaskHandler: true,
      onRegister: () => nextLogin,
      getLastKnownPositionAsync: async () => null,
      getCurrentPositionAsync: async () => null,
      onTasks: (auth) =>
        new Response(
          JSON.stringify({
            data:
              auth === "Bearer access-a"
                ? [
                    {
                      taskId: "task-a",
                      driverId: "drv-a",
                      vehicleId: "VEH-a",
                      status: "on_trip",
                    },
                  ]
                : [
                    {
                      taskId: "task-b",
                      driverId: "drv-b",
                      vehicleId: "VEH-b",
                      status: "on_trip",
                    },
                  ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (auth, body) => {
        const items = body.items ?? [];
        if (failOffline) {
          return new Response(
            JSON.stringify({ error: { code: "TEMPORARY", message: "offline" } }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
        // Mirror DriverHeartbeatController.recordHeartbeatBatch + isDriverIdentityMatching.
        const actor = auth === "Bearer access-a" ? "drv-a" : "drv-b";
        if (items.some((item) => item.driverId !== actor)) {
          mismatch403Count += 1;
          return new Response(
            JSON.stringify({
              error: {
                code: "DRIVER_IDENTITY_MISMATCH",
                message: "Driver identity may only submit location heartbeats for itself.",
              },
            }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
        delivered.push({ actor, items });
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      const taskHandler = env.getTaskHandler();
      expect(taskHandler).not.toBeNull();
      await vi.waitFor(
        () => {
          expect(env.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-a");
        },
        { timeout: 2_000 },
      );

      // Queue 55 offline rows for Driver A (exceeding FLUSH_BATCH_SIZE = 50).
      const aEventIds: string[] = [];
      for (let i = 0; i < 55; i += 1) {
        const ts = startTime + (i + 1) * 1_000;
        vi.setSystemTime(ts);
        const queued = await env.offlineQueue!.enqueueDriverLocationEvent({
          taskId: "task-a",
          vehicleId: "VEH-a",
          recordedAt: new Date(ts).toISOString(),
          lat: 25.033,
          lng: Number((121.5 + i * 0.0001).toFixed(6)),
          accuracyM: 5,
          workState: "on_trip",
          appState: "background",
          transportMode: "background",
          networkType: "unknown",
        });
        aEventIds.push(queued.eventId);
      }
      await env.offlineQueue!.flushDriverLocationQueue();
      expect(env.getSqliteRows()).toHaveLength(55);

      // Logout A, advance past backoff, register B, come back online.
      await env.api.revokeDriverDeviceBinding();
      vi.setSystemTime(startTime + 180_000);
      failOffline = false;
      nextLogin = "b";
      await env.api.registerDriverDevice("012345", "0912345678");
      await env.settleReal();

      await taskHandler!({
        data: {
          locations: [
            {
              coords: { latitude: 25.033, longitude: 121.563, accuracy: 5 },
              timestamp: startTime + 180_000,
            },
          ],
        },
      });
      await env.settleReal();
      await env.offlineQueue!.flushDriverLocationQueue();

      expect(mismatch403Count).toBe(0);
      const bItems = delivered
        .filter((b) => b.actor === "drv-b")
        .flatMap((b) => b.items);
      expect(bItems).toEqual([
        expect.objectContaining({
          driverId: "drv-b",
          taskId: "task-b",
          vehicleId: "VEH-b",
          lat: 25.033,
          lng: 121.563,
        }),
      ]);
      expect(env.getSqliteRows()).toHaveLength(55);

      // Switch back to A and flush all 55 rows across two ordered batches (50 + 5).
      await env.api.revokeDriverDeviceBinding();
      nextLogin = "a";
      await env.api.registerDriverDevice("012345", "0912345678");
      await env.settleReal();
      await env.offlineQueue!.flushDriverLocationQueue();
      await env.offlineQueue!.flushDriverLocationQueue();

      const aItems = delivered
        .filter((b) => b.actor === "drv-a")
        .flatMap((b) => b.items);
      expect(mismatch403Count).toBe(0);
      expect(aItems.map((i) => String(i.eventId))).toEqual(aEventIds);
      expect(
        delivered.every((batch) =>
          batch.items.every((item) => item.driverId === batch.actor),
        ),
      ).toBe(true);
      expect(env.getSqliteRows()).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  async function verifySampleBoundaryAfterRestart(boundary: string) {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });
    const { DatabaseSync } = await import("node:sqlite");
    const sharedStore = new Map<string, string>();
    const sharedDb = new DatabaseSync(":memory:");
    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];
    let currentFix: Record<string, unknown> | null = null;

    const makeOptions = (signedInAs?: "a" | "b") => ({
      signedInAs,
      useRealSqlite: true,
      captureTaskHandler: true,
      sharedStore,
      sharedSqliteDb: sharedDb,
      getLastKnownPositionAsync: async () => ({
        coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
        timestamp: startTime,
      }),
      getCurrentPositionAsync: async () => currentFix,
      onTasks: (auth: string | null) =>
        new Response(
          JSON.stringify({
            data: [
              auth === "Bearer access-a"
                ? {
                    taskId: "task-a",
                    driverId: "drv-a",
                    vehicleId: "VEH-a",
                    status: "on_trip",
                  }
                : {
                    taskId: "task-b",
                    driverId: "drv-b",
                    vehicleId: "VEH-b",
                    status: "on_trip",
                  },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (
        auth: string | null,
        body: { items?: Array<Record<string, unknown>> },
      ) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      const env1 = await mountRealSessionBootstrapApp(makeOptions("a"));
      await env1.settleReal();
      await waitForLocationBatch(batchCalls, "a");
      const aItems = batchCalls
        .filter((c) => c.auth === "Bearer access-a")
        .flatMap((c) => c.items);
      expect(aItems).toHaveLength(1);
      expect(aItems[0]).toMatchObject({
        driverId: "drv-a",
        taskId: "task-a",
        lng: 121.56,
      });

      vi.setSystemTime(startTime + 1_000);
      await env1.api.revokeDriverDeviceBinding();
      await env1.cleanup();
      mounted.pop()?.unmount();

      // Simulate cold restart (+6s) with shared SecureStore, SQLite, and OS cache.
      vi.setSystemTime(startTime + 6_000);
      const env2 = await mountRealSessionBootstrapApp({
        ...makeOptions(),
        onSecureStoreGet: async (key, value) => {
          if (key !== "drts.driver.locationSampleBoundary") return value;
          if (boundary === "missing") return null;
          if (boundary === "unreadable") {
            throw new Error("SecureStore unavailable");
          }
          if (boundary === "malformed") return "{";
          if (boundary === "partial") return "{}";
          if (boundary === "invalid time") {
            return JSON.stringify({
              ...JSON.parse(value!),
              priorDriverEndedAtMs: "bad",
            });
          }
          return value;
        },
      });
      try {
        vi.setSystemTime(startTime + 10_000);
        const outcome = await env2.api.activateDriverDevice("simulated");
        expect(outcome).toBe("activated");
        await env2.settleReal();
        await vi.waitFor(() => {
          expect(env2.heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
        });

        expect(env2.heartbeat.getLatestDriverLocationUpdate()).toBeNull();
        // A native callback can be sampled after restart but before sign-in.
        await env2.getTaskHandler()!({
          data: {
            locations: [
              {
                coords: { latitude: 25.033, longitude: 121.561, accuracy: 5 },
                timestamp: startTime + 8_000,
              },
            ],
          },
        });
        await env2.settleReal();
        expect(env2.heartbeat.getLatestDriverLocationUpdate()).toBeNull();
        expect(
          batchCalls
            .filter((c) => c.auth === "Bearer access-b")
            .flatMap((c) => c.items),
        ).toHaveLength(0);

        // Fallback to getCurrentPositionAsync delivers B's fresh point.
        currentFix = {
          coords: { latitude: 25.033, longitude: 121.563, accuracy: 5 },
          timestamp: startTime + 11_000,
        };
        vi.setSystemTime(startTime + 11_000);
        await env2.heartbeat.syncDriverLocationHeartbeat(
          {
            taskId: "task-b",
            driverId: "drv-b",
            vehicleId: "VEH-b",
            status: "on_trip",
          },
          { requestPermissions: false },
        );
        await env2.settleReal();
        expect(env2.heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
          longitude: 121.563,
          recordedAt: new Date(startTime + 11_000).toISOString(),
        });
        await env2.getTaskHandler()!({
          data: { locations: [currentFix] },
        });
        await env2.settleReal();
        await waitForLocationBatch(batchCalls, "b");
        const bItems = batchCalls
          .filter((c) => c.auth === "Bearer access-b")
          .flatMap((c) => c.items);
        expect(bItems).toHaveLength(1);
        expect(bItems[0]).toMatchObject({
          driverId: "drv-b",
          taskId: "task-b",
          lng: 121.563,
          recordedAt: new Date(startTime + 11_000).toISOString(),
        });
      } finally {
        await env2.cleanup();
      }
    } finally {
      sharedDb.close();
    }
  }

  it.each(["valid", "missing", "unreadable", "malformed", "partial", "invalid time"])(
    "P1-1a cross-process (logout -> restart -> activate B): rejects old fixes and accepts B's fresh fix (boundary: %s)",
    verifySampleBoundaryAfterRestart,
  );

  it("P1-1a cross-process (logout -> activate B -> restart): keeps rejecting A's cache while preserving B's own +4s sample", async () => {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });
    const { DatabaseSync } = await import("node:sqlite");
    const sharedStore = new Map<string, string>();
    const sharedDb = new DatabaseSync(":memory:");
    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];
    let cachedLastKnown: Record<string, unknown> | null = {
      coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
      timestamp: startTime,
    };

    const makeOptions = (signedInAs?: "a" | "b") => ({
      signedInAs,
      useRealSqlite: true,
      captureTaskHandler: true,
      sharedStore,
      sharedSqliteDb: sharedDb,
      getLastKnownPositionAsync: async () => cachedLastKnown,
      getCurrentPositionAsync: async () => null,
      onTasks: (auth: string | null) =>
        new Response(
          JSON.stringify({
            data: [
              auth === "Bearer access-a"
                ? {
                    taskId: "task-a",
                    driverId: "drv-a",
                    vehicleId: "VEH-a",
                    status: "on_trip",
                  }
                : {
                    taskId: "task-b",
                    driverId: "drv-b",
                    vehicleId: "VEH-b",
                    status: "on_trip",
                  },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (
        auth: string | null,
        body: { items?: Array<Record<string, unknown>> },
      ) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      const env1 = await mountRealSessionBootstrapApp(makeOptions("a"));
      await env1.settleReal();
      vi.setSystemTime(startTime + 1_000);
      await env1.api.revokeDriverDeviceBinding();
      vi.setSystemTime(startTime + 3_000);
      const outcome = await env1.api.activateDriverDevice("simulated");
      expect(outcome).toBe("activated");
      await env1.settleReal();
      expect(env1.heartbeat.getLatestDriverLocationUpdate()).toBeNull();
      await env1.cleanup();
      mounted.pop()?.unmount();

      // Restart at +6s: A's cached sample at t is still rejected.
      vi.setSystemTime(startTime + 6_000);
      const env2 = await mountRealSessionBootstrapApp(makeOptions());
      try {
        await env2.settleReal();
        expect(env2.heartbeat.getLatestDriverLocationUpdate()).toBeNull();
        expect(
          batchCalls
            .filter((c) => c.auth === "Bearer access-b")
            .flatMap((c) => c.items),
        ).toHaveLength(0);

        // B's own sample at +4s (after +3s switch, before +6s restart) is NOT blocked by restart.
        cachedLastKnown = {
          coords: { latitude: 25.033, longitude: 121.563, accuracy: 5 },
          timestamp: startTime + 4_000,
        };
        await env2.getTaskHandler()!({
          data: { locations: [cachedLastKnown] },
        });
        await env2.settleReal();
        const bItems = batchCalls
          .filter((c) => c.auth === "Bearer access-b")
          .flatMap((c) => c.items);
        expect(bItems).toHaveLength(1);
        expect(bItems[0]).toMatchObject({
          driverId: "drv-b",
          taskId: "task-b",
          lng: 121.563,
          recordedAt: new Date(startTime + 4_000).toISOString(),
        });
      } finally {
        await env2.cleanup();
      }
    } finally {
      sharedDb.close();
    }
  });

  it("P1-1a cross-process (TaskManager): rejects delayed Driver A event delivered to new task handler after B activates", async () => {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });
    const { DatabaseSync } = await import("node:sqlite");
    const sharedStore = new Map<string, string>();
    const sharedDb = new DatabaseSync(":memory:");
    const batchCalls: Array<{
      auth: string | null;
      items: Array<Record<string, unknown>>;
    }> = [];

    const makeOptions = (signedInAs?: "a" | "b") => ({
      signedInAs,
      useRealSqlite: true,
      captureTaskHandler: true,
      sharedStore,
      sharedSqliteDb: sharedDb,
      getLastKnownPositionAsync: async () => null,
      getCurrentPositionAsync: async () => null,
      onTasks: (auth: string | null) =>
        new Response(
          JSON.stringify({
            data: [
              auth === "Bearer access-a"
                ? {
                    taskId: "task-a",
                    driverId: "drv-a",
                    vehicleId: "VEH-a",
                    status: "on_trip",
                  }
                : {
                    taskId: "task-b",
                    driverId: "drv-b",
                    vehicleId: "VEH-b",
                    status: "on_trip",
                  },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (
        auth: string | null,
        body: { items?: Array<Record<string, unknown>> },
      ) => {
        const items = body.items ?? [];
        batchCalls.push({ auth, items });
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      const env1 = await mountRealSessionBootstrapApp(makeOptions("a"));
      await env1.settleReal();
      vi.setSystemTime(startTime + 1_000);
      await env1.api.revokeDriverDeviceBinding();
      await env1.cleanup();
      mounted.pop()?.unmount();

      vi.setSystemTime(startTime + 15_000);
      const env2 = await mountRealSessionBootstrapApp(makeOptions());
      try {
        vi.setSystemTime(startTime + 30_000);
        await env2.api.activateDriverDevice("simulated");
        await env2.settleReal();

        const taskHandler = env2.getTaskHandler();
        expect(taskHandler).not.toBeNull();
        await taskHandler!({
          data: {
            locations: [
              {
                coords: { latitude: 25.033, longitude: 121.56, accuracy: 5 },
                timestamp: startTime,
              },
            ],
          },
        });
        vi.setSystemTime(startTime + 31_000);
        await taskHandler!({
          data: {
            locations: [
              {
                coords: { latitude: 25.033, longitude: 121.563, accuracy: 5 },
                timestamp: startTime + 31_000,
              },
            ],
          },
        });
        await env2.settleReal();

        const bItems = batchCalls
          .filter((c) => c.auth === "Bearer access-b")
          .flatMap((c) => c.items);
        expect(bItems.map((item) => item.lng)).toEqual([121.563]);
        expect(bItems[0]).toMatchObject({
          driverId: "drv-b",
          taskId: "task-b",
          recordedAt: new Date(startTime + 31_000).toISOString(),
        });
      } finally {
        await env2.cleanup();
      }
    } finally {
      sharedDb.close();
    }
  });

  async function verifySameDriverReplay(fixOffsetMs: number, owned: boolean) {
    const startTime = Date.parse("2026-12-28T01:44:21.255Z");
    vi.useFakeTimers({ now: startTime, toFake: ["Date"] });
    const { DatabaseSync } = await import("node:sqlite");
    const sharedStore = new Map<string, string>();
    const sharedDb = new DatabaseSync(":memory:");
    let offline = true;
    const delivered: Array<Record<string, unknown>> = [];

    const makeOptions = (signedInAs?: "a" | "b") => ({
      signedInAs,
      useRealSqlite: true,
      captureTaskHandler: true,
      sharedStore,
      sharedSqliteDb: sharedDb,
      onRegister: () => "a" as const,
      getLastKnownPositionAsync: async () => {
        const offset = Date.now() >= startTime + 15_000 ? fixOffsetMs : 0;
        return {
          coords: {
            latitude: 25.033,
            longitude: offset ? 121.563 : 121.56,
            accuracy: 5,
          },
          timestamp: startTime + offset,
        };
      },
      getCurrentPositionAsync: async () => null,
      onTasks: () =>
        new Response(
          JSON.stringify({
            data: [
              {
                taskId: "task-a",
                driverId: "drv-a",
                vehicleId: "VEH-a",
                status: "on_trip",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      onLocationBatch: (
        _auth: string | null,
        body: { items?: Array<Record<string, unknown>> },
      ) => {
        if (offline) {
          return new Response(
            JSON.stringify({ error: { message: "offline" } }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
        const items = body.items ?? [];
        delivered.push(...items);
        return new Response(
          JSON.stringify({
            data: {
              items: items.map((item) => ({
                eventId: String(item.eventId),
                accepted: true,
                duplicate: false,
                currentLocationUpdated: true,
                serverReceivedAt: new Date().toISOString(),
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      // 1) Force-stop restart without logout preserves A's cached fix and queued offline row.
      const env1 = await mountRealSessionBootstrapApp(makeOptions("a"));
      await env1.settleReal();
      expect(env1.getSqliteRows()).toHaveLength(1);
      const original = JSON.parse(String(env1.getSqliteRows()[0]!.payload_json));
      await env1.cleanup();
      mounted.pop()?.unmount();

      vi.setSystemTime(startTime + 6_000);
      const env2 = await mountRealSessionBootstrapApp(makeOptions());
      await env2.settleReal();
      expect(env2.heartbeat.getLatestDriverLocationUpdate()).toMatchObject({
        longitude: 121.56,
        recordedAt: new Date(startTime).toISOString(),
      });

      // 2) A is signed out from +7s until +15s. Android's cache survives both restarts.
      vi.setSystemTime(startTime + 7_000);
      await env2.api.revokeDriverDeviceBinding();
      await env2.cleanup();
      mounted.pop()?.unmount();

      offline = false;
      vi.setSystemTime(startTime + 12_000);
      const env3 = await mountRealSessionBootstrapApp(makeOptions());
      try {
        vi.setSystemTime(startTime + 15_000);
        await env3.api.registerDriverDevice("012345", "0912345678");
        await env3.settleReal();
        vi.setSystemTime(startTime + 30_000);
        await env3.offlineQueue!.flushDriverLocationQueue();
        expect(env3.getSqliteRows()).toHaveLength(0);
        expect(delivered).toContainEqual(original);
        const latest = env3.heartbeat.getLatestDriverLocationUpdate();
        if (!owned) {
          expect.soft(latest).toBeNull();
          expect(delivered.map((item) => item.lng)).not.toContain(121.563);
        } else {
          const longitude = fixOffsetMs ? 121.563 : 121.56;
          const recordedAt = new Date(startTime + fixOffsetMs).toISOString();
          expect(latest).toMatchObject({ longitude, recordedAt });
          expect(delivered).toContainEqual(
            expect.objectContaining({
              driverId: "drv-a",
              taskId: "task-a",
              lng: longitude,
              recordedAt,
            }),
          );
        }
      } finally {
        await env3.cleanup();
      }
    } finally {
      sharedDb.close();
    }
  }

  it.each([
    [0, true],
    [6_999, true],
    [7_000, false],
    [10_000, false],
    [14_999, false],
    [15_000, true],
  ] as const)(
    "P1-1a cross-process control: replays A's offline event and checks last-known at +%i ms (owned: %s)",
    verifySameDriverReplay,
  );
});
