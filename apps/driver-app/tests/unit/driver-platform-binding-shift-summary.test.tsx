import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  isFeatureEnabled: vi.fn(),
  listShifts: vi.fn(),
  getPlatformPresence: vi.fn(),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: vi.fn() },
  AppState: {
    addEventListener: () => ({ remove: vi.fn() }),
  },
  Linking: { openSettings: vi.fn() },
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
}));

vi.mock("expo-location", () => ({
  getForegroundPermissionsAsync: vi.fn().mockResolvedValue({ granted: true }),
  getBackgroundPermissionsAsync: vi.fn().mockResolvedValue({ granted: true }),
}));

vi.mock("@drts/contracts", async () => {
  const codes =
    await import("../../../../packages/contracts/src/platform-codes");
  return { PLATFORM_CODE_REGISTRY: codes.PLATFORM_CODE_REGISTRY };
});

vi.mock("@/lib/api-client", () => ({
  isDriverIdentityProvisioned: () => true,
  getDriverIdentityIssue: () => null,
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  getDriverClient: () => ({
    isFeatureEnabled: mocks.isFeatureEnabled,
    listShifts: mocks.listShifts,
    getPlatformPresence: mocks.getPlatformPresence,
    clockIn: vi.fn(),
    clockOut: vi.fn(),
  }),
  registerProtectedCacheClearHandler: vi.fn().mockReturnValue(() => {}),
  getDriverId: () => "driver-shift-001",
}));

vi.mock("@/lib/driver-location-heartbeat", () => ({
  getActiveDriverHeartbeatWorkState: () => null,
  stopDriverLocationHeartbeat: vi.fn(),
  syncDriverOnlineAvailableHeartbeat: vi.fn(),
}));

vi.mock("@/lib/driver-locale-context", async () => {
  const { getDriverStringResources } = await import("../../lib/strings");
  return {
    useDriverLocale: () => "zh-TW",
    useDriverStringResources: () => getDriverStringResources("zh-TW"),
  };
});

vi.mock("@/components/ui", async () => {
  const React = await import("react");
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

type JsonNode = {
  type: string;
  props: Record<string, unknown>;
  children: Array<JsonNode | string> | null;
};

function visibleStrings(renderer: ReactTestRenderer): string[] {
  const out: string[] = [];
  const walk = (node: JsonNode | JsonNode[] | string | null) => {
    if (node == null) return;
    if (typeof node === "string") {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    for (const value of Object.values(node.props)) {
      if (typeof value === "string") out.push(value);
    }
    (node.children ?? []).forEach(walk);
  };
  walk(
    (
      renderer as unknown as {
        toJSON(): JsonNode | JsonNode[] | string | null;
      }
    ).toJSON(),
  );
  return out;
}

async function renderShift(): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(React.createElement(ShiftScreen));
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
  });
  return renderer;
}

const activeShift = {
  shiftId: "shift-001",
  driverId: "driver-shift-001",
  vehicleId: null,
  status: "active",
  clockedInAt: "2026-12-13T01:00:00.000Z",
  clockedOutAt: null,
  startLocation: null,
  endLocation: null,
  startOdometer: null,
  endOdometer: null,
  notes: null,
  totalHours: null,
};

const notBoundSandbox = {
  driverId: "driver-shift-001",
  platformCode: "forwarder_sandbox",
  accountId: null,
  status: "offline",
  eligibility: "pending",
  tokenExpiresAt: null,
  reauthRequired: false,
  lastOnlineAt: null,
  lastOfflineAt: null,
  lastHeartbeatAt: null,
  updatedAt: "2026-12-13T08:00:00.000Z",
  bindingState: "not_bound",
  canReceiveOrders: false,
};

