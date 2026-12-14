import React from "react";
import { act, create } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Regression test for DRIVER-SHIFT-GPS-LOCATION-20261209: the shift clock-in
// / clock-out location was a free-text field the driver had to type by hand.
// ShiftScreen must now capture the device's GPS position through the same
// foreground-permission flow used elsewhere in the app (driver-online-gate /
// driver-location-heartbeat) and send that to clockIn/clockOut, while still
// falling back to manual entry when permission is denied.
//
// The test drives the real ShiftScreen component against mocked expo-location
// and api-client boundaries, so it exercises the production capture/gate
// logic rather than asserting against a mock of it.

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  isFeatureEnabled: vi.fn(),
  listShifts: vi.fn(),
  getPlatformPresence: vi.fn(),
  clockIn: vi.fn(),
  clockOut: vi.fn(),
  getActiveDriverHeartbeatWorkState: vi.fn(),
  stopDriverLocationHeartbeat: vi.fn(),
  syncDriverOnlineAvailableHeartbeat: vi.fn(),
  assessPlatformHealth: vi.fn(),
  isDriverIdentityProvisioned: vi.fn(),
  getDriverIdentityIssue: vi.fn(),
  getForegroundPermissionsAsync: vi.fn(),
  requestForegroundPermissionsAsync: vi.fn(),
  getBackgroundPermissionsAsync: vi.fn(),
  getCurrentPositionAsync: vi.fn(),
  openSettings: vi.fn(),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: vi.fn() },
  AppState: {
    addEventListener: () => ({ remove: vi.fn() }),
  },
  Linking: { openSettings: mocks.openSettings },
  StyleSheet: { create: <T>(styles: T) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
}));

vi.mock("expo-location", () => ({
  Accuracy: { Balanced: "balanced" },
  getForegroundPermissionsAsync: mocks.getForegroundPermissionsAsync,
  requestForegroundPermissionsAsync: mocks.requestForegroundPermissionsAsync,
  getBackgroundPermissionsAsync: mocks.getBackgroundPermissionsAsync,
  getCurrentPositionAsync: mocks.getCurrentPositionAsync,
}));

// Only the platform registry is needed; load it without the rest of contracts.
vi.mock("@drts/contracts", async () => {
  const codes =
    await import("../../../../packages/contracts/src/platform-codes");
  return { PLATFORM_CODE_REGISTRY: codes.PLATFORM_CODE_REGISTRY };
});

vi.mock("@/components/platform-status-card", () => ({
  assessPlatformHealth: mocks.assessPlatformHealth,
  getPlatformHealthSeverity: () => 0,
}));

vi.mock("@/lib/api-client", () => ({
  isDriverIdentityProvisioned: mocks.isDriverIdentityProvisioned,
  getDriverIdentityIssue: mocks.getDriverIdentityIssue,
  getDriverClient: () => ({
    isFeatureEnabled: mocks.isFeatureEnabled,
    listShifts: mocks.listShifts,
    getPlatformPresence: mocks.getPlatformPresence,
    clockIn: mocks.clockIn,
    clockOut: mocks.clockOut,
  }),
  registerProtectedCacheClearHandler: vi.fn().mockReturnValue(() => {}),
  getDriverId: () => "driver-001",
  formatDriverError: (_error: unknown, fallback: string) => fallback,
}));

vi.mock("@/lib/driver-location-heartbeat", () => ({
  getActiveDriverHeartbeatWorkState: mocks.getActiveDriverHeartbeatWorkState,
  stopDriverLocationHeartbeat: mocks.stopDriverLocationHeartbeat,
  syncDriverOnlineAvailableHeartbeat: mocks.syncDriverOnlineAvailableHeartbeat,
}));

vi.mock("@/lib/strings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/strings")>()),
  driverStrings: {
    shift: {
      title: "班次",
      punchIn: "上線打卡",
      punchOut: "下線打卡",
    },
  },
}));

