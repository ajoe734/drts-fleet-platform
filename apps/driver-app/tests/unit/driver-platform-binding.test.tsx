import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getPlatformPresence, post, localeState } = vi.hoisted(() => ({
  getPlatformPresence: vi.fn(),
  post: vi.fn(),
  localeState: { locale: "zh-TW" as "zh-TW" | "en" },
}));

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  StyleSheet: { create: <T,>(style: T) => style },
  Text: "Text",
  TextInput: "TextInput",
  TouchableOpacity: "TouchableOpacity",
  View: "View",
}));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("expo-router", () => ({ useFocusEffect: () => {} }));
vi.mock("@drts/contracts", () => import("../../../../packages/contracts/src/platform-codes"));
vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => ({ getPlatformPresence, post }),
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

import { PlatformBinding } from "../../components/platform-binding";
import { commitDriverLocale } from "../../lib/driver-locale";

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

const boundSandbox = {
  ...notBoundSandbox,
  status: "offline",
  bindingState: "bound_offline",
  accountId: "sandbox-driver-binding-001",
  maskedAccountId: "sa••••-001",
  bindingEpoch: "epoch-binding-001",
  availableActions: [
    { action: "go_online", enabled: true, riskLevel: "medium" },
    { action: "unbind", enabled: true, requiresReason: true, riskLevel: "high" },
  ],
  eligibility: "eligible",
};

