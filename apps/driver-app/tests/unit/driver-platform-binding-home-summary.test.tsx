import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  getPlatformPresence,
  listShifts,
  listUnifiedDriverTasks,
  routerPush,
  localeState,
} = vi.hoisted(() => ({
  getPlatformPresence: vi.fn(),
  listShifts: vi.fn(),
  listUnifiedDriverTasks: vi.fn(),
  routerPush: vi.fn(),
  localeState: { locale: "zh-TW" as "zh-TW" | "en" },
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
  useRouter: () => ({ push: routerPush, replace: vi.fn() }),
}));

vi.mock("@drts/contracts", () => import("../../../../packages/contracts/src/platform-codes"));

vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => ({
    listUnifiedDriverTasks,
    listDriverTasks: async () => [],
    getPlatformPresence,
    isFeatureEnabled: async () => true,
    getList: async () => [],
    listShifts,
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
    useDriverLocale: () => localeState.locale,
    useDriverStringResources: () =>
      getDriverStringResources(localeState.locale),
  };
});

import DriverHomeScreen from "../../app/index";
import { commitDriverLocale } from "../../lib/driver-locale";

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
  listShifts.mockReset().mockResolvedValue([]);
  listUnifiedDriverTasks.mockReset().mockResolvedValue([]);
  routerPush.mockReset();
  localeState.locale = "zh-TW";
  commitDriverLocale("zh-TW", "driver-home-001");
});

