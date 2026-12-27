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
      startLocationUpdatesAsync: vi.fn(async () => {
        state.osUpdatesRunning = true;
      }),
      stopLocationUpdatesAsync: vi.fn(async () => {
        state.osUpdatesRunning = false;
      }),
      getLastKnownPositionAsync: async () => null,
      getCurrentPositionAsync: async () => null,
      watchPositionAsync: vi.fn(async () => ({ remove: vi.fn() })),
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

  it("cancels stale retries and suppresses old-driver callbacks when identity switches", async () => {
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
        return Promise.reject(new Error("Network request failed"));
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

    // Live sign-in confirms Driver B for push opens, while Driver A's late response stays suppressed.
    expect(app.onPushIdentitySynced).toHaveBeenCalledTimes(1);
    app.onPushSync.mockClear();
    app.onPushIdentitySynced.mockClear();

    // Driver A's late response resolves with an active task — it must be ignored.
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

    expect(app.heartbeat.getActiveDriverHeartbeatTaskId()).toBeNull();
    expect(app.heartbeat.getActiveDriverHeartbeatWorkState()).toBeNull();
    expect(app.onPushSync).not.toHaveBeenCalled();
    expect(app.onPushIdentitySynced).not.toHaveBeenCalled();

    // Driver B's foreground sync fails, schedules a retry, then switches to Driver C before retry fires.
    await app.emitForeground();
    expect(callCount).toBe(2);

    await act(async () => {
      app.state.driverId = "driver-c";
      app.state.sessionEpoch = 3;
      for (const listener of [...app.state.sessionEpochListeners]) {
        listener();
      }
      await flushAsync();
    });

    await advanceTimerMs(120_000);
    expect(callCount).toBe(2);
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
});
