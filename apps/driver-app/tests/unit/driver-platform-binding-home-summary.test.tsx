import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getPlatformPresence } = vi.hoisted(() => ({
  getPlatformPresence: vi.fn(),
}));

vi.mock("react-native", () => {
  const primitives = Object.fromEntries(
    [
      "ActivityIndicator",
      "KeyboardAvoidingView",
      "Pressable",
      "ScrollView",
      "Text",
      "TextInput",
      "TouchableOpacity",
      "View",
      "SafeAreaView",
    ].map((name) => [name, name]),
  );
  return {
    ...primitives,
    Platform: {
      OS: "ios",
      select: (value: Record<string, unknown>) => value.ios ?? value.default,
    },
    StyleSheet: {
      create: <T,>(value: T) => value,
      hairlineWidth: 1,
    },
  };
});

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: "SafeAreaView",
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));

vi.mock("expo-router", () => ({
  Redirect: "Redirect",
  useFocusEffect: () => {},
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@drts/contracts", () => import("../../../../packages/contracts/src/platform-codes"));

vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => ({
    listUnifiedDriverTasks: async () => [],
    listDriverTasks: async () => [],
    getPlatformPresence,
    isFeatureEnabled: async () => true,
    getList: async () => [],
    listShifts: async () => [],
    getOrder: async () => null,
  }),
  getDriverId: () => "driver-home-001",
  isDriverIdentityProvisioned: () => true,
  initializeDriverIdentity: async () => null,
  hasUndeliveredSosOfSignedInDriver: async () => false,
  registerProtectedCacheClearHandler: () => () => {},
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
}));

vi.mock("@/lib/driver-locale-context", async () => {
  const { getDriverStringResources } = await import("../../lib/strings");
  return {
    useDriverLocale: () => "zh-TW",
    useDriverStringResources: () => getDriverStringResources("zh-TW"),
  };
});

import DriverHomeScreen from "../../app/index";

type TestNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: (TestNode | string)[];
};

type Renderer = ReactTestRenderer & {
  root: { findAll(predicate: (node: TestNode) => boolean): TestNode[] };
};

async function mountHome(): Promise<Renderer> {
  let screen!: Renderer;
  await act(async () => {
    screen = create(<DriverHomeScreen />) as Renderer;
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return screen;
}

function flattenChildren(children: unknown): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map(flattenChildren).join("");
  }
  if (typeof children === "object" && "props" in (children as object)) {
    return flattenChildren((children as TestNode).props?.children);
  }
  return "";
}

function visibleText(screen: Renderer): string[] {
  return screen.root
    .findAll((node) => node.type === "Text")
    .map((node) => flattenChildren(node.props.children));
}

