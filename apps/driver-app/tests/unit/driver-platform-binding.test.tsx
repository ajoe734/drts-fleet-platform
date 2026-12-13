import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getPlatformPresence, post } = vi.hoisted(() => ({
  getPlatformPresence: vi.fn(),
  post: vi.fn(),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  StyleSheet: { create: <T,>(style: T) => style },
  Text: "Text",
  TouchableOpacity: "TouchableOpacity",
  View: "View",
}));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("@drts/contracts", () => import("../../../../packages/contracts/src/platform-codes"));
vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => ({ getPlatformPresence, post }),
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

import { PlatformBinding } from "../../components/platform-binding";

type TestNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: (TestNode | string)[];
};
type Renderer = ReactTestRenderer & {
  root: { findAll(predicate: (node: TestNode) => boolean): TestNode[] };
};

const notBoundSandbox = {
  driverId: "driver-binding-001",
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

const boundSandbox = {
  ...notBoundSandbox,
  status: "offline",
  bindingState: "bound_offline",
  accountId: "sandbox-driver-binding-001",
  eligibility: "eligible",
};

async function mount(): Promise<Renderer> {
  let screen!: Renderer;
  await act(async () => {
    screen = create(<PlatformBinding />) as Renderer;
  });
  return screen;
}

function findBindButton(screen: Renderer) {
  return screen.root.findAll(
    (node) =>
      node.type === "TouchableOpacity" &&
      typeof node.props.onPress === "function",
  );
}

beforeEach(() => {
  getPlatformPresence.mockReset();
  post.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("PlatformBinding", () => {
  it("offers a bind action for the backend-advertised unbound sandbox account", async () => {
    // Gap this closes: the backend used to have no not_bound row for a
    // driver who never touched the sandbox platform at all, so the old
    // component (filtering with isRealPlatformPresence only) had nothing
    // to render and never offered a bind action.
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox],
      adapterStatuses: [
        { platformCode: "forwarder_sandbox", status: "healthy", blockingReason: null, lastSyncAt: null },
      ],
    });

    const screen = await mount();
    try {
      expect(getPlatformPresence).toHaveBeenCalledOnce();
      const buttons = findBindButton(screen);
      expect(buttons.length).toBeGreaterThan(0);
      expect(buttons.every((node) => !node.props.disabled)).toBe(true);
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("binds the sandbox account on tap and refreshes to show bound_offline", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox],
      adapterStatuses: [],
    });
    post.mockResolvedValue(boundSandbox);
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [boundSandbox],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      const [bindButton] = findBindButton(screen);
      await act(async () => {
        (bindButton.props.onPress as () => void)();
      });

      expect(post).toHaveBeenCalledWith(
        "/api/platform-presence/bind",
        expect.objectContaining({
          body: { platformCode: "forwarder_sandbox" },
        }),
      );
      expect(getPlatformPresence).toHaveBeenCalledTimes(2);
      const textNodes = screen.root.findAll((node) => node.type === "Text");
      expect(
        textNodes.some((node) =>
          String(node.props.children).includes("解除綁定"),
        ),
      ).toBe(true);
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("surfaces a bind failure without crashing and clears the pending state", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox],
      adapterStatuses: [],
    });
    post.mockRejectedValue(new Error("sandbox unavailable"));

    const screen = await mount();
    try {
      const [bindButton] = findBindButton(screen);
      await act(async () => {
        (bindButton.props.onPress as () => void)();
      });

      const textNodes = screen.root.findAll((node) => node.type === "Text");
      expect(
        textNodes.some((node) =>
          String(node.props.children ?? "").includes("sandbox unavailable"),
        ),
      ).toBe(true);
      expect(findBindButton(screen).every((node) => !node.props.disabled)).toBe(
        true,
      );
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("does not show a stale unbound non-bindable platform row or the 'no in-app binding' note next to a bindable sandbox bind button", async () => {
    // Retry finding #7 (settings-page half): the backend's not_bound
    // derivation is "no accountId", regardless of platform -- so a legacy
    // leftover Uber row from the old in-app bind form/toggles (no
    // accountId) also comes back as not_bound. Only a bindable platform's
    // not_bound row (the backend-synthesized sandbox catalog row) should
    // be shown and offered a bind action; a non-bindable not_bound row
    // must stay hidden, and the "目前無法在 App 內綁定" note must not fire
    // just because of it.
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-binding-001",
      presences: [
        notBoundSandbox,
        {
          driverId: "driver-binding-001",
          platformCode: "uber",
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
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      const buttons = findBindButton(screen);
      expect(buttons).toHaveLength(1);
      const textNodes = screen.root.findAll((node) => node.type === "Text");
      expect(
        textNodes.some((node) =>
          String(node.props.children ?? "").includes(
            "目前無法在 App 內綁定外部平台",
          ),
        ),
      ).toBe(false);
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("stays read-only for a bound platform with no confirmed bind adapter", async () => {
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-binding-001",
      presences: [
        {
          driverId: "driver-binding-001",
          platformCode: "uber",
          status: "online",
          bindingState: "bound_online",
          accountId: "acct-uber-001",
          eligibility: "eligible",
          reauthRequired: false,
          tokenExpiresAt: null,
          lastOnlineAt: "2026-12-12T08:00:00Z",
          lastOfflineAt: null,
          lastHeartbeatAt: "2026-12-12T08:00:00Z",
          updatedAt: "2026-12-12T08:00:00Z",
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      expect(findBindButton(screen)).toHaveLength(0);
    } finally {
      await act(async () => screen.unmount());
    }
  });
});
