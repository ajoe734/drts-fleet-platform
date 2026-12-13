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
});