beforeEach(() => {
  getPlatformPresence.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("DriverHomeScreen externalPresences filtering for not_bound", () => {
  it("excludes synthesized not_bound row from platform rows, reauth prompts, counts, and empty-state summary", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-home-001",
      presences: [
        {
          driverId: "driver-home-001",
          platformCode: "forwarder_sandbox",
          status: "offline",
          bindingState: "not_bound",
          accountId: null,
          eligibility: "pending",
          reauthRequired: true,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T08:00:00Z",
        },
      ],
      adapterStatuses: [
        {
          platformCode: "forwarder_sandbox",
          status: "degraded",
          blockingReason: "sandbox_degraded",
          lastSyncAt: null,
        },
      ],
    });

    const screen = await mountHome();
    try {
      const texts = visibleText(screen);
      expect(texts).toContain("在線 0／1");
      expect(texts).not.toContain("在線 0／2");
      expect(texts).not.toContain("Forwarder Sandbox");
      expect(texts.some((t) => t.includes("資格待審核"))).toBe(false);
      expect(texts.some((t) => t.includes("重新授權 1"))).toBe(false);
      expect(texts.some((t) => t.includes("Forwarder Sandbox 需重新授權"))).toBe(
        false,
      );
      expect(texts.some((t) => t.includes("連線不穩 1"))).toBe(false);
      expect(texts).toContain("尚未綁定外部平台");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("excludes post-unbind not_bound row from home platform rows, counts, and eligibility summary", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-home-001",
      presences: [
        {
          driverId: "driver-home-001",
          platformCode: "forwarder_sandbox",
          status: "offline",
          bindingState: "not_bound",
          accountId: null,
          eligibility: "pending",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: "2026-12-13T07:40:00Z",
          lastOfflineAt: "2026-12-13T07:55:00Z",
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T07:55:00Z",
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mountHome();
    try {
      const texts = visibleText(screen);
      expect(texts).toContain("在線 0／1");
      expect(texts).not.toContain("Forwarder Sandbox");
      expect(texts.some((t) => t.includes("資格待審核"))).toBe(false);
      expect(texts).toContain("尚未綁定外部平台");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("excludes not_bound in mixed platforms while preserving legacy records without bindingState and valid states", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-home-001",
      presences: [
        {
          driverId: "driver-home-001",
          platformCode: "forwarder_sandbox",
          status: "offline",
          bindingState: "not_bound",
          accountId: null,
          eligibility: "pending",
          reauthRequired: true,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T08:00:00Z",
        },
        {
          driverId: "driver-home-001",
          platformCode: "uber",
          status: "online",
          bindingState: "bound_online",
          accountId: "acct-uber-1",
          eligibility: "eligible",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: "2026-12-13T07:50:00Z",
          lastOfflineAt: null,
          lastHeartbeatAt: "2026-12-13T08:00:00Z",
          updatedAt: "2026-12-13T08:00:00Z",
        },
        {
          // Legacy record without bindingState must be preserved.
          driverId: "driver-home-001",
          platformCode: "grab",
          status: "offline",
          accountId: "acct-grab-1",
          eligibility: "eligible",
          reauthRequired: true,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: "2026-12-13T07:30:00Z",
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T07:30:00Z",
        },
        {
          driverId: "driver-home-001",
          platformCode: "line-taxi",
          status: "offline",
          bindingState: "suspended",
          accountId: "acct-line-1",
          eligibility: "ineligible",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: "2026-12-13T07:00:00Z",
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T07:00:00Z",
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mountHome();
    try {
      const texts = visibleText(screen);
      expect(texts).toContain("在線 1／4");
      expect(texts).not.toContain("在線 1／5");
      expect(texts).not.toContain("Forwarder Sandbox");
      expect(texts.some((t) => t.includes("資格待審核"))).toBe(false);
      expect(texts).toContain("Uber");
      expect(texts).toContain("Grab");
      expect(texts).toContain("LINE Taxi");
      expect(texts).toContain("目前不可接該平台任務");
      expect(texts).toContain("重新授權 1");
      expect(texts).toContain("Grab 需重新授權");
      expect(texts).not.toContain("Forwarder Sandbox 需重新授權");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("still shows genuinely pending eligibility for a bound platform while hiding not_bound", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-home-001",
      presences: [
        {
          driverId: "driver-home-001",
          platformCode: "forwarder_sandbox",
          status: "offline",
          bindingState: "not_bound",
          accountId: null,
          eligibility: "pending",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T08:00:00Z",
        },
        {
          driverId: "driver-home-001",
          platformCode: "uber",
          status: "offline",
          bindingState: "bound_offline",
          accountId: "acct-uber-pending",
          eligibility: "pending",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T08:00:00Z",
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mountHome();
    try {
      const texts = visibleText(screen);
      expect(texts).toContain("在線 0／2");
      expect(texts).toContain("Uber");
      expect(texts).toContain("資格待審核");
      expect(texts).not.toContain("Forwarder Sandbox");
      expect(texts).not.toContain("尚未綁定外部平台");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Re-review Finding 3: scopes home explanation when bindablePlatforms exists while preserving legacy copy when no bindable platform exists", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-home-001",
      presences: [],
      bindablePlatforms: [
        {
          driverId: "driver-home-001",
          platformCode: "forwarder_sandbox",
          status: "offline",
          bindingState: "not_bound",
          accountId: null,
          eligibility: "pending",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T08:00:00Z",
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mountHome();
    try {
      const texts = visibleText(screen);
      expect(texts.some((t) => t.includes("目前無法在 App 內綁定外部平台"))).toBe(
        false,
      );
      expect(texts.some((t) => t.includes("僅支援在 App 內綁定測試平台"))).toBe(
        true,
      );
    } finally {
      await act(async () => screen.unmount());
    }

    // Legacy API (no bindablePlatforms, presences: []) preserves original fallback copy.
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-home-001",
      presences: [],
      adapterStatuses: [],
    });

    const legacyScreen = await mountHome();
    try {
      const texts = visibleText(legacyScreen);
      expect(texts.some((t) => t.includes("目前無法在 App 內綁定外部平台"))).toBe(
        true,
      );
    } finally {
      await act(async () => legacyScreen.unmount());
    }
  });

  it("Re-review Finding 4a: shows unbound busy platform with busy reason on Home while hiding unbound online/offline", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-home-001",
      presences: [
        {
          driverId: "driver-home-001",
          platformCode: "uber",
          status: "busy",
          bindingState: "not_bound",
          accountId: null,
          eligibility: "eligible",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T08:00:00Z",
        },
        {
          driverId: "driver-home-001",
          platformCode: "grab",
          status: "online",
          bindingState: "not_bound",
          accountId: null,
          eligibility: "eligible",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T08:00:00Z",
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mountHome();
    try {
      const texts = visibleText(screen);
      expect(texts).toContain("Uber");
      expect(texts).toContain("正在這個平台載客");
      expect(texts).not.toContain("Grab");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Round 10 Finding 1: does not show 'clock in to accept tasks' (m2034) on Home when unbound driver has active incident hold", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-home-001",
      presences: [],
      bindablePlatforms: [
        {
          driverId: "driver-home-001",
          platformCode: "forwarder_sandbox",
          status: "offline",
          bindingState: "not_bound",
          accountId: null,
          eligibility: "pending",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-13T08:00:00Z",
          canReceiveOrders: false,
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
      driverSuppression: { incidentHeld: true, onLeave: false },
      ownedDispatchBlock: null,
    });

    const screen = await mountHome();
    try {
      const joined = visibleText(screen).join("\n");
      expect(joined).toContain("新的派單暫時不會送達");
      expect(joined).not.toContain("上班打卡後就能接單");
    } finally {
      await act(async () => screen.unmount());
    }
  });
});
