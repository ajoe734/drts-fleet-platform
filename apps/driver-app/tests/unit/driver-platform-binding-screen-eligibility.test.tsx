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

function visibleText(screen: Renderer): string[] {
  return screen.root
    .findAll((node) => node.type === "Text")
    .map((node) => String(node.props.children ?? ""));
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
    } finally {
      await act(async () => screen.unmount());
    }
  });
});
