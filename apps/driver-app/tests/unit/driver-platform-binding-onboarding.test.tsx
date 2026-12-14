import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PlatformBindingState,
  PlatformCode,
  PlatformPresenceAdapterStatus,
  PlatformPresenceSummary,
} from "@drts/contracts";

const ports = vi.hoisted(() => ({
  language: "zh-TW" as "zh-TW" | "en",
  driverId: "driver-onboarding-001",
  push: vi.fn(),
  getPlatformPresence: vi.fn(),
  listShifts: vi.fn(),
  listUnifiedDriverTasks: vi.fn(),
  getFeatureFlags: vi.fn(),
  getIdentityContext: vi.fn(),
  isFeatureEnabled: vi.fn(),
  storage: new Map<string, string>(),
}));

vi.mock("react-native", () => {
  const primitives = Object.fromEntries(
    [
      "ActivityIndicator",
      "KeyboardAvoidingView",
      "Pressable",
      "ScrollView",
      "StatusBar",
      "Text",
      "TextInput",
      "TouchableOpacity",
      "View",
      "SafeAreaView",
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
    Keyboard: {
      addListener: () => ({ remove: vi.fn() }),
      dismiss: vi.fn(),
    },
    AppState: {
      currentState: "active",
      addEventListener: () => ({ remove: vi.fn() }),
    },
    Linking: {
      canOpenURL: async () => true,
      openURL: vi.fn(),
      openSettings: vi.fn(),
    },
  };
});

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: "SafeAreaView",
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: ports.push, replace: vi.fn() }),
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => ports.storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    ports.storage.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    ports.storage.delete(key);
  },
}));

vi.mock("@drts/contracts", () =>
  import("../../../../packages/contracts/src/platform-codes"),
);

vi.mock("@/lib/api-client", () => ({
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  formatDriverRegistrationError: (error: unknown) =>
    error instanceof Error ? error.message : "Registration failed",
  getDriverAuthState: () => "provisioned",
  getDriverClient: () => ({
    getFeatureFlags: ports.getFeatureFlags,
    getIdentityContext: ports.getIdentityContext,
    listUnifiedDriverTasks: ports.listUnifiedDriverTasks,
    listDriverTasks: async () => [],
    getPlatformPresence: ports.getPlatformPresence,
    isFeatureEnabled: ports.isFeatureEnabled,
    listShifts: ports.listShifts,
    getDriverSettings: async () => ({
      driverId: ports.driverId,
      language: ports.language,
      notificationsEnabled: true,
      autoAcceptEnabled: false,
      maxAcceptRadius: null,
    }),
  }),
  getDriverId: () => ports.driverId,
  getDriverIdentityIssue: () => null,
  hasDriverDevOverride: () => false,
  hasUndeliveredSosAfterSessionLost: async () => false,
  initializeDriverIdentity: async () => null,
  isDriverIdentityProvisioned: () => true,
  registerDriverDevice: vi.fn(),
}));

import OnboardingScreen from "../../app/onboarding";
import {
  commitDriverLocale,
  resetDriverLocale,
  setDriverLocaleOwner,
} from "../../lib/driver-locale";
import { DriverLocaleProvider } from "../../lib/driver-locale-context";

type JsonNode = {
  type: string;
  props: Record<string, unknown>;
  children: Array<JsonNode | string> | null;
};

type TestNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: (TestNode | string)[];
};

type Renderer = ReactTestRenderer & {
  root: { findAll(predicate: (node: TestNode) => boolean): TestNode[] };
};

const mounted: Renderer[] = [];

