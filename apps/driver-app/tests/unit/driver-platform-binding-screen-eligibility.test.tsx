import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Retry finding #7 (screen half): PlatformPresenceScreen's empty-state
// banner used to count the backend's synthesized `not_bound` catalog row
// (added so a brand-new driver can see a bind action for a bindable
// platform) as "every presence row is ineligible", and showed "目前不符合
//派單資格" / "資格審核中" next to the bind card for a driver who simply has
// never bound anything. This renders the real default-exported screen
// component (not a mock of its logic) against the real
// platform-presence-view.ts helpers it calls.
const { getPlatformPresence, post } = vi.hoisted(() => ({
  getPlatformPresence: vi.fn(),
  post: vi.fn(),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: vi.fn() },
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: {
    OS: "ios",
    select: (value: Record<string, unknown>) => value.ios ?? value.default,
  },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: <T,>(value: T) => value },
  Text: "Text",
  TextInput: "TextInput",
  TouchableOpacity: "TouchableOpacity",
  View: "View",
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("expo-linking", () => ({ openURL: vi.fn() }));
vi.mock("expo-router", () => ({ Redirect: "Redirect" }));
vi.mock("@drts/contracts", () => import("../../../../packages/contracts/src/platform-codes"));
vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => ({ getPlatformPresence, post }),
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  isDriverIdentityProvisioned: () => true,
  registerProtectedCacheClearHandler: () => () => {},
}));
vi.mock("@/lib/driver-locale-context", async () => {
  const { getDriverStringResources } = await import("../../lib/strings");
  return {
    useDriverLocale: () => "zh-TW",
    useDriverStringResources: () => getDriverStringResources("zh-TW"),
  };
});

import PlatformPresenceScreen from "../../app/platform-presence";

type TestNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: (TestNode | string)[];
};
type Renderer = ReactTestRenderer & {
  root: { findAll(predicate: (node: TestNode) => boolean): TestNode[] };
};

const notBoundSandbox = {
  driverId: "driver-screen-001",
  platformCode: "forwarder_sandbox",
  status: "offline",
  bindingState: "not_bound",
  accountId: null,
  maskedAccountId: null,
  bindingEpoch: null,
  driverSelfServiceBinding: true,
  availableActions: [{ action: "bind", enabled: true, riskLevel: "medium" }],
  eligibility: "pending",
  reauthRequired: false,
  tokenExpiresAt: null,
  lastOnlineAt: null,
  lastOfflineAt: null,
  lastHeartbeatAt: null,
  updatedAt: "2026-12-12T08:00:00Z",
};

const boundUnbindActions = [
  { action: "go_online", enabled: true, riskLevel: "medium" },
  { action: "unbind", enabled: true, requiresReason: true, riskLevel: "high" },
];