vi.mock("@/components/ui", async () => {
  const React = await import("react");
  // Style tokens are read at module-eval time inside StyleSheet.create; a
  // recursive proxy satisfies every nested lookup (colors/spacing/type/…) and
  // coerces safely in template literals and object spreads.
  const tokenProxy: unknown = new Proxy(function () {}, {
    get: (_target, prop) => {
      if (prop === Symbol.toPrimitive || prop === "toString") {
        return () => "0";
      }
      return tokenProxy;
    },
  });

  const uiComponent =
    (name: string) => (props: { children?: React.ReactNode }) =>
      React.createElement(name, props, props.children);

  return {
    ActionButton: uiComponent("ActionButton"),
    AppScreen: (props: {
      children?: React.ReactNode;
      footer?: React.ReactNode;
    }) =>
      React.createElement(
        "AppScreen",
        props,
        props.children,
        props.footer ?? null,
      ),
    AuthorityBanner: uiComponent("AuthorityBanner"),
    BottomActionBar: uiComponent("BottomActionBar"),
    EmptyState: uiComponent("EmptyState"),
    ErrorBanner: uiComponent("ErrorBanner"),
    FormField: uiComponent("FormField"),
    IconButton: uiComponent("IconButton"),
    PageHeader: uiComponent("PageHeader"),
    PlatformBadge: uiComponent("PlatformBadge"),
    StatusChip: uiComponent("StatusChip"),
    Tokens: tokenProxy,
  };
});

import ShiftScreen from "../../app/shift";

async function flushEffects() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function renderShift() {
  let renderer: any;
  await act(async () => {
    renderer = create(React.createElement(ShiftScreen));
    await flushEffects();
  });
  return renderer;
}

function findFormFieldByLabel(renderer: any, label: string) {
  return renderer.root
    .findAllByType("FormField")
    .find((node: any) => node.props.label === label);
}

function findActionButtonByTitle(renderer: any, title: string) {
  return renderer.root
    .findAllByType("ActionButton")
    .find((node: any) => node.props.title === title);
}

const ACTIVE_SHIFT = {
  shiftId: "shift-1",
  driverId: "driver-001",
  vehicleId: null,
  status: "active" as const,
  clockedInAt: "2026-12-10T01:00:00.000Z",
  clockedOutAt: null,
  startLocation: null,
  endLocation: null,
  startOdometer: null,
  endOdometer: null,
  notes: null,
  totalHours: null,
};