afterEach(() => {
  localeState.locale = "zh-TW";
  commitDriverLocale("zh-TW", "driver-home-001");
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
      expect(joined).not.toMatch(/上班打卡後就能接/);
      expect(joined).toContain("目前因事故暫停配對與車隊派單");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Round 10b Finding 1: suppresses off-shift fleet-dispatch guarantees under incident_hold (after bind/unbind), onLeave, and real-platform busy, and restores on clear + isolates sandbox + en locale", async () => {
    const sandboxNotBound = {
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
    };
    const healthySandboxAdapter = [
      {
        platformCode: "forwarder_sandbox",
        status: "healthy",
        blockingReason: null,
        lastSyncAt: null,
      },
    ];

    // 1) After bind -> unbind sandbox while incident hold persists -> stays not_bound & never promises clock-in dispatch
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-home-001",
      presences: [],
      bindablePlatforms: [sandboxNotBound],
      adapterStatuses: healthySandboxAdapter,
      driverSuppression: { incidentHeld: true, onLeave: false },
      ownedDispatchBlock: null,
    });
    const unboundHeldAfterUnbind = await mountHome();
    try {
      const joined = visibleText(unboundHeldAfterUnbind).join("\n");
      expect(joined).not.toMatch(/上班打卡後就能接/);
      expect(joined).toContain("新的派單暫時不會送達");
      expect(joined).toContain("目前因事故暫停配對與車隊派單");
      expect(joined).toContain("尚未綁定外部平台");
    } finally {
      await act(async () => unboundHeldAfterUnbind.unmount());
    }

    // 2) onLeave: true (no incident hold) -> suppresses off-shift m1848 & m2034
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-home-001",
      presences: [],
      bindablePlatforms: [sandboxNotBound],
      adapterStatuses: healthySandboxAdapter,
      driverSuppression: { incidentHeld: false, onLeave: true },
      ownedDispatchBlock: null,
    });
    const onLeaveScreen = await mountHome();
    try {
      const joined = visibleText(onLeaveScreen).join("\n");
      expect(joined).not.toMatch(/上班打卡後就能接/);
      expect(joined).toContain("目前請假中");
      expect(joined).toContain("新的派單暫時不會送達");
    } finally {
      await act(async () => onLeaveScreen.unmount());
    }

    // 3) Real platform uber busy (ownedDispatchBlock busy) -> suppresses off-shift m1848
    getPlatformPresence.mockResolvedValueOnce({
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
          canReceiveOrders: false,
        },
      ],
      bindablePlatforms: [sandboxNotBound],
      adapterStatuses: healthySandboxAdapter,
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
    });
    const busyScreen = await mountHome();
    try {
      const joined = visibleText(busyScreen).join("\n");
      expect(joined).not.toMatch(/上班打卡後就能接/);
      expect(joined).toContain("您目前在其他外部平台載客中");
    } finally {
      await act(async () => busyScreen.unmount());
    }

    // 4) Recovery when suppression / busy cleared -> restores m1848 and m2034
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-home-001",
      presences: [],
      bindablePlatforms: [sandboxNotBound],
      adapterStatuses: healthySandboxAdapter,
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: null,
    });
    const recoveredScreen = await mountHome();
    try {
      const joined = visibleText(recoveredScreen).join("\n");
      expect(joined).toContain("上班打卡後就能接車隊派單。");
      expect(joined).toContain("上班打卡後就能接單");
    } finally {
      await act(async () => recoveredScreen.unmount());
    }

    // 5) Sandbox isolation: forwarder_sandbox busy/offline does NOT suppress owned-fleet dispatch
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-home-001",
      presences: [
        {
          ...sandboxNotBound,
          status: "busy",
          bindingState: "bound_online",
          accountId: "sandbox-driver-home-001",
          eligibility: "eligible",
          canReceiveOrders: false,
        },
      ],
      bindablePlatforms: [
        {
          ...sandboxNotBound,
          status: "busy",
          bindingState: "bound_online",
          accountId: "sandbox-driver-home-001",
          eligibility: "eligible",
          canReceiveOrders: false,
        },
      ],
      adapterStatuses: healthySandboxAdapter,
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: null,
    });
    const sandboxIsolatedScreen = await mountHome();
    try {
      const joined = visibleText(sandboxIsolatedScreen).join("\n");
      expect(joined).toContain("上班打卡後就能接車隊派單。");
    } finally {
      await act(async () => sandboxIsolatedScreen.unmount());
    }

    // 6) English locale check under incidentHeld, onLeave, uber busy, and recovery
    localeState.locale = "en";
    commitDriverLocale("en", "driver-home-001");
    for (const payload of [
      {
        driverId: "driver-home-001",
        presences: [],
        bindablePlatforms: [sandboxNotBound],
        adapterStatuses: healthySandboxAdapter,
        driverSuppression: { incidentHeld: true, onLeave: false },
        ownedDispatchBlock: null,
      },
      {
        driverId: "driver-home-001",
        presences: [],
        bindablePlatforms: [sandboxNotBound],
        adapterStatuses: healthySandboxAdapter,
        driverSuppression: { incidentHeld: false, onLeave: true },
        ownedDispatchBlock: null,
      },
      {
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
            canReceiveOrders: false,
          },
        ],
        bindablePlatforms: [sandboxNotBound],
        adapterStatuses: healthySandboxAdapter,
        driverSuppression: { incidentHeld: false, onLeave: false },
        ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
      },
    ]) {
      getPlatformPresence.mockResolvedValueOnce(payload);
      const enSuppressed = await mountHome();
      try {
        const joined = visibleText(enSuppressed).join("\n");
        expect(joined).not.toMatch(/clock in to accept/i);
      } finally {
        await act(async () => enSuppressed.unmount());
      }
    }

    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-home-001",
      presences: [],
      bindablePlatforms: [sandboxNotBound],
      adapterStatuses: healthySandboxAdapter,
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: null,
    });
    const enRecovered = await mountHome();
    try {
      const joined = visibleText(enRecovered).join("\n");
      expect(joined).toContain("Clock in to accept fleet dispatches.");
    } finally {
      await act(async () => enRecovered.unmount());
    }
  });

  it("Round 10d Finding 2A: on-leave off-shift driver is not prompted to clock in immediately on Home in zh-TW and en, routes View shift to /shift, and restores on leave end", async () => {
    const suspendedSandbox = {
      driverId: "driver-home-001",
      platformCode: "forwarder_sandbox",
      status: "offline",
      bindingState: "suspended",
      accountId: "sandbox-driver-home-001",
      eligibility: "ineligible",
      reauthRequired: false,
      tokenExpiresAt: null,
      lastOnlineAt: null,
      lastOfflineAt: null,
      lastHeartbeatAt: null,
      updatedAt: "2026-12-13T08:00:00Z",
      canReceiveOrders: false,
    };
    const boundOfflineSandbox = {
      ...suspendedSandbox,
      bindingState: "bound_offline",
      eligibility: "eligible",
    };

    for (const locale of ["zh-TW", "en"] as const) {
      localeState.locale = locale;
      commitDriverLocale(locale, "driver-home-001");
      listShifts.mockResolvedValue([]);
      listUnifiedDriverTasks.mockResolvedValue([]);
      routerPush.mockReset();

      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-home-001",
        presences: [suspendedSandbox],
        bindablePlatforms: [suspendedSandbox],
        adapterStatuses: [
          {
            platformCode: "forwarder_sandbox",
            status: "healthy",
            blockingReason: null,
            lastSyncAt: null,
          },
        ],
        driverSuppression: { incidentHeld: false, onLeave: true },
        ownedDispatchBlock: null,
      });

      const onLeaveScreen = await mountHome();
      try {
        const joined = visibleText(onLeaveScreen).join("\n");
        if (locale === "zh-TW") {
          expect(joined).not.toContain("先開始班次");
          expect(joined).not.toContain("最優先要做的是先啟動班次");
          expect(joined).not.toContain("前往打卡");
          expect(joined).toContain("請假期間無法打卡上班");
          expect(joined).toContain(
            "目前請假中，暫停上班打卡與車隊派單，待休假結束後恢復。",
          );
          expect(joined).toContain("查看班次");
        } else {
          expect(joined).not.toContain("Start a shift first");
          expect(joined).not.toContain("starting one is the first priority");
          expect(joined).not.toContain("Go to clock-in");
          expect(joined).toContain("You cannot clock in while on leave");
          expect(joined).toContain(
            "You are currently on leave; clocking in and fleet dispatch are paused until leave ends.",
          );
          expect(joined).toContain("View shift");
          expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
        }

        const viewShiftBtn = onLeaveScreen.root.findAll(
          (node) =>
            (node.type === "Pressable" || node.type === "TouchableOpacity") &&
            typeof node.props.onPress === "function" &&
            flattenChildren(node.props.children).includes(
              locale === "zh-TW" ? "查看班次" : "View shift",
            ),
        )[0];
        expect(viewShiftBtn).toBeDefined();
        await act(async () => {
          (viewShiftBtn!.props.onPress as () => void)();
        });
        expect(routerPush).toHaveBeenCalledWith("/shift");
      } finally {
        await act(async () => onLeaveScreen.unmount());
      }

      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-home-001",
        presences: [boundOfflineSandbox],
        bindablePlatforms: [boundOfflineSandbox],
        adapterStatuses: [
          {
            platformCode: "forwarder_sandbox",
            status: "healthy",
            blockingReason: null,
            lastSyncAt: null,
          },
        ],
        driverSuppression: { incidentHeld: false, onLeave: false },
        ownedDispatchBlock: null,
      });

      const recoveredScreen = await mountHome();
      try {
        const joined = visibleText(recoveredScreen).join("\n");
        if (locale === "zh-TW") {
          expect(joined).toContain("先開始班次");
          expect(joined).toContain("前往打卡");
        } else {
          expect(joined).toContain("Start a shift first");
          expect(joined).toContain("Go to clock-in");
        }
      } finally {
        await act(async () => recoveredScreen.unmount());
      }
    }
  });

  it("Round 10d Finding 2B: on-shift driver with no tasks and active incident hold after unbinding unique sandbox does not show standing-by dispatch copy, preserves shift facts, task priority, and sandbox isolation", async () => {
    const activeShift = {
      shiftId: "shift-home-001",
      driverId: "driver-home-001",
      status: "active",
      clockedInAt: "2026-12-13T07:00:00Z",
      clockedOutAt: null,
    };
    const sandboxNotBound = {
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
    };
    const healthySandboxAdapter = [
      {
        platformCode: "forwarder_sandbox",
        status: "healthy",
        blockingReason: null,
        lastSyncAt: null,
      },
    ];

    for (const locale of ["zh-TW", "en"] as const) {
      localeState.locale = locale;
      commitDriverLocale(locale, "driver-home-001");
      listShifts.mockResolvedValue([activeShift]);
      listUnifiedDriverTasks.mockResolvedValue([]);

      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-home-001",
        presences: [],
        bindablePlatforms: [sandboxNotBound],
        adapterStatuses: healthySandboxAdapter,
        driverSuppression: { incidentHeld: true, onLeave: false },
        ownedDispatchBlock: null,
      });

      const heldScreen = await mountHome();
      try {
        const joined = visibleText(heldScreen).join("\n");
        if (locale === "zh-TW") {
          expect(joined).not.toContain("新的派單會出現在這裡");
          expect(joined).not.toContain("工作台待命中");
          expect(joined).toContain("事故暫停中");
          expect(joined).toContain("目前因事故暫停配對與車隊派單，待解除後恢復。");
          expect(joined).toContain("上班中 · 事故暫停中");
          expect(joined).toContain("在線 0／1");
          expect(joined).toContain("新的派單暫時不會送達");
        } else {
          expect(joined).not.toContain("New dispatches will appear here");
          expect(joined).not.toContain("Workspace standing by");
          expect(joined).toContain("Incident hold");
          expect(joined).toContain(
            "Matching and fleet dispatch are paused due to an active incident hold until it is lifted.",
          );
          expect(joined).toContain("On shift · Incident hold");
          expect(joined).toContain("Online 0/1");
          expect(joined).toContain("New dispatches will not arrive right now");
          expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
        }
      } finally {
        await act(async () => heldScreen.unmount());
      }

      // Existing task priority preserved while on-shift + incident hold
      listUnifiedDriverTasks.mockResolvedValueOnce([
        {
          taskId: "task-awaiting-001",
          orderId: "order-awaiting-001",
          orderDomain: "forwarded",
          sourcePlatform: "uber",
          platformDisplayName: "Uber",
          driverActionState: "awaiting_platform",
          localStatus: "offered",
          allowedActions: [],
          pickupSummary: "台北車站",
          dropoffSummary: "松山機場",
          updatedAt: "2026-12-13T08:05:00Z",
        },
      ]);
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-home-001",
        presences: [],
        bindablePlatforms: [sandboxNotBound],
        adapterStatuses: healthySandboxAdapter,
        driverSuppression: { incidentHeld: true, onLeave: false },
        ownedDispatchBlock: null,
      });
      const taskPriorityScreen = await mountHome();
      try {
        const joined = visibleText(taskPriorityScreen).join("\n");
        expect(joined).toContain(
          locale === "zh-TW"
            ? "等待平台確認"
            : "Awaiting platform confirmation",
        );
      } finally {
        await act(async () => taskPriorityScreen.unmount());
      }
      listUnifiedDriverTasks.mockResolvedValue([]);

      // Clearing incident hold restores standing-by copy
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-home-001",
        presences: [],
        bindablePlatforms: [sandboxNotBound],
        adapterStatuses: healthySandboxAdapter,
        driverSuppression: { incidentHeld: false, onLeave: false },
        ownedDispatchBlock: null,
      });
      const clearedScreen = await mountHome();
      try {
        const joined = visibleText(clearedScreen).join("\n");
        if (locale === "zh-TW") {
          expect(joined).toContain("工作台待命中");
          expect(joined).toContain("新的派單會出現在這裡");
          expect(joined).toContain("在線 1／1");
        } else {
          expect(joined).toContain("Workspace standing by");
          expect(joined).toContain("New dispatches will appear here");
          expect(joined).toContain("Online 1/1");
        }
      } finally {
        await act(async () => clearedScreen.unmount());
      }

      // Sandbox busy isolation when on-shift and NOT held
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-home-001",
        presences: [
          {
            ...sandboxNotBound,
            status: "busy",
            bindingState: "bound_online",
            accountId: "sandbox-driver-home-001",
            eligibility: "eligible",
            canReceiveOrders: false,
          },
        ],
        bindablePlatforms: [
          {
            ...sandboxNotBound,
            status: "busy",
            bindingState: "bound_online",
            accountId: "sandbox-driver-home-001",
            eligibility: "eligible",
            canReceiveOrders: false,
          },
        ],
        adapterStatuses: healthySandboxAdapter,
        driverSuppression: { incidentHeld: false, onLeave: false },
        ownedDispatchBlock: null,
      });
      const sandboxBusyScreen = await mountHome();
      try {
        const joined = visibleText(sandboxBusyScreen).join("\n");
        if (locale === "zh-TW") {
          expect(joined).toContain("工作台待命中");
          expect(joined).toContain("新的派單會出現在這裡");
        } else {
          expect(joined).toContain("Workspace standing by");
          expect(joined).toContain("New dispatches will appear here");
        }
      } finally {
        await act(async () => sandboxBusyScreen.unmount());
      }
    }
  });

  it("Round 10f: suppresses fleet standby/dispatch prompts when uber is busy even if forwarder_sandbox is online (healthy or down), preserves shift facts, unbind/clear recovery, and reauth/task priority", async () => {
    const activeShift = {
      shiftId: "shift-home-r10f-busy",
      driverId: "driver-home-001",
      status: "active",
      clockedInAt: "2026-12-13T07:00:00Z",
      clockedOutAt: null,
    };
    const uberBusy = {
      driverId: "driver-home-001",
      platformCode: "uber",
      status: "busy",
      bindingState: "not_bound",
      accountId: null,
      eligibility: "eligible",
      reauthRequired: false,
      tokenExpiresAt: null,
      lastOnlineAt: "2026-12-13T07:50:00Z",
      lastOfflineAt: null,
      lastHeartbeatAt: "2026-12-13T08:00:00Z",
      updatedAt: "2026-12-13T08:00:00Z",
      canReceiveOrders: false,
    };
    const sandboxBase = {
      driverId: "driver-home-001",
      platformCode: "forwarder_sandbox",
      accountId: "sandbox-driver-home-001",
      reauthRequired: false,
      tokenExpiresAt: null,
      lastOnlineAt: "2026-12-13T08:00:00Z",
      lastOfflineAt: null,
      lastHeartbeatAt: "2026-12-13T08:00:00Z",
      updatedAt: "2026-12-13T08:00:00Z",
    };
    const sandboxBoundOffline = {
      ...sandboxBase,
      status: "offline",
      bindingState: "bound_offline",
      eligibility: "eligible",
      canReceiveOrders: false,
    };
    const sandboxBoundOnlineHealthy = {
      ...sandboxBase,
      status: "online",
      bindingState: "bound_online",
      eligibility: "eligible",
      canReceiveOrders: true,
    };
    const sandboxBoundOnlineDown = {
      ...sandboxBase,
      status: "online",
      bindingState: "degraded",
      eligibility: "eligible",
      canReceiveOrders: false,
    };
    const sandboxNotBound = {
      ...sandboxBase,
      accountId: null,
      status: "offline",
      bindingState: "not_bound",
      eligibility: "pending",
      lastOnlineAt: null,
      lastHeartbeatAt: null,
      canReceiveOrders: false,
    };

    for (const locale of ["zh-TW", "en"] as const) {
      localeState.locale = locale;
      commitDriverLocale(locale, "driver-home-001");

      for (const onShift of [true, false] as const) {
        listShifts.mockResolvedValue(onShift ? [activeShift] : []);
        listUnifiedDriverTasks.mockResolvedValue([]);

        // Step A: sandbox bound_offline while uber busy -> already suppressed
        getPlatformPresence.mockResolvedValueOnce({
          driverId: "driver-home-001",
          presences: [uberBusy, sandboxBoundOffline],
          bindablePlatforms: [sandboxBoundOffline],
          adapterStatuses: [
            {
              platformCode: "forwarder_sandbox",
              status: "healthy",
              blockingReason: null,
              lastSyncAt: null,
            },
          ],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
        });
        const offlineStep = await mountHome();
        try {
          const joined = visibleText(offlineStep).join("\n");
          expect(joined).not.toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
          expect(joined).not.toContain(
            locale === "zh-TW"
              ? "新的派單會優先出現在這裡"
              : "New dispatches will appear here first",
          );
        } finally {
          await act(async () => offlineStep.unmount());
        }

        // Step B: sandbox online (healthy & down) while uber busy -> still suppressed
        for (const healthStatus of ["healthy", "down"] as const) {
          const sandboxOnlineRecord =
            healthStatus === "healthy"
              ? sandboxBoundOnlineHealthy
              : sandboxBoundOnlineDown;
          getPlatformPresence.mockResolvedValueOnce({
            driverId: "driver-home-001",
            presences: [uberBusy, sandboxOnlineRecord],
            bindablePlatforms: [sandboxOnlineRecord],
            adapterStatuses: [
              {
                platformCode: "forwarder_sandbox",
                status: healthStatus,
                blockingReason:
                  healthStatus === "down" ? "adapter down" : null,
                lastSyncAt: null,
              },
            ],
            driverSuppression: { incidentHeld: false, onLeave: false },
            ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
          });

          const onlineStep = await mountHome();
          try {
            const joined = visibleText(onlineStep).join("\n");
            if (locale === "zh-TW") {
              expect(joined).not.toContain("工作台待命中");
              expect(joined).not.toContain("新的派單會出現在這裡");
              expect(joined).not.toContain("新的派單會優先出現在這裡");
              if (onShift) {
                expect(joined).toContain("上班中 · 外部平台載客中");
                expect(joined).toContain("暫停派單中");
                expect(joined).toContain(
                  "您目前在其他外部平台載客中，車隊派單暫停指派。",
                );
                expect(joined).toContain(
                  healthStatus === "healthy" ? "在線 1／3" : "在線 0／3",
                );
              } else {
                expect(joined).toContain("車隊派單暫停指派");
                expect(joined).toContain(
                  healthStatus === "healthy" ? "在線 1／3" : "在線 0／3",
                );
              }
            } else {
              expect(joined).not.toContain("Workspace standing by");
              expect(joined).not.toContain("New dispatches will appear here");
              expect(joined).not.toContain(
                "New dispatches will appear here first",
              );
              if (onShift) {
                expect(joined).toContain("On shift · Busy on external platform");
                expect(joined).toContain("Dispatch paused");
                expect(joined).toContain(
                  "You are on a trip on another platform; fleet dispatch is paused.",
                );
                expect(joined).toContain(
                  healthStatus === "healthy" ? "Online 1/3" : "Online 0/3",
                );
              } else {
                expect(joined).toContain("fleet dispatch is paused");
                expect(joined).toContain(
                  healthStatus === "healthy" ? "Online 1/3" : "Online 0/3",
                );
              }
              expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
            }
          } finally {
            await act(async () => onlineStep.unmount());
          }
        }

        // Step C: unbind sandbox while uber busy -> remains suppressed
        getPlatformPresence.mockResolvedValueOnce({
          driverId: "driver-home-001",
          presences: [uberBusy],
          bindablePlatforms: [sandboxNotBound],
          adapterStatuses: [
            {
              platformCode: "forwarder_sandbox",
              status: "healthy",
              blockingReason: null,
              lastSyncAt: null,
            },
          ],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
        });
        const afterUnbind = await mountHome();
        try {
          const joined = visibleText(afterUnbind).join("\n");
          expect(joined).toContain(
            locale === "zh-TW" ? "在線 0／2" : "Online 0/2",
          );
          expect(joined).not.toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
          expect(joined).not.toContain(
            locale === "zh-TW"
              ? "新的派單會優先出現在這裡"
              : "New dispatches will appear here first",
          );
        } finally {
          await act(async () => afterUnbind.unmount());
        }

        // Step D: clear uber busy -> normal standing-by (onShift) / clock-in (offShift)
        getPlatformPresence.mockResolvedValueOnce({
          driverId: "driver-home-001",
          presences: [],
          bindablePlatforms: [sandboxNotBound],
          adapterStatuses: [
            {
              platformCode: "forwarder_sandbox",
              status: "healthy",
              blockingReason: null,
              lastSyncAt: null,
            },
          ],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: null,
        });
        const cleared = await mountHome();
        try {
          const joined = visibleText(cleared).join("\n");
          if (onShift) {
            expect(joined).toContain(
              locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
            );
            expect(joined).toContain(
              locale === "zh-TW"
                ? "新的派單會出現在這裡"
                : "New dispatches will appear here",
            );
          } else {
            expect(joined).toContain(
              locale === "zh-TW"
                ? "上班打卡後就能接車隊派單。"
                : "Clock in to accept fleet dispatches.",
            );
          }
        } finally {
          await act(async () => cleared.unmount());
        }
      }

      // Existing task and reauth priority preserved while uber busy + sandbox online
      listShifts.mockResolvedValue([activeShift]);
      listUnifiedDriverTasks.mockResolvedValueOnce([
        {
          taskId: "task-r10f-001",
          orderId: "order-r10f-001",
          orderDomain: "owned",
          sourcePlatform: "drts",
          platformDisplayName: "DRTS",
          driverActionState: "action_required",
          localStatus: "assigned",
          allowedActions: ["accept", "reject"],
          pickupSummary: "台北車站",
          dropoffSummary: "松山機場",
          updatedAt: "2026-12-13T08:05:00Z",
        },
      ]);
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-home-001",
        presences: [uberBusy, sandboxBoundOnlineHealthy],
        bindablePlatforms: [sandboxBoundOnlineHealthy],
        adapterStatuses: [
          {
            platformCode: "forwarder_sandbox",
            status: "healthy",
            blockingReason: null,
            lastSyncAt: null,
          },
        ],
        driverSuppression: { incidentHeld: false, onLeave: false },
        ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
      });
      const taskPriorityScreen = await mountHome();
      try {
        const joined = visibleText(taskPriorityScreen).join("\n");
        expect(joined).toContain(
          locale === "zh-TW" ? "接受任務" : "Accept task",
        );
      } finally {
        await act(async () => taskPriorityScreen.unmount());
      }

      listUnifiedDriverTasks.mockResolvedValue([]);
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-home-001",
        presences: [
          uberBusy,
          {
            ...sandboxBoundOnlineHealthy,
            bindingState: "reauth_required",
            reauthRequired: true,
            canReceiveOrders: false,
          },
        ],
        bindablePlatforms: [
          {
            ...sandboxBoundOnlineHealthy,
            bindingState: "reauth_required",
            reauthRequired: true,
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
        driverSuppression: { incidentHeld: false, onLeave: false },
        ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
      });
      const reauthPriorityScreen = await mountHome();
      try {
        const joined = visibleText(reauthPriorityScreen).join("\n");
        expect(joined).toContain(
          locale === "zh-TW"
            ? "先恢復 Forwarder Sandbox 授權"
            : "Restore Forwarder Sandbox authorization first",
        );
      } finally {
        await act(async () => reauthPriorityScreen.unmount());
      }
    }
  });

  it("Round 10f: suppresses fleet standby/dispatch prompts for bound uber heartbeat_expired and bound uber offline + sandbox online, and restores on heartbeat/online recovery", async () => {
    const activeShift = {
      shiftId: "shift-home-r10f-block",
      driverId: "driver-home-001",
      status: "active",
      clockedInAt: "2026-12-13T07:00:00Z",
      clockedOutAt: null,
    };
    const boundUberOnline = {
      driverId: "driver-home-001",
      platformCode: "uber",
      status: "online",
      bindingState: "bound_online",
      accountId: "uber-acct-001",
      eligibility: "eligible",
      reauthRequired: false,
      tokenExpiresAt: null,
      lastOnlineAt: "2026-12-13T07:50:00Z",
      lastOfflineAt: null,
      lastHeartbeatAt: "2026-12-13T07:54:00Z",
      updatedAt: "2026-12-13T07:54:00Z",
      canReceiveOrders: true,
    };
    const boundUberOffline = {
      ...boundUberOnline,
      status: "offline",
      bindingState: "bound_offline",
      lastOfflineAt: "2026-12-13T08:00:00Z",
      updatedAt: "2026-12-13T08:00:00Z",
      canReceiveOrders: false,
    };
    const sandboxOnline = {
      driverId: "driver-home-001",
      platformCode: "forwarder_sandbox",
      status: "online",
      bindingState: "bound_online",
      accountId: "sandbox-driver-home-001",
      eligibility: "eligible",
      reauthRequired: false,
      tokenExpiresAt: null,
      lastOnlineAt: "2026-12-13T08:00:00Z",
      lastOfflineAt: null,
      lastHeartbeatAt: "2026-12-13T08:00:00Z",
      updatedAt: "2026-12-13T08:00:00Z",
      canReceiveOrders: true,
    };
    const healthySandboxAdapter = [
      {
        platformCode: "forwarder_sandbox",
        status: "healthy",
        blockingReason: null,
        lastSyncAt: null,
      },
    ];

    for (const locale of ["zh-TW", "en"] as const) {
      localeState.locale = locale;
      commitDriverLocale(locale, "driver-home-001");

      for (const onShift of [true, false] as const) {
        listShifts.mockResolvedValue(onShift ? [activeShift] : []);
        listUnifiedDriverTasks.mockResolvedValue([]);

        // 1) Bound uber heartbeat_expired alone
        getPlatformPresence.mockResolvedValueOnce({
          driverId: "driver-home-001",
          presences: [boundUberOnline],
          bindablePlatforms: [],
          adapterStatuses: [],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: {
            platformCode: "uber",
            reason: "heartbeat_expired",
          },
        });
        const staleScreen = await mountHome();
        try {
          const joined = visibleText(staleScreen).join("\n");
          if (locale === "zh-TW") {
            expect(joined).not.toContain("工作台待命中");
            expect(joined).not.toContain("新的派單會出現在這裡");
            expect(joined).not.toContain("新的派單會優先出現在這裡");
            expect(joined).toContain("在線 0／2");
            if (onShift) {
              expect(joined).toContain("上班中 · 派單狀態以後端為準");
              expect(joined).toContain("暫停派單中");
            } else {
              expect(joined).toContain("車隊派單資格以後端即時判定為準。");
            }
          } else {
            expect(joined).not.toContain("Workspace standing by");
            expect(joined).not.toContain("New dispatches will appear here");
            expect(joined).not.toContain(
              "New dispatches will appear here first",
            );
            expect(joined).toContain("Online 0/2");
            if (onShift) {
              expect(joined).toContain(
                "On shift · Dispatch status determined by backend",
              );
              expect(joined).toContain("Dispatch paused");
            } else {
              expect(joined).toContain(
                "Fleet dispatch eligibility is determined live by the backend.",
              );
            }
            expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
          }
        } finally {
          await act(async () => staleScreen.unmount());
        }

        // 2) Bound uber offline + sandbox online
        getPlatformPresence.mockResolvedValueOnce({
          driverId: "driver-home-001",
          presences: [boundUberOffline, sandboxOnline],
          bindablePlatforms: [sandboxOnline],
          adapterStatuses: healthySandboxAdapter,
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: {
            platformCode: "uber",
            reason: "offline",
          },
        });
        const offlineUberScreen = await mountHome();
        try {
          const joined = visibleText(offlineUberScreen).join("\n");
          if (locale === "zh-TW") {
            expect(joined).not.toContain("工作台待命中");
            expect(joined).not.toContain("新的派單會出現在這裡");
            expect(joined).not.toContain("新的派單會優先出現在這裡");
            expect(joined).toContain("在線 1／3");
            if (onShift) {
              expect(joined).toContain("上班中 · 派單狀態以後端為準");
              expect(joined).toContain("暫停派單中");
            } else {
              expect(joined).toContain("車隊派單資格以後端即時判定為準。");
            }
          } else {
            expect(joined).not.toContain("Workspace standing by");
            expect(joined).not.toContain("New dispatches will appear here");
            expect(joined).not.toContain(
              "New dispatches will appear here first",
            );
            expect(joined).toContain("Online 1/3");
            if (onShift) {
              expect(joined).toContain(
                "On shift · Dispatch status determined by backend",
              );
              expect(joined).toContain("Dispatch paused");
            } else {
              expect(joined).toContain(
                "Fleet dispatch eligibility is determined live by the backend.",
              );
            }
            expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
          }
        } finally {
          await act(async () => offlineUberScreen.unmount());
        }
      }

      // 3) Recovery after recordHeartbeat / uber returning online (ownedDispatchBlock: null)
      listShifts.mockResolvedValue([activeShift]);
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-home-001",
        presences: [boundUberOnline],
        bindablePlatforms: [],
        adapterStatuses: [],
        driverSuppression: { incidentHeld: false, onLeave: false },
        ownedDispatchBlock: null,
      });
      const recovered = await mountHome();
      try {
        const joined = visibleText(recovered).join("\n");
        if (locale === "zh-TW") {
          expect(joined).toContain("工作台待命中");
          expect(joined).toContain("新的派單會出現在這裡");
          expect(joined).toContain("在線 2／2");
        } else {
          expect(joined).toContain("Workspace standing by");
          expect(joined).toContain("New dispatches will appear here");
          expect(joined).toContain("Online 2/2");
        }
      } finally {
        await act(async () => recovered.unmount());
      }
    }
  });

  it("Round 10g: keeps home dispatch eligibility uncertain on platform GET 503 failure while preserving shift facts, restores blocked state on retry, and recovers standing-by only after block clears", async () => {
    const activeShift = {
      shiftId: "shift-home-r10g-001",
      driverId: "driver-home-001",
      status: "active",
      clockedInAt: "2026-12-13T07:00:00Z",
      clockedOutAt: null,
    };
    const sandboxOnline = {
      driverId: "driver-home-001",
      platformCode: "forwarder_sandbox",
      status: "online",
      bindingState: "bound_online",
      accountId: "sandbox-driver-home-001",
      eligibility: "eligible",
      reauthRequired: false,
      tokenExpiresAt: null,
      lastOnlineAt: "2026-12-13T08:00:00Z",
      lastOfflineAt: null,
      lastHeartbeatAt: "2026-12-13T08:00:00Z",
      updatedAt: "2026-12-13T08:00:00Z",
      canReceiveOrders: true,
    };
    const sandboxNotBound = {
      ...sandboxOnline,
      status: "offline",
      bindingState: "not_bound",
      accountId: null,
      eligibility: "pending",
      lastOnlineAt: null,
      lastHeartbeatAt: null,
      canReceiveOrders: false,
    };
    const healthyAdapter = [
      {
        platformCode: "forwarder_sandbox",
        status: "healthy",
        blockingReason: null,
        lastSyncAt: null,
      },
    ];

    const flushAsync = async () => {
      await act(async () => {
        for (let i = 0; i < 20; i += 1) {
          await Promise.resolve();
        }
      });
    };

    const assertUncertainUi = (joined: string, locale: "zh-TW" | "en") => {
      if (locale === "zh-TW") {
        expect(joined).toContain("外部平台暫時不可用");
        expect(joined).toContain("平台狀態更新延遲");
        expect(joined).toContain("上班中");
        expect(joined).toContain("您已上班，車隊派單資格以後端即時判定為準。");
        expect(joined).toContain("上班中 · 派單狀態以後端為準");
        expect(joined).toContain("查看平台狀態");
        expect(joined).not.toContain("工作台待命中");
        expect(joined).not.toContain("新的派單會出現在這裡");
        expect(joined).not.toContain("新的派單會優先出現在這裡");
        expect(joined).not.toContain("在線 1／1");
        expect(joined).not.toContain("1 個平台在線");
        expect(joined).not.toContain("已上線 ·");
        expect(joined).not.toContain("暫停派單中");
        expect(joined).not.toContain("事故暫停中");
        expect(joined).not.toContain("目前沒有可接單的平台");
        expect(joined).not.toContain("新的派單暫時不會送達");
      } else {
        expect(joined).toContain("External platform temporarily unavailable");
        expect(joined).toContain("Platform status update delayed");
        expect(joined).toContain("On duty");
        expect(joined).toContain(
          "You are on shift; fleet dispatch eligibility is determined live by the backend.",
        );
        expect(joined).toContain(
          "On shift · Dispatch status determined by backend",
        );
        expect(joined).toContain("View platform status");
        expect(joined).not.toContain("Workspace standing by");
        expect(joined).not.toContain("New dispatches will appear here");
        expect(joined).not.toContain("New dispatches will appear here first");
        expect(joined).not.toContain("Online 1/1");
        expect(joined).not.toContain("1 platforms online");
        expect(joined).not.toContain("Online · Since");
        expect(joined).not.toContain("Dispatch paused");
        expect(joined).not.toContain("Incident hold");
        expect(joined).not.toContain(
          "No platforms available to accept orders",
        );
        expect(joined).not.toContain("New dispatches will not arrive right now");
        expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
      }
    };

    const scenarios = [
      {
        name: "uber_busy",
        blockedSummary: {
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
              lastOnlineAt: "2026-12-13T07:50:00Z",
              lastOfflineAt: null,
              lastHeartbeatAt: "2026-12-13T08:00:00Z",
              updatedAt: "2026-12-13T08:00:00Z",
              canReceiveOrders: false,
            },
            sandboxOnline,
          ],
          bindablePlatforms: [sandboxOnline],
          adapterStatuses: healthyAdapter,
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
        },
        expectBlocked: (joined: string, locale: "zh-TW" | "en") => {
          expect(joined).toContain(
            locale === "zh-TW"
              ? "上班中 · 外部平台載客中"
              : "On shift · Busy on external platform",
          );
          expect(joined).not.toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
        },
      },
      {
        name: "incident_held",
        blockedSummary: {
          driverId: "driver-home-001",
          presences: [],
          bindablePlatforms: [sandboxNotBound],
          adapterStatuses: healthyAdapter,
          driverSuppression: { incidentHeld: true, onLeave: false },
          ownedDispatchBlock: null,
        },
        expectBlocked: (joined: string, locale: "zh-TW" | "en") => {
          expect(joined).toContain(
            locale === "zh-TW" ? "事故暫停中" : "Incident hold",
          );
          expect(joined).not.toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
        },
      },
      {
        name: "on_leave",
        blockedSummary: {
          driverId: "driver-home-001",
          presences: [],
          bindablePlatforms: [sandboxNotBound],
          adapterStatuses: healthyAdapter,
          driverSuppression: { incidentHeld: false, onLeave: true },
          ownedDispatchBlock: null,
        },
        expectBlocked: (joined: string, locale: "zh-TW" | "en") => {
          expect(joined).toContain(
            locale === "zh-TW" ? "暫停派單中" : "Dispatch paused",
          );
          expect(joined).not.toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
        },
      },
      {
        name: "bound_uber_offline",
        blockedSummary: {
          driverId: "driver-home-001",
          presences: [
            {
              driverId: "driver-home-001",
              platformCode: "uber",
              status: "offline",
              bindingState: "bound_offline",
              accountId: "uber-acct-001",
              eligibility: "eligible",
              reauthRequired: false,
              tokenExpiresAt: null,
              lastOnlineAt: "2026-12-13T07:50:00Z",
              lastOfflineAt: "2026-12-13T08:00:00Z",
              lastHeartbeatAt: null,
              updatedAt: "2026-12-13T08:00:00Z",
              canReceiveOrders: false,
            },
            sandboxOnline,
          ],
          bindablePlatforms: [sandboxOnline],
          adapterStatuses: healthyAdapter,
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: { platformCode: "uber", reason: "offline" },
        },
        expectBlocked: (joined: string, locale: "zh-TW" | "en") => {
          expect(joined).toContain(
            locale === "zh-TW" ? "暫停派單中" : "Dispatch paused",
          );
          expect(joined).not.toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
        },
      },
      {
        name: "bound_uber_heartbeat_expired",
        blockedSummary: {
          driverId: "driver-home-001",
          presences: [
            {
              driverId: "driver-home-001",
              platformCode: "uber",
              status: "online",
              bindingState: "bound_online",
              accountId: "uber-acct-001",
              eligibility: "eligible",
              reauthRequired: false,
              tokenExpiresAt: null,
              lastOnlineAt: "2026-12-13T07:50:00Z",
              lastOfflineAt: null,
              lastHeartbeatAt: "2026-12-13T07:54:00Z",
              updatedAt: "2026-12-13T07:54:00Z",
              canReceiveOrders: true,
            },
          ],
          bindablePlatforms: [sandboxNotBound],
          adapterStatuses: healthyAdapter,
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: {
            platformCode: "uber",
            reason: "heartbeat_expired",
          },
        },
        expectBlocked: (joined: string, locale: "zh-TW" | "en") => {
          expect(joined).toContain(
            locale === "zh-TW" ? "暫停派單中" : "Dispatch paused",
          );
          expect(joined).not.toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
        },
      },
      {
        name: "unblocked_control",
        blockedSummary: null,
        expectBlocked: (joined: string, locale: "zh-TW" | "en") => {
          expect(joined).toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
        },
      },
    ];

    const unblockedSummary = {
      driverId: "driver-home-001",
      presences: [sandboxOnline],
      bindablePlatforms: [sandboxOnline],
      adapterStatuses: healthyAdapter,
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: null,
    };

    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-13T11:30:00Z"));

      for (const locale of ["zh-TW", "en"] as const) {
        localeState.locale = locale;
        commitDriverLocale(locale, "driver-home-001");
        listShifts.mockResolvedValue([activeShift]);
        listUnifiedDriverTasks.mockResolvedValue([]);

        for (const scenario of scenarios) {
          const initialPayload = scenario.blockedSummary ?? unblockedSummary;
          getPlatformPresence.mockReset();
          getPlatformPresence
            .mockResolvedValueOnce(initialPayload)
            .mockRejectedValueOnce(new Error("API error 503"))
            .mockResolvedValueOnce(initialPayload);
          if (scenario.blockedSummary !== null) {
            getPlatformPresence.mockResolvedValueOnce(unblockedSummary);
          }

          const screen = await mountHome();
          await flushAsync();
          try {
            scenario.expectBlocked(visibleText(screen).join("\n"), locale);

            await act(async () => {
              await vi.advanceTimersByTimeAsync(15000);
            });
            await flushAsync();
            assertUncertainUi(visibleText(screen).join("\n"), locale);

            await act(async () => {
              await vi.advanceTimersByTimeAsync(15000);
            });
            await flushAsync();
            scenario.expectBlocked(visibleText(screen).join("\n"), locale);

            if (scenario.blockedSummary !== null) {
              await act(async () => {
                await vi.advanceTimersByTimeAsync(15000);
              });
              await flushAsync();
              const recoveredText = visibleText(screen).join("\n");
              expect(recoveredText).toContain(
                locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
              );
              expect(recoveredText).toContain(
                locale === "zh-TW"
                  ? "新的派單會出現在這裡"
                  : "New dispatches will appear here",
              );
              expect(recoveredText).toContain(
                locale === "zh-TW" ? "在線 2／2" : "Online 2/2",
              );
              expect(recoveredText).toContain(
                locale === "zh-TW" ? "2 個平台在線" : "2 platforms online",
              );
            }
          } finally {
            await act(async () => screen.unmount());
          }
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("Round 10g: handles initial-mount 503, off-shift 503, and preserves task and reauth priority", async () => {
    const activeShift = {
      shiftId: "shift-home-r10g-002",
      driverId: "driver-home-001",
      status: "active",
      clockedInAt: "2026-12-13T07:00:00Z",
      clockedOutAt: null,
    };
    const reauthSandbox = {
      driverId: "driver-home-001",
      platformCode: "forwarder_sandbox",
      status: "offline",
      bindingState: "reauth_required",
      accountId: "sandbox-driver-home-001",
      eligibility: "eligible",
      reauthRequired: true,
      tokenExpiresAt: null,
      lastOnlineAt: null,
      lastOfflineAt: null,
      lastHeartbeatAt: null,
      updatedAt: "2026-12-13T08:00:00Z",
      canReceiveOrders: false,
    };
    const healthySummary = {
      driverId: "driver-home-001",
      presences: [],
      bindablePlatforms: [],
      adapterStatuses: [],
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: null,
    };

    const flushAsync = async () => {
      await act(async () => {
        for (let i = 0; i < 20; i += 1) {
          await Promise.resolve();
        }
      });
    };

    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-13T11:30:00Z"));

      for (const locale of ["zh-TW", "en"] as const) {
        localeState.locale = locale;
        commitDriverLocale(locale, "driver-home-001");

        // 1) Initial-mount 503 while on shift -> uncertain, then recovers on 15s refresh
        listShifts.mockResolvedValue([activeShift]);
        listUnifiedDriverTasks.mockResolvedValue([]);
        getPlatformPresence
          .mockRejectedValueOnce(new Error("API error 503"))
          .mockResolvedValueOnce(healthySummary);
        const initialFailScreen = await mountHome();
        await flushAsync();
        try {
          const joined = visibleText(initialFailScreen).join("\n");
          expect(joined).toContain(
            locale === "zh-TW"
              ? "外部平台暫時不可用"
              : "External platform temporarily unavailable",
          );
          expect(joined).not.toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
          expect(joined).not.toContain(
            locale === "zh-TW" ? "暫停派單中" : "Dispatch paused",
          );

          await act(async () => {
            await vi.advanceTimersByTimeAsync(15000);
          });
          await flushAsync();
          expect(visibleText(initialFailScreen).join("\n")).toContain(
            locale === "zh-TW" ? "工作台待命中" : "Workspace standing by",
          );
        } finally {
          await act(async () => initialFailScreen.unmount());
        }

        // 2) Off-shift 503 -> preserves Start a shift first + m2046 (no m1848 guarantee), recovers on refresh
        listShifts.mockResolvedValue([]);
        getPlatformPresence
          .mockRejectedValueOnce(new Error("API error 503"))
          .mockResolvedValueOnce(healthySummary);
        const offShiftScreen = await mountHome();
        await flushAsync();
        try {
          const joined = visibleText(offShiftScreen).join("\n");
          expect(joined).toContain(
            locale === "zh-TW" ? "先開始班次" : "Start a shift first",
          );
          expect(joined).toContain(
            locale === "zh-TW"
              ? "車隊派單資格以後端即時判定為準。"
              : "Fleet dispatch eligibility is determined live by the backend.",
          );
          expect(joined).not.toContain(
            locale === "zh-TW"
              ? "上班打卡後就能接車隊派單。"
              : "Clock in to accept fleet dispatches.",
          );

          await act(async () => {
            await vi.advanceTimersByTimeAsync(15000);
          });
          await flushAsync();
          expect(visibleText(offShiftScreen).join("\n")).toContain(
            locale === "zh-TW"
              ? "上班打卡後就能接車隊派單。"
              : "Clock in to accept fleet dispatches.",
          );
        } finally {
          await act(async () => offShiftScreen.unmount());
        }

        // 3) Task hero priority preserved during 503 while platform card stays uncertain
        listShifts.mockResolvedValue([activeShift]);
        listUnifiedDriverTasks.mockResolvedValue([
          {
            taskId: "task-r10g-001",
            orderId: "order-r10g-001",
            orderDomain: "owned",
            sourcePlatform: "drts",
            platformDisplayName: "DRTS",
            driverActionState: "action_required",
            localStatus: "assigned",
            allowedActions: ["accept", "reject"],
            pickupSummary: "台北車站",
            dropoffSummary: "松山機場",
            updatedAt: "2026-12-13T08:05:00Z",
          },
        ]);
        getPlatformPresence.mockRejectedValueOnce(new Error("API error 503"));
        const taskScreen = await mountHome();
        await flushAsync();
        try {
          const joined = visibleText(taskScreen).join("\n");
          expect(joined).toContain(
            locale === "zh-TW" ? "接受任務" : "Accept task",
          );
          expect(joined).toContain(
            locale === "zh-TW"
              ? "平台狀態更新延遲"
              : "Platform status update delayed",
          );
          expect(joined).toContain(
            locale === "zh-TW"
              ? "上班中 · 派單狀態以後端為準"
              : "On shift · Dispatch status determined by backend",
          );
          expect(joined).not.toContain(
            locale === "zh-TW" ? "在線 1／1" : "Online 1/1",
          );
        } finally {
          await act(async () => taskScreen.unmount());
        }

        // 4) Reauth priority intact when GET returns reauth_required
        listUnifiedDriverTasks.mockResolvedValue([]);
        getPlatformPresence.mockResolvedValueOnce({
          driverId: "driver-home-001",
          presences: [reauthSandbox],
          bindablePlatforms: [reauthSandbox],
          adapterStatuses: [],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: null,
        });
        const reauthScreen = await mountHome();
        await flushAsync();
        try {
          expect(visibleText(reauthScreen).join("\n")).toContain(
            locale === "zh-TW"
              ? "先恢復 Forwarder Sandbox 授權"
              : "Restore Forwarder Sandbox authorization first",
          );
        } finally {
          await act(async () => reauthScreen.unmount());
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