async function mount(): Promise<Renderer> {
  let screen!: Renderer;
  await act(async () => {
    screen = create(<PlatformPresenceScreen />) as Renderer;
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

function findActionButtons(screen: Renderer) {
  return screen.root.findAll(
    (node) =>
      (node.type === "Pressable" || node.type === "TouchableOpacity") &&
      typeof node.props.onPress === "function" &&
      !node.props.disabled,
  );
}

function findButtonByLabel(screen: Renderer, label: string) {
  return findActionButtons(screen).find((node) =>
    flattenChildren(node.props.children).includes(label),
  );
}

async function confirmBind(screen: Renderer) {
  const openBtn = findButtonByLabel(screen, "綁定帳號");
  await act(async () => {
    (openBtn!.props.onPress as () => void)();
  });
  const confirmBtn = findButtonByLabel(screen, "確認綁定");
  await act(async () => {
    (confirmBtn!.props.onPress as () => void)();
  });
}

async function confirmUnbind(screen: Renderer, reason = "暫停使用") {
  const openBtn = findButtonByLabel(screen, "解除綁定");
  await act(async () => {
    (openBtn!.props.onPress as () => void)();
  });
  const input = screen.root.findAll((node) => node.type === "TextInput")[0];
  await act(async () => {
    (input!.props.onChangeText as (v: string) => void)(reason);
  });
  const confirmBtn = findButtonByLabel(screen, "確認解除綁定");
  await act(async () => {
    (confirmBtn!.props.onPress as () => void)();
  });
}

beforeEach(() => {
  getPlatformPresence.mockReset();
  post.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("PlatformPresenceScreen eligibility banner vs. the synthesized not_bound catalog row", () => {
  it("does not show the ineligible/under-review banner for a brand-new driver who only has the backend-synthesized bindable not_bound row", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-screen-001",
      presences: [notBoundSandbox],
      adapterStatuses: [
        {
          platformCode: "forwarder_sandbox",
          status: "healthy",
          blockingReason: null,
          lastSyncAt: null,
        },
      ],
    });

    const screen = await mount();
    try {
      const texts = visibleText(screen);
      expect(texts.some((text) => text.includes("目前不符合派單資格"))).toBe(
        false,
      );
      expect(texts).toContain("尚未綁定");
      expect(texts).toContain("1 個平台 · 0 可接單 · 0 需處理");
      expect(texts.some((text) => text.includes("資格審核中"))).toBe(false);
      expect(texts.some((text) => text.includes("審核中"))).toBe(false);
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("still shows the ineligible banner when a real bound platform is genuinely ineligible", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-screen-001",
      presences: [
        {
          driverId: "driver-screen-001",
          platformCode: "uber",
          status: "offline",
          bindingState: "suspended",
          accountId: "acct-uber-001",
          eligibility: "ineligible",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-12T08:00:00Z",
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      const texts = visibleText(screen);
      expect(texts.some((text) => text.includes("目前不符合派單資格"))).toBe(
        true,
      );
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("does not show the ineligible/under-review banner right after unbinding back to not_bound", async () => {
    const boundSandbox = {
      ...notBoundSandbox,
      bindingState: "bound_offline",
      accountId: "sandbox-driver-screen-001",
      maskedAccountId: "sa••••-001",
      bindingEpoch: "epoch-screen-001",
      availableActions: boundUnbindActions,
      eligibility: "eligible",
    };
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [boundSandbox],
      adapterStatuses: [],
    });
    post.mockResolvedValue(notBoundSandbox);
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [notBoundSandbox],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      await confirmUnbind(screen, "測試結束");

      expect(post).toHaveBeenCalledWith(
        "/api/platform-presence/unbind",
        expect.objectContaining({
          body: {
            platformCode: "forwarder_sandbox",
            expectedAccountId: "sandbox-driver-screen-001",
            expectedBindingEpoch: "epoch-screen-001",
            reason: "測試結束",
          },
        }),
      );
      const texts = visibleText(screen);
      expect(texts.some((text) => text.includes("目前不符合派單資格"))).toBe(
        false,
      );
      expect(texts).toContain("尚未綁定");
      expect(texts).toContain("1 個平台 · 0 可接單 · 0 需處理");
      expect(texts.some((text) => text.includes("資格審核中"))).toBe(false);
      expect(texts.some((text) => text.includes("審核中"))).toBe(false);
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Finding 1: displays incident_hold as paused (0 available, 1 attention, no '可以接單'), filters under attention, and restores on lift", async () => {
    const healthyAdapter = [
      {
        platformCode: "forwarder_sandbox",
        status: "healthy",
        blockingReason: null,
        lastSyncAt: null,
      },
    ];

    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [
        {
          ...notBoundSandbox,
          status: "online",
          bindingState: "incident_hold",
          accountId: "sandbox-driver-screen-001",
          eligibility: "eligible",
        },
      ],
      adapterStatuses: healthyAdapter,
    });

    const heldScreen = await mount();
    try {
      const texts = visibleText(heldScreen);
      expect(texts).toContain("1 個平台 · 0 可接單 · 1 需處理");
      expect(texts).toContain("事故暫停中");
      expect(texts).toContain("暫停接單");
      expect(texts).not.toContain("可以接單");
      expect(texts).not.toContain("可接單");
    } finally {
      await act(async () => heldScreen.unmount());
    }

    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [
        {
          ...notBoundSandbox,
          status: "online",
          bindingState: "bound_online",
          accountId: "sandbox-driver-screen-001",
          eligibility: "eligible",
          canReceiveOrders: true,
        },
      ],
      adapterStatuses: healthyAdapter,
    });

    const liftedScreen = await mount();
    try {
      const texts = visibleText(liftedScreen);
      expect(texts).toContain("1 個平台 · 1 可接單 · 0 需處理");
      expect(texts).toContain("可以接單");
      expect(texts).not.toContain("事故暫停中");
    } finally {
      await act(async () => liftedScreen.unmount());
    }
  });

  it("Finding 1b: categorizes incident_hold under 'attention' filter tab and excludes it from 'ready' filter tab", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [
        {
          ...notBoundSandbox,
          platformCode: "forwarder_sandbox",
          status: "online",
          bindingState: "incident_hold",
          accountId: "sandbox-driver-screen-001",
          eligibility: "eligible",
          canReceiveOrders: false,
        },
        {
          ...notBoundSandbox,
          platformCode: "uber",
          status: "online",
          bindingState: "bound_online",
          accountId: "acct-uber",
          eligibility: "eligible",
          canReceiveOrders: true,
        },
        {
          ...notBoundSandbox,
          platformCode: "grab",
          status: "online",
          bindingState: "bound_online",
          accountId: "acct-grab",
          eligibility: "eligible",
          canReceiveOrders: true,
        },
        {
          ...notBoundSandbox,
          platformCode: "line-taxi",
          status: "offline",
          bindingState: "bound_offline",
          accountId: "acct-line",
          eligibility: "eligible",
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
    });

    const screen = await mount();
    try {
      expect(visibleText(screen)).toContain("4 個平台 · 2 可接單 · 2 需處理");

      const filterButtons = screen.root.findAll(
        (node) =>
          node.type === "Pressable" &&
          typeof node.props.onPress === "function" &&
          ["需處理", "可接單"].includes(flattenChildren(node.props.children)),
      );
      const attentionTab = filterButtons.find(
        (node) => flattenChildren(node.props.children) === "需處理",
      )!;
      const readyTab = filterButtons.find(
        (node) => flattenChildren(node.props.children) === "可接單",
      )!;

      await act(async () => {
        (attentionTab.props.onPress as () => void)();
      });
      const attentionTexts = visibleText(screen);
      expect(attentionTexts).toContain("Forwarder Sandbox");
      expect(attentionTexts).toContain("事故暫停中");
      expect(attentionTexts).not.toContain("Uber");

      await act(async () => {
        (readyTab.props.onPress as () => void)();
      });
      const readyTexts = visibleText(screen);
      expect(readyTexts).toContain("Uber");
      expect(readyTexts).toContain("Grab");
      expect(readyTexts).not.toContain("Forwarder Sandbox");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Finding 5: applies POST unbind response and surfaces GET failure without keeping stale unbind button", async () => {
    const boundSandbox = {
      ...notBoundSandbox,
      bindingState: "bound_offline",
      accountId: "sandbox-driver-screen-001",
      maskedAccountId: "sa••••-001",
      bindingEpoch: "epoch-screen-001",
      availableActions: boundUnbindActions,
      eligibility: "eligible",
      canReceiveOrders: false,
    };
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [boundSandbox],
      adapterStatuses: [],
    });
    post.mockResolvedValueOnce(notBoundSandbox);
    getPlatformPresence.mockRejectedValueOnce(new Error("get summary failed"));

    const screen = await mount();
    try {
      await confirmUnbind(screen, "測試解綁");

      const texts = visibleText(screen);
      expect(texts.some((t) => t.includes("解除綁定失敗"))).toBe(false);
      expect(texts.some((t) => t.includes("get summary failed"))).toBe(true);
      expect(texts).toContain("綁定帳號");
      expect(texts).not.toContain("解除綁定");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Finding 5b: surfaces POST unbind failure without misreporting read failure", async () => {
    const boundSandbox = {
      ...notBoundSandbox,
      bindingState: "bound_offline",
      accountId: "sandbox-driver-screen-001",
      maskedAccountId: "sa••••-001",
      bindingEpoch: "epoch-screen-001",
      availableActions: boundUnbindActions,
      eligibility: "eligible",
      canReceiveOrders: false,
    };
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [boundSandbox],
      adapterStatuses: [],
    });
    post.mockRejectedValueOnce(new Error("unbind rejected"));

    const screen = await mount();
    try {
      await confirmUnbind(screen, "測試失敗");

      const texts = visibleText(screen);
      expect(texts.some((t) => t.includes("unbind rejected"))).toBe(true);
      expect(texts).toContain("解除綁定");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Re-review Finding 4a: shows unbound busy platform as needing attention with busy reason while hiding unbound online/offline", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [
        notBoundSandbox,
        {
          ...notBoundSandbox,
          platformCode: "uber",
          status: "busy",
          bindingState: "not_bound",
          accountId: null,
          driverSelfServiceBinding: false,
          availableActions: [],
          eligibility: "eligible",
        },
        {
          ...notBoundSandbox,
          platformCode: "grab",
          status: "online",
          bindingState: "not_bound",
          accountId: null,
          driverSelfServiceBinding: false,
          availableActions: [],
          eligibility: "eligible",
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      const texts = visibleText(screen);
      expect(texts).toContain("2 個平台 · 0 可接單 · 1 需處理");
      expect(texts).toContain("Uber");
      expect(texts).toContain("載客中");
      expect(texts.some((t) => t.includes("正在這個平台載客"))).toBe(true);
      expect(texts).not.toContain("Grab");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Re-review Finding 3: renders bindablePlatforms catalog row without ineligible/under-review banner", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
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

    const screen = await mount();
    try {
      const texts = visibleText(screen);
      expect(texts).toContain("尚未綁定");
      expect(texts).toContain("綁定帳號");
      expect(texts.some((t) => t.includes("目前不符合派單資格"))).toBe(false);
      expect(texts.some((t) => t.includes("資格審核中"))).toBe(false);
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Re-review Finding 4b: uses neutral copy for suspended (e.g. on leave) instead of '帳號已停權' and restores when lifted", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [
        {
          ...notBoundSandbox,
          status: "online",
          bindingState: "suspended",
          accountId: "sandbox-driver-screen-001",
          eligibility: "ineligible",
          canReceiveOrders: false,
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      const texts = visibleText(screen);
      expect(texts.some((t) => t.includes("停權"))).toBe(false);
      expect(texts).toContain("暫停派單中");
    } finally {
      await act(async () => screen.unmount());
    }

    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [
        {
          ...notBoundSandbox,
          status: "online",
          bindingState: "bound_online",
          accountId: "sandbox-driver-screen-001",
          eligibility: "eligible",
          canReceiveOrders: true,
        },
      ],
      adapterStatuses: [],
    });

    const restored = await mount();
    try {
      const texts = visibleText(restored);
      expect(texts).toContain("可以接單");
      expect(texts).not.toContain("暫停派單中");
    } finally {
      await act(async () => restored.unmount());
    }
  });

  it("Re-review Finding 5: ignores stale pre-unbind GET and superseded manual refresh responses delivered out of order", async () => {
    const boundSandbox = {
      ...notBoundSandbox,
      bindingState: "bound_offline",
      accountId: "sandbox-driver-screen-001",
      maskedAccountId: "sa••••-001",
      bindingEpoch: "epoch-screen-001",
      availableActions: boundUnbindActions,
      eligibility: "eligible",
      canReceiveOrders: false,
    };
    let resolveStaleBindGet!: (val: unknown) => void;
    const staleBindGet = new Promise((r) => {
      resolveStaleBindGet = r;
    });
    let resolveStaleManualRefresh!: (val: unknown) => void;
    const staleManualRefresh = new Promise((r) => {
      resolveStaleManualRefresh = r;
    });

    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [],
      bindablePlatforms: [notBoundSandbox],
      adapterStatuses: [],
    });
    post.mockResolvedValueOnce(boundSandbox);
    getPlatformPresence.mockImplementationOnce(() => staleBindGet);

    const screen = await mount();
    try {
      await confirmBind(screen);
      expect(visibleText(screen)).toContain("解除綁定");

      // Also start a manual refresh while bound, and let it hang before unbind.
      getPlatformPresence.mockImplementationOnce(() => staleManualRefresh);
      const refreshBtn = findActionButtons(screen).find((btn) =>
        visibleText({ root: btn } as unknown as Renderer).some((t) =>
          t.includes("重新整理"),
        ),
      );
      if (refreshBtn) {
        await act(async () => {
          (refreshBtn.props.onPress as () => void)();
        });
      }

      post.mockResolvedValueOnce(notBoundSandbox);
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-screen-001",
        presences: [],
        bindablePlatforms: [notBoundSandbox],
        adapterStatuses: [],
      });
      await confirmUnbind(screen, "測試亂序");
      expect(visibleText(screen)).toContain("綁定帳號");

      await act(async () => {
        resolveStaleBindGet({
          driverId: "driver-screen-001",
          presences: [boundSandbox],
          adapterStatuses: [],
        });
        resolveStaleManualRefresh({
          driverId: "driver-screen-001",
          presences: [boundSandbox],
          adapterStatuses: [],
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      const texts = visibleText(screen);
      expect(texts).toContain("綁定帳號");
      expect(texts).not.toContain("解除綁定");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Round 9 card copy: uses '符合資格' instead of '可接單' for eligible platforms with canReceiveOrders=false (bound_offline, reauth_required, degraded, busy)", async () => {
    const cases = [
      {
        label: "bound_offline",
        presence: {
          ...notBoundSandbox,
          accountId: "sandbox-driver-screen-001",
          status: "offline" as const,
          eligibility: "eligible" as const,
          bindingState: "bound_offline" as const,
          canReceiveOrders: false,
        },
        adapterStatus: "healthy" as const,
      },
      {
        label: "reauth_required",
        presence: {
          ...notBoundSandbox,
          accountId: "sandbox-driver-screen-001",
          status: "online" as const,
          eligibility: "eligible" as const,
          reauthRequired: true,
          bindingState: "reauth_required" as const,
          canReceiveOrders: false,
        },
        adapterStatus: "healthy" as const,
      },
      {
        label: "degraded",
        presence: {
          ...notBoundSandbox,
          accountId: "sandbox-driver-screen-001",
          status: "online" as const,
          eligibility: "eligible" as const,
          bindingState: "degraded" as const,
          canReceiveOrders: false,
        },
        adapterStatus: "degraded" as const,
      },
      {
        label: "busy",
        presence: {
          ...notBoundSandbox,
          platformCode: "uber",
          accountId: null,
          status: "busy" as const,
          eligibility: "eligible" as const,
          bindingState: "not_bound" as const,
          canReceiveOrders: false,
        },
        adapterStatus: "healthy" as const,
      },
    ];

    for (const testCase of cases) {
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-screen-001",
        presences: [testCase.presence],
        adapterStatuses: [
          {
            platformCode: testCase.presence.platformCode,
            status: testCase.adapterStatus,
            blockingReason: null,
            lastSyncAt: null,
          },
        ],
      });
      const screen = await mount();
      try {
        const texts = visibleText(screen);
        expect(texts, testCase.label).toContain("暫停接單");
        expect(texts, testCase.label).toContain("符合資格");
        expect(texts, testCase.label).not.toContain("可接單");
      } finally {
        await act(async () => screen.unmount());
      }
    }
  });

  it("Round 10 Finding 3: keeps not_bound cards free of expired-token / reauth prompts and excludes them from 'reauth' filter while preserving real bound reauth and busy", async () => {
    // 1) Clean not_bound from backend
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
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
    const cleanScreen = await mount();
    try {
      const texts = visibleText(cleanScreen);
      const joined = texts.join("\n");
      expect(texts).toContain("1 個平台 · 0 可接單 · 0 需處理");
      expect(texts).toContain("尚未綁定");
      expect(texts).toContain("—");
      expect(joined).not.toContain("已過期");
      expect(joined).not.toContain("暫時無法在 App 內重新登入");
      expect(texts).toContain("綁定帳號");
    } finally {
      await act(async () => cleanScreen.unmount());
    }

    // 2) Defense-in-depth: even if a legacy/stale not_bound row arrives with expired tokenExpiresAt & reauthRequired: true,
    //    it never displays expired/reauth prompts and never matches the "需要重新登入" filter,
    //    while real bound reauth_required and unbound busy still work normally.
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-screen-001",
      presences: [
        {
          ...notBoundSandbox,
          platformCode: "uber",
          accountId: "acct-uber-reauth",
          status: "online",
          eligibility: "eligible",
          tokenExpiresAt: "2020-01-01T00:00:00Z",
          reauthRequired: true,
          bindingState: "reauth_required",
          canReceiveOrders: false,
        },
        {
          ...notBoundSandbox,
          platformCode: "grab",
          accountId: null,
          status: "busy",
          eligibility: "eligible",
          tokenExpiresAt: null,
          reauthRequired: false,
          bindingState: "not_bound",
          canReceiveOrders: false,
        },
        {
          ...notBoundSandbox,
          platformCode: "line-taxi",
          accountId: "acct-line-ok",
          status: "online",
          eligibility: "eligible",
          tokenExpiresAt: null,
          reauthRequired: false,
          bindingState: "bound_online",
          canReceiveOrders: true,
        },
      ],
      bindablePlatforms: [
        {
          ...notBoundSandbox,
          platformCode: "forwarder_sandbox",
          accountId: null,
          status: "offline",
          eligibility: "pending",
          tokenExpiresAt: "2020-01-01T00:00:00Z",
          reauthRequired: true,
          bindingState: "not_bound",
          canReceiveOrders: false,
        },
      ],
      adapterStatuses: [],
    });

    const mixedScreen = await mount();
    try {
      const allTexts = visibleText(mixedScreen);
      const allJoined = allTexts.join("\n");
      // Sandbox is not_bound: no reauth prompt for Forwarder Sandbox, while Uber has real reauth prompt and Grab stays busy
      expect(allJoined).not.toContain("暫時無法在 App 內重新登入Forwarder Sandbox");
      expect(allJoined).toContain("暫時無法在 App 內重新登入Uber");
      expect(allTexts).toContain("載客中");
      expect(allTexts).toContain("4 個平台 · 1 可接單 · 2 需處理");

      // Switch to "重新授權" (reauth) filter: only Uber appears, NOT Forwarder Sandbox
      const reauthTab = mixedScreen.root.findAll(
        (node) =>
          (node.type === "Pressable" || node.type === "TouchableOpacity") &&
          typeof node.props.onPress === "function" &&
          flattenChildren(node.props.children).includes("重新授權"),
      )[0]!;
      expect(reauthTab).toBeDefined();
      await act(async () => {
        (reauthTab.props.onPress as () => void)();
      });
      const filteredTexts = visibleText(mixedScreen);
      expect(filteredTexts).toContain("Uber");
      expect(filteredTexts).not.toContain("Forwarder Sandbox");
      expect(filteredTexts).not.toContain("Grab");
    } finally {
      await act(async () => mixedScreen.unmount());
    }
  });

  it("Round 13 Finding 2: displays active incidentHold and onLeave driverSuppression while unbound and right after unbinding across 15s polls until lifted", async () => {
    vi.useFakeTimers();
    try {
      for (const mode of ["incidentHeld", "onLeave"] as const) {
        getPlatformPresence.mockReset();
        post.mockReset();
        let activeHold = mode === "incidentHeld";
        let activeLeave = mode === "onLeave";
        let bound = false;

        getPlatformPresence.mockImplementation(async () => {
          const baseRecord = bound
            ? {
                ...notBoundSandbox,
                bindingState: activeHold ? "incident_hold" : "suspended",
                accountId: "sandbox-driver-screen-001",
                maskedAccountId: "sa••••-001",
                bindingEpoch: "epoch-screen-supp-1",
                availableActions: [
                  {
                    action: "go_online",
                    enabled: false,
                    disabledReasonCode: activeHold
                      ? "INCIDENT_HOLD"
                      : "DRIVER_ON_LEAVE",
                    riskLevel: "medium",
                  },
                  {
                    action: "unbind",
                    enabled: true,
                    requiresReason: true,
                    riskLevel: "high",
                  },
                ],
                eligibility: "ineligible",
              }
            : notBoundSandbox;
          return {
            driverId: "driver-screen-001",
            presences: bound ? [baseRecord] : [],
            bindablePlatforms: [baseRecord],
            driverSuppression: {
              incidentHeld: activeHold,
              onLeave: activeLeave,
            },
            adapterStatuses: [
              {
                platformCode: "forwarder_sandbox",
                status: "healthy",
                blockingReason: null,
                lastSyncAt: null,
              },
            ],
          };
        });
        post.mockImplementation(async (url: string) => {
          if (url.endsWith("/bind")) {
            bound = true;
            return {
              ...notBoundSandbox,
              bindingState: activeHold ? "incident_hold" : "suspended",
              accountId: "sandbox-driver-screen-001",
              maskedAccountId: "sa••••-001",
              bindingEpoch: "epoch-screen-supp-1",
              availableActions: [
                {
                  action: "go_online",
                  enabled: false,
                  disabledReasonCode: activeHold
                    ? "INCIDENT_HOLD"
                    : "DRIVER_ON_LEAVE",
                  riskLevel: "medium",
                },
                {
                  action: "unbind",
                  enabled: true,
                  requiresReason: true,
                  riskLevel: "high",
                },
              ],
              eligibility: "ineligible",
            };
          }
          bound = false;
          return notBoundSandbox;
        });

        const expectedTitle = mode === "incidentHeld" ? "事故暫停中" : "暫停派單中";
        const expectedBody =
          mode === "incidentHeld"
            ? "目前因事故暫停配對與車隊派單，待解除後恢復。"
            : "目前請假中，暫停上班打卡與車隊派單，待休假結束後恢復。";

        const screen = await mount();
        try {
          let texts = visibleText(screen);
          expect(texts).toContain("尚未綁定");
          expect(texts).toContain(expectedTitle);
          expect(texts.join("\n")).toContain(expectedBody);
          expect(texts.join("\n")).not.toContain("目前不符合派單資格");
          expect(texts.join("\n")).not.toContain("資格審核");

          await confirmBind(screen);
          await confirmUnbind(screen, "測試解綁仍保留抑制");

          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
          });

          texts = visibleText(screen);
          expect(texts).toContain("尚未綁定");
          expect(texts).toContain(expectedTitle);
          expect(texts.join("\n")).toContain(expectedBody);
          expect(texts.join("\n")).not.toContain("目前不符合派單資格");
          expect(texts.join("\n")).not.toContain("資格審核");

          activeHold = false;
          activeLeave = false;
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
          });

          texts = visibleText(screen);
          expect(texts).not.toContain(expectedTitle);
          expect(texts.join("\n")).not.toContain(expectedBody);
        } finally {
          await act(async () => screen.unmount());
        }
      }

      // Simultaneous incidentHold + onLeave while unbound displays both reasons without false eligibility warnings
      getPlatformPresence.mockResolvedValue({
        driverId: "driver-screen-001",
        presences: [],
        bindablePlatforms: [notBoundSandbox],
        driverSuppression: { incidentHeld: true, onLeave: true },
        adapterStatuses: [],
      });
      const bothScreen = await mount();
      try {
        const joined = visibleText(bothScreen).join("\n");
        expect(joined).toContain("事故暫停中");
        expect(joined).toContain("目前因事故暫停配對與車隊派單，待解除後恢復。");
        expect(joined).toContain("目前請假中，暫停上班打卡與車隊派單，待休假結束後恢復。");
        expect(joined).toContain("尚未綁定");
        expect(joined).not.toContain("目前不符合派單資格");
      } finally {
        await act(async () => bothScreen.unmount());
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