const activeShift = {
  shiftId: "shift-onboarding-001",
  driverId: ports.driverId,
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

function makePresence(
  overrides: {
    platformCode?: PlatformCode;
    accountId?: string | null;
    status?: "online" | "offline" | "busy";
    eligibility?: "eligible" | "ineligible" | "pending";
    reauthRequired?: boolean;
    tokenExpiresAt?: string | null;
    bindingState?: PlatformBindingState;
    canReceiveOrders?: boolean;
  } = {},
) {
  return {
    driverId: ports.driverId,
    platformCode: overrides.platformCode ?? ("forwarder_sandbox" as PlatformCode),
    accountId:
      "accountId" in overrides
        ? (overrides.accountId ?? null)
        : "sandbox-driver-onboarding-001",
    status: overrides.status ?? "online",
    eligibility: overrides.eligibility ?? "eligible",
    tokenExpiresAt:
      "tokenExpiresAt" in overrides ? (overrides.tokenExpiresAt ?? null) : null,
    reauthRequired: overrides.reauthRequired ?? false,
    lastOnlineAt: "2026-12-13T08:00:00.000Z",
    lastOfflineAt: "2026-12-13T07:50:00.000Z",
    lastHeartbeatAt: "2026-12-13T08:00:00.000Z",
    updatedAt: "2026-12-13T08:00:00.000Z",
    ...("bindingState" in overrides
      ? { bindingState: overrides.bindingState }
      : {}),
    ...("canReceiveOrders" in overrides
      ? { canReceiveOrders: overrides.canReceiveOrders }
      : {}),
  };
}

function makeSummary(input: {
  presences?: Array<ReturnType<typeof makePresence>>;
  bindablePlatforms?: Array<ReturnType<typeof makePresence>>;
  adapterStatuses?: Array<{
    platformCode: PlatformCode;
    status: PlatformPresenceAdapterStatus;
    blockingReason?: string | null;
    lastSyncAt?: string | null;
  }>;
  driverSuppression?: { incidentHeld: boolean; onLeave: boolean };
  ownedDispatchBlock?: {
    platformCode: PlatformCode;
    reason: "busy" | "offline" | "heartbeat_expired";
  } | null;
}): PlatformPresenceSummary {
  const hasExplicitSuppression = "driverSuppression" in input;
  const hasExplicitDispatchBlock = "ownedDispatchBlock" in input;
  return {
    driverId: ports.driverId,
    presences: input.presences ?? [],
    ...(input.bindablePlatforms !== undefined
      ? { bindablePlatforms: input.bindablePlatforms }
      : {}),
    adapterStatuses: (input.adapterStatuses ?? []).map((entry) => ({
      platformCode: entry.platformCode,
      status: entry.status,
      blockingReason: entry.blockingReason ?? null,
      lastSyncAt: entry.lastSyncAt ?? null,
    })),
    ...(hasExplicitSuppression
      ? input.driverSuppression !== undefined
        ? { driverSuppression: input.driverSuppression }
        : {}
      : { driverSuppression: { incidentHeld: false, onLeave: false } }),
    ...(hasExplicitDispatchBlock
      ? input.ownedDispatchBlock !== undefined
        ? { ownedDispatchBlock: input.ownedDispatchBlock }
        : {}
      : { ownedDispatchBlock: null }),
  };
}

async function flushEffects() {
  await act(async () => {
    for (let i = 0; i < 12; i += 1) {
      await Promise.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 12; i += 1) {
      await Promise.resolve();
    }
  });
}

async function mountOnboarding(): Promise<Renderer> {
  let renderer!: Renderer;
  await act(async () => {
    renderer = create(
      <DriverLocaleProvider>
        <OnboardingScreen />
      </DriverLocaleProvider>,
    ) as Renderer;
  });
  mounted.push(renderer);
  await flushEffects();
  return renderer;
}

function collectTextNodes(renderer: Renderer): string[] {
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
    for (const value of Object.values(node.props ?? {})) {
      if (typeof value === "string") {
        out.push(value);
      }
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

function countOccurrences(texts: string[], needle: string): number {
  return texts.filter((entry) => entry.includes(needle)).length;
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

async function pressRefreshButton(renderer: Renderer) {
  const buttons = renderer.root.findAll(
    (node) =>
      node.type === "Pressable" &&
      typeof node.props.onPress === "function" &&
      /重新整理|Refresh/i.test(flattenChildren(node.props.children)),
  );
  expect(buttons.length).toBeGreaterThan(0);
  await act(async () => {
    (buttons[0].props.onPress as () => void)();
  });
  await flushEffects();
}

describe("OnboardingScreen platform readiness, 7 binding states, and bindable empty states (Finding 2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ports.getPlatformPresence.mockReset();
    ports.listShifts.mockReset();
    ports.listUnifiedDriverTasks.mockReset();
    ports.getFeatureFlags.mockReset();
    ports.getIdentityContext.mockReset();
    ports.isFeatureEnabled.mockReset();
    ports.storage.clear();
    ports.language = "zh-TW";
    resetDriverLocale();
    setDriverLocaleOwner(ports.driverId);
    commitDriverLocale("zh-TW", ports.driverId);

    ports.getFeatureFlags.mockResolvedValue({ "driver-app.shift": true });
    ports.getIdentityContext.mockResolvedValue({ driverId: ports.driverId });
    ports.listUnifiedDriverTasks.mockResolvedValue([]);
    ports.isFeatureEnabled.mockResolvedValue(true);
    ports.listShifts.mockResolvedValue([activeShift]);
  });

  afterEach(async () => {
    await act(async () => {
      for (const renderer of mounted.splice(0)) {
        renderer.unmount();
      }
    });
    resetDriverLocale();
    commitDriverLocale("zh-TW", ports.driverId);
  });

  it("tracks healthy -> degraded -> down -> recovered adapter transitions without false readiness", async () => {
    const healthySummary = makeSummary({
      presences: [
        makePresence({
          bindingState: "bound_online",
          canReceiveOrders: true,
        }),
      ],
      adapterStatuses: [
        { platformCode: "forwarder_sandbox", status: "healthy" },
      ],
    });
    const degradedSummary = makeSummary({
      presences: [
        makePresence({
          bindingState: "degraded",
          canReceiveOrders: false,
        }),
      ],
      adapterStatuses: [
        {
          platformCode: "forwarder_sandbox",
          status: "degraded",
          blockingReason: "adapter_degraded",
        },
      ],
    });
    const downSummary = makeSummary({
      presences: [
        makePresence({
          bindingState: "degraded",
          canReceiveOrders: false,
        }),
      ],
      adapterStatuses: [
        {
          platformCode: "forwarder_sandbox",
          status: "down",
          blockingReason: "adapter_down",
        },
      ],
    });

    ports.getPlatformPresence
      .mockResolvedValueOnce(healthySummary)
      .mockResolvedValueOnce(degradedSummary)
      .mockResolvedValueOnce(downSummary)
      .mockResolvedValueOnce(healthySummary);

    const screen = await mountOnboarding();

    // 1. Healthy
    let nodes = collectTextNodes(screen);
    let joined = nodes.join("\n");
    expect(joined).toContain("1/1 可接平台單");
    expect(joined).toContain("所有外部平台連線正常，工作台可接收轉送任務。");
    expect(joined).toContain("上班中 · 車隊派單與平台都能接單");
    expect(nodes).toContain("可接平台單");

    // 2. Degraded
    await pressRefreshButton(screen);
    nodes = collectTextNodes(screen);
    joined = nodes.join("\n");
    expect(joined).not.toContain("1/1 可接平台單");
    expect(joined).not.toContain("所有外部平台連線正常");
    expect(joined).not.toContain("車隊派單與平台都能接單");
    expect(nodes).not.toContain("可接平台單");
    expect(joined).toContain("0/1 可接平台單");
    expect(joined).toContain("目前沒有可接單的外部平台通道，請先檢查平台狀態。");
    expect(joined).toContain("上班中 · 可接車隊派單");
    expect(joined).toContain("平台連線不穩定");
    expect(joined).toContain("檢查平台狀態");

    // 3. Down
    await pressRefreshButton(screen);
    nodes = collectTextNodes(screen);
    joined = nodes.join("\n");
    expect(joined).not.toContain("1/1 可接平台單");
    expect(joined).not.toContain("所有外部平台連線正常");
    expect(joined).not.toContain("車隊派單與平台都能接單");
    expect(nodes).not.toContain("可接平台單");
    expect(joined).toContain("0/1 可接平台單");
    expect(joined).toContain("上班中 · 可接車隊派單");
    expect(joined).toContain("同步中斷");

    // 4. Recovered
    await pressRefreshButton(screen);
    nodes = collectTextNodes(screen);
    joined = nodes.join("\n");
    expect(joined).toContain("1/1 可接平台單");
    expect(joined).toContain("所有外部平台連線正常，工作台可接收轉送任務。");
    expect(joined).toContain("上班中 · 車隊派單與平台都能接單");
    expect(nodes).toContain("可接平台單");
  });

  it("respects backend canReceiveOrders=false even when online/eligible/healthy, and honors legacy adapterStatuses without bindingState", async () => {
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            bindingState: "bound_online",
            status: "online",
            eligibility: "eligible",
            reauthRequired: false,
            canReceiveOrders: false,
          }),
        ],
        adapterStatuses: [
          { platformCode: "forwarder_sandbox", status: "healthy" },
        ],
      }),
    );

    const backendBlocked = await mountOnboarding();
    let nodes = collectTextNodes(backendBlocked);
    let joined = nodes.join("\n");
    expect(joined).not.toContain("1/1 可接平台單");
    expect(joined).not.toContain("車隊派單與平台都能接單");
    expect(nodes).not.toContain("可接平台單");
    expect(joined).toContain("0/1 可接平台單");
    expect(joined).toContain("上班中 · 可接車隊派單");
    expect(joined).toContain("不可接單");

    // Legacy payload without bindingState/canReceiveOrders must still check adapterStatuses
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            platformCode: "uber",
            accountId: "acct-uber-legacy",
            status: "online",
            eligibility: "eligible",
            reauthRequired: false,
          }),
        ],
        adapterStatuses: [{ platformCode: "uber", status: "degraded" }],
      }),
    );

    const legacyDegraded = await mountOnboarding();
    nodes = collectTextNodes(legacyDegraded);
    joined = nodes.join("\n");
    expect(joined).not.toContain("1/1 可接平台單");
    expect(joined).not.toContain("車隊派單與平台都能接單");
    expect(nodes).not.toContain("可接平台單");
    expect(joined).toContain("0/1 可接平台單");
    expect(joined).toContain("上班中 · 可接車隊派單");
    expect(joined).toContain("平台連線不穩定");
  });

  it("handles all 7 bindingState values accurately without falsely marking non-acceptable states ready", async () => {
    // 1. not_bound excluded; unbound busy still surfaced as on trip and not ready
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            platformCode: "forwarder_sandbox",
            accountId: null,
            status: "offline",
            eligibility: "pending",
            bindingState: "not_bound",
            canReceiveOrders: false,
          }),
          makePresence({
            platformCode: "uber",
            accountId: null,
            status: "busy",
            eligibility: "eligible",
            bindingState: "not_bound",
            canReceiveOrders: false,
          }),
        ],
        bindablePlatforms: [
          makePresence({
            platformCode: "forwarder_sandbox",
            accountId: null,
            status: "offline",
            eligibility: "pending",
            bindingState: "not_bound",
            canReceiveOrders: false,
          }),
        ],
      }),
    );
    const notBoundPlusBusy = await mountOnboarding();
    let nodes = collectTextNodes(notBoundPlusBusy);
    let joined = nodes.join("\n");
    expect(joined).toContain("Uber");
    expect(joined).toContain("載客中");
    expect(joined).not.toContain("Forwarder Sandbox");
    expect(joined).not.toContain("1/1 可接平台單");
    expect(joined).not.toContain("車隊派單與平台都能接單");
    expect(joined).not.toContain("可接車隊派單");
    expect(joined).toContain("上班中 · 外部平台載客中");

    // 2. bound_offline
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            status: "offline",
            bindingState: "bound_offline",
            canReceiveOrders: false,
          }),
        ],
      }),
    );
    const boundOffline = await mountOnboarding();
    nodes = collectTextNodes(boundOffline);
    joined = nodes.join("\n");
    expect(joined).toContain("離線");
    expect(joined).toContain("外部平台待命");
    expect(joined).toContain("上班中 · 可接車隊派單");
    expect(joined).not.toContain("1/1 可接平台單");

    // 3. bound_online
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            status: "online",
            bindingState: "bound_online",
            canReceiveOrders: true,
          }),
        ],
        adapterStatuses: [
          { platformCode: "forwarder_sandbox", status: "healthy" },
        ],
      }),
    );
    const boundOnline = await mountOnboarding();
    nodes = collectTextNodes(boundOnline);
    joined = nodes.join("\n");
    expect(nodes).toContain("可接平台單");
    expect(joined).toContain("1/1 可接平台單");
    expect(joined).toContain("上班中 · 車隊派單與平台都能接單");

    // 4. reauth_required
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            status: "online",
            reauthRequired: true,
            bindingState: "reauth_required",
            canReceiveOrders: false,
          }),
        ],
      }),
    );
    const reauthRequired = await mountOnboarding();
    nodes = collectTextNodes(reauthRequired);
    joined = nodes.join("\n");
    expect(joined).toContain("需重新授權");
    expect(joined).toContain("需處理授權或同步異常");
    expect(nodes).not.toContain("可接平台單");
    expect(joined).not.toContain("車隊派單與平台都能接單");

    // 5. suspended (even if record.status === "online")
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            status: "online",
            eligibility: "ineligible",
            bindingState: "suspended",
            canReceiveOrders: false,
          }),
        ],
      }),
    );
    const suspended = await mountOnboarding();
    nodes = collectTextNodes(suspended);
    joined = nodes.join("\n");
    expect(joined).toContain("暫停派單中");
    expect(joined).toContain("0/1 可接平台單");
    expect(joined).not.toContain("可接車隊派單");
    expect(joined).toContain("上班中 · 派單狀態以後端為準");
    expect(joined).not.toContain("1/1 可接平台單");
    expect(nodes).not.toContain("可接平台單");

    // 6. incident_hold (even if record.status === "online")
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            status: "online",
            eligibility: "ineligible",
            bindingState: "incident_hold",
            canReceiveOrders: false,
          }),
        ],
      }),
    );
    const incidentHold = await mountOnboarding();
    nodes = collectTextNodes(incidentHold);
    joined = nodes.join("\n");
    expect(joined).toContain("事故暫停中");
    expect(joined).toContain("0/1 可接平台單");
    expect(joined).not.toContain("可接車隊派單");
    expect(joined).toContain("上班中 · 事故暫停中");
    expect(joined).not.toContain("1/1 可接平台單");
    expect(nodes).not.toContain("可接平台單");

    // 7. degraded (even without adapterStatuses entry)
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            status: "online",
            bindingState: "degraded",
            canReceiveOrders: false,
          }),
        ],
        adapterStatuses: [],
      }),
    );
    const degradedOnlyState = await mountOnboarding();
    nodes = collectTextNodes(degradedOnlyState);
    joined = nodes.join("\n");
    expect(joined).toContain("平台連線不穩定");
    expect(joined).toContain("0/1 可接平台單");
    expect(joined).toContain("上班中 · 可接車隊派單");
    expect(joined).not.toContain("1/1 可接平台單");
    expect(nodes).not.toContain("可接平台單");
  });

  it("renders scoped bindable copy (m2034) in both empty-state slots when bindablePlatforms exists, and legacy copy otherwise", async () => {
    const initialBindable = makePresence({
      accountId: null,
      status: "offline",
      eligibility: "pending",
      bindingState: "not_bound",
      canReceiveOrders: false,
    });
    const postUnbindBindable = makePresence({
      accountId: null,
      status: "offline",
      eligibility: "pending",
      bindingState: "not_bound",
      canReceiveOrders: false,
    });

    // Initial unbound with bindablePlatforms
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [],
        bindablePlatforms: [initialBindable],
      }),
    );
    const initialScreen = await mountOnboarding();
    let texts = collectTextNodes(initialScreen);
    expect(
      countOccurrences(texts, "目前僅支援在 App 內綁定測試平台"),
    ).toBe(2);
    expect(
      countOccurrences(texts, "目前無法在 App 內綁定外部平台"),
    ).toBe(0);

    // Post-unbind with bindablePlatforms
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [],
        bindablePlatforms: [postUnbindBindable],
      }),
    );
    const postUnbindScreen = await mountOnboarding();
    texts = collectTextNodes(postUnbindScreen);
    expect(
      countOccurrences(texts, "目前僅支援在 App 內綁定測試平台"),
    ).toBe(2);
    expect(
      countOccurrences(texts, "目前無法在 App 內綁定外部平台"),
    ).toBe(0);

    // Legacy API (no bindablePlatforms property)
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [],
      }),
    );
    const legacyScreen = await mountOnboarding();
    texts = collectTextNodes(legacyScreen);
    expect(
      countOccurrences(texts, "目前無法在 App 內綁定外部平台"),
    ).toBe(2);
    expect(
      countOccurrences(texts, "目前僅支援在 App 內綁定測試平台"),
    ).toBe(0);

    // Non-bindable API (bindablePlatforms: [])
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [],
        bindablePlatforms: [],
      }),
    );
    const nonBindableScreen = await mountOnboarding();
    texts = collectTextNodes(nonBindableScreen);
    expect(
      countOccurrences(texts, "目前無法在 App 內綁定外部平台"),
    ).toBe(2);
    expect(
      countOccurrences(texts, "目前僅支援在 App 內綁定測試平台"),
    ).toBe(0);
  });

  it("renders English bilingual copy consistently for degraded/down/hold/suspended/canReceiveOrders=false and both empty states", async () => {
    ports.language = "en";
    commitDriverLocale("en", ports.driverId);

    ports.getPlatformPresence
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "forwarder_sandbox",
              bindingState: "degraded",
              canReceiveOrders: false,
            }),
          ],
          adapterStatuses: [
            { platformCode: "forwarder_sandbox", status: "degraded" },
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "forwarder_sandbox",
              bindingState: "degraded",
              canReceiveOrders: false,
            }),
          ],
          adapterStatuses: [
            { platformCode: "forwarder_sandbox", status: "down" },
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "forwarder_sandbox",
              bindingState: "incident_hold",
              eligibility: "ineligible",
              canReceiveOrders: false,
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "forwarder_sandbox",
              bindingState: "suspended",
              eligibility: "ineligible",
              canReceiveOrders: false,
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "forwarder_sandbox",
              bindingState: "bound_online",
              canReceiveOrders: false,
            }),
          ],
          adapterStatuses: [
            { platformCode: "forwarder_sandbox", status: "healthy" },
          ],
        }),
      );

    const screen = await mountOnboarding();

    // degraded
    let joined = collectTextNodes(screen).join("\n");
    expect(joined).toContain("0/1 can accept platform orders");
    expect(joined).toContain("On shift · Ready for fleet dispatches");
    expect(joined).toContain("Platform connection degraded");
    expect(joined).not.toContain("1/1 can accept platform orders");
    expect(joined).not.toContain("Fleet dispatch and platforms ready");

    // down
    await pressRefreshButton(screen);
    joined = collectTextNodes(screen).join("\n");
    expect(joined).toContain("0/1 can accept platform orders");
    expect(joined).toContain("On shift · Ready for fleet dispatches");
    expect(joined).toContain("Synchronization interrupted");

    // incident_hold
    await pressRefreshButton(screen);
    joined = collectTextNodes(screen).join("\n");
    expect(joined).toContain("0/1 can accept platform orders");
    expect(joined).toContain("Incident hold");
    expect(joined).toContain("On shift · Incident hold");
    expect(joined).not.toContain("Ready for fleet dispatches");

    // suspended
    await pressRefreshButton(screen);
    joined = collectTextNodes(screen).join("\n");
    expect(joined).toContain("0/1 can accept platform orders");
    expect(joined).toContain("Dispatch paused");
    expect(joined).toContain("On shift · Dispatch status determined by backend");
    expect(joined).not.toContain("Ready for fleet dispatches");

    // canReceiveOrders=false override
    await pressRefreshButton(screen);
    joined = collectTextNodes(screen).join("\n");
    expect(joined).toContain("0/1 can accept platform orders");
    expect(joined).toContain("Cannot accept tasks");

    // Empty states in English: bindable vs legacy
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [],
        bindablePlatforms: [
          makePresence({
            accountId: null,
            status: "offline",
            eligibility: "pending",
            bindingState: "not_bound",
            canReceiveOrders: false,
          }),
        ],
      }),
    );
    const enBindable = await mountOnboarding();
    expect(
      countOccurrences(
        collectTextNodes(enBindable),
        "Only supported test platforms can be bound in the app right now",
      ),
    ).toBe(2);

    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({ presences: [] }),
    );
    const enLegacy = await mountOnboarding();
    expect(
      countOccurrences(
        collectTextNodes(enLegacy),
        "External platforms cannot be bound in the app yet",
      ),
    ).toBe(2);
  });

  it("Round 9 Finding 3: respects backend owned-fleet dispatch blocks (incident_hold & real-platform busy), recovers on clear, and isolates sandbox offline/degraded/busy", async () => {
    // 1) incident_hold -> blocks fleet dispatch; lifting hold restores fleet + platform readiness.
    ports.getPlatformPresence
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "forwarder_sandbox",
              status: "online",
              eligibility: "ineligible",
              bindingState: "incident_hold",
              canReceiveOrders: false,
            }),
          ],
          adapterStatuses: [
            { platformCode: "forwarder_sandbox", status: "healthy" },
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "forwarder_sandbox",
              status: "online",
              eligibility: "eligible",
              bindingState: "bound_online",
              canReceiveOrders: true,
            }),
          ],
          adapterStatuses: [
            { platformCode: "forwarder_sandbox", status: "healthy" },
          ],
        }),
      );

    const holdScreen = await mountOnboarding();
    let joined = collectTextNodes(holdScreen).join("\n");
    expect(joined).toContain("事故暫停中");
    expect(joined).toContain("上班中 · 事故暫停中");
    expect(joined).not.toContain("可接車隊派單");
    expect(joined).not.toContain("上班中 · 可接車隊派單");
    expect(joined).not.toContain("上班中 · 車隊派單與平台都能接單");

    await pressRefreshButton(holdScreen);
    joined = collectTextNodes(holdScreen).join("\n");
    expect(joined).toContain("可接車隊派單");
    expect(joined).toContain("上班中 · 車隊派單與平台都能接單");

    // 2) Real platform uber busy (even unbound) -> blocks fleet dispatch; clearing restores fleet readiness.
    ports.getPlatformPresence
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "uber",
              accountId: null,
              status: "busy",
              eligibility: "eligible",
              bindingState: "not_bound",
              canReceiveOrders: false,
            }),
          ],
          bindablePlatforms: [
            makePresence({
              platformCode: "forwarder_sandbox",
              accountId: null,
              status: "offline",
              eligibility: "pending",
              bindingState: "not_bound",
              canReceiveOrders: false,
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [],
          bindablePlatforms: [
            makePresence({
              platformCode: "forwarder_sandbox",
              accountId: null,
              status: "offline",
              eligibility: "pending",
              bindingState: "not_bound",
              canReceiveOrders: false,
            }),
          ],
        }),
      );

    const uberBusyScreen = await mountOnboarding();
    joined = collectTextNodes(uberBusyScreen).join("\n");
    expect(joined).toContain("載客中");
    expect(joined).toContain("上班中 · 外部平台載客中");
    expect(joined).not.toContain("可接車隊派單");
    expect(joined).not.toContain("上班中 · 可接車隊派單");

    await pressRefreshButton(uberBusyScreen);
    joined = collectTextNodes(uberBusyScreen).join("\n");
    expect(joined).toContain("可接車隊派單");
    expect(joined).toContain("上班中 · 可接車隊派單");

    // 3) forwarder_sandbox bound_offline, degraded/down, and busy do NOT affect owned-fleet dispatch.
    for (const sandboxCase of [
      {
        presence: makePresence({
          platformCode: "forwarder_sandbox",
          status: "offline",
          bindingState: "bound_offline",
          canReceiveOrders: false,
        }),
        adapterStatus: "healthy" as const,
      },
      {
        presence: makePresence({
          platformCode: "forwarder_sandbox",
          status: "online",
          bindingState: "degraded",
          canReceiveOrders: false,
        }),
        adapterStatus: "down" as const,
      },
      {
        presence: makePresence({
          platformCode: "forwarder_sandbox",
          status: "busy",
          bindingState: "bound_online",
          canReceiveOrders: false,
        }),
        adapterStatus: "healthy" as const,
      },
    ]) {
      ports.getPlatformPresence.mockResolvedValueOnce(
        makeSummary({
          presences: [sandboxCase.presence],
          adapterStatuses: [
            { platformCode: "forwarder_sandbox", status: sandboxCase.adapterStatus },
          ],
        }),
      );
      const sandboxScreen = await mountOnboarding();
      const sandboxText = collectTextNodes(sandboxScreen).join("\n");
      expect(sandboxText).toContain("可接車隊派單");
      expect(sandboxText).toContain("上班中 · 可接車隊派單");
    }

    // 4) English locale check for uber busy and recovery.
    ports.language = "en";
    commitDriverLocale("en", ports.driverId);
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            platformCode: "uber",
            accountId: null,
            status: "busy",
            eligibility: "eligible",
            bindingState: "not_bound",
            canReceiveOrders: false,
          }),
        ],
      }),
    );
    const enBusyScreen = await mountOnboarding();
    const enText = collectTextNodes(enBusyScreen).join("\n");
    expect(enText).toContain("On shift · Busy on external platform");
    expect(enText).not.toContain("Ready for fleet dispatches");
    expect(enText).not.toMatch(/[\u3400-\u9fff]/u);
  });

  it("Round 10 Finding 1: keeps incident hold & heartbeat-expired fleet blocks independent of 7 binding states across unbound, unbind, lift, heartbeat recovery, sandbox isolation, and insufficient data", async () => {
    const unboundBindable = makePresence({
      platformCode: "forwarder_sandbox",
      accountId: null,
      status: "offline",
      eligibility: "pending",
      bindingState: "not_bound",
      canReceiveOrders: false,
    });

    // 1) Never-bound driver under incident hold -> shows incident hold, NOT fleet ready, and both empty-state slots show m2035 (never m2034)
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [],
        bindablePlatforms: [unboundBindable],
        adapterStatuses: [
          { platformCode: "forwarder_sandbox", status: "healthy" },
        ],
        driverSuppression: { incidentHeld: true, onLeave: false },
        ownedDispatchBlock: null,
      }),
    );
    const neverBoundHeld = await mountOnboarding();
    let nodes = collectTextNodes(neverBoundHeld);
    let joined = nodes.join("\n");
    expect(joined).toContain("事故暫停中");
    expect(joined).toContain("上班中 · 事故暫停中");
    expect(joined).not.toContain("可接車隊派單");
    expect(joined).not.toContain("上班打卡後就能接單");
    expect(countOccurrences(nodes, "新的派單暫時不會送達")).toBe(2);

    // 2) Bound online forwarder_sandbox under incident hold -> unbind while incident hold remains active -> refresh -> lift hold -> refresh
    ports.getPlatformPresence
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "forwarder_sandbox",
              status: "online",
              eligibility: "ineligible",
              bindingState: "incident_hold",
              canReceiveOrders: false,
            }),
          ],
          adapterStatuses: [
            { platformCode: "forwarder_sandbox", status: "healthy" },
          ],
          driverSuppression: { incidentHeld: true, onLeave: false },
          ownedDispatchBlock: null,
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [],
          bindablePlatforms: [unboundBindable],
          adapterStatuses: [
            { platformCode: "forwarder_sandbox", status: "healthy" },
          ],
          driverSuppression: { incidentHeld: true, onLeave: false },
          ownedDispatchBlock: null,
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [],
          bindablePlatforms: [unboundBindable],
          adapterStatuses: [
            { platformCode: "forwarder_sandbox", status: "healthy" },
          ],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: null,
        }),
      );

    const bindUnbindHeld = await mountOnboarding();
    expect(collectTextNodes(bindUnbindHeld).join("\n")).toContain("事故暫停中");

    await pressRefreshButton(bindUnbindHeld);
    nodes = collectTextNodes(bindUnbindHeld);
    joined = nodes.join("\n");
    expect(joined).toContain("事故暫停中");
    expect(joined).toContain("上班中 · 事故暫停中");
    expect(joined).not.toContain("可接車隊派單");
    expect(joined).not.toContain("上班打卡後就能接單");
    expect(countOccurrences(nodes, "新的派單暫時不會送達")).toBe(2);

    await pressRefreshButton(bindUnbindHeld);
    nodes = collectTextNodes(bindUnbindHeld);
    joined = nodes.join("\n");
    expect(joined).toContain("可接車隊派單");
    expect(joined).toContain("上班中 · 可接車隊派單");
    expect(countOccurrences(nodes, "上班打卡後就能接單")).toBe(2);

    // 3) Bound uber online with heartbeat_expired -> neutral on-shift copy, NOT fleet+platform ready; fresh heartbeat -> recovers
    ports.getPlatformPresence
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "uber",
              accountId: "uber-acct-001",
              status: "online",
              eligibility: "eligible",
              bindingState: "bound_online",
              canReceiveOrders: true,
            }),
          ],
          adapterStatuses: [{ platformCode: "uber", status: "healthy" }],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: {
            platformCode: "uber",
            reason: "heartbeat_expired",
          },
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "uber",
              accountId: "uber-acct-001",
              status: "online",
              eligibility: "eligible",
              bindingState: "bound_online",
              canReceiveOrders: true,
            }),
          ],
          adapterStatuses: [{ platformCode: "uber", status: "healthy" }],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: null,
        }),
      );

    const staleHeartbeatScreen = await mountOnboarding();
    joined = collectTextNodes(staleHeartbeatScreen).join("\n");
    expect(nodes).toBeDefined();
    expect(joined).toContain("上班中");
    expect(joined).toContain("您已上班，車隊派單資格以後端即時判定為準。");
    expect(joined).toContain("上班中 · 派單狀態以後端為準");
    expect(joined).not.toContain("車隊派單與平台都能接單");
    expect(joined).not.toContain("可接車隊派單");

    await pressRefreshButton(staleHeartbeatScreen);
    joined = collectTextNodes(staleHeartbeatScreen).join("\n");
    expect(joined).toContain("可接車隊派單");
    expect(joined).toContain("上班中 · 車隊派單與平台都能接單");

    // 4) Bound forwarder_sandbox online with stale heartbeat -> ownedDispatchBlock is null -> still ready (sandbox isolated)
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [
          makePresence({
            platformCode: "forwarder_sandbox",
            status: "online",
            eligibility: "eligible",
            bindingState: "bound_online",
            canReceiveOrders: true,
          }),
        ],
        adapterStatuses: [
          { platformCode: "forwarder_sandbox", status: "healthy" },
        ],
        driverSuppression: { incidentHeld: false, onLeave: false },
        ownedDispatchBlock: null,
      }),
    );
    const staleSandboxScreen = await mountOnboarding();
    joined = collectTextNodes(staleSandboxScreen).join("\n");
    expect(joined).toContain("可接車隊派單");
    expect(joined).toContain("上班中 · 車隊派單與平台都能接單");

    // 5) Insufficient data (legacy summary omitting driverSuppression/ownedDispatchBlock, or platformLoadError) -> neutral on-shift + neutral empty-state copy
    ports.getPlatformPresence.mockResolvedValueOnce(
      makeSummary({
        presences: [],
        bindablePlatforms: [unboundBindable],
        driverSuppression: undefined,
        ownedDispatchBlock: undefined,
      }),
    );
    const uncertainBindable = await mountOnboarding();
    nodes = collectTextNodes(uncertainBindable);
    joined = nodes.join("\n");
    expect(joined).toContain("上班中");
    expect(joined).toContain("您已上班，車隊派單資格以後端即時判定為準。");
    expect(joined).toContain("上班中 · 派單狀態以後端為準");
    expect(joined).not.toContain("可接車隊派單");
    expect(joined).not.toContain("上班打卡後就能接單");
    expect(
      countOccurrences(nodes, "車隊派單資格以後端即時判定為準"),
    ).toBeGreaterThanOrEqual(2);

    // 6) English locale check for incident hold (unbound) and insufficient data
    ports.language = "en";
    commitDriverLocale("en", ports.driverId);
    ports.getPlatformPresence
      .mockResolvedValueOnce(
        makeSummary({
          presences: [],
          bindablePlatforms: [unboundBindable],
          driverSuppression: { incidentHeld: true, onLeave: false },
          ownedDispatchBlock: null,
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [],
          bindablePlatforms: [unboundBindable],
          driverSuppression: undefined,
          ownedDispatchBlock: undefined,
        }),
      );
    const enHeld = await mountOnboarding();
    const enHeldText = collectTextNodes(enHeld).join("\n");
    expect(enHeldText).toContain("Incident hold");
    expect(enHeldText).toContain("On shift · Incident hold");
    expect(enHeldText).toContain("New dispatches will not arrive right now");
    expect(enHeldText).not.toContain("Ready for fleet dispatches");
    expect(enHeldText).not.toContain("clock in to accept tasks");
    expect(enHeldText).not.toMatch(/[\u3400-\u9fff]/u);

    await pressRefreshButton(enHeld);
    const enUncertainText = collectTextNodes(enHeld).join("\n");
    expect(enUncertainText).toContain("On duty");
    expect(enUncertainText).toContain("On shift · Dispatch status determined by backend");
    expect(enUncertainText).toContain("Fleet dispatch eligibility is determined live by the backend");
    expect(enUncertainText).not.toContain("Ready for fleet dispatches");
    expect(enUncertainText).not.toContain("clock in to accept tasks");
    expect(enUncertainText).not.toMatch(/[\u3400-\u9fff]/u);
  });

  it("Round 10b Finding 1: suppresses off-shift m1848 clock-in dispatch guarantee under incidentHeld, onLeave, and real-platform busy, and restores when cleared", async () => {
    ports.language = "zh-TW";
    commitDriverLocale("zh-TW", ports.driverId);
    ports.listShifts.mockResolvedValue([]);
    const unboundBindable = makePresence({
      platformCode: "forwarder_sandbox",
      accountId: null,
      status: "offline",
      eligibility: "pending",
      bindingState: "not_bound",
      canReceiveOrders: false,
    });

    ports.getPlatformPresence
      .mockResolvedValueOnce(
        makeSummary({
          presences: [],
          bindablePlatforms: [unboundBindable],
          driverSuppression: { incidentHeld: true, onLeave: false },
          ownedDispatchBlock: null,
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [],
          bindablePlatforms: [unboundBindable],
          driverSuppression: { incidentHeld: false, onLeave: true },
          ownedDispatchBlock: null,
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [
            makePresence({
              platformCode: "uber",
              accountId: null,
              status: "busy",
              eligibility: "eligible",
              bindingState: "not_bound",
              canReceiveOrders: false,
            }),
          ],
          bindablePlatforms: [unboundBindable],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
        }),
      )
      .mockResolvedValueOnce(
        makeSummary({
          presences: [],
          bindablePlatforms: [unboundBindable],
          driverSuppression: { incidentHeld: false, onLeave: false },
          ownedDispatchBlock: null,
        }),
      );

    const screen = await mountOnboarding();
    expect(collectTextNodes(screen).join("\n")).not.toMatch(/上班打卡後就能接/);

    await pressRefreshButton(screen);
    expect(collectTextNodes(screen).join("\n")).not.toMatch(/上班打卡後就能接/);

    await pressRefreshButton(screen);
    expect(collectTextNodes(screen).join("\n")).not.toMatch(/上班打卡後就能接/);

    await pressRefreshButton(screen);
    expect(collectTextNodes(screen).join("\n")).toContain("上班打卡後就能接車隊派單。");
  });

  it("Round 10c Finding 3: off-shift OnboardingScreen copy is consistent across HeroCard and AuthorityBanner in both en and zh-TW under leave, incident, busy, and GET failure, and restores on recovery", async () => {
    const unboundBindable = makePresence({
      platformCode: "forwarder_sandbox",
      accountId: null,
      status: "offline",
      eligibility: "pending",
      bindingState: "not_bound",
      canReceiveOrders: false,
    });
    const busySandbox = makePresence({
      platformCode: "forwarder_sandbox",
      accountId: "sandbox-driver-onboarding-001",
      status: "busy",
      eligibility: "eligible",
      bindingState: "bound_online",
      canReceiveOrders: false,
    });

    for (const locale of ["en", "zh-TW"] as const) {
      ports.language = locale;
      commitDriverLocale(locale, ports.driverId);
      ports.listShifts.mockResolvedValue([]);

      ports.getPlatformPresence
        .mockResolvedValueOnce(
          makeSummary({
            presences: [],
            bindablePlatforms: [unboundBindable],
            driverSuppression: { incidentHeld: false, onLeave: true },
            ownedDispatchBlock: null,
          }),
        )
        .mockResolvedValueOnce(
          makeSummary({
            presences: [],
            bindablePlatforms: [unboundBindable],
            driverSuppression: { incidentHeld: true, onLeave: false },
            ownedDispatchBlock: null,
          }),
        )
        .mockResolvedValueOnce(
          makeSummary({
            presences: [
              makePresence({
                platformCode: "uber",
                accountId: null,
                status: "busy",
                eligibility: "eligible",
                bindingState: "not_bound",
                canReceiveOrders: false,
              }),
            ],
            bindablePlatforms: [unboundBindable],
            driverSuppression: { incidentHeld: false, onLeave: false },
            ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
          }),
        )
        .mockRejectedValueOnce(new Error("presence unavailable"))
        .mockResolvedValueOnce(
          makeSummary({
            presences: [],
            bindablePlatforms: [unboundBindable],
            driverSuppression: { incidentHeld: false, onLeave: false },
            ownedDispatchBlock: null,
          }),
        )
        .mockResolvedValueOnce(
          makeSummary({
            presences: [busySandbox],
            bindablePlatforms: [busySandbox],
            adapterStatuses: [
              { platformCode: "forwarder_sandbox", status: "healthy" },
            ],
            driverSuppression: { incidentHeld: false, onLeave: false },
            ownedDispatchBlock: null,
          }),
        );

      const screen = await mountOnboarding();

      // 1) On leave
      let nodes = collectTextNodes(screen);
      let joined = nodes.join("\n");
      if (locale === "en") {
        expect(joined).toContain(
          "You are currently on leave; clocking in and fleet dispatch are paused until leave ends.",
        );
        expect(joined).toContain("Dispatch paused");
        expect(joined).toContain("New dispatches will not arrive right now");
        expect(joined).not.toContain(
          "Clock in to start receiving fleet dispatches.",
        );
        expect(joined).not.toContain("Clock in to accept fleet dispatches.");
        expect(joined).not.toContain("clock in to accept tasks");
        expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
      } else {
        expect(joined).toContain(
          "目前請假中，暫停上班打卡與車隊派單，待休假結束後恢復。",
        );
        expect(joined).toContain("暫停派單中");
        expect(joined).toContain("新的派單暫時不會送達");
        expect(joined).not.toContain("上班打卡後才會收到車隊派單。");
        expect(joined).not.toContain("上班打卡後就能接車隊派單。");
        expect(joined).not.toContain("上班打卡後就能接單");
      }

      // 2) Incident hold
      await pressRefreshButton(screen);
      nodes = collectTextNodes(screen);
      joined = nodes.join("\n");
      if (locale === "en") {
        expect(joined).toContain("Incident hold");
        expect(joined).toContain(
          "Matching and fleet dispatch are paused due to an active incident hold until it is lifted.",
        );
        expect(joined).not.toContain(
          "Clock in to start receiving fleet dispatches.",
        );
        expect(joined).not.toContain("Clock in to accept fleet dispatches.");
        expect(joined).not.toContain("clock in to accept tasks");
        expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
      } else {
        expect(joined).toContain("事故暫停中");
        expect(joined).toContain("目前因事故暫停配對與車隊派單，待解除後恢復。");
        expect(joined).not.toContain("上班打卡後才會收到");
        expect(joined).not.toMatch(/上班打卡後就能接/);
      }

      // 3) Real platform uber busy
      await pressRefreshButton(screen);
      nodes = collectTextNodes(screen);
      joined = nodes.join("\n");
      if (locale === "en") {
        expect(joined).toContain("Dispatch paused");
        expect(joined).toContain(
          "You are on a trip on another platform; fleet dispatch is paused.",
        );
        expect(joined).not.toContain(
          "Clock in to start receiving fleet dispatches.",
        );
        expect(joined).not.toContain("Clock in to accept fleet dispatches.");
        expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
      } else {
        expect(joined).toContain("暫停派單中");
        expect(joined).toContain("您目前在其他外部平台載客中，車隊派單暫停指派。");
        expect(joined).not.toContain("上班打卡後才會收到");
        expect(joined).not.toMatch(/上班打卡後就能接/);
      }

      // 4) Platform GET fails -> neutral backend-determined copy on both HeroCard and AuthorityBanner
      await pressRefreshButton(screen);
      nodes = collectTextNodes(screen);
      joined = nodes.join("\n");
      if (locale === "en") {
        expect(joined).toContain("Not on duty yet");
        expect(
          countOccurrences(
            nodes,
            "Fleet dispatch eligibility is determined live by the backend.",
          ),
        ).toBeGreaterThanOrEqual(2);
        expect(joined).not.toContain("Clock in to accept fleet dispatches.");
        expect(joined).not.toContain(
          "Clock in to start receiving fleet dispatches.",
        );
        expect(joined).not.toContain("clock in to accept tasks");
        expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
      } else {
        expect(joined).toContain("尚未上班");
        expect(
          countOccurrences(nodes, "車隊派單資格以後端即時判定為準。"),
        ).toBeGreaterThanOrEqual(2);
        expect(joined).not.toMatch(/上班打卡後就能接/);
        expect(joined).not.toContain("上班打卡後才會收到");
      }

      // 5) Cleared (not_bound catalog) -> restores normal clock-in dispatch copy
      await pressRefreshButton(screen);
      nodes = collectTextNodes(screen);
      joined = nodes.join("\n");
      if (locale === "en") {
        expect(joined).toContain("Clock in to accept fleet dispatches.");
        expect(joined).toContain(
          "Clock in to start receiving fleet dispatches.",
        );
        expect(joined).toContain("clock in to accept tasks");
        expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
      } else {
        expect(joined).toContain("上班打卡後就能接車隊派單。");
        expect(joined).toContain("上班打卡後才會收到車隊派單。");
        expect(joined).toContain("上班打卡後就能接單");
      }

      // 6) Sandbox busy isolation -> does NOT block fleet dispatch
      await pressRefreshButton(screen);
      nodes = collectTextNodes(screen);
      joined = nodes.join("\n");
      if (locale === "en") {
        expect(joined).toContain("Clock in to accept fleet dispatches.");
        expect(joined).toContain(
          "Clock in to start receiving fleet dispatches.",
        );
        expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
      } else {
        expect(joined).toContain("上班打卡後就能接車隊派單。");
        expect(joined).toContain("上班打卡後才會收到車隊派單。");
      }
    }
  });

  it("Round 10d Finding 2: off-shift on-leave shows consistent View shift action (not Start shift), and on-shift incident hold after unbind avoids misleading pending-dispatch copy in both en and zh-TW", async () => {
    const unboundBindable = makePresence({
      platformCode: "forwarder_sandbox",
      accountId: null,
      status: "offline",
      eligibility: "pending",
      bindingState: "not_bound",
      canReceiveOrders: false,
    });
    const suspendedSandbox = makePresence({
      platformCode: "forwarder_sandbox",
      accountId: "sandbox-driver-onboarding-001",
      status: "offline",
      eligibility: "ineligible",
      bindingState: "suspended",
      canReceiveOrders: false,
    });
    const busySandbox = makePresence({
      platformCode: "forwarder_sandbox",
      accountId: "sandbox-driver-onboarding-001",
      status: "busy",
      eligibility: "eligible",
      bindingState: "bound_online",
      canReceiveOrders: false,
    });

    for (const locale of ["en", "zh-TW"] as const) {
      ports.language = locale;
      commitDriverLocale(locale, ports.driverId);
      ports.push.mockReset();
      ports.listUnifiedDriverTasks.mockResolvedValue([]);

      // Part A: Off-shift + onLeave -> HeroCard must NOT instruct "開始班次 / Start shift" or "前往班次 / Go to shift".
      ports.listShifts.mockResolvedValue([]);
      ports.getPlatformPresence
        .mockResolvedValueOnce(
          makeSummary({
            presences: [suspendedSandbox],
            bindablePlatforms: [suspendedSandbox],
            driverSuppression: { incidentHeld: false, onLeave: true },
            ownedDispatchBlock: null,
          }),
        )
        .mockResolvedValueOnce(
          makeSummary({
            presences: [unboundBindable],
            bindablePlatforms: [unboundBindable],
            driverSuppression: { incidentHeld: false, onLeave: false },
            ownedDispatchBlock: null,
          }),
        );

      const offShiftScreen = await mountOnboarding();
      let joined = collectTextNodes(offShiftScreen).join("\n");
      if (locale === "en") {
        expect(joined).not.toContain("Start shift");
        expect(joined).not.toContain("Go to shift");
        expect(joined).toContain("You cannot clock in while on leave");
        expect(joined).toContain(
          "You are currently on leave; clocking in and fleet dispatch are paused until leave ends.",
        );
        expect(joined).toContain("View shift");
        expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
      } else {
        expect(joined).not.toContain("開始班次");
        expect(joined).not.toContain("前往班次");
        expect(joined).toContain("請假期間無法打卡上班");
        expect(joined).toContain(
          "目前請假中，暫停上班打卡與車隊派單，待休假結束後恢復。",
        );
        expect(joined).toContain("查看班次");
      }

      const viewShiftButtons = offShiftScreen.root.findAll(
        (node) =>
          (node.type === "Pressable" || node.type === "TouchableOpacity") &&
          typeof node.props.onPress === "function" &&
          flattenChildren(node.props.children).includes(
            locale === "en" ? "View shift" : "查看班次",
          ),
      );
      expect(viewShiftButtons.length).toBeGreaterThan(0);
      await act(async () => {
        (viewShiftButtons[0]!.props.onPress as () => void)();
      });
      expect(ports.push).toHaveBeenCalledWith("/shift");

      // Leave cleared -> restores Start shift / Go to shift
      await pressRefreshButton(offShiftScreen);
      joined = collectTextNodes(offShiftScreen).join("\n");
      if (locale === "en") {
        expect(joined).toContain("Start shift");
        expect(joined).toContain("Go to shift");
      } else {
        expect(joined).toContain("開始班次");
        expect(joined).toContain("前往班次");
      }

      // Part B: On-shift + no tasks + incidentHeld after unbinding unique sandbox
      ports.listShifts.mockResolvedValue([activeShift]);
      ports.getPlatformPresence
        .mockResolvedValueOnce(
          makeSummary({
            presences: [],
            bindablePlatforms: [unboundBindable],
            driverSuppression: { incidentHeld: true, onLeave: false },
            ownedDispatchBlock: null,
          }),
        )
        .mockResolvedValueOnce(
          makeSummary({
            presences: [],
            bindablePlatforms: [unboundBindable],
            driverSuppression: { incidentHeld: false, onLeave: false },
            ownedDispatchBlock: null,
          }),
        )
        .mockResolvedValueOnce(
          makeSummary({
            presences: [busySandbox],
            bindablePlatforms: [busySandbox],
            adapterStatuses: [
              { platformCode: "forwarder_sandbox", status: "healthy" },
            ],
            driverSuppression: { incidentHeld: false, onLeave: false },
            ownedDispatchBlock: null,
          }),
        );

      const onShiftScreen = await mountOnboarding();
      joined = collectTextNodes(onShiftScreen).join("\n");
      if (locale === "en") {
        expect(joined).toContain("Incident hold");
        expect(joined).toContain(
          "Matching and fleet dispatch are paused due to an active incident hold until it is lifted.",
        );
        expect(joined).toContain("New dispatches will not arrive right now");
        expect(joined).not.toContain("New dispatches will appear on the Tasks tab.");
        expect(joined).not.toMatch(/[\u3400-\u9fff]/u);
      } else {
        expect(joined).toContain("事故暫停中");
        expect(joined).toContain("目前因事故暫停配對與車隊派單，待解除後恢復。");
        expect(joined).toContain("新的派單暫時不會送達");
        expect(joined).not.toContain("有新派單時會出現在任務頁。");
      }

      // Incident cleared -> restores standard pending-tasks copy
      await pressRefreshButton(onShiftScreen);
      joined = collectTextNodes(onShiftScreen).join("\n");
      if (locale === "en") {
        expect(joined).toContain("No pending tasks right now");
        expect(joined).toContain("New dispatches will appear on the Tasks tab.");
      } else {
        expect(joined).toContain("目前沒有待處理任務");
        expect(joined).toContain("有新派單時會出現在任務頁。");
      }

      // Sandbox busy isolation -> Fleet dispatch still shows Ready for fleet dispatches (not suppressed)
      await pressRefreshButton(onShiftScreen);
      joined = collectTextNodes(onShiftScreen).join("\n");
      if (locale === "en") {
        expect(joined).toContain("Ready for fleet dispatches");
        expect(joined).not.toContain("Dispatch paused");
        expect(joined).not.toContain("Incident hold");
      } else {
        expect(joined).toContain("可接車隊派單");
        expect(joined).not.toContain("暫停派單中");
        expect(joined).not.toContain("事故暫停中");
      }
    }
  });
});