async function mount(): Promise<Renderer> {
  let screen!: Renderer;
  await act(async () => {
    screen = create(<PlatformBinding />) as Renderer;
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

function allTexts(screen: Renderer): string[] {
  return screen.root
    .findAll((node) => node.type === "Text")
    .map((node) => flattenChildren(node.props.children));
}

function findBindButton(screen: Renderer) {
  return screen.root.findAll(
    (node) =>
      node.type === "TouchableOpacity" &&
      typeof node.props.onPress === "function",
  );
}

function findButtonByLabel(screen: Renderer, label: string) {
  return screen.root.findAll(
    (node) =>
      node.type === "TouchableOpacity" &&
      typeof node.props.onPress === "function" &&
      flattenChildren(node.props.children).includes(label),
  )[0];
}

async function confirmBindAction(screen: Renderer) {
  const openBtn = findButtonByLabel(screen, "綁定帳號");
  await act(async () => {
    (openBtn!.props.onPress as () => void)();
  });
  const confirmBtn = findButtonByLabel(screen, "確認綁定");
  await act(async () => {
    (confirmBtn!.props.onPress as () => void)();
  });
}

async function confirmUnbindAction(screen: Renderer, reason = "不再使用") {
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
  localeState.locale = "zh-TW";
  commitDriverLocale("zh-TW", "driver-binding-001");
});

afterEach(() => {
  localeState.locale = "zh-TW";
  commitDriverLocale("zh-TW", "driver-binding-001");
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
      await confirmBindAction(screen);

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
    vi.useFakeTimers();
    getPlatformPresence.mockResolvedValue({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox],
      adapterStatuses: [],
    });
    post.mockRejectedValueOnce(new Error("sandbox unavailable"));

    const screen = await mount();
    try {
      await confirmBindAction(screen);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const textNodes = screen.root.findAll((node) => node.type === "Text");
      expect(
        textNodes.some((node) =>
          String(node.props.children ?? "").includes("sandbox unavailable"),
        ),
      ).toBe(true);
      // Pending spinner clears immediately, while uncertain transport error holds the button disabled until bounded re-check confirms not_bound.
      expect(screen.root.findAll((node) => node.type === "ActivityIndicator")).toHaveLength(0);
      expect(findBindButton(screen).every((node) => Boolean(node.props.disabled))).toBe(
        true,
      );

      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(15_000);
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(findBindButton(screen).every((node) => !node.props.disabled)).toBe(
        true,
      );

      // Explicit pre-write 400 rejection clears pending and keeps button enabled immediately.
      const definite400 = Object.assign(
        new Error("API error 400: unsupported"),
        { status: 400, code: "PLATFORM_BINDING_UNSUPPORTED" },
      );
      post.mockRejectedValueOnce(definite400);
      await confirmBindAction(screen);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(findBindButton(screen).every((node) => !node.props.disabled)).toBe(
        true,
      );
    } finally {
      await act(async () => screen.unmount());
      vi.useRealTimers();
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

  it("Finding 1: treats incident_hold as paused instead of available to accept tasks, and restores on lift", async () => {
    const healthyAdapter = [
      {
        platformCode: "forwarder_sandbox",
        status: "healthy",
        blockingReason: null,
        lastSyncAt: null,
      },
    ];
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [
        {
          ...boundSandbox,
          status: "online",
          bindingState: "bound_online",
          eligibility: "eligible",
          canReceiveOrders: true,
        },
      ],
      adapterStatuses: healthyAdapter,
    });

    const screen = await mount();
    try {
      expect(allTexts(screen)).toContain("可接單");
    } finally {
      await act(async () => screen.unmount());
    }

    // Backend returns incident_hold while status is still "online" and eligibility was not permanently overwritten.
    // On fb4fc993 (without backend canReceiveOrders), PlatformBinding renders both "可接單" AND "事故暫停中".
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [
        {
          ...boundSandbox,
          status: "online",
          bindingState: "incident_hold",
          eligibility: "eligible",
        },
      ],
      adapterStatuses: healthyAdapter,
    });
    const heldScreen = await mount();
    try {
      const texts = allTexts(heldScreen);
      expect(texts).toContain("暫停接單");
      expect(texts).toContain("事故暫停中");
      expect(texts).not.toContain("可接單");
    } finally {
      await act(async () => heldScreen.unmount());
    }

    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [
        {
          ...boundSandbox,
          status: "online",
          bindingState: "bound_online",
          eligibility: "eligible",
          canReceiveOrders: true,
        },
      ],
      adapterStatuses: healthyAdapter,
    });
    const liftedScreen = await mount();
    try {
      const texts = allTexts(liftedScreen);
      expect(texts).toContain("可接單");
      expect(texts).not.toContain("事故暫停中");
    } finally {
      await act(async () => liftedScreen.unmount());
    }
  });

  it("Finding 4: separates not_bound from eligibility under review while preserving genuine ineligible warnings", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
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
      const texts = allTexts(screen);
      expect(texts).toContain("尚未綁定");
      expect(texts.some((t) => t.includes("資格審核中"))).toBe(false);
      expect(texts.some((t) => t.includes("審核中"))).toBe(false);
      expect(texts.some((t) => t.includes("暫停接單"))).toBe(false);
    } finally {
      await act(async () => screen.unmount());
    }

    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [
        {
          driverId: "driver-binding-001",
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
          canReceiveOrders: false,
        },
      ],
      adapterStatuses: [],
    });
    const ineligibleScreen = await mount();
    try {
      const texts = allTexts(ineligibleScreen);
      expect(texts.some((t) => t.includes("目前不符合派單資格"))).toBe(true);
    } finally {
      await act(async () => ineligibleScreen.unmount());
    }
  });

  it("Finding 5: keeps bind/unbind mutation success state when subsequent GET refresh fails, distinct from POST failure", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox],
      adapterStatuses: [],
    });
    post.mockResolvedValueOnce(boundSandbox);
    getPlatformPresence.mockRejectedValueOnce(new Error("refresh timeout"));

    const screen = await mount();
    try {
      await confirmBindAction(screen);

      const texts = allTexts(screen);
      // Must NOT misreport the POST as "綁定失敗" and must NOT keep showing stale "綁定帳號"
      expect(texts.some((t) => t.includes("綁定失敗"))).toBe(false);
      expect(texts.some((t) => t.includes("refresh timeout"))).toBe(true);
      expect(texts).toContain("解除綁定");
      expect(texts).not.toContain("綁定帳號");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Re-review Finding 3: does not show '目前無法在 App 內綁定外部平台' alongside a bindable sandbox button, reads bindablePlatforms, and preserves fallback note when no bindable platform exists", async () => {
    getPlatformPresence.mockResolvedValueOnce({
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
      bindablePlatforms: [notBoundSandbox],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      const texts = allTexts(screen);
      expect(findBindButton(screen)).toHaveLength(1);
      expect(texts.some((t) => t.includes("目前無法在 App 內綁定外部平台"))).toBe(
        false,
      );
      expect(texts.some((t) => t.includes("其他外部平台目前無法在 App 內綁定"))).toBe(
        true,
      );
    } finally {
      await act(async () => screen.unmount());
    }

    // Without any bindable platform, the fallback note is preserved.
    getPlatformPresence.mockResolvedValueOnce({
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
    const nonBindableOnly = await mount();
    try {
      const texts = allTexts(nonBindableOnly);
      expect(findBindButton(nonBindableOnly)).toHaveLength(0);
      expect(texts.some((t) => t.includes("目前無法在 App 內綁定外部平台"))).toBe(
        true,
      );
    } finally {
      await act(async () => nonBindableOnly.unmount());
    }
  });

  it("Re-review Finding 4a: shows unbound busy platform with dispatch-blocking reason while hiding unbound online/offline", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [
        notBoundSandbox,
        {
          driverId: "driver-binding-001",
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
          updatedAt: "2026-12-12T08:00:00Z",
        },
        {
          driverId: "driver-binding-001",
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
          updatedAt: "2026-12-12T08:00:00Z",
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      const texts = allTexts(screen);
      expect(texts).toContain("Uber");
      expect(texts).toContain("暫停接單");
      expect(texts).toContain("載客中");
      expect(texts.some((t) => t.includes("正在這個平台載客"))).toBe(true);
      expect(texts).not.toContain("Grab");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Re-review Finding 4b: uses neutral copy for suspended (e.g. on leave) instead of '帳號已停權' and restores when lifted", async () => {
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [
        {
          ...boundSandbox,
          status: "online",
          bindingState: "suspended",
          eligibility: "ineligible",
          canReceiveOrders: false,
        },
      ],
      adapterStatuses: [],
    });

    const screen = await mount();
    try {
      const texts = allTexts(screen);
      expect(texts.some((t) => t.includes("停權"))).toBe(false);
      expect(texts).toContain("暫停派單中");
    } finally {
      await act(async () => screen.unmount());
    }

    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [
        {
          ...boundSandbox,
          status: "online",
          bindingState: "bound_online",
          eligibility: "eligible",
          canReceiveOrders: true,
        },
      ],
      adapterStatuses: [],
    });

    const restored = await mount();
    try {
      const texts = allTexts(restored);
      expect(texts).toContain("可接單");
      expect(texts).toContain("已綁定．上線");
      expect(texts).not.toContain("暫停派單中");
    } finally {
      await act(async () => restored.unmount());
    }
  });

  it("Re-review Finding 5: ignores stale pre-unbind GET response delivered after unbind and fresh GET", async () => {
    let resolveStaleBindGet!: (val: unknown) => void;
    const staleBindGet = new Promise((r) => {
      resolveStaleBindGet = r;
    });

    // Initial mount GET -> not_bound
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox],
      adapterStatuses: [],
    });
    // First action: bind -> returns bound_offline, but its follow-up GET hangs!
    post.mockResolvedValueOnce(boundSandbox);
    getPlatformPresence.mockImplementationOnce(() => staleBindGet);

    const screen = await mount();
    try {
      await confirmBindAction(screen);
      // Button is already open & says "解除綁定" from reconcilePresenceRecord.
      expect(allTexts(screen)).toContain("解除綁定");

      // Second action: unbind -> returns not_bound and its fresh GET completes immediately.
      post.mockResolvedValueOnce(notBoundSandbox);
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-binding-001",
        presences: [notBoundSandbox],
        adapterStatuses: [],
      });
      await confirmUnbindAction(screen, "測試解綁");
      expect(allTexts(screen)).toContain("綁定帳號");

      // Now deliver the stale post-bind GET (`bound_offline`). Must be ignored!
      await act(async () => {
        resolveStaleBindGet({
          driverId: "driver-binding-001",
          presences: [boundSandbox],
          adapterStatuses: [],
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      const texts = allTexts(screen);
      expect(texts).toContain("綁定帳號");
      expect(texts).not.toContain("解除綁定");
    } finally {
      await act(async () => screen.unmount());
    }
  });

  it("Round 10b Finding 1: suppresses 'clock in to accept tasks' note under real-platform busy, incident_hold, and onLeave, restores on clear, isolates sandbox, and checks en locale", async () => {
    const uberBusy = {
      driverId: "driver-binding-001",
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
    };
    const uberOnline = {
      ...uberBusy,
      status: "online",
      bindingState: "bound_online",
      accountId: "acct-uber-001",
      canReceiveOrders: true,
    };

    // 1) Mixed catalog (uber busy + not_bound sandbox, ownedDispatchBlock busy) -> never guarantees clock-in dispatch, keeps sandbox not_bound
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox, uberBusy],
      bindablePlatforms: [notBoundSandbox],
      adapterStatuses: [],
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
    });
    const busyScreen = await mount();
    try {
      const joined = allTexts(busyScreen).join("\n");
      expect(joined).toContain("Uber");
      expect(joined).toContain("載客中");
      expect(joined).toContain("尚未綁定");
      expect(joined).toContain("新的派單暫時不會送達");
      expect(joined).not.toMatch(/上班打卡後就能接/);
    } finally {
      await act(async () => busyScreen.unmount());
    }

    // 2) Mixed catalog under incidentHeld and onLeave -> suppresses clock-in promise
    for (const suppression of [
      { incidentHeld: true, onLeave: false },
      { incidentHeld: false, onLeave: true },
    ]) {
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-binding-001",
        presences: [notBoundSandbox, uberOnline],
        bindablePlatforms: [notBoundSandbox],
        adapterStatuses: [],
        driverSuppression: suppression,
        ownedDispatchBlock: null,
      });
      const heldMixed = await mount();
      try {
        const joined = allTexts(heldMixed).join("\n");
        expect(joined).toContain("新的派單暫時不會送達");
        expect(joined).not.toMatch(/上班打卡後就能接/);
      } finally {
        await act(async () => heldMixed.unmount());
      }

      // Non-bindable-only catalog under suppression -> uses m1891, never noInAppBinding
      getPlatformPresence.mockResolvedValueOnce({
        driverId: "driver-binding-001",
        presences: [uberOnline],
        adapterStatuses: [],
        driverSuppression: suppression,
        ownedDispatchBlock: null,
      });
      const heldNonBindable = await mount();
      try {
        const joined = allTexts(heldNonBindable).join("\n");
        expect(joined).toContain("新的派單暫時不會送達");
        expect(joined).not.toMatch(/上班打卡後就能接/);
      } finally {
        await act(async () => heldNonBindable.unmount());
      }
    }

    // 3) Recovery when busy/suppression cleared -> restores m2036
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox, uberOnline],
      bindablePlatforms: [notBoundSandbox],
      adapterStatuses: [],
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: null,
    });
    const clearedScreen = await mount();
    try {
      const joined = allTexts(clearedScreen).join("\n");
      expect(joined).toContain("車隊派單不用綁定，上班打卡後就能接單。");
    } finally {
      await act(async () => clearedScreen.unmount());
    }

    // 4) Sandbox isolation: forwarder_sandbox busy does NOT suppress m2036 when uber is bound_online & ownedDispatchBlock is null
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [
        {
          ...boundSandbox,
          status: "busy",
          bindingState: "bound_online",
          canReceiveOrders: false,
        },
        uberOnline,
      ],
      bindablePlatforms: [boundSandbox],
      adapterStatuses: [],
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: null,
    });
    const sandboxBusyScreen = await mount();
    try {
      const joined = allTexts(sandboxBusyScreen).join("\n");
      expect(joined).toContain("車隊派單不用綁定，上班打卡後就能接單。");
    } finally {
      await act(async () => sandboxBusyScreen.unmount());
    }

    // 5) English locale check
    localeState.locale = "en";
    commitDriverLocale("en", "driver-binding-001");
    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox, uberBusy],
      bindablePlatforms: [notBoundSandbox],
      adapterStatuses: [],
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: { platformCode: "uber", reason: "busy" },
    });
    const enSuppressed = await mount();
    try {
      const joined = allTexts(enSuppressed).join("\n");
      expect(joined).toContain("New dispatches will not arrive right now.");
      expect(joined).not.toMatch(/clock in to accept/i);
    } finally {
      await act(async () => enSuppressed.unmount());
    }

    getPlatformPresence.mockResolvedValueOnce({
      driverId: "driver-binding-001",
      presences: [notBoundSandbox, uberOnline],
      bindablePlatforms: [notBoundSandbox],
      adapterStatuses: [],
      driverSuppression: { incidentHeld: false, onLeave: false },
      ownedDispatchBlock: null,
    });
    const enCleared = await mount();
    try {
      const joined = allTexts(enCleared).join("\n");
      expect(joined).toContain("clock in to accept tasks");
    } finally {
      await act(async () => enCleared.unmount());
    }
  });
});