describe("ShiftScreen platform availability vs bindable catalog (Re-review Finding 3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isFeatureEnabled.mockResolvedValue(true);
    mocks.listShifts.mockResolvedValue([activeShift]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("does not show Test Platform / Cannot Accept / Under Review for an unbound driver (initial or post-unbind) on active shift", async () => {
    // Matches PlatformPresenceController.getSummary(driver).data after
    // separating bindablePlatforms from presences (both never-bound and
    // post bind->unbind).
    mocks.getPlatformPresence.mockResolvedValue({
      driverId: "driver-shift-001",
      presences: [],
      bindablePlatforms: [notBoundSandbox],
      adapterStatuses: [
        {
          platformCode: "forwarder_sandbox",
          status: "healthy",
          blockingReason: null,
          lastSyncAt: null,
        },
      ],
    });

    const renderer = await renderShift();
    try {
      const visible = visibleStrings(renderer).join("\n");
      expect(visible).not.toContain("測試平台");
      expect(visible).not.toContain("不可接單");
      expect(visible).not.toContain("資格審核中");
      expect(visible).not.toContain("資格仍在審核");
    } finally {
      await act(async () => renderer.unmount());
    }

    mocks.getPlatformPresence.mockResolvedValue({
      driverId: "driver-shift-001",
      presences: [],
      bindablePlatforms: [
        {
          ...notBoundSandbox,
          lastOnlineAt: "2026-12-13T07:30:00.000Z",
          lastOfflineAt: "2026-12-13T07:45:00.000Z",
          updatedAt: "2026-12-13T07:45:00.000Z",
        },
      ],
      adapterStatuses: [
        {
          platformCode: "forwarder_sandbox",
          status: "healthy",
          blockingReason: null,
          lastSyncAt: null,
        },
      ],
    });

    const postUnbindRenderer = await renderShift();
    try {
      const visible = visibleStrings(postUnbindRenderer).join("\n");
      expect(visible).not.toContain("測試平台");
      expect(visible).not.toContain("不可接單");
      expect(visible).not.toContain("資格審核中");
      expect(visible).not.toContain("資格仍在審核");
    } finally {
      await act(async () => postUnbindRenderer.unmount());
    }
  });

  it("still shows genuine pending eligibility for a real bound platform while on active shift", async () => {
    mocks.getPlatformPresence.mockResolvedValue({
      driverId: "driver-shift-001",
      presences: [
        {
          driverId: "driver-shift-001",
          platformCode: "uber",
          accountId: "acct-uber-pending",
          status: "offline",
          eligibility: "pending",
          tokenExpiresAt: null,
          reauthRequired: false,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T08:00:00.000Z",
          bindingState: "bound_offline",
          canReceiveOrders: false,
        },
      ],
      adapterStatuses: [],
    });

    const renderer = await renderShift();
    try {
      const visible = visibleStrings(renderer).join("\n");
      expect(visible).toContain("Uber");
      expect(visible).toContain("資格審核中");
      expect(visible).toContain("資格仍在審核");
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  it("shows Test Platform when forwarder_sandbox is genuinely bound and online", async () => {
    mocks.getPlatformPresence.mockResolvedValue({
      driverId: "driver-shift-001",
      presences: [
        {
          driverId: "driver-shift-001",
          platformCode: "forwarder_sandbox",
          accountId: "sandbox-driver-shift-001",
          status: "online",
          eligibility: "eligible",
          tokenExpiresAt: null,
          reauthRequired: false,
          lastOnlineAt: "2026-12-13T08:00:00.000Z",
          lastOfflineAt: null,
          lastHeartbeatAt: "2026-12-13T08:00:00.000Z",
          updatedAt: "2026-12-13T08:00:00.000Z",
          bindingState: "bound_online",
          canReceiveOrders: true,
        },
      ],
      adapterStatuses: [
        {
          platformCode: "forwarder_sandbox",
          status: "healthy",
          blockingReason: null,
          lastSyncAt: null,
        },
      ],
    });

    const renderer = await renderShift();
    try {
      const visible = visibleStrings(renderer).join("\n");
      expect(visible).toContain("測試平台");
      expect(visible).toContain("可接單");
    } finally {
      await act(async () => renderer.unmount());
    }
  });
});
