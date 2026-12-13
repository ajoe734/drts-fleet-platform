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
  eligibility: "pending",
  reauthRequired: false,
  tokenExpiresAt: null,
  lastOnlineAt: null,
  lastOfflineAt: null,
  lastHeartbeatAt: null,
  updatedAt: "2026-12-12T08:00:00Z",
};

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
      const unbindButtons = screen.root.findAll(
        (node) =>
          (node.type === "Pressable" || node.type === "TouchableOpacity") &&
          typeof node.props.onPress === "function" &&
          !node.props.disabled,
      );
      expect(unbindButtons.length).toBeGreaterThan(0);
      await act(async () => {
        (unbindButtons[unbindButtons.length - 1]!.props.onPress as () => void)();
      });

      expect(post).toHaveBeenCalledWith(
        "/api/platform-presence/unbind",
        expect.objectContaining({ body: { platformCode: "forwarder_sandbox" } }),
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
      const unbindButtons = findActionButtons(screen);
      await act(async () => {
        (unbindButtons[unbindButtons.length - 1]!.props.onPress as () => void)();
      });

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
      const unbindButtons = findActionButtons(screen);
      await act(async () => {
        (unbindButtons[unbindButtons.length - 1]!.props.onPress as () => void)();
      });

      const texts = visibleText(screen);
      expect(texts.some((t) => t.includes("unbind rejected"))).toBe(true);
      expect(texts).toContain("解除綁定");
    } finally {
      await act(async () => screen.unmount());
    }
  });
});