describe("ShiftScreen clock-in/out location uses device GPS", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isDriverIdentityProvisioned.mockReturnValue(true);
    mocks.getDriverIdentityIssue.mockReturnValue(null);
    mocks.isFeatureEnabled.mockResolvedValue(true);
    mocks.getPlatformPresence.mockResolvedValue(null);
    mocks.assessPlatformHealth.mockReturnValue({});
    mocks.clockIn.mockResolvedValue({ ...ACTIVE_SHIFT });
    mocks.clockOut.mockResolvedValue(undefined);
    mocks.getActiveDriverHeartbeatWorkState.mockReturnValue(null);
    mocks.stopDriverLocationHeartbeat.mockResolvedValue(undefined);
    mocks.syncDriverOnlineAvailableHeartbeat.mockResolvedValue(null);
  });

  it("does not request a GPS fix or foreground permission for a disabled shift feature", async () => {
    mocks.isFeatureEnabled.mockResolvedValue(false);
    mocks.getForegroundPermissionsAsync.mockResolvedValue({ granted: false });
    mocks.requestForegroundPermissionsAsync.mockResolvedValue({
      granted: true,
    });

    await renderShift();

    expect(mocks.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.getCurrentPositionAsync).not.toHaveBeenCalled();
  });

  it("waits for the current shift before capturing a single clock-out location", async () => {
    const shifts = deferred<(typeof ACTIVE_SHIFT)[]>();
    mocks.listShifts.mockReturnValue(shifts.promise);
    mocks.getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    mocks.getCurrentPositionAsync.mockResolvedValue({
      coords: { latitude: 24, longitude: 121 },
    });

    const renderer = await renderShift();
    expect(mocks.getCurrentPositionAsync).not.toHaveBeenCalled();

    await act(async () => {
      shifts.resolve([ACTIVE_SHIFT]);
      await flushEffects();
    });

    expect(mocks.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
    expect(findFormFieldByLabel(renderer, "目前位置（選填）").props.value).toBe(
      "24.000000, 121.000000",
    );
  });

  it.each([false, true])(
    "waits to submit an empty location until the authorized fix arrives (starts active = %s)",
    async (startsActive) => {
      const gps = deferred<{
        coords: { latitude: number; longitude: number };
      }>();
      mocks.listShifts.mockResolvedValue(startsActive ? [ACTIVE_SHIFT] : []);
      mocks.getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
      mocks.getBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
      mocks.getCurrentPositionAsync.mockReturnValueOnce(gps.promise);

      const renderer = await renderShift();
      expect(mocks.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
      const title = startsActive ? "下線打卡" : "上線打卡";
      const submit = startsActive ? mocks.clockOut : mocks.clockIn;
      expect(findActionButtonByTitle(renderer, title).props.loading).toBe(true);
      expect(submit).not.toHaveBeenCalled();

      await act(async () => {
        gps.resolve({ coords: { latitude: 24.1469, longitude: 120.6839 } });
        await flushEffects();
      });
      const button = findActionButtonByTitle(renderer, title);
      expect(button.props.loading).toBe(false);
      expect(button.props.disabled).toBe(false);
      await act(async () => {
        await button.props.onPress();
      });
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({ location: "24.146900, 120.683900" }),
      );
    },
  );

  it.each([false, true])(
    "preserves the next punch's fresh fix when heartbeat synchronization finishes later (starts active = %s)",
    async (startsActive) => {
      const heartbeat = deferred<void>();
      mocks.listShifts.mockResolvedValue(startsActive ? [ACTIVE_SHIFT] : []);
      mocks.getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
      mocks.getBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
      mocks.getCurrentPositionAsync
        .mockResolvedValueOnce({ coords: { latitude: 24, longitude: 121 } })
        .mockResolvedValue({ coords: { latitude: 25, longitude: 122 } });

      const renderer = await renderShift();
      if (startsActive) {
        mocks.getActiveDriverHeartbeatWorkState.mockReturnValue("available");
        mocks.stopDriverLocationHeartbeat.mockReturnValueOnce(
          heartbeat.promise,
        );
      } else {
        mocks.syncDriverOnlineAvailableHeartbeat.mockReturnValueOnce(
          heartbeat.promise,
        );
      }
      const first = startsActive ? "下線打卡" : "上線打卡";
      const next = startsActive ? "上線打卡" : "下線打卡";
      await act(async () => {
        void findActionButtonByTitle(renderer, first).props.onPress();
        await flushEffects();
      });
      const nextField = startsActive ? "位置（選填）" : "目前位置（選填）";
      expect(findFormFieldByLabel(renderer, nextField).props.value).toBe(
        "25.000000, 122.000000",
      );

      await act(async () => {
        heartbeat.resolve();
        await flushEffects();
      });
      await act(async () => {
        await findActionButtonByTitle(renderer, next).props.onPress();
      });
      expect(
        startsActive ? mocks.clockIn : mocks.clockOut,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ location: "25.000000, 122.000000" }),
      );
    },
  );

  it("ignores a late GPS response from the previous punch", async () => {
    const previous = deferred<{
      coords: { latitude: number; longitude: number };
    }>();
    mocks.listShifts.mockResolvedValue([]);
    mocks.getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    mocks.getBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
    mocks.getCurrentPositionAsync
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValue({ coords: { latitude: 25, longitude: 122 } });

    const renderer = await renderShift();
    await act(async () => {
      findFormFieldByLabel(renderer, "位置（選填）").props.onChangeText(
        "營運據點 A",
      );
    });
    const punchIn = findActionButtonByTitle(renderer, "上線打卡");
    expect(punchIn.props.loading).toBe(false);
    await act(async () => {
      await punchIn.props.onPress();
    });
    expect(mocks.clockIn).toHaveBeenCalledWith(
      expect.objectContaining({ location: "營運據點 A" }),
    );
    await act(async () => {
      previous.resolve({ coords: { latitude: 24, longitude: 121 } });
      await flushEffects();
    });
    expect(findFormFieldByLabel(renderer, "目前位置（選填）").props.value).toBe(
      "25.000000, 122.000000",
    );
  });

  it("off-shift + permission granted: auto-fills the clock-in location field from the device and sends it", async () => {
    mocks.listShifts.mockResolvedValue([]);
    mocks.getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    mocks.getBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
    mocks.getCurrentPositionAsync.mockResolvedValue({
      coords: { latitude: 25.0478, longitude: 121.5319, accuracy: 5 },
      timestamp: Date.now(),
    });

    const renderer = await renderShift();

    // Gap this closes: previously this field never called any location API —
    // it only ever reflected whatever the driver typed.
    const locationField = findFormFieldByLabel(renderer, "位置（選填）");
    expect(locationField.props.value).toBe("25.047800, 121.531900");
    expect(mocks.getCurrentPositionAsync).toHaveBeenCalled();

    const punchIn = findActionButtonByTitle(renderer, "上線打卡");
    expect(punchIn.props.disabled).toBe(false);

    await act(async () => {
      punchIn.props.onPress();
      await flushEffects();
    });

    expect(mocks.clockIn).toHaveBeenCalledWith(
      expect.objectContaining({
        driverId: "driver-001",
        location: "25.047800, 121.531900",
      }),
    );
  });

  it("off-shift + permission denied: leaves the field blank with fallback guidance and keeps manual entry working", async () => {
    mocks.listShifts.mockResolvedValue([]);
    mocks.getForegroundPermissionsAsync.mockResolvedValue({ granted: false });
    mocks.requestForegroundPermissionsAsync.mockResolvedValue({
      granted: false,
    });
    mocks.getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });

    const renderer = await renderShift();

    const locationField = findFormFieldByLabel(renderer, "位置（選填）");
    expect(locationField.props.value).toBe("");
    expect(locationField.props.helpText).toBe(
      "無法取得裝置定位（權限被拒絕），請手動輸入目前位置。",
    );
    expect(mocks.getCurrentPositionAsync).not.toHaveBeenCalled();

    // The explicit alternative: manual text entry still works.
    await act(async () => {
      locationField.props.onChangeText("營運據點 A（手動輸入）");
      await flushEffects();
    });
    const updatedField = findFormFieldByLabel(renderer, "位置（選填）");
    expect(updatedField.props.value).toBe("營運據點 A（手動輸入）");

    // Denied foreground permission also fails the existing pre-online gate,
    // so going online stays blocked — unrelated to the location field itself.
    const punchIn = findActionButtonByTitle(renderer, "上線打卡");
    expect(punchIn.props.disabled).toBe(true);
  });

  it("on-shift + permission granted: auto-fills the clock-out location field from the device and sends it", async () => {
    mocks.listShifts.mockResolvedValue([ACTIVE_SHIFT]);
    mocks.getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    mocks.getBackgroundPermissionsAsync.mockResolvedValue({ granted: true });
    mocks.getCurrentPositionAsync.mockResolvedValue({
      coords: { latitude: 24.1469, longitude: 120.6839, accuracy: 8 },
      timestamp: Date.now(),
    });

    const renderer = await renderShift();

    const locationField = findFormFieldByLabel(renderer, "目前位置（選填）");
    expect(locationField.props.value).toBe("24.146900, 120.683900");

    const punchOut = findActionButtonByTitle(renderer, "下線打卡");
    await act(async () => {
      punchOut.props.onPress();
      await flushEffects();
    });

    expect(mocks.clockOut).toHaveBeenCalledWith(
      expect.objectContaining({
        driverId: "driver-001",
        location: "24.146900, 120.683900",
      }),
    );
  });

  it("on-shift + permission denied: falls back to manual entry for clock-out, with no online gate blocking it", async () => {
    mocks.listShifts.mockResolvedValue([ACTIVE_SHIFT]);
    mocks.getForegroundPermissionsAsync.mockResolvedValue({ granted: false });
    mocks.requestForegroundPermissionsAsync.mockResolvedValue({
      granted: false,
    });
    mocks.getBackgroundPermissionsAsync.mockResolvedValue({ granted: false });

    const renderer = await renderShift();

    const locationField = findFormFieldByLabel(renderer, "目前位置（選填）");
    expect(locationField.props.value).toBe("");
    expect(locationField.props.helpText).toBe(
      "無法取得裝置定位（權限被拒絕），請手動輸入目前位置。",
    );

    await act(async () => {
      locationField.props.onChangeText("營運據點 B（手動輸入）");
      await flushEffects();
    });

    const punchOut = findActionButtonByTitle(renderer, "下線打卡");
    // Clock-out has no pre-online gate, so manual entry must still reach the API.
    expect(punchOut.props.disabled).toBe(false);
    expect(punchOut.props.loading).toBe(false);
    await act(async () => {
      punchOut.props.onPress();
      await flushEffects();
    });

    expect(mocks.clockOut).toHaveBeenCalledWith(
      expect.objectContaining({
        driverId: "driver-001",
        location: "營運據點 B（手動輸入）",
      }),
    );
  });
});
