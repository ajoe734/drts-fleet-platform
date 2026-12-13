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
}): PlatformPresenceSummary {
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
});
